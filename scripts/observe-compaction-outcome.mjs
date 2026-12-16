#!/usr/bin/env node

import { appendFileSync, chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { spawnSync } from 'node:child_process'
import { classifyCompactionMessage } from './compaction-classify.mjs'

const DEFAULT_POLL_MS = 1000
const MAX_WAIT_MS = 300000

function usage() {
  return `Usage: node scripts/observe-compaction-outcome.mjs --session <session-id> [options]

Reads OpenCode compaction message metadata only. It never writes prompt, summary,
recent-context, response, session ID, or raw error-message text.

Options:
  --out <path>       Append a metadata-only JSONL record (created with mode 0600)
  --server <url>     Pass an explicit OpenCode server URL to \`opencode api\`
  --wait-ms <n>      Poll until terminal status for up to n milliseconds (0-300000)
  --poll-ms <n>      Poll interval in milliseconds (minimum 100; default 1000)
`
}

function parseInteger(value, flag, minimum, maximum) {
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`invalid ${flag}`)
  }
  return parsed
}

function parseArgs(argv) {
  const args = { waitMs: 0, pollMs: DEFAULT_POLL_MS }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    if (flag === '--help' || flag === '-h') return { help: true }
    const value = argv[index + 1]
    if (typeof value !== 'string') throw new Error(`missing value for ${flag}`)
    if (flag === '--session') args.sessionID = value
    else if (flag === '--out') args.out = value
    else if (flag === '--server') args.server = value
    else if (flag === '--wait-ms') args.waitMs = parseInteger(value, flag, 0, MAX_WAIT_MS)
    else if (flag === '--poll-ms') args.pollMs = parseInteger(value, flag, 100, MAX_WAIT_MS)
    else throw new Error(`unknown option ${flag}`)
    index += 1
  }
  if (typeof args.sessionID !== 'string' || args.sessionID.length === 0) {
    throw new Error('--session is required')
  }
  return args
}

function messagesFromResponse(value) {
  if (Array.isArray(value)) return value
  if (typeof value !== 'object' || value === null) return []
  const record = value
  if (Array.isArray(record.data)) return record.data
  return messagesFromResponse(record.data)
}

function listCompactionMessages(args) {
  const commandArgs = [
    'api',
    'session.message.list',
    '--param',
    `sessionID=${args.sessionID}`,
    '--param',
    'type=compaction',
    '--param',
    'limit=20',
    '--param',
    'order=desc'
  ]
  if (args.server !== undefined) commandArgs.push('--server', args.server)

  const result = spawnSync('opencode', commandArgs, {
    encoding: 'utf8',
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  if (result.status !== 0) throw new Error('OpenCode API query failed')

  try {
    return messagesFromResponse(JSON.parse(result.stdout))
      .filter((message) => typeof message === 'object' && message !== null && message.type === 'compaction')
  } catch {
    throw new Error('OpenCode API returned an invalid response')
  }
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

function appendObservation(path, observation) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  appendFileSync(path, `${JSON.stringify(observation)}\n`, { encoding: 'utf8', mode: 0o600 })
  chmodSync(path, 0o600)
}

async function observe(args) {
  const startedAt = Date.now()
  let polls = 0
  let latest

  do {
    const messages = listCompactionMessages(args)
    latest = messages[0]
    polls += 1
    const classification = classifyCompactionMessage(latest)
    if (classification?.status === 'completed' || classification?.status === 'failed') break
    if (Date.now() - startedAt >= args.waitMs) break
    await sleep(args.pollMs)
  } while (true)

  const classification = classifyCompactionMessage(latest)
  return {
    schema: 'kiro-compaction-observation/v1',
    observedAt: new Date().toISOString(),
    pollCount: polls,
    waitMs: args.waitMs,
    result: classification ?? { status: 'not-found' }
  }
}

try {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    process.stdout.write(usage())
  } else {
    const observation = await observe(args)
    if (args.out !== undefined) appendObservation(args.out, observation)
    process.stdout.write(`${JSON.stringify(observation)}\n`)
  }
} catch (error) {
  const errorClass = error instanceof Error && error.message.startsWith('invalid') ? 'invalid-argument' : 'observer-error'
  process.stderr.write(`${JSON.stringify({ schema: 'kiro-compaction-observation/v1', error: errorClass })}\n`)
  process.exitCode = 1
}
