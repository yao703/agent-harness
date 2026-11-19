/**
 * Validated user configuration for the terminal application.
 *
 * The first version supports only the built-in text-chat providers. The
 * loader rejects unknown fields instead of silently ignoring them.
 */

/** Provider identifiers accepted without a custom `setup` module. */
export const BUILTIN_PROVIDERS = ['deepseek', 'seed'] as const

/** A provider implemented by the built-in adapters. */
export type BuiltinProvider = (typeof BUILTIN_PROVIDERS)[number]

/** The model route selected in `config.json`. */
export interface ModelConfig {
  /** Built-in provider name. */
  readonly provider: BuiltinProvider
  /** Provider-specific model ID, or Seed inference endpoint ID. */
  readonly name: string
}

/** Connection details for the selected provider's HTTP API. */
export interface ConnectionConfig {
  /** Absolute base URL, including any API version prefix. */
  readonly baseUrl: string
  /** API key sent as a bearer token. Never written to session traces. */
  readonly apiKey: string
}

/** Validated and immutable application configuration. */
export interface AppConfig {
  readonly model: ModelConfig
  readonly connection: ConnectionConfig
}