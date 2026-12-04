// One line per capture: what was heard, where it went, and why. A router is only as good as what you can
// see of it, and `~/.bol/captures.jsonl` is where that is kept. Settings reads it back in History.
//
// It records the captures that were thrown away as well, which are the interesting ones: a gate set too
// tight shows up here as a sentence you meant with a reason beside it. The levels go in too, because the
// gates can only be set from numbers somebody has actually looked at.
//
// This file is also, quietly, the only copy of anything you say. A capture is the one thing in Bol that
// cannot be produced a second time -- the words were spoken once, and whatever was done with them, right
// or wrong, this is where they can be found afterwards. That is worth more than the disk it costs.

import { appendFile, readFile, writeFile } from 'node:fs/promises'
import { CAPTURES_FILE } from './paths'
import type { Capture, Decision, RouteName } from './router'
import type { Speech } from './voice-activity'

/** How far back History reaches. Everything older stays in the file; this is only what Settings is sent. */
const HISTORY_LIMIT = 500

/** One capture as it is written down, and as History reads it back. */
export type CaptureLine = {
	at: string
	source: 'bar' | 'dictation'
	route: RouteName
	reason: string
	text: string
	/** Which command ran, when the route was `command`. */
	command?: string
}

/** Enough places to tell 0.006 from 0.0006, which is the difference between a room and a voice. */
function level({ rms }: { rms: number }): number {
	return Number(rms.toFixed(4))
}

export function logCapture({
	capture,
	decision,
	source,
	speech,
}: {
	capture: Capture
	decision: Decision
	source: 'bar' | 'dictation'
	speech: Speech
}) {
	const line = {
		at: new Date().toISOString(),
		source,
		route: decision.route,
		reason: decision.reason,
		text: decision.text,
		...(decision.command == null ? {} : { command: decision.command }),
		capturedMs: Math.round(capture.capturedMs),
		voicedMs: Math.round(capture.voicedMs),
		longestRunMs: Math.round(capture.longestRunMs),
		threshold: level({ rms: speech.threshold }),
		levels: Object.fromEntries(
			Object.entries(speech.levels).map(([point, rms]) => [point, level({ rms: rms as number })]),
		),
	}
	// Losing a log line is never worth failing a capture over.
	void appendFile(CAPTURES_FILE, JSON.stringify(line) + '\n').catch(() => {})
}

async function lines(): Promise<string[]> {
	try {
		return (await readFile(CAPTURES_FILE, 'utf8')).split('\n').filter((line) => line.trim() !== '')
	} catch {
		return []
	}
}

const ROUTES: RouteName[] = ['discard', 'dictate', 'copy', 'ask', 'task', 'memory', 'command']

/** Newest first, and only the fields History shows: the measurements stay in the file for setting gates. */
export async function readCaptures(): Promise<CaptureLine[]> {
	const all = await lines()
	return all
		.slice(-HISTORY_LIMIT)
		.reverse()
		.flatMap((line) => {
			try {
				const parsed = JSON.parse(line) as Record<string, unknown>
				const route = parsed['route']
				if (typeof parsed['at'] !== 'string') return []
				if (typeof route !== 'string' || !ROUTES.includes(route as RouteName)) return []
				return [
					{
						at: parsed['at'],
						source: parsed['source'] === 'dictation' ? ('dictation' as const) : ('bar' as const),
						route: route as RouteName,
						reason: typeof parsed['reason'] === 'string' ? parsed['reason'] : '',
						text: typeof parsed['text'] === 'string' ? parsed['text'] : '',
						...(typeof parsed['command'] === 'string' ? { command: parsed['command'] } : {}),
					},
				]
			} catch {
				// A half-written last line, or a file somebody edited. One bad line is not a broken history.
				return []
			}
		})
}

/** Drop one capture, found by the instant it was written. Rewritten whole: the file is a few hundred KB. */
export async function forgetCapture({ at }: { at: string }): Promise<void> {
	const kept = (await lines()).filter((line) => {
		try {
			return (JSON.parse(line) as { at?: unknown }).at !== at
		} catch {
			return true
		}
	})
	await writeFile(CAPTURES_FILE, kept.length === 0 ? '' : kept.join('\n') + '\n')
}

export async function forgetAllCaptures(): Promise<void> {
	await writeFile(CAPTURES_FILE, '')
}
