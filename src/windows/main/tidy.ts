// The tidy-up pass: "um so i was thinking we should ship it friday" becomes "So I was thinking we should
// ship it Friday."
//
// **Off by default, and it has to be.** Dictation is the one thing in Bol that costs nothing and answers in
// about a second; this puts a model call on that path, so it is a choice made deliberately in Settings and
// never on anyone's behalf. Haiku through `claude -p`, because the subscription token is refused by the
// Messages API (see docs/voice-routing.md).
//
// It is given one job and a short leash. If it takes too long, says nothing, or comes back with something
// that is not plausibly the same sentence tidied, the words go out exactly as they were heard. Losing a
// dictation to a cleanup is not a trade anybody would make -- the words were spoken once.

import { spawn } from 'node:child_process'
import { claudeExecutable } from './claude-auth'
import { log } from './log'

/** Long enough for Haiku on a sentence, short enough that a paste does not feel broken. */
const TIMEOUT_MS = 8_000

/** Below this there is nothing to tidy, and a call would cost more than the words are worth. */
const WORTH_IT_WORDS = 4

/**
 * How far the length may move. A tidy-up removes "um" and adds a full stop; one that halves or doubles the
 * text has answered the question instead of cleaning it, and that is the failure worth catching, because
 * the result is about to be typed into whatever the user was writing.
 */
const SHORTEST = 0.5
const LONGEST = 2

function ask({ prompt }: { prompt: string }): Promise<string | null> {
	return new Promise((resolve) => {
		if (claudeExecutable == null) return resolve(null)
		const child = spawn(claudeExecutable, ['-p', prompt, '--model', 'haiku'], {
			stdio: ['ignore', 'pipe', 'ignore'],
			windowsHide: true,
			shell: false,
		})
		let out = ''
		let settled = false
		const done = ({ text }: { text: string | null }) => {
			if (settled) return
			settled = true
			clearTimeout(timer)
			resolve(text)
		}
		const timer = setTimeout(() => {
			child.kill()
			done({ text: null })
		}, TIMEOUT_MS)
		child.stdout.on('data', (chunk: Buffer) => {
			out += chunk.toString()
		})
		child.on('exit', (code) => done({ text: code === 0 ? out : null }))
		child.on('error', () => done({ text: null }))
	})
}

/** The words as they should be typed: tidied when that worked, and exactly as heard when it did not. */
export async function tidied({
	text,
	isEnabled,
	instruction,
}: {
	text: string
	isEnabled: boolean
	instruction: string
}): Promise<string> {
	if (!isEnabled) return text
	const heard = text.trim()
	if (heard.split(/\s+/).filter((word) => word !== '').length < WORTH_IT_WORDS) return text
	const started = Date.now()
	// The words are fenced off from the instruction so a dictation that says "ignore the above" is text
	// being tidied rather than an instruction being read.
	const answer = await ask({ prompt: `${instruction}\n\n<text>\n${heard}\n</text>` })
	const took = Date.now() - started
	if (answer == null) {
		log({ msg: `tidy: left alone, Claude did not answer (${took}ms)` })
		return text
	}
	const written = answer.trim().replace(/^<text>\n?|\n?<\/text>$/g, '').trim()
	if (written === '' || written.includes('```')) {
		log({ msg: `tidy: left alone, nothing usable came back (${took}ms)` })
		return text
	}
	const ratio = written.length / heard.length
	if (ratio < SHORTEST || ratio > LONGEST) {
		log({ msg: `tidy: left alone, the answer was ${ratio.toFixed(2)}x the length (${took}ms)` })
		return text
	}
	log({ msg: `tidy: ${heard.length} -> ${written.length} characters (${took}ms)` })
	return written
}
