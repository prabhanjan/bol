// The instructions Bol adds on top of Claude Code's own system prompt, edited in Settings → Assistant.
//
// Two files, both the brain's (src/typescript/constants.ts): it writes its built-in prompt to
// default_system_prompt.md every time it starts, and reads system_prompt.md instead when that file
// exists. So the host only has to read one and write the other; saving the default back removes the
// override rather than freezing today's wording into a file that would never follow the brain again.

import { readFile, rm, writeFile } from 'node:fs/promises'
import { log } from './log'
import { DEFAULT_PROMPT_FILE, PROMPT_FILE } from './paths'

export type Prompts = {
	/** The brain's built-in prompt, as it last wrote it. Empty until the brain has started once. */
	defaultText: string
	/** The user's own instructions, or null when the default is in use. */
	customText: string | null
}

async function read({ file }: { file: string }): Promise<string> {
	try {
		return (await readFile(file, 'utf8')).trim()
	} catch {
		return ''
	}
}

export async function readPrompts(): Promise<Prompts> {
	const [defaultText, custom] = await Promise.all([
		read({ file: DEFAULT_PROMPT_FILE }),
		read({ file: PROMPT_FILE }),
	])
	return { defaultText, customText: custom === '' ? null : custom }
}

/** Saves the instructions. Text equal to the default clears the override instead of pinning a copy of it. */
export async function writePrompt({ text }: { text: string }): Promise<void> {
	const trimmed = text.trim()
	const { defaultText } = await readPrompts()
	try {
		if (trimmed === '' || trimmed === defaultText) await rm(PROMPT_FILE, { force: true })
		else await writeFile(PROMPT_FILE, trimmed + '\n')
	} catch (e) {
		log({ msg: `prompts: could not save (${e})` })
	}
}
