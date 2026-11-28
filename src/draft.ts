// Key editing adapted from tern-sdk's examples/chat-draft.ts (MIT, Stencil Labs).
import type { EditEvent, Key } from '@stencil-hq/tern';

/** The composer's text and UTF-16 caret offset. */
export interface Draft {
	text: string;
	cursor: number;
}

/** Moves a UTF-16 caret by one code point, without splitting a surrogate pair. */
function step(text: string, cursor: number, direction: -1 | 1): number {
	if (direction === 1)
		return Math.min(text.length, cursor + ((text.codePointAt(cursor) ?? 0) > 0xffff ? 2 : 1));
	const last = text.charCodeAt(cursor - 1);
	const first = text.charCodeAt(cursor - 2);
	return Math.max(0, cursor - (last >= 0xdc00 && last <= 0xdfff && first >= 0xd800 && first <= 0xdbff ? 2 : 1));
}

/** Applies an editing key; Enter's sending is the caller's. Shift+Enter breaks the line. */
export function editDraft(draft: Draft, key: Key): void {
	const { text, cursor } = draft;
	if (key.name === 'backspace' && cursor > 0) {
		draft.cursor = step(text, cursor, -1);
		draft.text = text.slice(0, draft.cursor) + text.slice(cursor);
	} else if (key.name === 'delete') {
		draft.text = text.slice(0, cursor) + text.slice(step(text, cursor, 1));
	} else if (key.name === 'left') {
		draft.cursor = step(text, cursor, -1);
	} else if (key.name === 'right') {
		draft.cursor = step(text, cursor, 1);
	} else if (key.name === 'home' || (key.ctrl && key.name === 'a')) {
		draft.cursor = 0;
	} else if (key.name === 'end' || (key.ctrl && key.name === 'e')) {
		draft.cursor = text.length;
	} else {
		const inserted = key.name === 'enter' ? '\n' : key.name === 'paste' ? key.text : key.ctrl || key.alt || key.meta ? undefined : key.text;
		if (inserted !== undefined) {
			draft.text = text.slice(0, cursor) + inserted + text.slice(cursor);
			draft.cursor += inserted.length;
		}
	}
}

/** Applies Tern's native edit; false when the draft changed since Tern saw it. */
export function applyEdit(draft: Draft, edit: Pick<EditEvent, 'from' | 'to' | 'text' | 'cursor' | 'len'>): boolean {
	if (edit.len !== draft.text.length) return false;
	draft.text = draft.text.slice(0, edit.from) + edit.text + draft.text.slice(edit.to);
	draft.cursor = Math.max(0, Math.min(edit.cursor, draft.text.length));
	return true;
}
