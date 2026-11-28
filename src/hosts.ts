import {
	type HostSpec,
	type Pane,
	parseTurnRecords,
	parseWindows,
	SNAPSHOT_SEPARATOR,
	shellQuote,
	TURN_SEPARATOR,
	type TurnRecord,
	WINDOW_SEPARATOR,
	windowKeys,
} from './model.ts';

/** How long one command on a host may take before it counts as failed. */
const TIMEOUT_MS = 10_000;

/**
 * `tern` lives in `~/.local/bin` on our hosts, which ssh's non-login shell lacks.
 * A pane's `TERN_PANE` would scope every command to its own window; `--window` says which.
 */
const PREFIX = 'PATH="$HOME/.local/bin:$PATH"; export PATH; unset TERN_PANE TERN_WINDOW_KEY; ';

/** One ssh connection per host, reused across the refreshes; macOS's temp dir is too long for its socket. */
const SSH_OPTIONS = [
	'-o', 'BatchMode=yes',
	'-o', 'ConnectTimeout=5',
	'-o', 'ServerAliveInterval=5',
	'-o', 'ServerAliveCountMax=2',
	'-o', 'ControlMaster=auto',
	'-o', 'ControlPath=/tmp/tern-hosts-%C',
	'-o', 'ControlPersist=120',
];

/** Runs a POSIX shell script on the host and returns its standard output. */
async function run(spec: HostSpec, script: string): Promise<string> {
	const full = PREFIX + script;
	const argv = spec.ssh === null ? ['sh', '-c', full] : ['ssh', ...SSH_OPTIONS, spec.ssh, full];
	const child = Bun.spawn(argv, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
	const timer = setTimeout(() => child.kill(), TIMEOUT_MS);
	try {
		const [out, err, code] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		if (code !== 0) {
			const reason = err.trim().split('\n').pop() || (child.signalCode ? '시간 초과' : `종료 코드 ${code}`);
			throw new Error(reason);
		}
		return out;
	} finally {
		clearTimeout(timer);
	}
}

/** `tern COMMAND --window KEY BLOCK`: commands only find blocks in the window they look at. */
function inPane(command: string, pane: Pane): string {
	return `tern ${command} --window ${shellQuote(pane.window)} ${pane.pane}`;
}

/** Every pane in every window on the host. */
export async function snapshot(spec: HostSpec): Promise<Pane[]> {
	const windows = windowKeys(await run(spec, 'tern inspect --json'));
	const script = windows
		.map(w => {
			const flag = `--window ${shellQuote(w)}`;
			return `tern inspect --json ${flag} && printf '${SNAPSHOT_SEPARATOR}' && tern ls --json ${flag} && printf '${WINDOW_SEPARATOR}'`;
		})
		.join(' && ');
	return parseWindows(spec.id, windows, await run(spec, script));
}

/** How much of a session file's end is read: enough to hold its last message in all but rare cases. */
export const TURN_TAIL_BYTES = 32_768;

/**
 * Each agent's session file size, and its last `TURN_TAIL_BYTES` when the size differs from `known`
 * (the size last read), so an unchanged file costs a `wc` and nothing more.
 */
export async function turns(
	spec: HostSpec,
	files: readonly { readonly pane: number; readonly file: string; readonly known: number }[]
): Promise<Map<number, TurnRecord>> {
	if (files.length === 0) return new Map();
	const script = files
		.map(f => {
			const file = shellQuote(f.file);
			return `s=$(wc -c < ${file} 2>/dev/null | tr -d ' '); s=\${s:-0}; printf '${TURN_SEPARATOR}%s %s\\n' ${f.pane} "$s"; [ "$s" = ${f.known} ] || tail -c ${TURN_TAIL_BYTES} ${file} 2>/dev/null`;
		})
		.join('; ');
	// A file gone since the snapshot fails its `tail`; its record still says size 0.
	return parseTurnRecords(await run(spec, `${script}; true`));
}

/** The last `lines` lines of the pane's screen as text, agent chats included. */
export function capture(spec: HostSpec, pane: Pane, lines: number): Promise<string> {
	return run(spec, `set -o pipefail; ${inPane('capture', pane)} --surfaces | tail -n ${lines}`);
}

/** Types `text` into the pane as a paste, then Enter. */
export async function sendText(spec: HostSpec, pane: Pane, text: string): Promise<void> {
	await run(spec, `${inPane('send', pane)} paste ${shellQuote(text)} && ${inPane('send', pane)} keys enter`);
}

/** Presses one key combination (`esc`, `enter`, `up`, …) in the pane. */
export async function sendKey(spec: HostSpec, pane: Pane, combo: string): Promise<void> {
	await run(spec, `${inPane('send', pane)} keys ${shellQuote(combo)}`);
}

/** Shows the pane in its window on its host. */
export async function focus(spec: HostSpec, pane: Pane): Promise<void> {
	await run(spec, inPane('focus', pane));
}
