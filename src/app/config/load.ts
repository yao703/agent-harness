/**
 * Load and validate `$DSH_HOME/config.json`.
 *
 * Validation is deliberately strict: unknown fields, missing fields, and
 * unsupported built-in providers fail before the application mounts a model
 * adapter. The API key is never included in error messages or warnings.
 */

import type { Stats } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { BUILTIN_PROVIDERS } from './types.ts'
import type { AppConfig, BuiltinProvider, ConnectionConfig, ModelConfig } from './types.ts'

const CONFIG_FILE_NAME = 'config.json'

/** Machine-readable failure categories for configuration loading. */
export type ConfigErrorCode =
  | 'CONFIG_NOT_FOUND'
  | 'CONFIG_UNREADABLE'
  | 'CONFIG_INVALID_JSON'
  | 'CONFIG_INVALID'
  | 'CONFIG_UNSUPPORTED_PROVIDER'
  | 'CONFIG_INSECURE_PERMISSIONS'

/** A user-facing configuration failure with a stable category. */
export class ConfigError extends Error {
  readonly code: ConfigErrorCode
  readonly configPath: string

  constructor(code: ConfigErrorCode, message: string, configPath: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ConfigError'
    this.code = code
    this.configPath = configPath
  }
}

/** Non-fatal configuration diagnostics. */
export type ConfigWarningCode =
  | 'CONFIG_INSECURE_PERMISSIONS'
  | 'CONFIG_PERMISSIONS_NOT_ENFORCED'

/** A non-fatal configuration issue. */
export interface ConfigWarning {
  readonly code: ConfigWarningCode
  readonly message: string
  readonly configPath: string
}

/**
 * How to handle a config file whose mode is not exactly `0600`.
 */
export type PermissionPolicy = 'error' | 'warn'

/** Options for {@link loadConfig}. */
export interface LoadConfigOptions {
  readonly configPath?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly permissionPolicy?: PermissionPolicy
  readonly onWarning?: (warning: ConfigWarning) => void
}

/** Result of a successful configuration load. */
export interface LoadedConfig {
  readonly config: AppConfig
  readonly configPath: string
  readonly dshHome: string
  readonly warnings: readonly ConfigWarning[]
}

/**
 * Resolve the Harness home.
 */
export function resolveDshHome(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const configured = env.DSH_HOME?.trim()
  const home = configured !== undefined && configured.length > 0
    ? configured
    : join(homedir(), '.dsh')
  return resolve(expandHome(home))
}

/**
 * Resolve the configuration file path.
 */
export function resolveConfigPath(configPath: string | undefined, dshHome: string): string {
  return configPath === undefined
    ? join(dshHome, CONFIG_FILE_NAME)
    : resolve(expandHome(configPath))
}

/**
 * Read and validate the user configuration.
 */
export async function loadConfig(options: LoadConfigOptions = {}): Promise<LoadedConfig> {
  const dshHome = resolveDshHome(options.env ?? process.env)
  const configPath = resolveConfigPath(options.configPath, dshHome)
  const warnings: ConfigWarning[] = []

  const info = await statConfigFile(configPath)
  if (!info.isFile()) {
    throw new ConfigError(
      'CONFIG_UNREADABLE',
      `Configuration path is not a regular file: ${configPath}`,
      configPath,
    )
  }

  checkPermissions(configPath, info.mode, options, warnings)

  const text = await readConfigText(configPath)
  const config = parseConfig(text, configPath)

  return {
    config,
    configPath,
    dshHome,
    warnings: Object.freeze(warnings),
  }
}

/**
 * Parse and validate configuration text.
 */
export function parseConfig(text: string, configPath: string): AppConfig {
  let value: unknown
  try {
    value = JSON.parse(stripBom(text))
  } catch (error: unknown) {
    throw new ConfigError(
      'CONFIG_INVALID_JSON',
      `Configuration file is not valid JSON: ${configPath}: ${describeJsonError(error)}`,
      configPath,
    )
  }

  return validateConfig(value, configPath)
}

/**
 * Validate a parsed JSON value and freeze the accepted configuration.
 */
export function validateConfig(value: unknown, configPath: string): AppConfig {
  const root = expectRecord(value, 'config', configPath)
  assertKnownKeys(root, ['model', 'connection'], 'config', configPath)

  const model = validateModel(root.model, configPath)
  const connection = validateConnection(root.connection, configPath)

  Object.freeze(model)
  Object.freeze(connection)

  return Object.freeze({ model, connection })
}

function validateModel(value: unknown, configPath: string): ModelConfig {
  const model = expectRecord(value, 'model', configPath)
  assertKnownKeys(model, ['provider', 'name'], 'model', configPath)

  const provider = expectString(model.provider, 'model.provider', configPath)
  if (!isBuiltinProvider(provider)) {
    throw new ConfigError(
      'CONFIG_UNSUPPORTED_PROVIDER',
      `Invalid configuration in ${configPath}: model.provider "${provider}" is not supported. `
        + `Supported providers: ${BUILTIN_PROVIDERS.join(', ')}.`,
      configPath,
    )
  }

  const name = expectString(model.name, 'model.name', configPath)
  return { provider, name }
}

function validateConnection(value: unknown, configPath: string): ConnectionConfig {
  const connection = expectRecord(value, 'connection', configPath)
  assertKnownKeys(connection, ['baseUrl', 'apiKey'], 'connection', configPath)

  const baseUrl = expectString(connection.baseUrl, 'connection.baseUrl', configPath)
  validateBaseUrl(baseUrl, 'connection.baseUrl', configPath)

  const apiKey = expectString(connection.apiKey, 'connection.apiKey', configPath)
  if (/\s/.test(apiKey)) {
    throw invalidConfig(configPath, 'connection.apiKey must not contain whitespace')
  }

  return { baseUrl, apiKey }
}

function validateBaseUrl(value: string, label: string, configPath: string): void {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw invalidConfig(configPath, `${label} must be a valid absolute URL`)
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw invalidConfig(configPath, `${label} must use http or https, got ${url.protocol}`)
  }
}

function assertKnownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
  configPath: string,
): void {
  const allowedSet = new Set(allowed)
  const unknownKeys = Object.keys(value).filter(key => !allowedSet.has(key))
  if (unknownKeys.length === 0) return

  const fieldList = unknownKeys.map(key => `"${key}"`).join(', ')
  const allowedList = allowed.map(key => `"${key}"`).join(', ')
  throw invalidConfig(
    configPath,
    `${label} contains unknown field${unknownKeys.length === 1 ? '' : 's'} ${fieldList}. `
      + `Allowed fields: ${allowedList}.`,
  )
}

function expectRecord(
  value: unknown,
  label: string,
  configPath: string,
): Record<string, unknown> {
  if (value === undefined) {
    throw invalidConfig(configPath, `${label} is required`)
  }
  if (!isRecord(value)) {
    throw invalidConfig(configPath, `${label} must be an object`)
  }
  return value
}

function expectString(value: unknown, label: string, configPath: string): string {
  if (value === undefined) {
    throw invalidConfig(configPath, `${label} is required`)
  }
  if (typeof value !== 'string') {
    throw invalidConfig(configPath, `${label} must be a string`)
  }

  const normalized = value.trim()
  if (normalized.length === 0) {
    throw invalidConfig(configPath, `${label} must not be empty`)
  }
  return normalized
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const BUILTIN_PROVIDER_SET: ReadonlySet<string> = new Set<string>(BUILTIN_PROVIDERS)

function isBuiltinProvider(value: string): value is BuiltinProvider {
  return BUILTIN_PROVIDER_SET.has(value)
}

function invalidConfig(configPath: string, detail: string): ConfigError {
  return new ConfigError(
    'CONFIG_INVALID',
    `Invalid configuration in ${configPath}: ${detail}`,
    configPath,
  )
}

async function statConfigFile(configPath: string): Promise<Stats> {
  try {
    return await stat(configPath)
  } catch (error: unknown) {
    if (isErrno(error, 'ENOENT')) {
      throw new ConfigError(
        'CONFIG_NOT_FOUND',
        missingConfigMessage(configPath),
        configPath,
        { cause: error },
      )
    }
    throw new ConfigError(
      'CONFIG_UNREADABLE',
      `Cannot access configuration file ${configPath}: ${errorMessage(error)}`,
      configPath,
      { cause: error },
    )
  }
}

async function readConfigText(configPath: string): Promise<string> {
  try {
    return await readFile(configPath, 'utf8')
  } catch (error: unknown) {
    throw new ConfigError(
      'CONFIG_UNREADABLE',
      `Failed to read configuration file ${configPath}: ${errorMessage(error)}`,
      configPath,
      { cause: error },
    )
  }
}

function checkPermissions(
  configPath: string,
  mode: number,
  options: LoadConfigOptions,
  warnings: ConfigWarning[],
): void {
  if (process.platform === 'win32') {
    reportWarning(
      {
        code: 'CONFIG_PERMISSIONS_NOT_ENFORCED',
        message: 'File permission checks are not enforced on this platform. '
          + `Ensure ${configPath} is readable only by your user account.`,
        configPath,
      },
      options,
      warnings,
    )
    return
  }

  const permissions = mode & 0o777
  if (permissions === 0o600) return

  const message = `Configuration file ${configPath} must use mode 0600 `
    + `(current: ${formatMode(permissions)}). `
    + `Run "chmod 600 ${configPath}" to restrict it to the current user.`

  if ((options.permissionPolicy ?? 'error') === 'error') {
    throw new ConfigError('CONFIG_INSECURE_PERMISSIONS', message, configPath)
  }

  reportWarning(
    {
      code: 'CONFIG_INSECURE_PERMISSIONS',
      message,
      configPath,
    },
    options,
    warnings,
  )
}

function reportWarning(
  warning: ConfigWarning,
  options: LoadConfigOptions,
  warnings: ConfigWarning[],
): void {
  warnings.push(warning)

  if (options.onWarning !== undefined) {
    options.onWarning(warning)
    return
  }

  process.emitWarning(warning.message, { code: warning.code })
}

function missingConfigMessage(configPath: string): string {
  const lines = [
    `Configuration file not found: ${configPath}`,
    'Create it with model and connection fields, for example:',
    '{',
    '  "model": { "provider": "deepseek", "name": "deepseek-flash" },',
    '  "connection": { "baseUrl": "https://api.deepseek.com", "apiKey": "<your-api-key>" }',
    '}',
  ]

  if (process.platform !== 'win32') {
    lines.push(`Then restrict permissions with: chmod 600 ${configPath}`)
  }

  return lines.join('\n')
}

function describeJsonError(error: unknown): string {
  if (!(error instanceof SyntaxError)) {
    return errorMessage(error)
  }

  const position = /position (\d+)/.exec(error.message)?.[1]
  if (position !== undefined) {
    return `invalid JSON at position ${position}`
  }

  const location = /line (\d+) column (\d+)/.exec(error.message)
  const line = location?.[1]
  const column = location?.[2]
  if (line !== undefined && column !== undefined) {
    return `invalid JSON at line ${line}, column ${column}`
  }

  return 'invalid JSON'
}

function isErrno(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

function expandHome(value: string): string {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return join(homedir(), value.slice(2))
  }
  return value
}

function formatMode(mode: number): string {
  return `0o${(mode & 0o777).toString(8).padStart(3, '0')}`
}