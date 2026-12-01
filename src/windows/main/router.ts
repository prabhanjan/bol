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
export type RouteName = 'discard' | 'dictate' | 'copy' | 'ask' | 'task' | 'command'

/** As much of a command as the router needs to know: what it is called and what you say to reach it. */
export type CommandPhrases = { name: string; say: string[] }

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
	/**
	 * The route picked by hand for this capture, with one of the bar's buttons. Nothing is guessing here,
	 * so it beats everything below it, the command phrases included. Pressing the shortcut again leaves it
	 * null on purpose: that ending is the default one, and the default is where commands get their look.
	 */
	chosenAs?: RouteName | null
	/**
	 * Typed rather than spoken (`--say`, and the tray). There is no audio to measure and nobody mistypes a
	 * sentence by brushing a key, so the gates that guard against a stray trigger do not apply to it.
	 */
	isTyped?: boolean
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
	/** Which command to run, when the route is `command`. */
	command?: string
	/** Whatever was said after the matched phrase, in the words the speaker used. */
	argument?: string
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

/** Phrases shorter than this must match exactly: "task" and "tasks" are too close to guess between. */
const EXACT_UNDER = 8
/** One character of slack per this many, because a recognizer spells the same phrase two ways. */
const SLACK_PER = 8

/**
 * How far apart two strings are, in single-character edits, giving up as soon as it passes `limit`. That
 * is all the answer anyone here needs, and stopping early keeps a long transcript cheap.
 */
function distance({ one, two, limit }: { one: string; two: string; limit: number }): number {
	if (Math.abs(one.length - two.length) > limit) return limit + 1
	let previous = Array.from({ length: two.length + 1 }, (_unused, at) => at)
	for (let a = 1; a <= one.length; a++) {
		const row = [a]
		let best = a
		for (let b = 1; b <= two.length; b++) {
			const cost = one[a - 1] === two[b - 1] ? 0 : 1
			row.push(Math.min(previous[b]! + 1, row[b - 1]! + 1, previous[b - 1]! + cost))
			best = Math.min(best, row[b]!)
		}
		if (best > limit) return limit + 1
		previous = row
	}
	return previous[two.length]!
}

/**
 * The transcript as normalised words, each remembering the whitespace-separated token it came from, so the
 * words after a matched phrase can be handed on exactly as they were said -- capitals, punctuation and all.
 * A task called "Buy milk at Tesco" should not arrive as "buy milk at tesco".
 */
function wordsOf({ tokens }: { tokens: string[] }): { word: string; token: number }[] {
	const words: { word: string; token: number }[] = []
	tokens.forEach((token, index) => {
		for (const word of normalise({ text: token }).split(' ')) {
			if (word !== '') words.push({ word, token: index })
		}
	})
	return words
}

export type Match = { name: string; phrase: string; argument: string }

/** The command whose phrase opens what was said, if any. The longest phrase that fits wins. */
export function matchCommand({ text, commands }: { text: string; commands: CommandPhrases[] }): Match | null {
	const tokens = text.split(/\s+/).filter((token) => token !== '')
	const words = wordsOf({ tokens })
	let best: Match | null = null
	for (const command of commands) {
		for (const said of command.say) {
			const phrase = normalise({ text: said })
			if (phrase === '') continue
			const count = phrase.split(' ').length
			if (count > words.length) continue
			// "open hosts file" beats "open hosts", so a shorter phrase never displaces a longer one.
			if (best != null && best.phrase.length >= phrase.length) continue
			const candidate = words
				.slice(0, count)
				.map((word) => word.word)
				.join(' ')
			const limit = phrase.length < EXACT_UNDER ? 0 : Math.floor(phrase.length / SLACK_PER)
			if (distance({ one: candidate, two: phrase, limit }) > limit) continue
			const rest = words[count]?.token ?? tokens.length
			best = { name: command.name, phrase, argument: tokens.slice(rest).join(' ') }
		}
	}
	return best
}

export function route({
	capture,
	gates,
	defaultRoute,
	commands,
}: {
	capture: Capture
	gates: Gates
	defaultRoute: RouteName
	commands: CommandPhrases[]
}): Decision {
	const text = capture.text.trim()
	const words = normalise({ text })
	const discard = ({ reason }: { reason: string }): Decision => ({ route: 'discard', text, reason })

	// 1. Nothing worth acting on. The audio is checked before the words, because a transcript can read
	//    perfectly well and still be the recognizer's best guess at a cough. A typed request skips all of
	//    it but the empty check: there is no audio to judge, and nobody types a sentence by accident.
	if (words === '') return discard({ reason: 'nothing was heard' })
	if (capture.isTyped !== true) {
		if (capture.capturedMs < gates.minimumCaptureMs) return discard({ reason: 'too short to be speech' })
		if (capture.voicedMs < gates.minimumVoicedMs) return discard({ reason: 'no voice in the capture' })
		if (capture.longestRunMs < gates.minimumRunMs) return discard({ reason: 'a noise, not a word' })
		if (MARKER.test(text)) return discard({ reason: 'the recognizer heard silence' })
		if (FILLERS.has(words) && capture.voicedMs < FILLER_VOICED_MS) {
			return discard({ reason: 'a filler word on almost no voice' })
		}
	}

	// 2. A route chosen by hand, with the pick shortcut. The gates still come first -- a capture nobody
	//    spoke into has nothing to choose between -- but nothing after this gets a say.
	if (capture.chosenAs != null) {
		return { route: capture.chosenAs, text, reason: 'you chose where it goes' }
	}

	// 2b. A route key pressed during the capture. Its phase adds it here.

	// 3. What the capture was started for. Holding the dictation key is a decision already made, so it
	//    comes before the phrases: otherwise you could never dictate the words "open the hosts file".
	if (capture.startedAs != null) {
		return { route: capture.startedAs, text, reason: 'what this capture was started for' }
	}

	// 4. A command phrase at the start of what was said, with the rest of it as the argument.
	const matched = matchCommand({ text, commands })
	if (matched != null) {
		return {
			route: 'command',
			text,
			command: matched.name,
			argument: matched.argument,
			reason: `the phrase "${matched.phrase}"`,
		}
	}

	// 5. Jev, when it is the router. Its phase adds it here.

	// 6. Otherwise the default.
	return { route: defaultRoute, text, reason: 'the default route' }
}
