# Documentation

Start with [reference.md](reference.md), which explains how Pim works and what its words mean, and [operations.md](operations.md), which explains how it is run. The root [README](../README.md) describes the product.

## Running Pim

- [operations.md](operations.md): deploying with Compose or Kubernetes, updating, the web app's release host, observability, backup and restore, computers and host operations.
- [instance.md](instance.md): running one Pim for several people, and the development preview.
- [host-ops.md](host-ops.md): the daemon that lets the admin's agents look after the machine.

## How Pim works

- [reference.md](reference.md): the architecture, the agent's abilities, the API, memory, sharing.
- [connectors.md](connectors.md), [extensions.md](extensions.md): connectors, watches, Pim's own MCP server, and what Pim is built from.
- [apps.md](apps.md), [code-editor.md](code-editor.md): what agents build and how files open beside a chat.
- [pimos-hooks.md](pimos-hooks.md): how terminals and the desktop of a PimOS computer reach web chats, triggers and approvals.
- [guests-and-admin.md](guests-and-admin.md): guests of a shared agent, circles, the admin's agents and the Gate's limits.

## Triggers

[triggers.md](triggers.md) is the model; [triggers-runtime.md](triggers-runtime.md), [triggers-adapters.md](triggers-adapters.md) and [triggers-stream.md](triggers-stream.md) describe what runs on a person's computer.

## Coding threads

[coding-api.md](coding-api.md) is the API. Each harness has its page: [Claude Code](coding-claude-code.md), [Codex](coding-codex.md), [Antigravity](coding-antigravity.md), [Muse Code](coding-muse.md), [Mistral Vibe](coding-vibe.md), [Amp](coding-amp.md) and [agent-hosted orbs](coding-orbs.md). Around them: [environments](coding-environment.md), [pools](coding-pools.md) and [sessions and egress](coding-sessions.md).

Plans, proposals and design history are kept in the Pim Notion design page, not here. The package READMEs under `packages/` and `services/` describe each part's own contract.
