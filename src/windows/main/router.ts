// Where a capture goes, decided after it has been transcribed rather than by which key started it.
//
// One capture, one transcript, one decision: the bar and dictation both end here, so there is a single
// place that knows what Bol does with something it heard. It is a pure function deliberately -- no audio,
// no network, no Electron -- which is what lets it be tested from a table of transcripts (router.test.ts).
//
// The routes it does not have yet (a letter pressed during the capture, a spoken command, a task, a memory,
// TypeSafe's Jev) each become one more case in the order below, above the default and below the gates. The
// order is the design: docs/voice-routing.md explains why it is this way round.

/** Where a capture can end up. The rest of docs/voice-routing.md's routes arrive with their phases. */
export type RouteName = 'discard' | 'dictate' | 'ask'

export type Capture = {
	/** What the recognizer finally heard. */
	text: string
	/** How long the capture ran, and how much of it held speech (voice-activity.ts). */
	capturedMs: number
	voicedMs: number
	longestRunMs: number
	/**
	 * The route this capture was started for. A dictation hold is `dictate`, because holding the key is
	 * already the choice; the bar leaves it null and takes the default.
	 */
	startedAs: RouteName | null
}

/** How much has to be there before a capture is worth acting on. All of them are settings. */
export type Gates = {
	minimumCaptureMs: number
	minimumVoicedMs: number
	minimumRunMs: number
}

export type Decision = {
	route: RouteName
	/** The transcript as the route should receive it. */
	text: string
	/** Why this route won: what the log says and what Settings will show. */
	reason: string
}

/** What a recognizer returns when given almost nothing. Nobody dictates a bracketed marker. */
const MARKER = /^[[(<{].*[\])>}]$/u
/**
 * Words a recognizer reaches for when it has nearly nothing to go on. They are all real words someone
 * might mean, so this list only counts against a capture that also held almost no voice -- never on its
 * own. "Yes", "no" and "okay" are deliberately absent: they are short, they are answers, and throwing one
 * away would be worse than passing a cough through.
 */
const FILLERS = new Set([
	'uh',
	'um',
	'erm',
	'hm',
	'hmm',
	'mm',
	'mhm',
	'ah',
	'oh',
	'eh',
	'you',
	'thank you',
	'thanks',
	'thank you very much',
	'bye',
])
/** Under this much speech, a filler word is the recognizer guessing rather than something anyone said. */
const FILLER_VOICED_MS = 600

/** Lowercased, punctuation dropped, spaces collapsed. Apostrophes stay, so "don't" is still one word. */
export function normalise({ text }: { text: string }): string {
	return text
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\s']/gu, ' ')
		.replace(/\s+/g, ' ')
		.trim()
}

export function route({
	capture,
	gates,
	defaultRoute,
}: {
	capture: Capture
	gates: Gates
	defaultRoute: RouteName
}): Decision {
	const text = capture.text.trim()
	const words = normalise({ text })
	const discard = ({ reason }: { reason: string }): Decision => ({ route: 'discard', text, reason })

	// 1. Nothing worth acting on. The audio is checked before the words, because a transcript can read
	//    perfectly well and still be the recognizer's best guess at a cough.
	if (words === '') return discard({ reason: 'nothing was heard' })
	if (capture.capturedMs < gates.minimumCaptureMs) return discard({ reason: 'too short to be speech' })
	if (capture.voicedMs < gates.minimumVoicedMs) return discard({ reason: 'no voice in the capture' })
	if (capture.longestRunMs < gates.minimumRunMs) return discard({ reason: 'a noise, not a word' })
	if (MARKER.test(text)) return discard({ reason: 'the recognizer heard silence' })
	if (FILLERS.has(words) && capture.voicedMs < FILLER_VOICED_MS) {
		return discard({ reason: 'a filler word on almost no voice' })
	}

	// 2. A route key pressed during the capture, 3. a spoken command, 4. Jev. Their phases add them here.

	// 5. What the capture was started for, when the binding or the key said.
	if (capture.startedAs != null) {
		return { route: capture.startedAs, text, reason: 'what this capture was started for' }
	}

	// 6. Otherwise the default.
	return { route: defaultRoute, text, reason: 'the default route' }
}
