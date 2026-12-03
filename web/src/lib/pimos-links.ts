import { computerAppTab } from "~/lib/canvas";
import { FILES_ROOT } from "~/lib/pim-api";

/**
 * What PimOS asks the web app to show (`pim open`, a chat's link to a terminal) and how it is named in a URL: a tmux session of the computer's terminal is
 * `?dialog=computer&terminal=1&session=<name>` (and `&pane=%3` for a pane of it). Pure, so it is tested without a browser.
 */

/** What `pim open` can name, as the server tells the app (`pimos_open`, packages/app/src/pimos-hooks.ts). */
export type PimOsTarget =
  | { kind: "file"; path: string }
  | { kind: "app"; url: string }
  | { kind: "computer-app"; appId: string; document?: string }
  | { kind: "terminal"; session: string; pane?: string }
  | { kind: "desktop"; workspace?: string };

/** An instruction to open something, for the chat it names or, naming none, for whatever the person is on. */
export type PimOsOpen = { chatId?: string; target: PimOsTarget };

/** The tmux server PimOS runs its terminals in (`tmux -L pimos`). */
export const TMUX_SOCKET = "pimos";
const SESSION = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const PANE = /^%?\d{1,6}$/;

/** A search value as text: the router reads `session=0` (tmux's own first session name) as a number. */
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== ""
    ? value
    : typeof value === "number" && Number.isSafeInteger(value) && value >= 0
      ? String(value)
      : undefined;

/** What the person's app reads of an instruction from the server: null for anything that is not one a hook could have made. */
export function parsePimOsOpen(data: unknown): PimOsOpen | null {
  if (typeof data !== "object" || data === null) return null;
  const { chatId, target } = data as { chatId?: unknown; target?: unknown };
  if (typeof target !== "object" || target === null) return null;
  const t = target as Record<string, unknown>;
  const chat = text(chatId);
  const to = chat ? { chatId: chat } : {};
  switch (t.kind) {
    case "file": {
      const path = text(t.path);
      return path?.startsWith(`${FILES_ROOT}/`) &&
        !path.split("/").includes("..")
        ? { ...to, target: { kind: "file", path } }
        : null;
    }
    case "app": {
      const url = text(t.url);
      return url && /^https?:\/\//i.test(url) && URL.canParse(url)
        ? { ...to, target: { kind: "app", url } }
        : null;
    }
    case "computer-app": {
      const appId = text(t.appId);
      const document = text(t.document);
      return appId &&
        (!document ||
          (document.startsWith(`${FILES_ROOT}/`) &&
            !document.split("/").includes("..")))
        ? {
            ...to,
            target: {
              kind: "computer-app",
              appId,
              ...(document && { document }),
            },
          }
        : null;
    }
    case "terminal": {
      const session = text(t.session);
      const pane = text(t.pane);
      return session && SESSION.test(session) && (!pane || PANE.test(pane))
        ? {
            ...to,
            target: { kind: "terminal", session, ...(pane && { pane }) },
          }
        : null;
    }
    case "desktop": {
      const workspace = text(t.workspace);
      return {
        ...to,
        target: { kind: "desktop", ...(workspace && { workspace }) },
      };
    }
    default:
      return null;
  }
}

/** What the app does about an instruction: opens a file or a computer app in the canvas of a chat (as the tab `openCanvasTab` takes), an app in a browser tab, or a dialog of the computer. */
export type PimOsAction =
  | { kind: "canvas"; tab: string; chatId?: string }
  | { kind: "browser"; url: string }
  | { kind: "dialog"; search: Record<string, string | number> };

export function pimOsAction(open: PimOsOpen): PimOsAction {
  const { target } = open;
  switch (target.kind) {
    case "file":
      return {
        kind: "canvas",
        tab: target.path,
        ...(open.chatId && { chatId: open.chatId }),
      };
    case "computer-app":
      return {
        kind: "canvas",
        tab: computerAppTab(target.appId, target.document),
        ...(open.chatId && { chatId: open.chatId }),
      };
    case "app":
      return { kind: "browser", url: target.url };
    case "terminal":
      return {
        kind: "dialog",
        search: terminalSearch(target.session, target.pane),
      };
    case "desktop":
      return { kind: "dialog", search: { dialog: "computer" } };
  }
}

/** The search of the page that opens the computer's terminal on a tmux session (and pane). */
export function terminalSearch(
  session: string,
  pane?: string,
): Record<string, string | number> {
  return {
    dialog: "computer",
    terminal: 1,
    session,
    ...(pane && PANE.test(pane) && { pane }),
  };
}

/** The address of a page that opens the terminal on a session, for a link in a chat. */
export function terminalHref(session: string, pane?: string): string {
  const search = terminalSearch(session, pane);
  return `/?${new URLSearchParams(Object.entries(search).map(([name, value]) => [name, String(value)]))}`;
}

/** What a page's search says of a terminal to open: only a session tmux can attach to is believed, and only with the terminal asked for. */
export function parseTerminalSearch(search: Record<string, unknown>): {
  terminal?: 1;
  session?: string;
  pane?: string;
} {
  const session = text(search.session);
  const pane = text(search.pane);
  const named = session !== undefined && SESSION.test(session);
  return {
    ...(String(search.terminal) === "1" ? { terminal: 1 as const } : {}),
    ...(named && { session }),
    ...(named && pane && PANE.test(pane) && { pane }),
  };
}

/**
 * The terminal a link in a chat goes to, when it goes to one in this app: `tmux:<session>[:<pane>]`, or the address `terminalHref` makes (with or without this app's origin).
 * Null for any other link.
 */
export function terminalOfHref(
  href: string | undefined,
  origin = "",
): { session: string; pane?: string } | null {
  if (!href) return null;
  const tmux = /^tmux:([A-Za-z0-9][A-Za-z0-9_.-]{0,63})(?::(%?\d{1,6}))?$/.exec(
    href,
  );
  if (tmux) {
    const [, session, pane] = tmux as unknown as [string, string, string?];
    return { session, ...(pane && { pane }) };
  }
  let url: URL;
  try {
    url = new URL(href, origin || "http://app.invalid");
  } catch {
    return null;
  }
  if (origin ? url.origin !== origin : url.origin !== "http://app.invalid")
    return null;
  const search = Object.fromEntries(url.searchParams);
  if (search.dialog !== "computer") return null;
  const found = parseTerminalSearch(search);
  return found.terminal && found.session
    ? { session: found.session, ...(found.pane && { pane: found.pane }) }
    : null;
}

/** What to type into the computer's shell to be in a session: tmux attaches to it, and to the pane when one is named. */
export function tmuxAttachCommand(session: string, pane?: string): string {
  if (!SESSION.test(session))
    throw new Error("That is not a tmux session name");
  return `tmux -L ${TMUX_SOCKET} attach -t ${session}${pane && PANE.test(pane) ? ` \\; select-pane -t ${pane}` : ""}\r`;
}
