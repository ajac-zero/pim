// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodemodeRepl } from "~/components/chat/codemode-repl";
import { I18nProvider } from "~/components/i18n";
import type { ChatReplEvalResult } from "~/lib/pim-api";

const { getChatRepl, evalChatRepl, resetChatRepl } = vi.hoisted(() => ({
  getChatRepl: vi.fn(),
  evalChatRepl: vi.fn(),
  resetChatRepl: vi.fn(),
}));

vi.mock("~/lib/pim-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/lib/pim-api")>();
  return {
    ...actual,
    getChatRepl,
    evalChatRepl,
    resetChatRepl,
  };
});

beforeEach(() => {
  // No server here: what the test doesn't give the query client isn't found.
  vi.stubGlobal("fetch", async () => new Response("{}", { status: 404 }));
  vi.stubGlobal("localStorage", { getItem: () => "en", setItem: () => {} });
  getChatRepl.mockReset().mockResolvedValue({ available: true });
  evalChatRepl.mockReset();
  resetChatRepl.mockReset().mockResolvedValue({ ok: true });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function Wrapper({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <I18nProvider>{children}</I18nProvider>
    </QueryClientProvider>
  );
}

const turn = (partial: Partial<ChatReplEvalResult>): ChatReplEvalResult => ({
  ok: true,
  logs: [],
  outputs: [],
  durationMs: 12,
  sessionId: "repl-session",
  turns: 1,
  restored: false,
  ...partial,
});

const runCode = async (code: string) => {
  const input = await screen.findByRole("textbox", { name: "Codemode REPL" });
  fireEvent.change(input, { target: { value: code } });
  fireEvent.keyDown(input, { key: "Enter" });
  return input as HTMLTextAreaElement;
};

describe("the codemode REPL", () => {
  it("runs a turn on Enter, showing its prompt, output, value and duration", async () => {
    evalChatRepl.mockResolvedValue(
      turn({
        value: 42,
        outputs: [{ kind: "console", text: "\u001b[31mhot\u001b[0m" }],
        logs: ["hot"],
      }),
    );
    render(<CodemodeRepl sessionId="chat-1" />, { wrapper: Wrapper });
    const input = await runCode("x + 1");
    expect(await screen.findByText("42")).toBeTruthy();
    expect(screen.getByText(/x \+ 1/)).toBeTruthy();
    expect(screen.getByText("hot")).toBeTruthy();
    expect(screen.getByText("12ms")).toBeTruthy();
    expect(screen.getByText("1 turn")).toBeTruthy();
    expect(evalChatRepl).toHaveBeenCalledWith("chat-1", { code: "x + 1" });
    expect(input.value).toBe("");
  });

  it("shows a failed turn's error in place", async () => {
    evalChatRepl.mockResolvedValue(
      turn({
        ok: false,
        error: {
          kind: "ExecutionFailure",
          message: "ReferenceError: x is not defined",
        },
      }),
    );
    render(<CodemodeRepl sessionId="chat-1" />, { wrapper: Wrapper });
    await runCode("x");
    expect(
      await screen.findByText(/ReferenceError: x is not defined/),
    ).toBeTruthy();
  });

  it("wears Restored after a turn that restored the session, and shows the reset notice", async () => {
    evalChatRepl.mockResolvedValue(
      turn({
        restored: true,
        notice:
          "Your previous REPL session was reset because its saved snapshot could not be read.",
        resetReason: "corrupt_snapshot",
        value: "undefined",
      }),
    );
    render(<CodemodeRepl sessionId="chat-1" />, { wrapper: Wrapper });
    await runCode("typeof y");
    expect(
      await screen.findByText(/previous REPL session was reset/),
    ).toBeTruthy();
    expect(screen.getByText("Restored")).toBeTruthy();
  });

  it("cycles command history with the arrow keys on a single line, and keeps the draft", async () => {
    evalChatRepl
      .mockResolvedValueOnce(turn({ value: 1, turns: 1 }))
      .mockResolvedValueOnce(turn({ value: 2, turns: 2 }));
    render(<CodemodeRepl sessionId="chat-1" />, { wrapper: Wrapper });
    await runCode("first");
    expect(await screen.findByText("1")).toBeTruthy();
    await runCode("second");
    expect(await screen.findByText("2")).toBeTruthy();

    const input = screen.getByRole("textbox", {
      name: "Codemode REPL",
    }) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "draft" } });
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(input.value).toBe("second");
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(input.value).toBe("first");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.value).toBe("second");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.value).toBe("draft");
  });

  it("runs on Cmd+Enter, and not on Shift+Enter", async () => {
    evalChatRepl.mockResolvedValue(turn({ value: 3 }));
    render(<CodemodeRepl sessionId="chat-1" />, { wrapper: Wrapper });
    const input = await screen.findByRole("textbox", { name: "Codemode REPL" });
    fireEvent.change(input, { target: { value: "a\nb" } });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(evalChatRepl).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter", metaKey: true });
    await waitFor(() => expect(evalChatRepl).toHaveBeenCalledTimes(1));
    expect(evalChatRepl).toHaveBeenCalledWith("chat-1", { code: "a\nb" });
  });

  it("reset forgets the session and clears the turns shown", async () => {
    evalChatRepl.mockResolvedValue(turn({ value: 42 }));
    render(<CodemodeRepl sessionId="chat-1" />, { wrapper: Wrapper });
    await runCode("x + 1");
    expect(await screen.findByText("42")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    await waitFor(() => expect(resetChatRepl).toHaveBeenCalledWith("chat-1"));
    await waitFor(() => expect(screen.queryByText("42")).toBeNull());
    expect(screen.getByText("0 turns")).toBeTruthy();
  });

  it("says it is unavailable, with the input off, when no sandboxd is configured", async () => {
    getChatRepl.mockResolvedValue({
      available: false,
      reason: "sandboxd_not_configured",
    });
    render(<CodemodeRepl sessionId="chat-1" />, { wrapper: Wrapper });
    expect(await screen.findByText(/isn't available on this Pim/)).toBeTruthy();
    expect(screen.getByText("Unavailable")).toBeTruthy();
    const input = screen.getByRole("textbox", { name: "Codemode REPL" });
    expect((input as HTMLTextAreaElement).disabled).toBe(true);
    expect(
      (screen.getByRole("button", { name: /Run/ }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it("runs a script handed over from the inspector, once", async () => {
    evalChatRepl.mockResolvedValue(turn({ value: 2 }));
    render(
      <CodemodeRepl sessionId="chat-1" initialCode="1 + 1" runNonce={7} />,
      { wrapper: Wrapper },
    );
    expect(await screen.findByText("2")).toBeTruthy();
    expect(evalChatRepl).toHaveBeenCalledTimes(1);
    expect(evalChatRepl).toHaveBeenCalledWith("chat-1", { code: "1 + 1" });
  });
});
