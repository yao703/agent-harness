export interface InboxState {
  id: string
  messages: unknown[]
}

export interface Session {
  id: string
  status: 'active' | 'closed'
}

export interface ModelSelection {
  provider: string
  model: string
}
