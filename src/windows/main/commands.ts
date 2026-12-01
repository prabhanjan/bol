// The phrases that do something instead of reaching the model. Say "open hosts" and the file opens: no
// Claude turn, nothing typed, nothing spent. `~/.bol/commands.json`, next to mcp.json, editable in
// Settings or by hand.
//
// The router decides *whether* a capture is a command (router.ts, which only ever sees the names and the
// phrases). This file is what a command *is* and how it runs.
//
// Worth remembering while reading it: this is a list of things that happen on the machine when a microphone
// hears a sentence. Everything here is written on the assumption that a phrase will one day be matched
// against something nobody said.

import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { dialog, shell } from 'electron'
import { z } from 'zod'
import { log } from './log'
import { COMMANDS_FILE } from './paths'
import type { CommandPhrases } from './router'

/** Replaced by whatever was said after the phrase. */
const REST = '{{rest}}'
/** The same thing, for a `run` command that would rather read it from the environment. */
const SAID = 'BOL_SAID'

/**
 * JSON's own escapes turn a Windows path into a trap. `"C:\bin\x.exe"` is valid JSON and parses to a
 * backspace followed by "in", silently, and then nothing works for a reason nobody can see. Caught here
 * and said out loud, because every path in this file has backslashes in it and they all need doubling.
 */
const NO_CONTROLS = 'has a stray escape in it: a Windows path needs doubled backslashes, as in C:\\\\Windows'
const hasNoControls = (text: string) => !/[\u0000-\u001f]/.test(text)

const Action = z.discriminatedUnion('kind', [
	z.object({
		kind: z.literal('open'),
		/** A file, a folder, an app or a URL. */
		target: z.string().min(1).refine(hasNoControls, NO_CONTROLS),
	}),
	z.object({
		kind: z.literal('run'),
		/** A PowerShell command line. */
		command: z.string().min(1).refine(hasNoControls, NO_CONTROLS),
		/** Where to run it; null means the home folder. */
		cwd: z.string().refine(hasNoControls, NO_CONTROLS).nullable().default(null),
	}),
])

export const Command = z.object({
	/** How the log and Settings refer to it. */
	name: z
		.string()
		.regex(/^[A-Za-z0-9_-]{1,64}$/, 'a name is letters, digits, dashes or underscores, up to 64'),
	/** Everything you might say to reach it. The longest one that fits a transcript wins. */
	say: z.array(z.string().min(1)).min(1),
	do: Action,
	/**
	 * Ask before running. Left out, a `run` asks and an `open` does not: opening the wrong file is a
	 * window you close, and running the wrong command line is not.
	 */
	needsConfirmation: z.boolean().optional(),
})
export type Command = z.infer<typeof Command>

export type Commands = {
	list: Command[]
	/** A problem with the file, worded for Settings. Null when it read cleanly. */
	error: string | null
}

/** Whether this one asks first. The default depends on what it does, which is why it is a function. */
export function needsConfirmation({ command }: { command: Command }): boolean {
	return command.needsConfirmation ?? command.do.kind === 'run'
}

/** One line saying what a command does, for Settings and for the confirmation. */
export function describe({ command }: { command: Command }): string {
	switch (command.do.kind) {
		case 'open':
			return `Opens ${command.do.target}`
		case 'run':
			return `Runs ${command.do.command}`
	}
}

/** What the router needs: nothing but the names and the phrases. */
export function phrasesOf({ commands }: { commands: Command[] }): CommandPhrases[] {
	return commands.map((command) => ({ name: command.name, say: command.say }))
}

/** Written once, if there is no file at all, so the idea is visible rather than described. */
function seed(): Command[] {
	return [
		{
			name: 'open-hosts',
			say: ['open hosts', 'open the hosts file'],
			do: { kind: 'open', target: join('C:', 'Windows', 'System32', 'drivers', 'etc', 'hosts') },
		},
		{
			name: 'open-downloads',
			say: ['open downloads', 'open my downloads'],
			do: { kind: 'open', target: join(homedir(), 'Downloads') },
		},
	]
}

/**
 * Read fresh every time rather than cached: the file is a few hundred bytes, and a command you just edited
 * by hand should work on the next thing you say, not after a restart.
 */
export function readCommands(): Commands {
	let raw: string
	try {
		raw = readFileSync(COMMANDS_FILE, 'utf8')
	} catch (e) {
		if ((e as { code?: string }).code !== 'ENOENT') {
			return { list: [], error: `commands.json could not be read (${e})` }
		}
		const list = seed()
		try {
			writeFileSync(COMMANDS_FILE, JSON.stringify(list, null, '\t') + '\n')
			log({ msg: `commands: wrote ${COMMANDS_FILE} with ${list.length} to start you off` })
		} catch (problem) {
			log({ msg: `commands: could not write the first file (${problem})` })
		}
		return { list, error: null }
	}
	let parsed: unknown
	try {
		parsed = JSON.parse(raw)
	} catch (e) {
		return { list: [], error: `commands.json is not valid JSON (${(e as Error).message})` }
	}
	const result = z.array(Command).safeParse(parsed)
	if (!result.success) {
		const first = result.error.issues[0]
		const where = first?.path.join('.') ?? ''
		return { list: [], error: `commands.json: ${first?.message ?? 'unreadable'}${where === '' ? '' : ` at ${where}`}` }
	}
	// Two commands answering to the same phrase would make which one runs a matter of file order.
	const seen = new Set<string>()
	for (const command of result.data) {
		if (seen.has(command.name)) return { list: [], error: `commands.json: two commands called ${command.name}` }
		seen.add(command.name)
	}
	return { list: result.data, error: null }
}

/**
 * Writes the list back, having checked it exactly the way reading checks it. Settings can therefore
 * never write a command that Bol would then refuse to read -- the schema is the one in this file.
 */
function saveList({ list }: { list: Command[] }): string | null {
	const seen = new Set<string>()
	for (const command of list) {
		if (seen.has(command.name)) return `There is already a command called ${command.name}.`
		seen.add(command.name)
	}
	try {
		writeFileSync(COMMANDS_FILE, JSON.stringify(list, null, '\t') + '\n')
	} catch (e) {
		return `commands.json could not be written (${e})`
	}
	log({ msg: `commands: saved ${list.length}` })
	return null
}

/** Add a command, or replace the one called `was`. Returns what went wrong, or null. */
export function upsertCommand({ was, draft }: { was: string | null; draft: unknown }): string | null {
	const parsed = Command.safeParse(draft)
	if (!parsed.success) {
		const first = parsed.error.issues[0]
		const where = first?.path.join('.') ?? ''
		return `${first?.message ?? 'That command is not valid'}${where === '' ? '' : ` (${where})`}`
	}
	const current = readCommands()
	if (current.error != null) return current.error
	const at = was == null ? -1 : current.list.findIndex((one) => one.name === was)
	const list =
		at === -1
			? [...current.list, parsed.data]
			: current.list.map((one, index) => (index === at ? parsed.data : one))
	return saveList({ list })
}

/** Forget one by name. A command that is not there is not an error: the end state is the same. */
export function removeCommand({ name }: { name: string }): string | null {
	const current = readCommands()
	if (current.error != null) return current.error
	return saveList({ list: current.list.filter((one) => one.name !== name) })
}

/** A PowerShell single-quoted literal, so what was said cannot become part of the command. */
function quoted({ text }: { text: string }): string {
	return `'${text.replaceAll("'", "''")}'`
}

function looksLikeUrl({ target }: { target: string }): boolean {
	return /^[a-z][a-z0-9+.-]*:(\/\/|mailto)/i.test(target) || /^(https?|mailto):/i.test(target)
}

export async function runCommand({
	command,
	argument,
}: {
	command: Command
	argument: string
}): Promise<{ isError: boolean; message: string }> {
	if (needsConfirmation({ command })) {
		const answer = await dialog.showMessageBox({
			type: 'question',
			buttons: ['Run', 'Cancel'],
			// A phrase matched against something nobody said should need a deliberate click, not a stray
			// Return, so Cancel is both the default and what Escape does.
			defaultId: 1,
			cancelId: 1,
			message: `Run “${command.name}”?`,
			detail: [describe({ command }), argument === '' ? '' : `Said after the phrase: ${argument}`]
				.filter((line) => line !== '')
				.join('\n\n'),
		})
		if (answer.response !== 0) {
			log({ msg: `command: ${command.name} was not confirmed` })
			return { isError: false, message: 'Left alone.' }
		}
	}
	switch (command.do.kind) {
		case 'open': {
			const isUrl = looksLikeUrl({ target: command.do.target })
			// Into a URL it goes encoded; into a path it goes as it was said, because no shell sees it.
			const target = command.do.target.replaceAll(REST, isUrl ? encodeURIComponent(argument) : argument)
			try {
				if (isUrl) await shell.openExternal(target)
				else {
					const problem = await shell.openPath(target)
					if (problem !== '') throw new Error(problem)
				}
			} catch (e) {
				return { isError: true, message: `Could not open ${target} (${(e as Error).message})` }
			}
			log({ msg: `command: ${command.name} opened ${target}` })
			return { isError: false, message: `Opened ${target}` }
		}
		case 'run': {
			// Quoted, never spliced: the template says `New-Item {{rest}}`, not `New-Item "{{rest}}"`, and
			// what was said can only ever be one argument. $env:BOL_SAID is there for anything fussier.
			const line = command.do.command.replaceAll(REST, quoted({ text: argument }))
			try {
				// Not `detached`. On Windows that means DETACHED_PROCESS, the child gets no console, and
				// powershell.exe then exits 0 having run nothing at all -- no error, no output, no file.
				// It is not needed either: Windows does not kill a child when its parent goes, so anything
				// this starts outlives Bol regardless.
				const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', line], {
					cwd: command.do.cwd ?? homedir(),
					env: { ...process.env, [SAID]: argument },
					stdio: 'ignore',
					windowsHide: true,
				})
				child.unref()
			} catch (e) {
				return { isError: true, message: `Could not run ${command.name} (${(e as Error).message})` }
			}
			log({ msg: `command: ${command.name} ran ${line}` })
			return { isError: false, message: `Ran ${command.name}` }
		}
	}
}
