/**
 * The live agent contract: identity, inbox and model access, status, and the
 * `agent/*` events a driver dispatches. Creation, driving, and liveness belong
 * to the driver; this package provides no service and no factory.
 *
 * @module @lab/dsh-agent
 */

export * from './runtime-types.ts'
export * from './types.ts'
export { AgentModel, modelSelectionProjectionDefinition, installModelSelection } from './model-selection.ts'
export type { ModelSelectionProjectionState } from './model-selection.ts'
export * from './consumed-work.ts'
export { agentCarrier, agentEvents, assembleContextFor, emitAgentEvent } from './dispatch.ts'
export type { AgentEventDispatch, AgentSubjectEvent } from './dispatch.ts'
