// How much of the Claude subscription is left, from the endpoint behind Claude Code's /usage.
// A port of src/swift/brain/plan-usage.swift.
//
// Limits come back as a percentage of a rolling window; most plans expose no dollar figure. Dictation does
// not appear here at all: it makes no model call.

import { accessToken, forgetCachedLogin } from './claude-auth'
import type { PlanLimit } from './ipc'

const ENDPOINT = 'https://api.anthropic.com/api/oauth/usage'

type RawLimit = {
	group?: string
	percent?: number
	severity?: string
	resets_at?: string
	is_active?: boolean
	scope?: { model?: { display_name?: string } } | null
}

function resetsIn({ at }: { at: string | undefined }): string {
	if (at == null) return ''
	const ms = new Date(at).getTime() - Date.now()
	if (Number.isNaN(ms)) return ''
	const hours = Math.max(0, Math.round(ms / 3_600_000))
	return hours < 48 ? `resets in ${hours}h` : `resets in ${Math.round(hours / 24)}d`
}

/** The limits worth showing, or an error worded for the user. */
export async function planUsage(): Promise<{ limits: PlanLimit[] | null; error?: string }> {
	const token = await accessToken()
	if (token == null) return { limits: null, error: 'Sign in to Claude Code to see your plan.' }
	let response: Response
	try {
		response = await fetch(ENDPOINT, {
			headers: { authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20' },
		})
	} catch (e) {
		return { limits: null, error: `Claude could not be reached (${(e as Error).message}).` }
	}
	if (response.status === 401) {
		forgetCachedLogin()
		return { limits: null, error: 'Claude turned the login down. Sign in to Claude Code again.' }
	}
	if (!response.ok) return { limits: null, error: `Claude could not report usage (HTTP ${response.status}).` }
	const body = (await response.json().catch(() => null)) as { limits?: RawLimit[] } | null
	const limits: PlanLimit[] = []
	for (const limit of body?.limits ?? []) {
		const model = limit.scope?.model?.display_name
		const isSession = limit.group === 'session' || limit.group === 'five_hour'
		// The all-models session limit is left out, as the Mac app leaves it out: the weekly and
		// per-model ones are the ones that bite.
		if (isSession && model == null) continue
		limits.push({
			title:
				limit.group === 'weekly' ? `Weekly · ${model ?? 'all models'}` : `Session · ${model ?? 'all models'}`,
			percent: limit.percent ?? 0,
			resetsIn: resetsIn({ at: limit.resets_at }),
			severity: limit.severity === 'critical' || limit.severity === 'warning' ? limit.severity : 'normal',
		})
	}
	return { limits }
}
