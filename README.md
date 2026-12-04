<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/header-dark.svg">
    <img src="docs/images/header-light.svg" alt="Pim: pi • m[ulti]. pi: the minimal coding agent and harness Pim runs on. multi: many; players, agents, devices and models." width="740">
  </picture>
</p>

<p align="center"><b>Self-hosted personal agents platform.</b></p>

<p align="center">
  <img src="docs/images/chat.png" alt="Ada tells her agent, Jeeves, that she signed up for the Lisbon Half Marathon. Jeeves hands the training plan to her Coach agent and the trip to her Atlas agent, and tells her what they came back with." width="100%">
</p>

Pim is an open-source home for personal agents that you run yourself. Each person on it gets a space of their own, with agents that remember what matters to them, keep working in the background, and ask before acting on the world. Run one for yourself, your family, your friends or a small team; their conversations, memories and files stay on infrastructure you control.

## Quickstart

Four small containers (PostgreSQL, Pim, the web app and Caddy), about 512 MB of RAM, no VM: a laptop or a $4 VPS runs it. You need Docker with Compose.

```sh
git clone https://github.com/ajac-zero/pim && cd pim/deploy/quickstart
./init.sh http://localhost:8088        # a trial on this machine; on a VPS use https://pim.example.com and Caddy gets the certificate
docker compose up -d
```

`init.sh` writes a `.env` with random secrets, the encryption key and the push keys, and prints the rest: open the one-time setup link in Pim's log to make the admin's passkey, then give Pim a model, by signing in with a ChatGPT plan or adding a provider's API key in Settings → Model (or in `.env`). Pim runs every role in one process, keeps what agents and people save as files on a volume, and keeps its message bus in memory, so there is no NATS, no object-store service and no connection pooler to run. Updating and backing up are in [Quickstart](docs/operations.md#quickstart).

## Where agents run

What an agent can do depends on where it can run commands, and Pim asks for no more than you want to give it:

| | What it adds | What it takes |
| --- | --- | --- |
| **Core** | Everything below, with no machine of yours: spaces for each person, kept apart by row-level security; durable agents ([pi-durable](https://github.com/earendil-works/pi), stored in PostgreSQL, that resume after a restart); memory; remote MCP connectors, with tools found on demand (`tool_search`) and scripted together (`codemode`); files and skills under `/workspace`; the canvas, where you and an agent edit the same file; static apps and the Notes app; scheduled and connector triggers; and a phone-friendly web app with push notifications. | The Quickstart: nothing else. |
| **Your computer** (optional) | `shell`, a Chrome browser, desktop control, and triggers that watch your machine, on a laptop, workstation or homelab server you already have. | `pim-computer` on that machine, which connects out to your Pim over a WebSocket: no open port, no port forwarding, no public IP. Settings → Computer shows the command. |
| **The full stack** | Roles split across containers and scaled (several Runners), SeaweedFS object storage, NATS, desktops Pim hosts for people (PimOS, with a Wayland desktop in a container), coding threads on a sandbox or the one coding box (`pim-coding-box`), and `celld`, which hosts the apps agents deploy. | `deploy/compose/` on a bigger machine, or `deploy/k8s/`. Each tier is a superset of the one before. |

## The name

Pim is [pi](https://github.com/earendil-works/pi), the agent harness it runs on, plus **m** for **multi**:

- **Multiplayer.** One Pim serves everyone you invite. Each person has a private space, can let others talk to their agents through circles, and publishes agents and apps for the others to find. The admin can also share an agent as a public bot: anyone with its link signs up as a guest and chats with it, within daily limits on messages and tool calls, using only the tools the admin switches on, which run as the admin.
- **Multiagent.** Your agents are peers: you talk with any of them, and any can hand work to your other agents, or to a temporary agent it starts for one task, working at once, and tells you what came back.
- **Multidevice.** Use it on desktop or phone, with push notifications. Agents work on a computer you connect, bots use the API, and Claude, ChatGPT and other MCP clients can talk with your default agent.
- **Multimodel.** Bring the models you want, hosted or local (see [Models](#models)).

## What your agents do

- **Remember.** Long-term memory, after [OptMem](https://github.com/VictorTaelin/OptMem), in scopes: each agent has a scope of its own and shares what is for everyone, and what you let it read of the rest, and you can make any of it forget.
- **Follow up.** Reminders and recurring work on a schedule.
- **Make things.** Files, skills and small apps in `/workspace`, which an agent opens in the canvas beside the chat so the two of you edit the same file in a code editor, and static apps (a folder of HTML, JavaScript and CSS) that read and write your documents, such as the Notes app for Markdown files. All of it works with no computer paired.
- **Use your connectors and your computer.** GitHub, Linear, Notion and more than 30 other connectors over MCP, and commands, a browser and the desktop on a machine of yours that you connect (see [Where agents run](#where-agents-run)).
- **Ask first.** Anything that acts on the world, such as a request, a command or a click, waits for your approval unless you allowed it.

## Screenshots

<table>
  <tr>
    <td width="50%"><img src="docs/images/artifact.png" alt="A chat with Coach beside the training plan, a small React app with a chart of weekly distances and this week's runs."><br><sub>Apps open beside the chat.</sub></td>
    <td width="50%"><img src="docs/images/discover.png" alt="Discover, listing agents that Ada, Grace, Linus and Margaret published on the same Pim."><br><sub>Discover lists what people on your Pim published.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/images/mobile.png" alt="Two phone screens: Jeeves asking for approval before booking the hotel, and the training plan on its own page."><br><sub>On a phone: an approval, and an app.</sub></td>
    <td width="50%"></td>
  </tr>
</table>

## Self-host it

Pim is one server application, from one container image, on PostgreSQL. Each person's space is their own rows in the database, kept apart by row-level security, so one Pim serves everyone you invite. The same image runs three ways:

- **Quickstart**, for a laptop or a small VPS: `deploy/quickstart/` runs every role in one process with objects on a volume and no NATS. See [Quickstart](#quickstart) above, and [Quickstart](docs/operations.md#quickstart) for updating, backing up and what it leaves out.
- **Docker Compose**, for a machine at home or a server with room: `deploy/compose/init-env.sh https://pim.example.com` writes a `.env` with random secrets and keys, and `deploy/compose/pim.sh up -d --wait` starts the full stack (Caddy with its own certificate, PostgreSQL, PgBouncer, NATS, SeaweedFS object storage, the migrator and each of Pim's roles as its own container), with profiles for computers, PimOS desktops, coding and observability. Updating, backing up and restoring are one command each. See [Running Pim](docs/operations.md#compose-homelab).
- **Kubernetes**, for more: Kustomize manifests with CloudNativePG, a Runner that scales and drains, and Prometheus alerts and a Grafana dashboard. See [Kubernetes](docs/operations.md#kubernetes).

To try the code on your machine first, `node scripts/dev/preview.mjs` (after `pnpm install`) starts a Pim at `http://localhost:8787` with a stand-in model and a passkey-free sign-in, on a private PostgreSQL, NATS and S3 server, with no Docker and no account anywhere.

## Models

Each person picks the model for their chats, from those the Pim offers:

- **Your ChatGPT plan** (Plus or Pro), with its included usage
- **Anthropic, OpenAI, Google Gemini, OpenRouter, DeepSeek, Mistral AI, Groq and xAI**, with an API key
- **The deployment's own model**, an OpenAI-compatible gateway the admin names in `.env`, shared by everyone
- **Local models** on llama.cpp, LM Studio, Ollama or vLLM, and any other server that speaks OpenAI's chat completions, which Pim reaches from the machine it runs on

## Learn more

- [How Pim works](docs/reference.md): the setup, the API, memory, models, connectors, agents and sharing
- [Running Pim](docs/operations.md): install, update, back up, observe
- [Running a Pim for several people](docs/instance.md)
- [Apps](docs/apps.md) and [what Pim is built from](docs/extensions.md)

To work on Pim, [AGENTS.md](AGENTS.md) describes the repository, and `pnpm check` runs the type checks, lint and tests, as CI does.

Pim is released under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE) (FSL-1.1-ALv2). You can use, modify and self-host Pim for any purpose, including inside a company, except offering it as a competing commercial service. Each release becomes available under the Apache License 2.0 two years after it is published.
