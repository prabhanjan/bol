// Where Bol keeps its things on Windows. The Mac app's equivalents live in src/swift/core/config.swift;
// everything under ~/.bol is shared with the brain (src/typescript/constants.ts).

import { homedir } from 'node:os'
import { join } from 'node:path'

export const BOL_DIR = join(homedir(), '.bol')
export const LOG_FILE = join(BOL_DIR, 'bol-windows.log')
/** The host's own settings. The brain's state (threads, memory, tasks) sits next to it, written by the brain. */
export const CONFIG_FILE = join(BOL_DIR, 'windows.json')
export const WORKSPACE_DIR = join(BOL_DIR, 'workspace')
/** What the brain remembers between conversations: one Markdown file per memory, plus its index. */
export const MEMORY_DIR = join(BOL_DIR, 'memory')
/** One line per dictation, so a paste that goes astray is still recoverable. */
export const DICTATION_FILE = join(BOL_DIR, 'dictation.jsonl')
/** One line per capture: what was heard and which route it took (see router.ts, captures.ts). */
export const CAPTURES_FILE = join(BOL_DIR, 'captures.jsonl')
/**
 * The instructions Bol appends to Claude Code's system prompt. The brain rewrites the default file on
 * every start and reads the other one when it exists, so Settings can show, edit and restore them.
 */
export const PROMPT_FILE = join(BOL_DIR, 'system_prompt.md')
export const DEFAULT_PROMPT_FILE = join(BOL_DIR, 'default_system_prompt.md')
/** The user's own MCP servers, written by the brain and editable by hand (src/typescript/mcp-config.ts). */
export const MCP_FILE = join(BOL_DIR, 'mcp.json')
/** The phrases that run something instead of reaching the model (see commands.ts, router.ts). */
export const COMMANDS_FILE = join(BOL_DIR, 'commands.json')
/**
 * Which conversations are Bol's, written by the brain: one line per conversation start or move
 * (src/typescript/constants.ts). The threads window reads it, and appends a line to mark one deleted.
 */
export const THREADS_FILE = join(BOL_DIR, 'threads.jsonl')
/** The brain's own copy of every transcript, one file per session: the threads window reads these. */
export const THREADS_DIR = join(BOL_DIR, 'threads')
/** One line per task session: its id, its name, and the conversation that started it. */
export const TASKS_FILE = join(BOL_DIR, 'tasks.jsonl')
/** The conversation the brain is talking in, so the threads window can say which one that is. */
export const SESSION_FILE = join(BOL_DIR, 'session_id')
/**
 * Claude Code's own transcripts, one folder per working directory. A conversation from before the brain
 * kept its own copy is only here -- and only until Claude Code's cleanup takes it.
 */
export const CLAUDE_PROJECTS_DIR = join(homedir(), '.claude', 'projects')
/**
 * Claude Code's subscription login. On Windows it is a plain JSON file with the same `claudeAiOauth`
 * object the Mac app reads out of the login keychain (see src/swift/core/claude-auth.swift).
 */
export const CLAUDE_CREDENTIALS_FILE = join(homedir(), '.claude', '.credentials.json')
/**
 * How a capture from each app has usually been ended (preferred.ts). Counters, nothing else: Bol starts
 * again from nothing rather than trying to recover a broken one.
 */
export const CHOICES_FILE = join(BOL_DIR, 'choices.json')
/**
 * One line per model call: what it was for, what it cost, how long it took (spend.ts). Its own file
 * rather than a field on a capture, because the price is never known when the capture is written -- the
 * tidy pass runs mid-dictation and an answer arrives long after -- and because captures.jsonl is the
 * only copy of anything said, which is a thing to append to and never to go back and rewrite.
 */
export const SPEND_FILE = join(BOL_DIR, 'spend.jsonl')
