# AGENTS.md — ai-usage-mcp

**Read [docs/DATA_SOURCES.md](docs/DATA_SOURCES.md) first, then
[PROJECT_CONTEXT.md](PROJECT_CONTEXT.md).** `DATA_SOURCES.md` holds the on-disk formats as
actually verified against real data, and supersedes PROJECT_CONTEXT.md §5 where they disagree
(several original claims were wrong in ways that produce badly incorrect numbers).
PROJECT_CONTEXT.md holds the product goal, Phase 1 scope, and Definition of Done. Do not
re-derive these formats by guessing.

## What this project is

A local-first MCP server that reports **real** token usage and cost across coding agents
(Phase 1: Claude Code + OpenCode; Codex CLI added since). Local SQLite, fourteen MCP tools, a
debug CLI. Nothing leaves the machine.

## Non-negotiable rules

1. **Never fabricate a number.** If a source does not expose a value, report it as
   unavailable. Every cost carries a `costBasis` of `reported`, `estimated`, or `unavailable`.
2. **MCP must not know where data comes from.** MCP → usage service → collectors. Business
   logic lives in `services/`, never in an MCP tool handler.
3. **Nothing leaves the machine.** No telemetry, no cloud sync, no API keys, no conversation
   content. The one piece of content-derived text stored is each client's **own one-line
   session title** (Claude Code's `aiTitle`, OpenCode's `session.title`), kept in the local
   database for display and deliberately left out of `export`. Prompts, messages and tool
   output are never stored. SQLite only — no Postgres, Redis, or Kafka. **Two documented exceptions**, both
   plain GETs of public files that carry no usage data and no identifier, both skipped under
   `CI`, and both disabled by `AI_USAGE_NO_UPDATE_CHECK=1`:
   - the **update check** GETs a version string from the npm registry — cached for a day,
     abandoned after 1.5s. It runs in the CLI's `status` and, in the MCP server, only in the
     background after the handshake.
   - the **price refresh** GETs LiteLLM's public price list
     (`src/services/pricing-refresh.ts`) — cached for a day, abandoned after 20s, also
     disabled by `AI_USAGE_NO_PRICING_REFRESH=1`. It runs in the CLI's `sync` and, in the MCP
     server, only in the background after the handshake. Its prices only fill models the
     built-in tables lack; they never replace a built-in price.

   Nothing else in this package may open a socket; if a change needs to, it does not belong
   here.

4. **Do not parse `opencode stats` output to collect data.** It is a box-drawing TUI table.
   Read the database instead — resolved via `$XDG_DATA_HOME/opencode` before
   `~/.local/share/opencode`, because a sandboxed launcher splits these into two stores.
   `opencode stats` is also **not a reliable oracle**: its headline block reads a stale
   `session` rollup while its model block reads message grain, so it disagrees with itself.
   Verify against the `message` and `part` tables, which corroborate each other exactly
   (OpenCode 2.x writes turns to `session_message` instead, with no `part` rows; see
   `docs/DATA_SOURCES.md` §1.6).
5. **Open live databases read-only.** Prefer a direct read-only connection (~15ms even at
   879MB); fall back to copying `.db` + `-wal` + `-shm` only if that fails. Never copy a
   ~1GB file on every sync.
6. **Stay inside the current phase.** Phase 1's Definition of Done is green
   (PROJECT_CONTEXT.md §14), and Phase 2 is under way: Codex CLI, in 0.16, was its first new
   collector. Still out of scope: a dashboard, login or accounts, routing or optimizing
   requests, and anything team- or cloud-shaped (Phase 4). A new collector is in scope only
   with its format written up from real data in `docs/DATA_SOURCES.md` and `verify`
   reconciling it against two independent readings.
7. **Re-verify before trusting.** Every source format is internal and unversioned. If
   something does not match PROJECT_CONTEXT.md §5, inspect the real files and update the doc
   in the same change.

## Correctness traps

Claude Code: dedupe on `requestId` + `message.id` taking the **max** of each field —
`output_tokens` is cumulative across the one-line-per-content-block writes, and naive summing
inflates cache-read by 2.24x. `usage.iterations[]` is already inside the top-level totals;
never sum it. `isSidechain` is **never set** — classify subagent turns by path
(`.../subagents/...`). `<synthetic>` is not a model. Split cache writes by TTL (1.25x vs 2x).
Reasoning tokens are **inside** `output_tokens` for Claude Code but **beside** `output` for
OpenCode — handling that generically double-counts. Cache-read dwarfs input (800M vs 24K), so
always break token classes out and never show one blended total.

Codex: count a `token_count` event only when `total_token_usage` changed — Codex repeats the
event with an unchanged total (39 of 76 events in one session). `token_usage_record` (0.162+)
is the same request again; never add it to `token_count`. OpenAI puts cached input **inside**
`input_tokens` and reasoning **inside** `output_tokens`, so cached input is subtracted out of
input, and reasoning is not added. See `docs/DATA_SOURCES.md` §3.

Run `ai-usage verify` after any collector change: it re-derives every source with a second,
independent implementation and must report a zero delta.

## Commands

```bash
npm run build
npm test
ai-usage status | sync | stats | sessions      # debug CLI, same service layer as MCP
```

`ai-usage stats --today` must return exactly what the `usage_summary` MCP tool returns.
If they disagree, the layering is broken.
