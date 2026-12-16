import { isRecord } from './narrow'

/** Zendesk's `{ calendar, business }` pair, either half of which may be null. */
export interface MinutePair {
	calendar: number | null
	business: number | null
}

export interface TicketMetrics {
	ticket_id: number
	status: string | null
	created_at: string | null
	solved_at: string | null
	replies: number | null
	reopens: number | null
	first_reply_minutes: MinutePair | null
	first_resolution_minutes: MinutePair | null
	full_resolution_minutes: MinutePair | null
	requester_wait_minutes: MinutePair | null
	agent_wait_minutes: MinutePair | null
	on_hold_minutes: MinutePair | null
	assignee_stations: number | null
	group_stations: number | null
}

type Obj = Record<string, unknown>

/** What a `show_many` body yields, keyed by ticket id. */
export interface ShowManyRead {
	tickets: Record<number, Obj>
	metricSets: Record<number, Obj>
}

/**
 * Reads tickets and metric sets out of a `show_many` body, accepting both places the
 * `metric_sets` sideload might put them. Its response shape is undocumented, so the top-level
 * `metric_sets` array (the usual sideload form) and a per-ticket `metric_set` object are both
 * read rather than guessing which one Zendesk uses; entries without a numeric id are dropped.
 */
export const readShowMany = (response: unknown): ShowManyRead => {
	const read: ShowManyRead = { tickets: {}, metricSets: {} }
	if (!isRecord(response)) return read

	const tickets = Array.isArray(response.tickets) ? response.tickets : []
	for (const ticket of tickets) {
		if (!isRecord(ticket) || typeof ticket.id !== 'number') continue
		read.tickets[ticket.id] = ticket
		if (isRecord(ticket.metric_set)) read.metricSets[ticket.id] = ticket.metric_set
	}

	const sets = Array.isArray(response.metric_sets) ? response.metric_sets : []
	for (const set of sets) {
		if (isRecord(set) && typeof set.ticket_id === 'number') read.metricSets[set.ticket_id] = set
	}

	return read
}

/** The body of `GET /tickets/{id}/metrics.json`, or undefined when it is not what it promises. */
export const readSingleMetricSet = (response: unknown): Obj | undefined =>
	isRecord(response) && isRecord(response.ticket_metric) ? response.ticket_metric : undefined

const numberOrNull = (value: unknown): number | null => (typeof value === 'number' ? value : null)
const stringOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null)

const pairOf = (value: unknown): MinutePair | null =>
	isRecord(value)
		? { calendar: numberOrNull(value.calendar), business: numberOrNull(value.business) }
		: null

/**
 * The projection a caller gets: counts, timestamps and durations only. It is built field by
 * field instead of by omission, so a field Zendesk adds to either object cannot leak through
 * (subject, requester and comments live on the ticket, and none are read here). Status and
 * creation time come from the ticket, since the metric set only sometimes carries the latter
 * and never the former.
 */
export const projectTicketMetrics = (
	ticketId: number,
	ticket: Obj,
	metricSet: Obj,
): TicketMetrics => ({
	ticket_id: ticketId,
	status: stringOrNull(ticket.status),
	created_at: stringOrNull(ticket.created_at) ?? stringOrNull(metricSet.created_at),
	solved_at: stringOrNull(metricSet.solved_at),
	replies: numberOrNull(metricSet.replies),
	reopens: numberOrNull(metricSet.reopens),
	first_reply_minutes: pairOf(metricSet.reply_time_in_minutes),
	first_resolution_minutes: pairOf(metricSet.first_resolution_time_in_minutes),
	full_resolution_minutes: pairOf(metricSet.full_resolution_time_in_minutes),
	requester_wait_minutes: pairOf(metricSet.requester_wait_time_in_minutes),
	agent_wait_minutes: pairOf(metricSet.agent_wait_time_in_minutes),
	on_hold_minutes: pairOf(metricSet.on_hold_time_in_minutes),
	assignee_stations: numberOrNull(metricSet.assignee_stations),
	group_stations: numberOrNull(metricSet.group_stations),
})
