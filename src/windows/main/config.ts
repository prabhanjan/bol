// The host's settings, in ~/.bol/windows.json. Anything missing falls back to a default, so a
// hand-edited or half-written file still starts.

import { readFileSync, writeFileSync } from 'node:fs'
import { z } from 'zod'
import { log } from './log'
import { CONFIG_FILE } from './paths'

export const Config = z.object({
	/** An Electron accelerator. ⌘J on the Mac; ctrl+alt+J is the Windows equivalent that nothing else claims. */
	hotkey: z.string().default('Control+Alt+J'),
	/** Never below medium, as on the Mac. */
	effort: z.enum(['medium', 'high', 'xhigh', 'max']).default('medium'),
	/** Screen access and computer control: the brain only offers those tools when this is on. */
	isScreenEnabled: z.boolean().default(true),
	/** Read replies out loud with a Windows (SAPI) voice. */
	isSpeechEnabled: z.boolean().default(true),
	/** A voice name as the system reports it; null picks the system default. */
	voice: z.string().nullable().default(null),
	speechRate: z.number().min(0.5).max(2).default(1.05),
	/** Where the brain's Claude Code runs; null means ~/.bol/workspace. */
	workspaceDir: z.string().nullable().default(null),
})
export type Config = z.infer<typeof Config>

export function readConfig(): Config {
	try {
		return Config.parse(JSON.parse(readFileSync(CONFIG_FILE, 'utf8')))
	} catch (e) {
		if ((e as { code?: string }).code !== 'ENOENT') log({ msg: `config: unreadable, using defaults (${e})` })
		return Config.parse({})
	}
}

export function writeConfig({ config }: { config: Config }) {
	try {
		writeFileSync(CONFIG_FILE, JSON.stringify(config, null, '\t') + '\n')
	} catch (e) {
		log({ msg: `config: could not save (${e})` })
	}
}
