/**
 * Bocha web search client.
 *
 * One authenticated JSON POST per query. The provider returns a ranked
 * `data.data.webPages.value` array; this module validates that envelope and
 * maps each page to the tool's small result shape. A missing API key fails
 * before any request is sent.
 */

import type { BochaWebSearchResponse, WebSearchOutput, WebSearchResult } from './types.ts'

/** Stable categories for search failures. */
export type WebSearchErrorCode =
  | 'INVALID_QUERY'
  | 'MISSING_API_KEY'
  | 'ABORTED'
  | 'TIMEOUT'
  | 'TRANSPORT_ERROR'
  | 'HTTP_ERROR'
  | 'INVALID_RESPONSE'

/** A user-safe web search failure. */
export class WebSearchError extends Error {
  readonly code: WebSearchErrorCode

  constructor(code: WebSearchErrorCode, message: string, options: ErrorOptions = {}) {
    super(message, options)
    this.name = 'WebSearchError'
    this.code = code
  }
}

/** Configuration and test seams for {@link searchWeb}. */
export interface WebSearchOptions {
  /** Fetch implementation; production uses the global fetch. */
  readonly fetch?: typeof fetch
  /** Search endpoint; defaults to the Bocha web-search API. */
  readonly endpoint?: string
  /** Bocha API key; defaults to `BOCHA_API_KEY` from the environment. */
  readonly apiKey?: string
  /** Maximum number of results, between 1 and 10; defaults to 5. */
  readonly maxResults?: number
  /** Request timeout in milliseconds; defaults to 12 seconds. */
  readonly timeoutMs?: number
  /** Cancellation from the active Agent task. */
  readonly signal?: AbortSignal
}

const BOCHA_ENDPOINT = 'https://api.bochaai.com/v1/web-search'
const DEFAULT_MAX_RESULTS = 5
const DEFAULT_TIMEOUT_MS = 12_000
const MAX_QUERY_LENGTH = 400
const FRESHNESS = 'oneMonth'

interface SearchRequest {
  readonly endpoint: string
  readonly query: string
  readonly maxResults: number
  readonly apiKey: string
  readonly fetchImpl: typeof fetch
  readonly timeoutMs: number
  readonly signal: AbortSignal | undefined
}

/** Search the public web and return the top ranked results. */
export async function searchWeb(
  query: string,
  options: WebSearchOptions = {},
): Promise<WebSearchOutput> {
  const normalizedQuery = normalizeQuery(query)
  const maxResults = resolveMaxResults(options.maxResults)
  const timeoutMs = resolveTimeout(options.timeoutMs)
  const fetchImpl = resolveFetch(options.fetch)
  const endpoint = resolveEndpoint(options.endpoint ?? BOCHA_ENDPOINT)
  const apiKey = resolveApiKey(options.apiKey)

  if (options.signal?.aborted === true) {
    throw new WebSearchError('ABORTED', 'Web search was cancelled.')
  }

  const payload = await requestSearch({
    endpoint,
    query: normalizedQuery,
    maxResults,
    apiKey,
    fetchImpl,
    timeoutMs,
    signal: options.signal,
  })
  const results = parseBochaResults(payload, maxResults)

  return {
    query: normalizedQuery,
    results,
    resultCount: results.length,
  }
}

/**
 * Extract ranked pages from one Bocha response envelope.
 *
 * Exported for tests; accepts the provider's decoded JSON body.
 */
export function parseBochaResults(
  payload: BochaWebSearchResponse,
  maximum = DEFAULT_MAX_RESULTS,
): WebSearchResult[] {
  const webPages = payload.data?.webPages
  if (webPages === undefined) {
    throw new WebSearchError(
      'INVALID_RESPONSE',
      'Bocha search response did not contain data.webPages.',
    )
  }

  const pages = webPages.value
  if (pages !== undefined && !Array.isArray(pages)) {
    throw new WebSearchError(
      'INVALID_RESPONSE',
      'Bocha search response contained a non-array data.webPages.value.',
    )
  }

  const results: WebSearchResult[] = []
  const seen = new Set<string>()

  for (const page of pages ?? []) {
    if (results.length >= maximum) break
    if (page === null || typeof page !== 'object') continue
    const title = typeof page.name === 'string' ? cleanText(page.name) : ''
    const url = typeof page.url === 'string' ? normalizeHttpUrl(page.url) : undefined
    if (title.length === 0 || url === undefined || seen.has(url)) continue

    const summary = typeof page.summary === 'string' && page.summary.trim().length > 0
      ? page.summary
      : page.snippet
    seen.add(url)
    results.push({
      title,
      url,
      snippet: typeof summary === 'string' ? cleanText(summary) : '',
    })
  }

  return results
}

async function requestSearch(request: SearchRequest): Promise<BochaWebSearchResponse> {
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, request.timeoutMs)
  const forwardAbort = (): void => controller.abort()
  if (request.signal?.aborted === true) {
    controller.abort()
  } else {
    request.signal?.addEventListener('abort', forwardAbort, { once: true })
  }

  try {
    let response: Response
    try {
      response = await request.fetchImpl(request.endpoint, {
        method: 'POST',
        redirect: 'follow',
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${request.apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          query: request.query,
          count: request.maxResults,
          summary: true,
          freshness: FRESHNESS,
        }),
      })
    } catch (error: unknown) {
      if (request.signal?.aborted === true) {
        throw new WebSearchError('ABORTED', 'Web search was cancelled.', { cause: error })
      }
      if (timedOut) {
        throw new WebSearchError(
          'TIMEOUT',
          `Search request timed out after ${request.timeoutMs}ms.`,
          { cause: error },
        )
      }
      throw new WebSearchError(
        'TRANSPORT_ERROR',
        `Search request failed: ${errorMessage(error)}`,
        { cause: error },
      )
    }

    const text = await response.text()
    if (!response.ok) {
      throw new WebSearchError('HTTP_ERROR', httpFailureMessage(response.status, text))
    }

    const payload = parsePayload(text)
    if (payload.code !== undefined && payload.code !== 200) {
      const detail = typeof payload.msg === 'string' && payload.msg.trim().length > 0
        ? `: ${payload.msg.trim()}`
        : ''
      throw new WebSearchError(
        'HTTP_ERROR',
        `Bocha search failed with code ${payload.code}${detail}.`,
      )
    }
    return payload
  } finally {
    clearTimeout(timer)
    request.signal?.removeEventListener('abort', forwardAbort)
  }
}

function parsePayload(text: string): BochaWebSearchResponse {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error: unknown) {
    throw new WebSearchError(
      'INVALID_RESPONSE',
      'Bocha search returned a non-JSON response.',
      { cause: error },
    )
  }
  if (!isRecord(parsed)) {
    throw new WebSearchError('INVALID_RESPONSE', 'Bocha search returned an unexpected JSON payload.')
  }
  return parsed as BochaWebSearchResponse
}

function httpFailureMessage(status: number, body: string): string {
  const detail = providerMessage(body)
  const suffix = detail === undefined ? '' : `: ${detail}`
  const hint = status === 401 || status === 403 ? ' Check BOCHA_API_KEY.' : ''
  return `Bocha search failed with HTTP ${status}${suffix}.${hint}`
}

function providerMessage(body: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body)
    if (isRecord(parsed)) {
      const message = parsed.msg ?? parsed.message
      if (typeof message === 'string' && message.trim().length > 0) {
        return truncate(message.trim(), 200)
      }
    }
  } catch {
    // The body was not JSON; fall back to truncated raw text.
  }
  const raw = body.replace(/\s+/g, ' ').trim()
  return raw.length === 0 ? undefined : truncate(raw, 200)
}

function normalizeHttpUrl(value: string): string | undefined {
  let url: URL
  try {
    url = new URL(value.trim())
  } catch {
    return undefined
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  url.hash = ''
  return url.toString()
}

function cleanText(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function truncate(text: string, maximum: number): string {
  return text.length <= maximum ? text : `${text.slice(0, Math.max(0, maximum - 1))}…`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeQuery(query: string): string {
  const normalized = normalizeSearchQuery(query)
  if (normalized.length === 0) {
    throw new WebSearchError('INVALID_QUERY', 'Web search query must not be empty.')
  }
  if (normalized.length > MAX_QUERY_LENGTH) {
    throw new WebSearchError(
      'INVALID_QUERY',
      `Web search query must be at most ${MAX_QUERY_LENGTH} characters.`,
    )
  }
  return normalized
}

/** Normalize whitespace while keeping Chinese keywords compact. */
export function normalizeSearchQuery(query: string): string {
  return query
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/(?<=[\u3400-\u9fff\uf900-\ufaff])\s+(?=[\u3400-\u9fff\uf900-\ufaff])/g, '')
}

function resolveEndpoint(endpoint: string): string {
  let parsed: URL
  try {
    parsed = new URL(endpoint)
  } catch (error: unknown) {
    throw new WebSearchError(
      'INVALID_QUERY',
      'Web search endpoint is not a valid URL.',
      { cause: error },
    )
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new WebSearchError('INVALID_QUERY', 'Web search endpoint must use http or https.')
  }
  return parsed.toString()
}

function resolveApiKey(value: string | undefined): string {
  const apiKey = (value ?? process.env.BOCHA_API_KEY ?? '').trim()
  if (apiKey.length === 0) {
    throw new WebSearchError(
      'MISSING_API_KEY',
      'Web search requires the BOCHA_API_KEY environment variable.',
    )
  }
  return apiKey
}

function resolveMaxResults(value: number | undefined): number {
  const maximum = value ?? DEFAULT_MAX_RESULTS
  if (!Number.isInteger(maximum) || maximum < 1 || maximum > 10) {
    throw new WebSearchError('INVALID_QUERY', 'Web search maxResults must be between 1 and 10.')
  }
  return maximum
}

function resolveTimeout(value: number | undefined): number {
  const timeout = value ?? DEFAULT_TIMEOUT_MS
  if (!Number.isFinite(timeout) || timeout < 1) {
    throw new WebSearchError('INVALID_QUERY', 'Web search timeout must be a positive number.')
  }
  return timeout
}

function resolveFetch(fetchImpl: typeof fetch | undefined): typeof fetch {
  if (fetchImpl !== undefined) return fetchImpl
  if (typeof globalThis.fetch !== 'function') {
    throw new WebSearchError('TRANSPORT_ERROR', 'Web search requires a global fetch implementation.')
  }
  return globalThis.fetch.bind(globalThis)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
