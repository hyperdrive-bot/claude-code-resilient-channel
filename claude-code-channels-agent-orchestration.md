# Claude Code Channels — Local Agent-to-Agent Orchestration

**Status:** Concept / Not Yet Implemented
**Date:** 2026-03-22
**Initiative:** Resilient Channel

---

## 1. Context

Claude Code recently shipped a "Channels" feature with webhook support. Each Claude Code session runs as an independent agent on the local machine, exposing a port that can receive inbound messages.

This opens a powerful primitive: **if Agent A knows the address of Agent B, it can POST to it directly** — no external framework, no cloud relay, no MCP server required.

---

## 2. Core Architecture

### 2.1 Local-First Communication

Both agents run on the same machine. Communication stays on `localhost`. No public exposure, no tunnels, no auth tokens required for the basic case.

```
┌──────────────────────────────────────────────────────┐
│                   Local Machine                      │
│                                                      │
│  ┌─────────────────┐       ┌─────────────────┐      │
│  │  Agent A         │       │  Agent B         │     │
│  │  (Supervisor)    │       │  (Specialist)    │     │
│  │                  │       │                  │     │
│  │  Session: abc123 │       │  Session: def456 │     │
│  │  Port: 7331      │       │  Port: 7332      │     │
│  │                  │       │                  │     │
│  │  POST ───────────┼──────>│  /webhook        │     │
│  │                  │<──────┼── response        │     │
│  └─────────────────┘       └─────────────────┘      │
│                                                      │
└──────────────────────────────────────────────────────┘
```

### 2.2 Message Flow

```
1. Agent A starts, learns Agent B's port (discovery TBD)
2. Agent A POSTs a task envelope to http://localhost:{B_PORT}/webhook
3. Agent B receives the message, processes it in its own session context
4. Agent B responds (sync or async callback)
5. Agent A continues based on Agent B's output
```

### 2.3 Task Envelope (Proposed)

```json
{
  "from": "abc123",
  "to": "def456",
  "type": "task",
  "payload": {
    "instruction": "Run E2E tests for the sign module and report results",
    "context": {
      "branch": "feature/bulk-send-fix",
      "module": "sign",
      "cwd": "/Users/marcelo/Developer/ds/super-repo"
    }
  },
  "reply_to": "http://localhost:7331/webhook",
  "timestamp": "2026-03-22T14:00:00Z"
}
```

Message types: `task`, `result`, `status`, `cancel`, `ping`.

---

## 3. Use Cases

### 3.1 Supervisor / Specialist Delegation

A supervisor agent breaks a large task into subtasks and delegates to specialist agents running in parallel sessions.

```
┌────────────┐
│ Supervisor  │
│  Agent A    │
└─────┬──────┘
      │
      ├──── POST task: "fix lint errors"  ──> Agent B (code specialist)
      ├──── POST task: "write E2E tests"  ──> Agent C (test specialist)
      └──── POST task: "update MEMORY.md" ──> Agent D (docs specialist)
      │
      │  <── result from B
      │  <── result from C
      │  <── result from D
      │
      └──── Aggregate, commit, push
```

### 3.2 BMAD Workflow Orchestration

The BMAD workflow currently uses `claude -p` subprocesses. Channels would allow the orchestrator to talk to **persistent** agent sessions instead of spawning ephemeral ones — preserving context and enabling back-and-forth.

```
Orchestrator ──> Dev Agent (session): "implement story 3.001"
             <── Dev Agent: "done, 3 files changed, tests pass"
Orchestrator ──> QA Agent (session): "review changes on branch X"
             <── QA Agent: "2 issues found, see details"
Orchestrator ──> Dev Agent: "fix issues: [details]"
             <── Dev Agent: "fixed, re-run tests"
```

### 3.3 Research-to-Dev Pipeline

A research agent explores APIs, reads docs, and streams findings to a dev agent that implements in real-time.

```
Research Agent ──> Dev Agent: "the API uses OAuth2 with PKCE, here's the token endpoint"
               ──> Dev Agent: "rate limit is 100/min, add exponential backoff"
               ──> Dev Agent: "found undocumented field 'metadata' — use it for tenant context"
```

---

## 4. Relation to Resilient Channel

| Dimension         | Resilient Channel           | Claude Code Channels            |
|-------------------|-----------------------------|---------------------------------|
| **Scope**         | Cross-session, durable      | Intra-session, ephemeral        |
| **Transport**     | Slack, Telegram, webhooks   | localhost HTTP                  |
| **Persistence**   | Messages survive restarts   | Lost when session ends          |
| **Latency**       | Seconds (network + API)     | Milliseconds (localhost)        |
| **Auth**          | Bot tokens, API keys        | None (localhost trust)          |
| **Use case**      | Async coordination, alerts  | Real-time agent orchestration   |

They are **complementary**:
- Use **Resilient Channel** when agents may not be running at the same time, or when humans need visibility (Slack threads, Telegram messages).
- Use **Claude Code Channels** when agents are co-located, running simultaneously, and need low-latency coordination.

A hybrid pattern: the supervisor uses Claude Code Channels for real-time orchestration, and posts summaries to Resilient Channel (Slack) for human visibility.

---

## 5. Security Considerations

### 5.1 Current (Localhost Only)

- No authentication needed — only processes on the same machine can reach `localhost`.
- Risk: any local process can POST to an agent's webhook. Mitigation: session-scoped tokens.

### 5.2 Future (Tunneled / Remote)

If agents run on different machines (cloud runners, CI), webhooks would need:
- **TLS tunnels** (e.g., Cloudflare Tunnel, ngrok) with auth headers.
- **Shared secret** per orchestration session — reject messages without valid HMAC.
- **IP allowlisting** as defense in depth.

**Rule: Do NOT expose agent webhooks publicly without auth. Localhost only until the auth layer exists.**

---

## 6. Open Questions

### 6.1 Port Discovery

How does Agent A learn Agent B's port?

Options:
- **a) Convention file**: Each session writes `~/.claude/channels/{session-id}.json` with its port. Agents glob the directory.
- **b) Environment variable**: Supervisor spawns specialist with `PARENT_CHANNEL=localhost:7331` injected.
- **c) Registry process**: A lightweight daemon tracks active sessions and their ports (overkill for now).

Recommendation: Start with **(a)** — simple, no extra process, easy to inspect.

### 6.2 Protocol Standardization [ANSWERED — see SUPERVISOR-SPIKE-FINDINGS.md]

- ✅ **Custom envelopes** — implemented in `src/envelope/types.ts`. JSON-RPC overhead is unnecessary for localhost.
- ✅ **Message IDs for correlation** — `id` (unique per message) + `correlationId` (links result to task). Validated in spike tests.
- ✅ **Max payload size** — Soft limit: 100KB, hard limit: 1MB. Node.js handles 10MB but Claude Code's context window is the real constraint. Spike tested up to 10MB successfully.
- ✅ **Required fields** — `id`, `from`, `to`, `type`, `payload`, `timestamp`. Optional: `replyTo`, `correlationId`.

**Critical finding:** Claude Code v2.1.81 does NOT expose an HTTP webhook natively. Each agent must run its own HTTP server (mock-agent pattern) or use `claude -p` stdin pipe for task injection.

### 6.3 Error Handling [ANSWERED — see SUPERVISOR-SPIKE-FINDINGS.md]

| Scenario | Observed Behavior | Recommended Handling |
|----------|-------------------|---------------------|
| Target session not running | `ECONNREFUSED` — immediate (2ms) | Retry with exponential backoff (3 attempts), then deregister agent |
| Target session busy | HTTP 429 (implemented in transport) | Respect `Retry-After` header, reroute to idle agent if available |
| Target session crashes mid-task | `ECONNRESET` ("socket hang up") | Non-retryable — deregister agent, reassign task |
| Message malformed | HTTP 400 with `{ errors: string[] }` | Non-retryable — log validation error, fix the caller |
| Empty body | HTTP 400 ("Invalid JSON") | Same as malformed — non-retryable |
| Wrong method (GET) | HTTP 405, empty body | Non-retryable — fix the caller |
| Wrong path | HTTP 404, empty body | Non-retryable — fix the caller's webhook URL |

**Spike-validated (2026-03-22):** All error shapes above observed and documented with exact HTTP status codes and body formats. Error hierarchy (`ChannelError` → subtypes) in `src/transport/errors.ts` handles all cases correctly.

### 6.4 MCP Replacement Potential

Could this replace MCP server-to-server communication in some cases?

- **Yes, for local orchestration**: Two agents on the same machine don't need an MCP server as intermediary.
- **No, for tool sharing**: MCP provides tool schemas, discovery, and typed interfaces. Channels are raw message passing.
- **Hybrid**: Agent A calls Agent B via Channel, Agent B uses its own MCP tools internally and returns results.

---

## 7. Next Steps

1. **Spike**: Manually test Channel webhook between two Claude Code sessions — verify POST/response works.
2. **Discovery file**: Implement the convention file approach (`~/.claude/channels/`) for port advertisement.
3. **Envelope schema**: Formalize the task envelope as a TypeScript type; validate inbound messages.
4. **Supervisor prototype**: Build a minimal supervisor that spawns two specialist sessions and coordinates a simple task.
5. **BMAD integration**: Replace `claude -p` subprocess calls with Channel POSTs in the BMAD orchestrator.
6. **Document findings**: Update this doc with results from the spike.

---

## 8. References

- Resilient Channel initiative: `packages/entities/initiatives/resilient-channel/`
- BMAD workflow internals: `memory/bmad-workflow-internals.md`
- Claude Runner module: `memory/claude-runner-module.md`
- Session management tools: `memory/claude-code-session-management-tools.md`
