import { describe, expect, it } from 'vitest'
import { mapWithLimit } from './request-budget'

describe('mapWithLimit', () => {
	it('answers in input order however the tasks finish', async () => {
		const delays = [30, 0, 20, 10, 0, 5, 15]
		const result = await mapWithLimit(delays, async (ms) => {
			await new Promise((resolve) => setTimeout(resolve, ms))
			return ms
		})

		expect(result).toEqual(delays)
	})

	it('claims no further item once a task throws', async () => {
		const started: number[] = []
		const items = Array.from({ length: 20 }, (_, i) => i)

		await expect(
			mapWithLimit(items, async (item) => {
				started.push(item)
				await Promise.resolve()
				if (item === 0) throw new Error('boom')
				return item
			}),
		).rejects.toThrow('boom')

		// The first five start together; the four that succeed see the failure before claiming more.
		expect(started).toEqual([0, 1, 2, 3, 4])
	})
})
