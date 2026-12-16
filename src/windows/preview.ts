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
				// The preview speaks with the Windows voices whatever the real setting is: it is here to
				// show the bar, and starting a vox child for it would be a child nobody asked for.
				speak: 'windows',
				text: 'Moved nine invoices into Documents\\Invoices. They come to 4,312 rupees.',
				isError: false,
			},
		],
	},
	{
		// A long instruction, which used to stop at three lines with the rest hidden.
		name: 'bar-dictating',
		events: [
			{ type: 'listen' },
			{ type: 'state', state: 'listening' },
			{
				type: 'transcript',
				text:
					'Take the invoices that came in this week and put them somewhere sensible, then write me a ' +
					'short note saying what each one is for and what it costs, and flag anything that looks ' +
					'like a duplicate of something we already paid last month, because I think at least one ' +
					'of them has come round twice and nobody has noticed.',
				isFinal: false,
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

// A watchdog, not a budget: every shot waits for two frames and then a moment longer, so a run grows
// with the number of panes. It gave up halfway through them at 60 seconds.
setTimeout(() => {
	console.error('preview: gave up waiting')
	app.exit(1)
}, 180_000)

void app.whenReady().then(async () => {
	ipcMain.on('bol:window', () => {})
	ipcMain.on('bol:settings-input', () => {})

	// The voice bar, over a mid-tone background so it looks the way it sits over a desktop.
	const bar = new BrowserWindow({
		width: 760,
		height: 160,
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
		actionButtons: ['task', 'memory', 'ask'],
		isSpeechEnabled: false,
		voice: null,
		speechRate: 1,
		// Pictures of the bar, taken in a row: a tick per scene would be a dozen beeps for nothing.
		isTickEnabled: false,
		microphone: null,
	} satisfies HostEvent)
	bar.show()
	await wait({ ms: 700 })
	for (const scene of BAR_SCENES) {
		bar.webContents.send(HOST_CHANNEL, { type: 'hide' } satisfies HostEvent)
		await wait({ ms: 250 })
		for (const event of scene.events) bar.webContents.send(HOST_CHANNEL, event)
		await wait({ ms: 250 })
		// The real window is sized to the bar, so a picture of a fixed one would be mostly nothing.
		const tall = await bar.webContents.executeJavaScript(
			"Math.ceil(document.querySelector('#bar').getBoundingClientRect().height) + 48",
		)
		bar.setSize(760, Math.max(120, Number(tall)))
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
		config: Config.parse({ hotkeys: ['Control+Alt+J', 'Mouse+TiltLeft'] }),
		dictationKeys: Object.entries(DICTATION_KEYS).map(([id, key]) => ({ id, title: key.title })),
		claude: { path: 'C:\\Users\\you\\.local\\bin\\claude.exe', plan: 'Claude Max', version: '2.1.327' },
		refusedHotkeys: [],
		isLaunchAtLogin: true,
		version: '0.1.9',
		files: {
			config: 'C:\\Users\\you\\.bol\\windows.json',
			memory: 'C:\\Users\\you\\.bol\\memory',
			log: 'C:\\Users\\you\\.bol\\bol-windows.log',
			mcp: 'C:\\Users\\you\\.bol\\mcp.json',
			prompt: 'C:\\Users\\you\\.bol\\system_prompt.md',
			commands: 'C:\\Users\\you\\.bol\\commands.json',
			captures: 'C:\\Users\\you\\.bol\\captures.jsonl',
			spend: 'C:\\Users\\you\\.bol\\spend.jsonl',
		},
		workspaceDefault: 'C:\\Users\\you\\.bol\\workspace',
		home: 'C:\\Users\\you',
		vox: { path: 'C:\\Users\\you\\.local\\bin\\vox.cmd' },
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
			{ file: 'a.md', name: 'prefers-chrome', description: 'Opens links in Chrome, never Edge.', type: 'user' },
			{
				file: 'b.md',
				name: 'work-hours',
				description: 'Heads-down 9 to 12; no interruptions then.',
				type: 'project',
			},
		],
	} satisfies SettingsEvent)
	settings.webContents.send(SETTINGS_CHANNEL, {
		type: 'health',
		isChecking: false,
		checkedAt: new Date().toISOString(),
		items: [
			{ id: 'claudeCode', title: 'Claude Code', isOk: true, text: 'v2.1.327', isEssential: true },
			{ id: 'claudeAccount', title: 'Claude login', isOk: true, text: 'Claude Max · signed in', isEssential: true },
			{
				id: 'speechToText',
				title: 'Listening',
				isOk: true,
				text: 'The speech endpoint accepted the login',
				isEssential: true,
			},
			{ id: 'planUsage', title: 'Plan usage', isOk: true, text: '3 limits reported', isEssential: false },
		],
	} satisfies SettingsEvent)
	settings.webContents.send(SETTINGS_CHANNEL, {
		type: 'prompts',
		// The brain's own prompt, abbreviated: the picture only has to show the editor.
		defaultText: [
			'# You are Bol',
			"You are Bol, the user's voice-driven personal assistant running on their Windows PC.",
			'- The user talks to you out loud. Their words reach you as a speech-to-text transcript, which may',
			'  contain recognition errors: infer the intended meaning.',
			'- Your final reply is read aloud by a text-to-speech voice, so it MUST be short: usually one',
			'  sentence, at most two, roughly 25 words.',
			'- Plain spoken English only: no markdown, lists, code, emoji, URLs or file paths unless asked.',
			'- Personality: calm, capable, efficient, with a light dry wit. Never sycophantic.',
		].join('\n'),
		customText: null,
	} satisfies SettingsEvent)
	settings.webContents.send(SETTINGS_CHANNEL, {
		type: 'commands',
		items: [
			{
				name: 'open-hosts',
				say: ['open hosts', 'open the hosts file'],
				does: 'Opens C:\\Windows\\System32\\drivers\\etc\\hosts',
				needsConfirmation: false,
				action: { kind: 'open', target: 'C:\\Windows\\System32\\drivers\\etc\\hosts' },
			},
			{
				name: 'add-task',
				say: ['add task', 'add a task'],
				does: 'Runs bol-task.ps1 {{rest}}',
				needsConfirmation: true,
				action: { kind: 'run', command: 'bol-task.ps1 {{rest}}', cwd: null },
			},
		],
		error: null,
	} satisfies SettingsEvent)
	const minutesAgo = ({ minutes }: { minutes: number }) =>
		new Date(Date.now() - minutes * 60_000).toISOString()
	settings.webContents.send(SETTINGS_CHANNEL, {
		type: 'captures',
		items: [
			{
				at: minutesAgo({ minutes: 2 }),
				source: 'bar',
				route: 'dictate',
				reason: 'the default route',
				text: 'Let me know when we can do this. It will take half an hour, so I will need half an hour of your time.',
			},
			{
				at: minutesAgo({ minutes: 9 }),
				source: 'bar',
				route: 'command',
				reason: 'the phrase "open hosts"',
				text: 'Open hosts',
				command: 'open-hosts',
			},
			{
				at: minutesAgo({ minutes: 24 }),
				source: 'dictation',
				route: 'dictate',
				reason: 'what this capture was started for',
				text: 'The threshold now follows the capture’s own peak rather than the room’s floor.',
			},
			{
				at: minutesAgo({ minutes: 48 }),
				source: 'bar',
				route: 'ask',
				reason: 'the default route',
				text: 'How much of the plan is left this week?',
			},
			{
				at: minutesAgo({ minutes: 51 }),
				source: 'bar',
				route: 'discard',
				reason: 'a noise, not a word',
				text: '',
			},
		],
	} satisfies SettingsEvent)
	settings.webContents.send(SETTINGS_CHANNEL, {
		type: 'skills',
		skills: [
			{ name: 'docx', description: 'Create and edit Word documents.' },
			{ name: 'pdf', description: 'Read, split, merge and fill PDFs.' },
			{ name: 'release', description: 'Tag a release and write the notes.' },
		],
	} satisfies SettingsEvent)
	settings.webContents.send(SETTINGS_CHANNEL, {
		type: 'mcp',
		entries: [
			{ name: 'linear', kind: 'http', summary: 'https://mcp.linear.app/mcp', isEnabled: true },
			{
				name: 'github',
				kind: 'stdio',
				summary: 'npx -y @modelcontextprotocol/server-github',
				isEnabled: true,
			},
			{ name: 'postgres', kind: 'stdio', summary: 'npx -y @bytebase/dbhub', isEnabled: false },
		],
		servers: [
			{ name: 'linear', status: 'needs-auth', error: null, source: 'user', tools: null },
			{ name: 'github', status: 'connected', error: null, source: 'user', tools: 34 },
		],
		problems: [],
		signingIn: [],
		error: null,
	} satisfies SettingsEvent)
	settings.show()
	await wait({ ms: 700 })
	const PANES = [
		'assistant',
		'voice',
		'listening',
		'dictation',
		'dictionary',
		'shortcuts',
		'commands',
		'actions',
		'history',
		'memory',
		'general',
	]
	for (const pane of PANES) {
		await settings.webContents.executeJavaScript(
			`document.querySelector('nav button[data-pane="${pane}"]').click()`,
		)
		await wait({ ms: 250 })
		await shoot({ window: settings, name: `settings-${pane}` })
		// A pane taller than the window needs more than one picture, or its lower cards never show up.
		for (let frame = 2; frame <= 4; frame++) {
			const isMore = await settings.webContents.executeJavaScript(
				`(() => { const s = document.querySelector('#scroll')
					if (s.scrollTop + s.clientHeight >= s.scrollHeight - 4) return false
					s.scrollTop += s.clientHeight - 40
					return true })()`,
			)
			if (isMore !== true) break
			await wait({ ms: 250 })
			await shoot({ window: settings, name: `settings-${pane}-${frame}` })
		}
	}

	// The Voice pane with vox chosen: the rows for the two engines are mutually exclusive, so the
	// default shot above never shows vox's.
	await settings.webContents.executeJavaScript(
		'document.querySelector("nav button[data-pane=voice]").click();' +
			' const e = document.querySelector("#voice-engine"); e.value = "vox";' +
			' e.dispatchEvent(new Event("change"))',
	)
	await wait({ ms: 250 })
	await shoot({ window: settings, name: 'settings-voice-vox' })

	// The command editor, which only exists once you have asked for one.
	await settings.webContents.executeJavaScript(
		'document.querySelector("nav button[data-pane=commands]").click();' +
			' document.querySelector("#add-command").click()',
	)
	await wait({ ms: 300 })
	await shoot({ window: settings, name: 'settings-commands-editor' })

	app.quit()
})
