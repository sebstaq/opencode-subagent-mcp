# Changelog

## [0.2.0] - 2026-12-17

- Support OpenCode 2 alongside OpenCode 1. On OpenCode 2, `max_turns` is rejected, tool allowlists apply per permission group, and `pure` must be turned off.
- `output_schema` on OpenCode 2: the prompt asks for JSON, JSON at the end of an answer is accepted, and a wrong shape is re-asked once with the validation error. The schema survives an MCP restart.
- A slow startup probe no longer aborts a healthy start.
- Worktree isolation works when the project path goes through a symlink.
- OpenCode 2: an agent cut off by an MCP restart is reported as stopped (interrupted) and can be continued with `send_message`, instead of failed with "Step interrupted". `stop` no longer reports "Step interrupted" as an error.
- OpenCode 2: unknown models and providers, failed provider auth and missing OpenCode Go access now point to `opencode models` and `opencode auth login`, as on OpenCode 1.

## [0.1.4] - 2026-11-04

- Fail at once with a clear error when the model is unknown or its provider is not logged in, instead of hanging until the MCP client times out (10 minutes). The error points to `opencode models` and `opencode auth login`.
- The MCP handshake reports the real package version instead of 0.1.0.

## [0.1.3] - 2026-09-27

- Agent ids from before an MCP server or Claude Code restart now work with `wait`, `stop` and `send_message`: the session is adopted from opencode's local store, reported as completed or stopped (interrupted) from its messages, and can be continued.

## [0.1.2] - 2026-09-26

- Fail fast with the provider's message when opencode hits a usage limit or a long retry backoff, instead of hanging at 0 turns.
- Send a progress heartbeat every minute while waiting, so long runs are not cut off by the MCP client's idle timeout.
- Cancelling a `wait` call no longer stops the background agent.

## [0.1.1] - 2026-09-26

- Publish to the official MCP registry as `io.github.sebstaq/opencode-subagent-mcp`.
- Release from GitHub Actions with npm provenance.

## [0.1.0] - 2026-09-26

First public release.

- `agent`, `wait`, `send_message`, `list` and `stop` tools that run subagents on opencode models, defaulting to DeepSeek through opencode Go.
- Background runs with completion notifications, resume through `send_message`, and structured output.
- Uses the agent definitions in `.claude/agents` and the permission rules in Claude Code settings.
- Git worktree isolation under `.claude/worktrees/`.
- Permission modes. In auto mode only dangerous shell commands prompt, through MCP elicitation.
- Claude Code plugin with a skill that steers delegation.
