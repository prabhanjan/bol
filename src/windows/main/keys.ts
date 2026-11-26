// Key names to Windows virtual-key codes, and the parsing of combinations like "ctrl+shift+a".
//
// A port of KeyCombo in src/swift/control/control-action.swift, which does the same against macOS key
// codes. The model writes the same combinations on both platforms, so "cmd" is accepted here and means
// the Windows key — but anything a model asks for as cmd+C is really ctrl+C on Windows, so the two
// clipboard-ish modifiers are kept apart deliberately: cmd is Win, ctrl is Ctrl.

export type Modifier = 'control' | 'alt' | 'shift' | 'windows'

export type KeyCombo = {
	/** null when the combination is only modifiers ("shift"), as for a modified click. */
	key: number | null
	modifiers: Modifier[]
}

export const MODIFIER_KEYS: Record<Modifier, number> = {
	control: 0x11,
	alt: 0x12,
	shift: 0x10,
	windows: 0x5b,
}

const MODIFIER_NAMES: Record<string, Modifier> = {
	ctrl: 'control',
	control: 'control',
	alt: 'alt',
	option: 'alt',
	opt: 'alt',
	shift: 'shift',
	win: 'windows',
	windows: 'windows',
	super: 'windows',
	meta: 'windows',
	cmd: 'windows',
	command: 'windows',
}

const KEYS: Record<string, number> = {
	backspace: 0x08,
	delete: 0x08, // what people mean by Delete on a Mac keyboard
	tab: 0x09,
	clear: 0x0c,
	return: 0x0d,
	enter: 0x0d,
	pause: 0x13,
	capslock: 0x14,
	escape: 0x1b,
	esc: 0x1b,
	space: 0x20,
	pageup: 0x21,
	page_up: 0x21,
	pagedown: 0x22,
	page_down: 0x22,
	end: 0x23,
	home: 0x24,
	left: 0x25,
	up: 0x26,
	right: 0x27,
	down: 0x28,
	printscreen: 0x2c,
	insert: 0x2d,
	forwarddelete: 0x2e,
	del: 0x2e,
	apps: 0x5d,
	menu: 0x5d,
	numlock: 0x90,
	scrolllock: 0x91,
	// Punctuation, at its place on a US layout.
	semicolon: 0xba,
	';': 0xba,
	equal: 0xbb,
	'=': 0xbb,
	plus: 0xbb, // with shift, added below
	comma: 0xbc,
	',': 0xbc,
	minus: 0xbd,
	'-': 0xbd,
	period: 0xbe,
	'.': 0xbe,
	slash: 0xbf,
	'/': 0xbf,
	grave: 0xc0,
	'`': 0xc0,
	leftbracket: 0xdb,
	'[': 0xdb,
	backslash: 0xdc,
	'\\': 0xdc,
	rightbracket: 0xdd,
	']': 0xdd,
	quote: 0xde,
	"'": 0xde,
}

/**
 * Keys that can be held down to dictate. Deliberately a short list of keys that type nothing on their own,
 * so holding one cannot leave stray characters in the app being dictated into. These are the side-specific
 * virtual keys (VK_RCONTROL and friends), which is what reading live key state needs — the generic VK_CONTROL
 * above cannot tell the two Ctrl keys apart.
 */
export const DICTATION_KEYS: Record<string, { code: number; title: string }> = {
	rightcontrol: { code: 0xa3, title: 'Right Ctrl' },
	leftcontrol: { code: 0xa2, title: 'Left Ctrl' },
	rightalt: { code: 0xa5, title: 'Right Alt' },
	rightshift: { code: 0xa1, title: 'Right Shift' },
	capslock: { code: 0x14, title: 'Caps Lock' },
	f13: { code: 0x7c, title: 'F13' },
	pause: { code: 0x13, title: 'Pause' },
	scrolllock: { code: 0x91, title: 'Scroll Lock' },
}

for (let index = 0; index <= 9; index++) KEYS[String(index)] = 0x30 + index
for (let index = 0; index < 26; index++) KEYS[String.fromCharCode(97 + index)] = 0x41 + index
for (let index = 1; index <= 24; index++) KEYS[`f${index}`] = 0x6f + index

/**
 * Parses "cmd+shift+a", "return" or "shift". Returns null when a part is neither a modifier nor a key it
 * knows, or when more than one key is named: the caller tells the model rather than pressing something
 * that was not asked for.
 */
export function parseCombo({ text }: { text: string }): KeyCombo | null {
	let parts = text.toLowerCase().split('+')
	// "ctrl++" means control and the plus key.
	if (parts.length >= 2 && parts.slice(-2).every((part) => part === '')) parts = [...parts.slice(0, -2), 'plus']
	parts = parts.map((part) => part.trim())
	if (parts.length === 0 || parts.some((part) => part === '')) return null

	const modifiers: Modifier[] = []
	let key: number | null = null
	for (const part of parts) {
		const modifier = MODIFIER_NAMES[part]
		if (modifier != null) {
			if (!modifiers.includes(modifier)) modifiers.push(modifier)
			continue
		}
		const code = KEYS[part]
		if (code == null || key != null) return null
		key = code
		// The plus key is shift and equals.
		if (part === 'plus' && !modifiers.includes('shift')) modifiers.push('shift')
	}
	return { key, modifiers }
}
