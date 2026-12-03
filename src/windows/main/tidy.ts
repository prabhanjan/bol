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
//
// **What this costs is not small, and it is not the words.** Measured on a 40-word dictation: 49,400 input
// tokens, of which about 120 were the sentence. The rest is Claude Code's own system prompt, tool
// definitions, settings and MCP config, shipped in full to fix some punctuation. `isLeanPrompt` cuts that
// to about 27,900 by giving the call its own system prompt and refusing it the settings, the MCP servers
// and the tools it was never going to use; the floor under that is the harness itself, and the only way
// below it is the Messages API, which refuses this subscription token (docs/voice-routing.md, "Decided").
//
// Every call is weighed and written to the ledger (spend.ts), because a setting whose effect you cannot
// see is not a setting, it is a rumour.

import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { claudeExecutable } from './claude-auth'
import { log } from './log'
import { logSpend } from './spend'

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

/**
 * What the CLI reports about its own call. Read rather than reckoned: a price list in this file would be
 * wrong the week the prices change, and wrong without saying so.
 */
type Reported = {
	result?: string
	usage?: {
		input_tokens?: number
		cache_creation_input_tokens?: number
		cache_read_input_tokens?: number
		output_tokens?: number
	}
	total_cost_usd?: number
}

/**
 * The flags that stop a sentence-tidy carrying a coding agent's whole world in front of it. `--system-prompt`
 * replaces Claude Code's preset rather than adding to it; the other three refuse the call the user's
 * settings, their MCP servers and the tools it has no use for. `cwd` is given explicitly for the same
 * reason: left alone it inherits wherever Bol was started from, and a CLAUDE.md sitting in that folder
 * would be read into a call about punctuation.
 */
function leanFlags({ instruction }: { instruction: string }): string[] {
	return [
		'--system-prompt',
		instruction,
		'--strict-mcp-config',
		'--setting-sources',
		'',
		'--restricted',
		'--exclude-dynamic-system-prompt-sections',
	]
}

function ask({
	prompt,
	model,
	lean,
}: {
	prompt: string
	model: string
	lean: string[] | null
}): Promise<Reported | null> {
	return new Promise((resolve) => {
		if (claudeExecutable == null) return resolve(null)
		const args = ['-p', prompt, '--model', model, '--output-format', 'json', ...(lean ?? [])]
		const child = spawn(claudeExecutable, args, {
			stdio: ['ignore', 'pipe', 'ignore'],
			windowsHide: true,
			shell: false,
			cwd: tmpdir(),
		})
		let out = ''
		let settled = false
		const done = ({ text }: { text: string | null }) => {
			if (settled) return
			settled = true
			clearTimeout(timer)
			if (text == null) return resolve(null)
			try {
				resolve(JSON.parse(text) as Reported)
			} catch {
				// A tidy that cannot be read is a tidy that did not happen; the words go out as heard.
				resolve(null)
			}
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
	model = 'haiku',
	isLeanPrompt = true,
}: {
	text: string
	isEnabled: boolean
	instruction: string
	model?: string
	isLeanPrompt?: boolean
}): Promise<string> {
	if (!isEnabled) return text
	const heard = text.trim()
	if (heard.split(/\s+/).filter((word) => word !== '').length < WORTH_IT_WORDS) return text
	const started = Date.now()
	// The words are fenced off from the instruction so a dictation that says "ignore the above" is text
	// being tidied rather than an instruction being read.
	const reported = await ask({
		prompt: `${instruction}\n\n<text>\n${heard}\n</text>`,
		model,
		lean: isLeanPrompt ? leanFlags({ instruction }) : null,
	})
	const took = Date.now() - started
	if (reported == null) {
		log({ msg: `tidy: left alone, Claude did not answer (${took}ms)` })
		return text
	}
	// Weighed whatever becomes of the answer. A call that was paid for and then thrown away is exactly the
	// one worth seeing in the ledger: cost with nothing to show for it.
	const used = reported.usage ?? {}
	logSpend({
		line: {
			at: new Date().toISOString(),
			kind: 'tidy',
			model,
			inputTokens: used.input_tokens ?? 0,
			cacheWriteTokens: used.cache_creation_input_tokens ?? 0,
			cacheReadTokens: used.cache_read_input_tokens ?? 0,
			outputTokens: used.output_tokens ?? 0,
			usd: typeof reported.total_cost_usd === 'number' ? reported.total_cost_usd : null,
			ms: took,
			textChars: heard.length,
			...(isLeanPrompt ? { isLean: true } : {}),
		},
	})
	const answer = reported.result ?? ''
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
