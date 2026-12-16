// Starting vox's tray app alongside Bol, when the setting says to. vox is its own app in its own repository
// (it reads the selection aloud on its own shortcut); Bol only starts it, and never waits on it, talks to
// it or stops it. It keeps running if Bol quits, and its own single-instance lock makes a second start a
// no-op -- `--quiet` stops that second start saying so in a message box every time Bol launches.

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { log } from './log'
import { which } from './which'

/** PATH first, then the places a checkout of vox keeps its virtual environment. */
function candidates(): string[] {
	const found: string[] = []
	const onPath = which({ command: 'vox-tray' })
	if (onPath != null) found.push(onPath)
	for (const root of [join(homedir(), 'WorkSpace', 'Apps', 'vox'), join(homedir(), 'vox')]) {
		found.push(join(root, '.venv', 'Scripts', 'vox-tray.exe'))
	}
	return found
}

/** The executable, or null if this PC has not got it. `configured` is the setting, when set. */
export function findVoxTray({ configured }: { configured: string | null }): string | null {
	if (configured != null && configured.trim() !== '') return existsSync(configured) ? configured : null
	return candidates().find((candidate) => existsSync(candidate) && /\.exe$/i.test(candidate)) ?? null
}

/** Start it in the background. Nothing here waits: Bol's own start must not pay for a second app's. */
export function startVoxTray({ configured }: { configured: string | null }) {
	const executable = findVoxTray({ configured })
	if (executable == null) {
		log({ msg: 'vox: not started, vox-tray.exe was not found (set voxTrayPath in windows.json)' })
		return
	}
	try {
		const child = spawn(executable, ['--quiet'], { stdio: 'ignore', windowsHide: true })
		child.on('error', (e) => log({ msg: `vox: could not start ${executable} (${e.message})` }))
		child.unref()
		log({ msg: `vox: started ${executable}` })
	} catch (e) {
		log({ msg: `vox: could not start ${executable} (${e})` })
	}
}
