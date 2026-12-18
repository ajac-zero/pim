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

/** The canvas after closing `tab`: its neighbor is shown, and the last tab closes the canvas. */
export function closeCanvasTab(tabs: string[], tab: string): CanvasSearch {
  const rest = tabs.filter((other) => other !== tab);
  const next = rest[Math.min(tabs.indexOf(tab), rest.length - 1)];
  return next ? { ...openCanvasTab({ tabs: rest }, next) } : {};
}
