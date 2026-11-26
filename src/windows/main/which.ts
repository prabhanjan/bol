// `which`, for Windows: PATH plus PATHEXT, and the usual places a user install of Claude Code lands.

import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'

const EXTRA_DIRS = [
	join(homedir(), '.local', 'bin'),
	join(homedir(), 'AppData', 'Roaming', 'npm'),
	join(homedir(), '.bun', 'bin'),
]

export function which({ command }: { command: string }): string | null {
	const extensions = ['', ...(process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';').filter((e) => e !== '')]
	const dirs = [...(process.env.PATH ?? '').split(delimiter).filter((d) => d !== ''), ...EXTRA_DIRS]
	for (const dir of dirs) {
		for (const extension of extensions) {
			const candidate = join(dir, command + extension)
			if (existsSync(candidate)) return candidate
		}
	}
	return null
}
