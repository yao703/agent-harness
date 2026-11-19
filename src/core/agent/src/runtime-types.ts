import type { InboxState, ModelSelection, Session } from './types'

export interface Agent {
  id: string
  inbox: InboxState
  session: Session
  model: ModelSelection
}
