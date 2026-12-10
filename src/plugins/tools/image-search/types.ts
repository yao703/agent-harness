/**
 * Image search tool contracts.
 *
 * Bing's image results embed one JSON metadata object per result. The tool
 * reduces that page to a small list of direct image URLs plus descriptions so
 * a text-only model can quote or forward them without seeing raw HTML.
 */

/** Arguments accepted by the image search tool. */
export interface ImageSearchInput {
  /** Natural-language image search query. */
  readonly query: string
}

/** One image result. */
export interface ImageSearchResult {
  /** Plain-text description supplied by Bing or the result markup. */
  readonly description: string
  /** Absolute HTTP(S) image URL. */
  readonly url: string
}

/** Structured result returned by {@link searchImages}. */
export interface ImageSearchOutput {
  /** Query after trimming and validation. */
  readonly query: string
  /** Image results in Bing result order, at most five by default. */
  readonly results: readonly ImageSearchResult[]
  /** Number of entries in {@link results}. */
  readonly resultCount: number
}
