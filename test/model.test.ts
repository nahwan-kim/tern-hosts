import { describe, expect, test } from 'bun:test';
import { applyEdit, editDraft } from '../src/draft.ts';
import {
	ago,
	DETACHED,
	folder,
	lastTurn,
	orderPanes,
	type Pane,
	paneState,
	parseArgs,
	parseSnapshot,
	parseTurnRecords,
	parseWindows,
	place,
	SNAPSHOT_SEPARATOR,
	shellQuote,
	tail,
	TURN_SEPARATOR,
	WINDOW_SEPARATOR,
	windowKeys,
} from '../src/model.ts';

const inspect = {
	panes: [
		{ pane: 11, title: 'AGENT: work', cwd: '/Users/lab/projects/app', omp_session_file: '/x.jsonl', quiet_ms: 5000, working: false, exited: null },
		{ pane: 12, title: '', cwd: '/Users/lab', omp_session_file: null, quiet_ms: 100, working: false, exited: null },
		{ pane: 13, title: 'busy', cwd: '/tmp', omp_session_file: '/y.jsonl', quiet_ms: 90000, working: true, exited: null },
	],
};
const ls = {
	sessions: [{ name: 'lab', tabs: [{ blocks: [{ id: 11 }, { id: 13 }] }] }],
	detached: [{ id: 12 }],
};
const snapshot = `${JSON.stringify(inspect)}${SNAPSHOT_SEPARATOR}${JSON.stringify(ls)}\n`;

describe('parseSnapshot', () => {
	test('joins panes with their sessions', () => {
		const panes = parseSnapshot('self', '', snapshot);
		expect(panes.map(p => [p.key, p.session, p.agent, p.working])).toEqual([
			['self:11', 'lab', true, false],
			['self:12', DETACHED, false, false],
			['self:13', 'lab', true, true],
		]);
		expect(panes[1]?.title).toBe('(제목 없음)');
	});

	test('rejects output without the separator', () => {
		expect(() => parseSnapshot('self', '', JSON.stringify(inspect))).toThrow();
	});
});

test('windowKeys lists every client window, the first one always', () => {
	const json = JSON.stringify({ clients: [{ window: '2' }, { window: '' }, { window: '2' }, {}] });
	expect(windowKeys(json)).toEqual(['', '2']);
	expect(windowKeys('{}')).toEqual(['']);
});

test('parseWindows tags panes with their window and counts each once', () => {
	const other = `${JSON.stringify({ panes: [{ pane: 13 }, { pane: 20, title: 'new' }] })}${SNAPSHOT_SEPARATOR}${JSON.stringify({ sessions: [{ name: 'Default', tabs: [{ blocks: [{ id: 20 }] }] }] })}`;
	const panes = parseWindows('h', ['', '2'], `${snapshot}${WINDOW_SEPARATOR}${other}${WINDOW_SEPARATOR}`);
	expect(panes.map(p => [p.pane, p.window, p.session])).toEqual([
		[11, '', 'lab'],
		[12, '', DETACHED],
		[13, '', 'lab'],
		[20, '2', 'Default'],
	]);
});

describe('orderPanes', () => {
	test('puts agents waiting for an answer first and shells last, by host then session within', () => {
		const panes = parseSnapshot('self', '', snapshot);
		const asking = { ...panes[0]!, key: 'lab:5', host: 'lab', pane: 5, turn: 'ask' as const };
		expect(orderPanes([...panes, asking], ['self', 'lab']).map(p => p.key)).toEqual([
			'lab:5',
			'self:11',
			'self:13',
			'self:12',
		]);
	});

	test('keeps rows put while activity changes', () => {
		const panes = parseSnapshot('self', '', snapshot);
		const busier = panes.map(p => ({ ...p, working: !p.working, quietMs: 0 }));
		expect(orderPanes(busier, ['self']).map(p => p.pane)).toEqual([11, 13, 12]);
	});
});

const message = (role: string, stopReason?: string, calls: readonly string[] = []) =>
	JSON.stringify({
		type: 'message',
		message: { role, stopReason, content: calls.map(name => ({ type: 'toolCall', name })) },
	});
const usage = JSON.stringify({ type: 'model_usage', stopReason: 'stop' });

describe('lastTurn', () => {
	test('reads how the last message ended, past usage records', () => {
		expect(lastTurn([message('user'), message('assistant', 'stop'), usage, ''].join('\n'), true)).toBe('done');
		expect(lastTurn(message('assistant', 'error'), true)).toBe('failed');
		expect(lastTurn(message('assistant', 'aborted'), true)).toBe('aborted');
		expect(lastTurn(message('assistant', 'toolUse', ['read', 'ask']), true)).toBe('ask');
		expect(lastTurn(message('assistant', 'toolUse', ['bash']), true)).toBe('busy');
		expect(lastTurn([message('assistant', 'toolUse', ['ask']), message('toolResult')].join('\n'), true)).toBe('busy');
	});

	test('skips a first line cut by the tail, and says null when no message is left', () => {
		const cut = message('assistant', 'stop').slice(10);
		expect(lastTurn(`${cut}\n${usage}`, false)).toBeNull();
		expect(lastTurn(`${cut}\n${message('assistant', 'error')}`, false)).toBe('failed');
	});
});

describe('paneState', () => {
	const [agent, shell] = parseSnapshot('self', '', snapshot) as [Pane, Pane, Pane];
	test('a pending question wins over output still arriving', () => {
		expect(paneState({ ...agent, working: true, turn: 'ask' })).toBe('ask');
		expect(paneState({ ...agent, working: true, turn: 'done' })).toBe('working');
	});
	test('a turn stuck mid-tool for long reads as idle', () => {
		expect(paneState({ ...agent, turn: 'busy', quietMs: 1000 })).toBe('working');
		expect(paneState({ ...agent, turn: 'busy', quietMs: 3_600_000 })).toBe('idle');
		expect(paneState({ ...agent, turn: null })).toBe('idle');
		expect(paneState(shell)).toBe('shell');
	});
});

test('parseTurnRecords splits sizes from file ends', () => {
	const out = `${TURN_SEPARATOR}11 120\n{"a":1}\n${TURN_SEPARATOR}13 40\n${TURN_SEPARATOR}14 0\n`;
	const records = parseTurnRecords(out);
	expect(records.get(11)).toEqual({ size: 120, tail: '{"a":1}\n' });
	expect(records.get(13)).toEqual({ size: 40, tail: null });
	expect(records.get(14)).toEqual({ size: 0, tail: null });
});

test('place leaves out a session named like its host', () => {
	const [pane] = parseSnapshot('self', '', snapshot) as [Pane];
	expect(place(pane, 'lab')).toBe('lab');
	expect(place(pane, 'master')).toBe('master · lab');
});

test('folder names the last part of a path, ~ for home', () => {
	expect(folder('/Users/hwan/projects/toy/x')).toBe('x');
	expect(folder('/Users/hwan')).toBe('~');
	expect(folder('/')).toBe('/');
	expect(folder('')).toBe('');
});

test('ago reads in plain Korean', () => {
	expect(ago(3000)).toBe('방금');
	expect(ago(42_000)).toBe('42초 전');
	expect(ago(5 * 60_000)).toBe('5분 전');
	expect(ago(3 * 3_600_000)).toBe('3시간 전');
	expect(ago(2 * 86_400_000)).toBe('2일 전');
});

test('tail keeps the last lines without trailing blanks', () => {
	expect(tail('a\nb\nc\n\n  \n', 2)).toBe('b\nc');
});

test('shellQuote survives single quotes through sh', async () => {
	const word = `it's "fine" $HOME \\ 한글`;
	const out = await Bun.$`sh -c ${`printf %s ${shellQuote(word)}`}`.text();
	expect(out).toBe(word);
});

describe('parseArgs', () => {
	test('names this machine and its peers', () => {
		expect(parseArgs(['--self', 'lab', '9ooniq-master=master', 'other'], 'h')).toEqual([
			{ id: 'self', label: 'lab', ssh: null },
			{ id: 'p1', label: 'master', ssh: '9ooniq-master' },
			{ id: 'p2', label: 'other', ssh: 'other' },
		]);
	});

	test('defaults to the hostname', () => {
		expect(parseArgs([], 'box')).toEqual([{ id: 'self', label: 'box', ssh: null }]);
	});

	test('rejects unknown options and empty parts', () => {
		expect(() => parseArgs(['--x'], 'h')).toThrow();
		expect(() => parseArgs(['=a'], 'h')).toThrow();
		expect(() => parseArgs(['--self'], 'h')).toThrow();
	});
});

describe('draft', () => {
	const key = (name: string, extra: Partial<{ text: string; ctrl: boolean; shift: boolean }> = {}) => ({
		name,
		ctrl: false,
		alt: false,
		shift: false,
		meta: false,
		...extra,
	});

	test('types, breaks lines and deletes', () => {
		const d = { text: '', cursor: 0 };
		editDraft(d, key('a', { text: '가' }));
		editDraft(d, key('enter'));
		editDraft(d, key('b', { text: 'b' }));
		editDraft(d, key('backspace'));
		expect(d).toEqual({ text: '가\n', cursor: 2 });
	});

	test('ignores control chords and takes pastes whole', () => {
		const d = { text: '', cursor: 0 };
		editDraft(d, key('x', { ctrl: true }));
		editDraft(d, key('paste', { text: 'line 1\nline 2' }));
		expect(d).toEqual({ text: 'line 1\nline 2', cursor: 13 });
	});

	test('applies native edits only to the text Tern saw', () => {
		const d = { text: 'hello', cursor: 5 };
		expect(applyEdit(d, { from: 0, to: 5, text: 'bye', cursor: 3, len: 5 })).toBe(true);
		expect(d).toEqual({ text: 'bye', cursor: 3 });
		expect(applyEdit(d, { from: 0, to: 1, text: '', cursor: 0, len: 99 })).toBe(false);
		expect(d.text).toBe('bye');
	});
});
