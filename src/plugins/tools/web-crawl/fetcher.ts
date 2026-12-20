/**
 * Fetch and parse one page for the web crawl tool.
 *
 * Raw HTML stays inside this module: callers receive cleaned body text plus
 * already-resolved absolute links. Fetch cancellation, timeouts, and the
 * public-host guard mirror the single-page web fetch tool.
 */

import { load } from 'cheerio'
import { nativeFetch } from '../../providers/deepseek/transport.ts'
import { describeHostBlock, rememberHostFailure } from '../web-fetch/host-memory.ts'
import { httpStatusMessage, normalizeFetchUrl } from '../web-fetch/fetch.ts'
import { cleanHtml, cleanPlainText } from '../web-fetch/html.ts'
import { describeListingPage } from '../web-fetch/listing.ts'
import { WebCrawlError } from './types.ts'

const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_MAX_CHARS = 8_000
const MAX_HTML_BYTES = 2_000_000
const MAX_TITLE_CHARS = 200
const USER_AGENT =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) '
  + 'AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'

const NON_PAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.7z', '.avi', '.bmp', '.css', '.csv', '.doc', '.docx', '.eot', '.gif',
  '.gz', '.ico', '.jpeg', '.jpg', '.js', '.json', '.m4a', '.mkv', '.mov',
  '.mp3', '.mp4', '.mpeg', '.ogg', '.otf', '.pdf', '.png', '.ppt', '.pptx',
  '.rar', '.rss', '.svg', '.tar', '.tgz', '.ttf', '.txt', '.wav', '.webm',
  '.webp', '.woff', '.woff2', '.xls', '.xlsx', '.xml', '.zip',
])

/** One fetched and parsed crawl page. */
export interface FetchedCrawlPage {
  /** Normalized URL requested by the crawler. */
  readonly url: string
  /** URL after redirects, when the fetch implementation exposes it. */
  readonly finalUrl: string
  /** Page title, or an empty string when the page has none. */
  readonly title: string
  /** Cleaned body text, truncated to the configured limit. */
  readonly text: string
  /** Character count before truncation. */
  readonly textLength: number
  /** Whether {@link text} was shortened. */
  readonly truncated: boolean
  /** Absolute HTTP(S) links discovered in the page, in DOM order. */
  readonly links: readonly string[]
  /** Same-site list pagination URLs discovered in the page. */
  readonly paginationLinks: readonly string[]
}

/** Inputs for {@link fetchCrawlPage}. */
export interface FetchCrawlPageOptions {
  /** Fetch-compatible test seam; production uses the native HTTPS transport. */
  readonly fetch?: typeof fetch
  /** Whole-request timeout in milliseconds; defaults to 10 seconds. */
  readonly timeoutMs?: number
  /** Maximum cleaned body characters; defaults to 8000. */
  readonly maxChars?: number
  /** Cancellation from the active crawl. */
  readonly signal?: AbortSignal
}

/** Fetch one page, clean its body, and resolve its outgoing links. */
export async function fetchCrawlPage(
  url: string,
  options: FetchCrawlPageOptions = {},
): Promise<FetchedCrawlPage> {
  const target = requireCrawlUrl(url)
  const fetchImpl = options.fetch ?? nativeFetch
  const blockedHost = describeHostBlock(target)
  if (blockedHost !== undefined) {
    throw new WebCrawlError('UNREACHABLE_HOST', blockedHost)
  }
  const timeoutMs = resolvePositive(options.timeoutMs, DEFAULT_TIMEOUT_MS)
  const maxChars = resolvePositive(options.maxChars, DEFAULT_MAX_CHARS)
  const parentSignal = options.signal

  if (parentSignal?.aborted === true) {
    throw new WebCrawlError('ABORTED', 'Web crawl was cancelled.')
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
          Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          Referer: 'https://www.baidu.com/',
          'User-Agent': USER_AGENT,
        },
        signal: controller.signal,
      })
    } catch (error: unknown) {
      const failure = classifyRequestFailure(error, parentSignal, timedOut, timeoutMs)
      if (failure.code === 'TRANSPORT_ERROR') {
        rememberHostFailure(target, 'transport', errorMessage(error))
      } else if (failure.code === 'TIMEOUT') {
        rememberHostFailure(target, 'timeout', `超过 ${timeoutMs}ms 无响应`)
      }
      throw failure
    }

    if (response.status === 502) {
      rememberHostFailure(target, 'gateway', 'HTTP 502 网关错误')
    }

    if (!response.ok) {
      throw new WebCrawlError(
        'HTTP_ERROR',
        httpStatusMessage(response.status, response.statusText),
        { cause: response },
      )
    }

    const contentType = response.headers.get('content-type') ?? ''
    if (!isSupportedContentType(contentType)) {
      throw new WebCrawlError(
        'UNSUPPORTED_CONTENT',
        `网页返回了不支持的内容类型：${contentType || '未知'}。请选择 HTML 或纯文本页面。`,
        { cause: response },
      )
    }
    assertBodySize(response.headers.get('content-length'))

    let body: string
    try {
      body = await response.text()
    } catch (error: unknown) {
      throw classifyRequestFailure(error, parentSignal, timedOut, timeoutMs)
    }
    if (Buffer.byteLength(body, 'utf8') > MAX_HTML_BYTES) {
      throw new WebCrawlError(
        'UNSUPPORTED_CONTENT',
        `网页内容超过 ${MAX_HTML_BYTES} 字节，已跳过以避免占用过多上下文。`,
        { cause: response },
      )
    }

    const finalUrl = response.url.length > 0 ? response.url : target
    if (!isHtmlContentType(contentType) && !looksLikeHtml(body)) {
      const plain = cleanPlainText(body, maxChars)
      return {
        url: target,
        finalUrl,
        title: '',
        text: plain.text,
        textLength: plain.textLength,
        truncated: plain.truncated,
        links: [],
      }
    }

    const html = cleanHtml(body, maxChars)
    const listingNote = describeListingPage(finalUrl, body)
    const metadata = readPageMetadata(body, finalUrl)
    return {
      url: target,
      finalUrl,
      title: metadata.title || html.title,
      text: listingNote + html.text,
      textLength: listingNote.length + html.textLength,
      truncated: html.truncated,
      links: metadata.links,
      paginationLinks: metadata.paginationLinks,
    }
  } finally {
    clearTimeout(timer)
    parentSignal?.removeEventListener('abort', forwardAbort)
  }
}

/**
 * Resolve every absolute HTTP(S) link in an HTML document.
 *
 * Fragment-only, non-HTTP, and non-page (image, stylesheet, archive, and
 * document download) links are dropped so the crawl does not chase binaries.
 */
export function extractPageLinks(html: string, baseUrl: string): readonly string[] {
  return readPageMetadata(html, baseUrl).links
}

/** Validate and normalize one crawl URL. */
export function requireCrawlUrl(value: string): string {
  try {
    return normalizeFetchUrl(value)
  } catch (error: unknown) {
    throw new WebCrawlError(
      'INVALID_URL',
      error instanceof Error ? error.message : `Invalid URL: ${value}`,
      { cause: error },
    )
  }
}

/** Normalize a URL for same-site comparison, ignoring a leading `www.`. */
export function siteKey(url: string): string | undefined {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return undefined
  }
  return parsed.hostname.toLowerCase().replace(/^www\./, '')
}

function resolvePageLink(href: string, base: string): string | undefined {
  const trimmed = href.trim()
  if (trimmed.length === 0 || trimmed.startsWith('#')) return undefined
  if (/^(?:mailto|tel|javascript|data|file|ftp):/i.test(trimmed)) return undefined

  let parsed: URL
  try {
    parsed = new URL(trimmed, base)
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
  if (parsed.username.length > 0 || parsed.password.length > 0) return undefined

  const lastSegment = parsed.pathname.slice(parsed.pathname.lastIndexOf('/') + 1)
  const extension = /\.[a-z0-9]+$/i.exec(lastSegment)?.[0].toLowerCase()
  if (extension !== undefined && NON_PAGE_EXTENSIONS.has(extension)) return undefined

  parsed.hash = ''
  return parsed.toString()
}

function isPaginationLink(
  href: string,
  baseUrl: string,
  anchor: ReturnType<ReturnType<typeof load>>,
): boolean {
  const trimmed = href.trim()
  if (/^(?:javascript|#)/i.test(trimmed)) return false
  try {
    const resolved = new URL(trimmed, baseUrl)
    const base = new URL(baseUrl)
    if (resolved.origin !== base.origin) return false
    if (!/\/list\d+\.(?:htm|html|psp)(?:$|[?#])/i.test(resolved.pathname)) return false
    const container = anchor.closest('.wp_paging, .page_nav, .paging, .pagination, nav')
    const inPaging = container.length > 0
      && /paging|pagination|page_nav|pages/i.test(container.attr('class') ?? '')
    return inPaging || /list\d+\.(?:htm|html|psp)/i.test(trimmed)
  } catch {
    return false
  }
}

function resolveBaseUrl(pageUrl: string, declaredBase: string | undefined): string {
  if (declaredBase === undefined || declaredBase.trim().length === 0) return pageUrl
  try {
    return new URL(declaredBase.trim(), pageUrl).toString()
  } catch {
    return pageUrl
  }
}

interface PageMetadata {
  readonly title: string
  readonly links: readonly string[]
  readonly paginationLinks: readonly string[]
}

function readPageMetadata(html: string, baseUrl: string): PageMetadata {
  const $ = load(html)
  const title = $('title').first().text() || $('h1').first().text()
  const declaredBase = $('base[href]').first().attr('href')
  const base = resolveBaseUrl(baseUrl, declaredBase)
  const links = new Set<string>()
  const pagination = new Set<string>()

  $('a[href]').each((_index, element) => {
    const anchor = $(element)
    const href = anchor.attr('href')
    if (href === undefined) return
    const resolved = resolvePageLink(href, base)
    if (resolved === undefined) return
    links.add(resolved)
    if (isPaginationLink(href, baseUrl, anchor)) pagination.add(resolved)
  })

  return {
    title: truncate(title.replace(/\s+/g, ' ').trim(), MAX_TITLE_CHARS),
    links: [...links],
    paginationLinks: [...pagination],
  }
}

function assertBodySize(contentLength: string | null): void {
  if (contentLength === null) return
  const declared = Number(contentLength)
  if (Number.isFinite(declared) && declared > MAX_HTML_BYTES) {
    throw new WebCrawlError(
      'UNSUPPORTED_CONTENT',
      `网页内容超过 ${MAX_HTML_BYTES} 字节，已跳过以避免占用过多上下文。`,
    )
  }
}

function classifyRequestFailure(
  error: unknown,
  parentSignal: AbortSignal | undefined,
  timedOut: boolean,
  timeoutMs: number,
): WebCrawlError {
  if (parentSignal?.aborted === true) {
    return new WebCrawlError('ABORTED', 'Web crawl was cancelled.', { cause: error })
  }
  if (timedOut) {
    return new WebCrawlError('TIMEOUT', `网页请求超时（超过 ${timeoutMs}ms）。`, { cause: error })
  }
  return new WebCrawlError('TRANSPORT_ERROR', `网页请求失败：${errorMessage(error)}`, {
    cause: error,
  })
}

function isSupportedContentType(contentType: string): boolean {
  if (contentType.trim().length === 0) return true
  const value = contentType.toLowerCase()
  if (value.startsWith('text/')) return true
  return value.includes('application/xhtml+xml')
    || value.includes('application/xml')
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

function truncate(text: string, maximum: number): string {
  return text.length <= maximum ? text : `${text.slice(0, Math.max(0, maximum - 1))}…`
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
