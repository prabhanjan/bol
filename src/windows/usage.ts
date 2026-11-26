// How much of the Claude subscription is left.
//
//   bun run usage:windows
//
// The same endpoint Claude Code's /usage uses, which the Mac app reads for its menu bar
// (src/swift/brain/plan-usage.swift). Limits come back as a percentage of a rolling window; no dollar
// figure is exposed on most plans. Read-only, and it prints no credential.

import { accessToken } from './main/claude-auth'

const ENDPOINT = 'https://api.anthropic.com/api/oauth/usage'

type Limit = {
	kind?: string
	group?: string
	percent?: number
	severity?: string
	resets_at?: string
	is_active?: boolean
	scope?: { model?: { display_name?: string } } | null
}

const token = await accessToken({ isUserAction: true })
if (token == null) {
	console.error('Not signed in to Claude Code. Run `claude` once and sign in.')
	process.exit(1)
}

const response = await fetch(ENDPOINT, {
	headers: { authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20' },
})
if (!response.ok) {
	console.error(`Claude could not report usage (HTTP ${response.status}).`)
	process.exit(1)
}
const body = (await response.json()) as { limits?: Limit[] }

function when({ at }: { at: string | undefined }): string {
	if (at == null) return ''
	const ms = new Date(at).getTime() - Date.now()
	if (Number.isNaN(ms)) return ''
	const hours = Math.max(0, Math.round(ms / 3_600_000))
	return hours < 48 ? `resets in ${hours}h` : `resets in ${Math.round(hours / 24)}d`
}

function bar({ percent }: { percent: number }): string {
	const filled = Math.round(Math.min(100, Math.max(0, percent)) / 5)
	return `${'█'.repeat(filled)}${'·'.repeat(20 - filled)}`
}

const limits = (body.limits ?? []).filter((limit) => limit.group === 'weekly' || limit.is_active === true)
if (limits.length === 0) {
	console.log('No limits reported, which usually means none are close enough to matter.')
} else {
	for (const limit of limits) {
		const model = limit.scope?.model?.display_name
		const title =
			limit.group === 'weekly' ? `Weekly · ${model ?? 'all models'}` : `Session · ${model ?? 'all models'}`
		const percent = limit.percent ?? 0
		const flag = limit.severity === 'critical' ? ' ⚠' : limit.severity === 'warning' ? ' !' : ''
		console.log(
			`${title.padEnd(24)} ${bar({ percent })} ${String(percent).padStart(3)}%  ${when({ at: limit.resets_at })}${flag}`,
		)
	}
}
