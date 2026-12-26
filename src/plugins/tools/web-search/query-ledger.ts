/**
 * Per-run search ledger.
 *
 * A question that keeps re-issuing near-identical queries burns the tool-round
 * budget without new evidence. Track normalized queries and the URLs already
 * returned, so a repeat can be answered honestly instead of replaying the same
 * five results.
 */

const TTL_MS = 20 * 60 * 1000
const MAX_QUERIES = 40
/** Searches without reading a page before the tool reads one for the model. */
const SEARCHES_BEFORE_PREFETCH = 2
const MAX_AUTO_FETCHES = 2

let searchesSinceFetch = 0
let autoFetches = 0

interface QueryEntry {
  readonly storedAt: number
}

const queries = new Map<string, QueryEntry>()
const seenUrls = new Set<string>()

/** What the ledger knows about one search call. */
export interface SearchLedgerNote {
  /** True when this exact normalized query already ran in this run. */
  readonly repeatedQuery: boolean
  /** How many of the current results were returned by an earlier search. */
  readonly repeatedUrls: number
  /** Size of the current result set. */
  readonly resultCount: number
  /** Distinct URLs seen so far in this run, including the current results. */
  readonly seenUrlCount: number
}

/** Record one search and report how much of it is new. */
export function recordSearchResults(
  query: string,
  urls: readonly string[],
): SearchLedgerNote {
  const now = Date.now()
  for (const [key, entry] of queries) {
    if (now - entry.storedAt > TTL_MS) queries.delete(key)
  }
  searchesSinceFetch += 1
  const repeatedQuery = queries.has(query)
  let repeatedUrls = 0
  for (const url of urls) {
    if (seenUrls.has(url)) repeatedUrls += 1
  }
  for (const url of urls) seenUrls.add(url)
  if (!repeatedQuery) {
    if (queries.size >= MAX_QUERIES) {
      const oldest = [...queries.entries()]
        .sort((left, right) => left[1].storedAt - right[1].storedAt)[0]
      if (oldest !== undefined) queries.delete(oldest[0])
    }
    queries.set(query, { storedAt: now })
  }
  return {
    repeatedQuery,
    repeatedUrls,
    resultCount: urls.length,
    seenUrlCount: seenUrls.size,
  }
}

/**
 * Whether a search should carry page text because the model keeps searching
 * without ever reading a result. Deterministic scaffolding, not a prompt rule.
 */
export function shouldPrefetchPage(): boolean {
  return searchesSinceFetch >= SEARCHES_BEFORE_PREFETCH && autoFetches < MAX_AUTO_FETCHES
}

/** Reserve one automatic page read so the count stays bounded. */
export function reserveAutoFetch(): void {
  autoFetches += 1
  searchesSinceFetch = 0
}

/** Clear the ledger (tests and per-run resets). */
export function forgetSearchLedger(): void {
  queries.clear()
  seenUrls.clear()
  searchesSinceFetch = 0
  autoFetches = 0
}
