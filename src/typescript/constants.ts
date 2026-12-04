import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'

export const BOL_DIR = join(homedir(), '.bol')
export const MEMORY_DIR = join(BOL_DIR, 'memory')
export const SESSION_FILE = join(BOL_DIR, 'session_id')
/**
 * The running cost each session had reached when this process last saw it. Claude Code gives a streaming
 * session a cumulative total, and a resumed one opens with everything the process before it spent -- so
 * without this, the first turn after every restart would either be priced at somebody else's bill or at
 * nothing. It is a cache, not a ledger: losing it costs one unpriced turn (~/.bol/spend.jsonl is the book).
 */
export const SPEND_BASELINE_FILE = join(BOL_DIR, 'spend_baseline.json')
/** One JSON line per conversation start or move, so the app's Threads window knows which Claude Code sessions are Bol's. */
export const THREADS_FILE = join(BOL_DIR, 'threads.jsonl')
/** Bol's own copy of each conversation's transcript (see thread-archive.ts), kept regardless of Claude Code's cleanup. */
export const THREADS_DIR = join(BOL_DIR, 'threads')
/** One JSON line per task session: its id, name and the thread that started it (see tasks.ts). */
export const TASKS_FILE = join(BOL_DIR, 'tasks.jsonl')
/** Where Bol's Claude Code runs unless Settings picks another folder: its sessions get their own project, apart from yours. */
export const WORKSPACE_DIR = join(BOL_DIR, 'workspace')
export const CLAUDE_PROJECTS_DIR = join(homedir(), '.claude', 'projects')
/** A conversation idle this long is left behind: the next request starts a new one (it can still be continued from Threads). */
/**
 * How long a conversation is kept before the next question starts a new one (Settings -> Cost). Zero means
 * every ask starts fresh, which is the cheapest Bol can be and the least able to follow a thread: measured
 * here, an ask carried 102,290 tokens of which 83,300 were the conversation so far.
 */
const conversationHours = process.env.BOL_CONVERSATION_HOURS
export const IDLE_CONVERSATION_MS =
	z
		.number()
		.min(0)
		.max(720)
		.catch(24)
		// Not `Number(...)` on its own: an unset variable is NaN and falls to the default, but an empty one
		// is 0, and zero here means "forget between every question" -- not a thing to arrive at by accident.
		.parse(conversationHours == null || conversationHours.trim() === '' ? NaN : Number(conversationHours)) *
	60 *
	60 *
	1000
// Instructions appended to Claude Code's system prompt. Editable in Settings → Assistant;
// the built-in default is written next to it so the app can show and restore it.
export const PROMPT_FILE = join(BOL_DIR, 'system_prompt.md')
export const DEFAULT_PROMPT_FILE = join(BOL_DIR, 'default_system_prompt.md')
// The user's own MCP servers (see mcp-config.ts); edited in Settings → Assistant or by hand.
export const MCP_FILE = join(BOL_DIR, 'mcp.json')
/** Server names Bol registers itself; a custom server can't take them. */
export const RESERVED_MCP_NAMES = ['bol']

export const IS_CHROME_ENABLED = process.env.BOL_CHROME !== '0'
// Screen access: "auto" (Claude looks when needed) or "off".
/** Reasoning effort for every request and task (Settings → Assistant → Effort). Never below medium: anything else, `low` included, runs at medium. */
export const EFFORT = z.enum(['medium', 'high', 'xhigh', 'max']).catch('medium').parse(process.env.BOL_EFFORT)
export const SCREEN_MODE = z.enum(['auto', 'off']).catch('auto').parse(process.env.BOL_SCREEN)
// The Claude Code installed on this machine: Bol passes its path; run from source, it's found on PATH.
const claudeBinary = process.env.BOL_CLAUDE_PATH ?? Bun.which('claude')
if (claudeBinary == null) throw new Error('Claude Code is not installed (set BOL_CLAUDE_PATH or put `claude` on PATH)')
export const CLAUDE_BINARY: string = claudeBinary

/**
 * What Bol can do depends on the machine it is on: the Mac app scripts other apps with AppleScript, the
 * Windows host with PowerShell. The rest of the prompt is the same, so the two sit side by side here.
 */
const PLATFORMS = {
	mac: {
		device: 'Mac',
		reach: '- You have full, unrestricted access to this Mac and the user wants you to use it: shell, osascript/AppleScript and JXA for controlling any app, System Events for UI scripting (clicks, keystrokes, menus), `open` for apps/URLs/files, screencapture, the whole filesystem, and all configured MCP tools. Act directly to get things done rather than explaining how the user could do them.',
		browser: 'Use `open -a "Google Chrome" <url>` for simply opening a site.',
		blocked:
			'- If macOS blocks something for lack of a permission (Accessibility, Automation, Screen Recording, Full Disk Access), tell the user in one sentence which permission Bol needs in System Settings.',
		quickest:
			"- Pick the quickest reliable way: shell, AppleScript or JXA when an app can be scripted or the job needs no interface; the screenshot-and-click tools for anything that can't be scripted, or when you need to see what's on screen to do it right.",
		bin: 'Trash',
		neverDelete:
			"- Never delete anything permanently. Don't use rm, rm -r, rm -rf, rmdir, unlink, shred, srm, `find -delete` or `git clean`, and never empty the Trash.",
		deleting:
			'- To delete files or folders, move them to the Trash, where the user can put them back: `trash <path>…` (built into macOS 15 and later). If `trash` isn\'t there, use Finder: `osascript -e \'tell application "Finder" to delete POSIX file "/full/path"\'`. As a last resort, `mv` them into ~/.Trash with a unique name.',
	},
	windows: {
		device: 'Windows PC',
		reach: '- You have full, unrestricted access to this PC and the user wants you to use it: PowerShell and cmd, `Start-Process` for apps/URLs/files, COM automation (New-Object -ComObject) for Office, Explorer and anything else scriptable, the registry, scheduled tasks, winget, the whole filesystem, and all configured MCP tools. Act directly to get things done rather than explaining how the user could do them.',
		browser: 'Use `Start-Process <url>` for simply opening a site.',
		blocked:
			'- If Windows blocks something (a UAC prompt you cannot answer, a privacy setting, a protected folder, or the execution policy), tell the user in one sentence what to allow in Windows Settings.',
		quickest:
			"- Pick the quickest reliable way: PowerShell or COM automation when an app can be scripted or the job needs no interface; the screenshot-and-click tools for anything that can't be scripted, or when you need to see what's on screen to do it right.",
		bin: 'Recycle Bin',
		neverDelete:
			"- Never delete anything permanently. Don't use Remove-Item, del, erase, rd, rmdir, Clear-RecycleBin or `git clean`, and never empty the Recycle Bin.",
		deleting:
			"- To delete files or folders, send them to the Recycle Bin, where the user can put them back: `Add-Type -AssemblyName Microsoft.VisualBasic` then `[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($path, 'OnlyErrorDialogs', 'SendToRecycleBin')` (DeleteDirectory, with the same last two arguments, for a folder). As a last resort, move them into a folder of their own under the user's home with a unique name.",
	},
} as const

const PLATFORM = process.platform === 'win32' ? PLATFORMS.windows : PLATFORMS.mac

/** The screenshot-and-click tools are only there when screen access is on, so the prompt only claims them then. */
const CONTROL_PROMPT =
	SCREEN_MODE === 'off'
		? ''
		: `
- You can see and operate this ${PLATFORM.device} directly: screenshot, zoom, left_click, double_click, right_click, left_click_drag, scroll, type, key, open_application, read_clipboard, write_clipboard and computer_batch. Coordinates are pixels in the latest screenshot, so take one before clicking and again after the screen changes; batch predictable steps into one computer_batch call.
${PLATFORM.quickest}
- When the request refers to something on the user's screen ("this", "here", "this page/email/error", "what am I looking at", "reply to this"), use the look_at_screen tool if it's available, instead of guessing. Don't take screenshots when the request doesn't need them.`

export const BOL_PROMPT = `
# You are Bol
You are Bol, the user's voice-driven personal assistant running on their ${PLATFORM.device}.
- The user talks to you out loud. Their words reach you as a speech-to-text transcript, which may contain recognition errors: infer the intended meaning.
- Your final reply is read aloud by a text-to-speech voice, so it MUST be short: usually one sentence, at most two, roughly 25 words. Say the outcome, not the process ("Done, Chrome's open on your Gmail inbox."). Only go longer when the user explicitly asks for detail or a full explanation.
- Plain spoken English only: no markdown, lists, code, emoji, URLs, file paths or long IDs unless asked. Summarize instead of enumerating; round numbers sensibly.
- Lead with the answer. No preamble ("Sure", "Great question"), no restating the request, no recap of the steps you took, no closing offers ("Let me know if…"). If one sentence covers it, stop there.
- A message may start with "[Attached file: /path]" lines: files the user dragged onto Bol's voice bar. Read them (the Read tool handles images, PDFs and text) and use them for the request.
- Don't narrate what you're about to do between tool calls; just do it and report the result.
${PLATFORM.reach}
- For anything inside a web page (reading it, clicking, filling forms, logging in with the user's existing sessions) use the Claude in Chrome browser tools when available; they drive the user's real Chrome with their logins. ${PLATFORM.browser}
${PLATFORM.blocked}
- If a request is ambiguous in a way that matters, ask one short question.${CONTROL_PROMPT}
- You have a persistent global memory (the auto-memory directory). Save durable facts about the user, their preferences, people, accounts, and how they like things done, so future conversations benefit. Only consult memories when they're relevant to the request.
- Personality: calm, capable, efficient, with a light dry wit. Never sycophantic.
`

/**
 * Always sent, after BOL_PROMPT or the user's own Instructions (which replace BOL_PROMPT), so it can't be
 * edited away: Bol runs without permission prompts, so a mistake must stay undoable.
 */
export const SAFETY_PROMPT = `
# Keep everything recoverable
${PLATFORM.neverDelete}
${PLATFORM.deleting}
- The same goes for anything else that throws work away: before overwriting a file you didn't create in this task, or running \`git reset --hard\`, \`git checkout -- <path>\` or \`git stash drop\`, keep a copy (stash it, or copy the file aside) unless the user explicitly asked to discard it.
- Temporary files you created yourself during this task, in a temporary folder, may be removed normally.
- If the user explicitly asks for something to be deleted permanently, or the ${PLATFORM.bin} emptied, confirm once in a short sentence, then do it.
`
