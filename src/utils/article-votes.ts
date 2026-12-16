import { isRecord } from './narrow'
import { spend, type Budget } from './request-budget'

/** Zendesk's maximum page size for the cursor-paginated votes endpoint. */
export const VOTES_PAGE_SIZE = 100

const ISO_DATE =
	/^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/

/**
 * Parses an ISO 8601 date or date-time to epoch milliseconds, or undefined when it is not one.
 *
 * `Date.parse` alone is not the check: it rolls 2026-02-31 over to March and reads a date-time
 * with no offset in the host's local zone. The calendar day is verified separately, and a
 * missing offset is read as UTC so the answer does not depend on where the Worker runs.
 */
export const parseIsoInstant = (text: string): number | undefined => {
	const match = ISO_DATE.exec(text)
	if (!match) return undefined

	const [, year, month, day, hour, minute, , zone] = match
	const calendar = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)))
	const sameDay =
		calendar.getUTCMonth() === Number(month) - 1 && calendar.getUTCDate() === Number(day)
	if (!sameDay || Number(hour ?? 0) > 23 || Number(minute ?? 0) > 59) return undefined

	const ms = Date.parse(hour !== undefined && zone === undefined ? `${text}Z` : text)
	return Number.isNaN(ms) ? undefined : ms
}

export interface VoteWindow {
	/** Inclusive. */
	since?: number
	/** Exclusive. */
	until?: number
}

export interface VoteTally {
	up: number
	down: number
	first_vote_at: string | null
	last_vote_at: string | null
	firstMs: number
	lastMs: number
}

export const emptyTally = (): VoteTally => ({
	up: 0,
	down: 0,
	first_vote_at: null,
	last_vote_at: null,
	firstMs: Infinity,
	lastMs: -Infinity,
})

/**
 * Adds a page of votes to the tally. A vote's current direction is `value`, and the window asks
 * when it last changed, so `updated_at` is preferred over `created_at`: a vote flipped inside
 * the window counts once, as it stands now. A vote with no readable date can only be counted
 * when there is no window to place it in. Voter ids are never read.
 */
export const tallyVotes = (tally: VoteTally, votes: unknown[], window: VoteWindow): void => {
	const windowed = window.since !== undefined || window.until !== undefined

	for (const vote of votes) {
		if (!isRecord(vote) || (vote.value !== 1 && vote.value !== -1)) continue

		const stamp =
			typeof vote.updated_at === 'string'
				? vote.updated_at
				: typeof vote.created_at === 'string'
					? vote.created_at
					: undefined
		const ms = stamp === undefined ? undefined : Date.parse(stamp)
		const dated = ms !== undefined && !Number.isNaN(ms)

		if (windowed) {
			if (!dated) continue
			if (window.since !== undefined && ms < window.since) continue
			if (window.until !== undefined && ms >= window.until) continue
		}

		if (vote.value === 1) tally.up += 1
		else tally.down += 1

		if (dated) {
			if (ms < tally.firstMs) {
				tally.firstMs = ms
				tally.first_vote_at = stamp ?? null
			}
			if (ms > tally.lastMs) {
				tally.lastMs = ms
				tally.last_vote_at = stamp ?? null
			}
		}
	}
}

/**
 * Pages through an article's votes, spending one request per page from the shared budget.
 * Anything that stops the walk short of Zendesk saying `has_more: false` sets `truncated`:
 * the budget running out, a body with no `votes` list, a page with no `has_more` at all, or
 * `has_more` with no cursor to follow.
 */
export const collectVotes = async (
	budget: Budget,
	window: VoteWindow,
	fetchPage: (params: Record<string, unknown>) => Promise<unknown>,
): Promise<VoteTally> => {
	const tally = emptyTally()
	let after: string | undefined

	for (;;) {
		if (!spend(budget)) return tally

		const response = await fetchPage({
			'page[size]': VOTES_PAGE_SIZE,
			...(after !== undefined && { 'page[after]': after }),
		})

		if (!isRecord(response) || !Array.isArray(response.votes)) {
			budget.truncated = true
			return tally
		}
		tallyVotes(tally, response.votes, window)

		const meta = isRecord(response.meta) ? response.meta : {}
		if (meta.has_more === false) return tally
		if (meta.has_more !== true) {
			budget.truncated = true
			return tally
		}

		if (typeof meta.after_cursor !== 'string' || meta.after_cursor.length === 0) {
			budget.truncated = true
			return tally
		}
		after = meta.after_cursor
	}
}
