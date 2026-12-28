export interface Message {
  id: string
  from: 'user' | 'muse'
  text: string
  replyTo?: string
}

export interface ModelSelection {
  model: string
  effort?: string
}

export interface ModelOption extends ModelSelection {
  choices: string[]
}

export interface RoomState {
  session: string
  cwd?: string
  thread?: string | null
  threadWrite?: boolean
  threadNetwork?: boolean
  threadNotice?: string
  seen: string[]
  queue: Message[]
  lastReplyHash?: string
  museCalls?: number[]
  musePaused?: boolean
  rulesVersion?: number
  verified?: boolean
  vm?: string | null
  device?: string | null
  selection?: ModelSelection
  original?: ModelSelection
  active?: number
  outgoing?: { body: string; createdAt?: string; tag?: string; rulesVersion?: number } | null
  uncertain?: boolean
}

export interface RoomStore {
  state: RoomState
  save(): void
}

export interface CodexSession {
  readonly write?: boolean
  readonly network?: boolean
  thread?: string | null
  turn?: { id?: string } | null
  initial?: ModelSelection
  attach(threadId?: string | null): Promise<string | null>
  models(): Promise<ModelOption[]>
  ask(messages: Message[], selection?: ModelSelection): Promise<string>
  steer(messages: Message[]): Promise<boolean>
}

export interface ChatEvent {
  event: string
  seq?: number
  payload: Record<string, unknown>
  raw?: Record<string, unknown>
}

export interface ChatStream extends AsyncIterable<ChatEvent> {
  close(): void
}

export interface MuseTransport {
  vm: { id: string }
  subscribe(options: { sessionId: string; signal: AbortSignal }): Promise<ChatStream>
  sendMessage(text: string, options: { sessionId: string; signal: AbortSignal }): Promise<{
    messageId?: string
    raw?: Record<string, unknown>
  }>
  close(): void
}
