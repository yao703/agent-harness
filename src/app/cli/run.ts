/**
 * Top-level CLI flow.
 *
 * This module owns process-facing concerns (streams, exit codes, help output)
 * but leaves mode execution to an injected dispatcher.
 */

import { ConfigError, loadConfig, resolveConfigPath, resolveDshHome } from '../config/load.ts'
import type { ConfigWarning, LoadConfigOptions, LoadedConfig } from '../config/load.ts'
import { CliUsageError, parseArgs } from './args.ts'
import type { Invocation, ParseResult } from './args.ts'
import { CLI_SPEC, renderHelp } from './spec.ts'
import type { CommandId } from './spec.ts'

/** Minimal write-only stream used by the CLI and its tests. */
export interface CliWriter {
  readonly isTTY?: boolean
  write(text: string): boolean
}

/** Process-facing dependencies for {@link runCli}. */
export interface CliIO {
  readonly stdout: CliWriter
  readonly stderr: CliWriter
  readonly env?: Readonly<Record<string, string | undefined>>
}

/** Everything a mode implementation needs after parsing and config loading. */
export interface DispatchContext {
  readonly invocation: Invocation
  readonly loadedConfig: LoadedConfig
  readonly stdout: CliWriter
  readonly stderr: CliWriter
  readonly env: Readonly<Record<string, string | undefined>>
}

/** Mode dispatcher. Returns the process exit code. */
export type Dispatcher = (context: DispatchContext) => Promise<number> | number

const unimplementedDispatcher: Dispatcher = ({ invocation, stderr }) => {
  writeLine(stderr, `${CLI_SPEC.name}: mode "${invocation.mode}" is not implemented yet.`)
  return 1
}

/**
 * Run the CLI.
 *
 * @param argv - arguments after the executable name.
 * @param io - process streams and environment; injectable for tests.
 * @param dispatch - mode dispatcher; replaced when TUI/prompt modes are wired.
 * @returns process exit code: 0 for help/success, 1 for runtime failure,
 * 2 for a usage error.
 */
export async function runCli(
  argv: readonly string[] = process.argv.slice(2),
  io: CliIO = { stdout: process.stdout, stderr: process.stderr, env: process.env },
  dispatch: Dispatcher = unimplementedDispatcher,
): Promise<number> {
  const env: Readonly<Record<string, string | undefined>> = io.env ?? process.env

  let parsed: ParseResult
  try {
    parsed = parseArgs(argv)
  } catch (error: unknown) {
    if (error instanceof CliUsageError) {
      writeLine(io.stderr, `${CLI_SPEC.name}: ${error.message}`)
      writeLine(io.stderr, '')
      printHelp(error.helpTarget, io.stderr, env)
      return 2
    }
    throw error
  }

  if (parsed.kind === 'help') {
    printHelp(parsed.target, io.stdout, env)
    return 0
  }

  const { invocation } = parsed
  const configPath = invocation.configPath
  const onWarning = (warning: ConfigWarning): void => {
    writeLine(io.stderr, `${CLI_SPEC.name}: warning: ${warning.message}`)
  }
  const configOptions: LoadConfigOptions = configPath === undefined
    ? { env, onWarning }
    : { env, configPath, onWarning }
  const hasConnectionOverride = invocation.baseUrl !== undefined
    && invocation.apiKey !== undefined
  const loadOptions: LoadConfigOptions = hasConnectionOverride
    ? { ...configOptions, permissionPolicy: 'warn' }
    : configOptions

  let loadedConfig: LoadedConfig
  try {
    loadedConfig = await loadConfig(loadOptions)
  } catch (error: unknown) {
    if (
      error instanceof ConfigError
      && error.code === 'CONFIG_NOT_FOUND'
      && hasConnectionOverride
    ) {
      loadedConfig = createOverrideLoadedConfig(
        invocation.baseUrl,
        invocation.apiKey,
        configPath,
        env,
      )
    } else if (error instanceof ConfigError) {
      writeLine(io.stderr, `${CLI_SPEC.name}: ${error.message}`)
      return 1
    } else {
      throw error
    }
  }

  try {
    return await dispatch({
      invocation,
      loadedConfig,
      stdout: io.stdout,
      stderr: io.stderr,
      env,
    })
  } catch (error: unknown) {
    writeLine(io.stderr, `${CLI_SPEC.name}: ${formatError(error)}`)
    return 1
  }
}

function printHelp(
  target: CommandId,
  writer: CliWriter,
  env: Readonly<Record<string, string | undefined>>,
): void {
  writer.write(renderHelp(target, { color: supportsColor(writer, env) }))
}

function supportsColor(
  writer: CliWriter,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  return writer.isTTY === true
    && env.NO_COLOR === undefined
    && env.TERM?.toLowerCase() !== 'dumb'
}

function writeLine(writer: CliWriter, text: string): void {
  writer.write(text.endsWith('\n') ? text : `${text}\n`)
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function createOverrideLoadedConfig(
  baseUrl: string,
  apiKey: string,
  configPath: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): LoadedConfig {
  const dshHome = resolveDshHome(env)
  return {
    config: {
      model: { provider: 'deepseek', name: 'deepseek-flash' },
      connection: { baseUrl, apiKey },
    },
    configPath: resolveConfigPath(configPath, dshHome),
    dshHome,
    warnings: Object.freeze([]),
  }
}
