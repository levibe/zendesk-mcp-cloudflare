import { z } from 'zod'
import type { ArticleTranslationUpdatePayload } from '../types/zendesk'
import {
	paginationSchema,
	sortingSchema,
	idSchema,
	createArticleSchema,
	updateArticleSchema,
} from '../types/zendesk'
import { createTool, type ZendeskToolDefinition } from './create-tool'
import { requireChanges } from '@levibe/mcp-worker/registry'
import { executeSearchWithStandardizedResponse } from '../utils/search-response'
import { isRecord } from '../utils/narrow'
import { collectVotes, parseIsoInstant } from '../utils/article-votes'
import { MAX_REQUESTS, mapWithLimit, newBudget, spend, type Budget } from '../utils/request-budget'

/**
 * A category, section or article as `get_help_center_hierarchy` uses it. That tool is the
 * only one here that reads into a response body rather than handing it straight to
 * JSON.stringify, so it is the only one that has to say what it expects back. All it needs
 * is the `id` to fetch the level below; everything else rides along to the caller untouched.
 */
interface HelpCenterEntity {
	id: number
	[key: string]: unknown
}

const isHelpCenterEntity = (value: unknown): value is HelpCenterEntity =>
	isRecord(value) && typeof value.id === 'number'

/**
 * Reads the entities stored under `key` out of a response body. Both shapes Zendesk uses are
 * accepted, because `getCategory` answers with a single `{ category: {...} }` where
 * `listCategories` answers with `{ categories: [...] }`. Entries without a numeric `id` are
 * dropped, since the hierarchy cannot fetch their children anyway — that keeps the `|| []`
 * this file relied on before the client started returning `unknown`.
 */
const readEntities = (response: unknown, key: string): HelpCenterEntity[] => {
	if (!isRecord(response)) return []

	const value = response[key]
	if (Array.isArray(value)) return value.filter(isHelpCenterEntity)
	return isHelpCenterEntity(value) ? [value] : []
}

/** A category with whatever sections the walk found beneath it. */
type CategoryNode = HelpCenterEntity & { sections: HelpCenterEntity[] }

/**
 * Zendesk's maximum page size, and the reason `get_help_center_hierarchy` asks for a size at
 * all. The default is 30 per page, and the walk used to send no pagination whatsoever — so on
 * any Help Center bigger than that it read page one at each level and then reported those
 * lengths as totals, with nothing in the answer to say they were not.
 */
const PAGE_SIZE = 100

/**
 * How many pages of a single list the walk will read. Five at 100 apiece is 500 categories, or
 * 500 sections under one category, which is well past the point where handing the lot to a
 * model is any use.
 */
const MAX_PAGES_PER_LIST = 5

/**
 * Zendesk sets `next_page` to the URL of the page after this one, and to `null` on the last.
 * That field is the only thing that can tell the walk it is holding part of a list, so it is
 * where `truncated` ultimately comes from.
 *
 * Three answers rather than two, because "there is no next page" and "I cannot tell whether
 * there is one" are different facts and only one of them earns a complete result. A field that
 * is present but not a URL we could follow — a number, an object, an empty string — is the
 * second. Zendesk does not send that today, so this is about what the walk is entitled to
 * claim rather than a shape anyone has seen: the whole point of this tool reporting truncation
 * is that it stops asserting completeness it did not establish, and reading an unusable value
 * as `null` would put one such assertion back.
 *
 * An absent `next_page` is `'last'` rather than `'unreadable'`, which is deliberate and pinned
 * by a test. This only ever sees a response from a list endpoint — the single `getCategory` is
 * fetched outside `collectPages` — and a list that fits on one page is entitled to omit it.
 */
type PageCursor = 'more' | 'last' | 'unreadable'

const nextPageOf = (response: Record<string, unknown>): PageCursor => {
	if (response.next_page === null || response.next_page === undefined) {
		return 'last'
	}

	if (typeof response.next_page === 'string') {
		return response.next_page.length > 0 ? 'more' : 'unreadable'
	}

	return 'unreadable'
}

/**
 * Reads a paged list under `key` until Zendesk says there is no more, or until one of the three
 * things that cut a walk short happens: the page limit, the budget running out, or a body it
 * cannot read. All three of those mark the walk truncated; only the first case is complete.
 */
const collectPages = async (
	budget: Budget,
	key: string,
	fetchPage: (page: number) => Promise<unknown>,
): Promise<HelpCenterEntity[]> => {
	const entities: HelpCenterEntity[] = []

	for (let page = 1; page <= MAX_PAGES_PER_LIST; page += 1) {
		if (!spend(budget)) return entities

		const response = await fetchPage(page)
		entities.push(...readEntities(response, key))

		// A body earns "I cannot tell" two ways before its cursor is worth consulting: it is not
		// an object at all, or it is one that does not carry the key this walk asked for. Neither
		// is an empty list, which arrives as `{ categories: [], next_page: null }` with the key
		// present — so this cannot turn an empty Help Center into a truncated one.
		//
		// `{ success: true }` is the shape to know about. `request` substitutes it for any 200
		// whose content type is not JSON, so without this a non-JSON answer would be read as a
		// list of nothing and reported as a complete, empty Help Center — which is the assertion
		// this whole tool was changed to stop making.
		if (!isRecord(response) || !(key in response)) {
			budget.truncated = true
			return entities
		}

		const cursor = nextPageOf(response)
		if (cursor === 'last') return entities
		if (cursor === 'unreadable') {
			budget.truncated = true
			return entities
		}
	}

	budget.truncated = true
	return entities
}

/**
 * What the response says when it is handing back part of the Help Center rather than all of it.
 *
 * Worded around the fact rather than the cause, because the note cannot tell which cause fired
 * without the budget carrying a reason it does not carry. It has to stay true of all of them:
 * an unreadable page truncates after a single request, so a note naming only the two limits
 * would tell that caller it had reached a forty-request ceiling it never came near.
 *
 * The third clause covers two shapes rather than one, and keeping them together is deliberate.
 * A body with no list in it and a marker that cannot be followed are different failures — the
 * first is a response the walk could not find its list in at all, the second a list it read and
 * then lost its place in — but they are one fact to a caller. Naming only the marker would tell
 * a model its cursor was bad when the body had simply not been JSON.
 *
 * The remedy has to be conditional. Asking for a smaller slice answers the two limits and does
 * nothing for a page that could not be read: a narrower walk reads the same page and stops in
 * the same place, so a model told to narrow would keep narrowing forever.
 */
const TRUNCATION_NOTE =
	'This result is incomplete, so every count here describes only what came back rather than ' +
	'what exists, and categories, sections or articles are missing. A walk stops early for one ' +
	`of three reasons: it reached its ceiling of ${MAX_REQUESTS} requests, one list ran past ` +
	`${MAX_PAGES_PER_LIST} pages, or a page came back in a shape it could not read — a body ` +
	'with no list in it, or a marker it could not follow. The first two are answered by asking ' +
	'for a smaller slice — pass category_id to walk a single category, or leave include_articles ' +
	'unset so the walk does not spend its requests on articles. The third is not: a narrower ' +
	'walk reads the same page and stops in the same place, so retry rather than narrow.'

/**
 * Which translation `update_article` edits, read off the article rather than asked of the
 * caller. The update shape deliberately takes no locale — which language an article is in is
 * set once, at creation — so a content edit aims at the translation the article was written
 * in. The throw fires before anything has been written: the lookup is the first step of a
 * content change, so a refusal here leaves the article exactly as it was.
 */
const sourceLocaleOf = (articleResponse: unknown): string => {
	const article = isRecord(articleResponse) ? articleResponse.article : undefined

	if (isRecord(article) && typeof article.source_locale === 'string') {
		return article.source_locale
	}

	throw new Error(
		"update_article could not read the article's source locale from Zendesk's response, so nothing was changed.",
	)
}

const isoInstantSchema = z
	.string()
	.refine((text) => parseIsoInstant(text) !== undefined, 'Must be an ISO 8601 date or date-time')

export const helpCenterTools: ZendeskToolDefinition[] = [
	createTool(
		'list_articles',
		'read',
		'List Help Center articles',
		{
			...paginationSchema,
			...sortingSchema,
		},
		async (client, params) => {
			return client.listArticles(params)
		},
	),

	createTool(
		'get_article',
		'read',
		'Get a specific Help Center article by ID',
		{ id: idSchema.describe('Article ID') },
		async (client, { id }) => {
			return client.getArticle(id)
		},
	),

	createTool(
		'get_article_votes',
		'read',
		'Count the up and down votes on a Help Center article, optionally within a window. ' +
			'since is inclusive and until is exclusive (ISO 8601 date or date-time). A vote counts ' +
			'at its last change, so a flipped vote counts once, as it stands now. Returns counts ' +
			'and first and last vote times only, never who voted. When truncated is true the counts ' +
			'are partial.',
		{
			article_id: idSchema.describe('Article ID'),
			since: isoInstantSchema.optional().describe('Window start, inclusive (ISO 8601)'),
			until: isoInstantSchema.optional().describe('Window end, exclusive (ISO 8601)'),
		},
		async (client, { article_id, since, until }) => {
			const budget = newBudget()
			const instant = (text?: string) => (text === undefined ? undefined : parseIsoInstant(text))
			const tally = await collectVotes(
				budget,
				{ since: instant(since), until: instant(until) },
				(params) => client.listArticleVotes(article_id, params),
			)

			return {
				article_id,
				since: since ?? null,
				until: until ?? null,
				up: tally.up,
				down: tally.down,
				total: tally.up + tally.down,
				first_vote_at: tally.first_vote_at,
				last_vote_at: tally.last_vote_at,
				truncated: budget.truncated,
			}
		},
	),

	createTool(
		'search_articles',
		'read',
		'Search knowledge base articles and help content',
		{
			query: z.string().describe('Search query for articles (e.g., "password reset", "billing")'),
			...paginationSchema,
		},
		async (client, params) => {
			const { query, ...searchParams } = params
			return executeSearchWithStandardizedResponse(
				() => client.searchArticles({ query, ...searchParams }),
				'article',
			)
		},
	),

	createTool(
		'list_categories',
		'read',
		'List Help Center categories to understand content hierarchy',
		{
			...paginationSchema,
			...sortingSchema,
		},
		async (client, params) => {
			return client.listCategories(params)
		},
	),

	createTool(
		'get_category',
		'read',
		'Get a specific Help Center category by ID',
		{ id: idSchema.describe('Category ID') },
		async (client, { id }) => {
			return client.getCategory(id)
		},
	),

	createTool(
		'search_categories',
		'read',
		'Search Help Center categories to explore content organization',
		{
			query: z.string().describe('Search query for categories (e.g., "billing", "technical")'),
			...paginationSchema,
		},
		async (client, params) => {
			return executeSearchWithStandardizedResponse(
				() =>
					client.search(`type:topic ${params.query}`, {
						page: params.page,
						per_page: params.per_page,
					}),
				'category',
			)
		},
	),

	createTool(
		'list_sections',
		'read',
		'List Help Center sections (optionally filtered by category)',
		{
			category_id: z.number().optional().describe('Filter sections by category ID'),
			...paginationSchema,
			...sortingSchema,
		},
		async (client, params) => {
			if (params.category_id) {
				const { category_id, ...otherParams } = params
				return client.listSectionsByCategory(category_id, otherParams)
			}
			return client.listSections(params)
		},
	),

	createTool(
		'get_section',
		'read',
		'Get a specific Help Center section by ID',
		{ id: idSchema.describe('Section ID') },
		async (client, { id }) => {
			return client.getSection(id)
		},
	),

	createTool(
		'search_sections',
		'read',
		'Search Help Center sections to find specific content areas',
		{
			query: z
				.string()
				.describe('Search query for sections (e.g., "getting started", "troubleshooting")'),
			category_id: z.number().optional().describe('Limit search to specific category'),
			...paginationSchema,
		},
		async (client, params) => {
			let searchQuery = `type:topic ${params.query}`
			if (params.category_id) {
				searchQuery += ` category:${params.category_id}`
			}

			return executeSearchWithStandardizedResponse(
				() =>
					client.search(searchQuery, {
						page: params.page,
						per_page: params.per_page,
					}),
				'section',
			)
		},
	),

	createTool(
		'get_help_center_hierarchy',
		'read',
		'Get the Help Center content hierarchy (categories > sections > articles). The walk is ' +
			'bounded, so a large Help Center comes back partial with truncated set to true — pass ' +
			'category_id to narrow it.',
		{
			include_articles: z
				.boolean()
				.optional()
				.describe('Include articles in the hierarchy (default: false)'),
			category_id: z.number().optional().describe('Limit to specific category'),
		},
		// There is no try/catch in here, and that is the point. `registerTools` wraps every handler
		// in `withErrorHandling`, which is the only thing that can put `isError` on a response — so
		// a handler that catches and resolves reports a failed walk to the model as a successful
		// call, which is the failure #28 took out of every write tool. The catch that used to sit
		// here made that worse by returning the caught value as `details`, and
		// `JSON.stringify(new Error('boom'))` is `{}`, so the detail it existed to surface was
		// empty every single time. Let it throw.
		// With `include_articles` the fan-out is 1 + C + (C x S) requests, which on a real Help
		// Center is what the shared request budget exists to bound.
		async (client, params) => {
			const budget = newBudget()

			let categories: HelpCenterEntity[]
			if (params.category_id === undefined) {
				categories = await collectPages(budget, 'categories', (page) =>
					client.listCategories({ per_page: PAGE_SIZE, page }),
				)
			} else {
				// One named category. A single fetch has no pages beneath it, so this is the one
				// request spent outside `collectPages`. The budget is untouched at this point, so it
				// cannot come back empty.
				spend(budget)
				categories = readEntities(await client.getCategory(params.category_id), 'category')
			}

			const walked = await mapWithLimit(categories, async (category) => ({
				category,
				sections: await collectPages(budget, 'sections', (page) =>
					client.listSectionsByCategory(category.id, { per_page: PAGE_SIZE, page }),
				),
			}))

			let hierarchy: CategoryNode[]
			let articlesReturned: number | undefined

			if (params.include_articles) {
				// Every section from every category as one flat pass. Nesting a bounded map inside
				// another would put MAX_IN_FLIGHT squared requests in flight, which is the bound
				// quietly not holding.
				const sections = walked.flatMap((entry) => entry.sections)
				const sectionsWithArticles = await mapWithLimit(sections, async (section) => ({
					...section,
					articles: await collectPages(budget, 'articles', (page) =>
						client.listArticlesBySection(section.id, { per_page: PAGE_SIZE, page }),
					),
				}))

				articlesReturned = sectionsWithArticles.reduce(
					(sum, section) => sum + section.articles.length,
					0,
				)

				// `mapWithLimit` answers in input order, and that is what lets one flat result be cut
				// back into the categories its sections came from.
				let cursor = 0
				hierarchy = walked.map(({ category, sections: own }) => {
					const slice = sectionsWithArticles.slice(cursor, cursor + own.length)
					cursor += own.length
					return { ...category, sections: slice }
				})
			} else {
				hierarchy = walked.map(({ category, sections }) => ({ ...category, sections }))
			}

			return {
				// `truncated` heads the record rather than trailing it. The hierarchy below can run to
				// thousands of lines, and a flag underneath that is a flag nobody reads. It is present
				// on a complete walk too, so `false` is something the caller sees rather than infers
				// from an absence.
				truncated: budget.truncated,
				...(budget.truncated && { truncation_note: TRUNCATION_NOTE }),
				// Named for what they are. These count what the walk brought back, which is the same
				// as the totals only when `truncated` is false — calling them totals is how the old
				// walk turned reading page one into a confident claim about the whole Help Center.
				categories_returned: hierarchy.length,
				sections_returned: hierarchy.reduce((sum, category) => sum + category.sections.length, 0),
				...(articlesReturned !== undefined && { articles_returned: articlesReturned }),
				hierarchy,
			}
		},
	),

	createTool(
		'list_articles_by_section',
		'read',
		'List articles within a specific Help Center section',
		{
			section_id: idSchema.describe('Section ID'),
			...paginationSchema,
			...sortingSchema,
		},
		async (client, params) => {
			const { section_id, ...otherParams } = params
			return client.listArticlesBySection(section_id, otherParams)
		},
	),

	// The two writes, withheld while the helpCenter ceiling ships at `read`, so no client is
	// offered them yet. An article is the only thing these tools can build that a customer
	// reads directly rather than an agent. `create_article` declares `stage` because it forces
	// the draft flag, and a draft is invisible to end users; `update_article` declares `write`
	// because its target may be an article a human has published, whose body customers are
	// reading. Neither tool can publish — see `createArticleSchema` for the rest of that
	// argument.
	createTool(
		'create_article',
		'stage',
		'Create a Help Center article inside a section. It is created as a draft, so no customer can see it until a human publishes it from the Zendesk UI.',
		{
			section_id: idSchema.describe('ID of the section to create the article in'),
			...createArticleSchema,
		},
		async (client, { section_id, ...article }) => {
			return client.createArticle({ ...article, draft: true }, section_id)
		},
		'Article created successfully, as a draft. No customer can see it until someone publishes it in the Zendesk UI.',
	),

	createTool(
		'update_article',
		'write',
		"Update a Help Center article's content. Title and body edits apply to the article's source-language translation. Any field left out keeps its current value. This cannot publish a draft, and cannot change who is allowed to see the article.",
		{ id: idSchema.describe('Article ID to update'), ...updateArticleSchema },
		async (client, { id, ...changes }) => {
			requireChanges('update_article', updateArticleSchema, changes)

			// Zendesk keeps what an article says on its translation and where it sits on the
			// article record, and the article endpoint silently ignores content fields rather
			// than refusing them — so the routing here is correctness, not taste. Content goes
			// first because its locale lookup is the step that can fail, and failing before any
			// write leaves nothing half-applied. A mixed update that fails on its second request
			// leaves the first standing; re-sending the same update converges.
			const { title, body, ...metadata } = changes
			const content: ArticleTranslationUpdatePayload = {}
			if (title !== undefined) content.title = title
			if (body !== undefined) content.body = body

			let result: unknown
			if (Object.keys(content).length > 0) {
				const locale = sourceLocaleOf(await client.getArticle(id))
				result = await client.updateArticleTranslation(id, locale, content)
			}
			if (Object.keys(metadata).length > 0) {
				result = await client.updateArticle(id, metadata)
			}
			return result
		},
		'Article updated successfully!',
	),
]
