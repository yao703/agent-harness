/**
 * Breadth-first crawl over a small same-site set of pages.
 *
 * The start page is fetched first; discovered links are followed until the
 * page cap, depth limit, or a failure aborts the call. Individual page
 * failures do not abort the crawl, except for the start page, whose content is
 * required to discover anything else.
 */

import { fetchCrawlPage, requireCrawlUrl, siteKey } from './fetcher.ts'
import type { FetchedCrawlPage } from './fetcher.ts'
import { WebCrawlError } from './types.ts'
import type {
  CrawlExtractor,
  WebCrawlInput,
  WebCrawlOptions,
  WebCrawlOutput,
  WebCrawlPage,
  WebCrawlPageFailure,
} from './types.ts'

const DEFAULT_MAX_PAGES = 4
const ABSOLUTE_MAX_PAGES = 10
const DEFAULT_REQUEST_DELAY_MS = 200
const MAX_CRAWL_DEPTH = 2
const MAX_INSTRUCTION_CHARS = 2_000
const EXTRACTION_FALLBACK_CHARS = 2_000

/** Crawl pages from `input.url` and optionally extract structured JSON. */
export async function crawlWebSite(
  input: WebCrawlInput,
  options: WebCrawlOptions = {},
): Promise<WebCrawlOutput> {
  const startUrl = requireCrawlUrl(input.url)
  const instruction = readInstruction(input.extract)
  const maxPages = resolveMaxPages(input.maxPages, options)
  const sameSite = input.sameSite ?? true
  const extractor = options.extractor

  if (instruction !== undefined && extractor === undefined) {
    throw new WebCrawlError(
      'NOT_CONFIGURED',
      '结构化提取未配置：当前模型 provider 不支持网页数据提取，请去掉 extract 参数后重试。',
    )
  }

  const startSite = siteKey(startUrl) ?? ''
  const queue: CrawlQueueEntry[] = [{ url: startUrl, depth: 0 }]
  const visited = new Set<string>([startUrl])
  const pages: WebCrawlPage[] = []
  const failures: WebCrawlPageFailure[] = []
  const truncatedPages: string[] = []
  const requestDelayMs = resolveDelay(options.requestDelayMs)
  let attempts = 0

  while (queue.length > 0 && attempts < maxPages) {
    throwIfAborted(options.signal)
    const next = queue.shift()
    if (next === undefined) break
    attempts += 1

    let fetched: FetchedCrawlPage
    try {
      fetched = await fetchCrawlPage(next.url, {
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        ...(options.maxCharsPerPage === undefined
          ? {}
          : { maxChars: options.maxCharsPerPage }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
    } catch (error: unknown) {
      if (attempts === 1) throw asCrawlFailure(error)
      failures.push({ url: next.url, error: errorMessage(error) })
      if (queue.length > 0 && attempts < maxPages) {
        await delay(requestDelayMs, options.signal)
      }
      continue
    }

    visited.add(fetched.finalUrl)
    if (fetched.truncated) truncatedPages.push(fetched.finalUrl)
    pages.push(await buildPage(fetched, instruction, extractor, options.signal))

    if (next.depth >= MAX_CRAWL_DEPTH) continue
    for (const link of fetched.paginationLinks) {
      if (attempts + queue.length >= maxPages) break
      if (visited.has(link)) continue
      if (sameSite && siteKey(link) !== startSite) continue
      visited.add(link)
      queue.unshift({ url: link, depth: next.depth + 1 })
    }
    for (const link of fetched.links) {
      if (attempts + queue.length >= maxPages) break
      if (visited.has(link)) continue
      if (sameSite && siteKey(link) !== startSite) continue
      visited.add(link)
      queue.push({ url: link, depth: next.depth + 1 })
    }

    if (queue.length > 0 && attempts < maxPages) {
      await delay(requestDelayMs, options.signal)
    }
  }

  return {
    startUrl,
    pages,
    pageCount: pages.length,
    failures,
    truncatedPages,
  }
}

interface CrawlQueueEntry {
  readonly url: string
  readonly depth: number
}

async function buildPage(
  fetched: FetchedCrawlPage,
  instruction: string | undefined,
  extractor: CrawlExtractor | undefined,
  signal: AbortSignal | undefined,
): Promise<WebCrawlPage> {
  if (instruction === undefined || extractor === undefined) {
    return { url: fetched.finalUrl, title: fetched.title, text: fetched.text }
  }

  try {
    const data = await extractor.extract({
      instruction,
      url: fetched.finalUrl,
      title: fetched.title,
      text: fetched.text,
      ...(signal === undefined ? {} : { signal }),
    })
    return { url: fetched.finalUrl, title: fetched.title, data }
  } catch (error: unknown) {
    throwIfAborted(signal)
    return {
      url: fetched.finalUrl,
      title: fetched.title,
      extractionError: errorMessage(error),
      text: truncate(fetched.text, EXTRACTION_FALLBACK_CHARS),
    }
  }
}

function readInstruction(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  if (trimmed.length > MAX_INSTRUCTION_CHARS) {
    throw new WebCrawlError(
      'INVALID_INPUT',
      `web_crawl "extract" must be at most ${MAX_INSTRUCTION_CHARS} characters.`,
    )
  }
  return trimmed
}

function resolveMaxPages(
  requested: number | undefined,
  options: WebCrawlOptions,
): number {
  const absoluteMax = resolvePositive(options.absoluteMaxPages, ABSOLUTE_MAX_PAGES)
  const preferred = requested ?? options.maxPages ?? DEFAULT_MAX_PAGES
  if (!Number.isInteger(preferred) || preferred < 1) {
    throw new WebCrawlError(
      'INVALID_INPUT',
      `web_crawl "max_pages" must be a positive integer, at most ${absoluteMax}.`,
    )
  }
  return Math.min(preferred, absoluteMax)
}

function resolveDelay(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) {
    return DEFAULT_REQUEST_DELAY_MS
  }
  return Math.floor(value)
}

function resolvePositive(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback
  return Math.floor(value)
}

function asCrawlFailure(error: unknown): WebCrawlError {
  if (error instanceof WebCrawlError) return error
  return new WebCrawlError('TRANSPORT_ERROR', `网页请求失败：${errorMessage(error)}`, {
    cause: error,
  })
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw new WebCrawlError('ABORTED', 'Web crawl was cancelled.')
  }
}

function delay(milliseconds: number, signal: AbortSignal | undefined): Promise<void> {
  if (milliseconds <= 0) return Promise.resolve()
  if (signal?.aborted === true) {
    return Promise.reject(new WebCrawlError('ABORTED', 'Web crawl was cancelled.'))
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, milliseconds)

    function onAbort(): void {
      clearTimeout(timer)
      reject(new WebCrawlError('ABORTED', 'Web crawl was cancelled.'))
    }

    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function truncate(text: string, maximum: number): string {
  return text.length <= maximum ? text : `${text.slice(0, Math.max(0, maximum - 1))}…`
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
