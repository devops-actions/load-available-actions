/**
 * Run `task` for every item with at most `limit` running at the same time.
 * The results are in the same order as the items, whatever finishes first.
 * When a task throws, no new tasks are started. The error is thrown after the
 * running tasks are done, so they can still clean up after themselves.
 */
export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  task: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length)
  const errors: unknown[] = []
  let next = 0

  const worker = async (): Promise<void> => {
    while (next < items.length && errors.length === 0) {
      const index = next++
      try {
        results[index] = await task(items[index])
      } catch (error) {
        errors.push(error)
      }
    }
  }

  await Promise.all(
    Array.from({length: Math.min(limit, items.length)}, async () => worker())
  )

  if (errors.length > 0) {
    throw errors[0]
  }
  return results
}
