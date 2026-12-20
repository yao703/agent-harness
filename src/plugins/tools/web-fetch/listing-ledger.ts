/**
 * Running totals for paginated list columns.
 *
 * One listing page only knows its own six rows, so a model answering "how many
 * in this date range" ends up adding row counts by hand and reporting the whole
 * column instead of the asked subset. Keep a per-run ledger keyed by column and
 * page so every later page can print the accumulated figure and the per-month
 * split already computed in code.
 */

interface PageEntry {
  own: number
  months: Array<[string, number]>
}

export interface ListingLedgerTotals {
  pages: number
  own: number
  monthLine: string
}

const TTL_MS = 30 * 60 * 1000
const MAX_COLUMNS = 50

const columns = new Map<string, Map<number, PageEntry>>()
const touchedAt = new Map<string, number>()

/** Column identity: host + path without the listN/page suffix. */
export function listingColumnKey(url: string): string | undefined {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return undefined
  }
  const match = parsed.pathname.match(/^(.*\/)(?:list|index)(\d*)\.(?:htm|html|psp)$/i)
  if (match === null) return undefined
  return `${parsed.hostname}${match[1]}`
}

function pageNumber(url: string): number {
  try {
    const match = new URL(url).pathname.match(/(?:list|index)(\d+)\.(?:htm|html|psp)$/i)
    if (match === null) return 1
    const value = Number(match[1])
    return Number.isFinite(value) && value > 0 ? value : 1
  } catch {
    return 1
  }
}

/** Record one page and return the accumulated totals for its column. */
export function recordListingPage(
  columnKey: string,
  url: string,
  ownByMonth: Array<[string, number]>,
): ListingLedgerTotals {
  const now = Date.now()
  for (const [key, stamp] of touchedAt) {
    if (now - stamp > TTL_MS) {
      columns.delete(key)
      touchedAt.delete(key)
    }
  }
  if (!columns.has(columnKey) && columns.size >= MAX_COLUMNS) {
    const oldest = [...touchedAt.entries()].sort((left, right) => left[1] - right[1])[0]
    if (oldest !== undefined) {
      columns.delete(oldest[0])
      touchedAt.delete(oldest[0])
    }
  }

  const pages = columns.get(columnKey) ?? new Map<number, PageEntry>()
  pages.set(pageNumber(url), {
    own: ownByMonth.reduce((sum, [, own]) => sum + own, 0),
    months: ownByMonth,
  })
  columns.set(columnKey, pages)
  touchedAt.set(columnKey, now)

  const byMonth = new Map<string, number>()
  let own = 0
  for (const entry of pages.values()) {
    own += entry.own
    for (const [month, count] of entry.months) {
      byMonth.set(month, (byMonth.get(month) ?? 0) + count)
    }
  }
  const monthLine = [...byMonth.entries()]
    .sort((left, right) => left[0].localeCompare(right[0]))
    .map(([month, count]) => `${month} ${count} 条`)
    .join(' | ')

  return { pages: pages.size, own, monthLine }
}

/** Clear the ledger (tests and per-run resets). */
export function forgetListingLedger(): void {
  columns.clear()
  touchedAt.clear()
}
