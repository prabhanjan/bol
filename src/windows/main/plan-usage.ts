// How much of the Claude subscription is left, from the endpoint behind Claude Code's /usage.
// A port of src/swift/brain/plan-usage.swift.
//
// Limits come back as a percentage of a rolling window; most plans expose no dollar figure. Dictation does
// not appear here at all: it makes no model call.

import { accessToken, forgetCachedLogin } from './claude-auth'
import type { PlanLimit } from './ipc'

const ENDPOINT = 'https://api.anthropic.com/api/oauth/usage'

type RawLimit = {
	kind?: string
	group?: string
	percent?: number
	severity?: string
	resets_at?: string
	is_active?: boolean
	scope?: { model?: { display_name?: string } } | null
}

/** The API's open-ended severity names; anything unknown reads as normal. */
function severityOf({ value, percent }: { value: string | undefined; percent: number }): PlanLimit['severity'] {
	if (value === 'critical' || value === 'exceeded' || value === 'blocked') return 'critical'
	if (value === 'warning') return 'warning'
	return percent >= 90 ? 'critical' : percent >= 75 ? 'warning' : 'normal'
}

/** "Resets in 3h 20m" while that is useful, a weekday and time once it is further out. */
function resetsIn({ at }: { at: string | undefined }): string {
	if (at == null) return 'Starts with your next request'
	const when = new Date(at)
	const ms = when.getTime() - Date.now()
	if (Number.isNaN(ms)) return ''
	if (ms <= 0) return 'Resetting now'
	const hours = Math.floor(ms / 3_600_000)
	const minutes = Math.floor((ms % 3_600_000) / 60_000)
	if (hours >= 24) {
		return `Resets ${when.toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })}`
	}
	return hours > 0 ? `Resets in ${hours}h ${minutes}m` : `Resets in ${minutes}m`
}

function titleOf({ limit, model }: { limit: RawLimit; model: string | undefined }): string {
	const group = limit.group ?? ''
	if (group === 'weekly') return `Weekly · ${model ?? 'all models'}`
	if (group === 'session' || group === 'five_hour') return model == null ? 'Current session' : `Session · ${model}`
	const kind = (limit.kind ?? 'limit').replace(/_/g, ' ')
	return model ?? kind[0]!.toUpperCase() + kind.slice(1)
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
		const percent = limit.percent ?? 0
		limits.push({
			title: titleOf({ limit, model: limit.scope?.model?.display_name }),
			percent,
			resetsIn: resetsIn({ at: limit.resets_at }),
			severity: severityOf({ value: limit.severity, percent }),
			isActive: limit.is_active === true,
		})
	}
	return { limits }
}
