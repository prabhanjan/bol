// Renders the bar with canned content and saves a picture of it, the way the Mac app's *-preview.swift
// files let you look at a view without running the whole thing.
//
//   bun run preview:windows            every state, into build/windows/preview-*.png

import { app, BrowserWindow, ipcMain } from 'electron'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { HERE } from './main/here'
import { HOST_CHANNEL, type HostEvent } from './main/ipc'

const SCENES: { name: string; events: HostEvent[] }[] = [
	{
		name: 'listening',
		events: [
			{ type: 'listen' },
			{ type: 'state', state: 'listening' },
			{
				type: 'transcript',
				text: 'move my unread invoices into a folder and tell me what they add up to',
				isFinal: false,
			},
		],
	},
	{
		name: 'working',
		events: [
			{ type: 'state', state: 'thinking' },
			{
				type: 'transcript',
				text: 'move my unread invoices into a folder and tell me what they add up to',
				isFinal: true,
			},
			{ type: 'activity', text: 'Bash · dir /b Downloads\\*.pdf' },
		],
	},
	{
		name: 'answered',
		events: [
			{ type: 'state', state: 'speaking' },
			{
				type: 'transcript',
				text: 'move my unread invoices into a folder and tell me what they add up to',
				isFinal: true,
			},
			{
				type: 'result',
				text: 'Moved nine invoices into Documents\\Invoices. They come to 4,312 rupees.',
				isError: false,
			},
		],
	},
	{
		name: 'error',
		events: [
			{ type: 'state', state: 'idle' },
			{ type: 'error', message: 'Sign in to Claude Code first: run claude in a terminal.' },
		],
	},
]

const wait = ({ ms }: { ms: number }) => new Promise((resolve) => setTimeout(resolve, ms))

/** A preview must never hang a build: it says what went wrong and gets out of the way. */
setTimeout(() => {
	console.error('preview: gave up waiting')
	app.exit(1)
}, 30_000)

void app.whenReady().then(async () => {
	const window = new BrowserWindow({
		width: 760,
		height: 300,
		show: false,
		frame: false,
		// Not transparent, so the picture shows the bar the way it sits over a desktop.
		backgroundColor: '#3a3f46',
		webPreferences: { preload: join(HERE, 'preload.cjs'), contextIsolation: true, sandbox: false },
	})
	window.webContents.on('console-message', (_event, _level, message) => console.log(`bar: ${message}`))
	window.webContents.on('did-fail-load', (_event, code, description) =>
		console.error(`preview: the page did not load (${code} ${description})`),
	)
	window.webContents.on('preload-error', (_event, path, error) =>
		console.error(`preview: preload failed (${path}: ${error.message})`),
	)
	await window.loadFile(join(HERE, 'hud.html'))
	console.log('preview: page loaded')
	// The bar speaks and captures on its own; in a preview nothing should reach the host, and nothing
	// should be read out loud.
	ipcMain.on('bol:window', () => {})
	window.webContents.send(HOST_CHANNEL, {
		type: 'config',
		hotkey: 'Control+Alt+J',
		isSpeechEnabled: false,
		voice: null,
		speechRate: 1,
	} satisfies HostEvent)
	// Shown and composited: capturePage has nothing to copy from a window that was never drawn.
	window.show()
	await wait({ ms: 700 })

	for (const scene of SCENES) {
		window.webContents.send(HOST_CHANNEL, { type: 'hide' } satisfies HostEvent)
		await wait({ ms: 250 })
		for (const event of scene.events) window.webContents.send(HOST_CHANNEL, event)
		// Wait for the page to actually draw: capturePage hands back the last painted frame, so a shot
		// taken on a timer alone can show the scene before this one.
		await window.webContents.executeJavaScript(
			'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))',
		)
		await wait({ ms: 350 })
		const image = await window.webContents.capturePage()
		const file = join(HERE, `preview-${scene.name}.png`)
		await writeFile(file, image.toPNG())
		console.log(`wrote ${file}`)
	}
	app.quit()
})
