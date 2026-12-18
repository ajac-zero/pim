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
import {
  CodemodeDialog,
  CodemodeInspector,
} from "~/components/chat/codemode-dialog";
import { WorkedSteps } from "~/components/chat/items";
import { I18nProvider } from "~/components/i18n";
import { codemodeTab } from "~/lib/canvas";
import type { WorkStep } from "~/lib/pim-view";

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
      <I18nProvider>{children}</I18nProvider>
    </QueryClientProvider>
  );
}

const code =
  'await withOutpostContext("MacBook", async (o) => text(await o.shell({ command: "uptime" })))';
const completed: WorkStep = {
  tool: "codemode",
  text: null,
  callId: "cm_1",
  code,
  output: "Script completed\nOutput:\nup 2d",
  isError: false,
  ms: 2_500,
  at: 2_000,
  nested: [{ tool: "outpost_shell", status: "ok", ms: 42, outpost: "MacBook" }],
};
const running: WorkStep = {
  tool: "codemode",
  text: null,
  callId: "cm_1",
  code,
  ms: null,
  at: 2_000,
};

const steps = (list: WorkStep[], onOpenCodemode?: (callId: string) => void) => (
  <WorkedSteps
    steps={list}
    ms={list[0]?.ms ?? null}
    live
    apps={new Map()}
    stateKey="codemode-test"
    onOpenCodemode={onOpenCodemode}
  />
);

describe("a codemode step", () => {
  it("opens the inspector with its script, nested calls and output, and promotes it to a canvas tab", async () => {
    const onOpenCodemode = vi.fn();
    const writeText = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockResolvedValue();
    render(steps([completed], onOpenCodemode), { wrapper: Wrapper });
    fireEvent.click(screen.getByRole("button", { name: /outpost shell/ }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain(code);
    expect(dialog.textContent).toContain("outpost_shell");
    expect(dialog.textContent).toContain("MacBook");
    expect(dialog.textContent).toContain("up 2d");
    expect(dialog.textContent).toContain("Completed · 2.5s");
    fireEvent.click(screen.getByRole("button", { name: "Copy script" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(code));
    fireEvent.click(screen.getByRole("button", { name: "Open in canvas" }));
    expect(onOpenCodemode).toHaveBeenCalledWith("cm_1");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    writeText.mockRestore();
  });

  it("shows the live script and running state, then the output when it lands", async () => {
    const { rerender } = render(steps([running]), { wrapper: Wrapper });
    fireEvent.click(screen.getByRole("button", { name: /Using codemode/ }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain(code);
    expect(dialog.textContent).toContain("Running…");
    expect(dialog.textContent).not.toContain("Output:\nup 2d");
    rerender(steps([completed]));
    await waitFor(() =>
      expect(screen.getByRole("dialog").textContent).toContain("up 2d"),
    );
    expect(screen.getByRole("dialog").textContent).not.toContain("Running…");
  });

  it("keeps two codemode calls as two steps of their own", () => {
    render(steps([running, { ...running, callId: "cm_2" }]), {
      wrapper: Wrapper,
    });
    expect(
      screen.getAllByRole("button", { name: /Using codemode/ }),
    ).toHaveLength(2);
  });

  it("leaves other steps unclickable", () => {
    render(
      steps([
        { tool: "web_search", text: null, at: 2_000, ms: 1_000 },
        running,
      ]),
      { wrapper: Wrapper },
    );
    expect(
      screen.getAllByRole("button", { name: /Using codemode/ }),
    ).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /web search/ })).toBeNull();
  });
});

describe("the inspector in the canvas", () => {
  it("shows the same call with the canvas's own header and close", () => {
    const onClose = vi.fn();
    render(
      <CodemodeInspector variant="canvas" step={completed} onClose={onClose} />,
      { wrapper: Wrapper },
    );
    expect(screen.getByRole("heading", { name: "Codemode" })).toBeTruthy();
    expect(screen.getByText(code)).toBeTruthy();
    expect(screen.getByText(/up 2d/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("falls back gracefully when the call is no longer in the chat", () => {
    render(<CodemodeInspector variant="canvas" step={undefined} />, {
      wrapper: Wrapper,
    });
    expect(screen.getByText(/no longer in this chat/)).toBeTruthy();
  });

  it("opens the chat's REPL and runs its script there", () => {
    const onOpenRepl = vi.fn();
    const onRunInRepl = vi.fn();
    render(
      <CodemodeInspector
        variant="canvas"
        step={completed}
        onOpenRepl={onOpenRepl}
        onRunInRepl={onRunInRepl}
      />,
      { wrapper: Wrapper },
    );
    fireEvent.click(screen.getByRole("button", { name: "Open REPL" }));
    expect(onOpenRepl).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Run in REPL" }));
    expect(onRunInRepl).toHaveBeenCalledWith(code);
  });

  it("hands a REPL request from the dialog to the canvas, closing the dialog", async () => {
    const onOpenRepl = vi.fn();
    const onOpenChange = vi.fn();
    render(
      <CodemodeDialog
        step={completed}
        open
        onOpenChange={onOpenChange}
        onOpenRepl={onOpenRepl}
      />,
      { wrapper: Wrapper },
    );
    await screen.findByRole("dialog");
    fireEvent.click(screen.getByRole("button", { name: "Run in REPL" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onOpenRepl).toHaveBeenCalledWith({ code, run: true });
    fireEvent.click(screen.getByRole("button", { name: "Open REPL" }));
    expect(onOpenRepl).toHaveBeenCalledWith({});
  });

  it("opens the dialog on a step alone, without a canvas to promote into", async () => {
    render(<CodemodeDialog step={completed} open onOpenChange={() => {}} />, {
      wrapper: Wrapper,
    });
    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Open in canvas" })).toBeNull();
    expect(codemodeTab("cm_1")).toBe("/codemode/cm_1");
  });
});
