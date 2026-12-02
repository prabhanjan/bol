// The spoken dictionary: what you say, written the way you want it written.
//
// A recognizer hears "claude code", "tech shoe" and "arindam" and has no way to know that the first is a
// product, the second is a company and the third is a person. No model call can fix that reliably either --
// it is not a judgement, it is a list, and the list is yours. So this is a pass over the transcript before
// anything else looks at it: both capture paths assemble their words through it, which is why a correction
// shows up in the bar as you speak and in what dictation types, with one list behind both.
//
// It is a pure function of the text and the list, like the router, so dictionary.test.ts can hold the cases
// that matter rather than a microphone.

/** One correction: what the recognizer tends to hear, and what should be written instead. */
export type Replacement = { from: string; to: string }

/** Letters and digits in any script, so a boundary means the same in Hindi as in English. */
const WORD = '[\\p{L}\\p{N}]'

function escaped({ text }: { text: string }): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * The entries worth using, longest first. Longest matters: "claude code" and "claude" can both be in the
 * list, and a regex takes the first alternative that fits, so the longer phrase has to be offered first or
 * it could never win. A `from` repeated twice keeps the first one -- the list is read top down, and that is
 * the order Settings shows.
 */
function usable({ entries }: { entries: Replacement[] }): Replacement[] {
	const seen = new Set<string>()
	const kept: Replacement[] = []
	for (const entry of entries) {
		const from = entry.from.trim()
		if (from === '') continue
		const key = from.toLowerCase()
		if (seen.has(key)) continue
		seen.add(key)
		kept.push({ from, to: entry.to })
	}
	return kept.sort((one, two) => two.from.length - one.from.length)
}

/**
 * The transcript with every correction applied, once each, in one pass -- so a replacement is never itself
 * replaced: "ios" -> "iOS" cannot then match an entry for "os". Matching ignores case and only fires on
 * whole words, because "cat" should not turn "category" into something else. What is written is the
 * replacement exactly as you typed it, capitals and all; that is the whole point of having the list.
 */
export function correct({ text, entries }: { text: string; entries: Replacement[] }): string {
	const list = usable({ entries })
	if (list.length === 0 || text === '') return text
	const byWord = new Map(list.map((entry) => [entry.from.toLowerCase(), entry.to]))
	// Each alternative carries its own edge guards, because whether there is an edge to guard depends on
	// the phrase: "c++" ends in punctuation, and demanding a non-word character after it would be asking
	// about the "+" rather than the word.
	const alternatives = list.map((entry) => {
		const from = escaped({ text: entry.from })
		const before = new RegExp(`^${WORD}`, 'u').test(entry.from) ? `(?<!${WORD})` : ''
		const after = new RegExp(`${WORD}$`, 'u').test(entry.from) ? `(?!${WORD})` : ''
		return `${before}${from}${after}`
	})
	const pattern = new RegExp(`(?:${alternatives.join('|')})`, 'giu')
	return text.replace(pattern, (found) => byWord.get(found.toLowerCase()) ?? found)
}
