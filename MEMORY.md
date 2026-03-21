# Resilient Channel — Initiative Memory

## What This Is

Transport-agnostic self-healing middleware for Claude Code channels. Inspired by NVIDIA NemoClaw's state persistence patterns. Events buffer during session disconnects and replay automatically on reconnection.

## Architecture

- **Architecture doc**: `docs/architecture/RESILIENT-CHANNEL-SELF-HEALING-ARCHITECTURE.md`
- **Research source**: `packages/entities/initiatives/nemoclaw/` (NVIDIA NemoClaw clone)

### Core Pattern

```
External System → ChannelTransport (thin adapter) → ResilientChannel (self-healing core) → MCP stdio → Claude Code
```

### Key Files

| File | Purpose |
|---|---|
| `src/types.ts` | Transport-agnostic interfaces |
| `src/resilient-channel.ts` | Core: state persistence, event buffering, session replay, dedup, audit log |
| `src/webhook-transport.ts` | HTTP POST listener (one-way, simplest transport) |
| `src/telegram-transport.ts` | Telegram bot polling (two-way) |
| `src/slack-transport.ts` | Slack Socket Mode (two-way, DM + mentions) |
| `src/server.ts` | Entry point — webhook |
| `src/server-telegram.ts` | Entry point — Telegram |
| `src/server-slack.ts` | Entry point — Slack |

### Self-Healing Mechanisms

1. **State file** (`~/.claude/channels/{name}/state.json`) — persists across sessions
2. **Event buffering** — events queue to disk when Claude disconnects
3. **Session replay** — buffered events replayed with `is_replay="true"` on reconnect
4. **Instructions** — injected into system prompt, survives context compaction
5. **Dedup** — `externalId` tracking prevents duplicate processing
6. **Audit trail** — per-session `events.jsonl` in `runs/{runId}/`

## Telegram Setup

### Bot

- Bot: `@marraclaudecode_bot`
- Token prefix (bot ID): `REDACTED_BOT_ID`
- Token env var: `TELEGRAM_BOT_TOKEN`

### User ID Gotcha

`TELEGRAM_ALLOWED_IDS` must be the **user's Telegram ID**, NOT the bot ID. The bot ID is the number before `:` in the token. To find your user ID:
- Message `@userinfobot` on Telegram, OR
- Run the server with wrong ID and check stderr for `DENIED sender <your-real-id>`

### Marcelo's Telegram user ID: `REDACTED_TG_USER_ID`

### Launch Command

```bash
TELEGRAM_BOT_TOKEN=REDACTED_TELEGRAM_BOT_TOKEN \
TELEGRAM_ALLOWED_IDS=REDACTED_TG_USER_ID \
claude --dangerously-skip-permissions --dangerously-load-development-channels server:resilient-telegram
```

## Slack Setup

### Bot

- Bot: `@claude_code` in DevSquad workspace
- Bot user ID: `REDACTED_SLACK_BOT_ID`
- DM channel with Marcelo: `REDACTED_SLACK_DM`

### Tokens (shared with /slack skill)

Set in `~/.zshrc` — NO tokens in `.mcp.json` or code:
```
CLAUDE_CODE_SLACK_BOT_TOKEN   ← xoxb- (from ~/.finops/.slack-token)
CLAUDE_CODE_SLACK_APP_TOKEN   ← xapp- (Socket Mode, connections:write)
CLAUDE_CODE_SLACK_USER_ID     ← REDACTED_SLACK_USER (Marcelo's Slack user ID)
```

Token resolution order: `CLAUDE_CODE_SLACK_*` env → `SLACK_*` env

### Slack App Event Subscriptions (REQUIRED)

At api.slack.com/apps → claude_code → Event Subscriptions:
- `message.im` — DMs
- `message.channels` — channel messages (for thread follow-ups)
- `app_mention` — @mentions

### Behavior

| Interaction | Bot Response |
|---|---|
| DM the bot | Reply in same DM thread (threaded under your message) |
| @mention in channel | React :eyes:, reply via DM (top-level) with thread link |
| Follow-up in @mentioned thread | Forward to Claude, reply via DM |

### Launch Command

```bash
claude --dangerously-skip-permissions --dangerously-load-development-channels server:resilient-slack
```

No tokens to pass — they come from `~/.zshrc`.

### Known Gotchas

- **Socket Mode single consumer**: Slack distributes events across WebSocket connections. If other processes connect with the same app token (`slack-daemon.py`, `hd-slack daemon`), events get split and our server misses some. Fix: `launchctl unload ~/Library/LaunchAgents/com.finops.slack-daemon.plist && launchctl unload ~/Library/LaunchAgents/com.finops.hd-slack-daemon.plist` before running resilient-slack. Reload after: `launchctl load ...`
- **Thread context on empty mentions**: When @mentioning the bot in an existing thread with no extra text, the bot fetches up to 10 thread messages for context via `conversations.replies`
- **Single reply per message**: Instructions tell Claude to call reply tool EXACTLY ONCE per inbound event to avoid multiple Slack messages
- **DM replies are threaded**: `reply_to` includes `channel:ts` format so replies appear under the original message, not as new top-level DMs

## MCP Registration

Both servers registered in super-repo `.mcp.json`:
- `resilient-telegram` — absolute path to `src/server-telegram.ts`
- `resilient-slack` — absolute path to `src/server-slack.ts`

## Dependencies

- `@modelcontextprotocol/sdk` (v1.27.1)
- `node-telegram-bot-api` (Telegram)
- `@slack/bolt` (Slack Socket Mode)
- Runtime: Bun

## Implementation Status

| Phase | Status |
|---|---|
| Phase 1: Core (webhook transport) | Done — smoke tested |
| Phase 2: Telegram transport | Done — live tested |
| Phase 2b: Slack transport | Done — live tested |
| Phase 3: Hardening (disk queue, metrics) | Not started |
| Phase 4: Plugin packaging | Not started |

## Deny-First Security

All transports enforce mandatory allowlists. Server refuses to start without IDs configured. Unrecognized senders are logged with their ID (for easy discovery) and dropped.
