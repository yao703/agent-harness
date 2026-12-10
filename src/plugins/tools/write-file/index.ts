/**
 * Local file write tool.
 *
 * The tool accepts only relative paths that resolve inside the configured
 * working directory. This keeps model-generated writes scoped to the task
 * workspace while allowing the model to persist deliverables such as
 * `answer.txt`.
 */

import { mkdir, writeFile } from 'node:fs/promises'
import {
  dirname,
  isAbsolute,
  relative,
  resolve,
  sep,
} from 'node:path'

export const WRITE_FILE_TOOL_NAME = 'write_file' as const

export const WRITE_FILE_TOOL_DESCRIPTION =
  'Write UTF-8 text to a local file inside the working directory. '
  + 'Use a relative path such as answer.txt or output/result.txt. '
  + 'Absolute paths and paths that escape the working directory are rejected. '
  + 'Parent directories are created automatically.'

export const WRITE_FILE_PARAMETERS = {
  type: 'object',
  properties: {
    path: {
      type: 'string',
      description: 'Relative path of the file to write inside the working directory.',
    },
    content: {
      type: 'string',
      description: 'UTF-8 text content to write to the file.',
    },
  },
  required: ['path', 'content'],
  additionalProperties: false,
} as const

/** Options used to scope writes to one working directory. */
export interface WriteFileToolOptions {
  readonly cwd: string
}

/** Context forwarded by the Agent task. */
export interface WriteFileToolContext {
  readonly signal?: AbortSignal
}

/** Text result sent back in a model `tool` message. */
export interface WriteFileToolResult {
  readonly content: string
  readonly isError?: boolean
}

/** Structural ToolExecutor implementation returned by the factory. */
export interface WriteFileTool {
  readonly name: typeof WRITE_FILE_TOOL_NAME
  readonly description: string
  readonly parameters: typeof WRITE_FILE_PARAMETERS
  execute(input: unknown, context: WriteFileToolContext): Promise<WriteFileToolResult>
}

interface WriteFileInput {
  readonly path: string
  readonly content: string
}

interface ResolvedWriteTarget {
  readonly absolutePath: string
  readonly relativePath: string
}

/** Create the built-in local file write executor. */
export function createWriteFileTool(options: WriteFileToolOptions): WriteFileTool {
  const root = resolve(options.cwd)

  return {
    name: WRITE_FILE_TOOL_NAME,
    description: WRITE_FILE_TOOL_DESCRIPTION,
    parameters: WRITE_FILE_PARAMETERS,
    async execute(input: unknown, _context: WriteFileToolContext): Promise<WriteFileToolResult> {
      const request = readInput(input)
      let target: ResolvedWriteTarget

      try {
        target = resolveWriteTarget(root, request.path)
        await mkdir(dirname(target.absolutePath), { recursive: true })
        await writeFile(target.absolutePath, request.content, 'utf8')
      } catch (error: unknown) {
        return {
          content: JSON.stringify({
            path: request.path,
            error: errorMessage(error),
          }),
          isError: true,
        }
      }

      return {
        content: JSON.stringify({
          path: target.relativePath,
          bytes: Buffer.byteLength(request.content, 'utf8'),
        }),
      }
    },
  }
}

function readInput(input: unknown): WriteFileInput {
  if (!isRecord(input)
    || typeof input.path !== 'string'
    || typeof input.content !== 'string') {
    throw new Error('write_file requires string path and content arguments.')
  }
  if (input.path.trim().length === 0) {
    throw new Error('write_file requires a non-empty relative path argument.')
  }
  return { path: input.path, content: input.content }
}

function resolveWriteTarget(root: string, path: string): ResolvedWriteTarget {
  if (isAbsolute(path)) {
    throw new Error(`write_file only accepts relative paths inside the working directory: ${path}.`)
  }

  const absolutePath = resolve(root, path)
  const relativePath = relative(root, absolutePath)
  if (relativePath.length === 0
    || relativePath === '..'
    || relativePath.startsWith(`..${sep}`)
    || isAbsolute(relativePath)) {
    throw new Error(`write_file path escapes the working directory: ${path}.`)
  }

  return { absolutePath, relativePath }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
