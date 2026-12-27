/**
 * Data files linked from an HTML page.
 *
 * Table pages often render no numbers at all: the table is a spreadsheet or a
 * PDF sitting behind a link. Harvesting those links lets the model open the
 * file directly instead of guessing URLs from the page structure.
 */

// Only formats the fetch pipeline can turn into readable rows. A workbook
// converts to its first sheet, which for statistics publishers is usually a
// table-of-contents, so advertising it sends the model after a dead end.
const FILE_HINT = /\.(pdf|csv|txt)(?:$|[?#])/i
const EXCLUDED_HINT = /\.(jpe?g|png|gif|svg|webp|mp3|mp4|css|js|ico)(?:$|[?#])/i
const RELEVANT_LABEL = /table|data|download|excel|csv|pdf|spreadsheet|附件|下载|表/i

const ANCHOR_PATTERN = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi
const MAX_FILES = 6

/** One file a page offers for download. */
export interface DataFileLink {
  readonly label: string
  /** Absolute URL, resolved against the page it was found on. */
  readonly url: string
  /** Lowercased file extension, without the dot. */
  readonly kind: string
}

function anchorText(raw: string): string {
  return raw
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim()
}

function kindOf(path: string): string {
  const match = /\.([a-z0-9]{2,5})(?:$|[?#])/i.exec(path)
  if (match === null) return 'file'
  const kind = (match[1] ?? '').toLowerCase()
  return kind === 'xls' ? 'xlsx' : kind
}

/** Harvest absolute links to data files, most question-relevant first. */
export function collectDataFiles(html: string, pageUrl: string): DataFileLink[] {
  let base: URL
  try {
    base = new URL(pageUrl)
  } catch {
    return []
  }
  const seen = new Set<string>()
  const files: DataFileLink[] = []
  for (const match of html.matchAll(ANCHOR_PATTERN)) {
    const href = (match[1] ?? '').trim()
    if (href.length === 0 || href.startsWith('#')) continue
    let resolved: URL
    try {
      resolved = new URL(href, base)
    } catch {
      continue
    }
    const path = resolved.pathname + resolved.search
    if (!FILE_HINT.test(path) || EXCLUDED_HINT.test(path)) continue
    const key = resolved.toString()
    if (seen.has(key)) continue
    seen.add(key)
    const kind = kindOf(path)
    const label = anchorText(match[2] ?? '').slice(0, 120)
    files.push({ label: label.length > 0 ? label : kind.toUpperCase(), url: key, kind })
  }
  return files
    .map((file, index) => ({ file, index, rank: RELEVANT_LABEL.test(file.label) ? 0 : 1 }))
    .sort((left, right) => left.rank - right.rank || left.index - right.index)
    .slice(0, MAX_FILES)
    .map(entry => entry.file)
}

/** Compact header telling the model which data files this page offers. */
export function describeDataFiles(files: readonly DataFileLink[]): string {
  if (files.length === 0) return ''
  const lines = files.map(file => `- ${file.kind}: ${file.label} -> ${file.url}`)
  return `数据文件（本页正文没有所需数字时，直接抓取下列链接）:\n${lines.join('\n')}\n\n`
}
