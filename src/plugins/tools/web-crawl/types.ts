/**
 * Web crawl tool contracts.
 *
 * The tool walks a small same-site set of pages and returns either cleaned
 * body text or model-extracted JSON. Raw HTML never reaches the calling model,
 * so a crawl cannot flood the conversation with markup or scripts.
 */

/** Arguments accepted by the web crawl tool. */
export interface WebCrawlInput {
  /** Absolute HTTP(S) URL of the first page to read. */
  readonly url: string
  /** Natural-language description of the fields to extract. */
  readonly extract?: string
  /** Maximum number of pages to fetch, between 1 and 10; defaults to 3. */
  readonly maxPages?: number
  /** Whether linked pages from another site are skipped; defaults to true. */
  readonly sameSite?: boolean
}

/** Stable categories for crawl failures that abort the whole tool call. */
export type WebCrawlErrorCode =
  | 'INVALID_URL'
  | 'INVALID_INPUT'
  | 'ABORTED'
  | 'TIMEOUT'
  | 'TRANSPORT_ERROR'
  | 'UNREACHABLE_HOST'
  | 'HTTP_ERROR'
  | 'UNSUPPORTED_CONTENT'
  | 'NOT_CONFIGURED'

/** A user-safe crawl failure. */
export class WebCrawlError extends Error {
  readonly code: WebCrawlErrorCode

  constructor(code: WebCrawlErrorCode, message: string, options: ErrorOptions = {}) {
    super(message, options)
    this.name = 'WebCrawlError'
    this.code = code
  }
}

/** One page handed to the extraction model. */
export interface CrawlExtractorRequest {
  /** User-supplied description of the fields to extract. */
  readonly instruction: string
  /** Page URL after redirects. */
  readonly url: string
  /** Page title, or an empty string when the page has none. */
  readonly title: string
  /** Cleaned body text, already truncated by the crawl coordinator. */
  readonly text: string
  /** Cancellation from the active Agent task. */
  readonly signal?: AbortSignal
}

/** Model-backed structured extraction for one cleaned page. */
export interface CrawlExtractor {
  extract(request: CrawlExtractorRequest): Promise<Readonly<Record<string, unknown>>>
}

/** One page that could not be fetched during a crawl. */
export interface WebCrawlPageFailure {
  /** Normalized URL that failed. */
  readonly url: string
  /** Short, model-readable failure reason. */
  readonly error: string
}

/** One successfully fetched page. */
export interface WebCrawlPage {
  /** URL stored after redirects. */
  readonly url: string
  /** Page title, or an empty string when the page has none. */
  readonly title: string
  /** Extracted JSON when the caller supplied an extraction description. */
  readonly data?: Readonly<Record<string, unknown>>
  /** Cleaned body text when no extraction description was supplied. */
  readonly text?: string
  /** Why extraction failed for this page; the page still contributes text. */
  readonly extractionError?: string
}

/** Structured result returned to the model. */
export interface WebCrawlOutput {
  /** Normalized starting URL. */
  readonly startUrl: string
  /** Successfully fetched pages in crawl order. */
  readonly pages: readonly WebCrawlPage[]
  /** Number of entries in {@link pages}. */
  readonly pageCount: number
  /** Fetch failures that did not abort the crawl. */
  readonly failures: readonly WebCrawlPageFailure[]
  /** URLs whose cleaned text was shortened before extraction. */
  readonly truncatedPages: readonly string[]
}

/** Configuration and test seams for {@link crawlWebSite}. */
export interface WebCrawlOptions {
  /** Fetch-compatible test seam; production uses the native HTTPS transport. */
  readonly fetch?: typeof fetch
  /** Structured extraction implementation; required when `extract` is set. */
  readonly extractor?: CrawlExtractor
  /** Per-request timeout in milliseconds; defaults to 10 seconds. */
  readonly timeoutMs?: number
  /** Default page cap when the model omits `max_pages`; defaults to 3. */
  readonly maxPages?: number
  /** Cleaned characters kept per page; defaults to 8000. */
  readonly maxCharsPerPage?: number
  /** Delay between sequential requests in milliseconds; defaults to 200. */
  readonly requestDelayMs?: number
  /**
   * Page cap applied to every call, regardless of the model argument.
   * Defaults to 10 and cannot be raised through the tool schema.
   */
  readonly absoluteMaxPages?: number
  /** Cancellation from the active Agent task. */
  readonly signal?: AbortSignal
}
