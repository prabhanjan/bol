// The host's settings, in ~/.bol/windows.json. Anything missing falls back to a default, so a
// hand-edited or half-written file still starts.

import { readFileSync, writeFileSync } from 'node:fs'
import { z } from 'zod'
import { log } from './log'
import { CONFIG_FILE } from './paths'
import type { Gates } from './router'

/** How Claude is told to shape something worth remembering before it is written down. */
const MEMORY_INSTRUCTION =
	'Turn what was said into one thing worth remembering: a short name, a one-line description, then the ' +
	'fact itself. Convert relative dates to absolute ones. Add nothing that was not said.'

/** What Claude is told to do with dictated words when the tidy-up pass is on (tidy.ts). */
const TIDY_INSTRUCTION =
	'Rewrite the text below as clean prose: remove filler words ("um", "uh", "like", "you know"), fix ' +
	'punctuation and capitalisation, and split run-on sentences. Change nothing else -- not the wording, ' +
	'not the meaning, not the order, and add nothing. Reply with the rewritten text alone and no comment.'

export const Config = z.object({
	/**
	 * Everything that opens the voice bar, the way Typeless lets you bind several. Each one is either an
	 * Electron accelerator (⌘J on the Mac; Control+Alt+J is the Windows equivalent nothing else claims) or
	 * `Mouse+<control>` for a mouse control Electron's global shortcuts cannot reach (see MOUSE_INPUTS).
	 */
	hotkeys: z.array(z.string().min(1)).default(['Control+Alt+J']),
	/**
	 * The buttons along the bottom of the bar, in the order they are drawn. Pressing one ends the capture
	 * and sends it there instead of dictating it. An empty list leaves the bar with only ✓ and ✕.
	 */
	actionButtons: z.array(z.enum(['task', 'memory', 'ask'])).default(['task', 'memory', 'ask']),
	/**
	 * Where a task is posted, and the token that gets it in. Tasker's ingest seam is Sanctum-protected,
	 * so the token is a personal access token you make there and paste here; it is never logged and goes
	 * nowhere but the Authorization header.
	 */
	taskEndpoint: z.string().nullable().default('https://tasker.test/api/work-items'),
	taskToken: z.string().nullable().default(null),
	memoryInstruction: z.string().default(MEMORY_INSTRUCTION),
	/** Never below medium, as on the Mac. */
	effort: z.enum(['medium', 'high', 'xhigh', 'max']).default('medium'),
	/** The model the brain runs. The Mac offers the same two. */
	model: z.enum(['claude-opus-5-5', 'claude-fable-5-2']).default('claude-opus-5-5'),
	/** Let Claude use your real Chrome, with the logins already in it. */
	isChromeEnabled: z.boolean().default(true),
	/** Screen access and computer control: the brain only offers those tools when this is on. */
	isScreenEnabled: z.boolean().default(true),
	/** Read replies out loud with a Windows (SAPI) voice. */
	isSpeechEnabled: z.boolean().default(true),
	/**
	 * A short tick when the microphone opens and another when it closes. The bar sits at the bottom of
	 * the screen and you are looking at the box you are dictating into, so "is it listening?" is a
	 * question the eyes cannot answer and a sound can.
	 */
	isTickEnabled: z.boolean().default(true),
	/**
	 * The microphone Bol listens with, by the name Windows gives it; null is the Windows default. Bol's
	 * own choice, so every other app keeps the default -- the point is a Bluetooth headset, whose mic
	 * costs about 0.6 s per capture switching to hands-free, where the built-in one measured 50 ms.
	 * A name rather than a device id: it reads in the file, and a mic that has gone falls back to the
	 * default instead of failing.
	 */
	microphone: z.string().nullable().default(null),
	/** A voice name as the system reports it; null picks the system default. */
	voice: z.string().nullable().default(null),
	speechRate: z.number().min(0.5).max(2).default(1.05),
	/**
	 * Which voice reads the replies. `windows` is the SAPI voices installed on this PC, through
	 * `speechSynthesis` -- always available, every language Windows has, and the default. `vox` is a
	 * local text-to-speech tool run as a child process (vox.ts): it sounds considerably better, costs
	 * nothing per word and needs no network, but it speaks American English only and has to be
	 * installed separately, so it is something you switch on rather than something you get.
	 *
	 * Windows remains the fallback whatever this says: a reply in another language, a PC without the
	 * tool, or a tool that stops answering all go there instead of going unsaid.
	 */
	voiceEngine: z.enum(['windows', 'vox']).default('windows'),
	/** Where vox is; null looks on PATH and in the places a checkout of it would be. */
	voxPath: z.string().nullable().default(null),
	/** Which of vox's two voices: F2 is female, M2 male. */
	voxVoice: z.enum(['F2', 'M2']).default('F2'),
	/** Where the brain's Claude Code runs; null means ~/.bol/workspace. */
	workspaceDir: z.string().nullable().default(null),
	/** Hold a key, speak, let go, and the words are typed into whatever app you were in. */
	isDictationEnabled: z.boolean().default(true),
	/** A key from DICTATION_KEYS. Right Ctrl types nothing on its own, so holding it is safe. */
	dictationKey: z.string().default('rightcontrol'),
	/** Ignore a tap: a hold shorter than this was not someone starting to talk. */
	dictationMinimumHoldMs: z.number().min(0).max(2000).default(250),
	/**
	 * How dictated words reach the app: through the clipboard and Ctrl+V (instant, and the previous
	 * clipboard is put back), or typed character by character (slower, never touches the clipboard).
	 */
	dictationDelivery: z.enum(['paste', 'type']).default('paste'),
	/**
	 * Hand dictated words to Haiku to be tidied before they are typed (tidy.ts). Off, and it has to be:
	 * dictation is otherwise the one thing in Bol that costs nothing and answers in a second.
	 */
	isTidyEnabled: z.boolean().default(false),
	tidyInstruction: z.string().default(TIDY_INSTRUCTION),
	/** Which model cleans a sentence up. Haiku is the point of the feature; the rest are there to measure. */
	tidyModel: z.enum(['haiku', 'sonnet', 'opus']).default('haiku'),
	/**
	 * Give the tidy call its own system prompt and refuse it the settings, the MCP servers and the tools it
	 * was never going to use. Measured on a 40-word dictation: 49,400 input tokens becomes 27,900, and the
	 * answer comes back 1.7 seconds sooner. On by default because a punctuation fix has no business
	 * carrying a coding agent's whole world in front of it -- but it is a switch rather than a decision,
	 * because a leaner prompt is a different prompt and the Cost pane is where that gets compared.
	 */
	isTidyLeanPrompt: z.boolean().default(true),
	/**
	 * How long a conversation is kept before the next question starts a new one. This is the one real
	 * lever on what an ask costs, and the Cost pane is what found it: measured on this machine, an ask
	 * carried 102,290 tokens, of which 83,300 were the conversation so far. Everything else together --
	 * the system prompt, the tools, the skills, the memory index -- is about 19,000, and the connectors
	 * are deferred, which is to say nearly free. So the price of an ask is mostly the price of
	 * remembering, and this is where that gets decided rather than assumed.
	 *
	 * 0 means every ask starts fresh: five times cheaper and unable to answer "what about the second one".
	 * A day is the default because a conversation that forgets between questions is a worse assistant,
	 * and that trade is the user's to make, not this file's.
	 */
	conversationHours: z.number().min(0).max(720).default(24),
	/**
	 * What a capture has to have before Bol acts on it (router.ts). A trigger you did not speak into
	 * should feel like nothing happened, because nothing did.
	 */
	minimumCaptureMs: z.number().min(0).max(5_000).default(300),
	/**
	 * How much of the capture has to stand above the room's own noise (voice-activity.ts). Set so that one
	 * short word survives: "no" is about 200 ms of voice, a cough is 50 to 100 ms. Losing a word somebody
	 * meant is worse than passing a cough through, which the text gates get a second go at anyway.
	 */
	minimumVoicedMs: z.number().min(0).max(5_000).default(150),
	/** Speech arrives in runs. A click, a knock or a cough does not. */
	minimumRunMs: z.number().min(0).max(2_000).default(120),
	/**
	 * What you say, written the way you want it written (dictionary.ts): applied to every transcript
	 * before anything else sees it, so a correction shows in the bar as you speak and in what dictation
	 * types. It is a list rather than a judgement -- no recognizer can know that "tech shoe" is a company
	 * -- which is why it is yours to keep and costs nothing to apply.
	 */
	dictionary: z.array(z.object({ from: z.string(), to: z.string() })).default([]),
})
export type Config = z.infer<typeof Config>

/** The router's gates, as the settings hold them. Both capture paths ask for them the same way. */
export function gatesFrom({ config }: { config: Config }): Gates {
	return {
		minimumCaptureMs: config.minimumCaptureMs,
		minimumVoicedMs: config.minimumVoicedMs,
		minimumRunMs: config.minimumRunMs,
	}
}

/** Settings written before the shortcut could be a list kept a single `hotkey`; it still means the same. */
function migrate({ raw }: { raw: unknown }): unknown {
	if (raw == null || typeof raw !== 'object') return raw
	const object = raw as Record<string, unknown>
	if (object['hotkeys'] != null || typeof object['hotkey'] !== 'string') return object
	const { hotkey, ...rest } = object
	return { ...rest, hotkeys: [hotkey] }
}

export function readConfig(): Config {
	try {
		return Config.parse(migrate({ raw: JSON.parse(readFileSync(CONFIG_FILE, 'utf8')) }))
	} catch (e) {
		if ((e as { code?: string }).code !== 'ENOENT') log({ msg: `config: unreadable, using defaults (${e})` })
		return Config.parse({})
	}
}

export function writeConfig({ config }: { config: Config }) {
	try {
		writeFileSync(CONFIG_FILE, JSON.stringify(config, null, '\t') + '\n')
	} catch (e) {
		log({ msg: `config: could not save (${e})` })
	}
}
