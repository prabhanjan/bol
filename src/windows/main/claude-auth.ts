// The Claude Code subscription login, which Bol uses for listening (the speech-to-text endpoint behind
// Claude Code's /voice). On Windows Claude Code stores it as JSON at ~/.claude/.credentials.json; the Mac
// app reads the same object from the login keychain (src/swift/core/claude-auth.swift).
//
// Bol never refreshes the token itself: when it is missing or about to expire it asks the installed Claude
// Code to do it, which rewrites the file.

import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { log } from './log'
import { CLAUDE_CREDENTIALS_FILE } from './paths'
import { which } from './which'

/** Tokens closer than this to expiry are refreshed first. */
const REFRESH_MARGIN_MS = 120_000
/** How long a read of the credentials file is trusted. */
const CACHE_MS = 300_000
/** After a refresh fails, how long before Bol asks Claude Code again. */
const REFRESH_BACKOFF_MS = 600_000

type Credentials = {
	accessToken: string | null
	hasRefreshToken: boolean
	expiresAt: number
	subscriptionType: string | null
}

export type Account = { plan: string | null }

let cached: { credentials: Credentials | null; readAt: number } | null = null
let refresh: Promise<void> | null = null
let lastFailedRefreshAt: number | null = null

export const claudeExecutable: string | null = process.env.BOL_CLAUDE_PATH ?? which({ command: 'claude' })

async function readCredentials(): Promise<Credentials | null> {
	try {
		const object = JSON.parse(await readFile(CLAUDE_CREDENTIALS_FILE, 'utf8'))
		const oauth = object?.claudeAiOauth
		if (oauth == null) return null
		return {
			accessToken: typeof oauth.accessToken === 'string' ? oauth.accessToken : null,
			hasRefreshToken: typeof oauth.refreshToken === 'string',
			expiresAt: typeof oauth.expiresAt === 'number' ? oauth.expiresAt : 0,
			subscriptionType: typeof oauth.subscriptionType === 'string' ? oauth.subscriptionType : null,
		}
	} catch {
		return null
	}
}

async function credentials(): Promise<Credentials | null> {
	if (cached != null && Date.now() - cached.readAt < CACHE_MS) return cached.credentials
	const read = await readCredentials()
	cached = { credentials: read, readAt: Date.now() }
	return read
}

/** A server turned the token down (signed out, or a newer login): read the file again next time. */
export function forgetCachedLogin() {
	cached = null
}

async function validToken({ marginMs }: { marginMs: number }): Promise<string | null> {
	const found = await credentials()
	if (found?.accessToken == null) return null
	return found.expiresAt - Date.now() > marginMs ? found.accessToken : null
}

function run({ args, timeoutMs }: { args: string[]; timeoutMs: number }): Promise<void> {
	return new Promise((resolve) => {
		if (claudeExecutable == null) return resolve()
		const child = spawn(claudeExecutable, args, { stdio: 'ignore', windowsHide: true, shell: false })
		const timer = setTimeout(() => child.kill(), timeoutMs)
		const done = () => {
			clearTimeout(timer)
			resolve()
		}
		child.on('exit', done)
		child.on('error', done)
	})
}

/**
 * Asks Claude Code to refresh the login. Callers share a refresh that is running; after one fails the next
 * waits out the backoff, so a poller cannot keep launching `claude`. `isUserAction` (the user pressed the
 * hotkey, or ran a setup test) skips that wait.
 */
async function refreshLogin({ isUserAction }: { isUserAction: boolean }): Promise<void> {
	if (refresh != null) return refresh
	if (!isUserAction && lastFailedRefreshAt != null && Date.now() - lastFailedRefreshAt < REFRESH_BACKOFF_MS) return
	refresh = (async () => {
		log({ msg: 'auth: token missing or expiring, asking Claude Code to refresh' })
		await run({ args: ['auth', 'status'], timeoutMs: 30_000 })
		forgetCachedLogin()
		if ((await validToken({ marginMs: REFRESH_MARGIN_MS })) != null) return
		// Any real request forces a refresh.
		await run({ args: ['-p', 'Reply with just: ok', '--model', 'haiku'], timeoutMs: 90_000 })
		forgetCachedLogin()
	})()
	await refresh
	refresh = null
	lastFailedRefreshAt = (await validToken({ marginMs: 0 })) == null ? Date.now() : null
}

/**
 * How long before expiry the background check renews the login. Well ahead of REFRESH_MARGIN_MS, so the
 * renewal is done long before any capture would have to wait for it.
 */
const RENEW_AHEAD_MS = 15 * 60_000
/** How often the background check looks. Cheap: one small file, read at most once per CACHE_MS. */
const RENEW_CHECK_MS = 2 * 60_000
/** A token with at least this long left is good enough for a capture to start on right now. */
const USABLE_MS = 30_000

/** A usable access token, or null when Claude Code has no login Bol can use. */
export async function accessToken({ isUserAction = false }: { isUserAction?: boolean } = {}): Promise<string | null> {
	const token = await validToken({ marginMs: REFRESH_MARGIN_MS })
	if (token != null) return token
	// The cached read may be older than the file: Claude Code renews it on its own whenever it runs. A
	// fresh read costs a millisecond; the refresh below costs ten seconds.
	forgetCachedLogin()
	const reread = await validToken({ marginMs: REFRESH_MARGIN_MS })
	if (reread != null) return reread
	// Close to expiry but still good: start on it now and renew behind it. A capture used to wait here for
	// `claude` to run -- 9 to 13 seconds, measured -- while the first words of it were being dropped.
	const stillGood = await validToken({ marginMs: USABLE_MS })
	if (stillGood != null) {
		void refreshLogin({ isUserAction })
		return stillGood
	}
	await refreshLogin({ isUserAction })
	return validToken({ marginMs: 0 })
}

/**
 * Renew the login in the background before it gets close to expiry, so the hotkey never finds it
 * expiring. Every refresh in the log before this was paid by a capture that was waiting for it.
 */
export function keepLoginFresh() {
	const check = async () => {
		if (claudeExecutable == null) return
		const found = await credentials()
		if (found?.accessToken == null && found?.hasRefreshToken !== true) return // signed out: nothing to renew
		if ((await validToken({ marginMs: RENEW_AHEAD_MS })) != null) return
		forgetCachedLogin()
		if ((await validToken({ marginMs: RENEW_AHEAD_MS })) != null) return
		log({ msg: 'auth: renewing the login ahead of time' })
		await refreshLogin({ isUserAction: false })
	}
	void check()
	setInterval(() => void check(), RENEW_CHECK_MS).unref()
}

/** Claude Code's version, asked once. Null when it is not installed or did not answer. */
let version: string | null | undefined
export async function claudeVersion(): Promise<string | null> {
	if (version !== undefined) return version
	version = await new Promise<string | null>((resolve) => {
		if (claudeExecutable == null) return resolve(null)
		const child = spawn(claudeExecutable, ['--version'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
		let out = ''
		const timer = setTimeout(() => child.kill(), 10_000)
		child.stdout.on('data', (chunk) => (out += String(chunk)))
		const done = () => {
			clearTimeout(timer)
			resolve(/\d+\.\d+\.\d+/.exec(out)?.[0] ?? null)
		}
		child.on('exit', done)
		child.on('error', done)
	})
	return version
}

/** The signed-in account, or null when there is no stored login. */
export async function account(): Promise<Account | null> {
	const found = await credentials()
	if (found == null || (found.accessToken == null && !found.hasRefreshToken)) return null
	const type = found.subscriptionType?.toLowerCase()
	const plan =
		type == null
			? null
			: ({ max: 'Claude Max', pro: 'Claude Pro', team: 'Claude Team', enterprise: 'Claude Enterprise' }[type] ??
				type[0]!.toUpperCase() + type.slice(1))
	return { plan }
}
