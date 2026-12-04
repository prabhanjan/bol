// The brain as a child process, talked to in JSON lines over stdin/stdout (src/typescript/protocol.ts).
// A port of src/swift/brain/brain-bridge.swift.
//
// Built, the brain is one executable next to the app; from source it runs under Bun.

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import type { Config } from './config'
import { log } from './log'
import { WORKSPACE_DIR } from './paths'
import { which } from './which'

/** Anything the brain can say. Only what the host acts on is named; the rest arrives as-is. */
export type BrainEvent = { type: string } & Record<string, unknown>

export type BrainCommand =
	| { type: 'say'; text: string; seq: number }
	| { type: 'interrupt' }
	| { type: 'reset' }
	| { type: 'continue'; sessionId: string }
	| { type: 'mcpStatus' }
	| { type: 'contextUsage' }
	| { type: 'mcpSignIn'; name: string }
	| { type: 'forgetThread'; sessionId: string }
	| { type: 'messageTask'; job: string; text: string }
	| { type: 'stopTask'; job: string }
	| { type: 'controlResult'; id: string; text: string; isError: boolean; images: string[] }

/** The brain executable, or the Bun command that runs it from source. */
function resolveCommand({ root }: { root: string }): { command: string; args: string[] } | null {
	for (const candidate of [
		join(root, 'build', 'brain', 'bol-brain.exe'),
		join(root, 'resources', 'brain', 'bol-brain.exe'),
	]) {
		if (existsSync(candidate)) return { command: candidate, args: [] }
	}
	const bun = which({ command: 'bun' })
	const entry = join(root, 'src', 'typescript', 'index.ts')
	if (bun != null && existsSync(entry)) return { command: bun, args: ['run', entry] }
	return null
}

export class Brain {
	private child: ChildProcessWithoutNullStreams | null = null
	private isStopping = false

	constructor(
		private options: {
			root: string
			claudeExecutable: string | null
			config: Config
			onEvent: (event: BrainEvent) => void
			/** The brain died or could not start; the message is worded for the user. */
			onDown: (problem: { message: string }) => void
		},
	) {}

	get isRunning(): boolean {
		return this.child != null
	}

	start() {
		if (this.child != null) return
		const resolved = resolveCommand({ root: this.options.root })
		if (resolved == null) {
			this.options.onDown({ message: "Bol's brain is missing. Build it with bun run build:brain." })
			return
		}
		const { config, claudeExecutable } = this.options
		log({ msg: `brain: starting ${resolved.command} ${resolved.args.join(' ')}` })
		const child = spawn(resolved.command, resolved.args, {
			cwd: this.options.root,
			windowsHide: true,
			stdio: ['pipe', 'pipe', 'pipe'],
			env: {
				...process.env,
				...(claudeExecutable == null ? {} : { BOL_CLAUDE_PATH: claudeExecutable }),
				BOL_CWD: config.workspaceDir ?? WORKSPACE_DIR,
				BOL_EFFORT: config.effort,
				BOL_MODEL: config.model,
				BOL_CHROME: config.isChromeEnabled ? '1' : '0',
				BOL_SCREEN: config.isScreenEnabled ? 'auto' : 'off',
				BOL_CONVERSATION_HOURS: String(config.conversationHours),
			},
		}) as ChildProcessWithoutNullStreams
		this.child = child

		createInterface({ input: child.stdout }).on('line', (line) => {
			let event: BrainEvent
			try {
				event = JSON.parse(line)
			} catch {
				log({ msg: `brain: unparseable line ${line.slice(0, 200)}` })
				return
			}
			if (event.type === 'log') log({ msg: `brain: ${event['msg']}` })
			this.options.onEvent(event)
		})
		createInterface({ input: child.stderr }).on('line', (line) => log({ msg: `brain stderr: ${line}` }))

		child.on('error', (error) => {
			log({ msg: `brain: could not start (${error.message})` })
			this.child = null
			if (!this.isStopping) this.options.onDown({ message: "Bol's brain could not start." })
		})
		child.on('exit', (code, signal) => {
			log({ msg: `brain: exited (code ${code}, signal ${signal})` })
			this.child = null
			if (!this.isStopping) this.options.onDown({ message: "Bol's brain stopped. Restarting." })
		})
	}

	send({ command }: { command: BrainCommand }) {
		const child = this.child
		if (child == null || child.stdin.destroyed) {
			log({ msg: `brain: dropped ${command.type}, not running` })
			return
		}
		child.stdin.write(JSON.stringify(command) + '\n')
	}

	stop() {
		this.isStopping = true
		const child = this.child
		this.child = null
		child?.stdin.end()
		child?.kill()
	}

	/** Picks the brain up again after it died, keeping the host alive. */
	restart() {
		this.stop()
		this.isStopping = false
		this.start()
	}
}
