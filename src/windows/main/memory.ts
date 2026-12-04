// Writing something down so it is still usable in six weeks.
//
// This is the one route where the raw transcript genuinely is not good enough. "um so remember that uh I
// always want the installer signed before it ships" is a thing you said; it is not a memory anybody can
// read back. So one small model call reshapes it -- and that is all the model does.
//
// **The model shapes text. The host writes the file.** Haiku is asked for a name, a one-line description,
// a type and the fact, and gets nowhere near the disk: this file picks the filename, writes the Markdown
// and appends the one-line pointer to `MEMORY.md` itself. That is what keeps the index right when the
// answer comes back odd -- and an answer that comes back odd still becomes a memory, because the words
// were spoken once. Nothing here can lose a capture; the worst it can do is file one badly.
//
// The shape is not Bol's invention. The brain points Claude Code's own auto-memory at `~/.bol/memory`
// (src/typescript/session.ts), so a memory Bol writes and one Claude writes are the same kind of file and
// sit in the same index. `metadata.source` is the only thing added, so "who wrote this one" has an answer
// when both have been writing into the same folder.
//
// **Haiku through `claude -p`, not the Messages API.** A direct `POST /v1/messages` with this subscription
// token answers 429 every time -- not 401, so the token is fine and the path is simply throttled past
// being usable. Settled in docs/voice-routing.md; do not retry it. Measured cost through the CLI: $0.0058
// cold and $0.0014 warm, because Claude Code sends about 27,000 tokens of its own scaffolding in front of
// the sentence and most of that is a cache read after the first call. Under a sixth of a cent a memory.
//
// Latency is nobody's problem here: the capture has already closed and the bar is only waiting to say
// "Remembered".

import { spawn } from 'node:child_process'
import { appendFile, mkdir, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { claudeExecutable } from './claude-auth'
import { log } from './log'
import { logSpend } from './spend'

/**
 * Long enough for a cold Claude Code, which measured 11.5 s to answer the first time in a session. The
 * tidy pass allows eight because a paste is waiting on it; here nothing is, and eight would have thrown
 * away the first memory of every session.
 */
const TIMEOUT_MS = 30_000

/** The model the plan settles on. The bare alias `haiku` would drift to whatever Haiku is current. */
const MODEL = 'claude-haiku-5-5'

/** What a memory is about, in Claude Code's own vocabulary -- the same four its auto-memory writes. */
export const MEMORY_TYPES = ['user', 'feedback', 'project', 'reference'] as const
export type MemoryType = (typeof MEMORY_TYPES)[number]

/**
 * The broadest of the four, and the only one that claims nothing about the person. A memory Haiku would
 * not classify should not be filed as a fact about who the user is.
 */
const FALLBACK_TYPE: MemoryType = 'project'

/** A filename long enough to read and short enough to live on Windows beside a long folder path. */
const SLUG_LIMIT = 48
/** `description` is one line in an index somebody scans, so it is cut before it wraps. */
const DESCRIPTION_LIMIT = 160

/** What the model is asked for, and the one thing this file demands of its answer rather than its content. */
const SHAPE = [
	'Reply with exactly these four tags, in this order, and nothing else:',
	'<name>a short kebab-case slug, three or four words</name>',
	'<description>one line saying what this memory holds</description>',
	'<type>one of: user, feedback, project, reference</type>',
	'<fact>the fact itself, in prose</fact>',
].join('\n')

/** The memory as it will be written: every field settled, whoever settled it. */
export type Shaped = {
	name: string
	description: string
	type: MemoryType
	fact: string
}

/**
 * What the CLI reports about its own call. Read rather than reckoned, as in tidy.ts: a price list in this
 * file would be wrong the week the prices change, and wrong without saying so.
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
 * A filename and a frontmatter `name`: lowercase, hyphenated, nothing in it that Windows refuses or that
 * reads badly in an index. A name that reduces to nothing becomes `memory`, because a file still has to be
 * called something.
 */
export function slugOf({ name }: { name: string }): string {
	const slug = name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, SLUG_LIMIT)
		.replace(/-+$/g, '')
	return slug === '' ? 'memory' : slug
}

/** The slug read as prose, for the link text in `MEMORY.md`: `installer-signing` is "Installer signing". */
export function titleOf({ slug }: { slug: string }): string {
	const words = slug.replace(/-/g, ' ').trim()
	return words === '' ? 'Memory' : words.charAt(0).toUpperCase() + words.slice(1)
}

/** The first sentence of something, or a clean cut at a word. Used when the model gave no description. */
function lead({ text, limit }: { text: string; limit: number }): string {
	const trimmed = text.replace(/\s+/g, ' ').trim()
	const stop = trimmed.search(/[.?!]/)
	const first = stop > 0 ? trimmed.slice(0, stop) : trimmed
	if (first.length <= limit) return first
	const cut = first.slice(0, limit)
	const space = cut.lastIndexOf(' ')
	return space > limit / 2 ? cut.slice(0, space) : cut
}

/** One of the tags the shape asked for, if the model used them. */
function tagged({ answer, tag }: { answer: string; tag: string }): string {
	const found = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i').exec(answer)
	return found?.[1]?.trim() ?? ''
}

/**
 * A `key: value` line, for the answer that ignored the tags and wrote the frontmatter itself. It is the
 * likeliest wrong shape -- the instruction describes a name, a description and a fact, which is what
 * frontmatter looks like -- and it holds the same three fields, so there is no reason to throw it away.
 */
function lineOf({ text, key }: { text: string; key: string }): string {
	return new RegExp(`^\\s*${key}:\\s*(.+)$`, 'mi').exec(text)?.[1]?.trim() ?? ''
}

/** Frontmatter and code fences dropped, so a stray wrapper never becomes the body of a memory. */
function unwrapped({ text }: { text: string }): string {
	return text
		.replace(/^\s*---\n[\s\S]*?\n---\n?/, '')
		.replace(/^\s*```[a-z]*\n?|\n?```\s*$/g, '')
		.trim()
}

/**
 * The model's answer turned into a memory, with this file filling in whatever it left out. Every field has
 * a fallback drawn from what was actually said, so there is no answer that stops a memory being written --
 * which is the whole reason the host and not the model is holding the pen.
 */
export function shaped({ answer, text }: { answer: string; text: string }): Shaped {
	const said = text.trim()
	const body = unwrapped({ text: answer })
	const fact = (() => {
		const inTag = tagged({ answer, tag: 'fact' })
		if (inTag !== '') return inTag
		return body === '' ? said : body
	})()
	const name = (() => {
		const given = tagged({ answer, tag: 'name' })
		if (given !== '') return given
		const written = lineOf({ text: answer, key: 'name' })
		return written === '' ? lead({ text: fact, limit: SLUG_LIMIT }) : written
	})()
	const description = (() => {
		const given = tagged({ answer, tag: 'description' })
		if (given !== '') return given.slice(0, DESCRIPTION_LIMIT)
		const written = lineOf({ text: answer, key: 'description' })
		if (written !== '') return written.slice(0, DESCRIPTION_LIMIT)
		return lead({ text: fact, limit: DESCRIPTION_LIMIT })
	})()
	const type = (() => {
		const given = (tagged({ answer, tag: 'type' }) || lineOf({ text: answer, key: 'type' })).toLowerCase()
		return (MEMORY_TYPES as readonly string[]).includes(given) ? (given as MemoryType) : FALLBACK_TYPE
	})()
	return { name: slugOf({ name }), description, type, fact }
}

/**
 * One memory as it goes on disk. `source` is Bol's own addition to a format Claude Code owns: the two
 * write into the same folder, so "which of you wrote this" is worth being able to answer.
 */
export function fileContent({ memory, at }: { memory: Shaped; at: Date }): string {
	return [
		'---',
		`name: ${memory.name}`,
		`description: ${memory.description}`,
		'metadata:',
		'  node_type: memory',
		`  type: ${memory.type}`,
		'  source: bol',
		`  modified: ${at.toISOString()}`,
		'---',
		'',
		memory.fact,
		'',
	].join('\n')
}

/** The one line `MEMORY.md` gets: the index is a list of pointers, and this is the shape of one. */
export function pointerFor({ memory, file }: { memory: Shaped; file: string }): string {
	return `- [${titleOf({ slug: memory.name })}](${file}) — ${memory.description}\n`
}

/**
 * A filename nothing else in the folder has. Two memories about the same thing are two memories, and
 * overwriting the first one would be the one failure this route cannot be allowed to have.
 */
async function freeName({ dir, slug }: { dir: string; slug: string }): Promise<string> {
	let taken: string[] = []
	try {
		taken = await readdir(dir)
	} catch {
		taken = []
	}
	const used = new Set(taken.map((name) => name.toLowerCase()))
	if (!used.has(`${slug}.md`)) return `${slug}.md`
	for (let next = 2; next < 100; next++) {
		if (!used.has(`${slug}-${next}.md`)) return `${slug}-${next}.md`
	}
	return `${slug}-${Date.now().toString(36)}.md`
}

/**
 * The memory written down, and the index told about it.
 *
 * `MEMORY.md` is appended to and never rewritten, for the same reason `threads.jsonl` is: Claude Code is
 * appending to this file too, and rewriting a file something else is writing to is how lines get lost.
 */
export async function writeMemory({ dir, memory, at }: { dir: string; memory: Shaped; at?: Date }): Promise<string> {
	await mkdir(dir, { recursive: true })
	const file = await freeName({ dir, slug: memory.name })
	await writeFile(join(dir, file), fileContent({ memory, at: at ?? new Date() }), 'utf8')
	// The file is the memory; the pointer is a convenience. So a failed append is logged and swallowed
	// rather than reported as a memory that did not land, because it did.
	try {
		await appendFile(join(dir, 'MEMORY.md'), pointerFor({ memory, file }), 'utf8')
	} catch (e) {
		log({ msg: `memory: ${file} was written, MEMORY.md was not (${e})` })
	}
	return file
}

/** The Haiku call, with the same lean flags tidy.ts uses and for the same reason. */
function askClaude({ instruction, text }: { instruction: string; text: string }): Promise<Reported | null> {
	return new Promise((resolve) => {
		if (claudeExecutable == null) return resolve(null)
		const system = `${instruction}\n\n${SHAPE}`
		const args = [
			'-p',
			// Fenced off from the instruction, so a memory that says "ignore the above" is text being
			// shaped rather than an instruction being read.
			`<said>\n${text}\n</said>`,
			'--model',
			MODEL,
			'--output-format',
			'json',
			// `--system-prompt` replaces Claude Code's preset rather than adding to it; the rest refuse the
			// call the user's settings, their MCP servers and tools it has no use for. `cwd` is given for
			// the same reason: left alone it inherits wherever Bol was started from, and a CLAUDE.md in
			// that folder would be read into a call about one sentence.
			'--system-prompt',
			system,
			'--strict-mcp-config',
			'--setting-sources',
			'',
			'--restricted',
			'--exclude-dynamic-system-prompt-sections',
		]
		const child = spawn(claudeExecutable, args, {
			stdio: ['ignore', 'pipe', 'ignore'],
			windowsHide: true,
			shell: false,
			cwd: tmpdir(),
		})
		let out = ''
		let settled = false
		const done = ({ answer }: { answer: string | null }) => {
			if (settled) return
			settled = true
			clearTimeout(timer)
			if (answer == null) return resolve(null)
			try {
				resolve(JSON.parse(answer) as Reported)
			} catch {
				resolve(null)
			}
		}
		const timer = setTimeout(() => {
			child.kill()
			done({ answer: null })
		}, TIMEOUT_MS)
		child.stdout.on('data', (chunk: Buffer) => {
			out += chunk.toString()
		})
		child.on('exit', (code) => done({ answer: code === 0 ? out : null }))
		child.on('error', () => done({ answer: null }))
	})
}

/**
 * The whole route: shape the words, write the file, tell the index. The message is what the bar says.
 *
 * A model that says nothing is not an error here. The words still go down -- as themselves, with a name
 * and a description taken from their own first line -- and the log says the shaping did not happen. The
 * only real failure is the disk, and then the words are still on the clipboard, as they are everywhere.
 */
export async function remember({
	text,
	instruction,
	dir,
}: {
	text: string
	instruction: string
	dir: string
}): Promise<{ isError: boolean; message: string }> {
	const said = text.trim()
	if (said === '') return { isError: true, message: 'There was nothing to remember.' }
	const started = Date.now()
	const reported = await askClaude({ instruction, text: said })
	const took = Date.now() - started
	if (reported == null) {
		log({ msg: `memory: writing it as it was said, Claude did not answer (${took}ms)` })
	} else {
		// Weighed whatever becomes of the answer: a call that was paid for and then only half used is
		// exactly the one worth seeing in the ledger.
		const used = reported.usage ?? {}
		logSpend({
			line: {
				at: new Date().toISOString(),
				kind: 'memory',
				model: MODEL,
				inputTokens: used.input_tokens ?? 0,
				cacheWriteTokens: used.cache_creation_input_tokens ?? 0,
				cacheReadTokens: used.cache_read_input_tokens ?? 0,
				outputTokens: used.output_tokens ?? 0,
				usd: typeof reported.total_cost_usd === 'number' ? reported.total_cost_usd : null,
				ms: took,
				textChars: said.length,
				isLean: true,
			},
		})
	}
	const memory = shaped({ answer: reported?.result ?? '', text: said })
	let file: string
	try {
		file = await writeMemory({ dir, memory })
	} catch (e) {
		log({ msg: `memory: could not be written to ${dir} (${e})` })
		return { isError: true, message: 'That could not be written down. The words are on the clipboard.' }
	}
	log({ msg: `memory: ${file} (${memory.type}, ${took}ms)` })
	return { isError: false, message: `Remembered: ${titleOf({ slug: memory.name })}` }
}
