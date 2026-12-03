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
import { StickToBottom } from "use-stick-to-bottom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ShellCall } from "~/components/chat/shell-call";
import { terminalRuns } from "~/components/chat/terminal-dialog";
import { I18nProvider } from "~/components/i18n";
import type { TerminalCommand } from "~/lib/pim-api";

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);

beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: () => "en", setItem: () => {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function Wrapper({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: { queries: { retry: false, enabled: false } },
        })
      }
    >
      <I18nProvider>
        <StickToBottom initial={false}>{children}</StickToBottom>
      </I18nProvider>
    </QueryClientProvider>
  );
}

const call = {
  type: "function_call" as const,
  call_id: "first",
  name: "shell",
  arguments: JSON.stringify({ command: "./build", cwd: "/workspace/app" }),
};
const command: TerminalCommand = {
  id: 1,
  callId: "first",
  command: "./build",
  cwd: "/home/pim/app",
  startedAt: 1000,
  endedAt: null,
  exitCode: null,
  signal: null,
  timedOut: false,
  output: "compiling\n",
};

it("expands only the selected invocation, updates live, and collapses without opening a dialog", () => {
  const content = (output: string, endedAt: number | null = null) => (
    <>
      <ShellCall
        call={call}
        at={1000}
        command={{ ...command, output, endedAt, exitCode: endedAt ? 7 : null }}
      />
      <ShellCall
        call={{ ...call, call_id: "second" }}
        at={1000}
        command={{
          ...command,
          id: 2,
          callId: "second",
          output: "unrelated-output",
        }}
      />
    </>
  );
  const { rerender } = render(content("compiling\n"), { wrapper: Wrapper });
  expect(screen.queryByText("compiling")).toBeNull();
  const row = screen.getAllByRole("button", { name: /\$ .\/build/ })[0];
  if (!row) throw new Error("Missing first shell call");
  fireEvent.click(row);
  expect(screen.getByText("compiling")).toBeTruthy();
  expect(screen.getByText("/home/pim/app $ ./build")).toBeTruthy();
  expect(screen.queryByText("unrelated-output")).toBeNull();
  rerender(content("compiling\nfailed on stderr\n", 3500));
  expect(screen.getByText(/compiling\s+failed on stderr/)).toBeTruthy();
  expect(row.textContent).toContain("Exit 7");
  expect(row.textContent).toContain("2.5s");
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(row);
  expect(screen.queryByText(/compiling/)).toBeNull();
});

it("keeps saved output without terminal history, tails it by default, and copies the full output", async () => {
  const output = `Exit code 0\nDirectory: /home/pim/app\nstdout:\n${Array.from({ length: 80 }, (_, i) => `line-${i}`).join("\n")}\nstderr:\nwarning`;
  const writeText = vi
    .spyOn(navigator.clipboard, "writeText")
    .mockResolvedValue();
  render(
    <ShellCall
      call={call}
      at={1000}
      result={{
        type: "function_call_output",
        call_id: "first",
        status: "completed",
        output,
        at: 4250,
      }}
    />,
    { wrapper: Wrapper },
  );
  const row = screen.getByRole("button", { name: /\$ .\/build/ });
  expect(row.textContent).toContain("OK");
  expect(row.textContent).toContain("3.3s");
  fireEvent.click(row);
  expect(screen.queryByText(/line-0\s/)).toBeNull();
  expect(screen.getByText(/line-79\s+stderr:\s+warning/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Show full" }));
  expect(screen.getByText(/line-0\s/)).toBeTruthy();
  expect(screen.getByText("/home/pim/app $ ./build")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Copy" }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith(output));
  writeText.mockRestore();
});

describe("terminalRuns", () => {
  it("colors what SGR sequences color, until a reset", () => {
    expect(
      terminalRuns(`${ESC}[1;32m✓${ESC}[0m ok ${ESC}[91mfail${ESC}[39m!`),
    ).toEqual([
      { text: "✓", bold: true, color: "#a6da95" },
      { text: " ok " },
      { text: "fail", color: "#ff8b92" },
      { text: "!", color: undefined },
    ]);
  });

  it("drops other escapes, keeps a line as its last carriage return left it, and skips 256-color numbers", () => {
    const output = `${ESC}]0;title${BEL}${ESC}[2Kloading 10%\rloading 100%\r\nnext ${ESC}[38;5;31mblue${ESC}[m`;
    expect(terminalRuns(output)).toEqual([
      { text: "loading 100%\nnext " },
      { text: "blue" },
    ]);
  });
});
