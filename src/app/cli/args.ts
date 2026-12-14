/**
 * Hand-written CLI argument parser.
 *
 * Command and option tokens are resolved through `CLI_SPEC`; no option name is
 * hard-coded here. Everything following the `prompt` command is preserved
 * verbatim as the task text. The parser performs no I/O and never exits, so it
 * can be tested directly.
 */

import { CLI_SPEC } from './spec.ts'
import type { CommandId, CommandSpec, OptionSpec } from './spec.ts'

/** Per-run provider connection overrides supplied on the command line. */
export interface ConnectionOverride {
  /** Base URL that replaces the configured provider endpoint. */
  readonly baseUrl?: string
  /** API key that replaces the configured provider credential. */
  readonly apiKey?: string
}

/** Interactive terminal mode. */
export interface TuiInvocation extends ConnectionOverride {
  readonly mode: 'tui'
  readonly configPath?: string
}

/** One-shot prompt mode. */
export interface PromptInvocation extends ConnectionOverride {
  readonly mode: 'prompt'
  readonly prompt: string
  readonly configPath?: string
}

/** A successfully parsed run request. */
export type Invocation = TuiInvocation | PromptInvocation

/** A request to print help instead of running. */
export interface HelpRequest {
  readonly kind: 'help'
  readonly target: CommandId
}

/** Result of parsing argv. */
export type ParseResult =
  | { readonly kind: 'invocation'; readonly invocation: Invocation }
  | HelpRequest

/** A recoverable command-line usage failure. */
export class CliUsageError extends Error {
  /** Help page that best explains the failure. */
  readonly helpTarget: CommandId

  constructor(message: string, helpTarget: CommandId) {
    super(message)
    this.name = 'CliUsageError'
    this.helpTarget = helpTarget
  }
}

/**
 * Parse command-line arguments.
 *
 * @param argv - arguments after the executable name, usually
 * `process.argv.slice(2)`.
 * @returns either a run invocation or a help request.
 * @throws {CliUsageError} when the arguments are malformed.
 */
export function parseArgs(argv: readonly string[]): ParseResult {
  const state: ParseState = {
    command: 'root',
    commandResolved: false,
    configPath: undefined,
    baseUrl: undefined,
    apiKey: undefined,
    prompt: undefined,
    optionsEnded: false,
  }

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === undefined) continue

    // Everything after `prompt` is task text: never parse it as an option and
    // never reject extra tokens. Quotes, newlines, spaces and attachment links
    // stay exactly as the runner passed them.
    if (state.command === 'prompt') {
      const prompt = joinPromptTokens(argv, index)
      if (prompt.trim().length === 0) {
        fail('The task prompt must not be empty.', 'prompt')
      }
      state.prompt = prompt
      break
    }

    if (!state.optionsEnded && token === '--') {
      state.optionsEnded = true
      continue
    }

    if (!state.optionsEnded && token.startsWith('--')) {
      const parsed = parseLongOption(token, argv, index, state.command)
      const help = applyOption(state, parsed)
      if (help !== undefined) return help
      index = parsed.nextIndex
      continue
    }

    if (!state.optionsEnded && token.startsWith('-') && token !== '-') {
      const parsed = parseShortOption(token, argv, index, state.command)
      const help = applyOption(state, parsed)
      if (help !== undefined) return help
      index = parsed.nextIndex
      continue
    }

    if (!state.commandResolved) {
      state.commandResolved = true
      const subcommand = findCommand(token)
      if (subcommand === undefined || subcommand.id === 'root') {
        fail(
          `Unknown command: ${token}. Use "${promptUsageHint()}" to run a one-shot task.`,
          'root',
        )
      }
      state.command = subcommand.id
      continue
    }

    fail(`Unknown command: ${token}`, 'root')
  }

  const configPath = state.configPath
  const connection = connectionFields(state)

  if (state.command === 'prompt') {
    const prompt = state.prompt
    if (prompt === undefined) {
      fail('Missing required argument: <task>', 'prompt')
    }

    const invocation: PromptInvocation = {
      mode: 'prompt',
      prompt,
      ...(configPath === undefined ? {} : { configPath }),
      ...connection,
    }
    return { kind: 'invocation', invocation }
  }

  const invocation: TuiInvocation = {
    mode: 'tui',
    ...(configPath === undefined ? {} : { configPath }),
    ...connection,
  }
  return { kind: 'invocation', invocation }
}

interface ParseState {
  command: CommandId
  commandResolved: boolean
  configPath: string | undefined
  baseUrl: string | undefined
  apiKey: string | undefined
  prompt: string | undefined
  optionsEnded: boolean
}

interface ParsedOption {
  readonly option: OptionSpec
  readonly value: string | null
  readonly nextIndex: number
}

function parseLongOption(
  token: string,
  argv: readonly string[],
  index: number,
  command: CommandId,
): ParsedOption {
  const equals = token.indexOf('=')
  const name = equals === -1 ? token : token.slice(0, equals)
  const inlineValue = equals === -1 ? undefined : token.slice(equals + 1)

  const option = findLongOption(name)
  if (option === undefined) {
    fail(`Unknown option: ${name}`, command)
  }

  return parseOptionValue(option, inlineValue, argv, index, command)
}

function parseShortOption(
  token: string,
  argv: readonly string[],
  index: number,
  command: CommandId,
): ParsedOption {
  const equals = token.indexOf('=')
  const name = equals === -1 ? token : token.slice(0, equals)
  const inlineValue = equals === -1 ? undefined : token.slice(equals + 1)

  const option = findShortOption(name)
  if (option === undefined) {
    fail(`Unknown option: ${name}`, command)
  }

  return parseOptionValue(option, inlineValue, argv, index, command)
}

function parseOptionValue(
  option: OptionSpec,
  inlineValue: string | undefined,
  argv: readonly string[],
  index: number,
  command: CommandId,
): ParsedOption {
  if (option.valueName === null) {
    if (inlineValue !== undefined) {
      fail(`${option.long} does not take a value.`, command)
    }
    return { option, value: null, nextIndex: index }
  }

  if (inlineValue !== undefined) {
    if (inlineValue.trim().length === 0) {
      fail(`${option.long} requires a non-empty value.`, command)
    }
    return { option, value: inlineValue, nextIndex: index }
  }

  const next = argv[index + 1]
  if (next === undefined || next.trim().length === 0 || (next.startsWith('-') && next !== '-')) {
    fail(`${option.long} requires a value.`, command)
  }

  return { option, value: next, nextIndex: index + 1 }
}

function applyOption(state: ParseState, parsed: ParsedOption): HelpRequest | undefined {
  if (parsed.option.id === 'help') {
    return { kind: 'help', target: state.command }
  }

  if (parsed.value === null) {
    fail(`Option ${parsed.option.long} requires a value.`, state.command)
  }

  if (parsed.option.id === 'config') {
    if (state.configPath !== undefined) {
      fail(`Option ${parsed.option.long} may only be specified once.`, state.command)
    }
    state.configPath = parsed.value
    return undefined
  }

  if (parsed.option.id === 'baseurl') {
    if (state.baseUrl !== undefined) {
      fail(`Option ${parsed.option.long} may only be specified once.`, state.command)
    }
    state.baseUrl = parsed.value
    return undefined
  }

  if (parsed.option.id === 'key') {
    if (state.apiKey !== undefined) {
      fail(`Option ${parsed.option.long} may only be specified once.`, state.command)
    }
    state.apiKey = parsed.value
    return undefined
  }

  fail(`Option ${parsed.option.long} is not implemented.`, state.command)
}

function connectionFields(state: ParseState): ConnectionOverride {
  return {
    ...(state.baseUrl === undefined ? {} : { baseUrl: state.baseUrl }),
    ...(state.apiKey === undefined ? {} : { apiKey: state.apiKey }),
  }
}

function findCommand(name: string): CommandSpec | undefined {
  return CLI_SPEC.commands.find(command => command.name === name)
}

function findLongOption(name: string): OptionSpec | undefined {
  return CLI_SPEC.options.find(option => option.long === name)
}

function findShortOption(name: string): OptionSpec | undefined {
  return CLI_SPEC.options.find(option => option.short === name)
}

function promptUsageHint(): string {
  const command = CLI_SPEC.commands.find(item => item.id === 'prompt')
  return command?.usage[0] ?? 'dsh prompt <task>'
}

/** Join every token after `prompt` without altering any token's text. */
function joinPromptTokens(argv: readonly string[], start: number): string {
  return argv.slice(start).join(' ')
}

function fail(message: string, helpTarget: CommandId): never {
  throw new CliUsageError(message, helpTarget)
}
