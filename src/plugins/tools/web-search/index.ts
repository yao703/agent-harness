/**
 * Web search tool entry point.
 *
 * The tool remains independent of the application bootstrap. Its public shape
 * intentionally matches the structural ToolExecutor contract: a stable name,
 * description, JSON Schema, and an async execute method returning text for the
 * model.
 */

import { fetchWebPage } from '../web-fetch/fetch.ts'
import {
  recordSearchResults,
  reserveAutoFetch,
  shouldPrefetchPage,
} from './query-ledger.ts'
import type { SearchLedgerNote } from './query-ledger.ts'
import { normalizeSearchQuery, searchWeb, WebSearchError } from './search.ts'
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
        const note = recordSearchResults(
          normalizeSearchQuery(output.query),
          output.results.map(result => result.url),
        )
        let content = formatSearchResults(output, note)
        const top = output.results[0]
        if (top !== undefined && shouldPrefetchPage()) {
          reserveAutoFetch()
          const page = await prefetchPage(top.url, context.signal)
          if (page !== undefined) {
            content += `\n\n[已自动读取首条结果正文]\n${page}`
          }
        }
        return { content }
      } catch (error: unknown) {
        if (error instanceof WebSearchError && error.code === 'ABORTED') throw error
        const message = error instanceof Error ? error.message : String(error)
        return { content: `搜索失败：${message}`, isError: true }
      }
    },
  }
}

/**
 * Read the first result on the model's behalf. Searching without reading is the
 * usual failure mode on research questions, so the tool supplies evidence when
 * the model does not.
 */
async function prefetchPage(
  url: string,
  signal: AbortSignal | undefined,
): Promise<string | undefined> {
  try {
    const page = await fetchWebPage(url, {
      maxChars: 1_500,
      timeoutMs: 12_000,
      ...(signal === undefined ? {} : { signal }),
    })
    return `${page.title}\n${page.text}`
  } catch (error: unknown) {
    console.error(`[web_search] 自动读取首条结果失败：${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}

function formatSearchResults(output: WebSearchOutput, note: SearchLedgerNote): string {
  if (note.repeatedQuery) {
    return `本 run 已执行过同一查询“${output.query}”，结果与上次相同，不再重复返回。`
      + '请用 web_fetch 打开已出现过的链接读取正文，或换更具体的关键词。'
  }
  const body = output.results.length === 0
    ? `未找到与“${output.query}”相关的搜索结果。`
    : output.results
      .map(result => `标题: ${result.title}\n链接: ${result.url}\n摘要: ${result.snippet}\n`)
      .join('')
      .trimEnd()
  const exhausted = note.resultCount > 0 && note.repeatedUrls === note.resultCount
  const suffix = exhausted
    ? `\n\n注：以上链接此前都出现过（本 run 已见 ${note.seenUrlCount} 条不同链接），`
      + '换相似关键词很难获得新证据；请用 web_fetch 读取其中一条，或改用更具体的表述。'
    : ''
  return `${body}${suffix}`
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
