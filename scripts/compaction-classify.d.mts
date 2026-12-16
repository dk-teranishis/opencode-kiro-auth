export interface CompactionObservation {
  status: 'running' | 'completed' | 'failed'
  reason?: 'auto' | 'manual'
  hasRequiredSections?: true
  model?: {
    providerID?: string
    id?: string
  }
  tokens?: Record<'input' | 'output' | 'reasoning' | 'cache', number>
  error?: {
    type?: string
    status?: number
  }
  templateMismatch?: boolean
}

export function classifyCompactionMessage(message: unknown): CompactionObservation | undefined
