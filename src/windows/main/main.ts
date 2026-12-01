// Bol for Windows: the host around the brain. A tray icon, one global hotkey, and a bar that listens,
// shows what Claude is doing and reads the answer out loud.
//
// The Mac app (src/swift/) is the reference: the same contract, with Windows parts underneath. Audio in
// and speech out happen in the window, which has the microphone and the system voices; the network, the
// brain and the hotkey live here.

import {
	app,
	BrowserWindow,
	clipboard,
	dialog,
	globalShortcut,
	ipcMain,
	Menu,
	nativeImage,
	screen,
	shell,
	Tray,
} from 'electron'
import { mkdirSync, readFileSync } from 'node:fs'
import { readdir, readFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Brain, type BrainEvent } from './brain-bridge'
import { HERE, ROOT } from './here'
import { accessToken, account, claudeExecutable, claudeVersion, forgetCachedLogin } from './claude-auth'
import { gatesFrom, readConfig, writeConfig, type Config } from './config'
import { forgetAllCaptures, forgetCapture, logCapture, readCaptures } from './captures'
import { describe, needsConfirmation, phrasesOf, readCommands, runCommand, type Command } from './commands'
import { deliverText } from './deliver'
import { route, type Capture, type Decision, type RouteName } from './router'
import { NO_SPEECH, VoiceActivity, type Speech } from './voice-activity'
import { Control, type ControlAction, type Front } from './control'
import { Dictation } from './dictation'
import { checkHealth, type HealthItem } from './health'
import {
	HOST_CHANNEL,
	PILL_CHANNEL,
	SETTINGS_CHANNEL,
	SETTINGS_INPUT_CHANNEL,
	WINDOW_CHANNEL,
	type HostEvent,
	type PillEvent,
	type SettingsEvent,
	type SettingsInput,
	type SkillItem,
	type McpServerStatus,
	type WindowEvent,
} from './ipc'
import { DICTATION_KEYS } from './keys'
import { MouseWatcher, mouseInput, mouseTitle } from './mouse-watcher'
import * as mcp from './mcp-config'
import { log } from './log'
import {
	BOL_DIR,
	CAPTURES_FILE,
	COMMANDS_FILE,
	CONFIG_FILE,
	DICTATION_FILE,
	LOG_FILE,
	MCP_FILE,
	MEMORY_DIR,
	PROMPT_FILE,
	WORKSPACE_DIR,
} from './paths'
import { planUsage } from './plan-usage'
import { readPrompts, writePrompt } from './prompts'
import { ClaudeSpeechToTextSession } from './stt-claude'

/** How long the bar stays up after Bol has finished answering. */
const HIDE_DELAY_MS = 2_500
/** After the brain dies, how long before starting it again. */
const RESTART_DELAY_MS = 2_000
/** If the recognizer never sends its last words, go with what we already heard. */
const FLUSH_GIVE_UP_MS = 3_000
/**
 * What a capture nothing else has claimed is for. Speaking is dictation: the words are the point, and
 * they cost nothing against the plan. Typing into the bar is asking: you are already at a keyboard, so
 * putting words through it to get the same words back would be a strange thing to want -- and it leaves
 * Claude reachable without a route key, which is still Phase 3 of docs/voice-routing.md. Neither is a
 * setting yet; that is the same phase.
 */
const SPOKEN_ROUTE: RouteName = 'dictate'
const TYPED_ROUTE: RouteName = 'ask'
/** Let the bar's window finish going away before Ctrl+V, or the paste arrives before the focus does. */
const FOCUS_SETTLE_MS = 120
/**
 * The longest the bar will wait to find out what it is taking the keyboard from, once the helper has
 * answered at least once. Past this it opens anyway: being slow to appear is worse than dictation falling
 * back to the clipboard this once.
 */
const FRONT_WINDOW_BUDGET_MS = 400
/**
 * And the longest it will wait before the helper has ever answered. The first request pays for a
 * PowerShell start and a C# compile, which takes seconds, not milliseconds — and a trigger that lands in
 * those first few seconds is exactly when this was going wrong: 400 ms was not enough, so Bol had no
 * window to paste into and quietly left the words on the clipboard. Waiting is the lesser fault, and it
 * only ever happens once, because `warmControl` is already paying this at launch.
 */
const COLD_WINDOW_BUDGET_MS = 4_000
/**
 * How long the bar waits to be told where a capture goes before it gives up on being answered. It then
 * does nothing with it: the words are on the clipboard already, and sending them somewhere after being
 * asked not to decide would be the one thing this shortcut exists to prevent.
 */
const CHOICE_GIVE_UP_MS = 30_000

type State = 'idle' | 'listening' | 'choosing' | 'thinking' | 'speaking'

let config: Config = readConfig()
let window: BrowserWindow | null = null
let pill: BrowserWindow | null = null
let settings: BrowserWindow | null = null
let tray: Tray | null = null
/** Shortcuts Windows would not give Bol, usually because another app got there first. */
let refusedHotkeys: string[] = []
/** The mouse half of the Talk shortcut; it only runs a hook while a mouse binding exists. */
const mouseWatcher = new MouseWatcher({
	onTrigger: (input) => void triggered({ by: input, isPicking: pickMouseInputs.has(input) }),
})
/** The mouse controls bound to the pick shortcut, so a trigger knows which list it came from. */
const pickMouseInputs = new Set<string>()
let brain: Brain | null = null
/** What the Assistant pane's Engine badge says. The brain reports `ready` once it is up. */
let brainState: 'ready' | 'restarting' = 'restarting'
/** What the brain last told us it can use and how its MCP servers are doing; Settings shows both. */
let skills: SkillItem[] = []
let mcpServers: McpServerStatus[] = []
let mcpProblems: { name: string; error: string }[] = []
/** Servers whose sign-in page is open, waiting for the user to finish in the browser. */
let signingIn = new Set<string>()
/** A problem with mcp.json, or with the change Settings last asked for. Cleared by the next one. */
let mcpError: string | null = null
let health: HealthItem[] = []
let isCheckingHealth = false
let healthCheckedAt: string | null = null
/** Claude Code's version, asked once in the background and shown in Settings. */
let claudeCodeVersion: string | null = null
const control = new Control()
let dictation: Dictation | null = null
let signedInPlan: string | null = null
let listening: ClaudeSpeechToTextSession | null = null
let state: State = 'idle'
let hideTimer: NodeJS.Timeout | null = null
/** The confirmed text of this utterance, and the interim text trailing it. */
let heard = { final: '', interim: '' }
/** How much of this capture held speech, so a trigger nobody spoke into can be dropped in silence. */
let activity: VoiceActivity | null = null
/**
 * The window that had the keyboard when the bar opened. The bar does not take focus, so this is only ever
 * the fallback for a capture that ends with one of Bol's own windows in front.
 */
let wasInFront: Front | null = null
/** Whether this capture ends by asking where the words go, rather than taking the default route. */
let isPicking = false
/** The route chosen by hand, if one was chosen before the capture ended. */
let chosenRoute: RouteName | null = null
/** A finished capture with nowhere to go yet, held while the bar waits to be told. */
let pending: { capture: Capture; commands: Command[]; speech: Speech } | null = null
let choiceTimer: NodeJS.Timeout | null = null
/** Rises with every request, so the brain can tell which one an answer belongs to. */
let seq = 0
/** Rises every time the bar opens or closes, so work started for an earlier one can drop out. */
let generation = 0

function send({ event }: { event: HostEvent }) {
	window?.webContents.send(HOST_CHANNEL, event)
}

function setState({ next }: { next: State }) {
	state = next
	send({ event: { type: 'state', state: next } })
}

function cancelHide() {
	if (hideTimer != null) clearTimeout(hideTimer)
	hideTimer = null
}

function hideBar() {
	cancelHide()
	cancelChoice()
	pending = null
	isPicking = false
	chosenRoute = null
	generation++
	send({ event: { type: 'hide' } })
	// Whatever the pointer was over, it is not over the bar now.
	window?.setIgnoreMouseEvents(true, { forward: true })
	window?.hide()
	setState({ next: 'idle' })
}

function hideBarSoon() {
	cancelHide()
	hideTimer = setTimeout(hideBar, HIDE_DELAY_MS)
}

// The bar ─────────────────────────────────────────────────────────────────────

function createWindow() {
	const bar = new BrowserWindow({
		width: 760,
		// Room for a long instruction. The bar is drawn at the bottom of this window and grows upward, so
		// the height is a ceiling for a sentence that keeps going, not the size of anything.
		height: 520,
		show: false,
		frame: false,
		transparent: true,
		resizable: false,
		skipTaskbar: true,
		alwaysOnTop: true,
		hasShadow: false,
		fullscreenable: false,
		// Never focusable, for the same reason the dictation pill is not: the box you were typing in has to
		// keep the keyboard. A bar that took focus had to hand it back afterwards, and every way that could
		// go wrong was words that landed nowhere.
		focusable: false,
		webPreferences: {
			preload: join(HERE, 'preload.cjs'),
			contextIsolation: true,
			sandbox: false,
			// Hidden, this window still captures the microphone for dictation.
			backgroundThrottling: false,
		},
	})
	bar.setAlwaysOnTop(true, 'screen-saver')
	bar.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
	// Mostly transparent, but still a window: left alone it would swallow every click in the lower middle of
	// the screen -- including the one on the text box you are about to dictate into. The renderer asks for
	// clicks back while the pointer is over the bar itself, so its own buttons still work.
	bar.setIgnoreMouseEvents(true, { forward: true })
	void bar.loadFile(join(HERE, 'hud.html'))
	bar.on('closed', () => {
		window = null
	})
	// A link in a reply opens in the real browser, never inside the bar.
	bar.webContents.setWindowOpenHandler(({ url }) => {
		if (/^https?:\/\//.test(url)) void shell.openExternal(url)
		return { action: 'deny' }
	})
	window = bar
}

function placeWindow() {
	if (window == null) return
	const work = screen.getPrimaryDisplay().workArea
	const [width = 760, height = 520] = window.getSize()
	window.setPosition(Math.round(work.x + (work.width - width) / 2), Math.round(work.y + work.height - height - 40))
}

// The dictation pill ──────────────────────────────────────────────────────────

function sendPill({ event }: { event: PillEvent }) {
	pill?.webContents.send(PILL_CHANNEL, event)
}

/**
 * Never focusable: dictation types into the app the user is already in, and a window that took focus
 * would take the keystrokes with it.
 */
function createPill() {
	const bubble = new BrowserWindow({
		width: 460,
		height: 70,
		show: false,
		frame: false,
		transparent: true,
		resizable: false,
		skipTaskbar: true,
		alwaysOnTop: true,
		focusable: false,
		hasShadow: false,
		webPreferences: { preload: join(HERE, 'preload-pill.cjs'), contextIsolation: true, sandbox: false },
	})
	bubble.setAlwaysOnTop(true, 'screen-saver')
	bubble.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
	void bubble.loadFile(join(HERE, 'pill.html'))
	bubble.on('closed', () => {
		pill = null
	})
	pill = bubble
}

function showPill() {
	if (pill == null) createPill()
	const work = screen.getPrimaryDisplay().workArea
	const [width = 460, height = 70] = pill?.getSize() ?? []
	pill?.setPosition(Math.round(work.x + (work.width - width) / 2), Math.round(work.y + work.height - height - 70))
	// showInactive, never show: the app being dictated into keeps the keyboard.
	pill?.showInactive()
}

// Settings ────────────────────────────────────────────────────────────────────

function sendSettings({ event }: { event: SettingsEvent }) {
	settings?.webContents.send(SETTINGS_CHANNEL, event)
}

function openSettings() {
	if (settings != null) {
		if (settings.isMinimized()) settings.restore()
		settings.show()
		settings.focus()
		return
	}
	const panel = new BrowserWindow({
		width: 900,
		height: 680,
		minWidth: 740,
		minHeight: 540,
		title: 'Bol Settings',
		show: false,
		autoHideMenuBar: true,
		backgroundColor: '#141417',
		webPreferences: { preload: join(HERE, 'preload-settings.cjs'), contextIsolation: true, sandbox: false },
	})
	void panel.loadFile(join(HERE, 'settings.html'))
	panel.once('ready-to-show', () => panel.show())
	panel.on('closed', () => {
		settings = null
	})
	settings = panel
}

function sendSettingsConfig() {
	sendSettings({
		event: {
			type: 'config',
			config,
			dictationKeys: Object.entries(DICTATION_KEYS).map(([id, key]) => ({ id, title: key.title })),
			claude: { path: claudeExecutable, plan: signedInPlan, version: claudeCodeVersion },
			refusedHotkeys,
			isLaunchAtLogin: app.getLoginItemSettings().openAtLogin,
			version: bolVersion(),
			files: {
				config: CONFIG_FILE,
				memory: MEMORY_DIR,
				log: LOG_FILE,
				mcp: MCP_FILE,
				prompt: PROMPT_FILE,
				commands: COMMANDS_FILE,
				captures: CAPTURES_FILE,
			},
			workspaceDefault: WORKSPACE_DIR,
			home: homedir(),
		},
	})
	sendSettings({ event: { type: 'brain', state: brainState } })
}

/** The week's dictations, newest first. A short file read beats keeping them in memory. */
async function sendDictations() {
	let lines: string[] = []
	try {
		lines = (await readFile(DICTATION_FILE, 'utf8')).split('\n').filter((line) => line.trim() !== '')
	} catch {
		lines = []
	}
	const records = lines
		.slice(-40)
		.reverse()
		.flatMap((line) => {
			try {
				const parsed = JSON.parse(line)
				return typeof parsed?.text === 'string' ? [{ at: String(parsed.at ?? ''), text: parsed.text }] : []
			} catch {
				return []
			}
		})
	sendSettings({ event: { type: 'dictations', records } })
}

/** What the brain has chosen to remember: one Markdown file each, with name and description up top. */
async function sendMemories() {
	let names: string[] = []
	try {
		names = (await readdir(MEMORY_DIR)).filter((name) => name.endsWith('.md') && name !== 'MEMORY.md')
	} catch {
		names = []
	}
	const items = []
	for (const name of names.sort()) {
		const file = join(MEMORY_DIR, name)
		let text = ''
		try {
			text = await readFile(file, 'utf8')
		} catch {
			continue
		}
		const field = (key: string) => new RegExp(`^${key}:\\s*(.+)$`, 'm').exec(text)?.[1]?.trim() ?? ''
		items.push({
			file,
			name: field('name') === '' ? name.replace(/\.md$/, '') : field('name'),
			description: field('description'),
			// The frontmatter nests it under `metadata:`, so it is just another line to find.
			type: field('type'),
		})
	}
	sendSettings({ event: { type: 'memories', items } })
}

/**
 * Bol's own version. Run from source there is no packaged app for Electron to read one from, and
 * `app.getVersion()` then answers with Electron's, so the repo's package.json is the source of truth.
 */
function bolVersion(): string {
	if (app.isPackaged) return app.getVersion()
	try {
		const version = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))?.version
		return typeof version === 'string' ? version : app.getVersion()
	} catch {
		return app.getVersion()
	}
}

/** The instructions Bol appends to Claude Code's prompt, and the default to compare them against. */
async function sendPrompts() {
	const prompts = await readPrompts()
	sendSettings({ event: { type: 'prompts', ...prompts } })
}

function sendSkills() {
	sendSettings({ event: { type: 'skills', skills } })
}

/** Read from the file each time, so a command edited by hand shows up without a restart. */
/** Everything Bol has heard. The one list in Settings that is not a setting: it is what was said. */
async function sendCaptures() {
	sendSettings({ event: { type: 'captures', items: await readCaptures() } })
}

function sendCommands() {
	const { list, error } = readCommands()
	sendSettings({
		event: {
			type: 'commands',
			items: list.map((command) => ({
				name: command.name,
				say: command.say,
				does: describe({ command }),
				needsConfirmation: needsConfirmation({ command }),
			})),
			error,
		},
	})
}

/** The file and what the brain makes of it, together: a row is only honest with both halves. */
async function sendMcp() {
	const read = await mcp.entries()
	sendSettings({
		event: {
			type: 'mcp',
			entries: read.entries,
			servers: mcpServers,
			problems: mcpProblems,
			signingIn: [...signingIn],
			error: mcpError ?? read.error ?? null,
		},
	})
}

/** Runs a change to mcp.json, keeps the problem if there was one, and redraws either way. */
function changeMcp({ run }: { run: () => Promise<string | null> }) {
	void run().then((problem) => {
		mcpError = problem
		// The brain is watching the file, so it reconnects on its own; ask it where that got to.
		if (problem == null) brain?.send({ command: { type: 'mcpStatus' } })
		void sendMcp()
	})
}

/** Checks everything Bol leans on. One run at a time: the probes cost a round trip each. */
function runHealth() {
	if (isCheckingHealth) return
	isCheckingHealth = true
	sendSettings({ event: { type: 'health', items: health, isChecking: true, checkedAt: healthCheckedAt } })
	void checkHealth().then((items) => {
		health = items
		isCheckingHealth = false
		healthCheckedAt = new Date().toISOString()
		sendSettings({ event: { type: 'health', items, isChecking: false, checkedAt: healthCheckedAt } })
	})
}

/** Saves a change and does whatever it implies: a new shortcut, a different dictation key, a new brain. */
function applyConfig({ change }: { change: Partial<Config> }) {
	const before = config
	config = { ...config, ...change }
	writeConfig({ config })
	if (change.hotkeys != null) registerHotkeys()
	if (
		change.isDictationEnabled !== undefined ||
		change.dictationKey != null ||
		(change.isDictationEnabled ?? before.isDictationEnabled) !== before.isDictationEnabled
	) {
		dictation?.restart()
	}
	// Everything the brain reads from its environment needs a new brain to take effect.
	const isBrainSetting = (['effort', 'model', 'isChromeEnabled', 'isScreenEnabled', 'workspaceDir'] as const).some(
		(key) => change[key] !== undefined && change[key] !== before[key],
	)
	if (isBrainSetting) restartBrain()
	sendConfig()
	sendSettingsConfig()
	void refreshTrayMenu()
}

// Listening ───────────────────────────────────────────────────────────────────

/** Bol's own windows as Windows handles, so a foreground reading can tell "you moved" from "the bar". */
function ownWindows(): number[] {
	const handles: number[] = []
	for (const own of [window, pill, settings]) {
		if (own == null || own.isDestroyed()) continue
		try {
			const buffer = own.getNativeWindowHandle()
			handles.push(buffer.length >= 8 ? Number(buffer.readBigUInt64LE(0)) : buffer.readUInt32LE(0))
		} catch {
			// A window that has gone is not one to paste into either.
		}
	}
	return handles
}

/** Whatever `of` resolves to, or null if it takes longer than `ms`. The promise is left to finish alone. */
function within<T>({ ms, of }: { ms: number; of: Promise<T> }): Promise<T | null> {
	return Promise.race([of, new Promise<null>((resolve) => setTimeout(() => resolve(null), ms))])
}

/**
 * Start the control helper before anything needs it. Its first request pays for a PowerShell start and a
 * C# compile, and the first thing to want one is the bar, which has to open now and not in a second.
 */
function warmControl() {
	void readFront({ ms: COLD_WINDOW_BUDGET_MS }).catch(() => {})
}

/** True once the helper has answered anything, which is when a short budget becomes reasonable. */
let isControlWarm = false

/** The window in front, within a budget that depends on whether the helper has ever spoken. */
async function readFront({ ms }: { ms?: number } = {}): Promise<Front | null> {
	const budget = ms ?? (isControlWarm ? FRONT_WINDOW_BUDGET_MS : COLD_WINDOW_BUDGET_MS)
	const front = await within({ ms: budget, of: control.frontWindow() })
	if (front != null) isControlWarm = true
	return front
}

function spokenText(): string {
	return [heard.final, heard.interim]
		.filter((part) => part !== '')
		.join(' ')
		.trim()
}

/**
 * Every press of the Talk shortcut, whichever binding it came from, with what Bol was doing at the time.
 * A press that opens the bar and a press that is never delivered look identical from the outside — the
 * bar just sits there — and this is the line that tells them apart.
 */
async function triggered({ by, isPicking: isPick = false }: { by: string; isPicking?: boolean }) {
	log({ msg: `talk: ${by} pressed while ${state}${isPick ? ' (choose)' : ''}` })
	await openBar({ isPicking: isPick })
}

async function openBar({ isPicking: isPick = false }: { isPicking?: boolean } = {}) {
	cancelHide()
	if (window == null) createWindow()
	if (state !== 'idle') {
		// Already up: pressing again means "that is all I wanted to say". The pick shortcut says that too,
		// and adds "and ask me where it goes" -- so it can be reached for halfway through an ordinary capture.
		if (state === 'listening') {
			if (isPick) isPicking = true
			submit()
		} else log({ msg: `talk: ignored, the bar is ${state}` })
		return
	}
	isPicking = isPick
	chosenRoute = null
	placeWindow()
	// showInactive, never show: whatever you were typing in keeps the keyboard. Nothing is taken, so nothing
	// has to be handed back, and the paste has no race with the focus to lose.
	window?.showInactive()
	// Only a fallback now, for a capture that ends with Bol itself in front. Not awaited: the bar takes
	// nothing from anyone, so there is nothing it needs to find out before it can appear.
	wasInFront = null
	void readFront().then((front) => {
		wasInFront = front
	})
	if (claudeExecutable == null) {
		send({ event: { type: 'error', message: 'Claude Code is not installed, or not on your PATH.' } })
		hideBarSoon()
		return
	}
	heard = { final: '', interim: '' }
	activity = new VoiceActivity()
	const opened = ++generation
	// It should never have the focus. If this ever says it does, that is the bug, and this is where it shows.
	log({ msg: `bar: listening (focused: ${window?.isFocused() === true})` })
	setState({ next: 'listening' })
	send({ event: { type: 'routes', isOn: isPicking } })
	send({ event: { type: 'listen' } })

	const token = await accessToken({ isUserAction: true })
	if (opened !== generation) return // the bar was closed while the token was being fetched
	if (token == null) {
		send({ event: { type: 'error', message: 'Sign in to Claude Code first: run claude in a terminal.' } })
		setState({ next: 'idle' })
		hideBarSoon()
		return
	}
	const session = new ClaudeSpeechToTextSession({
		onTranscript: ({ text, isFinal }) => {
			if (isFinal) {
				heard.final = [heard.final, text].filter((part) => part !== '').join(' ')
				heard.interim = ''
			} else {
				heard.interim = text
			}
			send({ event: { type: 'transcript', text: spokenText(), isFinal } })
		},
		onError: ({ message, isUnauthorized }) => {
			log({ msg: `stt: ${message}` })
			if (isUnauthorized) forgetCachedLogin()
			send({ event: { type: 'error', message } })
		},
		onFinished: () => {
			if (state === 'thinking') finishListening()
		},
	})
	listening = session
	session.start({ token })
}

/** Enter: stop capturing, let the recognizer flush, then send what it heard. */
function submit() {
	if (state !== 'listening') return
	send({ event: { type: 'stopCapture' } })
	setState({ next: 'thinking' })
	if (listening == null) return finishListening()
	listening.flush()
	setTimeout(() => {
		if (state === 'thinking' && listening != null) finishListening()
	}, FLUSH_GIVE_UP_MS)
}

function finishListening() {
	const text = spokenText()
	const speech = activity?.measure() ?? NO_SPEECH
	activity = null
	listening?.cancel()
	listening = null
	heard = { final: '', interim: '' }
	const capture: Capture = {
		text,
		capturedMs: speech.capturedMs,
		voicedMs: speech.voicedMs,
		longestRunMs: speech.longestRunMs,
		startedAs: null,
		chosenAs: chosenRoute,
	}
	const { list: commands } = readCommands()
	const decision = route({
		capture,
		gates: gatesFrom({ config }),
		defaultRoute: SPOKEN_ROUTE,
		commands: phrasesOf({ commands }),
	})
	if (decision.route === 'discard') {
		// Quietly: a trigger nobody spoke into should feel like nothing happened, because nothing did. The
		// gates come before the question, too: there is nothing to choose between when there are no words.
		logCapture({ capture, decision, source: 'bar', speech })
		void sendCaptures()
		log({ msg: `bar: dropped (${decision.reason})` })
		hideBar()
		return
	}
	if (isPicking && chosenRoute == null) return askWhere({ capture, commands, speech, text: decision.text })
	logCapture({ capture, decision, source: 'bar', speech })
	void sendCaptures()
	log({ msg: `heard: ${decision.text} → ${decision.route} (${decision.reason})` })
	send({ event: { type: 'transcript', text: decision.text, isFinal: true } })
	act({ decision, commands })
}

function cancelChoice() {
	if (choiceTimer != null) clearTimeout(choiceTimer)
	choiceTimer = null
}

/**
 * Hold the words and ask. Nothing is logged to History yet, because where a capture went is half of what
 * History is for and that is exactly what has not been settled -- but the transcript goes to the
 * clipboard now, so the floor holds while the question is open: the words exist somewhere reachable
 * before anybody has to answer anything.
 */
function askWhere({
	capture,
	commands,
	speech,
	text,
}: {
	capture: Capture
	commands: Command[]
	speech: Speech
	text: string
}) {
	pending = { capture, commands, speech }
	clipboard.writeText(text)
	setState({ next: 'choosing' })
	send({ event: { type: 'transcript', text, isFinal: true } })
	log({ msg: `heard: ${text} -> waiting to be told where it goes` })
	cancelChoice()
	choiceTimer = setTimeout(giveUpOnChoice, CHOICE_GIVE_UP_MS)
}

/**
 * A route button. Pressed while the bar is still listening it means "this one, and I am done"; pressed
 * after, it answers the question the bar is holding the words for.
 */
function chooseRoute({ route: chosen }: { route: RouteName }) {
	if (state === 'listening') {
		chosenRoute = chosen
		submit()
		return
	}
	if (state !== 'choosing' || pending == null) return
	cancelChoice()
	const { commands, speech } = pending
	const capture = { ...pending.capture, chosenAs: chosen }
	pending = null
	const decision = route({
		capture,
		gates: gatesFrom({ config }),
		defaultRoute: SPOKEN_ROUTE,
		commands: phrasesOf({ commands }),
	})
	logCapture({ capture, decision, source: 'bar', speech })
	void sendCaptures()
	log({ msg: `chose: ${decision.text} -> ${decision.route}` })
	setState({ next: 'thinking' })
	act({ decision, commands })
}

/**
 * Nobody answered. Bol does not get to decide instead -- that is what was asked of it -- so the capture
 * is recorded as going nowhere and the bar goes away. The words are still on the clipboard and in
 * History, which is the whole of what was promised.
 */
function giveUpOnChoice() {
	if (state !== 'choosing' || pending == null) return
	const { capture, speech } = pending
	pending = null
	const decision: Decision = {
		route: 'discard',
		text: capture.text.trim(),
		reason: 'nobody said where it goes',
	}
	logCapture({ capture, decision, source: 'bar', speech })
	void sendCaptures()
	log({ msg: `bar: nobody chose, left on the clipboard: ${decision.text}` })
	hideBar()
}

/**
 * What a decision does. The command half never reaches the brain, which is the whole point of it: a phrase
 * you set up yourself costs nothing and answers immediately.
 */
function act({ decision, commands }: { decision: Decision; commands: Command[] }) {
	if (decision.route === 'dictate') {
		void dictate({ text: decision.text })
		return
	}
	if (decision.route !== 'command') {
		brain?.send({ command: { type: 'say', text: decision.text, seq: ++seq } })
		return
	}
	const command = commands.find((one) => one.name === decision.command)
	if (command == null) {
		// Only reachable if the file changed between the match and here.
		send({ event: { type: 'error', message: `There is no command called ${decision.command}.` } })
		hideBarSoon()
		return
	}
	void runCommand({ command, argument: decision.argument ?? '' }).then(({ isError, message }) => {
		// Shown, not spoken: nobody wants a file path read out to them.
		if (isError) send({ event: { type: 'error', message } })
		else send({ event: { type: 'activity', text: message } })
		hideBarSoon()
	})
}

/**
 * Where the words should land, and whether the keyboard has to be handed over to get them there.
 *
 * Normally it never does. The bar is not focusable, so the box you were typing in still has the keyboard
 * when the capture ends, and `isAlreadyFront` is true: no handover, no settling, nothing to go wrong.
 * That holds whether you clicked the box before triggering or after -- the two orders are the same thing
 * from here, which is the point of the bar not taking focus in the first place.
 *
 * The fallback is for the case where Bol itself is what is in front: you opened it from the tray, or
 * clicked the bar. Then the window from trigger time stands and has to be given the keyboard back.
 */
async function pasteTarget(): Promise<{ target: Front | null; isAlreadyFront: boolean }> {
	const now = await readFront()
	if (now != null && !ownWindows().includes(now.window)) return { target: now, isAlreadyFront: true }
	return { target: wasInFront, isAlreadyFront: false }
}

/** How a window reads in the log: a handle alone tells nobody anything. */
function describeWindow({ front }: { front: Front | null }): string {
	if (front == null) return 'nothing'
	const name = front.title === '' ? front.process : `${front.process} “${front.title}”`
	return `${name} (${front.window})`
}

/**
 * The bar's own dictation. Three steps, in this order for a reason each.
 *
 * The clipboard is written first, so the words exist somewhere other than Bol's memory before anything
 * can go wrong. Then, only if the keyboard has to move at all, it goes back to whatever had it -- which
 * Windows allows while Bol is the window in front, so it is asked for before the bar is hidden, not
 * after. Only then does the paste go out.
 *
 * If any of that fails, the words are on the clipboard and the bar says so. That is the floor this is
 * built to: a capture can end up somewhere useless, but it can never end up nowhere.
 */
async function dictate({ text }: { text: string }) {
	clipboard.writeText(text)
	const { target, isAlreadyFront } = await pasteTarget()
	wasInFront = null
	// Nothing to hand back if you are already standing there.
	const isBack = isAlreadyFront || (target != null && (await control.activate({ window: target.window })))
	log({
		msg: `paste target: ${describeWindow({ front: target })}, ${
			isAlreadyFront ? 'already in front' : `handed back: ${isBack}`
		}`,
	})
	hideBar()
	if (!isBack) {
		// Nothing to paste into: Windows refused, or the bar was opened with nothing else in front.
		log({ msg: `dictated to the clipboard: ${text}` })
		return
	}
	try {
		await new Promise((resolve) => setTimeout(resolve, FOCUS_SETTLE_MS))
		// Where the keystroke is actually about to go. The handle Bol aimed at and the window holding the
		// keyboard a moment later are not always the same thing, and only this says which.
		const landing = await readFront()
		if (landing == null || landing.window !== target?.window) {
			log({ msg: `paste landing: ${describeWindow({ front: landing })}, not the target` })
		}
		await deliverText({ text, control, delivery: config.dictationDelivery, keepsClipboard: true })
		log({ msg: `dictated: ${text}` })
	} catch (e) {
		log({ msg: `bar: could not paste (${e})` })
		window?.showInactive()
		send({ event: { type: 'error', message: 'Bol could not paste that. It is on the clipboard.' } })
		hideBarSoon()
	}
}

/** Escape: stop whatever is happening and put the bar away. */
function cancel() {
	log({ msg: `bar: stopped while ${state}` })
	send({ event: { type: 'stopCapture' } })
	activity = null
	listening?.cancel()
	listening = null
	if (state === 'thinking' || state === 'speaking') brain?.send({ command: { type: 'interrupt' } })
	hideBar()
}

// The brain ───────────────────────────────────────────────────────────────────

function toolSummary({ event }: { event: BrainEvent }): string {
	const name = typeof event['name'] === 'string' ? event['name'] : 'Working'
	const summary = typeof event['summary'] === 'string' ? event['summary'] : ''
	return summary === '' ? name : `${name} · ${summary}`
}

function handleBrainEvent({ event }: { event: BrainEvent }) {
	switch (event.type) {
		case 'ready':
			log({ msg: 'brain: ready' })
			brainState = 'ready'
			sendSettings({ event: { type: 'brain', state: brainState } })
			break
		case 'tool':
			send({ event: { type: 'activity', text: toolSummary({ event }) } })
			break
		case 'text':
			if (typeof event['text'] === 'string') send({ event: { type: 'reply', text: event['text'] } })
			break
		case 'result': {
			const text = typeof event['text'] === 'string' ? event['text'] : ''
			if (text === '') break
			log({ msg: `replied: ${text.replace(/\s+/g, ' ')}` })
			setState({ next: config.isSpeechEnabled ? 'speaking' : 'idle' })
			send({ event: { type: 'result', text, isError: event['isError'] === true } })
			if (!config.isSpeechEnabled) hideBarSoon()
			break
		}
		case 'idle':
			if (state === 'thinking') {
				setState({ next: 'idle' })
				hideBarSoon()
			}
			break
		case 'screen':
			send({ event: { type: 'activity', text: 'Looking at your screen' } })
			break
		case 'control': {
			const id = String(event['id'])
			const action = event['action'] as ControlAction
			void control.run({ action }).then((result) => {
				brain?.send({ command: { type: 'controlResult', id, ...result } })
			})
			break
		}
		case 'skills':
			skills = Array.isArray(event['skills'])
				? (event['skills'] as SkillItem[]).filter((skill) => typeof skill?.name === 'string')
				: []
			sendSkills()
			break
		case 'mcpStatus':
			mcpServers = Array.isArray(event['servers']) ? (event['servers'] as McpServerStatus[]) : []
			mcpProblems = Array.isArray(event['problems'])
				? (event['problems'] as { name: string; error: string }[])
				: []
			// A server that has come back no longer needs the sign-in spinner.
			for (const server of mcpServers) if (server.status === 'connected') signingIn.delete(server.name)
			void sendMcp()
			break
		case 'mcpSignIn': {
			const name = String(event['name'])
			const url = typeof event['url'] === 'string' ? event['url'] : null
			if (url == null) {
				signingIn.delete(name)
				mcpError = `Couldn't open the sign-in page for ${name}${event['error'] == null ? '' : `: ${event['error']}`}`
			} else {
				// The brain opens the page itself; the host only has to say that it is waiting.
				signingIn.add(name)
				mcpError = null
			}
			void sendMcp()
			break
		}
		case 'mcpSignInDone':
			signingIn.delete(String(event['name']))
			void sendMcp()
			break
		default:
			break // log, task… nothing the bar shows yet
	}
}

function startDictation() {
	dictation = new Dictation({
		control,
		config: () => config,
		// The bar and dictation share one microphone; whoever got there first keeps it.
		isMicrophoneBusy: () => state !== 'idle',
		startCapture: () => send({ event: { type: 'captureOnly' } }),
		stopCapture: () => send({ event: { type: 'stopCapture' } }),
		onPhase: ({ phase, text, message }) => {
			if (phase === 'idle') {
				// History is a window onto a file that just changed, so it should not need a refresh.
				void sendCaptures()
				sendPill({ event: { type: 'hide' } })
				setTimeout(() => {
					if (dictation?.isActive !== true) pill?.hide()
				}, 200)
				return
			}
			showPill()
			sendPill({ event: { type: 'phase', phase, text, message } })
			if (phase === 'error') {
				setTimeout(() => {
					sendPill({ event: { type: 'hide' } })
					setTimeout(() => pill?.hide(), 200)
				}, 2_600)
			}
		},
	})
	dictation.start()
}

/** Restarts the brain and keeps the Engine badge honest while it comes back. */
function restartBrain() {
	brainState = 'restarting'
	sendSettings({ event: { type: 'brain', state: brainState } })
	brain?.restart()
}

function startBrain() {
	brain = new Brain({
		root: ROOT,
		claudeExecutable,
		config,
		onEvent: (event) => handleBrainEvent({ event }),
		onDown: ({ message }) => {
			send({ event: { type: 'error', message } })
			brainState = 'restarting'
			sendSettings({ event: { type: 'brain', state: brainState } })
			setTimeout(() => brain?.restart(), RESTART_DELAY_MS)
		},
	})
	brain.start()
}

// Tray and hotkey ─────────────────────────────────────────────────────────────

/**
 * Everything that opens the bar. Keyboard shortcuts go to Electron; a mouse one cannot, because
 * globalShortcut has no mouse accelerator, so those are handed to the watcher instead. One refused
 * shortcut never costs the others: each is registered on its own and only its own name is reported back.
 */
function registerHotkeys() {
	globalShortcut.unregisterAll()
	const refused: string[] = []
	const mouse: string[] = []
	pickMouseInputs.clear()
	for (const [shortcuts, isPicking] of [
		[config.hotkeys, false],
		[config.pickHotkeys, true],
	] as const) {
		for (const shortcut of shortcuts) {
			const input = mouseInput({ shortcut })
			if (input != null) {
				mouse.push(input)
				if (isPicking) pickMouseInputs.add(input)
				continue
			}
			let registered = false
			try {
				registered = globalShortcut.register(shortcut, () => void triggered({ by: shortcut, isPicking }))
			} catch (e) {
				log({ msg: `hotkey: ${shortcut} is not a shortcut Windows understands (${(e as Error).message})` })
			}
			if (!registered) refused.push(shortcut)
		}
	}
	refusedHotkeys = refused
	mouseWatcher.watch({ inputs: mouse })
	const all = [...config.hotkeys, ...config.pickHotkeys]
	const taken = all.filter((shortcut) => !refused.includes(shortcut))
	log({ msg: `hotkey: ${taken.length === 0 ? 'none registered' : taken.join(', ')}` })
	if (refused.length > 0) log({ msg: `hotkey: refused ${refused.join(', ')}` })
}

/** The first keyboard shortcut, for the places that can only show one: the bar and the tray. */
function firstHotkey(): string {
	return config.hotkeys.find((shortcut) => mouseInput({ shortcut }) == null) ?? config.hotkeys[0] ?? ''
}

/** A shortcut as a person reads it, so the tray can say "Tilt wheel left" rather than Mouse+TiltLeft. */
function hotkeyTitle({ shortcut }: { shortcut: string }): string {
	return mouseTitle({ shortcut }) ?? shortcut
}

function sendConfig() {
	send({
		event: {
			type: 'config',
			hotkey: firstHotkey(),
			isSpeechEnabled: config.isSpeechEnabled,
			voice: config.voice,
			speechRate: config.speechRate,
		},
	})
}

async function refreshTrayMenu() {
	const signedIn = await account()
	signedInPlan = signedIn?.plan ?? null
	tray?.setContextMenu(
		Menu.buildFromTemplate([
			{ label: `Talk to Bol (${hotkeyTitle({ shortcut: firstHotkey() })})`, click: () => void openBar() },
			{ label: 'Settings…', click: () => openSettings() },
			{ type: 'separator' },
			{ label: signedIn?.plan ?? 'Not signed in to Claude Code', enabled: false },
			{
				label: 'Read replies out loud',
				type: 'checkbox',
				checked: config.isSpeechEnabled,
				click: (item) => {
					config = { ...config, isSpeechEnabled: item.checked }
					writeConfig({ config })
					sendConfig()
				},
			},
			{ type: 'separator' },
			{ label: 'New conversation', click: () => brain?.send({ command: { type: 'reset' } }) },
			{ label: 'Restart the brain', click: () => brain?.restart() },
			{ label: 'Open the Bol folder', click: () => void shell.openPath(BOL_DIR) },
			{ label: 'Open the log', click: () => void shell.openPath(LOG_FILE) },
			{ type: 'separator' },
			{ label: 'Quit Bol', click: () => app.quit() },
		]),
	)
}

function buildTray() {
	const icon = nativeImage.createFromPath(join(ROOT, 'assets', 'windows', 'tray.png'))
	tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon)
	tray.setToolTip('Bol')
	void refreshTrayMenu()
	tray.on('click', () => openSettings())
}

// Wiring ──────────────────────────────────────────────────────────────────────

ipcMain.on(WINDOW_CHANNEL, (_event, message: WindowEvent) => {
	switch (message.type) {
		case 'ready':
			sendConfig()
			break
		case 'pcm': {
			const pcm = Buffer.from(message.pcm)
			// Dictation and the bar never listen at once, so whichever is open takes the audio.
			if (dictation?.acceptPcm({ pcm }) === true) break
			activity?.push({ pcm })
			listening?.send({ pcm })
			break
		}
		case 'level':
			if (dictation?.isActive === true) sendPill({ event: { type: 'level', level: message.level } })
			break
		case 'pointer':
			// Clicks land on the bar only while the pointer is on it; everywhere else they go straight through
			// to the app underneath, which is the one being dictated into.
			window?.setIgnoreMouseEvents(!message.isOver, { forward: true })
			break
		case 'route':
			chooseRoute({ route: message.route })
			break
		case 'submit':
			submit()
			break
		case 'cancel':
			cancel()
			break
		case 'micError':
			log({ msg: `bar: ${message.message}` })
			send({ event: { type: 'error', message: message.message } })
			setState({ next: 'idle' })
			hideBarSoon()
			break
		case 'speechDone':
			if (state === 'speaking') {
				setState({ next: 'idle' })
				hideBarSoon()
			}
			break
		default:
			break
	}
})

/** Puts a request to Bol as if it had been spoken. `--say` uses this, and so will dictation later. */
function ask({ text }: { text: string }) {
	cancelHide()
	if (window == null) createWindow()
	placeWindow()
	window?.showInactive()
	listening?.cancel()
	listening = null
	activity = null
	heard = { final: '', interim: '' }
	generation++
	// Through the router like anything else, so `--say "open hosts"` runs the command rather than asking
	// Claude to. Typed, so the gates that guard against a stray trigger stay out of the way.
	const capture: Capture = { text, capturedMs: 0, voicedMs: 0, longestRunMs: 0, startedAs: null, isTyped: true }
	const { list: commands } = readCommands()
	const decision = route({
		capture,
		gates: gatesFrom({ config }),
		defaultRoute: TYPED_ROUTE,
		commands: phrasesOf({ commands }),
	})
	logCapture({ capture, decision, source: 'bar', speech: NO_SPEECH })
	void sendCaptures()
	if (decision.route === 'discard') {
		log({ msg: `asked: nothing to do (${decision.reason})` })
		hideBar()
		return
	}
	setState({ next: 'thinking' })
	send({ event: { type: 'transcript', text: decision.text, isFinal: true } })
	log({ msg: `asked: ${decision.text} → ${decision.route} (${decision.reason})` })
	act({ decision, commands })
}

/**
 * A second copy of Bol does not start another app: it hands its arguments to the one already running.
 * That is how `--talk` (open the bar), `--settings`, `--say "…"` (ask without the microphone) and
 * `--quit` work.
 */
function handleArguments({ argv }: { argv: string[] }) {
	if (argv.includes('--quit')) return app.quit()
	if (argv.includes('--settings')) return openSettings()
	// Chromium reshuffles the command line, putting its own switches among ours, so the text travels
	// inside the switch rather than after it.
	const said = argv.find((argument) => argument.startsWith('--say='))?.slice('--say='.length)
	if (said != null && said !== '') return ask({ text: said })
	void openBar()
}

ipcMain.on(SETTINGS_INPUT_CHANNEL, (_event, input: SettingsInput) => {
	switch (input.type) {
		case 'ready':
			sendSettingsConfig()
			// The version comes from running `claude --version`, so it arrives a moment later.
			void claudeVersion().then((found) => {
				if (found === claudeCodeVersion) return
				claudeCodeVersion = found
				sendSettingsConfig()
			})
			break
		case 'save':
			applyConfig({ change: input.config })
			break
		case 'plan':
			sendSettings({ event: { type: 'plan', limits: null, isLoading: true } })
			void planUsage().then((result) => sendSettings({ event: { type: 'plan', ...result } }))
			break
		case 'dictations':
			void sendDictations()
			break
		case 'memories':
			void sendMemories()
			break
		case 'clearDictations':
			void rm(DICTATION_FILE, { force: true }).then(() => sendDictations())
			break
		case 'forgetMemory':
			// Only ever a file Settings was given, and only inside the memory folder.
			if (!input.file.startsWith(MEMORY_DIR)) break
			void rm(input.file, { force: true }).then(() => sendMemories())
			break
		case 'openMemory':
			if (!input.file.startsWith(MEMORY_DIR)) break
			void shell.openPath(input.file)
			break
		case 'copy':
			clipboard.writeText(input.text)
			break
		case 'launchAtLogin':
			app.setLoginItemSettings({ openAtLogin: input.isOn })
			sendSettingsConfig()
			break
		case 'open':
			if (input.what === 'usage') void shell.openExternal('https://claude.ai/settings/usage')
			else if (input.what === 'sound') void shell.openExternal('ms-settings:sound')
			else
				void shell.openPath(
					{
						log: LOG_FILE,
						mcp: MCP_FILE,
						memory: MEMORY_DIR,
						config: CONFIG_FILE,
						folder: BOL_DIR,
						prompt: PROMPT_FILE,
						commands: COMMANDS_FILE,
						captures: CAPTURES_FILE,
					}[
						input.what
					],
				)
			break
		case 'pickWorkspace': {
			if (settings == null) break
			void dialog
				.showOpenDialog(settings, {
					title: 'Where should Bol work?',
					defaultPath: config.workspaceDir ?? WORKSPACE_DIR,
					properties: ['openDirectory', 'createDirectory'],
				})
				.then((chosen) => {
					if (chosen.canceled || chosen.filePaths[0] == null) return
					applyConfig({ change: { workspaceDir: chosen.filePaths[0] } })
				})
			break
		}
		case 'brain':
			if (input.action === 'restart') restartBrain()
			else brain?.send({ command: { type: 'reset' } })
			break
		case 'talk':
			void openBar()
			break
		case 'recording':
			// Electron gets the keystroke before the window does, so the old shortcut would open the bar
			// while the user is typing its replacement.
			if (input.isOn) {
				globalShortcut.unregisterAll()
				mouseWatcher.stop()
			} else registerHotkeys()
			break
		case 'prompts':
			void sendPrompts()
			break
		case 'applyPrompt':
			void writePrompt({ text: input.text }).then(() => {
				void sendPrompts()
				// The prompt is read when a session starts, so the brain has to come back for it.
				restartBrain()
				sendSettings({ event: { type: 'saved' } })
			})
			break
		case 'skills':
			sendSkills()
			break
		case 'mcp':
			mcpError = null
			brain?.send({ command: { type: 'mcpStatus' } })
			void sendMcp()
			break
		case 'mcpEnabled':
			changeMcp({ run: () => mcp.setEnabled({ name: input.name, isEnabled: input.isEnabled }) })
			break
		case 'mcpRemove':
			changeMcp({ run: () => mcp.remove({ name: input.name }) })
			break
		case 'mcpAdd':
			changeMcp({ run: () => mcp.add({ json: input.json }) })
			break
		case 'mcpSignIn':
			signingIn.add(input.name)
			brain?.send({ command: { type: 'mcpSignIn', name: input.name } })
			void sendMcp()
			break
		case 'commands':
			sendCommands()
			break
		case 'captures':
			void sendCaptures()
			break
		case 'forgetCapture':
			void forgetCapture({ at: input.at }).then(() => sendCaptures())
			break
		case 'clearCaptures':
			void forgetAllCaptures().then(() => sendCaptures())
			break
		case 'again':
			// Back through the router, typed, so a phrase runs its command and anything else reaches Claude.
			ask({ text: input.text })
			break
		case 'health':
			runHealth()
			break
		default:
			break
	}
})

if (!app.requestSingleInstanceLock()) {
	app.quit()
} else {
	app.on('second-instance', (_event, argv) => handleArguments({ argv }))
	void app.whenReady().then(() => {
		// `--quit` with nothing running would otherwise start a copy that never stops, since only a second
		// instance hands its arguments over.
		if (process.argv.includes('--quit')) return app.quit()
		mkdirSync(WORKSPACE_DIR, { recursive: true })
		log({ msg: `bol for windows starting (claude: ${claudeExecutable ?? 'not found'})` })
		createWindow()
		createPill()
		buildTray()
		startBrain()
		startDictation()
		registerHotkeys()
		warmControl()
		// A first instance started with a flag acts on it too.
		if (process.argv.includes('--settings')) openSettings()
		const said = process.argv.find((argument) => argument.startsWith('--say='))?.slice('--say='.length)
		if (said != null && said !== '') setTimeout(() => ask({ text: said }), 1_500)
	})
	app.on('window-all-closed', () => {}) // the tray keeps Bol alive
	app.on('will-quit', () => {
		globalShortcut.unregisterAll()
		dictation?.stop()
		brain?.stop()
		control.stop()
	})
}
