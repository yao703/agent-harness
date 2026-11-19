/**
 * Assemble one Harness instance from validated configuration.
 *
 * The ordering is fixed by the product lifecycle: load configuration, allocate
 * the Session and its trace, mount Core, run a user setup module or register a
 * built-in provider, then create the Agent. The first release returns an idle
 * Harness; terminal and one-shot modes drive the Agent in later layers.
 */

import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadConfig } from '../config/load.ts'
import type { ConfigWarning, LoadConfigOptions, LoadedConfig } from '../config/load.ts'
import type { AppConfig } from '../config/types.ts'
import { createSetupContext, RegistrationLedger, SetupError } from './context.ts'
import type {
  CoreRegistrar,
  Disposable,
  ModelAdapter,
  SetupContext,
  SetupContextHandle,
  SetupFunction,
  SetupModule,
  ToolExecutor,
} from './context.ts'
import { registerBuiltInProvider } from './providers.ts'
import { registerBuiltInTools } from './tools.ts'

const TRACE_FILE_NAME = 'session.jsonl'
const SESSION_DIRECTORY_NAME = 'sessions'

/** Session identity and on-disk trace location. */
export interface HarnessSession {
  readonly id: string
  readonly directory: string
  readonly tracePath: string
}

/** Trace target created before Core mounts. */
export interface HarnessTrace {
  readonly directory: string
  readonly path: string
}

/** Secret-free model route exposed to modes and diagnostics. */
export interface HarnessModel {
  readonly provider: string
  readonly name: string
  readonly baseUrl: string
}

/** A live Agent created by the mounted Core. */
export interface AgentHandle {
  readonly id: string
  readonly sessionId: string
  dispose?(): void | Promise<void>
}

/** Inputs Core needs before any adapter or tool is registered. */
export interface CoreMountRequest {
  readonly config: AppConfig
  readonly configPath: string
  readonly cwd: string
  readonly dshHome: string
  readonly session: HarnessSession
}

/** Inputs used to create the run's single Agent. */
export interface CreateAgentOptions {
  readonly sessionId: string
  readonly cwd: string
  readonly tracePath: string
  readonly model: HarnessModel
}

/** Core after mount: registrations plus Agent creation and teardown. */
export interface MountedCore extends CoreRegistrar {
  createAgent(options: CreateAgentOptions): AgentHandle | Promise<AgentHandle>
  dispose(): void | Promise<void>
}

/** Factory seam for the real Cordis-backed Core. */
export interface CoreRuntime {
  mount(request: CoreMountRequest): MountedCore | Promise<MountedCore>
}

/** Fully assembled application state for one CLI invocation. */
export interface Harness {
  readonly config: AppConfig
  readonly configPath: string
  readonly dshHome: string
  readonly cwd: string
  readonly session: HarnessSession
  readonly trace: HarnessTrace
  readonly model: HarnessModel
  readonly agent: AgentHandle
  readonly tools: readonly ToolExecutor[]
  readonly core: MountedCore
  dispose(): Promise<void>
}

/** Options for {@link createHarness}. */
export interface CreateHarnessOptions {
  /** Already validated configuration; skips the load step when present. */
  readonly loadedConfig?: LoadedConfig
  /** Explicit configuration file path when this function loads configuration. */
  readonly configPath?: string
  /** Environment used for `DSH_HOME`; defaults to `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Working directory recorded with the Session; defaults to `process.cwd()`. */
  readonly cwd?: string
  /**
   * User setup module resolved relative to the configuration directory.
   * This becomes part of `AppConfig` once the schema accepts a setup field.
   */
  readonly setupPath?: string
  /** Core factory seam; a placeholder Core is used when omitted. */
  readonly core?: CoreRuntime
  /** Session ID override for tests; defaults to a random UUID. */
  readonly sessionId?: string
  /** Receives non-fatal configuration warnings. */
  readonly onWarning?: (warning: ConfigWarning) => void
}

/** Stable categories for Harness assembly failures. */
export type HarnessErrorCode = 'TRACE_INIT_FAILED' | 'SESSION_ID_INVALID'

/** A user-facing Harness assembly failure with a stable category. */
export class HarnessError extends Error {
  readonly code: HarnessErrorCode

  constructor(code: HarnessErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'HarnessError'
    this.code = code
  }
}

/**
 * Build the Harness for one invocation.
 *
 * @throws {ConfigError} when configuration loading fails.
 * @throws {SetupError} when a setup module is invalid or registers no model.
 * @throws {HarnessError} when the Session trace cannot be initialized.
 */
export async function createHarness(options: CreateHarnessOptions = {}): Promise<Harness> {
  const cwd = resolve(options.cwd ?? process.cwd())
  const loadedConfig = options.loadedConfig ?? await loadConfig(buildLoadOptions(options))
  const config = loadedConfig.config
  const sessionId = options.sessionId ?? randomUUID()
  assertSessionId(sessionId)

  const sessionDirectory = sessionDirectoryPath(loadedConfig.dshHome, cwd, sessionId)
  const tracePath = join(sessionDirectory, TRACE_FILE_NAME)
  const session: HarnessSession = { id: sessionId, directory: sessionDirectory, tracePath }
  const trace: HarnessTrace = { directory: sessionDirectory, path: tracePath }

  await initializeTrace(sessionDirectory, tracePath)

  const coreRuntime = options.core ?? createPlaceholderCoreRuntime()
  let mountedCore: MountedCore | undefined
  let setupHandle: SetupContextHandle | undefined

  try {
    const mountRequest: CoreMountRequest = {
      config,
      configPath: loadedConfig.configPath,
      cwd,
      dshHome: loadedConfig.dshHome,
      session,
    }
    const core = await coreRuntime.mount(mountRequest)
    mountedCore = core

    let registeredAdapter: ModelAdapter | undefined
    const registeredTools: ToolExecutor[] = []
    const registrar: CoreRegistrar = {
      registerModelAdapter: adapter => {
        core.registerModelAdapter(adapter)
        registeredAdapter = adapter
      },
      registerToolExecutor: executor => {
        core.registerToolExecutor(executor)
        registeredTools.push(executor)
      },
    }

    setupHandle = createSetupContext({
      config,
      configPath: loadedConfig.configPath,
      cwd,
      dshHome: loadedConfig.dshHome,
      sessionId,
      registrar,
    })

    if (options.setupPath === undefined) {
      registerBuiltInProvider(setupHandle.context)
      registerBuiltInTools(setupHandle.context)
    } else {
      await runSetupModule(options.setupPath, loadedConfig.configPath, setupHandle.context)
    }

    if (registeredAdapter === undefined) {
      throw new SetupError(
        'MODEL_ADAPTER_MISSING',
        'Setup completed without registering a model adapter.',
      )
    }

    const model = describeModel(registeredAdapter)
    const agent = await core.createAgent({
      sessionId,
      cwd,
      tracePath,
      model,
    })

    return new DefaultHarness({
      config,
      configPath: loadedConfig.configPath,
      dshHome: loadedConfig.dshHome,
      cwd,
      session,
      trace,
      model,
      agent,
      tools: registeredTools,
      core,
      disposables: setupHandle.disposables,
    })
  } catch (error: unknown) {
    if (setupHandle !== undefined) {
      await disposeQuietly(setupHandle.disposables)
    }
    if (mountedCore !== undefined) {
      await disposeQuietly([mountedCore])
    }
    throw error
  }
}

interface DefaultHarnessOptions {
  readonly config: AppConfig
  readonly configPath: string
  readonly dshHome: string
  readonly cwd: string
  readonly session: HarnessSession
  readonly trace: HarnessTrace
  readonly model: HarnessModel
  readonly agent: AgentHandle
  readonly tools: readonly ToolExecutor[]
  readonly core: MountedCore
  readonly disposables: readonly Disposable[]
}

class DefaultHarness implements Harness {
  readonly config: AppConfig
  readonly configPath: string
  readonly dshHome: string
  readonly cwd: string
  readonly session: HarnessSession
  readonly trace: HarnessTrace
  readonly model: HarnessModel
  readonly agent: AgentHandle
  readonly tools: readonly ToolExecutor[]
  readonly core: MountedCore
  readonly #disposables: readonly Disposable[]
  #disposed = false

  constructor(options: DefaultHarnessOptions) {
    this.config = options.config
    this.configPath = options.configPath
    this.dshHome = options.dshHome
    this.cwd = options.cwd
    this.session = options.session
    this.trace = options.trace
    this.model = options.model
    this.agent = options.agent
    this.tools = options.tools
    this.core = options.core
    this.#disposables = [...options.disposables]
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return
    this.#disposed = true

    const errors: unknown[] = []
    const disposeAgent = this.agent.dispose
    if (disposeAgent !== undefined) {
      await captureError(() => disposeAgent.call(this.agent), errors)
    }

    for (let index = this.#disposables.length - 1; index >= 0; index -= 1) {
      const disposable = this.#disposables[index]
      if (disposable !== undefined) {
        await captureError(() => disposable.dispose(), errors)
      }
    }

    await captureError(() => this.core.dispose(), errors)

    const first = errors[0]
    if (first === undefined) return
    if (errors.length === 1) throw first
    throw new AggregateError(errors, 'Harness disposal failed')
  }
}

class PlaceholderCoreRuntime implements CoreRuntime {
  mount(_request: CoreMountRequest): MountedCore {
    return new PlaceholderMountedCore()
  }
}

class PlaceholderMountedCore implements MountedCore {
  readonly #registrations = new RegistrationLedger()

  registerModelAdapter(adapter: ModelAdapter): void {
    this.#registrations.registerModelAdapter(adapter)
  }

  registerToolExecutor(executor: ToolExecutor): void {
    this.#registrations.registerToolExecutor(executor)
  }

  createAgent(options: CreateAgentOptions): AgentHandle {
    return {
      id: `agent-${randomUUID()}`,
      sessionId: options.sessionId,
    }
  }

  dispose(): void {}
}

function createPlaceholderCoreRuntime(): CoreRuntime {
  return new PlaceholderCoreRuntime()
}

function buildLoadOptions(options: CreateHarnessOptions): LoadConfigOptions {
  return {
    env: options.env ?? process.env,
    ...(options.configPath === undefined ? {} : { configPath: options.configPath }),
    ...(options.onWarning === undefined ? {} : { onWarning: options.onWarning }),
  }
}

function sessionDirectoryPath(dshHome: string, cwd: string, sessionId: string): string {
  return join(dshHome, SESSION_DIRECTORY_NAME, hashWorkingDirectory(cwd), sessionId)
}

/**
 * Stable 16-hex-character key for a working directory.
 *
 * This value is part of the on-disk trace layout; changing the algorithm
 * orphans existing trace directories.
 */
function hashWorkingDirectory(cwd: string): string {
  return createHash('sha256').update(cwd).digest('hex').slice(0, 16)
}

function assertSessionId(sessionId: string): void {
  if (
    sessionId.length === 0
    || sessionId === '.'
    || sessionId === '..'
    || sessionId.includes('/')
    || sessionId.includes('\\')
  ) {
    throw new HarnessError('SESSION_ID_INVALID', `Invalid session ID "${sessionId}".`)
  }
}

async function initializeTrace(directory: string, tracePath: string): Promise<void> {
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32') {
      await chmod(directory, 0o700)
    }
    await writeFile(tracePath, '', { flag: 'a', mode: 0o600 })
    if (process.platform !== 'win32') {
      await chmod(tracePath, 0o600)
    }
  } catch (error: unknown) {
    throw new HarnessError(
      'TRACE_INIT_FAILED',
      `Failed to initialize session trace at ${tracePath}: ${errorMessage(error)}`,
      { cause: error },
    )
  }
}

async function runSetupModule(
  setupPath: string,
  configPath: string,
  context: SetupContext,
): Promise<void> {
  const absolutePath = resolve(dirname(configPath), setupPath)
  let module: unknown

  try {
    module = await import(pathToFileURL(absolutePath).href)
  } catch (error: unknown) {
    throw new SetupError(
      'SETUP_IMPORT_FAILED',
      `Failed to load setup module ${absolutePath}: ${errorMessage(error)}`,
      { cause: error },
    )
  }

  const setup = readSetupFunction(module, absolutePath)

  try {
    await setup(context)
  } catch (error: unknown) {
    if (error instanceof SetupError) throw error
    throw new SetupError(
      'SETUP_FAILED',
      `Setup module ${absolutePath} failed: ${errorMessage(error)}`,
      { cause: error },
    )
  }
}

function readSetupFunction(module: unknown, modulePath: string): SetupFunction {
  const setup = isSetupModule(module) ? module.default : undefined
  if (typeof setup !== 'function') {
    throw new SetupError(
      'SETUP_INVALID_EXPORT',
      `Setup module ${modulePath} must default-export a function.`,
    )
  }
  return setup
}

function isSetupModule(value: unknown): value is SetupModule {
  return typeof value === 'object' && value !== null
}

function describeModel(adapter: ModelAdapter): HarnessModel {
  return {
    provider: adapter.provider,
    name: adapter.model,
    baseUrl: adapter.baseUrl,
  }
}

async function disposeQuietly(disposables: readonly Disposable[]): Promise<void> {
  for (let index = disposables.length - 1; index >= 0; index -= 1) {
    const disposable = disposables[index]
    if (disposable === undefined) continue
    try {
      await disposable.dispose()
    } catch {
      continue
    }
  }
}

async function captureError(
  action: () => void | Promise<void>,
  errors: unknown[],
): Promise<void> {
  try {
    await action()
  } catch (error: unknown) {
    errors.push(error)
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
