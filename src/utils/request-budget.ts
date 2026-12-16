/**
 * The request budget shared by the tools that fan out or page: `get_help_center_hierarchy`,
 * `get_ticket_metrics` and `get_article_votes`. A tool spends from one `Budget` for everything it
 * asks Zendesk, so the ceiling below holds across its levels rather than per list.
 */

/**
 * The ceiling on requests for one whole tool call that fans out, across every level and every page.
 *
 * With `include_articles` the fan-out is 1 + C + (C x S), which on a real Help Center reaches a
 * platform limit rather than an answer: Workers allows 50 subrequests per request on the Free
 * plan, 1000 on the paid ones. Forty keeps a healthy walk inside the smaller of those with room
 * to spare. It is not a guarantee under failure, because every GET gets up to three attempts
 * and one list call meeting a wall of 503s spends more than one subrequest — but that walk ends
 * as a reported error, and an error is the outcome worth protecting. The jitter on the retry
 * ladder is not the same protection and does not stand in for this one: it spreads the retries
 * of a fan-out over time, where the problem here is how many first attempts the walk makes at
 * all, which nothing had bounded.
 *
 * Reaching this ceiling is not an error either. It sets `truncated` on the response, which is
 * what a tool's own page limit does too.
 */
export const MAX_REQUESTS = 40

/**
 * How many of those requests may be in flight at once. Workers holds at most six connections
 * open per request and queues whatever else is asked for, so the nested `Promise.all` this
 * replaced never really issued a hundred requests in parallel — it built a queue nothing here
 * could see or bound. Five leaves a connection spare, and it is also what makes the ceiling
 * above mean anything, since a budget can only stop a walk that has not already asked for
 * everything it wants.
 */
const MAX_IN_FLIGHT = 5

/**
 * What the walk may still ask for, and whether anything was left unread.
 *
 * One object threaded through every level rather than a limit per level, because truncation is
 * a single fact about the answer: a caller needs to know the result is short, not which of the
 * ceiling cut it short. Every request the walk makes is spent from here.
 */
export interface Budget {
	remaining: number
	truncated: boolean
}

/** Takes one request from the budget, or records that there was none left to take. */
export const spend = (budget: Budget): boolean => {
	if (budget.remaining <= 0) {
		budget.truncated = true
		return false
	}

	budget.remaining -= 1
	return true
}

/**
 * Runs `task` over every item, never more than `MAX_IN_FLIGHT` at a time, and answers in input
 * order however the tasks happen to finish.
 *
 * A handful of workers pulling from one shared cursor, which is all this needs and is why it is
 * written out here rather than taken from a dependency. `next` is read and advanced in the same
 * synchronous step, so no two workers can ever claim the same item.
 */
export const mapWithLimit = async <T, R>(
	items: T[],
	task: (item: T) => Promise<R>,
): Promise<R[]> => {
	const results = new Array<R>(items.length)
	let next = 0

	const workers = Array.from({ length: Math.min(MAX_IN_FLIGHT, items.length) }, async () => {
		while (next < items.length) {
			const index = next
			next += 1
			results[index] = await task(items[index])
		}
	})

	await Promise.all(workers)
	return results
}
