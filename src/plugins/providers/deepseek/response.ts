/**
 * DeepSeek chat-completions response types and stream aggregation.
 *
 * Wire fields follow the OpenAI-compatible protocol used by DeepSeek. Parsed
 * values use camelCase, expose `reasoning_content` as `reasoningContent`, keep
 * a missing `finish_reason` as null, and report absent counters as undefined.
 */

/** Stable categories for DeepSeek provider failures. */
export type DeepSeekErrorCode =
  | 'INVALID_REQUEST'
  | 'TRANSPORT_ERROR'
  | 'HTTP_ERROR'
  | 'API_ERROR'
  | 'MALFORMED_RESPONSE'
  | 'ABORTED'

/** Options accepted by {@link DeepSeekError}. */
export interface DeepSeekErrorOptions {
  readonly cause?: unknown
  readonly status?: number
}

/** A provider failure that is safe to show to a user. */
export class DeepSeekError extends Error {
  readonly code: DeepSeekErrorCode
  readonly status: number | undefined

  constructor(code: DeepSeekErrorCode, message: string, options: DeepSeekErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'DeepSeekError'
    this.code = code
    this.status = options.status
  }
}

/** Token accounting for one completion. */
export interface DeepSeekUsage {
  readonly promptTokens: number
  readonly completionTokens: number
  readonly totalTokens: number
  readonly promptCacheHitTokens: number | undefined
  readonly promptCacheMissTokens: number | undefined
  readonly reasoningTokens: number | undefined
}

/** Incremental function call data in one stream chunk. */
export interface DeepSeekToolCallDelta {
  /** Position of this call within the assistant message. */
  readonly index: number
  readonly id: string | undefined
  readonly type: string | undefined
  readonly function: {
    readonly name: string | undefined
    readonly arguments: string | undefined
  } | undefined
}

/** Incremental assistant content in one stream chunk. */
export interface DeepSeekDelta {
  readonly role: string | undefined
  readonly content: string | undefined
  readonly reasoningContent: string | undefined
  readonly toolCalls?: readonly DeepSeekToolCallDelta[]
}

/** One completion choice in a stream chunk. */
export interface DeepSeekChoice {
  readonly index: number
  readonly delta: DeepSeekDelta
  readonly finishReason: string | null
}

/** A parsed `chat.completion.chunk` object. */
export interface DeepSeekStreamChunk {
  readonly id: string | undefined
  readonly object: string | undefined
  readonly created: number | undefined
  readonly model: string | undefined
  readonly choices: readonly DeepSeekChoice[]
  readonly usage: DeepSeekUsage | undefined
}

/** Aggregated text, reasoning, finish reason, and usage from a stream. */
export interface DeepSeekCompletion {
  readonly text: string
  readonly reasoning: string
  readonly finishReason: string | null
  readonly usage: DeepSeekUsage | undefined
  readonly id: string | undefined
  readonly model: string | undefined
}

/** Accumulates stream chunks into one completion. */
export class DeepSeekCompletionBuilder {
  #text = ''
  #reasoning = ''
  #finishReason: string | null = null
  #usage: DeepSeekUsage | undefined
  #id: string | undefined
  #model: string | undefined

  /** Add one parsed chunk. Only choice index 0 contributes text and finish state. */
  add(chunk: DeepSeekStreamChunk): this {
    if (this.#id === undefined) this.#id = chunk.id
    if (this.#model === undefined) this.#model = chunk.model
    if (chunk.usage !== undefined) this.#usage = chunk.usage

    for (const choice of chunk.choices) {
      if (choice.index !== 0) continue
      if (choice.delta.content !== undefined) this.#text += choice.delta.content
      if (choice.delta.reasoningContent !== undefined) {
        this.#reasoning += choice.delta.reasoningContent
      }
      if (choice.finishReason !== null) this.#finishReason = choice.finishReason
    }

    return this
  }

  /** Produce the immutable completion snapshot. */
  build(): DeepSeekCompletion {
    return {
      text: this.#text,
      reasoning: this.#reasoning,
      finishReason: this.#finishReason,
      usage: this.#usage,
      id: this.#id,
      model: this.#model,
    }
  }
}

/** Aggregate an async stream of chunks into one completion. */
export async function collectCompletion(
  chunks: AsyncIterable<DeepSeekStreamChunk>,
): Promise<DeepSeekCompletion> {
  const builder = new DeepSeekCompletionBuilder()
  for await (const chunk of chunks) builder.add(chunk)
  return builder.build()
}

/**
 * Parse one SSE `data` payload.
 *
 * @throws {DeepSeekError} with code `MALFORMED_RESPONSE` for invalid JSON or
 * shape, and `API_ERROR` for an in-band `{ "error": ... }` payload.
 */
export function parseStreamChunk(data: string): DeepSeekStreamChunk {
  const record = parseJsonRecord(data)
  const choicesValue = record.choices

  if (choicesValue !== undefined && choicesValue !== null && !Array.isArray(choicesValue)) {
    throw malformed('DeepSeek response field "choices" must be an array or null.')
  }

  const choices = Array.isArray(choicesValue)
    ? choicesValue.map((value, index) => parseChoice(value, index))
    : []

  return {
    id: optionalString(record, 'id'),
    object: optionalString(record, 'object'),
    created: optionalNumber(record, 'created'),
    model: optionalString(record, 'model'),
    choices,
    usage: parseUsage(record.usage),
  }
}

/**
 * Parse one complete, non-streamed `chat.completion` payload.
 *
 * The result uses the stream-chunk representation so callers can consume both
 * transport modes uniformly: each choice's `message` is exposed as `delta`.
 */
export function parseCompletionChunk(data: string): DeepSeekStreamChunk {
  const record = parseJsonRecord(data)
  const choicesValue = record.choices

  if (choicesValue !== undefined && choicesValue !== null && !Array.isArray(choicesValue)) {
    throw malformed('DeepSeek response field choices must be an array or null.')
  }

  const choices = Array.isArray(choicesValue)
    ? choicesValue.map((value, index) => parseCompletionChoice(value, index))
    : []

  return {
    id: optionalString(record, 'id'),
    object: optionalString(record, 'object'),
    created: optionalNumber(record, 'created'),
    model: optionalString(record, 'model'),
    choices,
    usage: parseUsage(record.usage),
  }
}

function parseJsonRecord(data: string): Record<string, unknown> {
  let value: unknown

  try {
    value = JSON.parse(data)
  } catch (error: unknown) {
    throw new DeepSeekError(
      'MALFORMED_RESPONSE',
      `DeepSeek stream contained invalid JSON: ${errorMessage(error)}`,
      { cause: error },
    )
  }

  if (!isRecord(value)) {
    throw malformed('DeepSeek stream payload must be a JSON object.')
  }

  if (value.error !== undefined && value.error !== null) throw apiError(value)
  return value
}

function parseChoice(value: unknown, fallbackIndex: number): DeepSeekChoice {
  if (!isRecord(value)) {
    throw malformed('DeepSeek response choice must be an object.')
  }

  const index = optionalNumber(value, 'index') ?? fallbackIndex
  const delta = isRecord(value.delta) ? parseDelta(value.delta) : emptyDelta()
  const finishReason = parseFinishReason(value.finish_reason)

  return { index, delta, finishReason }
}

function parseCompletionChoice(value: unknown, fallbackIndex: number): DeepSeekChoice {
  if (!isRecord(value)) {
    throw malformed('DeepSeek response choice must be an object.')
  }

  const index = optionalNumber(value, 'index') ?? fallbackIndex
  const delta = isRecord(value.message) ? parseMessageDelta(value.message) : emptyDelta()
  const finishReason = parseFinishReason(value.finish_reason)

  return { index, delta, finishReason }
}

function parseMessageDelta(record: Record<string, unknown>): DeepSeekDelta {
  const toolCalls = parseToolCallDeltas(record.tool_calls)
  return {
    role: optionalString(record, 'role'),
    content: optionalString(record, 'content'),
    reasoningContent: optionalString(record, 'reasoning_content'),
    ...(toolCalls.length === 0 ? {} : { toolCalls }),
  }
}

function parseDelta(record: Record<string, unknown>): DeepSeekDelta {
  const toolCalls = parseToolCallDeltas(record.tool_calls)
  return {
    role: optionalString(record, 'role'),
    content: optionalString(record, 'content'),
    reasoningContent: optionalString(record, 'reasoning_content'),
    ...(toolCalls.length === 0 ? {} : { toolCalls }),
  }
}

function emptyDelta(): DeepSeekDelta {
  return { role: undefined, content: undefined, reasoningContent: undefined }
}

function parseToolCallDeltas(value: unknown): DeepSeekToolCallDelta[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) {
    throw malformed('DeepSeek response field "tool_calls" must be an array or null.')
  }

  return value.map((entry, fallbackIndex) => {
    if (!isRecord(entry)) {
      throw malformed('DeepSeek tool call delta must be an object.')
    }
    const index = optionalNumber(entry, 'index') ?? fallbackIndex
    if (!Number.isInteger(index) || index < 0) {
      throw malformed('DeepSeek tool call delta index must be a non-negative integer.')
    }
    const functionValue = entry.function
    let functionDelta: DeepSeekToolCallDelta['function']
    if (functionValue === undefined || functionValue === null) {
      functionDelta = undefined
    } else if (!isRecord(functionValue)) {
      throw malformed('DeepSeek tool call delta function must be an object.')
    } else {
      functionDelta = {
        name: optionalString(functionValue, 'name'),
        arguments: optionalString(functionValue, 'arguments'),
      }
    }

    return {
      index,
      id: optionalString(entry, 'id'),
      type: optionalString(entry, 'type'),
      function: functionDelta,
    }
  })
}

function parseFinishReason(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') {
    throw malformed('DeepSeek response field "finish_reason" must be a string or null.')
  }
  return value
}

function parseUsage(value: unknown): DeepSeekUsage | undefined {
  if (value === undefined || value === null) return undefined
  if (!isRecord(value)) {
    throw malformed('DeepSeek response field "usage" must be an object or null.')
  }

  const promptTokens = requiredNumber(value, 'prompt_tokens', 'usage')
  const completionTokens = requiredNumber(value, 'completion_tokens', 'usage')
  const totalTokens = requiredNumber(value, 'total_tokens', 'usage')
  const promptDetails = isRecord(value.prompt_tokens_details) ? value.prompt_tokens_details : undefined
  const completionDetails = isRecord(value.completion_tokens_details)
    ? value.completion_tokens_details
    : undefined

  return {
    promptTokens,
    completionTokens,
    totalTokens,
    promptCacheHitTokens: optionalNumber(value, 'prompt_cache_hit_tokens')
      ?? (promptDetails === undefined ? undefined : optionalNumber(promptDetails, 'cached_tokens')),
    promptCacheMissTokens: optionalNumber(value, 'prompt_cache_miss_tokens'),
    reasoningTokens: optionalNumber(value, 'reasoning_tokens')
      ?? (completionDetails === undefined
        ? undefined
        : optionalNumber(completionDetails, 'reasoning_tokens')),
  }
}

function apiError(record: Record<string, unknown>): DeepSeekError {
  const raw = record.error
  let message = 'Unknown DeepSeek API error'
  let type: string | undefined

  if (isRecord(raw)) {
    if (typeof raw.message === 'string') message = raw.message
    if (typeof raw.type === 'string') type = raw.type
  } else if (typeof raw === 'string') {
    message = raw
  }

  const suffix = type === undefined ? '' : ` (${type})`
  return new DeepSeekError('API_ERROR', `DeepSeek API error: ${message}${suffix}`)
}

function requiredNumber(
  record: Record<string, unknown>,
  key: string,
  context: string,
): number {
  const value = optionalNumber(record, key)
  if (value === undefined) {
    throw malformed(`DeepSeek ${context} field "${key}" must be a number.`)
  }
  return value
}

function optionalNumber(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw malformed(`DeepSeek response field "${key}" must be a finite number.`)
  }
  return value
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') {
    throw malformed(`DeepSeek response field "${key}" must be a string.`)
  }
  return value
}

function malformed(detail: string): DeepSeekError {
  return new DeepSeekError('MALFORMED_RESPONSE', detail)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
