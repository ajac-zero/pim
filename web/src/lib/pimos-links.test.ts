import { describe, expect, it } from "vitest";
import {
  parsePimOsOpen,
  parseTerminalSearch,
  pimOsAction,
  terminalHref,
  terminalOfHref,
  terminalSearch,
  tmuxAttachCommand,
} from "~/lib/pimos-links";

describe("what PimOS asks the app to open", () => {
  it("reads each kind of target, and keeps the chat it names", () => {
    expect(
      parsePimOsOpen({
        chatId: "c1",
        target: { kind: "file", path: "/workspace/src/a.ts" },
      }),
    ).toEqual({
      chatId: "c1",
      target: { kind: "file", path: "/workspace/src/a.ts" },
    });
    expect(
      parsePimOsOpen({
        target: { kind: "app", url: "http://127.0.0.1:3000/x?y=1" },
      }),
    ).toEqual({ target: { kind: "app", url: "http://127.0.0.1:3000/x?y=1" } });
    expect(
      parsePimOsOpen({
        chatId: "c1",
        target: {
          kind: "computer-app",
          appId: "a1",
          document: "/workspace/docs/a.md",
        },
      }),
    ).toEqual({
      chatId: "c1",
      target: {
        kind: "computer-app",
        appId: "a1",
        document: "/workspace/docs/a.md",
      },
    });
    expect(
      parsePimOsOpen({ target: { kind: "computer-app", appId: "a1" } }),
    ).toEqual({ target: { kind: "computer-app", appId: "a1" } });
    expect(
      parsePimOsOpen({
        target: { kind: "terminal", session: "build-2", pane: "%3" },
      }),
    ).toEqual({ target: { kind: "terminal", session: "build-2", pane: "%3" } });
    expect(parsePimOsOpen({ target: { kind: "desktop" } })).toEqual({
      target: { kind: "desktop" },
    });
    expect(
      parsePimOsOpen({ target: { kind: "desktop", workspace: "2" } }),
    ).toEqual({ target: { kind: "desktop", workspace: "2" } });
  });

  it("refuses what no hook makes: other schemes, files outside the workspace, session names with shell in them", () => {
    for (const bad of [
      null,
      "file",
      {},
      { target: null },
      { target: { kind: "pdf" } },
      { target: { kind: "file", path: "/etc/passwd" } },
      { target: { kind: "file", path: "/workspace/../etc/passwd" } },
      { target: { kind: "file", path: "/workspace" } },
      { target: { kind: "computer-app" } },
      { target: { kind: "computer-app", appId: "a1", document: "/etc/hosts" } },
      {
        target: {
          kind: "computer-app",
          appId: "a1",
          document: "/workspace/../etc/hosts",
        },
      },
      { target: { kind: "app", url: "javascript:alert(1)" } },
      { target: { kind: "app", url: "ftp://example.com" } },
      { target: { kind: "app", url: "http://" } },
      { target: { kind: "terminal", session: "a b" } },
      { target: { kind: "terminal", session: "a;rm -rf /" } },
      { target: { kind: "terminal", session: "-t" } },
      { target: { kind: "terminal", session: "ok", pane: "1; ls" } },
    ]) {
      expect(parsePimOsOpen(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it("decides where each goes: the canvas, a browser tab, or the Computer dialog", () => {
    expect(
      pimOsAction({
        chatId: "c",
        target: { kind: "file", path: "/workspace/a.ts" },
      }),
    ).toEqual({ kind: "canvas", tab: "/workspace/a.ts", chatId: "c" });
    expect(
      pimOsAction({ target: { kind: "file", path: "/workspace/a.ts" } }),
    ).toEqual({ kind: "canvas", tab: "/workspace/a.ts" });
    expect(
      pimOsAction({
        chatId: "c",
        target: {
          kind: "computer-app",
          appId: "a1",
          document: "/workspace/my docs/a.md",
        },
      }),
    ).toEqual({
      kind: "canvas",
      tab: "/computer-apps/a1?document=%2Fworkspace%2Fmy%20docs%2Fa.md",
      chatId: "c",
    });
    expect(
      pimOsAction({ target: { kind: "app", url: "http://127.0.0.1:3000/" } }),
    ).toEqual({ kind: "browser", url: "http://127.0.0.1:3000/" });
    expect(
      pimOsAction({
        target: { kind: "terminal", session: "work", pane: "%1" },
      }),
    ).toEqual({
      kind: "dialog",
      search: {
        dialog: "computer",
        terminal: 1,
        session: "work",
        pane: "%1",
      },
    });
    expect(pimOsAction({ target: { kind: "desktop" } })).toEqual({
      kind: "dialog",
      search: { dialog: "computer" },
    });
  });
});

describe("the URL of a terminal", () => {
  it("builds ?dialog=computer&terminal=1&session=<name>, and reads it back", () => {
    expect(terminalHref("work")).toBe(
      "/?dialog=computer&terminal=1&session=work",
    );
    expect(terminalHref("work", "%3")).toBe(
      "/?dialog=computer&terminal=1&session=work&pane=%253",
    );
    const url = new URL(terminalHref("build.1", "%3"), "http://app.test");
    expect(parseTerminalSearch(Object.fromEntries(url.searchParams))).toEqual({
      terminal: 1,
      session: "build.1",
      pane: "%3",
    });
    expect(terminalSearch("w")).toEqual({
      dialog: "computer",
      terminal: 1,
      session: "w",
    });
  });

  it("believes only a session tmux can attach to, and a pane only with one", () => {
    expect(parseTerminalSearch({ terminal: 1, session: "a b" })).toEqual({
      terminal: 1,
    });
    expect(parseTerminalSearch({ terminal: 1, session: "$(reboot)" })).toEqual({
      terminal: 1,
    });
    expect(parseTerminalSearch({ session: "work", pane: "%2" })).toEqual({
      session: "work",
      pane: "%2",
    });
    expect(parseTerminalSearch({ session: "work", pane: "x" })).toEqual({
      session: "work",
    });
    expect(parseTerminalSearch({ pane: "%2" })).toEqual({});
    expect(parseTerminalSearch({ terminal: "0" })).toEqual({});
    // The router reads session=0, tmux's own first session, as a number.
    expect(parseTerminalSearch({ terminal: 1, session: 0, pane: 3 })).toEqual({
      terminal: 1,
      session: "0",
      pane: "3",
    });
    expect(parseTerminalSearch({ session: ["a"] })).toEqual({});
  });

  it("recognizes a link in a chat that goes to a terminal of this app, and no other", () => {
    const origin = "https://pim.example.com";
    expect(terminalOfHref("tmux:work")).toEqual({ session: "work" });
    expect(terminalOfHref("tmux:work:%3")).toEqual({
      session: "work",
      pane: "%3",
    });
    expect(
      terminalOfHref("/?dialog=computer&terminal=1&session=work", origin),
    ).toEqual({ session: "work" });
    expect(
      terminalOfHref(
        `${origin}/chat/abc?dialog=computer&terminal=1&session=work&pane=%252`,
        origin,
      ),
    ).toEqual({ session: "work", pane: "%2" });
    for (const other of [
      undefined,
      "",
      "https://evil.example.com/?dialog=computer&terminal=1&session=work",
      "/?dialog=settings&terminal=1&session=work",
      "/?dialog=computer&session=work",
      "/?dialog=computer&terminal=1&session=a%20b",
      "tmux:a b",
      "https://pim.example.com/chat/abc",
    ]) {
      expect(terminalOfHref(other, origin), String(other)).toBeNull();
    }
  });

  it("types the command that lands in the session, for names it can trust", () => {
    expect(tmuxAttachCommand("work")).toBe("tmux -L pimos attach -t work\r");
    expect(tmuxAttachCommand("work", "%3")).toBe(
      "tmux -L pimos attach -t work \\; select-pane -t %3\r",
    );
    expect(tmuxAttachCommand("work", "3; reboot")).toBe(
      "tmux -L pimos attach -t work\r",
    );
    expect(() => tmuxAttachCommand("a; reboot")).toThrow();
  });
});
