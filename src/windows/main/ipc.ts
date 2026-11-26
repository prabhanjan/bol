// What the host and its windows say to each other. One channel per window, a tagged union each way, so
// adding a message is one case in two switches.

import type { Config } from './config'

// The voice bar ───────────────────────────────────────────────────────────────

export type HostEvent =
	/** The host is ready; the window can draw itself. */
	| { type: 'config'; hotkey: string; isSpeechEnabled: boolean; voice: string | null; speechRate: number }
	/** Open the bar and start capturing. */
	| { type: 'listen' }
	| { type: 'transcript'; text: string; isFinal: boolean }
	/** Stop capturing, keep the bar up. */
	| { type: 'stopCapture' }
	/** Capture for dictation: the microphone runs, the bar stays out of sight. */
	| { type: 'captureOnly' }
	| { type: 'state'; state: 'idle' | 'listening' | 'thinking' | 'speaking' }
	/** What Bol is doing, a few words ("Reading package.json"). */
	| { type: 'activity'; text: string }
	/** Claude's reply as it streams. */
	| { type: 'reply'; text: string }
	/** The finished reply: shown and, unless speech is off, read out loud. */
	| { type: 'result'; text: string; isError: boolean }
	| { type: 'error'; message: string }
	| { type: 'hide' }

export type WindowEvent =
	| { type: 'ready' }
	/** 16 kHz mono signed 16-bit PCM from the microphone. */
	| { type: 'pcm'; pcm: ArrayBuffer }
	/** How loud it is right now, 0 to 1, for the meters. */
	| { type: 'level'; level: number }
	/** Enter: send what was said. */
	| { type: 'submit' }
	/** Escape: stop whatever is happening and put the bar away. */
	| { type: 'cancel' }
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
export type MemoryItem = { file: string; name: string; description: string }

export type SettingsEvent =
	| {
			type: 'config'
			config: Config
			/** The keys that can be held to dictate, for the picker. */
			dictationKeys: { id: string; title: string }[]
			claude: { path: string | null; plan: string | null; version: string | null }
			isHotkeyRegistered: boolean
			isLaunchAtLogin: boolean
			/** Bol's own version, for the sidebar footer. */
			version: string
			/** Where things live, shown in General and opened from there. */
			files: { config: string; memory: string; log: string; mcp: string }
			workspaceDefault: string
			/** Your home folder, so Settings can write the short `~\...` form of a path. */
			home: string
	  }
	| { type: 'plan'; limits: PlanLimit[] | null; error?: string; isLoading?: boolean }
	| { type: 'brain'; state: 'ready' | 'restarting' }
	| { type: 'dictations'; records: DictationRecord[] }
	| { type: 'memories'; items: MemoryItem[] }
	| { type: 'saved' }

export type SettingsInput =
	| { type: 'ready' }
	| { type: 'save'; config: Partial<Config> }
	| { type: 'plan' }
	| { type: 'dictations' }
	| { type: 'memories' }
	| { type: 'clearDictations' }
	| { type: 'forgetMemory'; file: string }
	| { type: 'copy'; text: string }
	| { type: 'open'; what: 'folder' | 'log' | 'mcp' | 'memory' | 'config' | 'usage' | 'sound' }
	| { type: 'pickWorkspace' }
	| { type: 'launchAtLogin'; isOn: boolean }
	| { type: 'brain'; action: 'restart' | 'reset' }
	| { type: 'talk' }

export const SETTINGS_CHANNEL = 'bol:settings'
export const SETTINGS_INPUT_CHANNEL = 'bol:settings-input'
