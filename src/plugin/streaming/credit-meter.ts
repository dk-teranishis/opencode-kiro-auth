import { usageNumber } from '../usage'

export function createCreditMeter(onFinish: (credits: number) => void) {
  let credits = 0
  let finished = false
  return {
    async *observe<T extends { meteringEvent?: { usage?: number } }>(events: AsyncIterable<T>) {
      for await (const event of events) {
        if (!finished) credits += usageNumber(event.meteringEvent?.usage) ?? 0
        yield event
      }
    },
    finish() {
      if (finished) return
      finished = true
      onFinish(credits)
    }
  }
}
