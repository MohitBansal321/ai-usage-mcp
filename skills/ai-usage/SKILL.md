---
name: ai-usage
description: Reports real Claude Code, Codex CLI and OpenCode token usage, cost, prompt-cache waste and plan-limit pace from local history via the ai-usage-mcp MCP server. Use when the user asks where their tokens, limit, quota or money went, why a session was expensive, how close they are to a usage limit, or to install/check ai-usage-mcp.
license: MIT
compatibility: Requires Node.js 22.13+. Reads Claude Code, Codex CLI and OpenCode history already on the machine; no account or API key.
---

# ai-usage

Local-first usage reporting for coding agents. Nothing is uploaded; history is
kept in a local SQLite database, past Claude Code's 30-day transcript deletion.

## If the MCP tools are already connected

Use them directly — do not reinstall:

- `usage_report` — start here: where usage went, heaviest sessions, what to change
- `daily_glance` — limit pace, today's cache hit rate and waste, next action
- `cache_health` — where the prompt cache broke, likely cause, priced premium
- `budget_guard` — check a budget before expensive work
- `usage_summary`, `session_usage`, `model_usage`, `project_usage`,
  `daily_usage`, `counterfactual_cost` — breakdowns

## If not connected, install it

Show the user the exact command for their client and get approval before
changing any config. Then run it and restart the client (MCP config is read at
session start).

- Claude Code + Codex, one command (also Claude Code status line + prompt hook):
  `npx ai-usage-mcp setup` (preview: `--dry-run`, undo: `ai-usage setup --undo`)
- Claude Code only: `claude mcp add ai-usage -s user -- npx -y ai-usage-mcp`
  (native Windows: `claude mcp add ai-usage -s user -- cmd /c npx -y ai-usage-mcp`)
- Codex only: `codex mcp add ai-usage -- npx -y ai-usage-mcp`
- Cursor / Windsurf / Claude Desktop / Antigravity MCP config:
  `{"mcpServers":{"ai-usage":{"command":"npx","args":["-y","ai-usage-mcp"]}}}`
- Gemini CLI: `gemini extensions install https://github.com/MohitBansal321/ai-usage-mcp`

## Verify and report

```bash
npx -y -p ai-usage-mcp ai-usage status
npx -y -p ai-usage-mcp ai-usage glance
```

Bare `npx ai-usage-mcp` starts the MCP server over stdio — it is not the CLI
report. For proof the numbers are right: `npx -y -p ai-usage-mcp ai-usage verify`
re-reads the sources independently and must report a zero delta.

## Rules

- Never fabricate a number. A value a source does not record is unavailable,
  not zero; reported cost and estimated cost are never blended.
- Approval before any config change; never overwrite an existing `ai-usage`
  entry that points somewhere else — report it as a conflict.
- Repository: https://github.com/MohitBansal321/ai-usage-mcp
