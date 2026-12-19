import { FILES_ROOT } from "~/lib/pim-api";

/** What a chat's search names of its canvas: the open tabs, each a file's path, an app's id, a static computer app's address or a `codemode` call's id. */
export type CanvasSearch = {
  artifact?: string;
  v?: number;
  file?: string;
  app?: string;
  codemode?: string;
  tabs?: string[];
};

export const isFilePath = (value: unknown): value is string =>
  typeof value === "string" && value.startsWith(`${FILES_ROOT}/`);

/** Whether a canvas tab is a `.openui` file, which opens as a live canvas rather than the code editor. */
export const isOpenUiFileTab = (tab: unknown): tab is string =>
  isFilePath(tab) && tab.endsWith(".openui");

const COMPUTER_APP_TAB = "/computer-apps/";

/** The tab of a static computer app, with the document it opens when it has one: the address its link has (`pim app open`), so one tab is one app on one document. */
export function computerAppTab(appId: string, document?: string): string {
  return `${COMPUTER_APP_TAB}${encodeURIComponent(appId)}${document ? `?document=${encodeURIComponent(document)}` : ""}`;
}

/** The app and document a tab names, or null when it is not the tab of a computer app. */
export function parseComputerAppTab(
  tab: unknown,
): { appId: string; document?: string } | null {
  if (typeof tab !== "string" || !tab.startsWith(COMPUTER_APP_TAB)) return null;
  const match = /^\/computer-apps\/([^/?#]+)(?:\?(.*))?$/.exec(tab);
  if (!match?.[1]) return null;
  const params = new URLSearchParams(match[2]);
  const document = params.get("document");
  try {
    const appId = decodeURIComponent(match[1]);
    return { appId, ...(document && { document }) };
  } catch {
    return null;
  }
}

export const isComputerAppTab = (tab: unknown): tab is string =>
  parseComputerAppTab(tab) !== null;

const CODEMODE_TAB = "/codemode/";

/** The tab of a `codemode` call's inspector, by the call's id. */
export function codemodeTab(callId: string): string {
  return `${CODEMODE_TAB}${encodeURIComponent(callId)}`;
}

/** The call a tab names, or null when it is not the tab of a `codemode` call. The REPL's tab is not a call's, though it shares the prefix. */
export function parseCodemodeTab(tab: unknown): { callId: string } | null {
  if (typeof tab !== "string" || !tab.startsWith(CODEMODE_TAB)) return null;
  const match = /^\/codemode\/([^/?#]+)$/.exec(tab);
  if (!match?.[1]) return null;
  try {
    const callId = decodeURIComponent(match[1]);
    return callId === "repl" ? null : { callId };
  } catch {
    return null;
  }
}

export const isCodemodeTab = (tab: unknown): tab is string =>
  parseCodemodeTab(tab) !== null;

/** The tab of a chat's interactive codemode REPL: one per chat, not per call. */
export function codemodeReplTab(): string {
  return `${CODEMODE_TAB}repl`;
}

export const isCodemodeReplTab = (tab: unknown): tab is string =>
  tab === codemodeReplTab();

/** The canvas showing `tab`, with the tabs already open and `tab` among them. */
export function openCanvasTab(
  previous: CanvasSearch,
  tab: string,
  v?: number,
): CanvasSearch {
  // A lone tab needs no list; the route adds it back.
  const tabs = [...new Set([...(previous.tabs ?? []), tab])];
  const rest = tabs.length > 1 ? { tabs } : {};
  return isFilePath(tab)
    ? { file: tab, ...rest }
    : isComputerAppTab(tab)
      ? { app: tab, ...rest }
      : isCodemodeTab(tab) || isCodemodeReplTab(tab)
        ? { codemode: tab, ...rest }
        : { artifact: tab, ...(v && { v }), ...rest };
}

/**
 * The canvas each chat had open when the person left it, so coming back to a
 * chat shows the same files and apps, even after a reload. A chat's entry is
 * used once, on return. A canvas an agent opens for a chat the person isn't
 * viewing is remembered the same way, under its own chat, and shows when the
 * person chooses that chat.
 */
const LEFT_CANVAS_KEY = "pim-chat-canvas";

export type LeftCanvasSearch = CanvasSearch & { task?: string };

export function readLeftCanvas(): Record<string, LeftCanvasSearch> {
  try {
    const stored = JSON.parse(localStorage.getItem(LEFT_CANVAS_KEY) ?? "{}");
    return stored && typeof stored === "object" && !Array.isArray(stored)
      ? stored
      : {};
  } catch {
    return {};
  }
}

export function writeLeftCanvas(sessionId: string, search?: LeftCanvasSearch) {
  const { [sessionId]: _, ...rest } = readLeftCanvas();
  try {
    localStorage.setItem(
      LEFT_CANVAS_KEY,
      JSON.stringify(search ? { ...rest, [sessionId]: search } : rest),
    );
  } catch {
    // Without storage nothing is remembered.
  }
}

/** Keeps `tab` for `sessionId`'s canvas, beside the tabs it already had remembered. */
export function rememberCanvasTab(sessionId: string, tab: string) {
  const previous = readLeftCanvas()[sessionId];
  const shown =
    previous?.artifact ?? previous?.app ?? previous?.codemode ?? previous?.file;
  const tabs = [
    ...new Set([...(previous?.tabs ?? []), ...(shown ? [shown] : [])]),
  ];
  writeLeftCanvas(sessionId, {
    ...(previous?.task ? { task: previous.task } : {}),
    ...openCanvasTab({ tabs }, tab),
  });
}

/** The canvas after closing `tab`: its neighbor is shown, and the last tab closes the canvas. */
export function closeCanvasTab(tabs: string[], tab: string): CanvasSearch {
  const rest = tabs.filter((other) => other !== tab);
  const next = rest[Math.min(tabs.indexOf(tab), rest.length - 1)];
  return next ? { ...openCanvasTab({ tabs: rest }, next) } : {};
}
