/**
 * Web search tool contracts.
 *
 * The tool exposes a deliberately small result shape: five ranked links are
 * enough for a model to answer most current-information questions without
 * flooding the context window with an entire search-results page.
 */

/** Arguments accepted by the web search tool. */
export interface WebSearchInput {
  /** Natural-language search query. */
  readonly query: string
}

/** One ranked search result. */
export interface WebSearchResult {
  /** Plain-text page title. */
  readonly title: string
  /** Absolute HTTP(S) destination URL. */
  readonly url: string
  /** Plain-text summary supplied by the search engine. */
  readonly snippet: string
}

/** Structured result returned to the model. */
export interface WebSearchOutput {
  /** Query after trimming and validation. */
  readonly query: string
  /** Ranked results, at most five by default. */
  readonly results: readonly WebSearchResult[]
  /** Number of entries in {@link results}. */
  readonly resultCount: number
}

/** One entry in Bocha's `data.data.webPages.value` array. */
export interface BochaWebPage {
  /** Page title. */
  readonly name?: string
  /** Destination URL. */
  readonly url?: string
  /** Short extracted snippet. */
  readonly snippet?: string
  /** Longer generated summary, preferred over {@link snippet} when present. */
  readonly summary?: string
}

/** One entry in Firecrawl's `data.web` array. */
export interface FirecrawlWebResult {
  /** Page title. */
  readonly title?: string
  /** Destination URL. */
  readonly url?: string
  /** Short description supplied by Firecrawl. */
  readonly description?: string
  /** Scraped page body in Markdown format. */
  readonly markdown?: string
}

/** Response envelope returned by the Firecrawl v2 search endpoint. */
export interface FirecrawlSearchResponse {
  /** Whether Firecrawl completed the search successfully. */
  readonly success?: boolean
  /** Search payload. */
  readonly data?: {
    /** Ranked web results. */
    readonly web?: readonly FirecrawlWebResult[]
  }
}

/** One entry in AnySearch's result arrays. */
export interface AnySearchItem {
  /** Page title. */
  readonly title?: string
  /** Destination URL. */
  readonly url?: string
  /** Short extracted snippet. */
  readonly snippet?: string
}

/** Envelope that may wrap AnySearch result arrays. */
export interface AnySearchDataEnvelope {
  /** Direct results array. */
  readonly results?: readonly AnySearchItem[]
  /** Bocha-style pages array or wrapper. */
  readonly webPages?: readonly AnySearchItem[] | { readonly value?: readonly AnySearchItem[] }
  /** Generic items array. */
  readonly items?: readonly AnySearchItem[]
  /** Generic list array. */
  readonly list?: readonly AnySearchItem[]
}

/** Response envelope returned by the AnySearch search endpoint. */
export interface AnySearchResponse {
  /** Provider status code; 0 marks success. */
  readonly code?: number
  /** Provider failure message. */
  readonly message?: string | null
  /** Provider failure message alias. */
  readonly msg?: string | null
  /** Result array, or an envelope wrapping it. */
  readonly data?: readonly AnySearchItem[] | AnySearchDataEnvelope
}

/** Response envelope returned by the Bocha web-search endpoint. */
export interface BochaWebSearchResponse {
  /** Provider status code; 200 marks success. */
  readonly code?: number
  /** Provider failure message. */
  readonly msg?: string | null
  /** Search payload. */
  readonly data?: {
    /** Ranked pages. */
    readonly webPages?: {
      /** Result entries in rank order. */
      readonly value?: readonly BochaWebPage[]
    }
  }
}
