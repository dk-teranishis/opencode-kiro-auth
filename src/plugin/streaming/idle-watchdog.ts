export class StreamIdleError extends Error {
  override readonly name = 'StreamIdleError'
  constructor(readonly idleMs: number) {
    super(`stream stalled: no event for ${idleMs}ms`)
  }
}

export interface IdleWatchdogOptions {
  hardMs: number
  softMs?: number
  onSoft?: (idleMs: number) => void
}

export function idleWatchdogOptions(timeoutMs: number): IdleWatchdogOptions | undefined {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return undefined
  return { hardMs: timeoutMs, softMs: Math.floor(timeoutMs / 2) }
}

export async function* guardStreamIdle<T>(
  source: AsyncIterable<T>,
  { hardMs, softMs, onSoft }: IdleWatchdogOptions
): AsyncGenerator<T> {
  const it = source[Symbol.asyncIterator]()
  try {
    for (;;) {
      const started = Date.now()
      let soft: ReturnType<typeof setTimeout> | undefined
      let hard: ReturnType<typeof setTimeout> | undefined
      const next = it.next()
      let result: IteratorResult<T>
      try {
        if (softMs && onSoft) soft = setTimeout(() => onSoft(Date.now() - started), softMs)
        result =
          hardMs > 0
            ? await Promise.race([
                next,
                new Promise<never>((_, reject) => {
                  hard = setTimeout(() => reject(new StreamIdleError(Date.now() - started)), hardMs)
                })
              ])
            : await next
      } finally {
        clearTimeout(soft)
        clearTimeout(hard)
      }
      if (result.done) return
      yield result.value
    }
  } finally {
    // Waiting for return() would hang if the iterator is still awaiting next().
    try {
      void Promise.resolve(it.return?.()).catch(() => {})
    } catch {}
  }
}
