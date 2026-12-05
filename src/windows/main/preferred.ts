// What you usually do with words spoken from this app.
//
// Bol already reads which window had the keyboard when the bar opened. After a few captures from the same
// app it also knows what you did with them -- nearly always dictate from the editor, nearly always Ask
// from the browser -- and saying so is worth a highlight on the button.
//
// **A highlight, never a changed default.** This document has twice decided not to build the thing that
// quietly guesses what you meant (see "What I would not build" in docs/voice-routing.md): a route that
// became something else because of a counter would be exactly that, and wrong expensively and silently.
// So the suggestion only ever draws a ring around a button you may then press.
//
// The counting rule is deliberately dull: at least three captures from the app, and a strict majority. No
// majority, no hint -- an app you treat two ways is an app Bol has nothing useful to say about.

import { readFileSync, writeFileSync } from 'node:fs'
import { log } from './log'
import { CHOICES_FILE } from './paths'

/** What a capture can be ended for. `dictate` is the shortcut's own ending; the rest are buttons. */
export type Ending = 'dictate' | 'copy' | 'ask' | 'task' | 'memory'

/** The endings worth highlighting: `dictate` is what pressing the shortcut again already does. */
export type Suggested = Exclude<Ending, 'dictate'>

/** How many times each ending was used for words from one app, keyed by its process name. */
export type Choices = Record<string, Partial<Record<Ending, number>>>

/** Below this, a habit is a coincidence. */
const ENOUGH = 3

/**
 * Where counting stops and halving begins, so a habit you have changed stops taking a hundred captures to
 * outvote. Halving keeps the shape of the old counts while letting the recent ones matter more.
 */
const CROWDED = 40

const ENDINGS: Ending[] = ['dictate', 'copy', 'ask', 'task', 'memory']

function totalOf({ counts }: { counts: Partial<Record<Ending, number>> }): number {
	return ENDINGS.reduce((sum, ending) => sum + (counts[ending] ?? 0), 0)
}

/**
 * The ending to highlight for this app, if there is an honest answer. `among` is what the bar is actually
 * drawing: a habit of pressing a button that is no longer on the bar is not a suggestion, it is a puzzle.
 */
export function suggestion({
	choices,
	app,
	among,
}: {
	choices: Choices
	app: string | null
	among: Suggested[]
}): Suggested | null {
	if (app == null || app === '') return null
	const counts = choices[app.toLowerCase()]
	if (counts == null) return null
	const total = totalOf({ counts })
	if (total < ENOUGH) return null
	let best: Ending | null = null
	for (const ending of ENDINGS) {
		if ((counts[ending] ?? 0) > (best == null ? 0 : (counts[best] ?? 0))) best = ending
	}
	if (best == null) return null
	// A strict majority, so two habits that are nearly even stay quiet.
	if ((counts[best] ?? 0) * 2 <= total) return null
	if (best === 'dictate') return null
	return among.includes(best) ? best : null
}

/** The counts with this capture added, and halved when one app has filled up. Pure: the file is below. */
export function remembered({
	choices,
	app,
	ending,
}: {
	choices: Choices
	app: string | null
	ending: Ending
}): Choices {
	if (app == null || app === '') return choices
	const key = app.toLowerCase()
	const counts = { ...(choices[key] ?? {}) }
	counts[ending] = (counts[ending] ?? 0) + 1
	if (totalOf({ counts }) > CROWDED) {
		for (const one of ENDINGS) {
			const was = counts[one]
			if (was != null) counts[one] = Math.round(was / 2)
		}
	}
	return { ...choices, [key]: counts }
}

/** Anything unreadable starts again from nothing: these are counters, not something to recover. */
export function readChoices(): Choices {
	try {
		const raw: unknown = JSON.parse(readFileSync(CHOICES_FILE, 'utf8'))
		if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) return {}
		const kept: Choices = {}
		for (const [app, counts] of Object.entries(raw as Record<string, unknown>)) {
			if (counts == null || typeof counts !== 'object') continue
			const one: Partial<Record<Ending, number>> = {}
			for (const ending of ENDINGS) {
				const count = (counts as Record<string, unknown>)[ending]
				if (typeof count === 'number' && Number.isFinite(count) && count > 0) one[ending] = Math.round(count)
			}
			if (Object.keys(one).length > 0) kept[app.toLowerCase()] = one
		}
		return kept
	} catch {
		return {}
	}
}

export function writeChoices({ choices }: { choices: Choices }) {
	try {
		writeFileSync(CHOICES_FILE, JSON.stringify(choices, null, '\t') + '\n')
	} catch (e) {
		log({ msg: `choices: could not be written (${e})` })
	}
}
