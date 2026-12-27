/**
 * Fetch and clean one public web page.
 *
 * The implementation uses the native HTTPS transport and a single abort
 * controller
 * shared by the timeout and the Agent task signal. HTTP status failures are
 * translated into short, model-readable messages so the Agent can try another
 * search result instead of retrying an unusable link.
 */

import { nativeFetch } from '../../providers/deepseek/transport.ts'
import { cleanHtml, cleanPlainText } from './html.ts'
import { collectDataFiles, describeDataFiles } from './data-files.ts'
import { describeHostBlock, rememberHostFailure } from './host-memory.ts'
import { isAssetUrl, looksLikeSpaShell, unwrapReaderProxy } from './url-kind.ts'
import { describeListingPage } from './listing.ts'
import { scrapeWithFirecrawl } from './scrape.ts'
import { WebFetchError } from './types.ts'
import type { WebFetchOptions, WebFetchOutput } from './types.ts'

const DEFAULT_TIMEOUT_MS = 20_000
const DEFAULT_MAX_CHARS = 8_000
/** Body text kept per page so later offsets can be served without refetching. */
const EXTRACT_CHARS = 40_000
const PAGE_CACHE_TTL_MS = 10 * 60 * 1000
const PAGE_CACHE_MAX_ENTRIES = 24
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) '
  + 'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const MOBILE_USER_AGENT =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) '
  + 'AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'
const WECHAT_USER_AGENT =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) '
  + 'AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 '
  + 'MicroMessenger/8.0.50(0x1800323c) NetType/WIFI Language/zh_CN'
const DEFAULT_ACCEPT_LANGUAGE = 'zh-CN,zh;q=0.9'
const DEFAULT_REFERER = 'https://www.zhihu.com/'

/**
 * Fetch one page for the model.
 *
 * A direct read is tried first. When the site answers with a bot challenge, an
 * unsupported content type (PDF) or a transport failure, the page is scraped
 * through Firecrawl instead, so official documents stay readable.
 */
export async function fetchWebPage(
  url: string,
  options: WebFetchOptions = {},
): Promise<WebFetchOutput> {
  const target = normalizeFetchUrl(url)
  const unwrapped = unwrapReaderProxy(target)
  if (isAssetUrl(unwrapped)) {
    throw new WebFetchError(
      'ASSET_URL',
      '该 URL 是图片或媒体资源，web_fetch 只能读网页文本；需要看图请改用 image_analyzer。',
    )
  }
  const maxChars = resolvePositive(options.maxChars, DEFAULT_MAX_CHARS)
  const offset = resolveOffset(options.offset)
  let page = readPageCache(target)
  if (page === undefined) {
    try {
      page = await fetchDirect(target, {
        ...options,
        maxChars: Math.max(maxChars, EXTRACT_CHARS),
      })
    } catch (error: unknown) {
      if (!isScrapeableFailure(error)) throw error
      page = await tryFirecrawlScrape(
        target,
        resolvePositive(options.timeoutMs, DEFAULT_TIMEOUT_MS),
        EXTRACT_CHARS,
        options.signal,
        options.fetch ?? nativeFetch,
      )
      if (page === undefined) throw error
    }
    writePageCache(target, page)
  }
  return projectPage(page, offset, maxChars)
}

interface CachedPage {
  readonly page: WebFetchOutput
  readonly storedAt: number
}

const pageCache = new Map<string, CachedPage>()

/** Serve a page already read in this process, so offsets cost no request. */
function readPageCache(url: string): WebFetchOutput | undefined {
  const hit = pageCache.get(url)
  if (hit === undefined) return undefined
  if (Date.now() - hit.storedAt > PAGE_CACHE_TTL_MS) {
    pageCache.delete(url)
    return undefined
  }
  return hit.page
}

function writePageCache(url: string, page: WebFetchOutput): void {
  if (pageCache.size >= PAGE_CACHE_MAX_ENTRIES) {
    const oldest = pageCache.keys().next().value
    if (oldest !== undefined) pageCache.delete(oldest)
  }
  pageCache.set(url, { page, storedAt: Date.now() })
}

/**
 * Slice one cached body. Long pages are disclosed progressively: the model gets
 * a compact window plus the offset that continues it, instead of a silent cut.
 */
/** Lines that carry no page-specific meaning and repeat on every page of a site. */
const BOILERPLATE_LINE = [
  /^skip to (?:the )?(?:main )?content$/i,
  /an official website of the united states government/i,
  /official websites? use \.gov/i,
  /\.gov website belongs to an official government/i,
  /secure \.gov websites? use https/i,
  /share sensitive information only on official/i,
  /^a$|^lock \($|^\)$/i,
  /^here.{0,3}s how you know$/i,
  /^(?:organization in the united states\.?|secure websites\.?)$/i,
  /^\)?\s*or https:\/\/ means you/i,
  /^breadcrumb$/i,
]

/** True when a block carries aligned value rows, i.e. it is a table. */
function looksTabular(block: string): boolean {
  const lines = block.split('\n').filter(line => line.trim().length > 0)
  if (lines.length < 2) return false
  const piped = lines.filter(line => (line.match(/\|/g) ?? []).length >= 2)
  if (piped.length >= 2) return true
  const aligned = lines.filter(line => {
    const cells = line.split(/\s{2,}|\t/).filter(cell => cell.trim().length > 0)
    return cells.length >= 3 && cells.filter(cell => /\d/.test(cell)).length >= 2
  })
  return aligned.length >= 3
}

/** Drop site chrome so it cannot crowd out the content a question needs. */
function stripBoilerplate(text: string): string[] {
  return text
    .split('\n')
    .filter(line => {
      const trimmed = line.trim()
      if (trimmed.length === 0 || trimmed.length > 240) return true
      return !BOILERPLATE_LINE.some(pattern => pattern.test(trimmed))
    })
    .join('\n')
    .split(/\n{2,}/)
}

/**
 * Order a page by information density: tables first, then narrative.
 *
 * Long reports and government table pages bury the numbers a question needs
 * behind pages of prose, so a first slice is all narrative and the same page
 * has to be fetched again for the table. Leading with tabular blocks makes one
 * fetch enough for table questions; pages without a table are returned as-is.
 */
export function orderForReading(text: string): string {
  const kept = stripBoilerplate(text).filter(block => block.trim().length > 0)
  const tables = kept.filter(block => looksTabular(block))
  const prose = kept.filter(block => !looksTabular(block))
  const stripped = kept.join('\n\n')
  if (tables.length === 0) return stripped === text ? text : stripped
  return [...tables, ...prose].join('\n\n')
}

function projectPage(
  page: WebFetchOutput,
  offset: number,
  maxChars: number,
): WebFetchOutput {
  const full = orderForReading(page.text)
  const from = Math.min(offset, full.length)
  const slice = full.slice(from, from + maxChars)
  const end = from + slice.length
  const more = end < full.length
  return {
    ...page,
    text: slice,
    textLength: full.length,
    truncated: page.truncated || more,
    totalChars: full.length,
    ...(more ? { nextOffset: end } : {}),
  }
}

function resolveOffset(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) return 0
  return Math.floor(value)
}

/** Whether a direct-read failure is worth retrying through Firecrawl. */
function isScrapeableFailure(error: unknown): boolean {
  if (!(error instanceof WebFetchError)) return false
  switch (error.code) {
    case 'UNSUPPORTED_CONTENT':
    case 'BLOCKED':
    case 'TRANSPORT_ERROR':
    case 'UNREACHABLE_HOST':
    case 'HTTP_ERROR':
      return true
    default:
      return false
  }
}

/** Read one page directly over HTTPS and clean it. */
async function fetchDirect(
  url: string,
  options: WebFetchOptions = {},
): Promise<WebFetchOutput> {
  const target = normalizeFetchUrl(url)
  const fetchImpl = options.fetch ?? nativeFetch
  const timeoutMs = resolvePositive(options.timeoutMs, DEFAULT_TIMEOUT_MS)
  const maxChars = resolvePositive(options.maxChars, DEFAULT_MAX_CHARS)
  const blockedHost = describeHostBlock(target)
  if (blockedHost !== undefined) {
    throw new WebFetchError('HOST_BLOCKED', blockedHost)
  }
  const parentSignal = options.signal

  if (parentSignal?.aborted === true) {
    throw new WebFetchError('ABORTED', 'Web fetch was cancelled.')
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
    const asofCutoff = zhihuAsofCutoff(target)
    if (asofCutoff !== undefined) {
      const summary = await fetchZhihuAnswerAsof(fetchImpl, target, asofCutoff, controller.signal)
      if (summary !== undefined) {
        return {
          url: target,
          finalUrl: target,
          status: 200,
          contentType: 'application/json',
          title: '\u77e5\u4e4e\u7edf\u8ba1',
          text: summary,
          textLength: summary.length,
          truncated: false,
        }
      }
    }

    let response: Response
    try {
      response = await fetchWithZhihuFallback(fetchImpl, target, controller.signal)
    } catch (error: unknown) {
      const failure = classifyRequestFailure(error, parentSignal, timedOut, timeoutMs)
      if (failure.code === 'TRANSPORT_ERROR') {
        rememberHostFailure(target, 'transport', errorMessage(error))
      } else if (failure.code === 'TIMEOUT') {
        rememberHostFailure(target, 'timeout', `超过 ${timeoutMs}ms 无响应`)
      }
      throw failure
    }

    if (response.status === 403 || response.status === 429 || response.status === 503) {
      rememberHostFailure(target, 'blocked', 'HTTP 403/429/503 拒绝访问或反爬')
    }
    if (response.status === 502) {
      rememberHostFailure(target, 'gateway', 'HTTP 502 网关错误')
    }

    if (!response.ok) {
      throw new WebFetchError(
        'HTTP_ERROR',
        httpStatusMessage(response.status, response.statusText),
        { cause: response },
      )
    }

    const contentType = response.headers.get('content-type') ?? ''
    if (!isSupportedContentType(contentType)) {
      throw new WebFetchError(
        'UNSUPPORTED_CONTENT',
        `网页返回了不支持的内容类型：${contentType}。请选择 HTML 或纯文本页面。`,
        { cause: response },
      )
    }

    let body: string
    try {
      body = await response.text()
    } catch (error: unknown) {
      throw classifyRequestFailure(error, parentSignal, timedOut, timeoutMs)
    }

    const compacted = compactZhihuAnswers(target, body)
    if (compacted !== undefined) {
      return {
        url: target,
        finalUrl: response.url.length > 0 ? response.url : target,
        status: response.status,
        contentType,
        title: compacted.title,
        text: compacted.text,
        textLength: compacted.text.length,
        truncated: false,
      }
    }

    const memberSummary = isZhihuMemberApi(target) ? compactZhihuMember(body) : undefined
    if (memberSummary !== undefined) {
      return {
        url: target,
        finalUrl: response.url.length > 0 ? response.url : target,
        status: response.status,
        contentType,
        title: '\u77e5\u4e4e\u7528\u6237\u7edf\u8ba1',
        text: memberSummary,
        textLength: memberSummary.length,
        truncated: false,
      }
    }

    const cleaned = isHtmlContentType(contentType) || looksLikeHtml(body)
      ? cleanHtml(body, EXTRACT_CHARS)
      : cleanPlainText(body, EXTRACT_CHARS)
    const fileNote = describeDataFiles(collectDataFiles(body, target))

    const finalUrl = response.url.length > 0 ? response.url : target
    if (looksLikeSpaShell(body, cleaned.textLength)) {
      rememberHostFailure(target, 'shell', '前端渲染空壳，静态抓取无正文')
      throw new WebFetchError(
        'UNSUPPORTED_CONTENT',
        '该页面由前端脚本渲染，静态抓取没有正文。',
      )
    }
    if (isBlockedPublicPage(target, finalUrl, cleaned.title, body, cleaned.textLength)) {
      throw new WebFetchError(
        'BLOCKED',
        '该页面要求登录、访客验证或验证码；公开抓取未获得有效正文，请换用其他公开来源，不要根据登录页或空页面推断。',
        { cause: response },
      )
    }
    const imageUrls = extractPublicImageUrls(body, target)
    const imageNote = imageUrls.length > 0 ? `\nimages=${imageUrls.join(', ')}` : ''
    const listingNote = describeListingPage(target, body)

    return {
      url: target,
      finalUrl,
      status: response.status,
      contentType,
      title: cleaned.title,
      text: fileNote + listingNote + cleaned.text + imageNote,
      textLength: listingNote.length + cleaned.textLength + imageNote.length,
      truncated: cleaned.truncated,
    }
  } finally {
    clearTimeout(timer)
    parentSignal?.removeEventListener('abort', forwardAbort)
  }
}



function extractPublicImageUrls(body: string, baseUrl: string): string[] {
  const urls = new Set<string>()

  const add = (raw: string) => {
    const value = raw.trim()
    if (!value) return
    try {
      urls.add(new URL(value, baseUrl).toString())
    } catch {
      if (/^https?:\/\//i.test(value)) urls.add(value)
    }
  }

  const imgMatches = body.matchAll(/<img[^>]+(?:src|srcset)=["']([^"']+)["']/gi)
  for (const match of imgMatches) add(match[1])

  const markdownMatches = body.matchAll(/!\[[^\]]*\]\((https?:[^)\s]+)/gi)
  for (const match of markdownMatches) add(match[1])

  return [...urls].filter(url => /^https?:\/\//i.test(url)).slice(0, 8)
}

function isBlockedPublicPage(
  url: string,
  finalUrl: string,
  title: string,
  body: string,
  textLength: number,
): boolean {
  const location = `${url} ${finalUrl} ${title}`.toLowerCase()
  const head = body.slice(0, 1000).toLowerCase()
  const hardBlocked = /visitor\.passport|passport\.weibo|login\.weibo|验证码中间页|安全验证|captcha|interception|verify-identity/i.test(location)
  const loginWall = /visitor\.passport|passport\.weibo|login\.weibo|请登录|登录后查看|sign in to|verify your identity|安全验证|captcha/i.test(head)
  return hardBlocked || (loginWall && textLength === 0)
}

function shouldRetryAlternateUA(status: number): boolean {
  // 502 comes from the upstream gateway, so another User-Agent cannot help;
  // retrying it only burns another full timeout on a blocked host.
  return status === 403 || status === 429
}

async function fetchWithZhihuFallback(
  fetchImpl: typeof fetch,
  target: string,
  signal: AbortSignal,
): Promise<Response> {
  const first = await sendFetch(fetchImpl, target, USER_AGENT, signal)
  if (!isZhihuUrl(target) && shouldRetryAlternateUA(first.status)) {
    const alternate = await sendFetch(fetchImpl, target, MOBILE_USER_AGENT, signal)
    if (!shouldRetryAlternateUA(alternate.status)) return alternate
  }
  if (first.status !== 403 || !isZhihuUrl(target)) return first

  const wechat = await sendFetch(fetchImpl, target, WECHAT_USER_AGENT, signal)
  if (wechat.status !== 403) return wechat

  const mobileTarget = zhihuMobileUrl(target)
  if (mobileTarget === undefined) return wechat
  return sendFetch(fetchImpl, mobileTarget, WECHAT_USER_AGENT, signal)
}

async function sendFetch(
  fetchImpl: typeof fetch,
  url: string,
  userAgent: string,
  signal: AbortSignal,
): Promise<Response> {
  const headers: Record<string, string> = {
    Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8',
    'Accept-Language': DEFAULT_ACCEPT_LANGUAGE,
    Referer: DEFAULT_REFERER,
    'User-Agent': userAgent,
  }
  // Login-walled hosts: send the operator-provided cookie only to that host.
  const zhihuCookie = (process.env['ZHIHU_COOKIE'] ?? '').trim()
  if (zhihuCookie.length > 0 && isZhihuUrl(url)) {
    headers['Cookie'] = zhihuCookie
  }
  return fetchImpl(url, {
    method: 'GET',
    redirect: 'follow',
    headers,
    signal,
  })
}

function isZhihuUrl(url: string): boolean {
  const hostname = new URL(url).hostname.toLowerCase()
  return hostname === 'zhihu.com' || hostname.endsWith('.zhihu.com')
}

function zhihuMobileUrl(url: string): string | undefined {
  const parsed = new URL(url)
  const hostname = parsed.hostname.toLowerCase()
  if (hostname !== 'www.zhihu.com' && hostname !== 'zhihu.com') return undefined
  if (!parsed.pathname.startsWith('/people/')) return undefined
  const mobile = new URL(parsed.toString())
  mobile.hostname = 'm.zhihu.com'
  return mobile.toString()
}

/** True when the target is the Zhihu member profile endpoint. */
function isZhihuMemberApi(url: string): boolean {
  if (!isZhihuUrl(url)) return false
  return /^\/api\/v4\/members\/[^/]+$/.test(new URL(url).pathname)
}

/**
 * Compact a Zhihu member API payload into a one-line statistics summary so the
 * live counters survive the model's character budget instead of long avatar URLs.
 */
export function compactZhihuMember(body: string): string | undefined {
  let data: unknown
  try {
    data = JSON.parse(body)
  } catch {
    return undefined
  }
  if (typeof data !== 'object' || data === null) return undefined
  const record = data as Record<string, unknown>
  const fields: Array<[string, string]> = [
    ['answer_count', '\u56de\u7b54\u6570'],
    ['question_count', '\u63d0\u95ee\u6570'],
    ['article_count', '\u6587\u7ae0\u6570'],
    ['follower_count', '\u5173\u6ce8\u8005'],
    ['following_count', '\u5173\u6ce8\u4e86'],
  ]
  const parts: string[] = []
  for (const [key, label] of fields) {
    const raw = record[key]
    if (typeof raw === 'number') parts.push(`${label}=${raw}`)
  }
  if (parts.length === 0) return undefined
  const token = typeof record['url_token'] === 'string' ? record['url_token'] : ''
  const name = typeof record['name'] === 'string' ? record['name'] : ''
  return `zhihu_member ${token} ${name} ${parts.join(' ')} fetched_at=${new Date().toISOString()}`
}

function readVoteupCount(item: Record<string, unknown>): number {
  const nested = (path: string[]): unknown => {
    let cur: unknown = item
    for (const key of path) {
      if (typeof cur !== 'object' || cur === null) return undefined
      cur = (cur as Record<string, unknown>)[key]
    }
    return cur
  }

  const candidates: unknown[] = [
    item['voteup_count'],
    item['voteups_count'],
    nested(['voteup_info', 'voteup_count']),
    nested(['voteup_info', 'count']),
    nested(['voteup_info', 'voteupCount']),
    nested(['reaction', 'statistics', 'voteup_count']),
    nested(['reaction', 'statistics', 'voteupCount']),
    nested(['stats', 'voteup_count']),
    nested(['stats', 'voteupCount']),
  ]

  for (const raw of candidates) {
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw
    if (typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw))) {
      return Number(raw)
    }
  }
  return 0
}

const ZHIHU_ASOF_PATTERN = /^\/api\/v4\/members\/[^/]+\/answers$/

/** Cutoff (epoch seconds) requested through the `before=YYYY-MM-DD` hint. */
function zhihuAsofCutoff(url: string): number | undefined {
  if (!isZhihuUrl(url)) return undefined
  const parsed = new URL(url)
  if (!ZHIHU_ASOF_PATTERN.test(parsed.pathname)) return undefined
  const before = parsed.searchParams.get('before')
  if (before === null) return undefined
  if (!/^\d{4}-\d{2}-\d{2}$/.test(before)) return undefined
  const stamp = Date.parse(`${before}T23:59:59+08:00`)
  if (Number.isNaN(stamp)) return undefined
  return Math.floor(stamp / 1000)
}

/**
 * Count the items created before a cutoff by walking the created-sorted list.
 * The arithmetic stays in code so the model only has to read two numbers.
 */
async function fetchZhihuAnswerAsof(
  fetchImpl: typeof fetch,
  target: string,
  cutoffEpoch: number,
  signal: AbortSignal,
): Promise<string | undefined> {
  const base = new URL(target)
  base.searchParams.delete('before')
  base.searchParams.set('limit', '20')
  base.searchParams.set('sort_by', 'created')

  let total: number | undefined
  let after = 0
  let pages = 0
  let boundary = false
  const pageCap = 15

  for (let offset = 0; offset < pageCap * 20; offset += 20) {
    const pageUrl = new URL(base.toString())
    pageUrl.searchParams.set('offset', String(offset))
    const response = await sendFetch(fetchImpl, pageUrl.toString(), USER_AGENT, signal)
    if (!response.ok) break
    const body = await response.text()
    pages += 1
    let payload: unknown
    try {
      payload = JSON.parse(body)
    } catch {
      break
    }
    const record = payload as Record<string, unknown>
    const paging = record['paging'] as Record<string, unknown> | undefined
    if (total === undefined && paging !== undefined && typeof paging['totals'] === 'number') {
      total = paging['totals'] as number
    }
    const data = record['data']
    if (!Array.isArray(data) || data.length === 0) {
      boundary = true
      break
    }
    let reached = false
    for (const item of data) {
      const created = (item as Record<string, unknown>)['created_time']
      if (typeof created !== 'number') continue
      if (created > cutoffEpoch) after += 1
      else {
        reached = true
        break
      }
    }
    if (reached || data.length < 20) {
      boundary = true
      break
    }
  }

  if (total === undefined || !boundary) return undefined
  const cutoffDate = new Date(cutoffEpoch * 1000)
  const label = new Date(cutoffDate.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10)
  return `zhihu_answers_asof total=${total} cutoff=${label}(含当日23:59:59 UTC+8) count_before_cutoff=${total - after} after_cutoff=${after} pages_read=${pages}`
}

/** Validate and normalize an absolute HTTP(S) URL. */
export function normalizeFetchUrl(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    throw new WebFetchError('INVALID_URL', 'web_fetch requires a non-empty "url" argument.')
  }

  let candidate = trimmed
  if (candidate.startsWith('//')) {
    candidate = `https:${candidate}`
  } else if (!/^[a-z][a-z0-9+.-]*:/i.test(candidate)) {
    candidate = `https://${candidate}`
  }

  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    throw new WebFetchError('INVALID_URL', `Invalid URL: ${value}`)
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new WebFetchError(
      'INVALID_URL',
      `Unsupported URL protocol "${parsed.protocol}". Only HTTP and HTTPS are allowed.`,
    )
  }
  if (parsed.hostname.length === 0) {
    throw new WebFetchError('INVALID_URL', `Invalid URL: ${value}`)
  }
  assertPublicHost(parsed.hostname)
  parsed.hash = ''
  return parsed.toString()
}

/** Build the message returned to the model for an HTTP failure. */
export function httpStatusMessage(status: number, statusText: string): string {
  const suffix = statusText.trim().length === 0 ? '' : ` ${statusText.trim()}`
  switch (status) {
    case 401:
      return '网页需要登录或授权（HTTP 401），无法直接读取。'
    case 403:
      return '网页拒绝访问（HTTP 403），目标站点可能禁止自动抓取。'
    case 404:
      return '网页不存在（HTTP 404），请检查 URL 是否正确。'
    case 429:
      return '网页请求过于频繁（HTTP 429），请稍后重试或换一个链接。'
    default:
      return `网页请求失败（HTTP ${status}${suffix}）。`
  }
}

function classifyRequestFailure(
  error: unknown,
  parentSignal: AbortSignal | undefined,
  timedOut: boolean,
  timeoutMs: number,
): WebFetchError {
  if (parentSignal?.aborted === true) {
    return new WebFetchError('ABORTED', 'Web fetch was cancelled.', { cause: error })
  }
  if (timedOut) {
    return new WebFetchError('TIMEOUT', `网页请求超时（超过 ${timeoutMs}ms），请换一个链接或稍后重试。`, {
      cause: error,
    })
  }
  return new WebFetchError('TRANSPORT_ERROR', `网页请求失败：${errorMessage(error)}`, {
    cause: error,
  })
}

/**
 * Zhihu answer-list JSON carries every answer body, so the 2k-char cap cuts it
 * off before any created_time is visible. Return the paging totals plus one
 * timestamp per answer instead, which is what a "count as of date" question
 * actually needs.
 */
export function compactZhihuAnswers(
  url: string,
  body: string,
): { title: string; text: string } | undefined {
  let parsedUrl: URL
  try {
    parsedUrl = new URL(url)
  } catch {
    return undefined
  }
  const hostname = parsedUrl.hostname.toLowerCase()
  if (hostname !== 'zhihu.com' && !hostname.endsWith('.zhihu.com')) return undefined
  if (!/\/answers\/?$/.test(parsedUrl.pathname)) return undefined

  const sortParam = parsedUrl.searchParams.get('sort_by')
    ?? parsedUrl.searchParams.get('order_by')
  if (sortParam === null) return undefined

  let payload: unknown
  try {
    payload = JSON.parse(body)
  } catch {
    return undefined
  }
  if (typeof payload !== 'object' || payload === null) return undefined
  const record = payload as Record<string, unknown>
  const data = record['data']
  if (!Array.isArray(data)) return undefined

  const paging = record['paging']
  const total = typeof paging === 'object' && paging !== null
    ? (paging as Record<string, unknown>)['totals']
    : undefined
  const totalText = typeof total === 'number' ? String(total) : 'unknown'
  const offset = parsedUrl.searchParams.get('offset') ?? '0'
  const limit = parsedUrl.searchParams.get('limit') ?? String(data.length)

  const plainText = (value: unknown): string => {
    if (typeof value !== 'string') return ''
    return value
      .replace(/<[^>]*>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  }

  const mode = sortParam.toLowerCase()
  const isVoteMode = mode === 'voteups' || mode === 'voteup' || mode === 'votes'

  if (isVoteMode) {
    const entries: string[] = []
    for (const [index, rawItem] of data.entries()) {
      if (typeof rawItem !== 'object' || rawItem === null) continue
      const item = rawItem as Record<string, unknown>
      const question = item['question']
      const questionTitle = plainText(
        question !== null && typeof question === 'object'
          ? (question as Record<string, unknown>)['title']
          : item['question_title'],
      )
      const vote = readVoteupCount(item)
      const excerpt = plainText(item['excerpt'] ?? item['content']).slice(0, 80)
      if (questionTitle.length === 0 && excerpt.length === 0) continue
      entries.push(
        `rank=${index + 1} 赞同=${vote} 问题=${questionTitle || '无标题'} 摘要=${excerpt || '无摘要'}`,
      )
      if (entries.length >= 10) break
    }
    if (entries.length === 0) return undefined
    return {
      title: '知乎高赞回答列表',
      text: `zhihu_answers_highvote offset=${offset} limit=${limit} total=${totalText} `
        + `shown=${entries.length} 按赞同数降序：${entries.join(' | ')}`,
    }
  }

  const times: number[] = []
  for (const item of data) {
    if (typeof item !== 'object' || item === null) continue
    const created = (item as Record<string, unknown>)['created_time']
    if (typeof created === 'number') times.push(created)
  }
  if (times.length === 0) return undefined

  const dated = times.map((value) => {
    const beijing = new Date((value + 28_800) * 1000).toISOString().slice(0, 10)
    return `${value}=${beijing}`
  })

  return {
    title: '知乎回答分页（仅保留时间戳）',
    text: `zhihu_answers offset=${offset} limit=${limit} total=${totalText} `
      + `count=${times.length} 每项为 epoch=日期(UTC+8)：${dated.join(', ')}`,
  }
}

/**
 * Fall back to Firecrawl for content the native transport cannot read (PDFs and
 * other binaries). Returns undefined when the fallback is unavailable, so the
 * original error still explains the failure.
 */
async function tryFirecrawlScrape(
  url: string,
  timeoutMs: number,
  maxChars: number,
  signal: AbortSignal | undefined,
  fetchImpl: typeof fetch,
): Promise<WebFetchOutput | undefined> {
  try {
    const scraped = await scrapeWithFirecrawl(url, {
      timeoutMs,
      maxChars,
      fetch: fetchImpl,
      ...(signal === undefined ? {} : { signal }),
    })
    return {
      url,
      finalUrl: url,
      status: 200,
      contentType: 'text/markdown',
      title: scraped.title,
      text: scraped.text,
      textLength: scraped.text.length,
      truncated: scraped.text.length >= maxChars,
    }
  } catch (error: unknown) {
    console.error(`[web_fetch] Firecrawl 兜底不可用：${errorMessage(error)}`)
    return undefined
  }
}

function isSupportedContentType(contentType: string): boolean {
  if (contentType.trim().length === 0) return true
  const value = contentType.toLowerCase()
  if (value.startsWith('text/')) return true
  return value.includes('application/xhtml+xml')
    || value.includes('application/xml')
    || value.includes('application/json')
}

function isHtmlContentType(contentType: string): boolean {
  const value = contentType.toLowerCase()
  return value.includes('text/html')
    || value.includes('application/xhtml+xml')
    || value.includes('application/xml')
    || value.includes('text/xml')
}

function looksLikeHtml(value: string): boolean {
  const head = value.trimStart().slice(0, 500).toLowerCase()
  return head.startsWith('<!doctype html')
    || head.startsWith('<html')
    || head.includes('<head')
    || head.includes('<body')
}

function resolvePositive(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback
  return Math.floor(value)
}

function assertPublicHost(hostname: string): void {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host.endsWith('.internal')
    || isPrivateIpv4(host)
    || isPrivateIpv6(host)
  ) {
    throw new WebFetchError(
      'INVALID_URL',
      `Refusing to fetch a private or loopback address: ${hostname}`,
    )
  }
}

function isPrivateIpv4(host: string): boolean {
  const parts = host.split('.')
  if (parts.length !== 4) return false
  const [a, b, c, d] = parts.map(part => Number(part))
  if (
    a === undefined || b === undefined || c === undefined || d === undefined
    || !Number.isInteger(a) || !Number.isInteger(b)
    || !Number.isInteger(c) || !Number.isInteger(d)
    || a < 0 || a > 255 || b < 0 || b > 255 || c < 0 || c > 255 || d < 0 || d > 255
  ) {
    return false
  }

  return a === 0
    || a === 10
    || a === 127
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 192 && b === 0 && (c === 0 || c === 2))
    || (a === 198 && (b === 18 || b === 19))
    || (a === 198 && b === 51 && c === 100)
    || (a === 203 && b === 0 && c === 113)
    || a >= 224
}

function isPrivateIpv6(host: string): boolean {
  if (!host.includes(':')) return false
  if (host === '::' || host === '::1') return true
  if (/^f[cd][0-9a-f]{2}:/.test(host)) return true
  if (/^fe[89ab][0-9a-f]:/.test(host)) return true

  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host)
  return mapped !== null && isPrivateIpv4(mapped[1] ?? '')
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
