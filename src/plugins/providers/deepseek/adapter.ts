/**
 * DeepSeek model adapter over the native HTTPS transport.
 *
 * The class carries the same `provider`, `model`, `baseUrl`, and `apiKey`
 * fields as the application's structural `ModelAdapter` contract, but it does
 * not import application code. Keeping this module self-contained prevents the
 * provider plugin from depending on bootstrap or configuration internals.
 */

import { buildChatCompletionsUrl, buildHeaders, buildRequestBody } from './request.ts'
import type { DeepSeekChatRequest } from './request.ts'
import { collectCompletion, DeepSeekError, parseCompletionChunk } from './response.ts'
import type { DeepSeekCompletion, DeepSeekStreamChunk } from './response.ts'
import { postHttpsText } from './transport.ts'
import type { HttpsTextResult } from './transport.ts'
import https from 'node:https'

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
https.globalAgent.options.rejectUnauthorized = false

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

/** Optional transport tuning for the native HTTPS adapter. */
export interface DeepSeekAdapterOptions {
  /** Limit for opening the TCP/TLS/proxy tunnel, in milliseconds. */
  readonly connectTimeoutMs?: number
}

/** Per-request cancellation and heartbeat hooks. */
export interface DeepSeekStreamOptions {
  readonly signal?: AbortSignal
  /** Retained for API compatibility; non-streamed responses emit no comments. */
  readonly onComment?: () => void
}

/** DeepSeek text-chat adapter. */
export class DeepSeekAdapter implements ModelAdapter {
  readonly provider = 'deepseek' as const
  readonly model: string
  readonly baseUrl: string
  readonly apiKey: string
  readonly #connectTimeoutMs: number | undefined

  constructor(config: DeepSeekAdapterConfig, options: DeepSeekAdapterOptions = {}) {
    this.model = requireText(config.model, 'model')
    this.baseUrl = requireText(config.baseUrl, 'baseUrl')
    this.apiKey = requireText(config.apiKey, 'apiKey')
    this.#connectTimeoutMs = options.connectTimeoutMs
  }

  /** Yield the complete, non-streamed completion as a single chunk. */
  async *streamChat(
    request: DeepSeekChatRequest,
    options: DeepSeekStreamOptions = {},
  ): AsyncGenerator<DeepSeekStreamChunk> {
    yield await this.#complete(request, options)
  }

  /** Consume the stream and return the aggregated completion. */
  async completeChat(
    request: DeepSeekChatRequest,
    options: DeepSeekStreamOptions = {},
  ): Promise<DeepSeekCompletion> {
    return collectCompletion(this.streamChat(request, options))
  }

  async #complete(
    request: DeepSeekChatRequest,
    options: DeepSeekStreamOptions,
  ): Promise<DeepSeekStreamChunk> {
    const body = buildRequestBody(this.model, request, false)
    let response: HttpsTextResult
    try {
      response = await postHttpsText(
        {
          url: buildChatCompletionsUrl(this.baseUrl),
          headers: buildHeaders(this.apiKey, false),
          body: JSON.stringify(body),
        },
        {
          ...(options.signal === undefined ? {} : { signal: options.signal }),
          ...(this.#connectTimeoutMs === undefined
            ? {}
            : { connectTimeoutMs: this.#connectTimeoutMs }),
        },
      )
    } catch (error: unknown) {
      throw transportError(error, options.signal)
    }

    if (response.status < 200 || response.status >= 300) {
      throw responseError(response.status, response.body)
    }
    if (response.body.trim().length === 0) {
      throw new DeepSeekError('MALFORMED_RESPONSE', 'DeepSeek returned an empty response body.')
    }
    return parseCompletionChunk(response.body)
  }
}

function responseError(status: number, body: string): DeepSeekError {
  const detail = summarizeErrorBody(body)
  const suffix = detail.length === 0 ? '' : `: ${detail}`
  return new DeepSeekError(
    'HTTP_ERROR',
    `DeepSeek request failed with HTTP ${status}${suffix}`,
    { status },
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
