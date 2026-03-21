/** Transport-agnostic types for the Resilient Channel Protocol */

/** Inbound event from any external system */
export interface InboundEvent {
  /** Unique ID from the external system (message ID, webhook delivery ID) */
  externalId: string
  /** Sender identifier for allowlist gating */
  senderId: string
  /** Event body */
  content: string
  /** Routing context (chat_id, channel_id, http path, etc.) */
  routing: Record<string, string>
  /** ISO timestamp from the external system */
  timestamp: string
  /** Attached file saved to local disk (images, audio, PDFs, etc.) */
  filePath?: string
  /** Original filename */
  fileName?: string
  /** Additional file paths (e.g., video key frames) */
  extraFiles?: string[]
}

/** Event buffered during disconnect */
export interface BufferedEvent {
  seq: number
  externalId: string
  content: string
  routing: Record<string, string>
  receivedAt: string
}

/** Persisted channel state — the self-healing brain */
export interface ChannelState {
  runId: string
  sessionCount: number
  lastEventId: string | null
  lastProcessedAt: string | null
  pendingEvents: BufferedEvent[]
  contextSummary: string | null
  transport: string
  status: 'connected' | 'buffering' | 'resuming'
  createdAt: string
  updatedAt: string
}

/** Transport adapter interface — thin, platform-specific */
export interface ChannelTransport {
  name: string
  start(): Promise<void>
  stop(): Promise<void>
  onEvent: (event: InboundEvent) => void
  send?(destination: string, text: string): Promise<void>
}

/** ResilientChannel constructor options */
export interface ChannelOpts {
  name: string
  transport: ChannelTransport
  allowlist?: Set<string>
  maxBufferSize?: number
  stateDir?: string
  instructions?: string
  twoWay?: boolean
  port?: number
}
