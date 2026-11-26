// Does everything Bol needs actually work on this PC?
//
//   bun run check:windows
//
// Four checks, in the order the app depends on them: Claude Code is installed, its login is usable, the
// speech endpoint accepts that login, and the brain answers a question. The Mac app does the same from
// its onboarding and Settings (src/swift/core/service-health.swift); here it is a command, because the
// microphone is the one part a script cannot stand in for.
//
// Run outside Electron, so it uses the same modules the host does, minus the window.

import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { WebSocket } from 'ws'

const CHECK_TIMEOUT_MS = 120_000

type Result = { name: string; isOk: boolean; detail: string }

const results: Result[] = []

function record({ name, isOk, detail }: Result) {
	results.push({ name, isOk, detail })
	console.log(`${isOk ? '✓' : '✘'} ${name}${detail === '' ? '' : `: ${detail}`}`)
}

// 1. Claude Code ───────────────────────────────────────────────────────────────

const { claudeExecutable } = await import('./main/claude-auth')
record({
	name: 'Claude Code',
	isOk: claudeExecutable != null,
	detail: claudeExecutable ?? 'not found; install it and make sure `claude` is on your PATH',
})

// 2. The subscription login ────────────────────────────────────────────────────

const { accessToken, account } = await import('./main/claude-auth')
const token = claudeExecutable == null ? null : await accessToken({ isUserAction: true })
const signedIn = await account()
record({
	name: 'Signed in',
	isOk: token != null,
	detail: token == null ? 'no usable login; run `claude` once and sign in' : (signedIn?.plan ?? 'signed in'),
})

// 3. The speech endpoint ───────────────────────────────────────────────────────

async function probeListening({ token }: { token: string }): Promise<Result> {
	const url = new URL('wss://api.anthropic.com/api/ws/speech_to_text/voice_stream')
	for (const [key, value] of Object.entries({ encoding: 'linear16', sample_rate: '16000', channels: '1' })) {
		url.searchParams.set(key, value)
	}
	return new Promise((resolve) => {
		const socket = new WebSocket(url, {
			headers: {
				authorization: `Bearer ${token}`,
				'x-app': 'cli',
				'user-agent': 'claude-cli/bol (external, cli)',
			},
		})
		const finish = (result: Result) => {
			socket.removeAllListeners()
			socket.close()
			resolve(result)
		}
		const timer = setTimeout(
			() => finish({ name: 'Listening', isOk: false, detail: 'the endpoint did not answer' }),
			15_000,
		)
		socket.on('open', () => {
			clearTimeout(timer)
			finish({ name: 'Listening', isOk: true, detail: 'the speech endpoint accepted the login' })
		})
		socket.on('unexpected-response', (_request, response) => {
			clearTimeout(timer)
			finish({
				name: 'Listening',
				isOk: false,
				detail:
					response.statusCode === 401
						? 'the login was turned down (HTTP 401); sign in to Claude Code again'
						: `the endpoint answered HTTP ${response.statusCode}`,
			})
		})
		socket.on('error', (error) => {
			clearTimeout(timer)
			finish({ name: 'Listening', isOk: false, detail: error.message })
		})
	})
}

if (token != null) record(await probeListening({ token }))
else record({ name: 'Listening', isOk: false, detail: 'skipped, no login' })

// 4. The brain ─────────────────────────────────────────────────────────────────

function askTheBrain({ question }: { question: string }): Promise<Result> {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, ['run', 'src/typescript/index.ts'], {
			stdio: ['pipe', 'pipe', 'pipe'],
			windowsHide: true,
			env: { ...process.env, BOL_SCREEN: 'off' },
		})
		let isDone = false
		const finish = (result: Result) => {
			if (isDone) return
			isDone = true
			clearTimeout(timer)
			child.stdin.end()
			child.kill()
			resolve(result)
		}
		const timer = setTimeout(
			() => finish({ name: 'The brain', isOk: false, detail: 'no answer within two minutes' }),
			CHECK_TIMEOUT_MS,
		)
		createInterface({ input: child.stdout }).on('line', (line) => {
			let event: { type?: string; text?: string; isError?: boolean; msg?: string }
			try {
				event = JSON.parse(line)
			} catch {
				return
			}
			if (event.type === 'ready') child.stdin.write(JSON.stringify({ type: 'say', text: question }) + '\n')
			if (event.type === 'result') {
				finish({
					name: 'The brain',
					isOk: event.isError !== true,
					detail: (event.text ?? '').replace(/\s+/g, ' ').slice(0, 120),
				})
			}
		})
		child.on('error', (error) => finish({ name: 'The brain', isOk: false, detail: error.message }))
		child.on('exit', (code) => finish({ name: 'The brain', isOk: false, detail: `it stopped (code ${code})` }))
	})
}

if (claudeExecutable != null) record(await askTheBrain({ question: 'What is two plus two? Answer in four words.' }))
else record({ name: 'The brain', isOk: false, detail: 'skipped, Claude Code is missing' })

const failed = results.filter((result) => !result.isOk)
console.log(failed.length === 0 ? '\nBol is ready.' : `\n${failed.length} of ${results.length} checks failed.`)
process.exit(failed.length === 0 ? 0 : 1)
