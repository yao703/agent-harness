/**
 * Terminal layout for the interactive chat UI.
 *
 * Every string in this module is plain text. Display width is measured in
 * terminal cells, so wide CJK characters and emoji consume two columns while
 * combining marks consume none. The renderer applies color and cursor control.
 */

/** Roles that can appear in the transcript. */
export type TranscriptRole = 'user' | 'assistant' | 'system' | 'error' | 'tool'

/** One conversation entry shown by the transcript. */
export interface TranscriptEntry {
  readonly role: TranscriptRole
  readonly text: string
}

/** Visual styles understood by the renderer. */
export type LineStyle =
  | 'default'
  | 'header'
  | 'user'
  | 'assistant'
  | 'system'
  | 'error'
  | 'tool'
  | 'composer'
  | 'status'
  | 'status-error'
  | 'dim'

/** One physical terminal row. */
export interface StyledLine {
  readonly text: string
  readonly style: LineStyle
}

/** Status bar content supplied by the state machine. */
export interface LayoutStatus {
  readonly text: string
  readonly hint: string
  readonly style: LineStyle
}

/** Everything needed to produce one frame. */
export interface LayoutInput {
  readonly width: number
  readonly height: number
  readonly title: string
  readonly details: string
  readonly entries: readonly TranscriptEntry[]
  readonly input: string
  readonly cursor: number
  readonly placeholder: string
  readonly scrollOffset: number
  readonly cursorVisible: boolean
  readonly status: LayoutStatus
}

/** A complete screen frame and cursor placement. */
export interface LayoutFrame {
  readonly width: number
  readonly height: number
  readonly lines: readonly StyledLine[]
  readonly cursorRow: number
  readonly cursorColumn: number
  readonly cursorVisible: boolean
}

const BLANK_LINE: StyledLine = { text: '', style: 'default' }

/** Build one frame from the current screen state. */
export function layout(input: LayoutInput): LayoutFrame {
  const width = Math.max(1, Math.floor(input.width))
  const height = Math.max(1, Math.floor(input.height))
  const rows = screenRows(height)
  const lines: StyledLine[] = []

  if (rows.header === 1) {
    lines.push({ text: joinSides(input.title, input.details, width), style: 'header' })
  }

  const transcript = buildTranscriptLines(input.entries, width)
  const maximum = Math.max(0, transcript.length - rows.transcript)
  const offset = clamp(input.scrollOffset, 0, maximum)
  const end = transcript.length - offset
  const start = Math.max(0, end - rows.transcript)
  const visible = transcript.slice(start, Math.max(start, end))

  for (const line of visible) lines.push(line)
  for (let index = visible.length; index < rows.transcript; index += 1) {
    lines.push(BLANK_LINE)
  }

  const composerRow = lines.length
  let cursorColumn = 0

  if (rows.composer === 1) {
    const window = composerWindow(input.input, input.cursor, Math.max(1, width - 2), input.placeholder)
    lines.push({
      text: truncateToWidth(`> ${window.text}`, width),
      style: 'composer',
    })
    cursorColumn = Math.min(width - 1, 2 + window.cursorColumn)
  }

  if (rows.status === 1) {
    lines.push({
      text: joinSides(input.status.text, input.status.hint, width),
      style: input.status.style,
    })
  }

  while (lines.length < height) lines.push(BLANK_LINE)
  if (lines.length > height) lines.length = height

  return {
    width,
    height,
    lines,
    cursorRow: rows.composer === 1 ? composerRow : Math.max(0, height - 1),
    cursorColumn: clamp(cursorColumn, 0, width - 1),
    cursorVisible: input.cursorVisible,
  }
}

/** Largest useful scroll offset for the current transcript and viewport. */
export function maxScrollOffset(
  entries: readonly TranscriptEntry[],
  width: number,
  height: number,
): number {
  const rows = screenRows(Math.max(1, Math.floor(height)))
  const transcript = buildTranscriptLines(entries, Math.max(1, Math.floor(width)))
  return Math.max(0, transcript.length - rows.transcript)
}

/** Terminal cell width of a plain-text string. */
export function displayWidth(text: string): number {
  let width = 0
  for (const character of text) width += characterWidth(character)
  return width
}

/** Split text into terminal-width-aware lines, preserving empty paragraphs. */
export function wrapText(text: string, width: number): string[] {
  const maximum = Math.max(1, Math.floor(width))
  const lines: string[] = []
  let line = ''
  let lineWidth = 0

  for (const character of text) {
    if (character === '\n') {
      lines.push(line)
      line = ''
      lineWidth = 0
      continue
    }

    const characterWidthValue = characterWidth(character)
    if (lineWidth + characterWidthValue > maximum && line.length > 0) {
      lines.push(line)
      line = ''
      lineWidth = 0
      if (character === ' ') continue
    }

    line += character
    lineWidth += characterWidthValue
  }

  lines.push(line)
  return lines.length === 0 ? [''] : lines
}

/** Start index of the previous code point. */
export function previousCodePointIndex(value: string, index: number): number {
  const cursor = clamp(index, 0, value.length)
  if (cursor <= 1) return 0
  const low = value.charCodeAt(cursor - 1)
  const high = value.charCodeAt(cursor - 2)
  if (low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff) {
    return cursor - 2
  }
  return cursor - 1
}

/** Start index of the next code point. */
export function nextCodePointIndex(value: string, index: number): number {
  const cursor = clamp(index, 0, value.length)
  if (cursor >= value.length) return value.length
  const high = value.charCodeAt(cursor)
  if (high >= 0xd800 && high <= 0xdbff && cursor + 1 < value.length) {
    const low = value.charCodeAt(cursor + 1)
    if (low >= 0xdc00 && low <= 0xdfff) return cursor + 2
  }
  return cursor + 1
}

interface ScreenRows {
  readonly header: number
  readonly transcript: number
  readonly composer: number
  readonly status: number
}

function screenRows(height: number): ScreenRows {
  const header = height >= 4 ? 1 : 0
  const composer = height >= 2 ? 1 : 0
  const status = height >= 3 ? 1 : 0
  const transcript = Math.max(0, height - header - composer - status)
  return { header, transcript, composer, status }
}

function buildTranscriptLines(entries: readonly TranscriptEntry[], width: number): StyledLine[] {
  const lines: StyledLine[] = []

  for (const entry of entries) {
    if (lines.length > 0) lines.push(BLANK_LINE)
    lines.push(...wrapEntry(entry, width))
  }

  return lines
}

function wrapEntry(entry: TranscriptEntry, width: number): StyledLine[] {
  const prefix = entry.role === 'user'
    ? 'you › '
    : entry.role === 'assistant'
      ? 'dsh › '
      : entry.role === 'error'
        ? 'err › '
        : entry.role === 'tool'
          ? ''
          : '· '
  const indent = ' '.repeat(displayWidth(prefix))
  const style = entryStyle(entry.role)
  const paragraphs = entry.text.split('\n')
  const lines: StyledLine[] = []

  for (let index = 0; index < paragraphs.length; index += 1) {
    const paragraph = paragraphs[index] ?? ''
    const firstPrefix = index === 0 ? prefix : indent
    const available = Math.max(1, width - displayWidth(firstPrefix))
    const wrapped = wrapText(paragraph, available)

    for (let lineIndex = 0; lineIndex < wrapped.length; lineIndex += 1) {
      const linePrefix = lineIndex === 0 ? firstPrefix : indent
      const line = `${linePrefix}${wrapped[lineIndex] ?? ''}`
      lines.push({ text: truncateToWidth(line, width), style })
    }
  }

  return lines.length === 0 ? [{ text: truncateToWidth(prefix, width), style }] : lines
}

function entryStyle(role: TranscriptRole): LineStyle {
  switch (role) {
    case 'user': return 'user'
    case 'assistant': return 'assistant'
    case 'system': return 'system'
    case 'error': return 'error'
    case 'tool': return 'tool'
  }
}

interface ComposerWindow {
  readonly text: string
  readonly cursorColumn: number
}

function composerWindow(
  input: string,
  cursor: number,
  maximum: number,
  placeholder: string,
): ComposerWindow {
  const width = Math.max(1, maximum)
  if (input.length === 0) {
    return { text: truncateToWidth(placeholder, width), cursorColumn: 0 }
  }

  const safeCursor = clamp(cursor, 0, input.length)
  const cursorWidth = displayWidth(input.slice(0, safeCursor))
  let start = 0

  if (cursorWidth >= width) {
    let accumulated = 0
    let index = safeCursor
    while (index > 0) {
      const previous = previousCodePointIndex(input, index)
      const characterWidthValue = displayWidth(input.slice(previous, index))
      if (accumulated + characterWidthValue >= width) break
      accumulated += characterWidthValue
      index = previous
    }
    start = index
  }

  return {
    text: truncateToWidth(input.slice(start), width),
    cursorColumn: Math.min(width - 1, displayWidth(input.slice(start, safeCursor))),
  }
}

function joinSides(left: string, right: string, width: number): string {
  if (width <= 0) return ''
  const leftText = truncateToWidth(left, width)
  if (right.length === 0) return leftText

  const rightText = truncateToWidth(right, width)
  const gap = width - displayWidth(leftText) - displayWidth(rightText)
  if (gap <= 0) return truncateToWidth(`${leftText} ${rightText}`, width)
  return `${leftText}${' '.repeat(gap)}${rightText}`
}

function truncateToWidth(text: string, width: number): string {
  const maximum = Math.max(0, Math.floor(width))
  if (maximum === 0) return ''

  let output = ''
  let used = 0
  for (const character of text) {
    const characterWidthValue = characterWidth(character)
    if (used + characterWidthValue > maximum) break
    output += character
    used += characterWidthValue
  }
  return output
}

function characterWidth(character: string): number {
  const code = character.codePointAt(0) ?? 0
  if (code === 0) return 0
  if (code < 0x20 || (code >= 0x7f && code < 0xa0)) return 0
  if (isCombining(code)) return 0
  if (isWide(code)) return 2
  return 1
}

function isCombining(code: number): boolean {
  return (code >= 0x0300 && code <= 0x036f)
    || (code >= 0x1ab0 && code <= 0x1aff)
    || (code >= 0x1dc0 && code <= 0x1dff)
    || (code >= 0x20d0 && code <= 0x20ff)
    || (code >= 0xfe20 && code <= 0xfe2f)
}

function isWide(code: number): boolean {
  return (code >= 0x1100 && code <= 0x115f)
    || (code >= 0x2600 && code <= 0x27bf)
    || (code >= 0x2e80 && code <= 0xa4cf)
    || (code >= 0xac00 && code <= 0xd7a3)
    || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0xfe10 && code <= 0xfe19)
    || (code >= 0xfe30 && code <= 0xfe6f)
    || (code >= 0xff00 && code <= 0xff60)
    || (code >= 0xffe0 && code <= 0xffe6)
    || (code >= 0x1f000 && code <= 0x1faff)
    || (code >= 0x20000 && code <= 0x3fffd)
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value))
}
