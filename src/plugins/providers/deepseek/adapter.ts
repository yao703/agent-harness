/**
 * DeepSeek model adapter over the native Fetch API.
 *
 * The class carries the same `provider`, `model`, `baseUrl`, and `apiKey`
 * fields as the application's structural `ModelAdapter` contract, but it does
 * not import application code. Keeping this module self-contained prevents the
 * provider plugin from depending on bootstrap or configuration internals.
 */

import { prepareChatRequest } from './request.ts'
import type { DeepSeekChatRequest } from './request.ts'
import { collectCompletion, DeepSeekError } from './response.ts'
import type { DeepSeekCompletion, DeepSeekStreamChunk } from './response.ts'
import { streamChatChunks } from './stream.ts'

/** Structural model-adapter contract used by the application bootstrap. */
export interface ModelAdapter {
  readonly provider: string
  readonly model: string
  readonly baseUrl: string
  readonly apiKey: string
}

/** Connection values required to create an adapter. */
export interface DeepSeekAdapterConfig {
  readonly model: string
  readonly baseUrl: string
  readonly apiKey: string
}

/** Injection seam for tests; production uses `globalThis.fetch`. */
export interface DeepSeekAdapterOptions {
  readonly fetch?: typeof fetch
}

/** Per-request cancellation and heartbeat hooks. */
export interface DeepSeekStreamOptions {
  readonly signal?: AbortSignal
  readonly onComment?: () => void
}

/** DeepSeek text-chat adapter. */
export class DeepSeekAdapter implements ModelAdapter {
  readonly provider = 'deepseek' as const
  readonly model: string
  readonly baseUrl: string
  readonly apiKey: string
  readonly #fetch: typeof fetch

  constructor(config: DeepSeekAdapterConfig, options: DeepSeekAdapterOptions = {}) {
    this.model = requireText(config.model, 'model')
    this.baseUrl = requireText(config.baseUrl, 'baseUrl')
    this.apiKey = requireText(config.apiKey, 'apiKey')
    this.#fetch = resolveFetch(options.fetch)
  }

  /** Stream parsed provider chunks. */
  async *streamChat(
    request: DeepSeekChatRequest,
    options: DeepSeekStreamOptions = {},
  ): AsyncGenerator<DeepSeekStreamChunk> {
    const response = await this.#send(request, options)
    const body = response.body

    if (body === null) {
      throw new DeepSeekError('MALFORMED_RESPONSE', 'DeepSeek returned an empty response body.')
    }

    const parseOptions = options.onComment === undefined
      ? {}
      : { onComment: options.onComment }
    yield* streamChatChunks(body, parseOptions)
  }

  /** Consume the stream and return the aggregated completion. */
  async completeChat(
    request: DeepSeekChatRequest,
    options: DeepSeekStreamOptions = {},
  ): Promise<DeepSeekCompletion> {
    return collectCompletion(this.streamChat(request, options))
  }

  async #send(
    request: DeepSeekChatRequest,
    options: DeepSeekStreamOptions,
  ): Promise<Response> {
    const prepared = prepareChatRequest({
      model: this.model,
      baseUrl: this.baseUrl,
      apiKey: this.apiKey,
      request,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })

    let response: Response
    try {
      response = await this.#fetch(prepared.url, prepared.init)
    } catch (error: unknown) {
      throw transportError(error, options.signal)
    }

    if (!response.ok) throw await responseError(response)
    return response
  }
}

function resolveFetch(fetchImpl: typeof fetch | undefined): typeof fetch {
  if (fetchImpl !== undefined) return fetchImpl
  if (typeof globalThis.fetch !== 'function') {
    throw new DeepSeekError(
      'INVALID_REQUEST',
      'DeepSeek provider requires a global fetch implementation.',
    )
  }
  return globalThis.fetch.bind(globalThis)
}

async function responseError(response: Response): Promise<DeepSeekError> {
  let detail = ''

  try {
    detail = summarizeErrorBody(await response.text())
  } catch (error: unknown) {
    return new DeepSeekError(
      'HTTP_ERROR',
      `DeepSeek request failed with HTTP ${response.status}.`,
      { status: response.status, cause: error },
    )
  }

  const suffix = detail.length === 0 ? '' : `: ${detail}`
  return new DeepSeekError(
    'HTTP_ERROR',
    `DeepSeek request failed with HTTP ${response.status}${suffix}`,
    { status: response.status },
  )
}

function summarizeErrorBody(text: string): string {
  const trimmed = text.trim()
  if (trimmed.length === 0) return ''

  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (isRecord(parsed)) {
      if (isRecord(parsed.error) && typeof parsed.error.message === 'string') {
        return parsed.error.message
      }
      if (typeof parsed.message === 'string') return parsed.message
    }
  } catch {
    return limit(trimmed)
  }

  return limit(trimmed)
}

function limit(text: string): string {
  const maximum = 2000
  return text.length <= maximum ? text : `${text.slice(0, maximum)}...`
}

function transportError(error: unknown, signal: AbortSignal | undefined): DeepSeekError {
  if (error instanceof DeepSeekError) return error
  if (signal?.aborted === true || isAbortError(error)) {
    return new DeepSeekError(
      'ABORTED',
      'DeepSeek request was cancelled.',
      { cause: error },
    )
  }
  return new DeepSeekError(
    'TRANSPORT_ERROR',
    `DeepSeek request failed: ${errorMessage(error)}`,
    { cause: error },
  )
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error
    && (error.name === 'AbortError' || error.name === 'TimeoutError')
}

function requireText(value: string, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new DeepSeekError('INVALID_REQUEST', `DeepSeek ${label} must be a non-empty string.`)
  }
  return value.trim()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
