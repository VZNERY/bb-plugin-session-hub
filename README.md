# Session Hub for BB

Browse and resume existing sessions from supported agents on your connected BB machines. See the [Marketplace overview](PLUGIN_OVERVIEW.md) for what the plugin does and what each host needs.

## Use Session Hub

1. Install **Session Hub** from the BB Marketplace.
2. Open **Session Hub** in the sidebar and select the machine and agent.
3. Choose **Continue** on a resumable session. BB opens it on its source machine and uses the agent's existing session.

```sh
bb session-hub list
bb session-hub list --json
bb session-hub continue <agent> <session-id> --host <host-id>
```

Supported integrations: Claude Code, Codex, Hermes, Grok, and Pi. Availability depends on what is installed and configured on each source machine. This is not a cross-machine session migration tool.

## Build locally

```sh
npm ci
bb plugin build .
```

If you already installed Session Hub from a local folder, BB may show a source conflict on the Marketplace page because both copies use the same plugin ID. Keep using the installed copy instead of uninstalling it just to clear the warning.

[MIT License](LICENSE)
