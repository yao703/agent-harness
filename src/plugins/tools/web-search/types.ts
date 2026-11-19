/**
 * Web search tool contracts.
 *
 * The tool exposes a deliberately small result shape: three ranked links are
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
  /** Ranked results, at most three by default. */
  readonly results: readonly WebSearchResult[]
  /** Number of entries in {@link results}. */
  readonly resultCount: number
}
