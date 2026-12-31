import {expect, test, describe} from '@jest/globals'
import {mapWithConcurrency} from '../src/concurrency'

const sleep = async (ms: number): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, ms))

describe('mapWithConcurrency', () => {
  test('keeps the order of the items when later items finish first', async () => {
    const finished: number[] = []
    const result = await mapWithConcurrency([60, 30, 1], 3, async ms => {
      await sleep(ms)
      finished.push(ms)
      return ms * 2
    })

    expect(finished).toEqual([1, 30, 60])
    expect(result).toEqual([120, 60, 2])
  })

  test('runs in parallel, but never more than the limit', async () => {
    let running = 0
    let highest = 0
    await mapWithConcurrency(Array.from({length: 12}), 3, async () => {
      running++
      highest = Math.max(highest, running)
      await sleep(5)
      running--
    })

    expect(highest).toBe(3)
  })

  test('stops starting tasks after an error and waits for the running ones', async () => {
    const started: number[] = []
    let cleanedUp = false
    const run = mapWithConcurrency([1, 2, 3, 4], 2, async item => {
      started.push(item)
      if (item === 1) {
        throw new Error('stop')
      }
      await sleep(20)
      cleanedUp = true
    })

    await expect(run).rejects.toThrow('stop')
    expect(started).toEqual([1, 2])
    expect(cleanedUp).toBe(true)
  })

  test('returns an empty list for no items', async () => {
    expect(await mapWithConcurrency([], 5, async item => item)).toEqual([])
  })
})
