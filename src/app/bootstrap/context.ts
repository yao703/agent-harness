/**
 * Setup contracts for the application bootstrap.
 *
 * A user-supplied setup module receives a {@link SetupContext} after Core is
 * mounted and before the Agent is created. Model and tool registrations are
 * forwarded to the mounted Core; disposables are retained by the bootstrap and
 * released in reverse order when the Harness shuts down.
 */

import type { AppConfig } from '../config/types.ts'

/** A model adapter registered on the mounted Core. */
export interface ModelAdapter {
  /** Provider identifier used by the adapter. */
  readonly provider: string
  /** Provider-specific model ID, or Seed inference endpoint ID. */
  readonly model: string
  /** Absolute API base URL, including any version prefix. */
  readonly baseUrl: string
  /** Bearer token for the provider API. Never write this to a session trace. */
  readonly apiKey: string
}

/** JSON object used for tool parameter schemas and arguments. */
export type JsonObject = Readonly<Record<string, unknown>>

/** Per-invocation information available to a tool executor. */
export interface ToolExecutionContext {
  /** Aborted when the user cancels the current Agent task. */
  readonly signal?: AbortSignal
}

/** Result returned to the model after a tool invocation. */
export interface ToolExecutionResult {
  /** Text content sent back as the `tool` message. */
  readonly content: string
  /** Whether the content describes a failed invocation. */
  readonly isError?: boolean
}

/** A model-facing tool executor registered on the mounted Core. */
export interface ToolExecutor {
  /** Stable tool name used in model requests. */
  readonly name: string
  /** Optional description included in the tool schema. */
  readonly description?: string
  /** JSON Schema describing the arguments accepted by {@link execute}. */
  readonly parameters?: JsonObject
  /** Execute one call. Invalid input should throw a user-safe error. */
  execute(
    input: unknown,
    context: ToolExecutionContext,
  ): ToolExecutionResult | Promise<ToolExecutionResult>
}

/** Work that must run when the Harness disposes. */
export interface Disposable {
  dispose(): void | Promise<void>
}

/** Registration methods exposed by a mounted Core. */
export interface CoreRegistrar {
  registerModelAdapter(adapter: ModelAdapter): void
  registerToolExecutor(executor: ToolExecutor): void
}

/** Runtime services passed to a user setup module. */
export interface SetupContext {
  readonly config: AppConfig
  readonly configPath: string
  readonly cwd: string
  readonly dshHome: string
  readonly sessionId: string
  registerModelAdapter(adapter: ModelAdapter): void
  registerToolExecutor(executor: ToolExecutor): void
  registerDisposable(disposable: Disposable): void
}

/** Function shape required from a setup module's default export. */
export type SetupFunction = (context: SetupContext) => void | Promise<void>

/** Module shape loaded from a setup path. */
export interface SetupModule {
  readonly default?: SetupFunction
}

/** Stable categories for setup failures. */
export type SetupErrorCode =
  | 'SETUP_IMPORT_FAILED'
  | 'SETUP_INVALID_EXPORT'
  | 'SETUP_FAILED'
  | 'MODEL_ADAPTER_INVALID'
  | 'MODEL_ADAPTER_ALREADY_REGISTERED'
  | 'MODEL_ADAPTER_MISSING'
  | 'TOOL_EXECUTOR_INVALID'
  | 'TOOL_EXECUTOR_ALREADY_REGISTERED'
  | 'DISPOSABLE_INVALID'

/** A user-facing setup failure with a stable category. */
export class SetupError extends Error {
  readonly code: SetupErrorCode

  constructor(code: SetupErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'SetupError'
    this.code = code
  }
}

/**
 * In-memory registrar used by placeholder Core implementations and tests.
 *
 * The first release binds one model route, so a second adapter is rejected
 * instead of silently replacing the first.
 */
export class RegistrationLedger implements CoreRegistrar {
  #modelAdapter: ModelAdapter | undefined
  readonly #toolExecutors = new Map<string, ToolExecutor>()

  get modelAdapter(): ModelAdapter | undefined {
    return this.#modelAdapter
  }

  get toolExecutors(): readonly ToolExecutor[] {
    return [...this.#toolExecutors.values()]
  }

  registerModelAdapter(adapter: ModelAdapter): void {
    assertModelAdapter(adapter)
    if (this.#modelAdapter !== undefined) {
      throw new SetupError(
        'MODEL_ADAPTER_ALREADY_REGISTERED',
        `A model adapter for "${this.#modelAdapter.provider}" is already registered; `
          + `cannot register "${adapter.provider}".`,
      )
    }
    this.#modelAdapter = adapter
  }

  registerToolExecutor(executor: ToolExecutor): void {
    assertToolExecutor(executor)
    const name = executor.name.trim()
    if (this.#toolExecutors.has(name)) {
      throw new SetupError(
        'TOOL_EXECUTOR_ALREADY_REGISTERED',
        `Tool executor "${name}" is already registered.`,
      )
    }
    this.#toolExecutors.set(name, executor)
  }
}

/** Inputs for {@link createSetupContext}. */
export interface CreateSetupContextOptions {
  readonly config: AppConfig
  readonly configPath: string
  readonly cwd: string
  readonly dshHome: string
  readonly sessionId: string
  readonly registrar: CoreRegistrar
}

/** A setup context and the disposables registered through it. */
export interface SetupContextHandle {
  readonly context: SetupContext
  readonly disposables: readonly Disposable[]
}

/** Build the context passed to a setup module. */
export function createSetupContext(options: CreateSetupContextOptions): SetupContextHandle {
  const disposables: Disposable[] = []
  const context: SetupContext = {
    config: options.config,
    configPath: options.configPath,
    cwd: options.cwd,
    dshHome: options.dshHome,
    sessionId: options.sessionId,
    registerModelAdapter: adapter => options.registrar.registerModelAdapter(adapter),
    registerToolExecutor: executor => options.registrar.registerToolExecutor(executor),
    registerDisposable: disposable => {
      assertDisposable(disposable)
      disposables.push(disposable)
    },
  }

  return { context, disposables }
}

function assertModelAdapter(adapter: ModelAdapter): void {
  for (const field of ['provider', 'model', 'baseUrl', 'apiKey'] as const) {
    if (typeof adapter[field] !== 'string' || adapter[field].trim().length === 0) {
      throw new SetupError(
        'MODEL_ADAPTER_INVALID',
        `Model adapter field "${field}" must be a non-empty string.`,
      )
    }
  }
}

function assertToolExecutor(executor: ToolExecutor): void {
  if (typeof executor.name !== 'string' || executor.name.trim().length === 0) {
    throw new SetupError(
      'TOOL_EXECUTOR_INVALID',
      'A tool executor must provide a non-empty "name" string.',
    )
  }
  if (executor.description !== undefined && typeof executor.description !== 'string') {
    throw new SetupError(
      'TOOL_EXECUTOR_INVALID',
      `Tool executor "${executor.name}" has a non-string description.`,
    )
  }
  if (
    executor.parameters !== undefined
    && (typeof executor.parameters !== 'object'
      || executor.parameters === null
      || Array.isArray(executor.parameters))
  ) {
    throw new SetupError(
      'TOOL_EXECUTOR_INVALID',
      `Tool executor "${executor.name}" parameters must be a JSON object.`,
    )
  }
  if (typeof executor.execute !== 'function') {
    throw new SetupError(
      'TOOL_EXECUTOR_INVALID',
      `Tool executor "${executor.name}" must provide an execute() function.`,
    )
  }
}

function assertDisposable(disposable: Disposable): void {
  if (typeof disposable.dispose !== 'function') {
    throw new SetupError(
      'DISPOSABLE_INVALID',
      'A disposable must provide a dispose() function.',
    )
  }
}
