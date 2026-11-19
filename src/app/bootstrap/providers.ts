/**
 * Built-in provider selection for the first text-chat release.
 *
 * DeepSeek uses the fetch-backed adapter from the provider plugin. Seed remains
 * a descriptor placeholder until its transport is implemented. The API key is
 * never logged or copied into diagnostics.
 */

import { createDeepSeekAdapter } from '../../plugins/providers/deepseek/index.ts'
import { BUILTIN_PROVIDERS } from '../config/types.ts'
import type { AppConfig, BuiltinProvider } from '../config/types.ts'
import type { ModelAdapter, SetupContext } from './context.ts'

/** Static description of a built-in provider. */
export interface BuiltinProviderDefinition {
  readonly id: BuiltinProvider
  readonly displayName: string
  readonly defaultBaseUrl: string
  readonly createAdapter: (config: AppConfig) => ModelAdapter
}

/** Secret-free provider summary returned to the bootstrap. */
export interface RegisteredProvider {
  readonly provider: BuiltinProvider
  readonly model: string
}

const DEEPSEEK_BASE_URL = 'https://api.deepseek.com'
const SEED_BASE_URL = 'https://ark.cn-beijing.volces.com/api/v3'

const BUILTIN_PROVIDER_DEFINITIONS: Readonly<Record<BuiltinProvider, BuiltinProviderDefinition>> = {
  deepseek: {
    id: 'deepseek',
    displayName: 'DeepSeek',
    defaultBaseUrl: DEEPSEEK_BASE_URL,
    createAdapter: config => createDeepSeekAdapter({
      model: config.model.name,
      baseUrl: config.connection.baseUrl,
      apiKey: config.connection.apiKey,
    }),
  },
  seed: {
    id: 'seed',
    displayName: 'Seed (Doubao)',
    defaultBaseUrl: SEED_BASE_URL,
    createAdapter: config => createPlaceholderAdapter(config, 'seed'),
  },
}

const BUILTIN_PROVIDER_SET: ReadonlySet<string> = new Set<string>(BUILTIN_PROVIDERS)

/** Whether a runtime string names a built-in provider. */
export function isBuiltinProvider(value: string): value is BuiltinProvider {
  return BUILTIN_PROVIDER_SET.has(value)
}

/** Look up the definition for a built-in provider. */
export function builtinProviderDefinition(provider: BuiltinProvider): BuiltinProviderDefinition {
  return BUILTIN_PROVIDER_DEFINITIONS[provider]
}

/** Select a built-in provider definition, rejecting unknown names. */
export function selectBuiltinProvider(provider: string): BuiltinProviderDefinition {
  if (!isBuiltinProvider(provider)) {
    throw new UnsupportedProviderError(provider)
  }
  return BUILTIN_PROVIDER_DEFINITIONS[provider]
}

/**
 * Register the adapter selected by `config.model.provider` on the mounted Core.
 *
 * @returns a summary that is safe to expose to modes and diagnostics.
 */
export function registerBuiltInProvider(context: SetupContext): RegisteredProvider {
  const provider = selectBuiltinProvider(context.config.model.provider)
  context.registerModelAdapter(provider.createAdapter(context.config))
  return {
    provider: provider.id,
    model: context.config.model.name,
  }
}

function createPlaceholderAdapter(config: AppConfig, provider: BuiltinProvider): ModelAdapter {
  return Object.freeze({
    provider,
    model: config.model.name,
    baseUrl: config.connection.baseUrl,
    apiKey: config.connection.apiKey,
  })
}

/** A configured provider name that has no built-in adapter. */
export class UnsupportedProviderError extends Error {
  readonly provider: string

  constructor(provider: string) {
    super(
      `Unsupported model provider "${provider}". `
        + `Built-in providers: ${BUILTIN_PROVIDERS.join(', ')}.`,
    )
    this.name = 'UnsupportedProviderError'
    this.provider = provider
  }
}
