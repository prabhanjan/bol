// Getting words into whatever app the person was in. Shared by the two things that dictate: holding the
// dictation key (dictation.ts) and speaking into the bar (main.ts).
//
// There is one rule here worth keeping in mind. The clipboard is written *first*, every time, before
// anything is pressed. A paste can fail for reasons Bol cannot see -- the window went away, the app
// refuses synthetic input, Windows would not hand the keyboard back -- and the words must survive all of
// them. They were spoken once and Bol is the only thing that has them.

import { clipboard } from 'electron'
import type { Control } from './control'

/** Give the pasted text a moment to arrive before putting the old clipboard back. */
const CLIPBOARD_RESTORE_MS = 400

export type Delivery = 'paste' | 'type'

/**
 * Put `text` where the keyboard is. Pasting is instant and works in every app; typing is there for people
 * who would rather Bol never touched the clipboard.
 *
 * `keepsClipboard` is the difference between the two callers. Dictation types into the box you were
 * already in, so it puts your old clipboard back once the paste has landed. The bar cannot be as sure
 * where its paste went, so it leaves the words on the clipboard for you to put somewhere yourself.
 */
export async function deliverText({
	text,
	control,
	delivery,
	keepsClipboard,
}: {
	text: string
	control: Control
	delivery: Delivery
	keepsClipboard: boolean
}): Promise<void> {
	if (delivery === 'type') {
		// Still on the clipboard first: typing is the slowest way to find out an app refuses input.
		if (keepsClipboard) clipboard.writeText(text)
		const typed = await control.run({ action: { name: 'type', text } })
		if (typed.isError) throw new Error(typed.text)
		return
	}
	const kept = keepsClipboard ? null : await clipboard.readText()
	clipboard.writeText(text)
	const pasted = await control.run({ action: { name: 'key', text: 'ctrl+v' } })
	if (kept != null) {
		setTimeout(() => {
			// Only put the old clipboard back if nothing else has claimed it since.
			void Promise.resolve(clipboard.readText()).then((now) => {
				if (now === text) clipboard.writeText(kept)
			})
		}, CLIPBOARD_RESTORE_MS)
	}
	if (pasted.isError) throw new Error(pasted.text)
}
