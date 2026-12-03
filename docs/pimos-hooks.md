# PimOS hooks

Hooks link the web chats of a person's space to the terminals and the desktop of their PimOS computer, both ways. A program on the computer can say something in a chat, attach a file, ask an agent about what is on its screen, wait for the person to approve something, or ask the web app to open a file, an app, a tmux session or the desktop; and what happens in a terminal (a long command that ended, a server that started, a bell) can fire the triggers an agent made.

## The parts

- **The hook daemon** (`services/computer/pimos-hooks.ts`) listens on a Unix socket, `$PIM_OS_SOCK` (`/tmp/pimos-hooks.sock` unless set), with mode 0600. `pim-computer` starts it when `PIM_OS_SOCK` is set and the module is beside `pim-computer.ts`, as in the computer's image and in Pim's own source; it sends each hook to Pim over the computer's own connection, so nothing needs an open port. A program writes one JSON line, such as `{"action":"send","chatId":"…","message":"done"}`, and reads one JSON line back, `{"ok":true,"result":…}` or `{"ok":false,"error":"…"}`; replies come in the order the lines were sent, and a line may carry an `id`, which is returned. It checks every hook, names files as Pim does (`/workspace/…`, wherever the workspace is kept, and never one outside it, symbolic links followed), reads a small text file for `attach`, and limits events to 30 in 10 seconds.
- **The `pim` command** (`services/computer/bin/pim-cli.ts`, Node alone, no dependencies) is the way a person or an agent uses it from a terminal; `pim --help` lists its commands.
- **The shell hook** (`services/computer/pimos-shell-hook.sh`), sourced from `~/.bashrc` or `~/.zshrc`, sends a `pimos.cmd.done` event for each command that ran `PIM_HOOK_MIN_SEC` seconds (10 unless set) or longer or that failed, from a background process, so a prompt never waits for it. It also keeps `PIM_LAST_EXIT`, the status of the last command, in the environment, which is how `pim ask` knows what failed. It needs `socat` or `nc` (OpenBSD) to write to the socket, or `pim` on the path. On a PimOS computer's image `pim` is `/usr/local/bin/pim`, `socat` is installed, and every interactive bash loads the hook (`/etc/profile.d/pimos-shell-hook.sh` and `/etc/bash.bashrc`). Every command and terminal there has `PIM_OS_SOCK`; a command of an agent's chat also has `PIM_CHAT_ID` (and `PIM_AGENT_ID` where the call names the agent), so `pim send`, `pim attach`, `pim ask`, `pim done`, `pim open` and `pim approve` work in an agent's `shell` tool too, where the control channel's own `pim` function (`pim app`, `pim files`, `pim open DOCUMENT --with APP`) hands everything else to this one.
- **The space's side** (`packages/app/src/pimos-hooks.ts`, wired by `packages/server/src/pimos-hooks.ts`): the Gate that holds the computer's socket answers `{"type":"pimos"}` frames with `{"type":"pimos_reply"}`. The space comes from the connection, never from the hook, and every chat and agent a hook names is looked up in that space under row-level security, so a hook cannot reach another space.

## What each hook does

| Action | In Pim |
|---|---|
| `send` (`pim send`) | `[PimOS] message` (`[PimOS warn] …` for a level) is written into the chat's conversation without waking its agent; the agent reads it with its next message. |
| `attach` (`pim attach`) | `[PimOS] Attached /workspace/… (n bytes): caption` is written the same way, with a small text file's contents in a fence. |
| `ask` (`pim ask [@agent] …`) | A message the agent answers: the prompt, the directory, the last exit status and the last 60 lines of the tmux pane (marked as data from the terminal). In the linked chat, which is with one agent; naming another agent, or naming one with no chat, starts a new chat with that agent and asks it there (a message in a chat wakes only the chat's own agent). Naming the chat's own agent asks it in the chat. |
| `done` (`pim done`) | Marks the linked chat Done: it leaves the person's list, a reply it has made or makes in this turn leaves no unread mark and sends no notification, and the unread mark it had is cleared. For an agent whose background run has nothing for the person; the same as its `mark_done` tool, which needs no computer (a scheduled run may have none paired). Anything that wakes the chat later reopens it. It needs the chat: `PIM_CHAT_ID` or `--chat`; an agent's newest chat is never guessed. |
| `open` (`pim open`) | A `pimos_open` notice to the person's open apps: a file opens in the chat's canvas, an app in a browser tab, `tmux:<session>` in the Computer dialog's terminal, `desktop` in the Computer dialog. The same notice also carries a static computer app (`{ kind: "computer-app", appId, document? }`), which the server sends when an agent's shell runs `pim app open` or `pim open --with` ([Apps](apps.md#static-computer-apps)); the web app opens it in the chat's canvas. |
| `approve` (`pim approve`) | An approval card the person must answer themselves (neither the auto policy nor the majordomo does), in the chat if one is linked. The command waits and exits 0 only if it is approved; denied, timed out (10 minutes unless `--timeout`, at most an hour) or the computer going away is exit 1. At most 16 wait at once. |
| `event` | A connector event of the connector `pimos`: `pimos.cmd.done`, `pimos.port.opened` or `pimos.pane.bell`, with its payload. |

A hook is linked to a chat by `PIM_CHAT_ID` (and to an agent by `PIM_AGENT_ID`) in the terminal's environment, or `--chat` and `--agent`. A hook with neither is refused with a message saying so.

## Events and triggers

To react to an event, make a trigger whose source is a `connector_event` with `connectorId` `pimos` and the event's name, such as `pimos.cmd.done`; its condition can read the payload (`exitCode`, `durationSec`, `command`, `cwd`, `pane`, and `chatId` for `pimos.cmd.done`; `port`, `url`, `process` for `pimos.port.opened`). The agent is told the event and its data, marked as data and not instructions.

The port watcher runs inside the daemon: every five seconds it reads `/proc/net/tcp` (or `ss -tlnHp` where there is none), compares with the last read and says nothing when nothing changed. The ports open when it starts are the baseline. A new listener on `127.0.0.1`, `0.0.0.0` or the IPv6 equivalents, on a port from 1024 up and not one of Pim's own (3211, 9222, 9900, and those in `PIM_OS_IGNORE_PORTS`, comma separated), is a `pimos.port.opened`. For bells, a tmux hook such as `set-hook -g alert-bell 'run-shell "pim event pimos.pane.bell"'` sends `pimos.pane.bell`.

## Deep links

The Computer dialog opens on a terminal session with `?dialog=computer&terminal=1&session=<name>` (and `&pane=%3`), which `pim open tmux:<name>` uses and which a message in a chat may link to: the link keeps the page it is on and adds the dialog. The terminal opens that session through the computer's own terminal calls (`pim.openComputerTerminal(cols, rows, session)`), so it is the tab chosen in the switcher, and a pane is selected with tmux's prefix command; a computer that keeps no sessions (`persistent: false`), or a name only tmux can have, gets `tmux -L pimos attach -t <name>` typed into its shell instead. Session names are letters, digits, dots, dashes and underscores. The helpers are in `web/src/lib/pimos-links.ts`.

## Parallel agents

`pim worktree <name> [--repo dir] [--branch name]` makes a git worktree at `/workspace/.worktrees/<name>` on branch `pim/<name>` (or the one named, made if it does not exist) and prints its path; run again, it reuses it. Each worktree has its own index, so agents working in parallel on one repository do not touch each other's staged changes.

## Resetting the desktop

`pim desktop reset` removes `~/.config/xfce4` and `~/.config/labwc` (under `XDG_CONFIG_HOME` where it is set), which hold the desktop's panel, theme and window settings, so the next desktop that starts is given the defaults again; nothing else of the home is touched, and it needs no hook daemon. See [PimOS](operations.md#a-computer-on-the-same-machine) and [displayd](../services/displayd/README.md#the-wayland-backend) for what the defaults are.
