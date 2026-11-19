/**
 * DeepSeek provider description and factory.
 *
 * The application resolves the configured model route and asks this module for
 * an adapter. Transport uses native `fetch`; the plugin installs no tools and
 * depends on neither application bootstrap nor configuration modules.
 */

import { DeepSeekAdapter } from './adapter.ts'
import type { DeepSeekAdapterConfig, DeepSeekAdapterOptions } from './adapter.ts'

/** Provider identifier stored in `config.json`. */
export const DEEPSEEK_PROVIDER_ID = 'deepseek' as const

/** Human-readable provider name. */
export const DEEPSEEK_DISPLAY_NAME = 'DeepSeek'

/** Default API root used when a configuration omits an explicit base URL. */
export const DEEPSEEK_DEFAULT_BASE_URL = 'https://api.deepseek.com'

/** Static provider description consumed by application assembly. */
export interface DeepSeekProviderDefinition {
  readonly id: typeof DEEPSEEK_PROVIDER_ID
  readonly displayName: string
  readonly defaultBaseUrl: string
  createAdapter(config: DeepSeekAdapterConfig, options?: DeepSeekAdapterOptions): DeepSeekAdapter
}

/** Built-in DeepSeek provider. */
export const deepseekProvider: DeepSeekProviderDefinition = {
  id: DEEPSEEK_PROVIDER_ID,
  displayName: DEEPSEEK_DISPLAY_NAME,
  defaultBaseUrl: DEEPSEEK_DEFAULT_BASE_URL,
  createAdapter: (config, options) => new DeepSeekAdapter(config, options),
}

/** Create a DeepSeek adapter from a resolved model route. */
export function createDeepSeekAdapter(
  config: DeepSeekAdapterConfig,
  options?: DeepSeekAdapterOptions,
): DeepSeekAdapter {
  return deepseekProvider.createAdapter(config, options)
}

export { DeepSeekAdapter }
export { DeepSeekCompletionBuilder, DeepSeekError, collectCompletion, parseStreamChunk } from './response.ts'
export { buildChatCompletionsUrl, buildHeaders, buildRequestBody, prepareChatRequest } from './request.ts'
export { parseSseStream, streamChatChunks } from './stream.ts'

export type {
  DeepSeekAdapterConfig,
  DeepSeekAdapterOptions,
  DeepSeekStreamOptions,
  ModelAdapter,
} from './adapter.ts'
export type {
  DeepSeekChatMessage,
  DeepSeekChatRequest,
  DeepSeekChatRequestBody,
  DeepSeekPreparedRequest,
  DeepSeekRole,
  DeepSeekThinking,
  DeepSeekToolCall,
  DeepSeekToolDefinition,
  DeepSeekWireMessage,
} from './request.ts'
export type {
  DeepSeekChoice,
  DeepSeekCompletion,
  DeepSeekDelta,
  DeepSeekStreamChunk,
  DeepSeekToolCallDelta,
  DeepSeekUsage,
} from './response.ts'
export type { DeepSeekSseEvent, ParseSseOptions } from './stream.ts'
