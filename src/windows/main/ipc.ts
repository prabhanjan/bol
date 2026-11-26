// What the host and its window say to each other. One channel each way, a tagged union both ways,
// so adding a message is one case in two switches.

export type HostEvent =
	/** The host is ready; the window can draw itself. */
	| { type: 'config'; hotkey: string; isSpeechEnabled: boolean; voice: string | null; speechRate: number }
	/** Open the bar and start capturing. */
	| { type: 'listen' }
	| { type: 'transcript'; text: string; isFinal: boolean }
	/** Stop capturing, keep the bar up. */
	| { type: 'stopCapture' }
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
	/** How loud it is right now, 0 to 1, for the bar's meter. */
	| { type: 'level'; level: number }
	/** Enter: send what was said. */
	| { type: 'submit' }
	/** Escape: stop whatever is happening and put the bar away. */
	| { type: 'cancel' }
	| { type: 'micError'; message: string }
	| { type: 'speechDone' }

export const HOST_CHANNEL = 'bol:host'
export const WINDOW_CHANNEL = 'bol:window'
