/**
 * ResilientChannel — Self-healing MCP channel server
 *
 * Owns all resilience: state persistence, event buffering,
 * session resume with replay, deduplication, and context survival.
 * Transport adapters are thin and pluggable.
 *
 * Inspired by NVIDIA NemoClaw's state persistence patterns.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'http'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, appendFileSync } from 'fs'
import { join } from 'path'
import { randomUUID } from 'crypto'
import type { ChannelOpts, ChannelState, ChannelTransport, InboundEvent, BufferedEvent } from './types.js'

export class ResilientChannel {
  private mcp: Server
  private transport: ChannelTransport
  private state: ChannelState
  private stateDir: string
  private statePath: string
  private allowlist: Set<string> | null
  private maxBufferSize: number
  private seq = 0
  private seenIds = new Set<string>()
  private name: string
  private twoWay: boolean
  private connected = false

  constructor(opts: ChannelOpts) {
    this.name = opts.name
    this.transport = opts.transport
    this.allowlist = opts.allowlist ?? null
    this.maxBufferSize = opts.maxBufferSize ?? 500
    this.twoWay = opts.twoWay ?? !!opts.transport.send
    this.stateDir = opts.stateDir ?? join(
      process.env.HOME || '~',
      '.claude', 'channels', opts.name,
    )
    this.statePath = join(this.stateDir, 'state.json')

    // Ensure state directory exists
    mkdirSync(this.stateDir, { recursive: true })
    mkdirSync(join(this.stateDir, 'runs'), { recursive: true })

    // Load or create state
    this.state = this.loadState()

    // Build MCP server
    this.mcp = new Server(
      { name: opts.name, version: '0.1.0' },
      {
        capabilities: {
          experimental: { 'claude/channel': {} },
          ...(this.twoWay ? { tools: {} } : {}),
        },
        instructions: this.buildInstructions(opts.instructions),
      },
    )

    // Register tools if two-way
    if (this.twoWay) {
      this.registerTools()
    }

    // Wire transport callback
    this.transport.onEvent = (event) => this.handleInboundEvent(event)
  }

  async start(): Promise<void> {
    // Snapshot state before new session
    if (existsSync(this.statePath)) {
      const ts = new Date().toISOString().replace(/[:.]/g, '-')
      copyFileSync(this.statePath, join(this.stateDir, `state.${ts}.bak`))
    }

    // Increment session count, generate run ID
    this.state.sessionCount++
    this.state.runId = this.generateRunId()
    this.state.status = 'resuming'
    this.saveState()

    // Create run directory
    const runDir = join(this.stateDir, 'runs', this.state.runId)
    mkdirSync(runDir, { recursive: true })

    // Choose MCP transport: HTTP (when MCP_HTTP_PORT is set) or stdio (default).
    const httpPortRaw = process.env.MCP_HTTP_PORT
    if (httpPortRaw) {
      const httpPort = Number(httpPortRaw)
      const httpHost = process.env.MCP_HTTP_HOST || '127.0.0.1'
      // Plain JSON-RPC handler — bypass the SDK's transport (which forbids
      // simultaneous connects and bleeds state in stateless mode). We only
      // need POST request/response; SSE server-push isn't used by HTTP MCP
      // clients in practice.
      const httpServer = createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
        this.log(`HTTP ${req.method} ${req.url}`)
        if (!req.url?.startsWith('/mcp')) {
          res.writeHead(404).end('not found')
          return
        }
        if (req.method !== 'POST') {
          res.writeHead(405).end('method not allowed')
          return
        }
        try {
          const chunks: Buffer[] = []
          for await (const chunk of req) chunks.push(chunk as Buffer)
          const raw = Buffer.concat(chunks).toString('utf-8')
          const rpc = JSON.parse(raw) as { jsonrpc: string; id: number | string | null; method: string; params?: any }
          const result = await this.dispatchRpc(rpc.method, rpc.params ?? {})
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }))
        } catch (err) {
          const detail = (err as Error)?.stack || (err as Error)?.message || JSON.stringify(err)
          this.log(`HTTP POST /mcp error: ${detail}`)
          if (!res.headersSent) {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: String(err) } }))
          }
        }
      })
      await new Promise<void>((resolve) => httpServer.listen(httpPort, httpHost, () => resolve()))
      this.connected = true
      this.log(`MCP HTTP listening on http://${httpHost}:${httpPort}/mcp`)
    } else {
      const transport = new StdioServerTransport()
      await this.mcp.connect(transport)
      this.connected = true
      // Handle stdio close — switch to buffering mode
      process.stdin.on('end', () => this.handleDisconnect())
      process.stdin.on('error', () => this.handleDisconnect())
    }

    this.log(`Session #${this.state.sessionCount} started (run: ${this.state.runId})`)

    // Replay pending events from prior disconnect
    await this.replayPendingEvents()

    // Mark connected
    this.state.status = 'connected'
    this.saveState()

    // Start transport (polling, listening, etc.)
    await this.transport.start()
    this.log(`Transport "${this.transport.name}" started`)
  }

  // --- Plain JSON-RPC dispatcher (HTTP poll mode) ---

  private async dispatchRpc(method: string, params: any): Promise<any> {
    if (method === 'initialize') {
      return {
        protocolVersion: '2024-11-05',
        capabilities: { experimental: { 'claude/channel': {} }, tools: {} },
        serverInfo: { name: this.name, version: '0.1.0' },
      }
    }
    if (method === 'tools/list') {
      return {
        tools: [
          {
            name: 'reply',
            description: 'Send a reply back through the channel',
            inputSchema: {
              type: 'object',
              properties: {
                destination: { type: 'string', description: 'Routing destination (chat_id, etc.)' },
                text: { type: 'string', description: 'Message to send' },
              },
              required: ['destination', 'text'],
            },
          },
          {
            name: 'fetch_pending',
            description: 'Drain and acknowledge buffered inbound events',
            inputSchema: {
              type: 'object',
              properties: { max: { type: 'number', description: 'Max events to return (default 50)' } },
            },
          },
          {
            name: 'update_context',
            description: 'Save a context summary that persists across session restarts',
            inputSchema: {
              type: 'object',
              properties: { summary: { type: 'string', description: '1-2 sentence summary' } },
              required: ['summary'],
            },
          },
        ],
      }
    }
    if (method === 'tools/call') {
      const { name, arguments: args } = params as { name: string; arguments?: any }
      if (name === 'reply') {
        const { destination, text } = args as { destination: string; text: string }
        if (!this.transport.send) {
          return { content: [{ type: 'text', text: 'error: transport is one-way, no send available' }] }
        }
        await this.transport.send(destination, text)
        return { content: [{ type: 'text', text: 'sent' }] }
      }
      if (name === 'fetch_pending') {
        const max = (args?.max as number | undefined) ?? 50
        const drained = this.state.pendingEvents.slice(0, max)
        this.state.pendingEvents = this.state.pendingEvents.slice(drained.length)
        if (drained.length > 0) {
          this.state.lastEventId = `evt-${drained[drained.length - 1].seq}`
          this.state.lastProcessedAt = new Date().toISOString()
          this.saveState()
        }
        return { content: [{ type: 'text', text: JSON.stringify({ count: drained.length, events: drained }) }] }
      }
      if (name === 'update_context') {
        const { summary } = args as { summary: string }
        this.state.contextSummary = summary
        this.saveState()
        return { content: [{ type: 'text', text: 'context saved' }] }
      }
      throw new Error(`unknown tool: ${name}`)
    }
    throw new Error(`unknown method: ${method}`)
  }

  // --- State Management (NemoClaw Pattern: Explicit Over Implicit) ---

  private loadState(): ChannelState {
    try {
      if (existsSync(this.statePath)) {
        const raw = readFileSync(this.statePath, 'utf-8')
        const state = JSON.parse(raw) as ChannelState
        // Populate seen IDs from pending events for dedup
        for (const evt of state.pendingEvents) {
          this.seenIds.add(evt.externalId)
        }
        return state
      }
    } catch {
      this.log('WARN: Corrupt state.json — resetting to defaults')
    }

    const now = new Date().toISOString()
    return {
      runId: this.generateRunId(),
      sessionCount: 0,
      lastEventId: null,
      lastProcessedAt: null,
      pendingEvents: [],
      contextSummary: null,
      transport: this.transport.name,
      status: 'buffering',
      createdAt: now,
      updatedAt: now,
    }
  }

  private saveState(): void {
    this.state.updatedAt = new Date().toISOString()
    writeFileSync(this.statePath, JSON.stringify(this.state, null, 2))
  }

  private generateRunId(): string {
    const ts = new Date().toISOString().replace(/[-T:.Z]/g, '').slice(0, 14)
    const uuid = randomUUID().slice(0, 8)
    return `ch-${ts}-${uuid}`
  }

  // --- Event Handling ---

  private async handleInboundEvent(event: InboundEvent): Promise<void> {
    this.log(`INBOUND: externalId=${event.externalId} content="${event.content.slice(0, 50)}" file=${event.filePath ?? 'none'}`)
    // Gate: allowlist check
    if (this.allowlist && !this.allowlist.has(event.senderId)) {
      this.log(`DENIED sender ${event.senderId} (not in allowlist: ${[...this.allowlist].join(',')})`)
      return
    }

    // Dedup: skip if already seen
    if (this.seenIds.has(event.externalId)) {
      return
    }
    this.seenIds.add(event.externalId)

    // Cap dedup set to prevent memory leak
    if (this.seenIds.size > 10_000) {
      const arr = [...this.seenIds]
      this.seenIds = new Set(arr.slice(arr.length - 5_000))
    }

    this.seq++

    // MCP_POLL_MODE: HTTP MCP can't push notifications/claude/channel
    // (Claude only does POST, no SSE GET). Always buffer to pendingEvents
    // so an external consumer can drain via the fetch_pending tool.
    const pollMode = process.env.MCP_POLL_MODE === 'true'

    if (this.connected && !pollMode) {
      // Stream to Claude
      await this.emitEvent(event, this.seq, false)
      this.state.lastEventId = `evt-${this.seq}`
      this.state.lastProcessedAt = new Date().toISOString()
      this.appendAuditLog(event, this.seq)
      this.saveState()
    } else {
      // Buffer (disconnected, or poll-mode)
      this.bufferEvent(event, this.seq)
    }
  }

  private async emitEvent(
    event: InboundEvent,
    seq: number,
    isReplay: boolean,
  ): Promise<void> {
    try {
      this.log(`EMIT evt-${seq}: content="${event.content.slice(0, 80)}" filePath=${event.filePath ?? 'none'} connected=${this.connected}`)
      await this.mcp.notification({
        method: 'notifications/claude/channel',
        params: {
          channel: this.name,
          content: event.content,
          meta: {
            event_id: `evt-${seq}`,
            seq: String(seq),
            sender: event.senderId,
            ...(isReplay ? {
              is_replay: 'true',
              original_timestamp: event.timestamp,
            } : {}),
            ...(event.filePath ? { file_path: event.filePath } : {}),
            ...(event.fileName ? { file_name: event.fileName } : {}),
            ...(event.extraFiles?.length ? {
              file_path_2: event.extraFiles[0] ?? '',
              file_path_3: event.extraFiles[1] ?? '',
              file_path_4: event.extraFiles[2] ?? '',
            } : {}),
            ...event.routing,
          },
        },
      })
    } catch (err) {
      this.log(`WARN: Failed to emit event evt-${seq}: ${err}`)
      // If emit fails, buffer it
      if (!isReplay) {
        this.bufferEvent(event, seq)
        this.handleDisconnect()
      }
    }
  }

  // --- Buffering (NemoClaw Pattern: State Persistence for Recovery) ---

  private bufferEvent(event: InboundEvent, seq: number): void {
    if (this.state.pendingEvents.length >= this.maxBufferSize) {
      // Drop oldest, log warning
      this.state.pendingEvents.shift()
      this.log('WARN: Buffer full — oldest event dropped')
    }

    this.state.pendingEvents.push({
      seq,
      externalId: event.externalId,
      content: event.content,
      routing: event.routing,
      receivedAt: new Date().toISOString(),
    })
    this.saveState()
  }

  // --- Session Resume (NemoClaw Pattern: Snapshot-Based Rollback) ---

  private async replayPendingEvents(): Promise<void> {
    const pending = this.state.pendingEvents
    if (pending.length === 0 && !this.state.contextSummary) {
      return
    }

    // Poll mode: events are drained by an external consumer via fetch_pending.
    // Don't replay (would clear the buffer) — let pending events persist.
    if (process.env.MCP_POLL_MODE === 'true') {
      this.log(`Poll mode: preserving ${pending.length} pending events for fetch_pending consumer`)
      return
    }

    // Cap replay to avoid flooding Claude with hundreds of notifications.
    // Summarize older events, only replay the most recent ones.
    const MAX_REPLAY = 20
    const skipped = pending.length > MAX_REPLAY ? pending.slice(0, pending.length - MAX_REPLAY) : []
    const toReplay = pending.length > MAX_REPLAY ? pending.slice(pending.length - MAX_REPLAY) : pending

    // Build resume summary
    const resumeParts = [
      `Session #${this.state.sessionCount} resumed.`,
      this.state.contextSummary
        ? `Prior context: ${this.state.contextSummary}`
        : 'No prior context saved.',
    ]

    if (skipped.length > 0) {
      // Summarize skipped events by type instead of replaying them
      const typeCounts: Record<string, number> = {}
      for (const evt of skipped) {
        const eventType = evt.routing?.event_type || 'unknown'
        typeCounts[eventType] = (typeCounts[eventType] || 0) + 1
      }
      const summary = Object.entries(typeCounts)
        .map(([t, c]) => `${c} ${t}`)
        .join(', ')
      resumeParts.push(`${skipped.length} older events summarized (not replayed): ${summary}.`)
    }

    if (toReplay.length > 0) {
      resumeParts.push(`Replaying ${toReplay.length} most recent events now.`)
    } else {
      resumeParts.push('No pending events.')
    }

    try {
      await this.mcp.notification({
        method: 'notifications/claude/channel',
        params: {
          channel: this.name,
          content: resumeParts.join(' '),
          meta: {
            event_id: 'session_resume',
            session_count: String(this.state.sessionCount),
            last_event_id: this.state.lastEventId || 'none',
            last_processed_at: this.state.lastProcessedAt || 'never',
            skipped_count: String(skipped.length),
          },
        },
      })
    } catch (err) {
      this.log(`WARN: Failed to emit session_resume: ${err}`)
    }

    // Replay only recent events (audit-log ALL for traceability)
    for (const buffered of skipped) {
      const event: InboundEvent = {
        externalId: buffered.externalId,
        senderId: 'replay',
        content: buffered.content,
        routing: buffered.routing,
        timestamp: buffered.receivedAt,
      }
      this.appendAuditLog(event, buffered.seq)
    }

    for (const buffered of toReplay) {
      const event: InboundEvent = {
        externalId: buffered.externalId,
        senderId: 'replay',
        content: buffered.content,
        routing: buffered.routing,
        timestamp: buffered.receivedAt,
      }
      await this.emitEvent(event, buffered.seq, true)
      this.appendAuditLog(event, buffered.seq)
    }

    // Clear pending
    this.state.pendingEvents = []
    this.state.lastProcessedAt = new Date().toISOString()
    this.saveState()
    this.log(`Replayed ${toReplay.length} events (${skipped.length} summarized, not replayed)`)
  }

  // --- Disconnect Handling ---

  private handleDisconnect(): void {
    if (!this.connected) return
    this.connected = false
    this.state.status = 'buffering'
    this.saveState()
    this.log('Session disconnected — switching to buffer mode')
    // Transport keeps running — events will be buffered
  }

  // --- MCP Tools (Two-Way) ---

  private registerTools(): void {
    const tools = [
      {
        name: 'reply',
        description: 'Send a reply back through the channel',
        inputSchema: {
          type: 'object' as const,
          properties: {
            destination: {
              type: 'string',
              description: 'Routing destination (chat_id, channel_id, etc.) from event meta',
            },
            text: {
              type: 'string',
              description: 'Message to send',
            },
          },
          required: ['destination', 'text'],
        },
      },
      {
        name: 'fetch_pending',
        description: 'Drain and acknowledge buffered inbound events. Returns events as JSON and clears the buffer. Use this for HTTP/poll-mode consumers that cannot receive notifications/claude/channel pushes.',
        inputSchema: {
          type: 'object' as const,
          properties: {
            max: {
              type: 'number',
              description: 'Maximum events to return (default 50)',
            },
          },
        },
      },
      {
        name: 'update_context',
        description: 'Save a context summary that persists across session restarts. Call this before complex tasks or at natural stopping points.',
        inputSchema: {
          type: 'object' as const,
          properties: {
            summary: {
              type: 'string',
              description: '1-2 sentence summary of current work',
            },
          },
          required: ['summary'],
        },
      },
    ]

    this.mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }))

    this.mcp.setRequestHandler(CallToolRequestSchema, async (req) => {
      const { name, arguments: args } = req.params

      if (name === 'reply') {
        const { destination, text } = args as { destination: string; text: string }
        if (!this.transport.send) {
          return { content: [{ type: 'text' as const, text: 'error: transport is one-way, no send available' }] }
        }
        await this.transport.send(destination, text)
        return { content: [{ type: 'text' as const, text: 'sent' }] }
      }

      if (name === 'fetch_pending') {
        const max = ((args as { max?: number } | undefined)?.max) ?? 50
        const drained = this.state.pendingEvents.slice(0, max)
        this.state.pendingEvents = this.state.pendingEvents.slice(drained.length)
        if (drained.length > 0) {
          this.state.lastEventId = `evt-${drained[drained.length - 1].seq}`
          this.state.lastProcessedAt = new Date().toISOString()
          this.saveState()
        }
        return { content: [{ type: 'text' as const, text: JSON.stringify({ count: drained.length, events: drained }) }] }
      }

      if (name === 'update_context') {
        const { summary } = args as { summary: string }
        this.state.contextSummary = summary
        this.saveState()
        return { content: [{ type: 'text' as const, text: 'context saved' }] }
      }

      throw new Error(`unknown tool: ${name}`)
    })
  }

  // --- Instructions (NemoClaw Pattern: Blueprint as Durable Brain) ---

  private buildInstructions(custom?: string): string {
    const base = [
      `You are connected to a resilient channel (${this.transport.name}).`,
      '',
      `EVENTS: Arrive as <channel source="${this.name}" event_id="..." seq="...">.`,
      'Each event has a unique event_id and sequential seq number.',
      '',
      'ON SESSION START: Check for a "session_resume" event. If present:',
      '- You are RESUMING from a prior session. The content tells you what was happening.',
      '- Events with is_replay="true" arrived while you were offline — process in order.',
      '- After replays, new live events continue normally.',
      '',
      'ON EACH EVENT: Act on it. Deduplication is handled by the channel server.',
    ]

    if (this.twoWay) {
      base.push(
        '',
        'REPLY: Use the reply tool with destination from the event routing attributes (e.g., chat_id).',
      )
    }

    base.push(
      '',
      'CONTEXT: Call update_context with a 1-2 sentence summary when you reach a stopping point.',
      'This summary persists across sessions if this one ends unexpectedly.',
    )

    if (custom) {
      base.push('', custom)
    }

    return base.join('\n')
  }

  // --- Audit Trail (NemoClaw Pattern: Per-Run History) ---

  private appendAuditLog(event: InboundEvent, seq: number): void {
    const runDir = join(this.stateDir, 'runs', this.state.runId)
    const logPath = join(runDir, 'events.jsonl')
    const entry = JSON.stringify({
      seq,
      event_id: `evt-${seq}`,
      externalId: event.externalId,
      senderId: event.senderId,
      contentLength: event.content.length,
      routing: event.routing,
      timestamp: new Date().toISOString(),
    })
    try {
      appendFileSync(logPath, entry + '\n')
    } catch {
      // Audit log is best-effort
    }
  }

  // --- Logging (stderr only — stdout is MCP stdio) ---

  private log(msg: string): void {
    console.error(`[${this.name}] ${msg}`)
  }
}
