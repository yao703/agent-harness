/**
 * DeepSeek chat-completions request construction.
 *
 * The request asks for an SSE stream unless the caller disables it, and always
 * includes usage in the final streamed chunk when streaming. No sampling or
 * thinking option is sent unless the caller provides one, so the provider's
 * server-side defaults remain in effect.
 */

import { DeepSeekError } from './response.ts'

/** Roles accepted by the text-chat request body. */
export type DeepSeekRole = 'system' | 'user' | 'assistant' | 'tool'

/** A function call emitted by the assistant. */
export interface DeepSeekToolCall {
  readonly id: string
  readonly type: 'function'
  readonly function: {
    readonly name: string
    readonly arguments: string
  }
}

/** One message in the conversation. */
export interface DeepSeekChatMessage {
  readonly role: DeepSeekRole
  readonly content: string
  /** Assistant tool calls, serialized as `tool_calls`. */
  readonly toolCalls?: readonly DeepSeekToolCall[]
  /** Identifier of the call answered by a `tool` message. */
  readonly toolCallId?: string
}

/** A function tool advertised to the model. */
export interface DeepSeekToolDefinition {
  readonly type: 'function'
  readonly function: {
    readonly name: string
    readonly description?: string
    readonly parameters: Readonly<Record<string, unknown>>
  }
}

/** Wire representation with provider-specific snake_case fields. */
export interface DeepSeekWireMessage {
  readonly role: DeepSeekRole
  readonly content: string
  readonly tool_calls?: readonly DeepSeekToolCall[]
  readonly tool_call_id?: string
}

/** DeepSeek thinking toggle. */
export interface DeepSeekThinking {
  readonly type: 'enabled' | 'disabled'
}

/** Caller-controlled sampling and thinking options. */
export interface DeepSeekChatRequest {
  readonly messages: readonly DeepSeekChatMessage[]
  readonly temperature?: number
  readonly maxTokens?: number
  readonly topP?: number
  readonly stop?: string | readonly string[]
  readonly frequencyPenalty?: number
  readonly presencePenalty?: number
  readonly thinking?: DeepSeekThinking
  /** Ask the provider to emit one JSON object instead of prose. */
  readonly responseFormat?: 'json'
  readonly tools?: readonly DeepSeekToolDefinition[]
}

/**
 * Serialized request body.
 *
 * Optional properties are present with `undefined` values so callers can see
 * the complete shape; `JSON.stringify` omits them on the wire.
 */
export interface DeepSeekChatRequestBody {
  readonly model: string
  readonly messages: readonly DeepSeekWireMessage[]
  readonly stream: boolean
  readonly stream_options: { readonly include_usage: true } | undefined
  readonly temperature: number | undefined
  readonly max_tokens: number | undefined
  readonly top_p: number | undefined
  readonly stop: string | readonly string[] | undefined
  readonly frequency_penalty: number | undefined
  readonly presence_penalty: number | undefined
  readonly thinking: DeepSeekThinking | undefined
  readonly response_format: { readonly type: 'json_object' } | undefined
  readonly tools: readonly DeepSeekToolDefinition[] | undefined
}

/** Inputs for {@link prepareChatRequest}. */
export interface PrepareChatRequestInput {
  readonly model: string
  readonly baseUrl: string
  readonly apiKey: string
  readonly request: DeepSeekChatRequest
  /** Whether to request an SSE stream. Defaults to `true`. */
  readonly stream?: boolean
  readonly signal?: AbortSignal
}

/** A URL and fetch options ready for `fetch`. */
export interface DeepSeekPreparedRequest {
  readonly url: string
  readonly init: RequestInit
}

/**
 * Build the absolute chat-completions URL.
 *
 * A base URL ending in `/chat/completions` is accepted as-is. Otherwise the
 * path is appended, preserving `/v1` or any other prefix already present.
 */
export function buildChatCompletionsUrl(baseUrl: string): string {
  const normalized = requireText(baseUrl, 'baseUrl')
  let url: URL

  try {
    url = new URL(normalized)
  } catch (error: unknown) {
    throw new DeepSeekError(
      'INVALID_REQUEST',
      `Invalid DeepSeek base URL "${normalized}".`,
      { cause: error },
    )
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new DeepSeekError(
      'INVALID_REQUEST',
      `DeepSeek base URL must use http or https: "${normalized}".`,
    )
  }

  const path = url.pathname.replace(/\/+$/, '')
  url.pathname = path.endsWith('/chat/completions') ? path : `${path}/chat/completions`
  url.hash = ''
  return url.toString()
}

/** Build request headers without exposing the API key in diagnostics. */
export function buildHeaders(apiKey: string, stream = true): Record<string, string> {
  const key = requireText(apiKey, 'apiKey')
  if (/[\r\n]/.test(key)) {
    throw new DeepSeekError('INVALID_REQUEST', 'DeepSeek API key must not contain line breaks.')
  }

  return {
    Accept: stream ? 'text/event-stream' : 'application/json',
    'Content-Type': 'application/json',
    Authorization: `Bearer ${key}`,
  }
}

/** Build the JSON body sent to `/chat/completions`. */
export function buildRequestBody(
  model: string,
  request: DeepSeekChatRequest,
  stream = true,
): DeepSeekChatRequestBody {
  const normalizedModel = requireText(model, 'model')

  if (request.messages.length === 0) {
    throw new DeepSeekError('INVALID_REQUEST', 'DeepSeek requests require at least one message.')
  }

  const messages = request.messages.map(validateMessage)

  return {
    model: normalizedModel,
    messages,
    stream,
    stream_options: stream ? { include_usage: true } : undefined,
    temperature: optionalNumber(request.temperature, 'temperature'),
    max_tokens: optionalInteger(request.maxTokens, 'maxTokens'),
    top_p: optionalNumber(request.topP, 'topP'),
    stop: validateStop(request.stop),
    frequency_penalty: optionalNumber(request.frequencyPenalty, 'frequencyPenalty'),
    presence_penalty: optionalNumber(request.presencePenalty, 'presencePenalty'),
    thinking: validateThinking(request.thinking),
    response_format: request.responseFormat === 'json' ? { type: 'json_object' } : undefined,
    tools: validateTools(request.tools),
  }
}

/** Build the complete request, including cancellation support. */
export function prepareChatRequest(input: PrepareChatRequestInput): DeepSeekPreparedRequest {
  const stream = input.stream ?? true
  const body = buildRequestBody(input.model, input.request, stream)

  return {
    url: buildChatCompletionsUrl(input.baseUrl),
    init: {
      method: 'POST',
      headers: buildHeaders(input.apiKey, stream),
      body: JSON.stringify(body),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    },
  }
}

const ROLES: ReadonlySet<string> = new Set<DeepSeekRole>(['system', 'user', 'assistant', 'tool'])

function validateMessage(message: DeepSeekChatMessage): DeepSeekWireMessage {
  if (!ROLES.has(message.role)) {
    throw new DeepSeekError('INVALID_REQUEST', `Unsupported DeepSeek message role "${message.role}".`)
  }
  if (typeof message.content !== 'string') {
    throw new DeepSeekError('INVALID_REQUEST', 'DeepSeek message content must be a string.')
  }

  if (message.role === 'tool' && message.toolCallId === undefined) {
    throw new DeepSeekError(
      'INVALID_REQUEST',
      'DeepSeek tool messages require a "toolCallId".',
    )
  }
  if (message.role !== 'tool' && message.toolCallId !== undefined) {
    throw new DeepSeekError(
      'INVALID_REQUEST',
      'Only DeepSeek tool messages may include "toolCallId".',
    )
  }
  if (message.toolCalls !== undefined && message.role !== 'assistant') {
    throw new DeepSeekError(
      'INVALID_REQUEST',
      'Only DeepSeek assistant messages may include "toolCalls".',
    )
  }

  return {
    role: message.role,
    content: message.content,
    ...(message.toolCalls === undefined
      ? {}
      : { tool_calls: validateToolCalls(message.toolCalls) }),
    ...(message.toolCallId === undefined ? {} : { tool_call_id: message.toolCallId }),
  }
}

function validateToolCalls(value: readonly DeepSeekToolCall[]): readonly DeepSeekToolCall[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new DeepSeekError(
      'INVALID_REQUEST',
      'DeepSeek assistant toolCalls must be a non-empty array.',
    )
  }

  const ids = new Set<string>()
  return value.map(call => {
    if (typeof call.id !== 'string' || call.id.trim().length === 0) {
      throw new DeepSeekError('INVALID_REQUEST', 'DeepSeek tool call IDs must be non-empty strings.')
    }
    if (ids.has(call.id)) {
      throw new DeepSeekError('INVALID_REQUEST', `Duplicate DeepSeek tool call ID "${call.id}".`)
    }
    ids.add(call.id)
    if (call.type !== 'function') {
      throw new DeepSeekError('INVALID_REQUEST', 'DeepSeek only supports function tool calls.')
    }
    if (typeof call.function.name !== 'string' || call.function.name.trim().length === 0) {
      throw new DeepSeekError('INVALID_REQUEST', 'DeepSeek tool call names must be non-empty strings.')
    }
    if (typeof call.function.arguments !== 'string') {
      throw new DeepSeekError('INVALID_REQUEST', 'DeepSeek tool call arguments must be a string.')
    }
    return {
      id: call.id,
      type: 'function',
      function: {
        name: call.function.name,
        arguments: call.function.arguments,
      },
    }
  })
}

function validateTools(
  value: readonly DeepSeekToolDefinition[] | undefined,
): readonly DeepSeekToolDefinition[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length === 0) {
    throw new DeepSeekError('INVALID_REQUEST', 'DeepSeek tools must be a non-empty array.')
  }

  const names = new Set<string>()
  return value.map(tool => {
    if (tool.type !== 'function') {
      throw new DeepSeekError('INVALID_REQUEST', 'DeepSeek only supports function tools.')
    }
    const name = requireText(tool.function.name, 'tool name')
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) {
      throw new DeepSeekError(
        'INVALID_REQUEST',
        `DeepSeek tool name "${name}" must match [a-zA-Z0-9_-]{1,64}.`,
      )
    }
    if (names.has(name)) {
      throw new DeepSeekError('INVALID_REQUEST', `Duplicate DeepSeek tool name "${name}".`)
    }
    names.add(name)
    if (tool.function.description !== undefined && typeof tool.function.description !== 'string') {
      throw new DeepSeekError('INVALID_REQUEST', 'DeepSeek tool descriptions must be strings.')
    }
    if (!isRecord(tool.function.parameters)) {
      throw new DeepSeekError('INVALID_REQUEST', 'DeepSeek tool parameters must be JSON objects.')
    }
    return {
      type: 'function',
      function: {
        name,
        ...(tool.function.description === undefined
          ? {}
          : { description: tool.function.description }),
        parameters: tool.function.parameters,
      },
    }
  })
}

function validateThinking(value: DeepSeekThinking | undefined): DeepSeekThinking | undefined {
  if (value === undefined) return undefined
  if (value.type !== 'enabled' && value.type !== 'disabled') {
    throw new DeepSeekError('INVALID_REQUEST', 'DeepSeek thinking type must be "enabled" or "disabled".')
  }
  return { type: value.type }
}

function validateStop(
  value: string | readonly string[] | undefined,
): string | readonly string[] | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'string') return value
  if (value.length === 0) return undefined
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0) {
      throw new DeepSeekError('INVALID_REQUEST', 'DeepSeek stop sequences must be non-empty strings.')
    }
  }
  return [...value]
}

function optionalNumber(value: number | undefined, label: string): number | undefined {
  if (value === undefined) return undefined
  if (!Number.isFinite(value)) {
    throw new DeepSeekError('INVALID_REQUEST', `DeepSeek ${label} must be a finite number.`)
  }
  return value
}

function optionalInteger(value: number | undefined, label: string): number | undefined {
  if (value === undefined) return undefined
  if (!Number.isInteger(value) || value <= 0) {
    throw new DeepSeekError('INVALID_REQUEST', `DeepSeek ${label} must be a positive integer.`)
  }
  return value
}

function requireText(value: string, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new DeepSeekError('INVALID_REQUEST', `DeepSeek ${label} must be a non-empty string.`)
  }
  return value.trim()
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
