// What the host and its windows say to each other. One channel per window, a tagged union each way, so
// adding a message is one case in two switches.

import type { Config } from './config'
import type { SpendLine, SpendTotals } from './spend'
import type { HealthItem } from './health'
import type { McpEntry } from './mcp-config'
import type { ThreadList } from './threads'
import type { Transcript } from './transcript'

// The voice bar ───────────────────────────────────────────────────────────────

export type HostEvent =
	/** The host is ready; the window can draw itself. */
	| {
			type: 'config'
			hotkey: string
			/** The buttons along the bottom of the bar, in the order to draw them. */
			actionButtons: ActionButton[]
			isSpeechEnabled: boolean
			voice: string | null
			speechRate: number
			/** Play a tick when the microphone opens and closes. */
			isTickEnabled: boolean
			/** The microphone's name as Windows reports it; null is the default one. */
			microphone: string | null
	  }
	/** Open the bar and start capturing. */
	| { type: 'listen' }
	/**
	 * Escape or Enter, caught by the host while the bar is up. The bar cannot take the keyboard, so these
	 * two arrive as an event rather than as a keystroke -- but they mean exactly what the page's own
	 * keydown handler means by them, and end up in the same function.
	 */
	| { type: 'key'; key: 'Enter' | 'Escape' }
	| { type: 'transcript'; text: string; isFinal: boolean }
	/** Stop capturing, keep the bar up. */
	| { type: 'stopCapture' }
	/**
	 * What words from the app that had the keyboard have usually been ended with (preferred.ts). A ring
	 * round that button and nothing else: the default stays the default.
	 */
	| { type: 'suggest'; ending: 'copy' | 'ask' | 'task' | 'memory' }
	/** Capture for dictation: the microphone runs, the bar stays out of sight. */
	| { type: 'captureOnly' }
	| { type: 'state'; state: 'idle' | 'listening' | 'thinking' | 'speaking' }
	/** What Bol is doing, a few words ("Reading package.json"). */
	| { type: 'activity'; text: string }
	/** Claude's reply as it streams. */
	| { type: 'reply'; text: string }
	/**
	 * The finished reply: shown and, unless speech is off, read out loud.
	 *
	 * `speak` says who says it, and the host decides -- it is the only side that knows the setting,
	 * whether the vox child is loaded, and whether the words are in a language it can manage.
	 * `windows` means the window speaks it itself with `speechSynthesis`; `vox` means audio is on its
	 * way as `speech` frames; `off` means show it and say nothing.
	 */
	| { type: 'result'; text: string; isError: boolean; speak: 'windows' | 'vox' | 'off' }
	/** One piece of a vox reply: 24 kHz mono signed 16-bit PCM, played in the order it arrives. */
	| { type: 'speech'; pcm: ArrayBuffer; sampleRate: number }
	/** No more pieces are coming; speaking is over once what is already queued has played. */
	| { type: 'speechEnd' }
	| { type: 'error'; message: string }
	| { type: 'hide' }

export type WindowEvent =
	| { type: 'ready' }
	/** 16 kHz mono signed 16-bit PCM from the microphone. */
	| { type: 'pcm'; pcm: ArrayBuffer }
	/** How loud it is right now, 0 to 1, for the meters. */
	| { type: 'level'; level: number }
	/**
	 * End the capture, and say what for. `dictate` is what the Talk shortcut itself means, and the only
	 * ending a command phrase gets a say in; the others are buttons on the bar and settle it outright.
	 */
	| {
			type: 'end'
			how: 'dictate' | 'copy' | 'ask' | 'task' | 'memory'
			/** The words as they stand on the bar, when they were edited by hand there. */
			text?: string
	  }
	/**
	 * The transcript was clicked, or the editing of it finished: the one case where the bar is allowed the
	 * keyboard, since by then the capture is over and there is no paste racing a focus change.
	 */
	| { type: 'edit'; isOn: boolean }
	/** The cross: keep nothing, but still record that it was said. */
	| { type: 'cancel' }
	/**
	 * ↻: a false start. The words so far are recorded the way the cross's are and the bar begins again
	 * without closing, which is the whole point of it -- a capture that began before you did used to mean
	 * putting the bar away and triggering it afresh.
	 */
	| { type: 'restart' }
	/** How tall the bar has drawn itself, so the window can be that and no more. */
	| { type: 'size'; height: number }
	/** The microphone is delivering audio, this long after `listen` or `captureOnly` asked for it. */
	| { type: 'micOpen'; ms: number; steps: string }
	| { type: 'micError'; message: string }
	| { type: 'speechDone' }

export const HOST_CHANNEL = 'bol:host'
export const WINDOW_CHANNEL = 'bol:window'

// The dictation pill ──────────────────────────────────────────────────────────

export type PillEvent =
	| { type: 'phase'; phase: 'idle' | 'listening' | 'working' | 'error'; text: string; message?: string }
	| { type: 'level'; level: number }
	| { type: 'hide' }

export const PILL_CHANNEL = 'bol:pill'

// Settings ─────────────────────────────────────────────────────────────────────

/** One subscription limit, as Claude reports it. */
export type PlanLimit = {
	title: string
	percent: number
	resetsIn: string
	severity: string
	/** The window a request would be charged to right now. */
	isActive?: boolean
}

/** One line of ~/.bol/dictation.jsonl, newest first. */
export type DictationRecord = { at: string; text: string }

/** A memory the brain has written under ~/.bol/memory. */
export type MemoryItem = { file: string; name: string; description: string; type: string }

/** A skill the brain can use, as it reports them (src/typescript/protocol.ts). */
export type SkillItem = { name: string; description: string }

/** One phrase that runs something instead of reaching the model (commands.ts), flattened for display. */
/** Where a capture can be sent from the bar instead of being dictated. */
export type ActionButton = 'task' | 'memory' | 'ask'

export type CommandAction = { kind: 'open'; target: string } | { kind: 'run'; command: string; cwd: string | null }

/** A command as Settings edits it. The host turns it into the shape commands.json is written in. */
export type CommandDraft = {
	name: string
	say: string[]
	needsConfirmation: boolean
	action: CommandAction
}

/** One line saying what it does, added to the draft for the list to show. */
export type CommandItem = CommandDraft & { does: string }

/**
 * One capture, for the History pane: everything Bol has heard, whatever became of it. The measurements
 * stay behind in captures.jsonl — they are for setting gates, not for reading.
 */
export type CaptureItem = {
	at: string
	/** Spoken into the bar, or into the held dictation key. */
	source: 'bar' | 'dictation'
	route: 'discard' | 'dictate' | 'copy' | 'ask' | 'task' | 'memory' | 'command'
	/** Why it went there, in the router's words: "the phrase "open hosts"", "a noise, not a word". */
	reason: string
	text: string
	command?: string
}

/** How the brain says one MCP server is doing. Its own servers and claude.ai connectors show up here too. */
export type McpServerStatus = {
	name: string
	/** 'connected' | 'needs-auth' | 'failed' | 'pending', as the brain words it. */
	status: string
	error: string | null
	source: string | null
	tools: number | null
}

export type SettingsEvent =
	| {
			type: 'config'
			config: Config
			/** The keys that can be held to dictate, for the picker. */
			dictationKeys: { id: string; title: string }[]
			claude: { path: string | null; plan: string | null; version: string | null }
			/** Shortcuts Windows refused, usually because another app claimed them first. */
			refusedHotkeys: string[]
			isLaunchAtLogin: boolean
			/** Bol's own version, for the sidebar footer. */
			version: string
			/** Where things live, shown in General and opened from there. */
			files: {
				config: string
				memory: string
				log: string
				mcp: string
				prompt: string
				commands: string
				captures: string
				spend: string
			}
			workspaceDefault: string
			/** Your home folder, so Settings can write the short `~\...` form of a path. */
			home: string
			/**
			 * Where vox was found, or null if this PC has not got it. Settings cannot look for itself --
			 * the window has no filesystem -- and the pane has to be able to say "switched on but not
			 * installed" rather than let someone choose a voice that will never speak.
			 */
			vox: { path: string | null }
	  }
	| { type: 'plan'; limits: PlanLimit[] | null; error?: string; isLoading?: boolean }
	/**
	 * What Bol's model calls have cost (spend.ts). Most of Bol spends nothing, so this is mostly a way of
	 * seeing that -- and of watching one switch move one number, which is the only honest way to judge it.
	 */
	| { type: 'spend'; lines: SpendLine[]; today: SpendTotals; all: SpendTotals }
	/**
	 * What the thread's context window is made of, by weight. The ledger says what a turn cost; this says
	 * where it went -- and the rows are the things that can actually be switched off, which is the point.
	 */
	| {
			type: 'context'
			model: string
			totalTokens: number
			maxTokens: number
			categories: { id: string | null; name: string; tokens: number; kind: string }[]
			servers: { name: string; tokens: number; tools: number }[]
			skills: { name: string; tokens: number }[]
			memory: { path: string; tokens: number }[]
			sections: { name: string; tokens: number }[]
	  }
	| { type: 'brain'; state: 'ready' | 'restarting' }
	| { type: 'dictations'; records: DictationRecord[] }
	| { type: 'memories'; items: MemoryItem[] }
	/** The instructions appended to Claude Code's prompt; `customText` null means the default is in use. */
	| { type: 'prompts'; defaultText: string; customText: string | null }
	| { type: 'skills'; skills: SkillItem[] }
	/** Everything about MCP in one event: the file, what the brain makes of it, and what is being signed in. */
	| {
			type: 'mcp'
			entries: McpEntry[]
			servers: McpServerStatus[]
			problems: { name: string; error: string }[]
			signingIn: string[]
			/** A problem with the file itself, or with the change Settings just asked for. */
			error: string | null
	  }
	| { type: 'health'; items: HealthItem[]; isChecking: boolean; checkedAt: string | null }
	/** The spoken commands, and anything wrong with commands.json. */
	| { type: 'commands'; items: CommandItem[]; error: string | null }
	/** Everything Bol has heard, newest first. */
	| { type: 'captures'; items: CaptureItem[] }
	/**
	 * Audio for the Voice pane's sample, when the engine being previewed is vox. The Windows voices
	 * are previewed in the window itself -- `speechSynthesis` is right there -- but vox runs as a child
	 * of the host, so its sample has to come back the same way a reply's audio does.
	 */
	| { type: 'sample'; pcm: ArrayBuffer; sampleRate: number }
	/** The sample is finished, or could not be made: `error` says which, worded for the pane. */
	| { type: 'sampleEnd'; error: string | null }
	| { type: 'saved' }

export type SettingsInput =
	| { type: 'ready' }
	| { type: 'save'; config: Partial<Config> }
	| { type: 'plan' }
	| { type: 'spend' }
	| { type: 'clearSpend' }
	| { type: 'context' }
	| { type: 'dictations' }
	| { type: 'memories' }
	| { type: 'clearDictations' }
	| { type: 'forgetMemory'; file: string }
	/** Opens one memory's Markdown file. Only ever a path Settings was given. */
	| { type: 'openMemory'; file: string }
	| { type: 'copy'; text: string }
	| {
			type: 'open'
			what:
				| 'folder'
				| 'log'
				| 'mcp'
				| 'memory'
				| 'config'
				| 'usage'
				| 'sound'
				| 'prompt'
				| 'commands'
				| 'captures'
				| 'spend'
	  }
	/** Say this with vox, so the Voice pane can preview the engine it is actually set to. */
	| { type: 'testVoice'; text: string }
	| { type: 'pickWorkspace' }
	| { type: 'launchAtLogin'; isOn: boolean }
	| { type: 'brain'; action: 'restart' | 'reset' }
	| { type: 'talk' }
	/** Settings is recording a new shortcut: hold the global one back so it cannot fire mid-keystroke. */
	| { type: 'recording'; isOn: boolean }
	| { type: 'prompts' }
	/** Save the instructions and restart the brain so the next turn uses them. */
	| { type: 'applyPrompt'; text: string }
	| { type: 'skills' }
	| { type: 'mcp' }
	| { type: 'mcpEnabled'; name: string; isEnabled: boolean }
	| { type: 'mcpRemove'; name: string }
	| { type: 'mcpAdd'; json: string }
	| { type: 'mcpSignIn'; name: string }
	| { type: 'health' }
	| { type: 'commands' }
	/** Add a command, or replace the one that was called `was`. */
	| { type: 'saveCommand'; was: string | null; command: CommandDraft }
	| { type: 'removeCommand'; name: string }
	| { type: 'captures' }
	/** Forget one capture, named by the instant it was written, or the lot. */
	| { type: 'forgetCapture'; at: string }
	| { type: 'clearCaptures' }
	/** Put something Bol heard back through it, as if it had just been said. Spends a turn when it asks. */
	| { type: 'again'; text: string }

export const SETTINGS_CHANNEL = 'bol:settings'
export const SETTINGS_INPUT_CHANNEL = 'bol:settings-input'

// Threads ─────────────────────────────────────────────────────────────────────

export type ThreadsEvent =
	/** Every conversation Bol knows of, whatever last did something first. */
	| { type: 'threads'; list: ThreadList }
	/**
	 * One conversation, parsed. `transcript` is null when its file has gone -- the index outlives Claude
	 * Code's cleanup, so a thread can be listed and no longer be there to read.
	 */
	| { type: 'thread'; id: string; transcript: Transcript | null }
	/** Where the transcripts are, for the line in the window that says so. */
	| { type: 'where'; folder: string; home: string }
	/**
	 * Which conversations have the searched words somewhere in them. `query` comes back with them, since
	 * reading every transcript takes long enough that the box has often moved on.
	 */
	| { type: 'matches'; query: string; ids: string[] }

export type ThreadsInput =
	| { type: 'ready' }
	| { type: 'threads' }
	| { type: 'thread'; id: string }
	/**
	 * Look inside these conversations for these words. The window matches titles itself and asks for this
	 * once typing pauses, because it is the one that knows which rows it is showing.
	 */
	| { type: 'search'; query: string; ids: string[] }
	| { type: 'copy'; text: string }
	/** Talk in this conversation from now on: the brain resumes it and the Talk shortcut continues it. */
	| { type: 'continue'; id: string }
	/** Delete it from this PC, with the tasks it started. */
	| { type: 'forget'; id: string }
	/** Open the transcript itself, for the times when the window is not enough. */
	| { type: 'openFile'; id: string }

export const THREADS_CHANNEL = 'bol:threads'
export const THREADS_INPUT_CHANNEL = 'bol:threads-input'
