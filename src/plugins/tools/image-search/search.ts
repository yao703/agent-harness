/**
 * Keyless Bing image search over the public HTML results page.
 *
 * Bing embeds one JSON object in the `m` attribute of every `a.iusc` result.
 * That object is the only structured data needed here: `murl` is the direct
 * image URL and `desc`/`t` supply a human-readable label. The page is capped
 * before parsing so a hostile or unusually large response cannot flood the
 * Agent process.
 */

import { load } from 'cheerio'
import { httpStatusMessage } from '../web-fetch/fetch.ts'
import { decodeHtmlEntities } from '../web-fetch/html.ts'
import type { ImageSearchOutput, ImageSearchResult } from './types.ts'

const DEFAULT_ENDPOINT = 'https://www.bing.com/images/search'
const DEFAULT_MAX_RESULTS = 5
const DEFAULT_TIMEOUT_MS = 12_000
const MAX_QUERY_LENGTH = 400
const MAX_HTML_BYTES = 5_000_000
const MAX_DESCRIPTION_CHARS = 300
const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

/** Stable categories for image-search failures. */
export type ImageSearchErrorCode =
  | 'INVALID_QUERY'
  | 'ABORTED'
  | 'TIMEOUT'
  | 'TRANSPORT_ERROR'
  | 'HTTP_ERROR'
  | 'UNSUPPORTED_CONTENT'

/** A user-safe image-search failure. */
export class ImageSearchError extends Error {
  readonly code: ImageSearchErrorCode

  constructor(
    code: ImageSearchErrorCode,
    message: string,
    options: ErrorOptions = {},
  ) {
    super(message, options)
    this.name = 'ImageSearchError'
    this.code = code
  }
}

/** Configuration and test seams for {@link searchImages}. */
export interface ImageSearchOptions {
  /** Fetch implementation; production uses the global fetch. */
  readonly fetch?: typeof fetch
  /** Bing image-search endpoint; defaults to the public Bing page. */
  readonly endpoint?: string
  /** Maximum number of results, between 1 and 10; defaults to 5. */
  readonly maxResults?: number
  /** Whole-request timeout in milliseconds; defaults to 12 seconds. */
  readonly timeoutMs?: number
  /** Cancellation from the active Agent task. */
  readonly signal?: AbortSignal
}

/** Search Bing Images and return direct image URLs with descriptions. */
export async function searchImages(
  query: string,
  options: ImageSearchOptions = {},
): Promise<ImageSearchOutput> {
  const normalizedQuery = normalizeQuery(query)
  const endpoint = resolveEndpoint(options.endpoint)
  const maxResults = resolveMaxResults(options.maxResults)
  const timeoutMs = resolveTimeout(options.timeoutMs)
  const fetchImpl = resolveFetch(options.fetch)
  const target = buildSearchUrl(endpoint, normalizedQuery)
  const parentSignal = options.signal

  if (isAborted(parentSignal)) {
    throw new ImageSearchError('ABORTED', '图片搜索已取消。')
  }

  const controller = new AbortController()
  let timedOut = false
  const forwardAbort = (): void => controller.abort()
  parentSignal?.addEventListener('abort', forwardAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)

  try {
    let response: Response
    try {
      response = await fetchImpl(target, {
        method: 'GET',
        redirect: 'follow',
        headers: {
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9,en-US;q=0.7,en;q=0.6',
          Referer: 'https://www.bing.com/',
          'User-Agent': USER_AGENT,
        },
        signal: controller.signal,
      })
    } catch (error: unknown) {
      throw classifyRequestFailure(error, parentSignal, timedOut, timeoutMs)
    }

    if (!response.ok) {
      throw new ImageSearchError(
        'HTTP_ERROR',
        httpStatusMessage(response.status, response.statusText),
        { cause: response },
      )
    }

    const declaredLength = Number(response.headers.get('content-length') ?? '')
    if (Number.isFinite(declaredLength) && declaredLength > MAX_HTML_BYTES) {
      throw new ImageSearchError(
        'UNSUPPORTED_CONTENT',
        `Bing 图片搜索页面超过 ${MAX_HTML_BYTES} 字节，已跳过。`,
      )
    }

    let html: string
    try {
      html = await response.text()
    } catch (error: unknown) {
      throw classifyRequestFailure(error, parentSignal, timedOut, timeoutMs)
    }
    if (Buffer.byteLength(html, 'utf8') > MAX_HTML_BYTES) {
      throw new ImageSearchError(
        'UNSUPPORTED_CONTENT',
        `Bing 图片搜索页面超过 ${MAX_HTML_BYTES} 字节，已跳过。`,
      )
    }

    const results = parseBingImageResults(html, maxResults)
    return {
      query: normalizedQuery,
      results,
      resultCount: results.length,
    }
  } finally {
    clearTimeout(timer)
    parentSignal?.removeEventListener('abort', forwardAbort)
  }
}

/** Parse `a.iusc[m]` metadata from one Bing Images result page. */
export function parseBingImageResults(
  html: string,
  maxResults: number = DEFAULT_MAX_RESULTS,
): ImageSearchResult[] {
  const $ = load(html)
  const results: ImageSearchResult[] = []
  const seen = new Set<string>()

  for (const element of $('a.iusc').toArray()) {
    if (results.length >= maxResults) break

    const node = $(element)
    const metadata = readMetadata(node.attr('m'))
    if (metadata === undefined) continue

    const url = normalizeImageUrl(readFirstString(metadata, ['murl']))
    if (url === undefined || seen.has(url)) continue

    const alt = node.find('img').first().attr('alt')
    const ariaLabel = node.attr('aria-label')
    const description = readDescription(metadata, alt ?? ariaLabel)

    seen.add(url)
    results.push({ description, url })
  }

  return results
}

function readMetadata(raw: string | undefined): Record<string, unknown> | undefined {
  if (raw === undefined || raw.trim().length === 0) return undefined

  for (const candidate of [raw, decodeHtmlEntities(raw)]) {
    try {
      const value: unknown = JSON.parse(candidate)
      if (isRecord(value)) return value
    } catch {
      continue
    }
  }
  return undefined
}

function readDescription(
  metadata: Record<string, unknown>,
  fallback: string | undefined,
): string {
  const raw = readFirstString(metadata, ['desc', 't']) ?? fallback ?? ''
  const description = cleanDescription(raw)
  return description.length > 0 ? description : '图片'
}

function cleanDescription(value: string): string {
  const text = decodeHtmlEntities(value.replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()
  return truncate(text, MAX_DESCRIPTION_CHARS)
}

function readFirstString(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim().length > 0) return value
  }
  return undefined
}

function normalizeImageUrl(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
  if (parsed.hostname.length === 0) return undefined
  parsed.hash = ''
  return parsed.toString()
}

function normalizeQuery(query: string): string {
  const normalized = query.trim().replace(/\s+/g, ' ')
  if (normalized.length === 0) {
    throw new ImageSearchError('INVALID_QUERY', '图片搜索关键词不能为空。')
  }
  if (normalized.length > MAX_QUERY_LENGTH) {
    throw new ImageSearchError(
      'INVALID_QUERY',
      `图片搜索关键词不能超过 ${MAX_QUERY_LENGTH} 个字符。`,
    )
  }
  return normalized
}

function buildSearchUrl(endpoint: string, query: string): string {
  const url = new URL(endpoint)
  url.searchParams.set('q', query)
  return url.toString()
}

function resolveEndpoint(value: string | undefined): string {
  let parsed: URL
  try {
    parsed = new URL(value ?? DEFAULT_ENDPOINT)
  } catch (error: unknown) {
    throw new ImageSearchError('INVALID_QUERY', 'Bing 图片搜索端点不是有效 URL。', {
      cause: error,
    })
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new ImageSearchError('INVALID_QUERY', 'Bing 图片搜索端点必须使用 http 或 https。')
  }
  return parsed.toString()
}

function resolveMaxResults(value: number | undefined): number {
  const maximum = value ?? DEFAULT_MAX_RESULTS
  if (!Number.isInteger(maximum) || maximum < 1 || maximum > 10) {
    throw new ImageSearchError('INVALID_QUERY', '图片搜索结果数量必须在 1 到 10 之间。')
  }
  return maximum
}

function resolveTimeout(value: number | undefined): number {
  const timeout = value ?? DEFAULT_TIMEOUT_MS
  if (!Number.isFinite(timeout) || timeout < 1) {
    throw new ImageSearchError('INVALID_QUERY', '图片搜索超时时间必须是正数。')
  }
  return Math.floor(timeout)
}

function resolveFetch(fetchImpl: typeof fetch | undefined): typeof fetch {
  if (fetchImpl !== undefined) return fetchImpl
  if (typeof globalThis.fetch !== 'function') {
    throw new ImageSearchError('TRANSPORT_ERROR', '图片搜索需要可用的 fetch 实现。')
  }
  return globalThis.fetch.bind(globalThis)
}

function classifyRequestFailure(
  error: unknown,
  parentSignal: AbortSignal | undefined,
  timedOut: boolean,
  timeoutMs: number,
): ImageSearchError {
  if (isAborted(parentSignal)) {
    return new ImageSearchError('ABORTED', '图片搜索已取消。', { cause: error })
  }
  if (timedOut) {
    return new ImageSearchError(
      'TIMEOUT',
      `图片搜索请求超时（超过 ${timeoutMs}ms）。`,
      { cause: error },
    )
  }
  return new ImageSearchError(
    'TRANSPORT_ERROR',
    `图片搜索请求失败：${errorMessage(error)}`,
    { cause: error },
  )
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function truncate(value: string, maximum: number): string {
  return value.length <= maximum ? value : `${value.slice(0, Math.max(0, maximum - 1))}…`
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
