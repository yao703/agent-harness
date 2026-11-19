/**
 * Server-sent event parsing for DeepSeek streams.
 *
 * The parser implements SSE framing directly on the response byte stream: it
 * handles LF, CRLF, and CR line endings, chunk boundaries inside a line or a
 * CRLF pair, comments, multi-line data fields, and an unterminated final event.
 * JSON decoding remains in `response.ts`.
 */

import { DeepSeekError, parseStreamChunk } from './response.ts'
import type { DeepSeekStreamChunk } from './response.ts'

/** One dispatched SSE frame. */
export interface DeepSeekSseEvent {
  readonly event: string | null
  readonly id: string | null
  readonly data: string
  readonly retry: number | null
}

/** Options for SSE parsing. */
export interface ParseSseOptions {
  /** Called for heartbeat comments such as `: keep-alive`. */
  readonly onComment?: () => void
}

interface SseState {
  event: string | null
  id: string | null
  retry: number | null
  data: string[]
}

interface LineBreak {
  readonly index: number
  readonly length: number
}

/**
 * Yield complete SSE frames from a response body.
 *
 * The final unterminated line is treated as a line when the stream ends, and a
 * pending data buffer is dispatched even without a trailing blank line.
 */
export async function* parseSseStream(
  body: ReadableStream<Uint8Array>,
  options: ParseSseOptions = {},
): AsyncGenerator<DeepSeekSseEvent> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  const state: SseState = { event: null, id: null, retry: null, data: [] }
  let buffer = ''
  let atStart = true

  try {
    while (true) {
      const result = await reader.read()
      if (result.done) break

      buffer += decoder.decode(result.value, { stream: true })
      if (atStart && buffer.length > 0) {
        if (buffer.charCodeAt(0) === 0xfeff) buffer = buffer.slice(1)
        atStart = false
      }

      while (true) {
        const lineBreak = findLineBreak(buffer, false)
        if (lineBreak === undefined) break
        const line = buffer.slice(0, lineBreak.index)
        buffer = buffer.slice(lineBreak.index + lineBreak.length)
        const event = consumeLine(line, state, options.onComment)
        if (event !== undefined) yield event
      }
    }

    buffer += decoder.decode()
    if (atStart && buffer.length > 0 && buffer.charCodeAt(0) === 0xfeff) {
      buffer = buffer.slice(1)
    }

    while (true) {
      const lineBreak = findLineBreak(buffer, true)
      if (lineBreak === undefined) break
      const line = buffer.slice(0, lineBreak.index)
      buffer = buffer.slice(lineBreak.index + lineBreak.length)
      const event = consumeLine(line, state, options.onComment)
      if (event !== undefined) yield event
    }

    if (buffer.length > 0) {
      const event = consumeLine(buffer, state, options.onComment)
      if (event !== undefined) yield event
    }

    const finalEvent = consumeLine('', state, options.onComment)
    if (finalEvent !== undefined) yield finalEvent
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

/**
 * Parse SSE frames and yield typed DeepSeek chunks until `[DONE]`.
 *
 * @throws {DeepSeekError} for malformed frames, invalid JSON, or in-band API
 * errors.
 */
export async function* streamChatChunks(
  body: ReadableStream<Uint8Array>,
  options: ParseSseOptions = {},
): AsyncGenerator<DeepSeekStreamChunk> {
  for await (const frame of parseSseStream(body, options)) {
    const data = frame.data.trim()
    if (data.length === 0) continue
    if (data === '[DONE]') return
    if (frame.event === 'error') {
      throw new DeepSeekError('API_ERROR', `DeepSeek stream error: ${data}`)
    }
    yield parseStreamChunk(data)
  }
}

function consumeLine(
  line: string,
  state: SseState,
  onComment: (() => void) | undefined,
): DeepSeekSseEvent | undefined {
  if (line.length === 0) {
    if (state.data.length === 0) {
      state.event = null
      return undefined
    }

    const event: DeepSeekSseEvent = {
      event: state.event,
      id: state.id,
      data: state.data.join('\n'),
      retry: state.retry,
    }
    state.event = null
    state.data = []
    return event
  }

  if (line.startsWith(':')) {
    onComment?.()
    return undefined
  }

  const colon = line.indexOf(':')
  const field = colon === -1 ? line : line.slice(0, colon)
  let value = colon === -1 ? '' : line.slice(colon + 1)
  if (value.startsWith(' ')) value = value.slice(1)

  switch (field) {
    case 'data':
      state.data.push(value)
      break
    case 'event':
      state.event = value
      break
    case 'id':
      if (!value.includes('\u0000')) state.id = value
      break
    case 'retry':
      if (/^\d+$/.test(value)) state.retry = Number(value)
      break
    default:
      break
  }

  return undefined
}

function findLineBreak(buffer: string, atEnd: boolean): LineBreak | undefined {
  for (let index = 0; index < buffer.length; index += 1) {
    const character = buffer[index]
    if (character === '\n') return { index, length: 1 }
    if (character !== '\r') continue
    if (index + 1 < buffer.length) {
      return { index, length: buffer[index + 1] === '\n' ? 2 : 1 }
    }
    return atEnd ? { index, length: 1 } : undefined
  }
  return undefined
}
