---
name: perch
description: >-
  Orchestrate local coding-agent workers through the Perch MCP server.
  Use when starting a worker, sending it work, waiting for results, or opening a local debate.
---

<!-- perch-managed-skill -->
# Perch

Start the server with `perch mcp --stdio`. Optional `--cwd <dir>` selects the directory for roles and system instructions; when omitted, the server uses its process working directory.

## Roles

Read roles before choosing one. `perch roles --json` and the `perch_roles` tool return `sources`, `idleCloseSeconds`, `maxConcurrent`, and `roles`. `maxConcurrent` is an integer from 0 to 100; 0 means no limit. The read-only resource `perch://system` returns the rendered system instructions for that directory. `perch://roles` returns the same roles JSON.

## Start, then send

Call perch_start, then call perch_send with the returned id.

1. `perch_start` accepts `provider` or `role`, plus optional `cwd`, `model`, and `executable`. It starts a managed session and returns an `id`. It does not deliver the task.
2. `perch_send` accepts that `id` and `text`. `accepted: null` means delivery is unknown; read `perch_history` and do not send the same text again automatically.

## Wait and close

- `perch_wait` accepts `id` and an optional `timeout` in seconds (0 to 86400, default 30). A timeout does not cancel provider work. `needs_input` needs a person.
- `perch_wait_all` accepts `ids` (1 to 8 unique owned sessions) and an optional `timeout` applied to each session.
- `perch_close` accepts `id` and closes that owned session. The id cannot be reused on this MCP connection.

## Debate

`perch_debate` takes one `op`:

- `open`: `topic`, `participants` (comma-separated, 2 to 6 names), optional `mode` (`blind` or `open`), `maxRounds` (1 to 10), and `noEvidence`.
- `submit`: `id`, `actor`, and `stdin` (a JSON array of claims). The spec goes on stdin, not in process arguments.
- `respond`: `id`, `actor`, `dispute`, and `stdin` (an object with only `stance`, `evidence`, and `summary`).
- `status`: `id` and optional `viewer`.
- `brief`: `id`.

Actor and viewer strings are self-reported, not authenticated identities.

## Other tools

`perch_list` lists local sessions. `perch_history` reads history for an `id`, with optional `limit` or `all`.

## Native pane

`perch_start` accepts `native: true` together with `pane` (`right`, `tern`, `tmux`, or `herdr`). Native panes support only `omp` and `agy`. Use `split` and `target` only when `pane` is `right`. `tern`, `tmux`, and `herdr` also need `workspace` and `tab`. The role instructions wrap the task text inside that native startup text.

`perch_input` accepts an owned native id and either `text` with optional `enter`, or `key` alone. `accepted: null` means delivery is unknown.

`perch_close` closes that owned pane. The id cannot be reused on this connection. `steer: true` is rejected for native AGY.

