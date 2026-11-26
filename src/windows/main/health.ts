// Everything Bol leans on, checked for real rather than assumed: the Claude Code it runs through, the
// subscription login, the speech endpoint that does the listening, and the plan usage behind it. The Mac
// app checks the same four (src/swift/core/service-health.swift); only plan usage is allowed to fail
// without Bol being broken, because nothing stops working when the numbers are unavailable.

import { WebSocket } from 'ws'
import { accessToken, account, claudeExecutable, claudeVersion } from './claude-auth'
import { planUsage } from './plan-usage'

const SPEECH_ENDPOINT = 'wss://api.anthropic.com/api/ws/speech_to_text/voice_stream'
/** Long enough for a slow network, short enough that Settings does not look stuck. */
const PROBE_TIMEOUT_MS = 15_000

export type HealthItem = {
	id: 'claudeCode' | 'claudeAccount' | 'speechToText' | 'planUsage'
	title: string
	/** Null while the check is still running. */
	isOk: boolean | null
	/** One line, shown next to the title: what is working, or what went wrong. */
	text: string
	/** Everything Bol needs works without this one. */
	isEssential: boolean
}

function probeSpeech({ token }: { token: string }): Promise<{ isOk: boolean; text: string }> {
	const url = new URL(SPEECH_ENDPOINT)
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
		let isDone = false
		const finish = (result: { isOk: boolean; text: string }) => {
			if (isDone) return
			isDone = true
			clearTimeout(timer)
			socket.removeAllListeners()
			socket.close()
			resolve(result)
		}
		const timer = setTimeout(() => finish({ isOk: false, text: 'The endpoint did not answer' }), PROBE_TIMEOUT_MS)
		socket.on('open', () => finish({ isOk: true, text: 'The speech endpoint accepted the login' }))
		socket.on('unexpected-response', (_request, response) =>
			finish({
				isOk: false,
				text:
					response.statusCode === 401
						? 'The login was turned down. Sign in to Claude Code again'
						: `The endpoint answered HTTP ${response.statusCode}`,
			}),
		)
		socket.on('error', (error) => finish({ isOk: false, text: error.message }))
	})
}

/** Runs every check. Each one answers on its own, so a slow probe never hides a fast failure. */
export async function checkHealth(): Promise<HealthItem[]> {
	const version = await claudeVersion()
	const code: HealthItem = {
		id: 'claudeCode',
		title: 'Claude Code',
		isEssential: true,
		isOk: claudeExecutable != null,
		text:
			claudeExecutable == null
				? 'Not installed, or not on PATH'
				: version == null
					? 'Installed; it did not report a version'
					: `v${version}`,
	}

	const signedIn = await account()
	const token = await accessToken()
	const login: HealthItem = {
		id: 'claudeAccount',
		title: 'Claude login',
		isEssential: true,
		isOk: token != null,
		text:
			token != null
				? `${signedIn?.plan ?? 'Claude'} · signed in`
				: 'No usable login. Run claude in a terminal and sign in',
	}

	const [speech, usage] = await Promise.all([
		token == null
			? Promise.resolve({ isOk: false, text: 'Skipped: there is no login to try' })
			: probeSpeech({ token }),
		planUsage(),
	])

	return [
		code,
		login,
		{ id: 'speechToText', title: 'Listening', isEssential: true, ...speech },
		{
			id: 'planUsage',
			title: 'Plan usage',
			isEssential: false,
			isOk: usage.limits != null,
			text: usage.limits != null ? `${usage.limits.length} limits reported` : (usage.error ?? 'Unavailable'),
		},
	]
}
