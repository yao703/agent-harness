/**
 * Multi-provider web search client.
 *
 * Firecrawl is the primary provider because it can return page Markdown in the
 * same response. When a request fails (for example on 403 quota, 429 rate
 * limiting, or a network timeout) the client logs a warning and falls back to
 * the next provider. Every provider maps its own response onto the same
 * {@link WebSearchOutput} shape. Missing API keys are treated as provider
 * failures so failover still runs.
 */

import { load } from 'cheerio'
import { nativeFetch } from '../../providers/deepseek/transport.ts'
import type {
  AnySearchResponse,
  BochaWebSearchResponse,
  FirecrawlSearchResponse,
  WebSearchOutput,
  WebSearchResult,
} from './types.ts'

/** Stable categories for search failures. */
export type WebSearchErrorCode =
  | 'INVALID_QUERY'
  | 'MISSING_API_KEY'
  | 'ABORTED'
  | 'TIMEOUT'
  | 'TRANSPORT_ERROR'
  | 'HTTP_ERROR'
  | 'INVALID_RESPONSE'
  | 'ALL_PROVIDERS_FAILED'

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
  /** Fetch-compatible test seam; production uses the native HTTPS transport. */
  readonly fetch?: typeof fetch
  /** Firecrawl endpoint; defaults to the Firecrawl v2 search API. */
  readonly firecrawlEndpoint?: string
  /** Firecrawl API key; defaults to `FIRECRAWL_API_KEY` from the environment. */
  readonly firecrawlApiKey?: string
  /** Bocha endpoint; defaults to the Bocha web-search API. */
  readonly endpoint?: string
  /** Bocha API key; defaults to `BOCHA_API_KEY` from the environment. */
  readonly apiKey?: string
  /** DeepSeek endpoint; defaults to the DeepSeek search API. */
  readonly deepSeekEndpoint?: string
  /** DeepSeek API key; defaults to `DEEPSEEK_API_KEY` from the environment. */
  readonly deepSeekApiKey?: string
  /** AnySearch endpoint; defaults to the anonymous AnySearch API. */
  readonly anySearchEndpoint?: string
  /** DuckDuckGo Lite endpoint; defaults to the Lite HTML search page. */
  readonly duckDuckGoEndpoint?: string
  /** Maximum number of results, between 1 and 10; defaults to 5. */
  readonly maxResults?: number
  /** Per-provider request timeout in milliseconds; defaults to 12 seconds. */
  readonly timeoutMs?: number
  /** Cancellation from the active Agent task. */
  readonly signal?: AbortSignal
}

const FIRECRAWL_SEARCH_ENDPOINT = 'https://api.firecrawl.dev/v2/search'
const FIRECRAWL_RESULT_LIMIT = 5
const BOCHA_ENDPOINT = 'https://api.bochaai.com/v1/web-search'
const DEEPSEEK_SEARCH_ENDPOINT = 'https://api.deepseek.com/v1/tools/search'
const ANYSEARCH_ENDPOINT = 'https://api.anysearch.com/v1/search'
const DUCKDUCKGO_LITE_ENDPOINT = 'https://lite.duckduckgo.com/lite/'
const DEFAULT_MAX_RESULTS = 5
const DEFAULT_TIMEOUT_MS = 12_000
/** Wall-clock cap for one whole search, across all fallback providers. */
const DEFAULT_OVERALL_TIMEOUT_MS = 18_000
const DUCKDUCKGO_MAX_ATTEMPTS = 2
const DUCKDUCKGO_RETRY_DELAY_MS = 250
const MAX_QUERY_LENGTH = 400
const FRESHNESS = 'oneMonth'
const GLOSSARY_INTENT_PATTERN = /梗|什么意思|啥意思|为什么火|为何火|怎么火|meme/i
const DEFINITION_INTENT_PATTERN = /什么意思|啥意思|含义|定义/
const GLOSSARY_SOURCE_PATTERN = /知乎|百科/
const GLOSSARY_EXPLANATION_SUFFIX = ' 解释 出处 知乎 百科'
const GLOSSARY_DEFINITION_SUFFIX = ' 含义 出处 知乎 百科'
const ZHIHU_QUERY_PATTERN = /知乎|大V|回答数/i
const ZHIHU_SITE_HINT = 'site:zhihu.com'
const ZHIHU_SITE_PATTERN = /(?:^|\s)site:zhihu\.com(?=\s|$)/i
const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

/** Resolved values shared by every provider in one search call. */
interface ProviderContext {
  readonly maxResults: number
  readonly fetchImpl: typeof fetch
  readonly timeoutMs: number
  readonly signal: AbortSignal | undefined
  readonly options: WebSearchOptions
}

/** One HTTP request issued by a provider through the shared transport helper. */
interface HttpRequest {
  readonly provider: string
  readonly endpoint: string
  readonly method: 'GET' | 'POST'
  readonly apiKeyHint: string | undefined
  readonly headers: Readonly<Record<string, string>>
  readonly body: string | undefined
  readonly fetchImpl: typeof fetch
  readonly timeoutMs: number
  readonly signal: AbortSignal | undefined
}

interface Provider {
  readonly name: string
  readonly search: () => Promise<WebSearchResult[]>
}

/** Search the public web and return the top ranked results. */
export async function searchWeb(
  query: string,
  options: WebSearchOptions = {},
): Promise<WebSearchOutput> {
  const normalizedQuery = normalizeQuery(query)
  const providerQuery = addGlossaryHints(normalizedQuery)
  const maxResults = resolveMaxResults(options.maxResults)
  const timeoutMs = resolveTimeout(options.timeoutMs)
  const fetchImpl = resolveFetch(options.fetch)

  if (isAborted(options.signal)) {
    throw new WebSearchError('ABORTED', 'Web search was cancelled.')
  }

  const context: ProviderContext = {
    maxResults,
    fetchImpl,
    timeoutMs,
    signal: options.signal,
    options,
  }

  // Firecrawl 返回 markdown 正文，优先使用；其余 provider 依次降级。
  const providers: readonly Provider[] = [
    { name: 'Firecrawl', search: () => searchFirecrawl(providerQuery, context) },
    { name: 'DeepSeek', search: () => searchDeepSeek(providerQuery, context) },
    { name: 'AnySearch', search: () => searchAnySearch(providerQuery, context) },
    { name: 'Bocha', search: () => searchBocha(providerQuery, context) },
    { name: 'DuckDuckGo Lite', search: () => searchDuckDuckGoLite(providerQuery, context) },
  ]

  const failures: string[] = []
  let emptyResults: WebSearchResult[] | undefined
  const overallDeadline = Date.now() + DEFAULT_OVERALL_TIMEOUT_MS
  for (const [index, provider] of providers.entries()) {
    const leftMs = overallDeadline - Date.now()
    if (leftMs < 1_000) {
      failures.push(`${provider.name}: skipped (overall search timeout ${DEFAULT_OVERALL_TIMEOUT_MS}ms exceeded)`)
      break
    }
    try {
      const results = await withSearchDeadline(provider.search(), leftMs)
      if (results.length > 0) {
        return { query: normalizedQuery, results, resultCount: results.length }
      }

      emptyResults = results
      failures.push(`${provider.name}: returned no results`)
      const next = providers[index + 1]
      if (next !== undefined) {
        console.warn(
          `[web_search] ${provider.name} 未返回结果；自动降级到 ${next.name}。`,
        )
      }
    } catch (error: unknown) {
      if (error instanceof WebSearchError && error.code === 'ABORTED') throw error
      if (isAborted(options.signal)) {
        throw new WebSearchError('ABORTED', 'Web search was cancelled.', { cause: error })
      }

      const message = errorMessage(error)
      failures.push(`${provider.name}: ${message}`)
      const next = providers[index + 1]
      if (next !== undefined) {
        console.warn(
          `[web_search] ${provider.name} 搜索失败：${message}；自动降级到 ${next.name}。`,
        )
      }
    }
  }

  if (emptyResults !== undefined) {
    return { query: normalizedQuery, results: emptyResults, resultCount: 0 }
  }

  throw new WebSearchError(
    'ALL_PROVIDERS_FAILED',
    `All web search providers failed. ${failures.join(' | ')}`,
  )
}

/** Primary provider: Firecrawl v2 search returning title + snippet per hit. */
async function searchFirecrawl(
  query: string,
  context: ProviderContext,
): Promise<WebSearchResult[]> {
  const endpoint = resolveEndpoint(
    context.options.firecrawlEndpoint ?? FIRECRAWL_SEARCH_ENDPOINT,
  )
  const apiKey = resolveApiKey(
    context.options.firecrawlApiKey,
    'FIRECRAWL_API_KEY',
    'Firecrawl',
  )

  const payload = await postJson({
    provider: 'Firecrawl',
    endpoint,
    method: 'POST',
    apiKeyHint: 'FIRECRAWL_API_KEY',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      query,
      limit: FIRECRAWL_RESULT_LIMIT,
    }),
    fetchImpl: context.fetchImpl,
    timeoutMs: context.timeoutMs,
    signal: context.signal,
  })

  return parseFirecrawlResults(payload as FirecrawlSearchResponse, context.maxResults)
}

/** Fallback provider: DeepSeek tools search JSON API. */
async function searchDeepSeek(
  query: string,
  context: ProviderContext,
): Promise<WebSearchResult[]> {
  const endpoint = resolveEndpoint(
    context.options.deepSeekEndpoint ?? DEEPSEEK_SEARCH_ENDPOINT,
  )
  const apiKey = resolveApiKey(
    context.options.deepSeekApiKey,
    'DEEPSEEK_API_KEY',
    'DeepSeek',
  )

  const payload = await postJson({
    provider: 'DeepSeek',
    endpoint,
    method: 'POST',
    apiKeyHint: 'DEEPSEEK_API_KEY',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      query,
      count: context.maxResults,
    }),
    fetchImpl: context.fetchImpl,
    timeoutMs: context.timeoutMs,
    signal: context.signal,
  })

  return parseDeepSeekResults(payload, context.maxResults)
}

/** Fallback provider: one authenticated Bocha JSON POST per query. */
async function searchBocha(
  query: string,
  context: ProviderContext,
): Promise<WebSearchResult[]> {
  const endpoint = resolveEndpoint(context.options.endpoint ?? BOCHA_ENDPOINT)
  const apiKey = resolveApiKey(context.options.apiKey, 'BOCHA_API_KEY', 'Bocha')
  const payload = await postJson({
    provider: 'Bocha',
    endpoint,
    method: 'POST',
    apiKeyHint: 'BOCHA_API_KEY',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      query,
      count: context.maxResults,
      summary: true,
      freshness: FRESHNESS,
    }),
    fetchImpl: context.fetchImpl,
    timeoutMs: context.timeoutMs,
    signal: context.signal,
  })

  const code = payload.code
  if (code !== undefined && code !== 200) {
    const detail = typeof payload.msg === 'string' && payload.msg.trim().length > 0
      ? `: ${payload.msg.trim()}`
      : ''
    throw new WebSearchError(
      'HTTP_ERROR',
      `Bocha search failed with code ${String(code)}${detail}.`,
    )
  }
  return parseBochaResults(payload as BochaWebSearchResponse, context.maxResults)
}

/** Fallback provider: anonymous AnySearch JSON API. */
async function searchAnySearch(
  query: string,
  context: ProviderContext,
): Promise<WebSearchResult[]> {
  const endpoint = resolveEndpoint(context.options.anySearchEndpoint ?? ANYSEARCH_ENDPOINT)
  const payload = await postJson({
    provider: 'AnySearch',
    endpoint,
    method: 'POST',
    apiKeyHint: undefined,
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({ query, max_results: context.maxResults }),
    fetchImpl: context.fetchImpl,
    timeoutMs: context.timeoutMs,
    signal: context.signal,
  })

  if (payload.code !== 0) {
    const message = payload.message ?? payload.msg
    const detail = typeof message === 'string' && message.trim().length > 0
      ? `: ${message.trim()}`
      : ''
    throw new WebSearchError(
      'HTTP_ERROR',
      `AnySearch search failed with code ${String(payload.code)}${detail}.`,
    )
  }
  return parseAnySearchResults(payload as AnySearchResponse, context.maxResults)
}

/** Fallback provider: DuckDuckGo Lite HTML results. */
async function searchDuckDuckGoLite(
  query: string,
  context: ProviderContext,
): Promise<WebSearchResult[]> {
  const endpoint = new URL(
    resolveEndpoint(context.options.duckDuckGoEndpoint ?? DUCKDUCKGO_LITE_ENDPOINT),
  )
  endpoint.searchParams.set('q', query)
  const request: HttpRequest = {
    provider: 'DuckDuckGo Lite',
    endpoint: endpoint.toString(),
    method: 'GET',
    apiKeyHint: undefined,
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    },
    body: undefined,
    fetchImpl: context.fetchImpl,
    timeoutMs: context.timeoutMs,
    signal: context.signal,
  }

  let lastError: unknown
  for (let attempt = 0; attempt < DUCKDUCKGO_MAX_ATTEMPTS; attempt += 1) {
    try {
      return parseDuckDuckGoLite(await fetchText(request), context.maxResults)
    } catch (error: unknown) {
      if (error instanceof WebSearchError && error.code === 'ABORTED') throw error
      lastError = error
      if (!isRetryableNetworkError(error) || attempt + 1 >= DUCKDUCKGO_MAX_ATTEMPTS) break
      await delay(DUCKDUCKGO_RETRY_DELAY_MS, context.signal)
      if (isAborted(context.signal)) {
        throw new WebSearchError('ABORTED', 'Web search was cancelled.')
      }
    }
  }

  if (lastError instanceof WebSearchError) throw lastError
  throw new WebSearchError(
    'TRANSPORT_ERROR',
    `DuckDuckGo Lite search failed: ${errorMessage(lastError)}`,
    { cause: lastError },
  )
}

/**
 * Extract ranked pages from one Firecrawl v2 response envelope.
 *
 * Firecrawl may return a `description` or only scraped `markdown`; the latter
 * is truncated to 500 characters so search results do not flood the model.
 * Exported for tests; accepts the provider's decoded JSON body.
 */
export function parseFirecrawlResults(
  payload: FirecrawlSearchResponse,
  maximum = DEFAULT_MAX_RESULTS,
): WebSearchResult[] {
  const web = payload.data?.web
  if (web === undefined) {
    throw new WebSearchError(
      'INVALID_RESPONSE',
      'Firecrawl search response did not contain data.web.',
    )
  }
  if (!Array.isArray(web)) {
    throw new WebSearchError(
      'INVALID_RESPONSE',
      'Firecrawl search response contained a non-array data.web.',
    )
  }

  const results: WebSearchResult[] = []
  const seen = new Set<string>()

  for (const page of web) {
    if (results.length >= maximum) break
    if (!isRecord(page)) continue
    const title = typeof page.title === 'string' ? cleanText(page.title) : ''
    const url = typeof page.url === 'string' ? normalizeHttpUrl(page.url) : undefined
    if (title.length === 0 || url === undefined || seen.has(url)) continue

    const description = typeof page.description === 'string'
      ? cleanText(page.description)
      : ''
    const markdown = typeof page.markdown === 'string'
      ? cleanText(page.markdown).slice(0, 500)
      : ''
    seen.add(url)
    results.push({
      title,
      url,
      snippet: description.length > 0 ? description : markdown,
    })
  }

  return results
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

/**
 * Extract ranked pages from a DeepSeek search response.
 *
 * The official `tools/search` endpoint returns `data` holding a result array,
 * while gateways may wrap it under `data.results`. This parser accepts both
 * without depending on gateway-specific fields.
 */
export function parseDeepSeekResults(
  payload: Record<string, unknown>,
  maximum = DEFAULT_MAX_RESULTS,
): WebSearchResult[] {
  const data = payload['data']
  let items: readonly unknown[] | undefined

  if (Array.isArray(data)) {
    items = data
  } else if (isRecord(data)) {
    const results = data['results']
    if (Array.isArray(results)) {
      items = results
    } else {
      const webPages = data['webPages']
      if (isRecord(webPages)) {
        const value = webPages['value']
        if (Array.isArray(value)) items = value
      }
    }
  } else {
    const results = payload['results']
    if (Array.isArray(results)) items = results
  }

  if (items === undefined) {
    throw new WebSearchError(
      'INVALID_RESPONSE',
      'DeepSeek search response did not contain a recognizable result array '
        + '(data, data.results, or data.webPages.value).',
    )
  }

  const results: WebSearchResult[] = []
  const seen = new Set<string>()

  for (const item of items) {
    if (results.length >= maximum) break
    if (!isRecord(item)) continue
    const title = firstString(item, ['title', 'name']) ?? ''
    const url = normalizeHttpUrl(firstString(item, ['url', 'link']) ?? '')
    if (title.length === 0 || url === undefined || seen.has(url)) continue

    seen.add(url)
    results.push({
      title: cleanText(title),
      url,
      snippet: cleanText(firstString(item, ['snippet', 'summary', 'content']) ?? ''),
    })
  }

  return results
}

/**
 * Extract ranked pages from one AnySearch response envelope.
 *
 * Exported for tests; accepts the provider's decoded JSON body.
 */
export function parseAnySearchResults(
  payload: AnySearchResponse,
  maximum = DEFAULT_MAX_RESULTS,
): WebSearchResult[] {
  const items = extractAnySearchItems(payload.data)
  if (items === undefined) {
    throw new WebSearchError(
      'INVALID_RESPONSE',
      'AnySearch search response did not contain a recognizable result array '
        + '(data, data.results, data.webPages, data.items, or data.list).',
    )
  }

  const results: WebSearchResult[] = []
  const seen = new Set<string>()

  for (const item of items) {
    if (results.length >= maximum) break
    if (!isRecord(item)) continue
    const title = typeof item['title'] === 'string' ? cleanText(item['title']) : ''
    const url = typeof item['url'] === 'string' ? normalizeHttpUrl(item['url']) : undefined
    if (title.length === 0 || url === undefined || seen.has(url)) continue

    seen.add(url)
    results.push({
      title,
      url,
      snippet: typeof item['snippet'] === 'string' ? cleanText(item['snippet']) : '',
    })
  }

  return results
}

/** Accept a flat array or common nested result envelopes. */
function extractAnySearchItems(data: unknown): readonly unknown[] | undefined {
  if (Array.isArray(data)) return data
  if (!isRecord(data)) return undefined

  for (const key of ['results', 'items', 'list'] as const) {
    const candidate = data[key]
    if (Array.isArray(candidate)) return candidate
  }

  const webPages = data['webPages']
  if (Array.isArray(webPages)) return webPages
  if (isRecord(webPages)) {
    const value = webPages['value']
    if (Array.isArray(value)) return value
  }

  return undefined
}

/**
 * Extract ranked pages from one DuckDuckGo Lite HTML page.
 *
 * Exported for tests; accepts the provider's decoded HTML body.
 */
export function parseDuckDuckGoLite(
  html: string,
  maximum = DEFAULT_MAX_RESULTS,
): WebSearchResult[] {
  const $ = load(html)
  const results: WebSearchResult[] = []
  const seen = new Set<string>()

  for (const element of $('a.result-link').toArray()) {
    if (results.length >= maximum) break
    const link = $(element)
    const title = cleanText(link.text())
    const url = resolveDuckDuckGoUrl(link.attr('href'))
    if (title.length === 0 || url === undefined || seen.has(url)) continue

    const row = link.closest('tr')
    const snippet = cleanText(row.nextAll('tr').find('.result-snippet').first().text())
    seen.add(url)
    results.push({ title, url, snippet })
  }

  return results
}

/** Resolve a Lite result link, unwrapping DuckDuckGo redirect URLs. */
function resolveDuckDuckGoUrl(href: string | undefined): string | undefined {
  if (href === undefined || href.trim().length === 0) return undefined
  const trimmed = href.trim()
  const absolute = trimmed.startsWith('//') ? `https:${trimmed}` : trimmed

  let url: URL
  try {
    url = new URL(absolute, DUCKDUCKGO_LITE_ENDPOINT)
  } catch {
    return undefined
  }

  if (url.hostname === 'duckduckgo.com' || url.hostname.endsWith('.duckduckgo.com')) {
    const target = url.searchParams.get('uddg')
    if (target !== null) return normalizeHttpUrl(target)
  }
  return normalizeHttpUrl(url.toString())
}

/** POST JSON and decode a JSON object body. */
async function postJson(request: HttpRequest): Promise<Record<string, unknown>> {
  const text = await fetchText(request)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error: unknown) {
    throw new WebSearchError(
      'INVALID_RESPONSE',
      `${request.provider} search returned a non-JSON response.`,
      { cause: error },
    )
  }
  if (!isRecord(parsed)) {
    throw new WebSearchError(
      'INVALID_RESPONSE',
      `${request.provider} search returned an unexpected JSON payload.`,
    )
  }
  return parsed
}

/** Fetch text with per-provider timeout, cancellation, and error mapping. */
async function fetchText(request: HttpRequest): Promise<string> {
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, request.timeoutMs)
  const forwardAbort = (): void => controller.abort()
  if (isAborted(request.signal)) {
    controller.abort()
  } else {
    request.signal?.addEventListener('abort', forwardAbort, { once: true })
  }

  try {
    let response: Response
    try {
      response = await request.fetchImpl(request.endpoint, {
        method: request.method,
        redirect: 'follow',
        signal: controller.signal,
        headers: request.headers,
        ...(request.body === undefined ? {} : { body: request.body }),
      })
    } catch (error: unknown) {
      if (isAborted(request.signal)) {
        throw new WebSearchError('ABORTED', 'Web search was cancelled.', { cause: error })
      }
      if (timedOut) {
        throw new WebSearchError(
          'TIMEOUT',
          `${request.provider} search request timed out after ${request.timeoutMs}ms.`,
          { cause: error },
        )
      }
      throw new WebSearchError(
        'TRANSPORT_ERROR',
        `${request.provider} search request failed: ${errorMessage(error)}`,
        { cause: error },
      )
    }

    const text = await response.text()
    if (!response.ok) {
      throw new WebSearchError(
        'HTTP_ERROR',
        httpFailureMessage(request.provider, request.apiKeyHint, response.status, text),
      )
    }
    return text
  } finally {
    clearTimeout(timer)
    request.signal?.removeEventListener('abort', forwardAbort)
  }
}

function httpFailureMessage(
  provider: string,
  apiKeyHint: string | undefined,
  status: number,
  body: string,
): string {
  const detail = providerMessage(body)
  const suffix = detail === undefined ? '' : `: ${detail}`
  const hint = (status === 401 || status === 403) && apiKeyHint !== undefined
    ? ` Check ${apiKeyHint}.`
    : ''
  return `${provider} search failed with HTTP ${status}${suffix}.${hint}`
}

function providerMessage(body: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body)
    if (isRecord(parsed)) {
      const message = parsed.msg ?? parsed.message ?? parsed.detail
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

function firstString(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim().length > 0) {
      return value
    }
  }
  return undefined
}

/** Append definition-oriented terms to slang queries before provider calls. */
const TOP_VOTED_ANSWER_PATTERN = /(高赞|最高赞|获赞最高|赞同最高|赞同最多|最多赞同|最高赞同|most voted|top answer|top voted answer|highest voteup|most upvoted|most upvotes|most voted answer)/i
const TOP_VOTED_ANSWER_SUFFIX = 'top answer most voted answer highest voteup answer list 赞同最高 高赞回答 回答列表'

function addTopVotedAnswerHints(query: string): string {
  if (!TOP_VOTED_ANSWER_PATTERN.test(query)) return query
  if (/top answer|most voted|highest voteup|most upvoted|高赞回答|回答列表/i.test(query)) return query
  const suffixCost = TOP_VOTED_ANSWER_SUFFIX.length + 1
  const room = MAX_QUERY_LENGTH - suffixCost
  if (room < 8) return query
  const trimmed = query.trimEnd()
  const base = trimmed.length <= room ? trimmed : trimmed.slice(0, room).trimEnd()
  return `${base} ${TOP_VOTED_ANSWER_SUFFIX}`
}

function addGlossaryHints(query: string): string {
  const rewritten = addGlossarySuffix(query)
  const withChartDataHints = addChartDataSourceHints(rewritten)
  const withTopVotedHints = addTopVotedAnswerHints(withChartDataHints)
  if (!ZHIHU_QUERY_PATTERN.test(query)) return withTopVotedHints
  if (ZHIHU_SITE_PATTERN.test(withTopVotedHints)) return withTopVotedHints

  const withSiteHint = `${withTopVotedHints.trimEnd()} ${ZHIHU_SITE_HINT}`
  if (withSiteHint.length <= MAX_QUERY_LENGTH) return withSiteHint
  const available = MAX_QUERY_LENGTH - ZHIHU_SITE_HINT.length - 1
  if (available <= 0) return withTopVotedHints
  return `${withTopVotedHints.slice(0, available).trimEnd()} ${ZHIHU_SITE_HINT}`
}


const CHART_COMPARISON_PATTERN =
  /(chart|figure|plot|line\s*chart|curve|折线|曲线|图表|图).*(compare|comparison|higher|lower|above|below|比较|高于|低于)|(compare|comparison|higher|lower|above|below|比较|高于|低于).*(chart|figure|plot|curve|折线|曲线|图表|图)/i

const CHART_DATA_SOURCE_SUFFIX =
  'source data table csv json logs notebook results metrics series dataset'

function addChartDataSourceHints(query: string): string {
  if (!CHART_COMPARISON_PATTERN.test(query)) return query
  if (/source\s+data|table|csv|json|logs|notebook|metrics|series|dataset/i.test(query)) return query

  const available = MAX_QUERY_LENGTH - CHART_DATA_SOURCE_SUFFIX.length - 1
  if (available <= 0) return query
  return `${query.slice(0, available).trimEnd()} ${CHART_DATA_SOURCE_SUFFIX}`
}

function addGlossarySuffix(query: string): string {
  if (!GLOSSARY_INTENT_PATTERN.test(query)) return query
  if (GLOSSARY_SOURCE_PATTERN.test(query)) return query

  const suffix = DEFINITION_INTENT_PATTERN.test(query)
    ? GLOSSARY_DEFINITION_SUFFIX
    : GLOSSARY_EXPLANATION_SUFFIX
  const available = MAX_QUERY_LENGTH - suffix.length
  if (available <= 0) return query
  return `${query.slice(0, available).trimEnd()}${suffix}`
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

function withSearchDeadline<T>(pending: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`search deadline (${Math.round(ms / 1000)}s) exceeded`)), ms)
  })
  pending.catch(() => undefined)
  return Promise.race([pending, expired]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}
function resolveApiKey(value: string | undefined, name: string, provider: string): string {
  const apiKey = (value ?? process.env[name] ?? '').trim()
  if (apiKey.length === 0) {
    throw new WebSearchError(
      'MISSING_API_KEY',
      `${provider} web search requires the ${name} environment variable.`,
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
  return fetchImpl ?? nativeFetch
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Read abort state through a call so control-flow narrowing cannot hide it. */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

/** Retry only transient transport failures, not HTTP or response errors. */
function isRetryableNetworkError(error: unknown): boolean {
  if (!(error instanceof WebSearchError)) return true
  return error.code === 'TRANSPORT_ERROR' || error.code === 'TIMEOUT'
}

/** Wait before a retry, waking early when the task is cancelled. */
function delay(milliseconds: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise(resolve => {
    if (isAborted(signal)) {
      resolve()
      return
    }
    const timer = setTimeout(finish, milliseconds)
    function finish(): void {
      clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    signal?.addEventListener('abort', finish, { once: true })
  })
}
