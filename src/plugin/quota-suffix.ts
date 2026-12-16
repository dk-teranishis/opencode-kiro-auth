import type { QuotaReading } from './storage/usage-store'
import type { ManagedAccount } from './types'
import { summarizeUsage } from './usage'

export function quotaSuffix(
  accounts: readonly ManagedAccount[],
  quotas?: ReadonlyMap<string, QuotaReading>
): string {
  for (const account of accounts) {
    const quota = quotas?.get(account.id)
    const used = quota?.used ?? account.usedCount ?? 0
    const limit = quota?.limit ?? account.limitCount ?? 0
    if (limit > 0) return ` · ${summarizeUsage(used, limit).pct}%`
  }
  return ''
}
