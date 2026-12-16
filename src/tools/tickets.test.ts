/**
 * The ticket writes reshape what they are given before sending it, which is what earns them
 * tests: both wrap the comment string into the `{ body }` object Zendesk wants, and
 * `delete_ticket` words its own answer because a successful delete comes back empty.
 *
 * None of the three is published today — registration withholds every write but the two macro
 * ones — so these cover the payloads rather than anything a client can currently reach.
 */

import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { ticketsTools } from './tickets'
import { createTicketSchema, updateTicketSchema } from '../types/zendesk'
import type { TicketCreatePayload, TicketUpdatePayload } from '../types/zendesk'
import { ZendeskRequestError, type ZendeskClient } from '../zendesk-client'

const createTicket = ticketsTools.find((tool) => tool.name === 'create_ticket')!
const updateTicket = ticketsTools.find((tool) => tool.name === 'update_ticket')!
const deleteTicket = ticketsTools.find((tool) => tool.name === 'delete_ticket')!

/** Stands in for the three client methods, under the signatures they actually declare. */
const stubClient = (ticket: unknown = { ticket: { id: 42 } }) => ({
	createTicket: vi.fn(async (_data: TicketCreatePayload) => ticket),
	updateTicket: vi.fn(async (_id: number, _data: TicketUpdatePayload) => ticket),
	deleteTicket: vi.fn(async (_id: number) => ({})),
})

type StubbedClient = ReturnType<typeof stubClient>

const call = (tool: typeof createTicket, client: StubbedClient, params: Record<string, unknown>) =>
	tool.handler(client as unknown as ZendeskClient, params)

/** What each write actually sent. `updateTicket` takes the id first, so the payload is second. */
const created = (client: StubbedClient) => client.createTicket.mock.calls[0][0]
const updated = (client: StubbedClient) => client.updateTicket.mock.calls[0][1]

describe('create_ticket', () => {
	// The one rename in the handler: the schema takes a comment as a string because that is what
	// a model has to hand, and Zendesk wants an object carrying it under `body`.
	it('wraps the comment string into the body Zendesk expects', async () => {
		const client = stubClient()

		await call(createTicket, client, { subject: 'Printer down', comment: 'It will not print' })

		expect(created(client)).toMatchObject({
			subject: 'Printer down',
			comment: { body: 'It will not print' },
		})
	})

	it('passes the optional fields it was given straight through', async () => {
		const client = stubClient()

		await call(createTicket, client, {
			subject: 'Printer down',
			comment: 'It will not print',
			priority: 'urgent',
			status: 'open',
			type: 'incident',
			assignee_id: 7,
			group_id: 9,
			requester_id: 11,
			tags: ['hardware'],
		})

		expect(created(client)).toEqual({
			subject: 'Printer down',
			comment: { body: 'It will not print' },
			priority: 'urgent',
			status: 'open',
			type: 'incident',
			assignee_id: 7,
			group_id: 9,
			requester_id: 11,
			tags: ['hardware'],
		})
	})

	// The handler spreads what it was given, and MCP's validation strips what nobody supplied,
	// so the payload never carries the field at all — there is no undefined for JSON.stringify
	// to have to drop.
	it('omits a field nobody supplied rather than sending it as undefined', async () => {
		const client = stubClient()

		await call(createTicket, client, { subject: 'Printer down', comment: 'It will not print' })
		const payload = created(client)

		expect(payload).not.toHaveProperty('priority')
		expect(payload).toEqual({
			subject: 'Printer down',
			comment: { body: 'It will not print' },
		})
	})

	it('answers with what Zendesk sent back, for the registry to head', async () => {
		const response = { ticket: { id: 42, subject: 'Printer down' } }

		expect(
			await call(createTicket, stubClient(response), { subject: 'Printer down', comment: 'Help' }),
		).toBe(response)
	})
})

describe('update_ticket', () => {
	it('addresses the ticket by id and sends everything else as the payload', async () => {
		const client = stubClient()

		await call(updateTicket, client, { id: 42, status: 'solved' })

		expect(client.updateTicket).toHaveBeenCalledWith(42, { status: 'solved' })
	})

	it('does not put the id in the payload, where Zendesk would ignore it', async () => {
		const client = stubClient()

		await call(updateTicket, client, { id: 42, subject: 'Renamed' })

		expect(updated(client)).not.toHaveProperty('id')
	})

	it('passes every optional field it was given straight through', async () => {
		const client = stubClient()

		await call(updateTicket, client, {
			id: 42,
			subject: 'Renamed',
			comment: 'Following up',
			priority: 'urgent',
			status: 'open',
			assignee_id: 7,
			group_id: 9,
			type: 'incident',
			tags: ['hardware'],
		})

		expect(client.updateTicket).toHaveBeenCalledWith(42, {
			subject: 'Renamed',
			comment: { body: 'Following up' },
			priority: 'urgent',
			status: 'open',
			assignee_id: 7,
			group_id: 9,
			type: 'incident',
			tags: ['hardware'],
		})
	})

	it('wraps a new comment the way create does', async () => {
		const client = stubClient()

		await call(updateTicket, client, { id: 42, comment: 'Following up' })

		expect(client.updateTicket).toHaveBeenCalledWith(42, { comment: { body: 'Following up' } })
	})

	// Zendesk updates the fields it is given and leaves the rest of the ticket alone, so what
	// matters is that "supplied as something falsy" still travels — a truthiness check anywhere
	// in the handler would silently stop forwarding this one.
	it('forwards a field it was given even when the value is falsy', async () => {
		const client = stubClient()

		await call(updateTicket, client, { id: 42, subject: '' })

		expect(client.updateTicket).toHaveBeenCalledWith(42, { subject: '' })
	})

	// Zendesk accepts an update with nothing in it and changes nothing, which reads back as a
	// success. A model that sent no fields meant to send some, so say that instead.
	it('refuses an update that changes nothing rather than calling Zendesk', async () => {
		const client = stubClient()

		await expect(call(updateTicket, client, { id: 42 })).rejects.toThrow(
			'update_ticket needs at least one field to change',
		)
		expect(client.updateTicket).not.toHaveBeenCalled()
	})

	// Zendesk replaces a ticket's tag set with whatever an update sends, so the wording tells
	// the caller to send them all — the same pin the organization tags and article labels carry.
	it('tells a caller to send the complete tag list', () => {
		const wording = updateTicketSchema.tags.description ?? ''

		expect(wording).toMatch(/complete/i)
		expect(wording).not.toBe(createTicketSchema.tags.description)
	})
})

describe('delete_ticket', () => {
	it('names the ticket it deleted rather than reporting the empty body', async () => {
		const client = stubClient()

		expect(await call(deleteTicket, client, { id: 42 })).toBe('Ticket 42 deleted successfully!')
		expect(client.deleteTicket).toHaveBeenCalledWith(42)
	})

	// The sentence is written after the delete resolves, so a rejected one throws for the single
	// wrapper in registerTools to turn into an isError response. A handler that reported success
	// alongside the failure is exactly what #28 was about.
	it('says nothing about success when the delete failed', async () => {
		const client = stubClient()
		client.deleteTicket.mockRejectedValue(new Error('Zendesk API Error: 404 - RecordNotFound'))

		await expect(call(deleteTicket, client, { id: 42 })).rejects.toThrow('404 - RecordNotFound')
	})
})

describe('get_ticket_metrics', () => {
	const metricsTool = ticketsTools.find((tool) => tool.name === 'get_ticket_metrics')!

	const metricSet = (ticketId: number, extra: Record<string, unknown> = {}) => ({
		ticket_id: ticketId,
		solved_at: '2026-12-02T10:00:00Z',
		replies: 3,
		reopens: 1,
		reply_time_in_minutes: { calendar: 12, business: 7 },
		first_resolution_time_in_minutes: { calendar: 100, business: null },
		full_resolution_time_in_minutes: { calendar: 200, business: 150 },
		requester_wait_time_in_minutes: { calendar: 50, business: 40 },
		agent_wait_time_in_minutes: { calendar: 30, business: 20 },
		on_hold_time_in_minutes: { calendar: 0, business: 0 },
		assignee_stations: 2,
		group_stations: 1,
		...extra,
	})

	const ticket = (id: number, extra: Record<string, unknown> = {}) => ({
		id,
		status: 'solved',
		created_at: '2026-12-01T09:00:00Z',
		subject: 'secret subject',
		description: 'secret body',
		requester_id: 99,
		...extra,
	})

	const stub = (
		showMany: unknown,
		perTicket: (id: number) => unknown = () => {
			throw new Error('per-ticket endpoint should not be called')
		},
	) => ({
		getTicketsWithMetricSets: vi.fn(async (..._ids: number[]) => showMany),
		getTicketMetrics: vi.fn(async (id: number) => perTicket(id)),
	})

	const run = (client: ReturnType<typeof stub>, ticket_ids: number[]) =>
		metricsTool.handler(client as unknown as ZendeskClient, { ticket_ids }) as Promise<{
			source: string
			tickets: Record<string, unknown>[]
			missing: number[]
			not_fetched?: number[]
			note?: string
		}>

	it('is a read tool', () => {
		expect(metricsTool.level).toBe('read')
	})

	it('reads the top-level metric_sets sideload in one request, deduping the ids', async () => {
		const client = stub({
			tickets: [ticket(1), ticket(2)],
			metric_sets: [metricSet(1), metricSet(2)],
		})

		const result = await run(client, [1, 2, 1])

		expect(client.getTicketsWithMetricSets).toHaveBeenCalledTimes(1)
		expect(client.getTicketsWithMetricSets).toHaveBeenCalledWith(1, 2)
		expect(client.getTicketMetrics).not.toHaveBeenCalled()
		expect(result.source).toBe('sideload')
		expect(result.missing).toEqual([])
		expect(result.tickets[0]).toEqual({
			ticket_id: 1,
			status: 'solved',
			created_at: '2026-12-01T09:00:00Z',
			solved_at: '2026-12-02T10:00:00Z',
			replies: 3,
			reopens: 1,
			first_reply_minutes: { calendar: 12, business: 7 },
			first_resolution_minutes: { calendar: 100, business: null },
			full_resolution_minutes: { calendar: 200, business: 150 },
			requester_wait_minutes: { calendar: 50, business: 40 },
			agent_wait_minutes: { calendar: 30, business: 20 },
			on_hold_minutes: { calendar: 0, business: 0 },
			assignee_stations: 2,
			group_stations: 1,
		})
	})

	it('reads a per-ticket metric_set object too', async () => {
		const client = stub({ tickets: [ticket(5, { metric_set: metricSet(5, { replies: 9 }) })] })

		const result = await run(client, [5])

		expect(result.source).toBe('sideload')
		expect(result.tickets).toHaveLength(1)
		expect(result.tickets[0]).toMatchObject({ ticket_id: 5, replies: 9 })
	})

	it('never carries ticket content', async () => {
		const client = stub({ tickets: [ticket(1)], metric_sets: [metricSet(1)] })

		const text = JSON.stringify(await run(client, [1]))

		expect(text).not.toContain('secret')
		expect(text).not.toContain('requester_id')
	})

	it('keeps absent durations and counts as null', async () => {
		const client = stub({
			tickets: [ticket(1, { status: undefined, created_at: undefined })],
			metric_sets: [{ ticket_id: 1, created_at: '2026-11-30T00:00:00Z' }],
		})

		const [row] = (await run(client, [1])).tickets

		expect(row).toMatchObject({
			status: null,
			created_at: '2026-11-30T00:00:00Z',
			solved_at: null,
			replies: null,
			first_reply_minutes: null,
			group_stations: null,
		})
	})

	it('fetches per ticket only the found tickets the sideload left without a set', async () => {
		const client = stub(
			{
				tickets: [ticket(1), ticket(2)],
				metric_sets: [metricSet(1)],
			},
			(id) => ({ ticket_metric: metricSet(id) }),
		)

		const result = await run(client, [1, 2, 3])

		expect(client.getTicketMetrics).toHaveBeenCalledTimes(1)
		expect(client.getTicketMetrics).toHaveBeenCalledWith(2)
		expect(result.source).toBe('both')
		expect(result.tickets.map((row) => row.ticket_id)).toEqual([1, 2])
		expect(result.missing).toEqual([3])
	})

	it('ignores a body that is not an object', async () => {
		const result = await run(stub('nope'), [1])

		expect(result).toMatchObject({ source: 'sideload', tickets: [], missing: [1] })
	})

	it('falls back to the per-ticket endpoint when no found ticket has a metric set', async () => {
		const client = stub({ tickets: [ticket(1), ticket(2)] }, (id) => ({
			ticket_metric: metricSet(id),
		}))

		const result = await run(client, [1, 2, 3])

		expect(result.source).toBe('per_ticket')
		expect(client.getTicketMetrics.mock.calls.map(([id]) => id).sort()).toEqual([1, 2])
		expect(result.tickets.map((row) => row.ticket_id)).toEqual([1, 2])
		// Status still comes from the ticket, which the metric endpoint does not carry.
		expect(result.tickets[0]).toMatchObject({ status: 'solved', replies: 3 })
		expect(result.missing).toEqual([3])
	})

	it('does not fall back when no ticket was found at all', async () => {
		const client = stub({ tickets: [] })

		const result = await run(client, [1])

		expect(client.getTicketMetrics).not.toHaveBeenCalled()
		expect(result.missing).toEqual([1])
	})

	it('treats a 404 on a per-ticket fetch as missing and rethrows anything else', async () => {
		const notFound = stub({ tickets: [ticket(1), ticket(2)] }, (id) => {
			if (id === 1) throw new ZendeskRequestError('gone', 404)
			return { ticket_metric: metricSet(id) }
		})
		const result = await run(notFound, [1, 2])
		expect(result.tickets.map((row) => row.ticket_id)).toEqual([2])
		expect(result.missing).toEqual([1])

		const broken = stub({ tickets: [ticket(1)] }, () => {
			throw new ZendeskRequestError('boom', 500)
		})
		await expect(run(broken, [1])).rejects.toThrow('boom')
	})

	it('treats a per-ticket body without ticket_metric as missing', async () => {
		const client = stub({ tickets: [ticket(1)] }, () => ({ success: true }))

		expect((await run(client, [1])).missing).toEqual([1])
	})

	it('cuts the fallback off at the request budget and names the ids not reached', async () => {
		const ids = Array.from({ length: 60 }, (_, index) => index + 1)
		const client = stub({ tickets: ids.map((id) => ticket(id)) }, (id) => ({
			ticket_metric: metricSet(id),
		}))

		const result = await run(client, ids)

		// One request for show_many plus 39 per-ticket fetches makes the budget of 40.
		expect(client.getTicketMetrics).toHaveBeenCalledTimes(39)
		expect(result.tickets).toHaveLength(39)
		expect(result.not_fetched).toEqual(ids.slice(39))
		expect(result.missing).toEqual([])
		expect(result.note).toContain('again')
	})

	it('validates the id list', () => {
		const schema = z.object(metricsTool.schema as z.ZodRawShape)

		expect(schema.safeParse({ ticket_ids: [] }).success).toBe(false)
		expect(schema.safeParse({ ticket_ids: [0] }).success).toBe(false)
		expect(schema.safeParse({ ticket_ids: [1.5] }).success).toBe(false)
		expect(
			schema.safeParse({ ticket_ids: Array.from({ length: 101 }, (_, i) => i + 1) }).success,
		).toBe(false)
		expect(schema.safeParse({ ticket_ids: [1] }).success).toBe(true)
	})
})
