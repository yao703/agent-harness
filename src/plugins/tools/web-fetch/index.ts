/**
 * Web fetch tool entry point.
 *
 * The public shape matches the application's structural ToolExecutor
 * contract. Expected failures are returned as structured tool errors so the
 * model can choose another URL instead of aborting the whole Agent task.
 */

import { fetchWebPage } from './fetch.ts'
import { WebFetchError } from './types.ts'
import type { WebFetchOptions } from './types.ts'

export const WEB_FETCH_TOOL_NAME = 'web_fetch' as const

export const WEB_FETCH_TOOL_DESCRIPTION =
  'Fetch one public web page and return up to 2000 characters of cleaned body text. '
  + 'Use this after web_search when the answer depends on details inside a result page, '
  + 'such as weather, prices, scores, schedules, or announcement text. '
  + 'Prefer a relevant result URL; do not fetch search-engine result pages.'

export const WEB_FETCH_PARAMETERS = {
  type: 'object',
  properties: {
    url: {
      type: 'string',
      description: 'Absolute HTTP(S) URL of the page to read.',
    },
  },
  required: ['url'],
  additionalProperties: false,
} as const

/** Context forwarded by the Agent task. */
export interface WebFetchToolContext {
  readonly signal?: AbortSignal
}

/** Text result sent back in a model `tool` message. */
export interface WebFetchToolResult {
  readonly content: string
  readonly isError?: boolean
}

/** Structural ToolExecutor implementation returned by the factory. */
export interface WebFetchTool {
  readonly name: typeof WEB_FETCH_TOOL_NAME
  readonly description: string
  readonly parameters: typeof WEB_FETCH_PARAMETERS
  execute(input: unknown, context: WebFetchToolContext): Promise<WebFetchToolResult>
}

/** Create the built-in web fetch executor. */
export function createWebFetchTool(options: WebFetchOptions = {}): WebFetchTool {
  return {
    name: WEB_FETCH_TOOL_NAME,
    description: WEB_FETCH_TOOL_DESCRIPTION,
    parameters: WEB_FETCH_PARAMETERS,
    async execute(input: unknown, context: WebFetchToolContext): Promise<WebFetchToolResult> {
      const url = readUrl(input)
      try {
        const output = await fetchWebPage(url, {
          ...options,
          ...(context.signal === undefined ? {} : { signal: context.signal }),
        })
        return { content: JSON.stringify(output, null, 2) }
      } catch (error: unknown) {
        if (error instanceof WebFetchError) {
          return {
            content: JSON.stringify({
              url,
              error: error.message,
              code: error.code,
            }, null, 2),
            isError: true,
          }
        }
        throw error
      }
    },
  }
}

function readUrl(input: unknown): string {
  if (!isRecord(input) || typeof input.url !== 'string') {
    throw new Error('web_fetch requires a string "url" argument.')
  }
  return input.url
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export {
  fetchWebPage,
  httpStatusMessage,
  normalizeFetchUrl,
} from './fetch.ts'
export {
  cleanHtml,
  cleanPlainText,
  decodeHtmlEntities,
} from './html.ts'
export type { CleanedHtml } from './html.ts'
export { WebFetchError } from './types.ts'
export type {
  WebFetchErrorCode,
  WebFetchInput,
  WebFetchOptions,
  WebFetchOutput,
} from './types.ts'
