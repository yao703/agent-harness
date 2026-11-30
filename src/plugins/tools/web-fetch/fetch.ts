/**
 * Fetch and clean one public web page.
 *
 * The implementation uses the native Fetch API and a single abort controller
 * shared by the timeout and the Agent task signal. HTTP status failures are
 * translated into short, model-readable messages so the Agent can try another
 * search result instead of retrying an unusable link.
 */

import { cleanHtml, cleanPlainText } from './html.ts'
import { WebFetchError } from './types.ts'
import type { WebFetchOptions, WebFetchOutput } from './types.ts'

const DEFAULT_TIMEOUT_MS = 5_000
const DEFAULT_MAX_CHARS = 2_000
const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

/** Fetch one page and return cleaned text suitable for a model. */
export async function fetchWebPage(
  url: string,
  options: WebFetchOptions = {},
): Promise<WebFetchOutput> {
  const target = normalizeFetchUrl(url)
  const fetchImpl = options.fetch ?? globalThis.fetch
  const timeoutMs = resolvePositive(options.timeoutMs, DEFAULT_TIMEOUT_MS)
  const maxChars = resolvePositive(options.maxChars, DEFAULT_MAX_CHARS)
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
    let response: Response
    try {
      response = await fetchImpl(target, {
        method: 'GET',
        redirect: 'follow',
        headers: {
          Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9,en-US;q=0.7,en;q=0.6',
          'User-Agent': USER_AGENT,
        },
        signal: controller.signal,
      })
    } catch (error: unknown) {
      throw classifyRequestFailure(error, parentSignal, timedOut, timeoutMs)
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

    const cleaned = isHtmlContentType(contentType) || looksLikeHtml(body)
      ? cleanHtml(body, maxChars)
      : cleanPlainText(body, maxChars)

    return {
      url: target,
      finalUrl: response.url.length > 0 ? response.url : target,
      status: response.status,
      contentType,
      title: cleaned.title,
      text: cleaned.text,
      textLength: cleaned.textLength,
      truncated: cleaned.truncated,
    }
  } finally {
    clearTimeout(timer)
    parentSignal?.removeEventListener('abort', forwardAbort)
  }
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
