import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DEFAULT_CONFIG, getUserConfigPath, loadConfig } from '../plugin/config'
import { writeAtomicJson } from '../plugin/config/atomic-json'

function inConfigDir(check: (root: string) => void): void {
  const envKey = process.platform === 'win32' ? 'APPDATA' : 'XDG_CONFIG_HOME'
  const previous = process.env[envKey]
  mkdirSync('.agent/tmp', { recursive: true })
  const root = mkdtempSync('.agent/tmp/config-append-')
  process.env[envKey] = root
  try {
    check(root)
  } finally {
    if (previous === undefined) delete process.env[envKey]
    else process.env[envKey] = previous
    rmSync(root, { recursive: true, force: true })
  }
}

test('appends active defaults once without changing existing or unknown values', () => {
  inConfigDir((root) => {
    const path = getUserConfigPath()
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify({ auto_sync_kiro_cli: false, unknown: { keep: true } }))
    expect(loadConfig(root).auto_sync_kiro_cli).toBe(false)
    const first = readFileSync(path, 'utf-8')
    expect(JSON.parse(first)).toMatchObject({
      auto_sync_kiro_cli: false,
      unknown: { keep: true },
      trace: DEFAULT_CONFIG.trace,
      show_usage_in_model_name: DEFAULT_CONFIG.show_usage_in_model_name
    })
    expect(JSON.parse(first)).not.toHaveProperty('auth_server_port_start')
    loadConfig(root)
    expect(readFileSync(path, 'utf-8')).toBe(first)
    expect(readdirSync(dirname(path)).filter((name) => name.startsWith('kiro.json'))).toEqual([
      'kiro.json'
    ])
  })
})

test('leaves malformed JSON untouched', () => {
  inConfigDir((root) => {
    const path = getUserConfigPath()
    mkdirSync(dirname(path), { recursive: true })
    const broken = '{"unknown":'
    writeFileSync(path, broken)
    expect(loadConfig(root).show_usage_in_model_name).toBe(true)
    expect(readFileSync(path, 'utf-8')).toBe(broken)
  })
})

test('atomic JSON replaces a target and removes only its own temp on failure', () => {
  inConfigDir((root) => {
    const path = join(root, 'kiro-usage.json')
    writeAtomicJson(path, { version: 1 })
    writeAtomicJson(path, { version: 2 })
    expect(JSON.parse(readFileSync(path, 'utf-8'))).toEqual({ version: 2 })
    const blocked = join(root, 'blocked')
    mkdirSync(blocked)
    writeFileSync(join(blocked, 'keep'), 'original')
    expect(() => writeAtomicJson(blocked, {})).toThrow()
    expect(readdirSync(root).sort()).toEqual(['blocked', 'kiro-usage.json'])
    expect(readFileSync(join(blocked, 'keep'), 'utf-8')).toBe('original')
  })
})
