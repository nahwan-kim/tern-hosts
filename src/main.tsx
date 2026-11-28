/** @jsxImportSource @stencil-hq/tern */
/**
 * 모든 호스트: every Tern host's panes in one surface, for Tern's phone apps,
 * which show one host's sessions at a time. Run it in a pane on the host the
 * phone connects to; it reads the other hosts over ssh.
 *
 * Every client draws the same view, and the surface's stylesheet picks the
 * layout by that client's window width: a wide window shows the table beside
 * the selected pane's card, a phone the list, and a tap opens the pane's page.
 * A narrow pane (`STACK_COLS`) shows the phone layout everywhere.
 * Keys: ↑/↓ or j/k move, Tab/⇧Tab switch hosts, Enter or i writes,
 * Esc goes back, r refreshes, q or Ctrl+C quits.
 */
import {
	connect,
	type EditEvent,
	type Key,
	plain,
	span,
	type TableCol,
	type TableRow,
	type Tone,
} from '@stencil-hq/tern';
import { hostname } from 'node:os';
import { applyEdit, type Draft, editDraft } from './draft.ts';
import { capture, focus, sendKey, sendText, snapshot, TURN_TAIL_BYTES, turns } from './hosts.ts';
import {
	ago,
	folder,
	type HostSpec,
	type HostState,
	lastTurn,
	needsYou,
	orderPanes,
	type Pane,
	type PaneState,
	paneState,
	parseArgs,
	place,
	tail,
	type Turn,
	type TurnRecord,
} from './model.ts';

const LIST_MS = 3000;
const OUTPUT_MS = 2000;
const OUTPUT_LINES = 60;
/** Narrower panes show the phone layout to every client. */
const STACK_COLS = 110;
/** Windows up to this wide (a phone) get the phone layout. */
const PHONE_PX = 720;
const ALL = 'all';

/** Keys the pane page offers as buttons, for a phone without them. */
const KEYS: readonly { readonly combo: string; readonly label: string }[] = [
	{ combo: 'esc', label: 'Esc' },
	{ combo: 'enter', label: 'Enter' },
	{ combo: 'up', label: '↑' },
	{ combo: 'down', label: '↓' },
];

/** How each state reads: its word, its table dot and its span token. */
const STATES: Readonly<Record<PaneState, { readonly text: string; readonly tone: Tone; readonly token: string }>> = {
	ask: { text: '답변 필요', tone: 'warning', token: 'warning' },
	failed: { text: '실패', tone: 'error', token: 'error' },
	aborted: { text: '중단됨', tone: 'muted', token: 'muted' },
	working: { text: '작업 중', tone: 'accent', token: 'accent' },
	done: { text: '완료', tone: 'success', token: 'success' },
	idle: { text: '대기', tone: 'neutral', token: 'muted' },
	shell: { text: '셸', tone: 'muted', token: 'muted' },
	exited: { text: '끝남', tone: 'error', token: 'error' },
};

/**
 * Layout rules a phone gets. Roles are word lists: `wide-only` and `narrow-only` parts,
 * the root's `list-view` or `page-view`, and `narrow` on the root when the pane itself is narrow.
 */
const NARROW_CSS = `
	[data-role~='wide-only'] { display: none !important; }
	[data-role~='narrow-only'] { display: flex !important; }
	[data-role~='list-view'] [data-role~='detail'] { display: none !important; }
	[data-role~='page-view'] [data-role~='list-part'] { display: none !important; }
	[data-role~='detail'] { width: auto; flex: 1 1 0; }
	[data-role~='out'] { max-height: 45vh !important; }
	.sf-button { min-height: 48px !important; }
	.sf-tab { padding-top: 12px; padding-bottom: 12px; }
	[data-role~='row'] { min-height: 56px; justify-content: center; }
	[data-role~='back'] { min-height: 56px !important; }
`;

const CSS = `
	[data-role~='narrow-only'] { display: none !important; }
	[data-role~='detail'] { width: 60ch; flex-shrink: 0; min-width: 0; }
	[data-role~='out'] { min-width: 0; }
	[data-role~='group'] { padding-top: 8px; }
	@media (max-width: ${PHONE_PX}px) { ${NARROW_CSS} }
	[data-role~='narrow'] { ${NARROW_CSS} }
`;

const specs = parseArgs(process.argv.slice(2), hostname().replace(/\.local$/, ''));
const hostOrder = specs.map(s => s.id);
const hosts = new Map<string, HostState>(
	specs.map(spec => [spec.id, { spec, status: 'loading', error: '', panes: [], at: 0 }])
);

const state = {
	filter: ALL,
	selected: null as string | null,
	/** A phone shows the selected pane's page instead of the list. */
	page: false,
	output: '',
	outputFor: null as string | null,
	outputError: '',
	note: '',
	editing: false,
	sending: false,
	refreshing: false,
};
const draft: Draft = { text: '', cursor: 0 };

let cols = process.stdout.columns ?? 120;
let render = (): void => {};
/** Outside Tern the view prints once as text, which knows no stylesheet: only the wide parts go in. */
let printing = false;

const stacked = (): boolean => cols < STACK_COLS;
const specOf = (pane: Pane): HostSpec => hosts.get(pane.host)?.spec ?? specs[0]!;
const placeOf = (pane: Pane): string => place(pane, specOf(pane).label);

/**
 * Text lines the output may take before it scrolls, so its end stays on screen: the pane's
 * rows minus what sits above and below it (head, stats, tabs, the card's facts and keys,
 * the composer), at about 0.8 sans lines per terminal row. A phone's own limit is in the CSS.
 */
function outputHeight(): number {
	const rows = process.stdout.rows ?? 40;
	return Math.max(6, Math.floor((rows - 24) * 0.8));
}

function allPanes(): Pane[] {
	return orderPanes(
		[...hosts.values()].flatMap(h => h.panes),
		hostOrder
	);
}

function shownPanes(): Pane[] {
	const panes = allPanes();
	return state.filter === ALL ? panes : panes.filter(p => p.host === state.filter);
}

function selectedPane(): Pane | null {
	return allPanes().find(p => p.key === state.selected) ?? null;
}

const activity = (pane: Pane): string => (pane.working ? '지금' : ago(pane.quietMs));

/** The root of a region: its roles carry the layout the stylesheet reads. */
function rootRole(): string {
	const view = state.page && selectedPane() !== null ? 'page-view' : 'list-view';
	return `th-root ${view}${stacked() ? ' narrow' : ''}`;
}

/** The title row: name, how fresh the list is, each host's connection and Refresh. */
function head() {
	const panes = allPanes();
	const updated = Math.max(0, ...[...hosts.values()].map(h => h.at));
	const meta = updated === 0 ? '불러오는 중' : `창 ${panes.length}개 · ${ago(Date.now() - updated)} 갱신`;
	return (
		<row key="head" justify="between" align="center" gap="sm">
			<row key="name" gap="md" align="center">
				<text key="title">{span('모든 호스트', 'title')}</text>
				<text key="meta" role="wide-only">
					{span(meta, 'muted')}
				</text>
			</row>
			<row key="end" gap="sm" align="center">
				{[...hosts.values()].map(h => (
					<badge
						key={`h-${h.spec.id}`}
						tone={h.status === 'ok' ? 'success' : h.status === 'error' ? 'error' : 'neutral'}
						{...(h.error === '' ? {} : { title: h.error })}
					>
						{h.status === 'error' ? `${h.spec.label} 끊김` : h.spec.label}
					</badge>
				))}
				<button
					key="refresh"
					icon="redo"
					title="새로고침"
					keys={['r']}
					busy={state.refreshing}
					onClick={() => void refresh()}
				/>
			</row>
		</row>
	);
}

function stats() {
	const states = allPanes().map(paneState);
	const asking = states.filter(needsYou).length;
	const working = states.filter(s => s === 'working').length;
	const down = [...hosts.values()].filter(h => h.status === 'error');
	return (
		<stats
			key="stats"
			role="wide-only"
			items={[
				{ label: '답변 필요', value: String(asking), tone: asking > 0 ? 'warning' : 'neutral' },
				{ label: '작업 중', value: String(working), tone: working > 0 ? 'accent' : 'neutral' },
				{
					label: '연결 안 된 호스트',
					value: String(down.length),
					sub: down.map(h => h.spec.label).join(', ') || '없음',
					tone: down.length > 0 ? 'error' : 'success',
				},
			]}
		/>
	);
}

/** 전체, then one tab per host, each with its pane count. */
function nav() {
	const panes = allPanes();
	const items = [
		{ id: ALL, label: [`전체`, { t: ` ${panes.length}`, s: 'muted' as const }] },
		...specs.map(spec => ({
			id: spec.id,
			label: [spec.label, { t: ` ${panes.filter(p => p.host === spec.id).length}`, s: 'muted' as const }],
		})),
	];
	return (
		<tabs key="nav" role="list-part" active={state.filter} items={items} onSelect={ev => pickFilter(ev.item)} />
	);
}

const COLS: readonly TableCol[] = [
	{ id: 'state', head: '상태', priority: 4 },
	{ id: 'title', head: '제목', grow: 1, priority: 5 },
	{ id: 'place', head: '위치', priority: 3 },
	{ id: 'folder', head: '폴더', mono: true, priority: 1 },
	{ id: 'quiet', head: '마지막 활동', mono: true, align: 'end', priority: 2 },
];

function rows(): TableRow[] {
	return shownPanes().map(p => {
		const s = STATES[paneState(p)];
		return {
			id: p.key,
			cells: {
				state: { text: s.text, dot: s.tone },
				title: p.title,
				place: placeOf(p),
				folder: folder(p.cwd),
				quiet: activity(p),
			},
		};
	});
}

/** What the list says when it has no rows: loading, a host's error, or nothing open. */
function emptyText(): string {
	const shown = state.filter === ALL ? [...hosts.values()] : [hosts.get(state.filter)].filter(h => h !== undefined);
	if (shown.some(h => h.status === 'loading')) return '불러오는 중…';
	const failed = shown.filter(h => h.status === 'error');
	if (failed.length === shown.length && failed.length > 0)
		return failed.map(h => `${h.spec.label}에 연결할 수 없습니다: ${h.error}`).join('\n');
	return '열린 창이 없습니다';
}

function table() {
	return (
		<table
			key="table"
			role="wide-only"
			selectable
			{...(state.selected === null ? {} : { selected: state.selected })}
			empty={emptyText()}
			cols={COLS}
			rows={rows()}
			onSelect={ev => select(ev.item, false)}
			onActivate={ev => {
				select(ev.item, false);
				startEditing();
			}}
		/>
	);
}

/** The phone list's groups, in `orderPanes`' order. */
function groupOf(pane: Pane): string {
	const s = paneState(pane);
	return needsYou(s) ? '답변이 필요한 창' : s === 'shell' || s === 'exited' ? '셸' : '에이전트';
}

/** A phone's list: grouped rows of two lines, the title over its state, place and last activity; a tap opens it. */
function phoneList() {
	const panes = shownPanes();
	if (panes.length === 0)
		return (
			<col key="plist" role="narrow-only">
				<text key="empty">{span(emptyText(), 'muted')}</text>
			</col>
		);
	const nodes = [];
	let group = '';
	for (const p of panes) {
		if (groupOf(p) !== group) {
			group = groupOf(p);
			nodes.push(
				<text key={`g-${group}`} role="group">
					{span(group, 'muted strong')}
				</text>
			);
		}
		const s = STATES[paneState(p)];
		nodes.push(
			<col key={p.key} role="row" onClick={() => select(p.key, true)}>
				<text key="t" lines={1}>
					{p.title}
				</text>
				<text key="d" lines={1}>
					{span(s.text, s.token)}
					{span(` · ${placeOf(p)} · ${activity(p)}`, 'muted')}
				</text>
			</col>
		);
	}
	return (
		<col key="plist" role="narrow-only" gap="sm">
			{nodes}
		</col>
	);
}

/** The selected pane: what it is, its keys, and its latest output. */
function paneCard(pane: Pane) {
	const s = STATES[paneState(pane)];
	// `tern focus` switches the window it names; only the dashboard's own window is the one being looked at.
	const local = specOf(pane).ssh === null && pane.window === ownWindow;
	const loading = state.outputFor !== pane.key;
	return (
		<card
			key="card"
			head={pane.title}
			meta={placeOf(pane)}
			{...(local && {
				end: (
					<button variant="primary" size="sm" icon="open" onClick={() => void open(pane)}>
						화면에 열기
					</button>
				),
			})}
		>
			<kv
				key="kv"
				items={[
					{ k: '상태', v: [{ t: s.text, s: s.token }] },
					{ k: '폴더', v: [{ t: pane.cwd, s: 'path' }] },
					{ k: '마지막 활동', v: activity(pane) },
				]}
			/>
			<row key="keys" gap="sm" align="center">
				{KEYS.map(k => (
					<button key={k.combo} size="sm" onClick={() => void press(pane, k.combo)}>
						{k.label}
					</button>
				))}
			</row>
			{/* Mounted before the output arrives: a stuck scroll follows content that grows, not content it starts with. */}
			<scroll
				key={`out-${pane.key}`}
				role="out"
				stick="end"
				bar="always"
				grow={1}
				max={{ h: `${outputHeight()}lines` }}
			>
				{state.outputError !== '' ? (
					<text key="error">{span(`화면을 읽지 못했습니다: ${state.outputError}`, 'error')}</text>
				) : loading ? (
					<text key="loading">{span('화면을 읽는 중…', 'muted')}</text>
				) : state.output === '' ? (
					<text key="empty">{span('(빈 화면)', 'muted')}</text>
				) : pane.agent ? (
					<md key="md" text={state.output} />
				) : (
					<text key="text" text={state.output} wrap="word" />
				)}
			</scroll>
		</card>
	);
}

function main() {
	const pane = selectedPane();
	return (
		<col>
			<col key="root" role={rootRole()} gap="md">
				{head()}
				{stats()}
				{nav()}
				<row key="body" gap="lg" align="stretch">
					<col key="list" role="list-part" grow={1} basis={0}>
						{table()}
						{!printing && phoneList()}
					</col>
					{pane && (
						<col key="detail" role="detail">
							{paneCard(pane)}
						</col>
					)}
				</row>
			</col>
		</col>
	);
}

function dock() {
	const pane = selectedPane();
	// A phone writes only from a pane's page; a wide window writes to the selected pane.
	const composerRole = state.page ? 'composer' : 'composer wide-only';
	return (
		<col>
			<col key="root" role={rootRole()} gap="sm">
				{pane && (
					<text key="to" role={composerRole} lines={1}>
						{span('받는 창  ', 'muted')}
						{span(pane.title, 'strong')}
						{span(`  ${placeOf(pane)}`, 'muted')}
					</text>
				)}
				{pane && (
					<editor
						key="ed"
						role={composerRole}
						text={draft.text}
						cursor={draft.cursor}
						placeholder={`${pane.title}에 보낼 말`}
						prompt="› "
						maxLines={6}
						buttons={[
							{
								act: 'send',
								icon: 'send',
								text: '보내기',
								variant: 'primary',
								...(state.sending ? { busy: true } : {}),
								...(draft.text.trim() === '' ? { disabled: '보낼 말이 없습니다' } : {}),
							},
						]}
						onEdit={edited}
						onAction={{ send: () => void send() }}
					/>
				)}
				{state.page && pane && (
					<row key="back-row" role="narrow-only">
						<button key="back" role="back" icon="arrow-left" grow={1} onClick={back}>
							목록으로
						</button>
					</row>
				)}
				<row key="legend" justify="between" align="center" gap="sm">
					<text key="keys" role="wide-only">
						{span(wideLegend(pane !== null), 'muted')}
					</text>
					<text key="hint" role="narrow-only">
						{span(state.page ? '쓴 말은 Enter나 보내기로 보냅니다' : '창을 누르면 열립니다', 'muted')}
					</text>
					{state.note !== '' && <text key="note">{span(state.note, 'muted')}</text>}
				</row>
			</col>
		</col>
	);
}

function wideLegend(composer: boolean): string {
	if (state.editing && composer) return 'Enter 보내기 · ⇧Enter 줄바꿈 · Esc 그만 쓰기';
	return composer
		? '↑↓ 이동 · Tab 호스트 · Enter 쓰기 · r 새로고침 · q 끝내기'
		: '↑↓ 이동 · Tab 호스트 · q 끝내기';
}

// Actions.

function pickFilter(id: string): void {
	if (id !== ALL && !hosts.has(id)) return;
	state.filter = id;
	const shown = shownPanes();
	if (!shown.some(p => p.key === state.selected)) setSelected(shown[0]?.key ?? null);
	render();
}

function setSelected(key: string | null): void {
	if (key === state.selected) return;
	state.selected = key;
	state.note = '';
	state.outputFor = null;
	state.output = '';
	state.outputError = '';
	void loadOutput();
}

function select(key: string, page: boolean): void {
	setSelected(key);
	if (page) state.page = true;
	render();
}

function move(by: number): void {
	const shown = shownPanes();
	if (shown.length === 0) return;
	const at = shown.findIndex(p => p.key === state.selected);
	const next = shown[Math.max(0, Math.min(shown.length - 1, at < 0 ? 0 : at + by))];
	if (next) setSelected(next.key);
	render();
}

function cycle(by: number): void {
	const ids = [ALL, ...hostOrder];
	const at = ids.indexOf(state.filter);
	pickFilter(ids[(at + by + ids.length) % ids.length] ?? ALL);
}

function back(): void {
	stopEditing();
	state.page = false;
	render();
}

let surfaceFocus = (_id: string | null): void => {};

function startEditing(): void {
	if (selectedPane() === null) return;
	state.editing = true;
	surfaceFocus('dock.root.ed');
	render();
}

function stopEditing(): void {
	if (!state.editing) return;
	state.editing = false;
	surfaceFocus(null);
}

function edited(ev: EditEvent): void {
	if (applyEdit(draft, ev)) render();
}

async function send(): Promise<void> {
	const pane = selectedPane();
	const text = draft.text.trim();
	if (pane === null || text === '' || state.sending) return;
	state.sending = true;
	state.note = '보내는 중…';
	render();
	try {
		await sendText(specOf(pane), pane, draft.text);
		draft.text = '';
		draft.cursor = 0;
		state.note = `${pane.title}에 보냈습니다`;
	} catch (error) {
		state.note = `보내지 못했습니다: ${message(error)}`;
	} finally {
		state.sending = false;
		render();
	}
	setTimeout(() => void loadOutput(), 800);
}

async function press(pane: Pane, combo: string): Promise<void> {
	try {
		await sendKey(specOf(pane), pane, combo);
		state.note = `${combo} 눌렀습니다`;
	} catch (error) {
		state.note = `키를 보내지 못했습니다: ${message(error)}`;
	}
	render();
	setTimeout(() => void loadOutput(), 500);
}

async function open(pane: Pane): Promise<void> {
	try {
		await focus(specOf(pane), pane);
		state.note = `${pane.title}을 화면에 열었습니다`;
	} catch (error) {
		state.note = `열지 못했습니다: ${message(error)}`;
	}
	render();
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

// Refreshing.

/** The Tern window holding the dashboard's own pane, once read; `null` outside Tern. */
let ownWindow: string | null = null;

/** Each agent pane's session file as last read, by pane key, so unchanged files aren't read again. */
const turnCache = new Map<string, { readonly file: string; readonly size: number; readonly turn: Turn | null }>();

/** The panes with their agents' turns, reading only the session files that changed. */
async function withTurns(spec: HostSpec, panes: readonly Pane[]): Promise<Pane[]> {
	const prefix = `${spec.id}:`;
	for (const key of turnCache.keys())
		if (key.startsWith(prefix) && !panes.some(p => p.key === key)) turnCache.delete(key);
	const cached = (p: Pane) => {
		const c = turnCache.get(p.key);
		return c !== undefined && c.file === p.sessionFile ? c : undefined;
	};
	const files = panes.flatMap(p =>
		p.sessionFile === null ? [] : [{ pane: p.pane, file: p.sessionFile, known: cached(p)?.size ?? -1 }]
	);
	let records: Map<number, TurnRecord>;
	try {
		records = await turns(spec, files);
	} catch {
		// The list matters more than the states: keep the turns last read.
		records = new Map();
	}
	return panes.map(p => {
		if (p.sessionFile === null) return p;
		const record = records.get(p.pane);
		let turn = cached(p)?.turn ?? null;
		if (record !== undefined) {
			if (record.tail !== null) turn = lastTurn(record.tail, record.size <= TURN_TAIL_BYTES);
			turnCache.set(p.key, { file: p.sessionFile, size: record.size, turn });
		}
		return { ...p, turn };
	});
}

async function refreshHost(spec: HostSpec): Promise<void> {
	const prev = hosts.get(spec.id)!;
	try {
		const all = await snapshot(spec);
		const own = spec.ssh === null ? all.find(p => String(p.pane) === process.env.TERN_PANE) : undefined;
		if (own) ownWindow = own.window;
		// The dashboard's own pane is not worth a row.
		const panes = await withTurns(
			spec,
			all.filter(p => p !== own)
		);
		hosts.set(spec.id, { spec, status: 'ok', error: '', panes, at: Date.now() });
	} catch (error) {
		// A host that drops keeps its last panes off the list: they may be gone.
		hosts.set(spec.id, { ...prev, status: 'error', error: message(error), panes: [] });
	}
}

async function refresh(): Promise<void> {
	if (state.refreshing) return;
	state.refreshing = true;
	render();
	await Promise.all(specs.map(refreshHost));
	state.refreshing = false;
	if (selectedPane() === null) {
		state.page = false;
		setSelected(shownPanes()[0]?.key ?? null);
	}
	render();
}

let outputBusy = false;

async function loadOutput(): Promise<void> {
	const pane = selectedPane();
	if (pane === null || outputBusy) return;
	outputBusy = true;
	try {
		const text = await capture(specOf(pane), pane, OUTPUT_LINES);
		if (state.selected === pane.key) {
			state.output = tail(text, OUTPUT_LINES);
			state.outputFor = pane.key;
			state.outputError = '';
		}
	} catch (error) {
		if (state.selected === pane.key) state.outputError = message(error);
	} finally {
		outputBusy = false;
		render();
	}
}

// Keys.

/** Handles one key; false when the program should end. */
function key(k: Key): boolean {
	if (state.editing) {
		if (k.name === 'escape') {
			stopEditing();
		} else if (k.ctrl && k.name === 'c') {
			draft.text = '';
			draft.cursor = 0;
		} else if (k.name === 'enter' && !k.shift && !k.alt) {
			void send();
		} else editDraft(draft, k);
		render();
		return true;
	}
	if (k.name === 'q' || (k.ctrl && k.name === 'c')) return false;
	if (k.name === 'escape') back();
	else if (k.name === 'up' || k.name === 'k') move(-1);
	else if (k.name === 'down' || k.name === 'j') move(1);
	else if (k.name === 'tab') cycle(k.shift ? -1 : 1);
	else if (k.name === 'r') void refresh();
	else if (k.name === 'i' || k.name === 'enter') startEditing();
	else if (k.name === 'paste') {
		startEditing();
		editDraft(draft, k);
		render();
	}
	return true;
}

// Start.

const session = await connect({ app: 'tern-hosts', version: '0.2.0', features: ['edit'] });
if (!session) {
	await Promise.all(specs.map(refreshHost));
	printing = true;
	cols = Math.max(cols, STACK_COLS);
	console.log(plain(main(), process.stdout.columns ?? 100));
} else {
	cols = session.caps.cols;
	const surface = session.open({ mode: 'screen', title: '모든 호스트', font: 'sans', closable: true });
	surface.stylesheet('layout', CSS);
	surfaceFocus = id => surface.focus(id);
	render = () => surface.render({ main: main(), dock: dock() });
	render();
	void refresh();
	const listTimer = setInterval(() => void refresh(), LIST_MS);
	const outputTimer = setInterval(() => void loadOutput(), OUTPUT_MS);
	for await (const input of session) {
		if (input.type === 'key') {
			if (!key(input.key)) break;
		} else if (input.event.ev === 'resize') {
			cols = input.event.cols;
			render();
		} else if (input.event.ev === 'focus' && input.event.id === 'dock.root.ed') {
			startEditing();
		} else if (input.event.ev === 'error') {
			state.note = `화면 규칙 오류: ${input.event.msg}`;
			render();
		}
	}
	clearInterval(listTimer);
	clearInterval(outputTimer);
	// A live dashboard is worthless in the scrollback; kept, its dock lingered on the phone after quitting.
	await surface.close({ keep: false });
	await session.close();
	process.exit(0);
}
