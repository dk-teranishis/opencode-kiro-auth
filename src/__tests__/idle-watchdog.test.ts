import { expect, mock, test } from 'bun:test'
import { ResponseHandler, TransientStreamError } from '../core/request/response-handler.js'
import {
  guardStreamIdle,
  idleWatchdogOptions,
  StreamIdleError
} from '../plugin/streaming/idle-watchdog.js'

test('stalls quickly and starts closing a stuck iterator without waiting for it', async () => {
  const onSoft = mock(() => {})
  const close = mock(() => new Promise<IteratorResult<never>>(() => {}))
  const source = {
    [Symbol.asyncIterator]: () => ({
      next: () => new Promise<IteratorResult<never>>(() => {}),
      return: close
    })
  }
  const guard = guardStreamIdle(source, { hardMs: 30, softMs: 10, onSoft })
  await expect(guard.next()).rejects.toBeInstanceOf(StreamIdleError)
  expect(onSoft).toHaveBeenCalledTimes(1)
  expect(close).toHaveBeenCalledTimes(1)
  expect(idleWatchdogOptions(0)).toBeUndefined()
})

test('does not count the time between calls from a slow consumer', async () => {
  const source = (async function* () {
    yield 1
    yield 2
  })()
  const guard = guardStreamIdle(source, { hardMs: 20 })
  expect((await guard.next()).value).toBe(1)
  await Bun.sleep(35)
  expect((await guard.next()).value).toBe(2)
  expect((await guard.next()).done).toBe(true)
})

test('makes a stall retryable before output, but ends an already started body and releases it', async () => {
  const close = mock(() => {})
  const handler = new ResponseHandler({ hardMs: 25 })
  const stalled = (withOutput: boolean) => ({
    generateAssistantResponseResponse: (async function* () {
      if (withOutput) yield { assistantResponseEvent: { content: 'Response has already started.' } }
      await new Promise(() => {})
    })()
  })
  await expect(
    handler.handleSdkSuccess(stalled(false), 'model', 'one', true)
  ).rejects.toBeInstanceOf(TransientStreamError)
  const response = await handler.handleSdkSuccess(
    stalled(true),
    'model',
    'two',
    true,
    undefined,
    undefined,
    close
  )
  const reader = response.body!.getReader()
  expect((await reader.read()).done).toBe(false)
  await expect(reader.read()).rejects.toBeInstanceOf(StreamIdleError)
  expect(close).toHaveBeenCalledTimes(1)
})

test('releases a prefetched stream on cancellation without draining it', async () => {
  const close = mock(() => {})
  const handler = new ResponseHandler()
  const response = await handler.handleSdkSuccess(
    {
      generateAssistantResponseResponse: (async function* () {
        yield { assistantResponseEvent: { content: 'The first SDK chunk is ready.' } }
        await new Promise(() => {})
      })()
    },
    'model',
    'cancelled',
    true,
    undefined,
    undefined,
    close
  )
  await response.body!.cancel()
  expect(close).toHaveBeenCalledTimes(1)
})
