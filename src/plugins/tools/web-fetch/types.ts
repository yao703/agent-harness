/**
 * Web fetch tool contracts.
 *
 * The tool returns a compact, cleaned representation of one page. Search
 * results provide links and snippets; web_fetch follows the most relevant link
 * so the model can answer from the page body instead of guessing from a title.
 */

/** Arguments accepted by the web fetch tool. */
export interface WebFetchInput {
  /** Absolute HTTP(S) URL of the page to read. */
  readonly url: string
  /** Character offset to continue reading a long page from. */
  readonly offset?: number
}

/** Stable categories for page-fetch failures. */
export type WebFetchErrorCode =
  | 'INVALID_URL'
  | 'ABORTED'
  | 'TIMEOUT'
  | 'TRANSPORT_ERROR'
  | 'UNREACHABLE_HOST'
  | 'HTTP_ERROR'
  | 'UNSUPPORTED_CONTENT'
  | 'ASSET_URL'
  | 'HOST_BLOCKED'
  | 'BLOCKED'

/** A user-safe web fetch failure. */
export class WebFetchError extends Error {
  readonly code: WebFetchErrorCode

  constructor(code: WebFetchErrorCode, message: string, options: ErrorOptions = {}) {
    super(message, options)
    this.name = 'WebFetchError'
    this.code = code
  }
}

/** Configuration and test seams for {@link fetchWebPage}. */
export interface WebFetchOptions {
  /** Fetch-compatible test seam; production uses the native HTTPS transport. */
  readonly fetch?: typeof fetch
  /** Whole-request timeout in milliseconds; defaults to 8 seconds. */
  readonly timeoutMs?: number
  /** Maximum number of cleaned body characters; defaults to 2000. */
  readonly maxChars?: number
  /** Character offset into the cleaned body; defaults to 0. */
  readonly offset?: number
  /** Cancellation from the active Agent task. */
  readonly signal?: AbortSignal
}

/** Structured result returned to the model. */
export interface WebFetchOutput {
  /** URL requested by the model. */
  readonly url: string
  /** URL after redirects, when the fetch implementation exposes it. */
  readonly finalUrl: string
  /** HTTP response status. */
  readonly status: number
  /** Response content type including any charset parameter. */
  readonly contentType: string
  /** Page title, or an empty string when the page has none. */
  readonly title: string
  /** Cleaned body text, truncated to the configured limit. */
  readonly text: string
  /** Character count before truncation. */
  readonly textLength: number
  /** Whether {@link text} was shortened. */
  readonly truncated: boolean
  /** Full length of the cleaned body, independent of the returned slice. */
  readonly totalChars?: number
  /** Offset to pass back in to read the next slice of a long page. */
  readonly nextOffset?: number
}
