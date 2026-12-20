import { recordListingPage } from './listing-ledger.ts'
/**
 * Deterministic listing-page ledger.
 *
 * Chinese CMS notice columns publish one dated row per notice, and a mirror of
 * another unit's notice is titled with a 【转发】[unit] prefix. Counting rows
 * and forward sources in code keeps arithmetic out of the model and keeps the
 * column total stable while the model pages through the same listing.
 */

/** One dated row read from a listing page. */
export interface ListingRow {
  readonly url: string
  readonly title: string
  readonly date: string
  readonly forwarded: boolean
  readonly forwardFrom: string
}

const MAX_LEDGER_COLUMNS = 6
const MAX_LEDGER_ROWS = 600
const MAX_ROWS_PER_PAGE = 40
const MIN_ROWS_FOR_SUMMARY = 5
const TEXT_DATE_PATTERN = /(\d{4})-(\d{2})-(\d{2})/
const HREF_DATE_PATTERN = /\/(\d{4})\/(\d{2})(\d{2})\//
const FORWARD_PREFIX_PATTERN = /^【转发】/u
const FORWARD_SOURCE_PATTERN = /^【转发】\s*[\[［]\s*([^\]］]{2,20}?)\s*[\]］]/u
const COLLEGE_SUFFIX = /学院$/

const ledger = new Map<string, Map<string, ListingRow>>()

function decodeEntities(value: string): string {
  return value
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
}

function plain(value: string): string {
  return decodeEntities(value.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim()
}

function readDate(href: string, tail: string, title: string): string | undefined {
  const fromHref = HREF_DATE_PATTERN.exec(href)
  if (fromHref !== null) {
    return `${fromHref[1]}-${fromHref[2]}-${fromHref[3]}`
  }
  const fromTail = TEXT_DATE_PATTERN.exec(tail) ?? TEXT_DATE_PATTERN.exec(title)
  if (fromTail === null) return undefined
  return `${fromTail[1]}-${fromTail[2]}-${fromTail[3]}`
}

function readForwardSource(title: string): string {
  const match = FORWARD_SOURCE_PATTERN.exec(title)
  if (match === null) return ''
  return (match[1] ?? '').trim()
}

function isCollege(unit: string): boolean {
  return COLLEGE_SUFFIX.test(unit)
}

function readRows(html: string, baseUrl: string): ListingRow[] {
  const rows: ListingRow[] = []
  const seen = new Set<string>()
  const anchor = /<a\b([^>]*)>([\s\S]{0,400}?)<\/a>/gi
  let match: RegExpExecArray | null
  while ((match = anchor.exec(html)) !== null) {
    const attrs = match[1] ?? ''
    const hrefMatch = /href\s*=\s*["']([^"']+)["']/i.exec(attrs)
    if (hrefMatch === null) continue
    const href = (hrefMatch[1] ?? '').trim()
    if (href === '' || href.startsWith('#') || /^javascript:/i.test(href)) continue
    let url: string
    try {
      url = new URL(href, baseUrl).toString()
    } catch {
      continue
    }
    const titleAttr = /title\s*=\s*["']([^"']{6,})["']/i.exec(attrs)
    const inner = plain(match[2] ?? '')
    const title = inner.length >= 6 ? inner : titleAttr === null ? '' : plain(titleAttr[1] ?? '')
    if (title.length < 6) continue
    const start = match.index + match[0].length
    const tail = html.slice(start, start + 240)
    const date = readDate(href, tail, title)
    if (date === undefined) continue
    const id = date + '|' + title
    if (seen.has(id)) continue
    seen.add(id)
    rows.push({
      url,
      title,
      date,
      forwarded: FORWARD_PREFIX_PATTERN.test(title),
      forwardFrom: readForwardSource(title),
    })
    if (rows.length >= MAX_ROWS_PER_PAGE) break
  }
  return rows
}

function columnKey(url: string, rows: readonly ListingRow[]): string {
  const parsed = new URL(url)
  for (const row of rows) {
    const column = /\/c(\d+)a\d+\//.exec(new URL(row.url).pathname)
    if (column !== null) return parsed.hostname + ':c' + (column[1] ?? '')
  }
  return parsed.hostname + parsed.pathname.replace(/\/[^/]*$/, '')
}

function tagOf(row: ListingRow): string {
  if (!row.forwarded) return '原创'
  if (row.forwardFrom === '') return '转发(未标注来源)'
  if (isCollege(row.forwardFrom)) return '转发自' + row.forwardFrom
  return '转发自' + row.forwardFrom + '(非学院)'
}

/** Summarize one listing page and keep a per-column running tally. */
function cumulativeLine(
  url: string,
  columnKey: string,
  months: Map<string, { total: number; own: number }>,
): string {
  const ownByMonth = [...months.entries()].map(
    ([month, bucket]) => [month, bucket.own] as [string, number],
  )
  const totals = recordListingPage(columnKey, url, ownByMonth)
  if (totals.pages < 2) return ''
  return '累计本院发布 ' + totals.own + ' 条（本 run 已读 ' + totals.pages
    + ' 页、按页去重）；累计按月：' + totals.monthLine
}

export function describeListingPage(url: string, html: string): string {
  const rows = readRows(html, baseUrlOf(url))
  if (rows.length < MIN_ROWS_FOR_SUMMARY) return ''
  const key = columnKey(url, rows)
  let column = ledger.get(key)
  if (column === undefined) {
    if (ledger.size >= MAX_LEDGER_COLUMNS) ledger.clear()
    column = new Map<string, ListingRow>()
    ledger.set(key, column)
  }
  for (const row of rows) {
    const id = row.date + '|' + row.title
    if (!column.has(id) && column.size < MAX_LEDGER_ROWS) column.set(id, row)
  }
  const all = [...column.values()]
  const original = all.filter(row => !row.forwarded).length
  const college = all.filter(row => row.forwarded && row.forwardFrom !== '' && isCollege(row.forwardFrom)).length
  const otherUnit = all.filter(row => row.forwarded && row.forwardFrom !== '' && !isCollege(row.forwardFrom)).length
  const untagged = all.length - original - college - otherUnit
  const pageDates = rows.map(row => row.date).sort()
  const allDates = all.map(row => row.date).sort()
  const preview = rows.slice(0, 8).map(row => row.date + ' [' + tagOf(row) + '] ' + row.title.slice(0, 70))
  const months = new Map<string, { total: number; own: number }>()
  for (const row of all) {
    const month = row.date.slice(0, 7)
    const bucket = months.get(month) ?? { total: 0, own: 0 }
    bucket.total += 1
    const fromCollege = row.forwarded && row.forwardFrom !== '' && isCollege(row.forwardFrom)
    if (!fromCollege) bucket.own += 1
    months.set(month, bucket)
  }
  const monthLine = [...months.entries()]
    .sort((left, right) => left[0].localeCompare(right[0]))
    .map(([month, bucket]) => month + ' 共' + bucket.total + '(本院' + bucket.own + ')')
    .join(' | ')
  const monthOwnLine = [...months.entries()]
    .sort((left, right) => left[0].localeCompare(right[0]))
    .map(([month, bucket]) => month + ' ' + bucket.own + ' 条')
    .join(' | ')

  return [
    '',
    '本院发布 ' + (all.length - college) + ' 条（' + (allDates[0] ?? '') + '..' + (allDates[allDates.length - 1] ?? '')
      + '）= 原创 ' + original + ' + 校内其他单位转发 ' + otherUnit + ' + 未标注来源 ' + untagged + '（列表共 ' + all.length + ' 条）',
    '按月本院发布：' + monthOwnLine,
    '统计“该学院发布/发布了多少条”时取上面的本院发布数，按题目所问的月份相加；转发自其他学院 ' + college + ' 条不计入（' + key + '）',
    '本页仅 ' + all.length + ' 条，列表按发布时间倒序排（第 1 页最新）：目标日期早于本页最早日期时把分页序号 listN 调大，晚于本页最晚日期时调小，直到页区间覆盖目标区间',
    cumulativeLine(url, key, months),
  ].join('\n')
}

function baseUrlOf(url: string): string {
  const parsed = new URL(url)
  return parsed.origin + parsed.pathname
}
