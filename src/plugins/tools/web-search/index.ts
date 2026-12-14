/**
 * Web search tool entry point.
 *
 * The tool remains independent of the application bootstrap. Its public shape
 * intentionally matches the structural ToolExecutor contract: a stable name,
 * description, JSON Schema, and an async execute method returning text for the
 * model.
 */

import { searchWeb, WebSearchError } from './search.ts'
import type { WebSearchOptions } from './search.ts'
import type { WebSearchOutput } from './types.ts'

export const WEB_SEARCH_TOOL_NAME = 'web_search' as const

export const WEB_SEARCH_TOOL_DESCRIPTION =
  'Search the public web and return the top 5 results. '
  + 'Results contain titles, URLs, and short summaries only. '
  + 'When the answer depends on details inside a page, call web_fetch with a result URL. '
  + 'Use this for current events, recent releases, prices, or facts that may have changed. '
  + 'Cite the returned URLs in your answer.'

export const WEB_SEARCH_PARAMETERS = {
  type: 'object',
  properties: {
    query: {
      type: 'string',
      description: 'A concise natural-language search query.',
    },
  },
  required: ['query'],
  additionalProperties: false,
} as const

/** Context forwarded by the Agent task. */
export interface WebSearchToolContext {
  readonly signal?: AbortSignal
}

/** Text result sent back in a model `tool` message. */
export interface WebSearchToolResult {
  readonly content: string
  readonly isError?: boolean
}

/** Structural ToolExecutor implementation returned by the factory. */
export interface WebSearchTool {
  readonly name: typeof WEB_SEARCH_TOOL_NAME
  readonly description: string
  readonly parameters: typeof WEB_SEARCH_PARAMETERS
  execute(input: unknown, context: WebSearchToolContext): Promise<WebSearchToolResult>
}

/** Create the built-in web search executor. */
export function createWebSearchTool(options: WebSearchOptions = {}): WebSearchTool {
  return {
    name: WEB_SEARCH_TOOL_NAME,
    description: WEB_SEARCH_TOOL_DESCRIPTION,
    parameters: WEB_SEARCH_PARAMETERS,
    async execute(input: unknown, context: WebSearchToolContext): Promise<WebSearchToolResult> {
      const query = readQuery(input)
      try {
        const output = await searchWeb(query, {
          ...options,
          ...(context.signal === undefined ? {} : { signal: context.signal }),
        })
        return { content: formatSearchResults(output) }
      } catch (error: unknown) {
        if (error instanceof WebSearchError && error.code === 'ABORTED') throw error
        const message = error instanceof Error ? error.message : String(error)
        return { content: `搜索失败：${message}`, isError: true }
      }
    },
  }
}

function formatSearchResults(output: WebSearchOutput): string {
  if (output.results.length === 0) {
    return `未找到与“${output.query}”相关的搜索结果。`
  }
  return output.results
    .map(result => `标题: ${result.title}\n链接: ${result.url}\n摘要: ${result.snippet}\n`)
    .join('')
    .trimEnd()
}

function readQuery(input: unknown): string {
  if (!isRecord(input) || typeof input.query !== 'string') {
    throw new Error('web_search requires a string "query" argument.')
  }
  return input.query
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export {
  parseAnySearchResults,
  parseBochaResults,
  parseDuckDuckGoLite,
  parseFirecrawlResults,
  normalizeSearchQuery,
  searchWeb,
  WebSearchError,
} from './search.ts'
export type { WebSearchErrorCode, WebSearchOptions } from './search.ts'
export type {
  AnySearchDataEnvelope,
  AnySearchItem,
  AnySearchResponse,
  BochaWebPage,
  BochaWebSearchResponse,
  FirecrawlSearchResponse,
  FirecrawlWebResult,
  WebSearchInput,
  WebSearchOutput,
  WebSearchResult,
} from './types.ts'
