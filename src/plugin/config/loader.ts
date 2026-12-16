import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import lockfile from 'proper-lockfile'
import * as logger from '../logger'
import { writeAtomicJson } from './atomic-json'
import {
  AccountSelectionStrategySchema,
  DEFAULT_CONFIG,
  KiroConfigSchema,
  ServiceRegionSchema,
  TransportSchema,
  type KiroConfig
} from './schema'

function getConfigDir(): string {
  const platform = process.platform
  if (platform === 'win32') {
    return join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'opencode')
  }
  const xdgConfig = process.env.XDG_CONFIG_HOME || join(homedir(), '.config')
  return join(xdgConfig, 'opencode')
}

export function getUserConfigPath(): string {
  return join(getConfigDir(), 'kiro.json')
}

function ensureUserConfigTemplate(): void {
  let path = getUserConfigPath()
  try {
    mkdirSync(dirname(path), { recursive: true })
    // Resolve an existing symlink so replacement updates the user's file, not the link.
    if (existsSync(path)) path = realpathSync(path)
    const release = lockfile.lockSync(path, { realpath: false })
    try {
      const current: unknown = existsSync(path) ? JSON.parse(readFileSync(path, 'utf-8')) : {}
      if (!current || typeof current !== 'object' || Array.isArray(current)) return
      const missing = Object.entries(DEFAULT_CONFIG).filter(
        ([key]) =>
          key !== 'auth_server_port_start' &&
          key !== 'auth_server_port_range' &&
          !Object.hasOwn(current, key)
      )
      if (missing.length === 0) return
      writeAtomicJson(path, { ...current, ...Object.fromEntries(missing) })
      logger.log(`Added missing defaults to ${path}`, { settings: missing.map(([key]) => key) })
    } finally {
      release()
    }
  } catch (error) {
    // The normal loader reports malformed JSON; a competing startup holds the lock.
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ELOCKED') {
      logger.warn(`Failed to append config defaults at ${path}: ${String(error)}`)
    }
  }
}

export function getProjectConfigPath(directory: string): string {
  return join(directory, '.opencode', 'kiro.json')
}

function loadConfigFile(path: string): Partial<KiroConfig> | null {
  try {
    if (!existsSync(path)) {
      return null
    }

    const content = readFileSync(path, 'utf-8')
    const rawConfig = JSON.parse(content)

    const result = KiroConfigSchema.partial().safeParse(rawConfig)

    if (!result.success) {
      const issues = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join(', ')
      logger.warn(`Config validation error at ${path}: ${issues}`)
      return null
    }

    if (
      Object.hasOwn(rawConfig, 'default_region') &&
      rawConfig.default_region !== result.data.default_region
    ) {
      logger.warn(
        `Config at ${path}: unsupported default_region; using "${result.data.default_region}"`,
        {
          requested: rawConfig.default_region
        }
      )
    }

    return result.data
  } catch (error) {
    if (error instanceof SyntaxError) {
      logger.warn(`Invalid JSON in config file ${path}: ${error.message}`)
    } else {
      logger.warn(`Failed to load config file ${path}: ${String(error)}`)
    }
    return null
  }
}

function mergeConfigs(base: KiroConfig, override: Partial<KiroConfig>): KiroConfig {
  return {
    ...base,
    ...override
  }
}

function parseBooleanEnv(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) {
    return fallback
  }
  if (value === '1' || value === 'true') {
    return true
  }
  if (value === '0' || value === 'false') {
    return false
  }
  return fallback
}

function parseNumberEnv(value: string | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback
  }
  const parsed = Number(value)
  if (isNaN(parsed)) {
    return fallback
  }
  return parsed
}

function applyEnvOverrides(config: KiroConfig): KiroConfig {
  const env = process.env
  const requestedRegion = env.KIRO_DEFAULT_REGION
  const defaultRegion =
    requestedRegion === undefined
      ? config.default_region
      : ServiceRegionSchema.catch('us-east-1').parse(requestedRegion)
  if (requestedRegion !== undefined && requestedRegion !== defaultRegion) {
    logger.warn(
      `KIRO_DEFAULT_REGION="${requestedRegion}" is not a region Kiro serves; using "${defaultRegion}"`
    )
  }

  return {
    ...config,

    account_selection_strategy: env.KIRO_ACCOUNT_SELECTION_STRATEGY
      ? AccountSelectionStrategySchema.catch('lowest-usage').parse(
          env.KIRO_ACCOUNT_SELECTION_STRATEGY
        )
      : config.account_selection_strategy,

    default_region: defaultRegion,

    rate_limit_retry_delay_ms: parseNumberEnv(
      env.KIRO_RATE_LIMIT_RETRY_DELAY_MS,
      config.rate_limit_retry_delay_ms
    ),

    rate_limit_max_retries: parseNumberEnv(
      env.KIRO_RATE_LIMIT_MAX_RETRIES,
      config.rate_limit_max_retries
    ),

    max_request_iterations: parseNumberEnv(
      env.KIRO_MAX_REQUEST_ITERATIONS,
      config.max_request_iterations
    ),

    request_timeout_ms: parseNumberEnv(env.KIRO_REQUEST_TIMEOUT_MS, config.request_timeout_ms),

    token_expiry_buffer_ms: parseNumberEnv(
      env.KIRO_TOKEN_EXPIRY_BUFFER_MS,
      config.token_expiry_buffer_ms
    ),

    usage_sync_max_retries: parseNumberEnv(
      env.KIRO_USAGE_SYNC_MAX_RETRIES,
      config.usage_sync_max_retries
    ),

    auth_server_port_start: parseNumberEnv(
      env.KIRO_AUTH_SERVER_PORT_START,
      config.auth_server_port_start
    ),

    auth_server_port_range: parseNumberEnv(
      env.KIRO_AUTH_SERVER_PORT_RANGE,
      config.auth_server_port_range
    ),

    usage_tracking_enabled: parseBooleanEnv(
      env.KIRO_USAGE_TRACKING_ENABLED,
      config.usage_tracking_enabled
    ),

    show_usage_in_model_name: parseBooleanEnv(
      env.KIRO_SHOW_USAGE_IN_MODEL_NAME,
      config.show_usage_in_model_name
    ),
    trace: parseBooleanEnv(env.KIRO_TRACE, config.trace),

    enable_log_api_request: parseBooleanEnv(
      env.KIRO_ENABLE_LOG_API_REQUEST,
      config.enable_log_api_request
    ),

    transport: env.KIRO_TRANSPORT
      ? TransportSchema.catch('acp').parse(env.KIRO_TRANSPORT)
      : config.transport,

    acp_agent: env.KIRO_ACP_AGENT || config.acp_agent,
    acp_mcp_timeout_minutes: parseNumberEnv(
      env.KIRO_ACP_MCP_TIMEOUT_MINUTES,
      config.acp_mcp_timeout_minutes
    ),
    acp_model_discovery_timeout_ms: parseNumberEnv(
      env.KIRO_ACP_MODEL_DISCOVERY_TIMEOUT_MS,
      config.acp_model_discovery_timeout_ms
    ),
    acp_stall_after_ms: parseNumberEnv(env.KIRO_ACP_STALL_AFTER_MS, config.acp_stall_after_ms),
    acp_stall_live:
      env.KIRO_ACP_STALL_LIVE === 'reasoning' || env.KIRO_ACP_STALL_LIVE === 'off'
        ? env.KIRO_ACP_STALL_LIVE
        : config.acp_stall_live
  }
}

export function loadConfig(directory: string): KiroConfig {
  ensureUserConfigTemplate()
  let config: KiroConfig = { ...DEFAULT_CONFIG }

  const userConfigPath = getUserConfigPath()
  const userConfig = loadConfigFile(userConfigPath)
  if (userConfig) {
    config = mergeConfigs(config, userConfig)
  }

  const projectConfigPath = getProjectConfigPath(directory)
  const projectConfig = loadConfigFile(projectConfigPath)
  if (projectConfig) {
    config = mergeConfigs(config, projectConfig)
  }

  config = applyEnvOverrides(config)

  return config
}

export function configExists(path: string): boolean {
  return existsSync(path)
}

export function getDefaultLogsDir(): string {
  return join(getConfigDir(), 'kiro-logs')
}
