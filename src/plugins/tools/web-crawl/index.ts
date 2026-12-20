/**
 * Web crawl tool entry point.
 *
 * The public shape matches the application's structural ToolExecutor
 * contract. Expected failures are returned as structured tool errors so the
 * model can try another URL instead of aborting the whole Agent task.
 */

import { crawlWebSite } from './crawl.ts'
import { WebCrawlError } from './types.ts'
import type { WebCrawlInput, WebCrawlOptions } from './types.ts'

export const WEB_CRAWL_TOOL_NAME = 'web_crawl' as const

export const WEB_CRAWL_TOOL_DESCRIPTION =
  'Crawl a small same-site set of pages starting from one URL and return cleaned content. '
  + 'When "extract" is provided, each page is analyzed by an extraction model and returned as structured JSON; '
  + 'otherwise cleaned body text is returned. Raw HTML is never returned. '
  + 'Use this when the answer needs several related pages or specific fields; '
  + 'use web_fetch for a single page.'

export const WEB_CRAWL_PARAMETERS = {
  type: 'object',
  properties: {
    url: {
      type: 'string',
      description: 'Absolute HTTP(S) URL of the first page to crawl.',
    },
    extract: {
      type: 'string',
      description:
        'Natural-language description of the fields to extract, for example '
        + '"article title, author, publish date, and summary". '
        + 'Omit to receive cleaned page text instead of structured JSON.',
    },
    max_pages: {
      type: 'integer',
      minimum: 1,
      maximum: 10,
      description: 'Maximum number of pages to fetch. Defaults to 4; use it to follow nearby list or notice-page pagination.',
    },
    same_site: {
      type: 'boolean',
      description: 'Only follow links on the starting site. Defaults to true.',
    },
  },
  required: ['url'],
  additionalProperties: false,
} as const

/** Context forwarded by the Agent task. */
export interface WebCrawlToolContext {
  readonly signal?: AbortSignal
}

/** Text result sent back in a model `tool` message. */
export interface WebCrawlToolResult {
  readonly content: string
  readonly isError?: boolean
}

/** Structural ToolExecutor implementation returned by the factory. */
export interface WebCrawlTool {
  readonly name: typeof WEB_CRAWL_TOOL_NAME
  readonly description: string
  readonly parameters: typeof WEB_CRAWL_PARAMETERS
  execute(input: unknown, context: WebCrawlToolContext): Promise<WebCrawlToolResult>
}

/** Create the built-in web crawl executor. */
export function createWebCrawlTool(options: WebCrawlOptions = {}): WebCrawlTool {
  return {
    name: WEB_CRAWL_TOOL_NAME,
    description: WEB_CRAWL_TOOL_DESCRIPTION,
    parameters: WEB_CRAWL_PARAMETERS,
    async execute(input: unknown, context: WebCrawlToolContext): Promise<WebCrawlToolResult> {
      const request = readInput(input)
      try {
        const output = await crawlWebSite(request, {
          ...options,
          ...(context.signal === undefined ? {} : { signal: context.signal }),
        })
        return { content: JSON.stringify(output, null, 2) }
      } catch (error: unknown) {
        if (error instanceof WebCrawlError) {
          return {
            content: JSON.stringify({
              url: request.url,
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

function readInput(input: unknown): WebCrawlInput {
  if (!isRecord(input) || typeof input.url !== 'string') {
    throw new Error('web_crawl requires a string "url" argument.')
  }

  const extract = input.extract
  if (extract !== undefined && typeof extract !== 'string') {
    throw new Error('web_crawl "extract" must be a string.')
  }

  const maxPages = input.max_pages
  if (maxPages !== undefined && (typeof maxPages !== 'number' || !Number.isInteger(maxPages))) {
    throw new Error('web_crawl "max_pages" must be an integer.')
  }

  const sameSite = input.same_site
  if (sameSite !== undefined && typeof sameSite !== 'boolean') {
    throw new Error('web_crawl "same_site" must be a boolean.')
  }

  return {
    url: input.url,
    ...(extract === undefined ? {} : { extract }),
    ...(maxPages === undefined ? {} : { maxPages }),
    ...(sameSite === undefined ? {} : { sameSite }),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export { crawlWebSite } from './crawl.ts'
export { extractPageLinks, fetchCrawlPage, requireCrawlUrl, siteKey } from './fetcher.ts'
export { WebCrawlError } from './types.ts'
export type {
  CrawlExtractor,
  CrawlExtractorRequest,
  WebCrawlErrorCode,
  WebCrawlInput,
  WebCrawlOptions,
  WebCrawlOutput,
  WebCrawlPage,
  WebCrawlPageFailure,
} from './types.ts'
