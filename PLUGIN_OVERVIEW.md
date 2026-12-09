Browse existing agent sessions across your connected BB machines and resume them in BB.

## What you can do

- Open **Session Hub** in the sidebar and choose a machine and an agent.
- Browse sessions from Claude Code, Codex, Hermes, Grok, and Pi where the corresponding agent and integration are available.
- Choose **Continue** to open a resumable session in BB on the machine that owns it. This resumes the existing agent session rather than moving it to another machine.

## Requirements

The source machine must be connected and have the relevant agent runtime and credentials configured. Session discovery and native resume depend on the agent's capabilities.

From the terminal, use `bb session-hub list` to browse resumable sessions, or `bb session-hub --help` for the available commands.
