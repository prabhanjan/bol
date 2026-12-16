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
	type Rectangle,
	screen,
	shell,
	Tray,
} from 'electron'
import { mkdirSync, readFileSync } from 'node:fs'
import { readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Brain, type BrainEvent } from './brain-bridge'
import { HERE, ROOT } from './here'
import { accessToken, account, claudeExecutable, claudeVersion, forgetCachedLogin, keepLoginFresh } from './claude-auth'
import { gatesFrom, readConfig, writeConfig, type Config } from './config'
import { forgetAllCaptures, forgetCapture, logCapture, readCaptures } from './captures'
import { lineFrom, logSpend, readSpend, totals as spendTotals } from './spend'
import { forgetThread, readThread, readThreads, searchThreads } from './threads'
import {
	describe,
	needsConfirmation,
	phrasesOf,
	readCommands,
	removeCommand,
	runCommand,
	upsertCommand,
	type Command,
} from './commands'
import { deliverText } from './deliver'
import { correct } from './dictionary'
// `Ending` is what a capture is being ended for: `dictate` is the Talk shortcut itself and the only one a
// command phrase gets a say in, because it is the default rather than a choice; the others are buttons.
import { remember } from './memory'
import { readChoices, remembered, suggestion, writeChoices, type Ending, type Suggested } from './preferred'
import { tidied } from './tidy'
import { route, type Capture, type Decision, type RouteName } from './router'
import { NO_SPEECH, VoiceActivity } from './voice-activity'
import { Control, type ControlAction, type Front } from './control'
import { Dictation } from './dictation'
import { checkHealth, type HealthItem } from './health'
import {
	HOST_CHANNEL,
	PILL_CHANNEL,
	SETTINGS_CHANNEL,
	SETTINGS_INPUT_CHANNEL,
	THREADS_CHANNEL,
	THREADS_INPUT_CHANNEL,
	WINDOW_CHANNEL,
	type HostEvent,
	type PillEvent,
	type SettingsEvent,
	type SettingsInput,
	type ThreadsEvent,
	type ThreadsInput,
	type CommandDraft,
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
	SPEND_FILE,
	COMMANDS_FILE,
	CONFIG_FILE,
	DICTATION_FILE,
	LOG_FILE,
	MCP_FILE,
	MEMORY_DIR,
	PROMPT_FILE,
	THREADS_DIR,
	WORKSPACE_DIR,
} from './paths'
import { planUsage } from './plan-usage'
import { readPrompts, writePrompt } from './prompts'
import { captureId, sendTask } from './task'
import { ClaudeSpeechToTextSession } from './stt-claude'
import { speakable } from './speakable'
import { findVox, isEnglishEnough, SAMPLE_RATE, voiceLabel, Vox } from './vox'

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
 * The bar is this wide, sits this far off the bottom, and is never shorter than this. Its height is
 * whatever the page says it has drawn (`size`), because a window larger than what is painted in it is a
 * window that swallows clicks meant for the app underneath -- and the bar sits over a text box.
 */
const BAR_WIDTH = 760
const BAR_MARGIN = 40
const MIN_BAR_HEIGHT = 120

type State = 'idle' | 'listening' | 'thinking' | 'speaking'
let config: Config = readConfig()
/** How captures from each app have usually been ended, for the ring on a button (preferred.ts). */
let choices = readChoices()
/**
 * The transcript as it was fixed by hand on the bar. It beats what the recognizer heard, because it is
 * what the user has just read and corrected -- the one text in Bol that somebody has actually checked.
 */
let edited: string | null = null
let window: BrowserWindow | null = null
let pill: BrowserWindow | null = null
let settings: BrowserWindow | null = null
let threads: BrowserWindow | null = null
let tray: Tray | null = null
/** Shortcuts Windows would not give Bol, usually because another app got there first. */
let refusedHotkeys: string[] = []
/** The mouse half of the Talk shortcut; it only runs a hook while a mouse binding exists. */
const mouseWatcher = new MouseWatcher({ onTrigger: (input) => void triggered({ by: input }) })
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
/** What the capture in progress is being ended for; set by whichever button or key ends it. */
let ending: Ending = 'dictate'
/** Rises with every request, so the brain can tell which one an answer belongs to. */
let seq = 0
/** Rises every time the bar opens or closes, so work started for an earlier one can drop out. */
let generation = 0

/**
 * The vox child, when the voice is switched on and this PC has the tool. Null is the ordinary case:
 * the Windows voices need nothing started, so nobody who has not opted in pays for this.
 */
let vox: Vox | null = null

/**
 * Start vox loading, if it is wanted and not loading already.
 *
 * Called when a capture opens rather than at launch, for two reasons. A loaded vox holds about 90 MB,
 * which is not worth holding on a PC where nobody ever speaks to Bol; and it needs about 740 ms to
 * load, which is time there is plenty of while someone is still talking. By the time there is a reply
 * to read it is ready -- and if it is not, the reply goes to the Windows voices and is not delayed.
 */
function warmVox() {
	if (!config.isSpeechEnabled || config.voiceEngine !== 'vox') return
	void ensureVox()?.start()
}

/**
 * The child, made if this PC has the tool and it has not been made yet. Separate from `warmVox` so the
 * Voice pane's sample can start it on its own: someone choosing a voice wants to hear it whether or
 * not replies are being read out at the moment.
 */
function ensureVox(): Vox | null {
	if (vox != null) return vox
	const executable = findVox({ configured: config.voxPath })
	if (executable == null) {
		log({ msg: 'vox: not found on this PC; the Windows voices will read replies' })
		return null
	}
	vox = new Vox(executable, () => void refreshTrayMenu())
	return vox
}

/** Shut the child down and forget it, so a changed setting or path is picked up afresh. */
function dropVox() {
	vox?.stop()
	vox = null
	void refreshTrayMenu()
}

/**
 * Drop the child and start a fresh one. Worth a menu item of its own because vox's own files cannot be
 * replaced while a child of Bol's holds them open: rebuilding or moving the tool means ending this
 * child first, and short of this that meant quitting Bol.
 *
 * It starts the child whether or not replies are being read out at the moment -- the same reading as
 * the Voice pane's sample: asking for a restart is asking for this vox, now.
 */
function restartVox() {
	dropVox()
	void ensureVox()?.start()
}

/**
 * Who reads this reply out loud. Every answer but `vox` is the Windows voices, which is the point:
 * they are installed, they have this PC's languages, and they are what Bol did before any of this.
 */
function chooseVoice({ text }: { text: string }): 'windows' | 'vox' | 'off' {
	if (!config.isSpeechEnabled || text === '') return 'off'
	if (config.voiceEngine !== 'vox') return 'windows'
	if (vox?.canSay !== true) return 'windows'
	if (!isEnglishEnough({ text })) {
		log({ msg: 'vox: this reply is not English; the Windows voices will read it' })
		return 'windows'
	}
	return 'vox'
}

/**
 * Hand the reply to vox and forward its audio to the window as it arrives, a sentence at a time, so
 * the first one plays while the rest is still being made.
 */
function sayWithVox({ text }: { text: string }) {
	const started = vox?.say({
		text,
		voice: config.voxVoice,
		handlers: {
			onAudio: (audio) => {
				const pcm = audio.buffer.slice(audio.byteOffset, audio.byteOffset + audio.byteLength)
				send({ event: { type: 'speech', pcm: pcm as ArrayBuffer, sampleRate: SAMPLE_RATE } })
			},
			onDone: () => send({ event: { type: 'speechEnd' } }),
			onError: (message) => {
				// Too late to hand this to the Windows voices: the window has already been told who is
				// speaking. End the turn rather than leave the bar waiting for audio that is not coming.
				log({ msg: `vox: ${message}` })
				send({ event: { type: 'speechEnd' } })
			},
		},
	})
	if (started !== true) {
		log({ msg: 'vox: would not take the reply; nothing will be said' })
		send({ event: { type: 'speechEnd' } })
	}
}

function send({ event }: { event: HostEvent }) {
	window?.webContents.send(HOST_CHANNEL, event)
}

function setState({ next }: { next: State }) {
	state = next
	send({ event: { type: 'state', state: next } })
	syncBarKeys()
}

/**
 * Escape and Enter, while the bar is up.
 *
 * The bar is never focusable and so never sees a keystroke -- that is the whole dictation design, not an
 * oversight -- which leaves exactly one way for these two keys to reach it: take them from every other
 * app. globalShortcut does that, and the cost is real, so they are held for as little time as possible
 * and handed straight back.
 *
 * Escape for as long as the bar is on screen, because "put this away" should work while Bol is thinking
 * or reading an answer out loud. Enter only while it is actually listening: ending a capture is the only
 * thing Enter means, and a Bol that swallowed the Enter key for the ten seconds it spent talking would
 * be worse than one that never had it. Shift+Enter is a different accelerator and is never taken, so a
 * newline can still be typed into a transcript being fixed by hand.
 */
const barKeys = new Set<string>()

function setBarKey({ key, isOn }: { key: 'Escape' | 'Enter'; isOn: boolean }) {
	if (isOn === barKeys.has(key)) return
	try {
		if (!isOn) {
			globalShortcut.unregister(key)
			barKeys.delete(key)
			log({ msg: `bar: released ${key}` })
			return
		}
		if (!globalShortcut.register(key, () => send({ event: { type: 'key', key } }))) {
			log({ msg: `bar: ${key} was refused, something else on this machine holds it` })
			return
		}
		barKeys.add(key)
		log({ msg: `bar: holding ${key}, taken from every other app until the bar goes` })
	} catch (e) {
		// Never fatal: the buttons and the Talk shortcut are still every way out of a capture.
		log({ msg: `bar: could not ${isOn ? 'take' : 'release'} ${key} (${(e as Error).message})` })
		if (!isOn) barKeys.delete(key)
	}
}

/** Takes the keys the bar needs as it stands, and gives back the ones it does not. Safe to call often. */
function syncBarKeys() {
	const isUp = window?.isVisible() === true
	setBarKey({ key: 'Escape', isOn: isUp })
	setBarKey({ key: 'Enter', isOn: isUp && state === 'listening' })
}

function cancelHide() {
	if (hideTimer != null) clearTimeout(hideTimer)
	hideTimer = null
}

function hideBar() {
	cancelHide()
	ending = 'dictate'
	edited = null
	// Whatever vox is still synthesizing is for a reply nobody is listening to now. The tool cannot be
	// stopped part way through, so its remaining frames are dropped instead -- at ~45x real time they
	// are a few tens of milliseconds behind, and playing them over the next reply is the bug this avoids.
	vox?.forget()
	window?.setFocusable(false)
	generation++
	send({ event: { type: 'hide' } })
	window?.hide()
	syncBarKeys()
	setState({ next: 'idle' })
}

function hideBarSoon() {
	cancelHide()
	hideTimer = setTimeout(hideBar, HIDE_DELAY_MS)
}

// The bar ─────────────────────────────────────────────────────────────────────

function createWindow() {
	const bar = new BrowserWindow({
		width: BAR_WIDTH,
		// A starting height only. The page reports what it actually drew and the window becomes that.
		height: MIN_BAR_HEIGHT,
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

/**
 * The screen a window should open on: the one the pointer is on, not the primary one. With a single
 * display the two are the same; with three they are not, and a bar or a pill that opens on the main
 * screen while the text box is on the third is one you have to look away from your own typing to read.
 *
 * The pointer rather than the focused window, because this has to be instant -- the pill appears on a
 * key down -- and the only way this host can name the foreground window is a round trip to
 * control-helper.ps1, whose first answer costs seconds. The pointer is where the hand is, and it is
 * already on the screen whose text box was clicked into. Parking the mouse on one screen and typing on
 * another is the case this gets wrong, and the cheap honest answer is still better than always guessing
 * the primary display.
 */
function cursorWork(): Rectangle {
	try {
		return screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea
	} catch (error) {
		// A display unplugged between the key down and this call, in the main. Somewhere is better than
		// nowhere, so fall back rather than leave the window unplaced.
		log({ msg: `screen: could not read the pointer, using the primary display (${String(error)})` })
		return screen.getPrimaryDisplay().workArea
	}
}

/** The screen the bar opened on, held for as long as it is up. See `follow` in placeWindow. */
let barWork: Rectangle | null = null

/**
 * Bottom centre, and exactly as tall as the page says the bar is. Sizing the window to what is painted
 * is what lets it take clicks like any other window: no empty margin is left over to swallow one.
 *
 * `follow` picks the screen afresh, and only opening the bar passes it. This runs again every time the
 * page reports a new height -- which is on every few words, as the transcript grows -- and re-reading
 * the pointer there would walk the bar onto whatever screen the mouse happened to drift to in the
 * middle of a sentence.
 */
function placeWindow({ height, follow }: { height?: number; follow?: boolean } = {}) {
	if (window == null) return
	if (follow === true || barWork == null) {
		barWork = cursorWork()
		// Only a real opening is worth a line. The hidden page reports its size once at launch, long before
		// anyone has asked for a bar, and a log that said "opening" for that would mislead the one person
		// who ever reads it: someone working out why the bar came up on the wrong screen.
		if (follow === true) {
			log({ msg: `bar: opening on the screen at ${barWork.x},${barWork.y} (${barWork.width}x${barWork.height})` })
		}
	}
	const work = barWork
	const asked = Math.round(height ?? window.getSize()[1] ?? MIN_BAR_HEIGHT)
	const tall = Math.max(MIN_BAR_HEIGHT, Math.min(asked, work.height - BAR_MARGIN * 2))
	window.setBounds({
		width: BAR_WIDTH,
		height: tall,
		x: Math.round(work.x + (work.width - BAR_WIDTH) / 2),
		y: Math.round(work.y + work.height - tall - BAR_MARGIN),
	})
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
	const work = cursorWork()
	log({ msg: `pill: opening on the screen at ${work.x},${work.y} (${work.width}x${work.height})` })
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
				spend: SPEND_FILE,
			},
			workspaceDefault: WORKSPACE_DIR,
			home: homedir(),
			vox: { path: findVox({ configured: config.voxPath }) },
		},
	})
	sendSettings({ event: { type: 'brain', state: brainState } })
}

/**
 * Say the Voice pane's sample with vox and send the audio to Settings.
 *
 * It starts the child if it is not up yet, which is the one place in Bol that happens outside a
 * capture: pressing Play is someone asking to hear this voice now, and a preview that did nothing
 * until the next time they spoke to Bol would be no preview at all.
 */
async function sampleWithVox({ text }: { text: string }) {
	const spoken = speakable({ text })
	if (spoken === '') {
		sendSettings({ event: { type: 'sampleEnd', error: 'There is nothing in the sample to say.' } })
		return
	}
	const child = ensureVox()
	const isUp = child != null ? await child.start() : false
	if (!isUp || child?.canSay !== true) {
		sendSettings({
			event: {
				type: 'sampleEnd',
				error:
					findVox({ configured: config.voxPath }) == null
						? 'vox is not installed on this PC.'
						: 'vox would not start. The log has the reason.',
			},
		})
		return
	}
	const started = child.say({
		text: spoken,
		voice: config.voxVoice,
		handlers: {
			onAudio: (audio) => {
				const pcm = audio.buffer.slice(audio.byteOffset, audio.byteOffset + audio.byteLength)
				sendSettings({ event: { type: 'sample', pcm: pcm as ArrayBuffer, sampleRate: SAMPLE_RATE } })
			},
			onDone: () => sendSettings({ event: { type: 'sampleEnd', error: null } }),
			onError: (message) => sendSettings({ event: { type: 'sampleEnd', error: message } }),
		},
	})
	if (!started) sendSettings({ event: { type: 'sampleEnd', error: 'vox would not take the sample.' } })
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

/**
 * Today and all time, both, because neither answers on its own: a running total stops moving and stops
 * meaning anything, and today alone cannot tell you whether a switch you flipped last week helped.
 */
async function sendSpend() {
	const lines = await readSpend()
	const midnight = new Date()
	midnight.setHours(0, 0, 0, 0)
	sendSettings({
		event: {
			type: 'spend',
			lines: lines.slice(0, 200),
			today: spendTotals({ lines, since: midnight }),
			all: spendTotals({ lines }),
		},
	})
}

/** `problem` is what the last edit said, which matters more than anything the file itself says. */
function sendCommands({ problem }: { problem?: string | null } = {}) {
	const { list, error } = readCommands()
	sendSettings({
		event: {
			type: 'commands',
			items: list.map((command) => ({
				name: command.name,
				say: command.say,
				does: describe({ command }),
				needsConfirmation: needsConfirmation({ command }),
				action:
					command.do.kind === 'open'
						? { kind: 'open', target: command.do.target }
						: { kind: 'run', command: command.do.command, cwd: command.do.cwd },
			})),
			error: problem ?? error,
		},
	})
}

/** Settings edits a command in the shape it shows one; the file wants `do`, so it is put back here. */
function commandFrom({ draft }: { draft: CommandDraft }): unknown {
	return {
		name: draft.name,
		say: draft.say,
		needsConfirmation: draft.needsConfirmation,
		do:
			draft.action.kind === 'open'
				? { kind: 'open', target: draft.action.target }
				: { kind: 'run', command: draft.action.command, cwd: draft.action.cwd },
	}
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
	// Switching the voice off, or pointing it somewhere else, drops the child: it is ~90 MB held for
	// nothing, and a new path has to be looked up rather than remembered.
	if (change.voiceEngine !== undefined || change.voxPath !== undefined) dropVox()
	if (
		change.isDictationEnabled !== undefined ||
		change.dictationKey != null ||
		(change.isDictationEnabled ?? before.isDictationEnabled) !== before.isDictationEnabled
	) {
		dictation?.restart()
	}
	// Everything the brain reads from its environment needs a new brain to take effect.
	const isBrainSetting = (
		['effort', 'model', 'isChromeEnabled', 'isScreenEnabled', 'workspaceDir', 'conversationHours'] as const
	).some((key) => change[key] !== undefined && change[key] !== before[key])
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
	const said = [heard.final, heard.interim]
		.filter((part) => part !== '')
		.join(' ')
		.trim()
	// Through the dictionary here, which is the one place the bar's words are assembled: the transcript on
	// screen, the capture, the log and whatever route it takes all read the corrected text.
	return correct({ text: said, entries: config.dictionary })
}

/**
 * Every press of the Talk shortcut, whichever binding it came from, with what Bol was doing at the time.
 * A press that opens the bar and a press that is never delivered look identical from the outside — the
 * bar just sits there — and this is the line that tells them apart.
 */
async function triggered({ by }: { by: string }) {
	log({ msg: `talk: ${by} pressed while ${state}` })
	await openBar()
}

async function openBar() {
	cancelHide()
	if (window == null) createWindow()
	if (state !== 'idle') {
		// Already up: pressing it again means "that is all I wanted to say", and the shortcut means dictate.
		if (state === 'listening') submit({ as: 'dictate' })
		else log({ msg: `talk: ignored, the bar is ${state}` })
		return
	}
	ending = 'dictate'
	placeWindow({ follow: true })
	// showInactive, never show: whatever you were typing in keeps the keyboard. Nothing is taken, so nothing
	// has to be handed back, and the paste has no race with the focus to lose.
	window?.showInactive()
	syncBarKeys()
	// Only a fallback now, for a capture that ends with Bol itself in front. Not awaited: the bar takes
	// nothing from anyone, so there is nothing it needs to find out before it can appear.
	wasInFront = null
	void readFront().then((front) => {
		wasInFront = front
		sendSuggestion()
	})
	if (claudeExecutable == null) {
		send({ event: { type: 'error', message: 'Claude Code is not installed, or not on your PATH.' } })
		hideBarSoon()
		return
	}
	await startListening()
}

/**
 * The ring round the button words from this app usually go to (preferred.ts). Only while the bar is still
 * listening -- once it is thinking the choice has been made -- and only for a button the bar is drawing,
 * because a ring round nothing is a puzzle rather than a hint. It is sent again after a restart: the page
 * clears the ring along with the words, and the app you were in has not changed.
 */
function sendSuggestion() {
	if (state !== 'listening') return
	// Every drawn button, not a hand-picked pair: Memory goes somewhere now, so there is no longer a
	// button on the bar that a ring would be pointing at nothing.
	const chosen = suggestion({ choices, app: wasInFront?.process ?? null, among: ['copy', ...config.actionButtons] })
	if (chosen != null) send({ event: { type: 'suggest', ending: chosen } })
}

/**
 * The microphone and the recognizer, from nothing. Its own function because the bar can start listening
 * more than once without closing: ↻ throws away a false start and begins again, and that has to be a
 * new recognizer rather than a cleared screen -- the socket is carrying the audio of everything said so
 * far, so the old words would come back as the next final.
 *
 * `generation` is bumped here rather than in `openBar`, so a token fetch still in flight from the capture
 * being replaced cannot start a second session on top of this one.
 */
async function startListening() {
	heard = { final: '', interim: '' }
	activity = new VoiceActivity()
	const opened = ++generation
	// It should never have the focus. If this ever says it does, that is the bug, and this is where it shows.
	log({ msg: `bar: listening (focused: ${window?.isFocused() === true})` })
	setState({ next: 'listening' })
	send({ event: { type: 'listen' } })
	// vox is not warmed here any more. This is the moment the microphone is opening and the recognizer
	// connecting, and a Python process loading a model beside them is the last thing that moment needs --
	// most captures are dictations, which are never spoken at all. It is warmed when an ask goes out.
	// The page draws the bar again from scratch on `listen`, the ring included, so it is asked for again.
	sendSuggestion()

	const token = await accessToken({ isUserAction: true })
	if (opened !== generation) return // the bar was closed while the token was being fetched
	if (token == null) {
		send({ event: { type: 'error', message: 'Sign in to Claude Code first: run claude in a terminal.' } })
		setState({ next: 'idle' })
		hideBarSoon()
		return
	}
	const session = new ClaudeSpeechToTextSession({
		// The dictionary is a list of words that matter to this user, which is exactly what the recognizer
		// should be expecting. Mending the transcript afterwards only works when the right word was heard.
		terms: config.dictionary.map((entry) => entry.to),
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

/**
 * The one place the bar is allowed the keyboard: the transcript was clicked, to fix a word before it goes.
 * Safe where the old focus handoff was not, because the capture is over -- there is no paste waiting on a
 * focus change, and when one does go out, pasteTarget falls back to the window from trigger time.
 */
function setEditable({ isOn }: { isOn: boolean }) {
	if (window == null) return
	window.setFocusable(isOn)
	if (isOn) window.focus()
	else window.blur()
	log({ msg: `bar: editing the transcript ${isOn ? 'began' : 'ended'}` })
}

/** Stop capturing, let the recognizer flush, then do with the words whatever `as` asked for. */
function submit({ as, text }: { as: Ending; text?: string }) {
	if (state !== 'listening') return
	if (text != null) edited = text
	ending = as
	send({ event: { type: 'stopCapture' } })
	setState({ next: 'thinking' })
	if (listening == null) return finishListening()
	listening.flush()
	setTimeout(() => {
		if (state === 'thinking' && listening != null) finishListening()
	}, FLUSH_GIVE_UP_MS)
}

function finishListening() {
	// What was fixed by hand, if anything was; otherwise what was heard.
	const text = edited ?? spokenText()
	edited = null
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
		// The shortcut leaves this null on purpose: it is the default ending, and the default is the one
		// place a command phrase gets a look. A button is a decision, and a decision beats a phrase.
		chosenAs: ending === 'dictate' ? null : ending,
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
	logCapture({ capture, decision, source: 'bar', speech })
	void sendCaptures()
	// What was done with words from that app, for next time. Counted after the gates, so a capture nobody
	// spoke into never becomes a habit.
	choices = remembered({ choices, app: wasInFront?.process ?? null, ending })
	writeChoices({ choices })
	log({ msg: `heard: ${decision.text} → ${decision.route} (${decision.reason})` })
	send({ event: { type: 'transcript', text: decision.text, isFinal: true } })
	act({ decision, commands })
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
	if (decision.route === 'task') {
		// The clipboard first, as everywhere else: a capture exists once, and the network is not a floor.
		clipboard.writeText(decision.text)
		send({ event: { type: 'activity', text: 'Filing it in Tasker\u2026' } })
		void sendTask({ text: decision.text, id: captureId(), config }).then(({ isError, message }) => {
			if (isError) send({ event: { type: 'error', message } })
			else send({ event: { type: 'activity', text: message } })
			hideBarSoon()
		})
		return
	}
	if (decision.route === 'memory') {
		// The clipboard first here too. Haiku is about to reshape these words, and the only copy of what
		// was actually said should not be a file a model had a hand in.
		clipboard.writeText(decision.text)
		send({ event: { type: 'activity', text: 'Writing it down…' } })
		void remember({ text: decision.text, instruction: config.memoryInstruction, dir: MEMORY_DIR }).then(
			({ isError, message }) => {
				if (isError) send({ event: { type: 'error', message } })
				else send({ event: { type: 'activity', text: message } })
				hideBarSoon()
			},
		)
		return
	}
	if (decision.route === 'copy') {
		// The copy button: the words, and nothing done with them. For when there is no box to paste into.
		clipboard.writeText(decision.text)
		log({ msg: `copied: ${decision.text}` })
		hideBar()
		return
	}
	if (decision.route !== 'command') {
		// The one route that is read out loud, and the model takes seconds to answer: vox loads in under one.
		warmVox()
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
/**
 * Whether the keystroke is about to land where it was aimed, and one attempt to make it so if not.
 *
 * The window Bol handed back to and the window holding the keyboard a moment later are not always the
 * same one. Hiding the bar makes Windows reassign the focus, and on a desk with always-on-top overlays --
 * a launcher, another dictation app's status window, the shell itself -- one of those can take it in that
 * gap. Bol used to notice this, log it, and paste anyway, which fired the words into a launcher or into
 * nothing at all; the box you were typing in stayed empty and there was no sign of why.
 *
 * One re-aim, because the handle is still good and this is usually a window that grabbed the focus and
 * does not want it. Not two: a second would be a fight with whatever keeps winning, and the words are
 * already on the clipboard, which is the better answer to a fight.
 */
async function aimAt({ target }: { target: Front | null }): Promise<boolean> {
	if (target == null) return false
	const landing = await readFront()
	if (landing?.window === target.window) return true
	log({ msg: `paste landing: ${describeWindow({ front: landing })}, not the target -- aiming again` })
	if (!(await control.activate({ window: target.window }))) {
		log({ msg: `paste landing: Windows would not go back to ${describeWindow({ front: target })}` })
		return false
	}
	await new Promise((resolve) => setTimeout(resolve, FOCUS_SETTLE_MS))
	const second = await readFront()
	if (second?.window === target.window) {
		log({ msg: 'paste landing: back on the target' })
		return true
	}
	log({ msg: `paste landing: ${describeWindow({ front: second })} still has the keyboard, not pasting` })
	return false
}

async function dictate({ text }: { text: string }) {
	clipboard.writeText(text)
	// Tidied while the bar is still up and before the keyboard is handed back. The handoff is the point of
	// no return -- a model call on the far side of it would leave the bar gone and the words still being
	// rewritten -- and the raw words are already on the clipboard, so the floor holds either way.
	if (config.isTidyEnabled) send({ event: { type: 'activity', text: 'Tidying it up…' } })
	const words = await tidied({
		text,
		isEnabled: config.isTidyEnabled,
		instruction: config.tidyInstruction,
		model: config.tidyModel,
		isLeanPrompt: config.isTidyLeanPrompt,
	})
	if (words !== text) clipboard.writeText(words)
	const { target, isAlreadyFront } = await pasteTarget()
	wasInFront = null
	// Nothing to hand back if you are already standing there.
	const isBack = isAlreadyFront || (target != null && (await control.activate({ window: target.window })))
	// The bar stays up until the words have landed, deliberately. Hiding it first was what lost them: a
	// window going away makes Windows pick a new foreground, and on a desk with always-on-top overlays the
	// one it picks is not always the one you were typing in. Bol cannot take the focus back either --
	// SetForegroundWindow is refused to a process that is not already in front -- so the only reliable
	// answer is not to give it up. The bar takes no focus and holds no key that can appear in typed text
	// by now, so it costs the paste nothing to still be on screen.
	log({
		msg: `paste target: ${describeWindow({ front: target })}, ${
			isAlreadyFront ? 'already in front' : `handed back: ${isBack}`
		}`,
	})
	if (!isBack) {
		// Nothing to paste into: Windows refused, or the bar was opened with nothing else in front.
		hideBar()
		log({ msg: `dictated to the clipboard: ${words}` })
		return
	}
	try {
		// Only a handover needs settling. A window that never lost the keyboard needs no time to get it back,
		// and the wait was costing every dictation an eighth of a second for nothing.
		if (!isAlreadyFront) await new Promise((resolve) => setTimeout(resolve, FOCUS_SETTLE_MS))
		if (!(await aimAt({ target }))) {
			// Said, not just logged: a paste that goes nowhere looks exactly like one that worked, and the
			// words are on the clipboard either way, so the only thing missing is being told.
			send({
				event: { type: 'error', message: 'Bol could not get back to that window. It is on the clipboard.' },
			})
			hideBarSoon()
			return
		}
		await deliverText({ text: words, control, delivery: config.dictationDelivery, keepsClipboard: true })
		log({ msg: `dictated: ${words}` })
		hideBar()
	} catch (e) {
		log({ msg: `bar: could not paste (${e})` })
		send({ event: { type: 'error', message: 'Bol could not paste that. It is on the clipboard.' } })
		hideBarSoon()
	}
}

/**
 * Whatever was said before the cross was pressed, written down and tagged as discarded. Nothing is
 * copied and nothing is pasted -- but a capture exists once, and a cross pressed by mistake should not
 * be the one way to lose one.
 */
function rememberDropped({ reason }: { reason: string }) {
	// The edited words when there are some: History should hold what was on the bar when the button was
	// pressed, not an earlier version of it.
	const text = (edited ?? spokenText()).trim()
	if (text === '') return
	const speech = activity?.measure() ?? NO_SPEECH
	const capture: Capture = {
		text,
		capturedMs: speech.capturedMs,
		voicedMs: speech.voicedMs,
		longestRunMs: speech.longestRunMs,
		startedAs: null,
		chosenAs: null,
	}
	const decision: Decision = { route: 'discard', text, reason }
	logCapture({ capture, decision, source: 'bar', speech })
	void sendCaptures()
	log({ msg: `bar: dropped by hand (${reason}): ${text}` })
}

/**
 * ↻: that was a false start, listen again. The words so far are written to History the way the cross's
 * are -- a capture happens once, and words dropped because the microphone was not ready yet are still
 * words that were said. The bar never leaves the screen, which is the whole reason the button exists.
 */
async function listenAgain() {
	if (state !== 'listening') return
	rememberDropped({ reason: 'you started again' })
	edited = null
	ending = 'dictate'
	// The page keeps its microphone: `startCapture` is a no-op while one is already running, so the stream
	// is never torn down and asked for again. Only the recognizer is replaced.
	listening?.cancel()
	listening = null
	activity = null
	await startListening()
}

/** The cross: stop whatever is happening and put the bar away, keeping nothing. */
function cancel() {
	send({ event: { type: 'stopCapture' } })
	if (state === 'listening') rememberDropped({ reason: 'you pressed the cross' })
	else log({ msg: `bar: stopped while ${state}` })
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
			// The words a voice would say, not the ones on screen: the bar shows the reply as written,
			// and who speaks it depends on what is left once the markdown is gone.
			const spoken = speakable({ text })
			const speak = chooseVoice({ text: spoken })
			setState({ next: speak === 'off' ? 'idle' : 'speaking' })
			send({ event: { type: 'result', text, isError: event['isError'] === true, speak } })
			if (speak === 'off') hideBarSoon()
			if (speak === 'vox') sayWithVox({ text: spoken })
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
		case 'context': {
			// Claude Code's own numbers, and the host has nothing to add to them -- but they still cross a
			// process boundary as plain JSON, so each list is taken only when it is actually a list.
			const list = ({ key }: { key: string }) => (Array.isArray(event[key]) ? (event[key] as never[]) : [])
			const count = ({ key }: { key: string }) => (typeof event[key] === 'number' ? (event[key] as number) : 0)
			sendSettings({
				event: {
					type: 'context',
					model: typeof event['model'] === 'string' ? event['model'] : 'unknown',
					totalTokens: count({ key: 'totalTokens' }),
					maxTokens: count({ key: 'maxTokens' }),
					categories: list({ key: 'categories' }),
					servers: list({ key: 'servers' }),
					skills: list({ key: 'skills' }),
					memory: list({ key: 'memory' }),
					sections: list({ key: 'sections' }),
				},
			})
			break
		}
		case 'spend': {
			// The brain is the only one who knows what a turn cost; the host is the one who keeps the book.
			const line = lineFrom({ fields: event })
			if (line != null) logSpend({ line })
			if (settings != null) void sendSpend()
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

// Threads ────────────────────────────────────────────────────────────────────

/**
 * Every conversation Bol has had, and what was said in it. History (Settings) is what you said and where
 * it went; this is the replies, which nothing in Bol could show you before.
 *
 * It is a reader. The brain already keeps a copy of every transcript for its own resume
 * (src/typescript/thread-archive.ts), names each conversation in threads.jsonl and files each task in
 * tasks.jsonl, so the window needed no new storage and the protocol needed no new event -- the two things
 * it can do to a conversation, continue it and delete it, were already commands the brain understood.
 */
function sendThreads({ event }: { event: ThreadsEvent }) {
	threads?.webContents.send(THREADS_CHANNEL, event)
}

function openThreads() {
	if (threads != null) {
		if (threads.isMinimized()) threads.restore()
		threads.show()
		threads.focus()
		return
	}
	const panel = new BrowserWindow({
		width: 1_020,
		height: 720,
		minWidth: 780,
		minHeight: 520,
		title: 'Bol Threads',
		show: false,
		autoHideMenuBar: true,
		backgroundColor: '#141417',
		webPreferences: { preload: join(HERE, 'preload-threads.cjs'), contextIsolation: true, sandbox: false },
	})
	void panel.loadFile(join(HERE, 'threads.html'))
	panel.once('ready-to-show', () => panel.show())
	panel.on('closed', () => {
		threads = null
	})
	threads = panel
}

async function sendThreadList() {
	if (threads == null) return
	sendThreads({ event: { type: 'threads', list: await readThreads() } })
}

async function sendOneThread({ id }: { id: string }) {
	// Parsing happens here rather than in the page: the file is megabytes of JSON lines and only a few
	// hundred of them are conversation, so the window is sent what it draws and nothing else.
	sendThreads({ event: { type: 'thread', id, transcript: await readThread({ id, home: homedir() }) } })
}

/**
 * The sidebar's search looking inside the conversations. It happens here and not in the page because the
 * transcripts are here: a page that searched them would have megabytes of JSON crossing the bridge on
 * every keystroke. Nothing is sent back for a sweep that a newer one overtook.
 */
async function sendMatches({ query, ids }: { query: string; ids: string[] }) {
	const found = await searchThreads({ query, ids, home: homedir() })
	if (found != null) sendThreads({ event: { type: 'matches', query, ids: found } })
}

// Tray and hotkey ─────────────────────────────────────────────────────────────

/**
 * Everything that opens the bar. Keyboard shortcuts go to Electron; a mouse one cannot, because
 * globalShortcut has no mouse accelerator, so those are handed to the watcher instead. One refused
 * shortcut never costs the others: each is registered on its own and only its own name is reported back.
 */
function registerHotkeys() {
	globalShortcut.unregisterAll()
	// unregisterAll took the bar's two keys with it, if the bar happened to be up: forget them here and
	// let the sync at the end put back whichever the bar still wants.
	barKeys.clear()
	const refused: string[] = []
	const mouse: string[] = []
	for (const shortcut of config.hotkeys) {
		const input = mouseInput({ shortcut })
		if (input != null) {
			mouse.push(input)
			continue
		}
		let registered = false
		try {
			registered = globalShortcut.register(shortcut, () => void triggered({ by: shortcut }))
		} catch (e) {
			log({ msg: `hotkey: ${shortcut} is not a shortcut Windows understands (${(e as Error).message})` })
		}
		if (!registered) refused.push(shortcut)
	}
	refusedHotkeys = refused
	mouseWatcher.watch({ inputs: mouse })
	const taken = config.hotkeys.filter((shortcut) => !refused.includes(shortcut))
	log({ msg: `hotkey: ${taken.length === 0 ? 'none registered' : taken.join(', ')}` })
	if (refused.length > 0) log({ msg: `hotkey: refused ${refused.join(', ')}` })
	syncBarKeys()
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
			actionButtons: config.actionButtons,
			isSpeechEnabled: config.isSpeechEnabled,
			voice: config.voice,
			speechRate: config.speechRate,
			isTickEnabled: config.isTickEnabled,
			microphone: config.microphone,
		},
	})
}

async function refreshTrayMenu() {
	const signedIn = await account()
	signedInPlan = signedIn?.plan ?? null
	// A refresh still in flight when Bol quits has no tray left to draw into.
	if (tray == null || tray.isDestroyed()) return
	tray.setContextMenu(
		Menu.buildFromTemplate([
			{ label: `Talk to Bol (${hotkeyTitle({ shortcut: firstHotkey() })})`, click: () => void openBar() },
			{ label: 'Settings…', click: () => openSettings() },
			{ label: 'Threads…', click: () => openThreads() },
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
			{ label: voiceLabel({ engine: config.voiceEngine, state: vox?.state ?? 'stopped' }), enabled: false },
			// There is only ever a child to stop when vox is the engine; the Windows voices start nothing.
			{ label: 'Stop the voice', enabled: vox != null, click: () => dropVox() },
			{ label: 'Restart the voice', enabled: config.voiceEngine === 'vox', click: () => restartVox() },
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
		case 'size':
			placeWindow({ height: message.height })
			break
		case 'end':
			submit({ as: message.how, text: message.text })
			break
		case 'edit':
			setEditable({ isOn: message.isOn })
			break
		case 'cancel':
			cancel()
			break
		case 'restart':
			void listenAgain()
			break
		case 'micOpen':
			log({ msg: `mic: live ${message.ms} ms after the bar asked for it (${message.steps})` })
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
function ask({ text, chosenAs }: { text: string; chosenAs?: RouteName }) {
	cancelHide()
	if (window == null) createWindow()
	placeWindow({ follow: true })
	window?.showInactive()
	syncBarKeys()
	listening?.cancel()
	listening = null
	activity = null
	heard = { final: '', interim: '' }
	generation++
	// Through the router like anything else, so `--say "open hosts"` runs the command rather than asking
	// Claude to. Typed, so the gates that guard against a stray trigger stay out of the way.
	const capture: Capture = {
		text,
		capturedMs: 0,
		voicedMs: 0,
		longestRunMs: 0,
		startedAs: null,
		// A flag that names the route is a decision, the same as pressing the button: router step 2.
		chosenAs: chosenAs ?? null,
		isTyped: true,
	}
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
	if (argv.includes('--threads')) return openThreads()
	const filed = valueOf({ argv, flag: '--task' })
	if (filed !== '') return ask({ text: filed, chosenAs: 'task' })
	const noted = valueOf({ argv, flag: '--memory' })
	if (noted !== '') return ask({ text: noted, chosenAs: 'memory' })
	const said = valueOf({ argv, flag: '--say' })
	if (said !== '') return ask({ text: said })
	void openBar()
}

/**
 * The words a flag carries. Chromium reshuffles the command line, putting its own switches among ours, so
 * the text travels inside the switch (`--say=…`) rather than as the argument after it.
 */
function valueOf({ argv, flag }: { argv: string[]; flag: string }): string {
	return argv.find((argument) => argument.startsWith(`${flag}=`))?.slice(`${flag}=`.length) ?? ''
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
		case 'testVoice':
			sampleWithVox({ text: input.text })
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
						spend: SPEND_FILE,
					}[input.what],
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
		case 'saveCommand':
			sendCommands({ problem: upsertCommand({ was: input.was, draft: commandFrom({ draft: input.command }) }) })
			break
		case 'removeCommand':
			sendCommands({ problem: removeCommand({ name: input.name }) })
			break
		case 'captures':
			void sendCaptures()
			break
		case 'spend':
			void sendSpend()
			break
		case 'context':
			brain?.send({ command: { type: 'contextUsage' } })
			break
		case 'clearSpend':
			void writeFile(SPEND_FILE, '').catch(() => {})
			void sendSpend()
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

ipcMain.on(THREADS_INPUT_CHANNEL, (_event, input: ThreadsInput) => {
	switch (input.type) {
		case 'ready':
			sendThreads({ event: { type: 'where', folder: THREADS_DIR, home: homedir() } })
			void sendThreadList()
			break
		case 'threads':
			void sendThreadList()
			break
		case 'thread':
			void sendOneThread({ id: input.id })
			break
		case 'search':
			void sendMatches({ query: input.query, ids: input.ids })
			break
		case 'copy':
			clipboard.writeText(input.text)
			break
		case 'continue':
			// The brain's own `continue`: it resumes that session and saves it, so the Talk shortcut lands
			// in the conversation you were just reading rather than in whichever one was last used.
			brain?.send({ command: { type: 'continue', sessionId: input.id } })
			log({ msg: `threads: continuing ${input.id}` })
			break
		case 'forget':
			// The brain lets go of it first, then the files go: it may be the conversation it is talking in.
			brain?.send({ command: { type: 'forgetThread', sessionId: input.id } })
			log({ msg: `threads: deleting ${input.id}` })
			void forgetThread({ id: input.id }).then(() => sendThreadList())
			break
		case 'openFile':
			void shell.openPath(join(THREADS_DIR, `${input.id}.jsonl`))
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
		keepLoginFresh()
		// A first instance started with a flag acts on it too.
		if (process.argv.includes('--settings')) openSettings()
		if (process.argv.includes('--threads')) openThreads()
		const filed = valueOf({ argv: process.argv, flag: '--task' })
		const noted = valueOf({ argv: process.argv, flag: '--memory' })
		const said = valueOf({ argv: process.argv, flag: '--say' })
		// The bar has to be up and the brain started before any of them has anywhere to land.
		if (filed !== '') setTimeout(() => ask({ text: filed, chosenAs: 'task' }), 1_500)
		else if (noted !== '') setTimeout(() => ask({ text: noted, chosenAs: 'memory' }), 1_500)
		else if (said !== '') setTimeout(() => ask({ text: said }), 1_500)
	})
	app.on('window-all-closed', () => {}) // the tray keeps Bol alive
	app.on('will-quit', () => {
		globalShortcut.unregisterAll()
		dictation?.stop()
		brain?.stop()
		control.stop()
		dropVox()
	})
}
