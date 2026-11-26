// The mouse half of the Talk shortcut. Electron's globalShortcut is keyboard-only, so a binding like
// `Mouse+TiltLeft` is watched here instead, by the same kind of long-lived PowerShell the dictation key
// uses (mouse-hotkey.ps1, which explains why it takes a hook rather than polling).
//
// The watcher only runs while at least one mouse binding exists; with none, no hook is installed at all.

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { HERE } from './here'
import { log } from './log'

/** The mouse controls a shortcut can name, in the spelling that follows `Mouse+`. */
export const MOUSE_INPUTS: Record<string, { title: string; hint: string }> = {
	tiltleft: { title: 'Tilt wheel left', hint: 'The wheel pushed sideways, if your mouse has that' },
	tiltright: { title: 'Tilt wheel right', hint: 'The wheel pushed the other way' },
	middle: { title: 'Wheel click', hint: 'Pressing the scroll wheel' },
	back: { title: 'Thumb button back', hint: 'The rear side button' },
	forward: { title: 'Thumb button forward', hint: 'The front side button' },
}

const PREFIX = 'mouse+'

/** The mouse control a shortcut names, or null when it is an ordinary keyboard accelerator. */
export function mouseInput({ shortcut }: { shortcut: string }): string | null {
	if (!shortcut.toLowerCase().startsWith(PREFIX)) return null
	const name = shortcut.slice(PREFIX.length).toLowerCase()
	return MOUSE_INPUTS[name] == null ? null : name
}

/** How a mouse shortcut reads in Settings: `Mouse+TiltLeft` is "Tilt wheel left". */
export function mouseTitle({ shortcut }: { shortcut: string }): string | null {
	const name = mouseInput({ shortcut })
	return name == null ? null : MOUSE_INPUTS[name]!.title
}

export class MouseWatcher {
	private child: ChildProcessWithoutNullStreams | null = null
	/** What the running watcher was started for, so an unchanged list does not restart the hook. */
	private watching: string = ''

	constructor(private options: { onTrigger: (input: string) => void }) {}

	/** Starts, stops or restarts the watcher so it is watching exactly these controls. */
	watch({ inputs }: { inputs: string[] }) {
		const wanted = [...new Set(inputs)].sort().join(',')
		if (wanted === this.watching && this.child != null) return
		this.stop()
		this.watching = wanted
		if (wanted === '') return
		const child = spawn(
			'powershell.exe',
			[
				'-NoProfile',
				'-NonInteractive',
				'-ExecutionPolicy',
				'Bypass',
				'-File',
				join(HERE, 'mouse-hotkey.ps1'),
				'-Inputs',
				wanted,
				'-ParentId',
				String(process.pid),
			],
			{ stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
		) as ChildProcessWithoutNullStreams
		this.child = child
		createInterface({ input: child.stdout }).on('line', (line) => {
			const input = line.trim()
			if (MOUSE_INPUTS[input] != null) this.options.onTrigger(input)
		})
		createInterface({ input: child.stderr }).on('line', (line) => log({ msg: `mouse watcher: ${line}` }))
		child.on('exit', (code) => {
			if (this.child === child) this.child = null
			log({ msg: `mouse: watcher stopped (code ${code})` })
		})
		child.on('error', (error) => log({ msg: `mouse: watcher could not start (${error.message})` }))
		log({ msg: `mouse: watching ${wanted}` })
	}

	stop() {
		const child = this.child
		this.child = null
		this.watching = ''
		child?.stdin.end()
		child?.kill()
	}
}
