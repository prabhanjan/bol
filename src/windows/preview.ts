// Renders every window with canned content and saves pictures of them, the way the Mac app's
// *-preview.swift files let you look at a view without running the whole thing.
//
//   bun run preview:windows            into build/windows/preview-*.png

import { app, BrowserWindow, ipcMain } from 'electron'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Config } from './main/config'
import { HERE } from './main/here'
import { DICTATION_KEYS } from './main/keys'
import {
	HOST_CHANNEL,
	PILL_CHANNEL,
	SETTINGS_CHANNEL,
	type HostEvent,
	type PillEvent,
	type SettingsEvent,
} from './main/ipc'

const ASKED = 'move my unread invoices into a folder and tell me what they add up to'

const BAR_SCENES: { name: string; events: HostEvent[] }[] = [
	{
		name: 'bar-listening',
		events: [
			{ type: 'listen' },
			{ type: 'state', state: 'listening' },
			{ type: 'transcript', text: ASKED, isFinal: false },
		],
	},
	{
		name: 'bar-working',
		events: [
			{ type: 'state', state: 'thinking' },
			{ type: 'transcript', text: ASKED, isFinal: true },
			{ type: 'activity', text: 'Bash · dir /b Downloads\\*.pdf' },
		],
	},
	{
		name: 'bar-answered',
		events: [
			{ type: 'state', state: 'speaking' },
			{ type: 'transcript', text: ASKED, isFinal: true },
			{
				type: 'result',
				text: 'Moved nine invoices into Documents\\Invoices. They come to 4,312 rupees.',
				isError: false,
			},
		],
	},
	{
		name: 'bar-error',
		events: [
			{ type: 'state', state: 'idle' },
			{ type: 'error', message: 'Sign in to Claude Code first: run claude in a terminal.' },
		],
	},
]

const PILL_SCENES: { name: string; events: PillEvent[] }[] = [
	{
		name: 'pill-listening',
		events: [
			{ type: 'phase', phase: 'listening', text: '' },
			{ type: 'level', level: 0.3 },
		],
	},
	{
		name: 'pill-heard',
		events: [
			{ type: 'phase', phase: 'listening', text: 'send him the revised scope by Thursday please' },
			{ type: 'level', level: 0.5 },
		],
	},
	{
		name: 'pill-typing',
		events: [{ type: 'phase', phase: 'working', text: 'send him the revised scope by Thursday please' }],
	},
]

const wait = ({ ms }: { ms: number }) => new Promise((resolve) => setTimeout(resolve, ms))

/** capturePage hands back the last painted frame, so wait for the page to actually draw. */
async function shoot({ window, name }: { window: BrowserWindow; name: string }) {
	await window.webContents.executeJavaScript(
		'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))',
	)
	await wait({ ms: 350 })
	const file = join(HERE, `preview-${name}.png`)
	await writeFile(file, (await window.webContents.capturePage()).toPNG())
	console.log(`wrote ${file}`)
}

setTimeout(() => {
	console.error('preview: gave up waiting')
	app.exit(1)
}, 60_000)

void app.whenReady().then(async () => {
	ipcMain.on('bol:window', () => {})
	ipcMain.on('bol:settings-input', () => {})

	// The voice bar, over a mid-tone background so it looks the way it sits over a desktop.
	const bar = new BrowserWindow({
		width: 760,
		height: 300,
		show: false,
		frame: false,
		backgroundColor: '#3a3f46',
		webPreferences: { preload: join(HERE, 'preload.cjs'), contextIsolation: true, sandbox: false },
	})
	bar.webContents.on('console-message', (_event, _level, message) => console.log(`bar: ${message}`))
	await bar.loadFile(join(HERE, 'hud.html'))
	bar.webContents.send(HOST_CHANNEL, {
		type: 'config',
		hotkey: 'Control+Alt+J',
		isSpeechEnabled: false,
		voice: null,
		speechRate: 1,
	} satisfies HostEvent)
	bar.show()
	await wait({ ms: 700 })
	for (const scene of BAR_SCENES) {
		bar.webContents.send(HOST_CHANNEL, { type: 'hide' } satisfies HostEvent)
		await wait({ ms: 250 })
		for (const event of scene.events) bar.webContents.send(HOST_CHANNEL, event)
		await shoot({ window: bar, name: scene.name })
	}
	bar.hide()
	await wait({ ms: 300 })

	// The dictation pill.
	const pill = new BrowserWindow({
		width: 460,
		height: 70,
		show: false,
		frame: false,
		backgroundColor: '#3a3f46',
		webPreferences: { preload: join(HERE, 'preload-pill.cjs'), contextIsolation: true, sandbox: false },
	})
	await pill.loadFile(join(HERE, 'pill.html'))
	pill.show()
	await wait({ ms: 500 })
	for (const scene of PILL_SCENES) {
		for (const event of scene.events) pill.webContents.send(PILL_CHANNEL, event)
		await shoot({ window: pill, name: scene.name })
	}
	pill.hide()
	await wait({ ms: 300 })

	// Settings, with a configuration that is all defaults: one picture per pane.
	const settings = new BrowserWindow({
		width: 900,
		height: 680,
		show: false,
		autoHideMenuBar: true,
		backgroundColor: '#1b1b1f',
		webPreferences: { preload: join(HERE, 'preload-settings.cjs'), contextIsolation: true, sandbox: false },
	})
	settings.webContents.on('console-message', (_event, _level, message) => console.log(`settings: ${message}`))
	await settings.loadFile(join(HERE, 'settings.html'))
	settings.webContents.send(SETTINGS_CHANNEL, {
		type: 'config',
		config: Config.parse({}),
		dictationKeys: Object.entries(DICTATION_KEYS).map(([id, key]) => ({ id, title: key.title })),
		claude: { path: 'C:\Users\you\.local\bin\claude.exe', plan: 'Claude Max', version: '2.1.327' },
		isHotkeyRegistered: true,
		isLaunchAtLogin: true,
		version: '0.1.9',
		files: {
			config: 'C:\Users\you\.bol\windows.json',
			memory: 'C:\Users\you\.bol\memory',
			log: 'C:\Users\you\.bol\bol-windows.log',
			mcp: 'C:\Users\you\.bol\mcp.json',
		},
		workspaceDefault: 'C:\Users\you\.bol\workspace',
		home: 'C:\Users\you',
	} satisfies SettingsEvent)
	settings.webContents.send(SETTINGS_CHANNEL, { type: 'brain', state: 'ready' } satisfies SettingsEvent)
	settings.webContents.send(SETTINGS_CHANNEL, {
		type: 'plan',
		limits: [
			{ title: 'Current session', percent: 0, resetsIn: 'Starts with your next request', severity: 'normal' },
			{
				title: 'Weekly · all models',
				percent: 22,
				resetsIn: 'Resets Sat 11:30 PM',
				severity: 'normal',
				isActive: true,
			},
			{ title: 'Weekly · Opus', percent: 78, resetsIn: 'Resets Sat 11:30 PM', severity: 'warning' },
		],
	} satisfies SettingsEvent)
	settings.webContents.send(SETTINGS_CHANNEL, {
		type: 'dictations',
		records: [
			{ at: new Date(Date.now() - 4 * 60_000).toISOString(), text: 'Push the branch and open a pull request.' },
			{ at: new Date(Date.now() - 3 * 3_600_000).toISOString(), text: 'Remind me to look at the invoice.' },
		],
	} satisfies SettingsEvent)
	settings.webContents.send(SETTINGS_CHANNEL, {
		type: 'memories',
		items: [
			{ file: 'a.md', name: 'prefers-chrome', description: 'Opens links in Chrome, never Edge.' },
			{ file: 'b.md', name: 'work-hours', description: 'Heads-down 9 to 12; no interruptions then.' },
		],
	} satisfies SettingsEvent)
	settings.show()
	await wait({ ms: 700 })
	for (const pane of ['assistant', 'voice', 'listening', 'dictation', 'memory', 'general']) {
		await settings.webContents.executeJavaScript(
			`document.querySelector('nav button[data-pane="${pane}"]').click()`,
		)
		await wait({ ms: 250 })
		await shoot({ window: settings, name: `settings-${pane}` })
	}

	app.quit()
})
