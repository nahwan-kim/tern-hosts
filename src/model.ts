/** One Tern host: this machine (`ssh` null) or one reached over ssh. */
export interface HostSpec {
	readonly id: string;
	readonly label: string;
	readonly ssh: string | null;
}

/** One pane on one host, as `tern inspect` and `tern ls` describe it. */
export interface Pane {
	/** `<host id>:<pane id>`, unique across hosts. */
	readonly key: string;
	readonly host: string;
	readonly pane: number;
	/** The key of the Tern window whose sessions hold it (`""` is the first window). */
	readonly window: string;
	readonly session: string;
	readonly title: string;
	readonly cwd: string;
	readonly working: boolean;
	readonly quietMs: number;
	/** An omp agent runs in it. */
	readonly agent: boolean;
	/** The agent's omp session file, which tells how its last turn ended. */
	readonly sessionFile: string | null;
	/** How the agent's last turn stands; `null` until its session file is read, or when it can't be. */
	readonly turn: Turn | null;
	readonly exited: boolean;
}

/** How an agent's last turn stands, from the last message in its omp session file. */
export type Turn = 'ask' | 'done' | 'failed' | 'aborted' | 'busy';

/** What a pane shows: an agent's state, or that it is a shell. */
export type PaneState = 'ask' | 'failed' | 'aborted' | 'working' | 'done' | 'idle' | 'shell' | 'exited';

/**
 * A turn whose last message is a tool call or its result is mid-turn; past this long without output
 * the agent most likely died there, so it shows as idle rather than working forever.
 */
export const BUSY_STALE_MS = 10 * 60_000;

export type HostStatus = 'loading' | 'ok' | 'error';

export interface HostState {
	readonly spec: HostSpec;
	readonly status: HostStatus;
	readonly error: string;
	readonly panes: readonly Pane[];
	/** When the panes were read, in ms since the epoch; 0 before the first read. */
	readonly at: number;
}

/** Separates `tern inspect --json` from `tern ls --json` in one window's snapshot. */
export const SNAPSHOT_SEPARATOR = '\x1e';

/** Ends one window's snapshot when a host's windows are read in one go. */
export const WINDOW_SEPARATOR = '\x1d';

/** The session name shown for panes no session holds. */
export const DETACHED = '분리됨';

interface InspectPane {
	readonly pane: number;
	readonly title?: string | null;
	readonly cwd?: string | null;
	readonly exited?: unknown;
	readonly omp_session_file?: string | null;
	readonly quiet_ms?: number | null;
	readonly working?: boolean | null;
}

interface LsBlock {
	readonly id: number;
}

interface LsSession {
	readonly name: string;
	readonly tabs: readonly { readonly blocks: readonly LsBlock[] }[];
}

interface Ls {
	readonly sessions?: readonly LsSession[];
	readonly detached?: readonly LsBlock[];
}

/** Every window key `tern inspect --json` names among its clients, the first window (`""`) always. */
export function windowKeys(inspectJson: string): string[] {
	const inspect = JSON.parse(inspectJson) as { readonly clients?: readonly { readonly window?: string | null }[] };
	const keys = new Set<string>(['']);
	for (const client of inspect.clients ?? []) if (typeof client.window === 'string') keys.add(client.window);
	return [...keys];
}

/** Parses one window's snapshot (`inspect`, the separator, `ls`) into its panes. */
export function parseSnapshot(host: string, window: string, output: string): Pane[] {
	const at = output.indexOf(SNAPSHOT_SEPARATOR);
	if (at < 0) throw new Error('tern 응답이 예상과 다릅니다');
	const inspect = JSON.parse(output.slice(0, at)) as { readonly panes?: readonly InspectPane[] };
	const ls = JSON.parse(output.slice(at + SNAPSHOT_SEPARATOR.length)) as Ls;
	const sessionOf = new Map<number, string>();
	for (const session of ls.sessions ?? [])
		for (const tab of session.tabs) for (const block of tab.blocks) sessionOf.set(block.id, session.name);
	return (inspect.panes ?? []).map(p => ({
		key: `${host}:${p.pane}`,
		host,
		pane: p.pane,
		window,
		session: sessionOf.get(p.pane) ?? DETACHED,
		title: p.title?.trim() || '(제목 없음)',
		cwd: p.cwd ?? '',
		working: p.working === true,
		quietMs: p.quiet_ms ?? 0,
		agent: typeof p.omp_session_file === 'string',
		sessionFile: p.omp_session_file ?? null,
		turn: null,
		exited: p.exited !== null && p.exited !== undefined,
	}));
}

/**
 * Parses the snapshots of `windows`, in order, each ended by the window
 * separator; a pane two windows list counts once, in the first.
 */
export function parseWindows(host: string, windows: readonly string[], output: string): Pane[] {
	const parts = output.split(WINDOW_SEPARATOR);
	const panes = new Map<string, Pane>();
	windows.forEach((window, i) => {
		for (const pane of parseSnapshot(host, window, parts[i] ?? '')) if (!panes.has(pane.key)) panes.set(pane.key, pane);
	});
	return [...panes.values()];
}

/** Starts each pane's record when the ends of several session files are read in one go. */
export const TURN_SEPARATOR = '\x1f';

/** One session file's record: its size, and its end when it changed since the size given. */
export interface TurnRecord {
	readonly size: number;
	readonly tail: string | null;
}

/** Parses records of `TURN_SEPARATOR` `<pane> <size>` newline, then the file's end if it was read. */
export function parseTurnRecords(output: string): Map<number, TurnRecord> {
	const records = new Map<number, TurnRecord>();
	for (const record of output.split(TURN_SEPARATOR).slice(1)) {
		const nl = record.indexOf('\n');
		const [pane, size] = (nl < 0 ? record : record.slice(0, nl)).trim().split(' ');
		const body = nl < 0 ? '' : record.slice(nl + 1);
		if (pane === undefined || size === undefined) continue;
		records.set(Number(pane), { size: Number(size) || 0, tail: body === '' ? null : body });
	}
	return records;
}

interface SessionEntry {
	readonly type?: string;
	readonly message?: {
		readonly role?: string;
		readonly stopReason?: string;
		readonly content?: readonly { readonly type?: string; readonly name?: string }[] | string;
	};
}

/**
 * How the last turn stands, from the end of an omp session file. `whole` says the text starts at the
 * file's start; otherwise its first line may be cut and is skipped. `null` when no message fits in it.
 */
export function lastTurn(text: string, whole: boolean): Turn | null {
	const lines = text.split('\n');
	const first = whole ? 0 : 1;
	for (let i = lines.length - 1; i >= first; i--) {
		const line = lines[i]?.trim() ?? '';
		if (line === '') continue;
		let entry: SessionEntry;
		try {
			entry = JSON.parse(line) as SessionEntry;
		} catch {
			continue;
		}
		if (entry.type !== 'message' || entry.message === undefined) continue;
		const { role, stopReason, content } = entry.message;
		if (role !== 'assistant') return 'busy';
		if (stopReason === 'stop') return 'done';
		if (stopReason === 'error') return 'failed';
		if (stopReason === 'aborted') return 'aborted';
		const calls = Array.isArray(content) ? content.filter(c => c.type === 'toolCall') : [];
		return calls.some(c => c.name === 'ask') ? 'ask' : 'busy';
	}
	return null;
}

/** What the pane shows. A pending question wins over output still arriving. */
export function paneState(pane: Pane): PaneState {
	if (pane.exited) return 'exited';
	if (!pane.agent) return 'shell';
	if (pane.turn === 'ask') return 'ask';
	if (pane.working) return 'working';
	if (pane.turn === 'failed' || pane.turn === 'aborted' || pane.turn === 'done') return pane.turn;
	if (pane.turn === 'busy' && pane.quietMs < BUSY_STALE_MS) return 'working';
	return 'idle';
}

/** States that wait for the user: a question to answer or a failed turn to look at. */
export function needsYou(state: PaneState): boolean {
	return state === 'ask' || state === 'failed';
}

/**
 * Panes that need the user first, then the other agents, then shells; within each group by host,
 * session and pane, so rows stay put while states and activity change.
 */
export function orderPanes(panes: readonly Pane[], hostOrder: readonly string[]): Pane[] {
	const group = (p: Pane): number => {
		const state = paneState(p);
		return needsYou(state) ? 0 : state === 'shell' || state === 'exited' ? 2 : 1;
	};
	return [...panes].sort(
		(a, b) =>
			group(a) - group(b) ||
			hostOrder.indexOf(a.host) - hostOrder.indexOf(b.host) ||
			a.session.localeCompare(b.session) ||
			a.pane - b.pane
	);
}

/** Where a pane lives, `host · session`, the session left out when it only repeats the host's name. */
export function place(pane: Pane, hostLabel: string): string {
	return pane.session === hostLabel ? hostLabel : `${hostLabel} · ${pane.session}`;
}

/** The folder a path names: its last part, `~` for a home directory. */
export function folder(cwd: string): string {
	const parts = cwd.split('/').filter(Boolean);
	if (parts.length === 0) return cwd === '' ? '' : '/';
	if (parts.length === 2 && (parts[0] === 'Users' || parts[0] === 'home')) return '~';
	return parts[parts.length - 1] ?? '';
}

/** How long ago, in plain Korean. */
export function ago(ms: number): string {
	const s = Math.floor(ms / 1000);
	if (s < 10) return '방금';
	if (s < 60) return `${s}초 전`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}분 전`;
	const h = Math.floor(m / 60);
	if (h < 24) return `${h}시간 전`;
	return `${Math.floor(h / 24)}일 전`;
}

/** The last `lines` lines of captured output, without trailing blank lines. */
export function tail(output: string, lines: number): string {
	const all = output.replace(/\s+$/, '').split('\n');
	return all.slice(-lines).join('\n');
}

/** Quotes one word for a POSIX shell. */
export function shellQuote(word: string): string {
	return `'${word.replaceAll("'", `'\\''`)}'`;
}

/**
 * Reads the hosts from the command line: `--self LABEL` names this machine,
 * every other word is a peer `SSH-ALIAS[=LABEL]`.
 */
export function parseArgs(argv: readonly string[], hostname: string): HostSpec[] {
	let self = hostname;
	const peers: HostSpec[] = [];
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i] ?? '';
		if (arg === '--self') {
			const label = argv[++i];
			if (label === undefined || label === '') throw new Error('--self 다음에 이름이 필요합니다');
			self = label;
		} else if (arg.startsWith('-')) {
			throw new Error(`모르는 옵션입니다: ${arg}`);
		} else {
			const eq = arg.indexOf('=');
			const ssh = eq < 0 ? arg : arg.slice(0, eq);
			const label = eq < 0 ? arg : arg.slice(eq + 1);
			if (ssh === '' || label === '') throw new Error(`호스트 형식이 잘못됐습니다: ${arg}`);
			peers.push({ id: `p${peers.length + 1}`, label, ssh });
		}
	}
	return [{ id: 'self', label: self, ssh: null }, ...peers];
}
