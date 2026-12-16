import { z } from 'zod'
import {
	paginationSchema,
	sortingSchema,
	ticketPrioritySchema,
	ticketStatusSchema,
	ticketTypeSchema,
	idSchema,
	createTicketSchema,
	updateTicketSchema,
} from '../types/zendesk'
import { createTool, type ZendeskToolDefinition } from './create-tool'
import { requireChanges } from '@levibe/mcp-worker/registry'
import { executeSearchWithStandardizedResponse } from '../utils/search-response'
import { MAX_REQUESTS, mapWithLimit, spend, type Budget } from '../utils/request-budget'
import { projectTicketMetrics, readShowMany, readSingleMetricSet } from '../utils/ticket-metrics'
import { ZendeskRequestError } from '../zendesk-client'

export const ticketsTools: ZendeskToolDefinition[] = [
	createTool(
		'list_tickets',
		'read',
		'List tickets in Zendesk',
		{
			...paginationSchema,
			...sortingSchema,
		},
		async (client, params) => {
			return client.listTickets(params)
		},
	),

	createTool(
		'get_ticket',
		'read',
		'Get a specific ticket by ID',
		{
			id: idSchema.describe('Ticket ID'),
		},
		async (client, { id }) => {
			return client.getTicket(id)
		},
	),

	createTool(
		'get_ticket_metrics',
		'read',
		'Get support metrics for up to 100 tickets by ID: status, created and solved times, ' +
			'replies, reopens, first-reply, resolution, requester-wait, agent-wait and on-hold ' +
			'time in minutes (calendar and business), and assignee and group stations. replies ' +
			"counts public agent replies; reopens counts over the ticket's whole life; at most 100 " +
			'ids per call. Returns metrics only, never ticket content.',
		{
			ticket_ids: z
				.array(z.number().int().positive())
				.min(1)
				.max(100)
				.describe('Ticket IDs, 1 to 100'),
		},
		// Metrics ride on the one `show_many` request when Zendesk honours the sideload. Its
		// response shape is undocumented, so any found ticket it leaves without a metric set falls
		// back to the documented per-ticket endpoint, drawing on the same request budget as the
		// Help Center walk: the Free plan allows 50 subrequests and a 100-ticket fallback would blow
		// past it. Ids the budget never reached are named rather than silently dropped.
		async (client, { ticket_ids }) => {
			const ids = [...new Set(ticket_ids)]
			const budget: Budget = { remaining: MAX_REQUESTS, truncated: false }

			spend(budget)
			const { tickets, metricSets } = readShowMany(await client.getTicketsWithMetricSets(...ids))
			const found = ids.filter((id) => tickets[id] !== undefined)

			const sets = { ...metricSets }
			const notFetched: number[] = []
			const uncovered = found.filter((id) => metricSets[id] === undefined)
			const source =
				uncovered.length === 0
					? 'sideload'
					: uncovered.length === found.length
						? 'per_ticket'
						: 'both'

			if (uncovered.length > 0) {
				await mapWithLimit(uncovered, async (id) => {
					if (!spend(budget)) {
						notFetched.push(id)
						return
					}
					try {
						const set = readSingleMetricSet(await client.getTicketMetrics(id))
						if (set) sets[id] = set
					} catch (error) {
						// A ticket deleted or archived between the two calls has no metrics to give;
						// anything else is a real failure and must reach the caller as one.
						if (!(error instanceof ZendeskRequestError && error.status === 404)) throw error
					}
				})
			}

			const reached = found.filter((id) => !notFetched.includes(id))
			const result = reached.flatMap((id) =>
				sets[id] ? [projectTicketMetrics(id, tickets[id], sets[id])] : [],
			)
			const answered = new Set(result.map((metrics) => metrics.ticket_id))
			const sortedNotFetched = found.filter((id) => notFetched.includes(id))

			return {
				source,
				tickets: result,
				missing: ids.filter((id) => !answered.has(id) && !sortedNotFetched.includes(id)),
				...(sortedNotFetched.length > 0 && {
					not_fetched: sortedNotFetched,
					note:
						'The request budget ran out before these tickets were fetched. Call ' +
						'get_ticket_metrics again with the ids in not_fetched.',
				}),
			}
		},
	),

	// The one reshaping either ticket write does: the schema takes the comment as a string,
	// because that is what a model has to hand, and Zendesk wants it wrapped as `{ body }`.
	createTool(
		'create_ticket',
		'write',
		'Create a new ticket',
		createTicketSchema,
		async (client, { comment, ...rest }) => {
			return client.createTicket({ ...rest, comment: { body: comment } })
		},
		'Ticket created successfully!',
	),

	createTool(
		'search_tickets',
		'read',
		'Search specifically for tickets with ticket-focused parameters',
		{
			query: z
				.string()
				.describe('Search query for tickets (e.g., "urgent", "billing issue", "bug")'),
			status: ticketStatusSchema.optional().describe('Filter by ticket status'),
			priority: ticketPrioritySchema.optional().describe('Filter by ticket priority'),
			type: ticketTypeSchema.optional().describe('Filter by ticket type'),
			assignee_id: z.number().optional().describe('Filter by assignee user ID'),
			requester_id: z.number().optional().describe('Filter by requester user ID'),
			group_id: z.number().optional().describe('Filter by group ID'),
			created_after: z
				.string()
				.optional()
				.describe('Filter tickets created after date (ISO format)'),
			created_before: z
				.string()
				.optional()
				.describe('Filter tickets created before date (ISO format)'),
			...sortingSchema,
			...paginationSchema,
		},
		async (client, params) => {
			const { query } = params

			let searchQuery = `type:ticket ${query}`

			if (params.status) searchQuery += ` status:${params.status}`
			if (params.priority) searchQuery += ` priority:${params.priority}`
			if (params.type) searchQuery += ` ticket_type:${params.type}`
			if (params.assignee_id) searchQuery += ` assignee:${params.assignee_id}`
			if (params.requester_id) searchQuery += ` requester:${params.requester_id}`
			if (params.group_id) searchQuery += ` group:${params.group_id}`
			if (params.created_after) searchQuery += ` created>${params.created_after}`
			if (params.created_before) searchQuery += ` created<${params.created_before}`

			return executeSearchWithStandardizedResponse(
				() =>
					client.search(searchQuery, {
						sort_by: params.sort_by,
						sort_order: params.sort_order,
						page: params.page,
						per_page: params.per_page,
					}),
				'ticket',
			)
		},
	),

	createTool(
		'update_ticket',
		'write',
		'Update an existing ticket. Any field left out keeps its current value.',
		{ id: idSchema.describe('Ticket ID to update'), ...updateTicketSchema },
		async (client, { id, ...changes }) => {
			requireChanges('update_ticket', updateTicketSchema, changes)

			const { comment, ...rest } = changes
			return client.updateTicket(
				id,
				comment !== undefined ? { ...rest, comment: { body: comment } } : rest,
			)
		},
		'Ticket updated successfully!',
	),

	createTool(
		'delete_ticket',
		'delete',
		'Delete a ticket',
		{
			id: idSchema.describe('Ticket ID to delete'),
		},
		// The one write with nothing to report: a successful delete comes back empty, so there is
		// no record for a `successMessage` to head. Wording the whole answer as a string is how a
		// handler says something a heading cannot — this one names the id it deleted.
		async (client, { id }) => {
			await client.deleteTicket(id)
			return `Ticket ${id} deleted successfully!`
		},
	),
]
