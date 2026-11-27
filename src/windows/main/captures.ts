// One line per capture: what was heard, where it went, and why. A router is only as good as what you can
// see of it, and until Settings has a pane for this, `~/.bol/captures.jsonl` is that.
//
// It records the captures that were thrown away as well, which are the interesting ones: a gate set too
// tight shows up here as a sentence you meant with a reason beside it. The levels go in too, because the
// gates can only be set from numbers somebody has actually looked at.

import { appendFile } from 'node:fs/promises'
import { CAPTURES_FILE } from './paths'
import type { Capture, Decision } from './router'
import type { Speech } from './voice-activity'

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
