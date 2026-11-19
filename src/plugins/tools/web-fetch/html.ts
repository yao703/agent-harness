/**
 * Minimal, dependency-free HTML to text extraction.
 *
 * This is intentionally not a browser engine. It removes executable and
 * navigational regions, turns block boundaries into newlines, strips the
 * remaining tags, decodes common entities, and normalizes whitespace. That is
 * enough to expose article and weather-page content to a language model while
 * keeping the tool light and predictable.
 */

/** Cleaned page content ready to send back to the model. */
export interface CleanedHtml {
  /** Text from the document title. */
  readonly title: string
  /** Cleaned body text after truncation. */
  readonly text: string
  /** Character count before truncation. */
  readonly textLength: number
  /** Whether the body was shortened. */
  readonly truncated: boolean
}

const REMOVED_ELEMENTS = [
  'script',
  'style',
  'noscript',
  'template',
  'svg',
  'canvas',
  'iframe',
  'object',
  'embed',
  'nav',
  'footer',
  'aside',
  'form',
  'button',
  'select',
  'option',
  'textarea',
  'dialog',
  'menu',
].join('|')

const REMOVED_BLOCK_PATTERN = new RegExp(
  `<(${REMOVED_ELEMENTS})\\b[^>]*>[\\s\\S]*?<\\/\\1\\s*>`,
  'gi',
)

const REMOVED_BLOCK_TAIL_PATTERN = new RegExp(
  `<(${REMOVED_ELEMENTS})\\b[^>]*>[\\s\\S]*$`,
  'i',
)

const REMOVED_TAG_PATTERN = new RegExp(`<\\/?(?:${REMOVED_ELEMENTS})\\b[^>]*>`, 'gi')

const BLOCK_BREAK_PATTERN = new RegExp(
  '<\\/?(?:p|div|section|article|main|header|h[1-6]|ul|ol|li|dl|dt|dd|'
    + 'blockquote|pre|table|thead|tbody|tfoot|tr|td|th|figure|figcaption|'
    + 'address|details|summary)\\b[^>]*>',
  'gi',
)

const LINE_BREAK_PATTERN = /<(?:br|hr)\b[^>]*>/gi
const ANY_TAG_PATTERN = /<[^>]*>/g
const TITLE_PATTERN = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i
const H1_PATTERN = /<h1\b[^>]*>([\s\S]*?)<\/h1\s*>/i
const COMMENT_PATTERN = /<!--[\s\S]*?-->/g
const HEAD_PATTERN = /<head\b[^>]*>[\s\S]*?<\/head\s*>/i

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  apos: "'",
  bull: '•',
  copy: '©',
  deg: '°',
  divide: '÷',
  emsp: ' ',
  ensp: ' ',
  euro: '€',
  frac12: '½',
  frac14: '¼',
  frac34: '¾',
  gt: '>',
  hellip: '…',
  laquo: '«',
  ldquo: '“',
  lsquo: '‘',
  lt: '<',
  mdash: '—',
  middot: '·',
  nbsp: ' ',
  ndash: '–',
  para: '¶',
  plusmn: '±',
  pound: '£',
  quot: '"',
  raquo: '»',
  rdquo: '”',
  reg: '®',
  rsquo: '’',
  sect: '§',
  thinsp: ' ',
  times: '×',
  trade: '™',
  yen: '¥',
}

/** Extract a title and cleaned body from an HTML document. */
export function cleanHtml(html: string, maximum: number): CleanedHtml {
  const title = extractTitle(html)
  let text = html.replace(COMMENT_PATTERN, ' ')
  text = text.replace(HEAD_PATTERN, ' ')
  text = text.replace(REMOVED_BLOCK_PATTERN, ' ')
  text = text.replace(REMOVED_BLOCK_TAIL_PATTERN, ' ')
  text = text.replace(REMOVED_TAG_PATTERN, ' ')
  text = text.replace(LINE_BREAK_PATTERN, '\n')
  text = text.replace(BLOCK_BREAK_PATTERN, '\n')
  text = text.replace(ANY_TAG_PATTERN, ' ')
  text = normalizeText(decodeHtmlEntities(text))

  const textLength = countCharacters(text)
  const truncated = truncateCharacters(text, maximum)
  return {
    title,
    text: truncated.text,
    textLength,
    truncated: truncated.truncated,
  }
}

/** Clean a `text/plain` response without interpreting it as HTML. */
export function cleanPlainText(value: string, maximum: number): CleanedHtml {
  const text = normalizeText(value)
  const textLength = countCharacters(text)
  const truncated = truncateCharacters(text, maximum)
  return {
    title: '',
    text: truncated.text,
    textLength,
    truncated: truncated.truncated,
  }
}

/** Decode the entities commonly found in server-rendered pages. */
export function decodeHtmlEntities(value: string): string {
  const numeric = value.replace(/&#(x?[0-9a-f]+);?/gi, (match, digits: string) => {
    const radix = digits.startsWith('x') || digits.startsWith('X') ? 16 : 10
    const raw = radix === 16 ? digits.slice(1) : digits
    const codePoint = Number.parseInt(raw, radix)
    if (!Number.isFinite(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return match
    try {
      return String.fromCodePoint(codePoint)
    } catch {
      return match
    }
  })

  return numeric.replace(/&([a-z][a-z0-9]+);/gi, (match, name: string) => {
    return NAMED_ENTITIES[name.toLowerCase()] ?? match
  })
}

function extractTitle(html: string): string {
  const titleMatch = TITLE_PATTERN.exec(html) ?? H1_PATTERN.exec(html)
  if (titleMatch === null) return ''
  const title = normalizeText(decodeHtmlEntities((titleMatch[1] ?? '').replace(ANY_TAG_PATTERN, ' ')))
  return truncateCharacters(title, 200).text
}

function normalizeText(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/[\u00a0\u3000]/g, ' ')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function countCharacters(value: string): number {
  let count = 0
  for (const _ of value) count += 1
  return count
}

function truncateCharacters(
  value: string,
  maximum: number,
): { readonly text: string; readonly truncated: boolean } {
  const limit = Math.max(1, Math.floor(maximum))
  if (value.length <= limit) return { text: value, truncated: false }

  let result = ''
  let count = 0
  for (const character of value) {
    if (count >= limit) return { text: result, truncated: true }
    result += character
    count += 1
  }
  return { text: result, truncated: false }
}
