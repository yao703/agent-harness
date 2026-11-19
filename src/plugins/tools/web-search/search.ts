/**
 * Web search client with Bing as the primary engine and DuckDuckGo as a
 * fallback.
 *
 * Both providers expose server-rendered result pages. Parsing stays local and
 * dependency-free: only result blocks, title anchors, snippets, and redirect
 * links are extracted. A failed or empty primary attempt falls through to the
 * secondary engine without leaking provider internals to the model.
 */

import type { WebSearchOutput, WebSearchResult } from './types.ts'

/** Stable categories for search failures. */
export type WebSearchErrorCode =
  | 'INVALID_QUERY'
  | 'ABORTED'
  | 'TIMEOUT'
  | 'TRANSPORT_ERROR'
  | 'HTTP_ERROR'
  | 'BLOCKED'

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
  /** Primary search endpoint; defaults to Bing. */
  readonly endpoint?: string
  /** Fallback search endpoint; defaults to DuckDuckGo HTML. */
  readonly fallbackEndpoint?: string
  /** Maximum number of results; defaults to 3. */
  readonly maxResults?: number
  /** Per-engine timeout in milliseconds; defaults to 12 seconds. */
  readonly timeoutMs?: number
  /** Cancellation from the active Agent task. */
  readonly signal?: AbortSignal
}

interface SearchAttempt {
  readonly engine: string
  readonly endpoint: string
}

const BING_ENDPOINT = 'https://www.bing.com/search'
const DUCKDUCKGO_ENDPOINT = 'https://html.duckduckgo.com/html/'
const DEFAULT_MAX_RESULTS = 3
const DEFAULT_TIMEOUT_MS = 12_000
const MAX_QUERY_LENGTH = 400
const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

/** Search the public web and return the top ranked results. */
export async function searchWeb(
  query: string,
  options: WebSearchOptions = {},
): Promise<WebSearchOutput> {
  const normalizedQuery = normalizeQuery(query)
  const maxResults = resolveMaxResults(options.maxResults)
  const timeoutMs = resolveTimeout(options.timeoutMs)
  const fetchImpl = resolveFetch(options.fetch)
  const attempts = buildAttempts(options)
  const failures: string[] = []
  let lastCode: WebSearchErrorCode = 'TRANSPORT_ERROR'

  for (let index = 0; index < attempts.length; index += 1) {
    const attempt = attempts[index]
    if (attempt === undefined) continue
    if (options.signal?.aborted === true) {
      throw new WebSearchError('ABORTED', 'Web search was cancelled.')
    }

    try {
      const html = await fetchSearchPage(
        attempt.endpoint,
        normalizedQuery,
        fetchImpl,
        timeoutMs,
        options.signal,
      )
      if (isChallengePage(html)) {
        throw new WebSearchError(
          'BLOCKED',
          `${attempt.engine} rejected the search request with a challenge page.`,
        )
      }

      const results = parseProviderResults(html, maxResults)
      const lastAttempt = index === attempts.length - 1
      if (results.length > 0 || lastAttempt) {
        return {
          query: normalizedQuery,
          results,
          resultCount: results.length,
        }
      }
    } catch (error: unknown) {
      if (error instanceof WebSearchError && error.code === 'ABORTED') throw error
      lastCode = error instanceof WebSearchError ? error.code : 'TRANSPORT_ERROR'
      failures.push(`${attempt.engine}: ${errorMessage(error)}`)
    }
  }

  throw new WebSearchError(
    lastCode,
    `All search engines failed (${failures.join('; ')}).`,
  )
}

/**
 * Parse Bing result blocks (`li.b_algo`).
 *
 * Exported for tests; accepts any compatible HTML fragment.
 */
export function parseBingResults(html: string, maximum = DEFAULT_MAX_RESULTS): WebSearchResult[] {
  const results: WebSearchResult[] = []
  const seen = new Set<string>()

  for (const match of html.matchAll(BING_BLOCK_PATTERN)) {
    if (results.length >= maximum) break
    const block = match[1] ?? ''
    const titleMatch = BING_TITLE_PATTERN.exec(block)
    if (titleMatch === null) continue

    const title = cleanText(titleMatch[2] ?? '')
    const href = readAttribute(titleMatch[1] ?? '', 'href')
    const url = href === undefined ? undefined : resolveBingUrl(href)
    if (title.length === 0 || url === undefined || seen.has(url)) continue

    const snippetMatch = BING_SNIPPET_PATTERN.exec(block)
    seen.add(url)
    results.push({
      title,
      url,
      snippet: cleanText(snippetMatch?.[1] ?? ''),
    })
  }

  return results
}

/**
 * Parse DuckDuckGo result anchors and their nearby snippets.
 *
 * Exported for tests; accepts any compatible HTML fragment.
 */
export function parseDuckDuckGoResults(
  html: string,
  maximum = DEFAULT_MAX_RESULTS,
): WebSearchResult[] {
  const anchors = [...html.matchAll(ANCHOR_PATTERN)]
  const resultAnchors = anchors
    .filter(match => hasClass(match[1] ?? '', 'result__a'))

  const results: WebSearchResult[] = []
  const seen = new Set<string>()

  for (let position = 0; position < resultAnchors.length && results.length < maximum; position += 1) {
    const current = resultAnchors[position]
    if (current === undefined) continue
    const next = resultAnchors[position + 1]
    const start = current.index ?? 0
    const end = next?.index ?? html.length
    const block = html.slice(start, end)
    const attributes = current[1] ?? ''
    const title = cleanText(current[2] ?? '')
    const href = readAttribute(attributes, 'href')
    const url = href === undefined ? undefined : resolveDuckDuckGoUrl(href)

    if (title.length === 0 || url === undefined || seen.has(url)) continue
    seen.add(url)

    results.push({
      title,
      url,
      snippet: readDuckDuckGoSnippet(block),
    })
  }

  return results
}

/** Backward-compatible DuckDuckGo parser name. */
export function parseResults(html: string, maximum = DEFAULT_MAX_RESULTS): WebSearchResult[] {
  return parseDuckDuckGoResults(html, maximum)
}

const BING_BLOCK_PATTERN =
  /<li\b[^>]*class="[^"]*\bb_algo\b[^"]*"[^>]*>([\s\S]*?)(?=<li\b[^>]*class="[^"]*\bb_algo\b|<li\b[^>]*class="[^"]*\bb_pag\b|<\/ol>|$)/gi
const BING_TITLE_PATTERN = /<h2\b[^>]*>[\s\S]*?<a\b([^>]*)>([\s\S]*?)<\/a>/i
const BING_SNIPPET_PATTERN =
  /<div\b[^>]*class="[^"]*\bb_caption\b[^"]*"[^>]*>[\s\S]*?<p\b[^>]*>([\s\S]*?)<\/p>/i
const ANCHOR_PATTERN = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi
const SNIPPET_PATTERN =
  /<(a|div|span)\b([^>]*\bclass\s*=\s*["'][^"']*\bresult__snippet\b[^"']*["'][^>]*)>([\s\S]*?)<\/\1>/i
const CHALLENGE_PATTERN =
  /anomaly-modal|challenge-form|Unfortunately,\s+bots\s+use\s+DuckDuckGo|detected\s+unusual\s+traffic|verify\s+you\s+are\s+human|captcha/i

function buildAttempts(options: WebSearchOptions): SearchAttempt[] {
  const primary = resolveEndpoint(options.endpoint ?? BING_ENDPOINT, 'primary')
  const fallback = resolveEndpoint(options.fallbackEndpoint ?? DUCKDUCKGO_ENDPOINT, 'fallback')
  const attempts: SearchAttempt[] = [{
    engine: engineLabel(primary),
    endpoint: primary,
  }]
  if (fallback !== primary) {
    attempts.push({ engine: engineLabel(fallback), endpoint: fallback })
  }
  return attempts
}

async function fetchSearchPage(
  endpoint: string,
  query: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  parentSignal: AbortSignal | undefined,
): Promise<string> {
  const url = new URL(endpoint)
  url.searchParams.set('q', query)
  if (isBingHost(url.hostname)) {
    url.searchParams.set('mkt', 'zh-CN')
    url.searchParams.set('setlang', 'zh-Hans')
  }
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  const forwardAbort = (): void => controller.abort()
  if (parentSignal?.aborted === true) {
    controller.abort()
  } else {
    parentSignal?.addEventListener('abort', forwardAbort, { once: true })
  }

  try {
    let response: Response
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        redirect: 'follow',
        signal: controller.signal,
        headers: {
          Accept: 'text/html,application/xhtml+xml',
          'Accept-Language': 'zh-CN,zh;q=0.9,en-US;q=0.7,en;q=0.6',
          'User-Agent': USER_AGENT,
        },
      })
    } catch (error: unknown) {
      if (parentSignal?.aborted === true) {
        throw new WebSearchError('ABORTED', 'Web search was cancelled.', { cause: error })
      }
      if (timedOut) {
        throw new WebSearchError(
          'TIMEOUT',
          `Search request timed out after ${timeoutMs}ms.`,
          { cause: error },
        )
      }
      throw new WebSearchError(
        'TRANSPORT_ERROR',
        `Search request failed: ${errorMessage(error)}`,
        { cause: error },
      )
    }

    if (!response.ok) {
      throw new WebSearchError(
        'HTTP_ERROR',
        `Search request failed with HTTP ${response.status}.`,
        { cause: response },
      )
    }
    return await response.text()
  } finally {
    clearTimeout(timer)
    parentSignal?.removeEventListener('abort', forwardAbort)
  }
}

function parseProviderResults(html: string, maximum: number): WebSearchResult[] {
  const bing = parseBingResults(html, maximum)
  if (bing.length > 0) return bing
  return parseDuckDuckGoResults(html, maximum)
}

function readDuckDuckGoSnippet(block: string): string {
  const match = SNIPPET_PATTERN.exec(block)
  if (match === null) return ''
  return cleanText(match[3] ?? '')
}

function resolveBingUrl(href: string): string | undefined {
  const decoded = decodeHtmlEntities(href).trim()
  if (decoded.length === 0) return undefined

  let absolute: URL
  try {
    absolute = new URL(decoded.startsWith('//') ? `https:${decoded}` : decoded, BING_ENDPOINT)
  } catch {
    return undefined
  }

  if (isBingHost(absolute.hostname) && absolute.pathname.startsWith('/ck/a')) {
    const target = absolute.searchParams.get('u')
    if (target !== null) {
      const unwrapped = decodeBingTarget(target)
      if (unwrapped !== undefined) return unwrapped
    }
  }

  return normalizeHttpUrl(absolute)
}

function resolveDuckDuckGoUrl(href: string): string | undefined {
  const decoded = decodeHtmlEntities(href).trim()
  if (decoded.length === 0) return undefined

  let absolute: URL
  try {
    absolute = new URL(decoded.startsWith('//') ? `https:${decoded}` : decoded, DUCKDUCKGO_ENDPOINT)
  } catch {
    return undefined
  }

  if (isDuckDuckGoHost(absolute.hostname)) {
    const target = absolute.searchParams.get('uddg')
      ?? absolute.searchParams.get('u')
      ?? absolute.searchParams.get('url')
    if (target !== null) {
      try {
        return normalizeHttpUrl(new URL(target))
      } catch {
        return undefined
      }
    }
  }

  return normalizeHttpUrl(absolute)
}

function decodeBingTarget(value: string): string | undefined {
  const candidates = value.startsWith('a1') ? [value.slice(2), value] : [value]
  for (const candidate of candidates) {
    const url = decodeBingTargetValue(candidate)
    if (url !== undefined) return url
  }
  return undefined
}

function decodeBingTargetValue(value: string): string | undefined {
  const decoded = tryDecodeURIComponent(value)
  if (decoded !== undefined) return normalizeHttpUrl(new URL(decoded))

  try {
    const normalized = value.replace(/-/g, '+').replace(/_/g, '/')
    const padding = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4))
    const text = Buffer.from(normalized + padding, 'base64').toString('utf8')
    return normalizeHttpUrl(new URL(text))
  } catch {
    return undefined
  }
}

function tryDecodeURIComponent(value: string): string | undefined {
  if (!value.includes('%')) return undefined
  try {
    return decodeURIComponent(value)
  } catch {
    return undefined
  }
}

function normalizeHttpUrl(url: URL): string | undefined {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  url.hash = ''
  return url.toString()
}

function isBingHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return host === 'bing.com' || host.endsWith('.bing.com')
}

function isDuckDuckGoHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return host === 'duckduckgo.com' || host.endsWith('.duckduckgo.com')
}

function engineLabel(endpoint: string): string {
  const host = new URL(endpoint).hostname.toLowerCase()
  if (isBingHost(host)) return 'Bing'
  if (isDuckDuckGoHost(host)) return 'DuckDuckGo'
  return host
}

function isChallengePage(html: string): boolean {
  return CHALLENGE_PATTERN.test(html)
}

function hasClass(attributes: string, className: string): boolean {
  const value = readAttribute(attributes, 'class')
  if (value === undefined) return false
  return value.split(/\s+/).includes(className)
}

function readAttribute(attributes: string, name: string): string | undefined {
  const pattern = new RegExp(
    `\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
    'i',
  )
  const match = pattern.exec(attributes)
  if (match === null) return undefined
  return match[1] ?? match[2] ?? match[3]
}

function cleanText(html: string): string {
  const withoutBlocks = html
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
  return decodeHtmlEntities(withoutBlocks.replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()
}

function decodeHtmlEntities(text: string): string {
  return text.replace(
    /&(?:#x([0-9a-f]+)|#([0-9]+)|([a-z][a-z0-9]+));/gi,
    (match, hex: string | undefined, decimal: string | undefined, named: string | undefined) => {
      if (hex !== undefined) return codePoint(Number.parseInt(hex, 16))
      if (decimal !== undefined) return codePoint(Number.parseInt(decimal, 10))
      if (named === undefined) return match
      return NAMED_ENTITIES[named.toLowerCase()] ?? match
    },
  )
}

function codePoint(value: number): string {
  if (!Number.isInteger(value) || value < 0 || value > 0x10ffff) return '\uFFFD'
  try {
    return String.fromCodePoint(value)
  } catch {
    return '\uFFFD'
  }
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  apos: "'",
  copy: '©',
  emsp: ' ',
  ensp: ' ',
  gt: '>',
  hellip: '…',
  ldquo: '“',
  lt: '<',
  mdash: '—',
  middot: '·',
  ndash: '–',
  nbsp: ' ',
  quot: '"',
  rdquo: '”',
  reg: '®',
  thinsp: ' ',
  trade: '™',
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

function resolveEndpoint(endpoint: string, label: string): string {
  let parsed: URL
  try {
    parsed = new URL(endpoint)
  } catch (error: unknown) {
    throw new WebSearchError(
      'INVALID_QUERY',
      `Web search ${label} endpoint is not a valid URL.`,
      { cause: error },
    )
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new WebSearchError(
      'INVALID_QUERY',
      `Web search ${label} endpoint must use http or https.`,
    )
  }
  return parsed.toString()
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
