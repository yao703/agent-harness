/**
 * Declarative CLI specification and help rendering.
 *
 * `CLI_SPEC` is the single source of truth for argument parsing and help
 * output: `args.ts` resolves command/option tokens through these records, and
 * `renderHelp` formats the same records.
 */

export type CommandId = 'root' | 'prompt'
export type OptionId = 'help' | 'config' | 'baseurl' | 'key'

export interface CommandArgumentSpec {
  readonly name: string
  readonly description: string
  readonly required: boolean
}

export interface CommandSpec {
  readonly id: CommandId
  /** `null` for the program itself; otherwise the subcommand token. */
  readonly name: string | null
  readonly usage: readonly string[]
  readonly summary: string
  readonly arguments: readonly CommandArgumentSpec[]
}

export interface OptionSpec {
  readonly id: OptionId
  readonly long: string
  readonly short: string | null
  /** `null` for a boolean flag; otherwise the value placeholder. */
  readonly valueName: string | null
  readonly description: string
  readonly defaultValue: string | null
}

export interface CliSpec {
  readonly name: string
  readonly description: string
  readonly commands: readonly CommandSpec[]
  readonly options: readonly OptionSpec[]
}

export const CLI_SPEC = {
  name: 'dsh',
  description: 'DeepSeek Harness terminal client.',
  commands: [
    {
      id: 'root',
      name: null,
      usage: ['dsh [options]', 'dsh prompt <task> [options]'],
      summary: 'Start the interactive terminal.',
      arguments: [],
    },
    {
      id: 'prompt',
      name: 'prompt',
      usage: ['dsh prompt <task> [options]'],
      summary: 'Run one task and print its final answer.',
      arguments: [
        {
          name: 'task',
          description: 'The task to execute. Quote it when it contains spaces.',
          required: true,
        },
      ],
    },
  ],
  options: [
    {
      id: 'help',
      long: '--help',
      short: '-h',
      valueName: null,
      description: 'Show help and exit.',
      defaultValue: null,
    },
    {
      id: 'config',
      long: '--config',
      short: '-c',
      valueName: 'path',
      description: 'Path to config.json.',
      defaultValue: '<DSH_HOME>/config.json',
    },
    {
      id: 'baseurl',
      long: '--baseurl',
      short: null,
      valueName: 'url',
      description: 'Override the provider base URL for this run.',
      defaultValue: null,
    },
    {
      id: 'key',
      long: '--key',
      short: null,
      valueName: 'key',
      description: 'Override the provider API key for this run.',
      defaultValue: null,
    },
  ],
} as const satisfies CliSpec

const COMMANDS: readonly CommandSpec[] = CLI_SPEC.commands
const OPTIONS: readonly OptionSpec[] = CLI_SPEC.options

/** Options for {@link renderHelp}. */
export interface HelpRenderOptions {
  /** Emit ANSI bold/underline styling. Defaults to `false`. */
  readonly color?: boolean
}

/**
 * Render the help page for a command.
 *
 * @param commandId - command whose help page to render.
 * @param options - styling options.
 * @returns a newline-terminated help page.
 */
export function renderHelp(
  commandId: CommandId = 'root',
  options: HelpRenderOptions = {},
): string {
  const command = COMMANDS.find(item => item.id === commandId)
  if (command === undefined) {
    throw new Error(`Unknown help target: ${commandId}`)
  }

  const color = options.color === true
  const heading = (text: string): string => color
    ? `\u001b[1m\u001b[4m${text}\u001b[24m\u001b[22m`
    : text
  const emphasis = (text: string): string => color
    ? `\u001b[1m${text}\u001b[22m`
    : text

  const intro = command.id === 'root' ? CLI_SPEC.description : command.summary
  const lines: string[] = [
    intro,
    '',
    heading('Usage:'),
    ...command.usage.map(usage => `  ${usage}`),
  ]

  const subcommands = COMMANDS.filter(item => item.name !== null)
  if (command.id === 'root' && subcommands.length > 0) {
    lines.push(
      '',
      heading('Commands:'),
      ...formatRows(
        subcommands.map(item => ({
          left: commandInvocation(item),
          right: item.summary,
        })),
        emphasis,
      ),
    )
  }

  if (command.arguments.length > 0) {
    lines.push(
      '',
      heading('Arguments:'),
      ...formatRows(
        command.arguments.map(argument => ({
          left: argument.name,
          right: argument.description,
        })),
        emphasis,
      ),
    )
  }

  if (OPTIONS.length > 0) {
    lines.push(
      '',
      heading('Options:'),
      ...formatRows(
        OPTIONS.map(option => ({
          left: optionInvocation(option),
          right: optionDescription(option),
        })),
        emphasis,
      ),
    )
  }

  return `${lines.join('\n')}\n`
}

interface HelpRow {
  readonly left: string
  readonly right: string
}

function formatRows(
  rows: readonly HelpRow[],
  emphasis: (text: string) => string,
): string[] {
  if (rows.length === 0) return []

  const width = Math.max(...rows.map(row => row.left.length))
  return rows.map(row => `  ${emphasis(row.left.padEnd(width))}  ${row.right}`)
}

function commandInvocation(command: CommandSpec): string {
  if (command.name === null) return CLI_SPEC.name

  const argumentsText = command.arguments.map(argument =>
    argument.required ? `<${argument.name}>` : `[${argument.name}]`,
  )
  return [command.name, ...argumentsText].join(' ')
}

function optionInvocation(option: OptionSpec): string {
  const short = option.short === null ? '    ' : `${option.short}, `
  const value = option.valueName === null ? '' : ` <${option.valueName}>`
  return `${short}${option.long}${value}`
}

function optionDescription(option: OptionSpec): string {
  return option.defaultValue === null
    ? option.description
    : `${option.description} (default: ${option.defaultValue})`
}
