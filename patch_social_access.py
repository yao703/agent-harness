#!/usr/bin/env python3
"""Generic fetch reachability fallback: longer timeout, desktop UA retry,
and explicit blocked/login-wall detection. No site-specific answer rules.
"""

from pathlib import Path
import shutil
import sys

PATH = Path('/root/agent-harness/src/plugins/tools/web-fetch/fetch.ts')
MARKER = 'SOCIAL_ACCESS_FALLBACK'

src = PATH.read_text(encoding='utf-8')

if MARKER in src:
    print('ALREADY_PATCHED')
    sys.exit(0)

shutil.copy2(PATH, '/tmp/fetch_social_access.bak')

src = src.replace(
    'const DEFAULT_TIMEOUT_MS = 8_000',
    'const DEFAULT_TIMEOUT_MS = 12_000 // SOCIAL_ACCESS_FALLBACK',
    1,
)

desktop_ua = """const DESKTOP_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) '
  + 'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
"""
src = src.replace(
    'const DEFAULT_ACCEPT_LANGUAGE =',
    desktop_ua + '\nconst DEFAULT_ACCEPT_LANGUAGE =',
    1,
)

src = src.replace(
    'response = await fetchWithZhihuFallback(fetchImpl, target, controller.signal)',
    'response = await fetchWithPublicFallback(fetchImpl, target, controller.signal)',
    1,
)

helpers = """
async function fetchWithPublicFallback(
  fetchImpl: typeof fetch,
  target: string,
  signal: AbortSignal,
): Promise<Response> {
  const first = await fetchWithZhihuFallback(fetchImpl, target, signal)
  if (!shouldRetryDesktopUA(first.status)) return first

  const desktop = await sendFetch(fetchImpl, target, DESKTOP_USER_AGENT, signal)
  return shouldRetryDesktopUA(desktop.status) ? first : desktop
}

function shouldRetryDesktopUA(status: number): boolean {
  return status === 403 || status === 429 || status === 502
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

  const hardBlocked = /visitor\\.passport|passport\\.weibo|login\\.weibo|验证码中间页|安全验证|captcha|interception|verify-identity/i.test(location)
  const loginWall = /visitor\\.passport|passport\\.weibo|login\\.weibo|请登录|登录后查看|sign in to|verify your identity|安全验证|captcha/i.test(head)

  return hardBlocked || (loginWall && textLength === 0)
}

"""

src = src.replace(
    'async function fetchWithZhihuFallback(',
    helpers + 'async function fetchWithZhihuFallback(',
    1,
)

old_return = """    const cleaned = isHtmlContentType(contentType) || looksLikeHtml(body)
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
    }"""

new_return = """    const cleaned = isHtmlContentType(contentType) || looksLikeHtml(body)
      ? cleanHtml(body, maxChars)
      : cleanPlainText(body, maxChars)
    const finalUrl = response.url.length > 0 ? response.url : target

    if (isBlockedPublicPage(target, finalUrl, cleaned.title, body, cleaned.textLength)) {
      throw new WebFetchError(
        'BLOCKED',
        '该页面要求登录、访客验证或验证码；公开抓取未获得有效正文，请换用其他公开来源，不要根据登录页或空页面推断。',
        { cause: response },
      )
    }

    return {
      url: target,
      finalUrl,
      status: response.status,
      contentType,
      title: cleaned.title,
      text: cleaned.text,
      textLength: cleaned.textLength,
      truncated: cleaned.truncated,
    }"""

if old_return not in src:
    print('RETURN_BLOCK_NOT_FOUND')
    sys.exit(1)

src = src.replace(old_return, new_return, 1)
PATH.write_text(src, encoding='utf-8')
print('PATCHED backup=/tmp/fetch_social_access.bak')
