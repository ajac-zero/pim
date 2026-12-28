// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComputerDialog } from "~/components/computer-dialog";
import { ComputerDisplayChip } from "~/components/computer-display-chip";
import { ComputerSection } from "~/components/computer-settings";
import type { ComputerDisplay, ComputerDisplays } from "~/lib/pim-api";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const display = (
  threadId: string,
  overrides: Partial<ComputerDisplay> = {},
): ComputerDisplay => ({
  threadId,
  title: `Chat ${threadId}`,
  state: "active",
  control: "agent",
  idleSec: 0,
  ...overrides,
});

const online = {
  state: "online",
  managed: true,
  pairedAt: 1,
  error: null,
  computer: { screen: true, desktop: true },
};

/** A Pim whose computer is online with these displays; the posts it gets are returned. */
function pim(displays: ComputerDisplays | "none", status = online) {
  const posts: unknown[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      if (input === "/api/computer") return Response.json(status);
      if (input === "/api/computer/displays")
        return displays === "none"
          ? Response.json({ error: "no displayd" }, { status: 500 })
          : Response.json(displays);
      if (input === "/api/computer/displays/control") {
        posts.push(JSON.parse(String(init?.body)));
        return Response.json({ control: "user" });
      }
      return Response.json({});
    }),
  );
  return posts;
}

function mount(ui: ReactNode) {
  const router = createRouter({
    routeTree: createRootRoute({ component: () => ui }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

describe("the Computer view's displays", () => {
  it("lists the primary desktop first, then each display with its state, and opens on the chat's own", async () => {
    pim({
      displays: [
        display("a", { title: "Plan the trip", idleSec: 245, state: "idle" }),
        display("b", { title: null, control: "user" }),
      ],
      queue: [display("c", { title: "Book it", state: "queued", position: 2 })],
    });
    mount(<ComputerDialog open chat="a" onOpenChange={() => {}} />);
    const list = await screen.findByRole("navigation", { name: "Displays" });
    const buttons = [...list.querySelectorAll("button")].map((button) => [
      button.textContent,
      button.getAttribute("aria-label"),
    ]);
    expect(buttons).toEqual([
      ["", "Primary desktop"],
      ["1", "Plan the trip: Idle 4m"],
      ["2", "Untitled chat: You"],
      ["3#2", "Book it: Queued #2"],
    ]);
    // The chat you're in is shown, to watch only until you take it over.
    expect(
      screen
        .getByRole("button", { name: /Plan the trip/ })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    expect(screen.getByText(/Watching only/)).toBeTruthy();
  });

  it("takes a display over, and the primary desktop has nothing to take over", async () => {
    const posts = pim({ displays: [display("a")], queue: [] });
    mount(<ComputerDialog open chat="a" onOpenChange={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Take over" }));
    await vi.waitFor(() =>
      expect(posts).toEqual([{ thread: "a", mode: "user" }]),
    );
    fireEvent.click(screen.getByRole("button", { name: /Primary desktop/ }));
    expect(screen.queryByRole("button", { name: "Take over" })).toBeNull();
  });

  it("shows only the desktop where the computer has no displays", async () => {
    pim("none");
    mount(<ComputerDialog open chat="a" onOpenChange={() => {}} />);
    await vi.waitFor(() =>
      expect(screen.queryByRole("navigation", { name: "Displays" })).toBeNull(),
    );
    expect(screen.queryByRole("button", { name: "Take over" })).toBeNull();
  });
});

describe("the chat header's computer chip", () => {
  it("says how the chat's display is doing, and nothing for a chat without one", async () => {
    pim({
      displays: [],
      queue: [display("c", { state: "queued", position: 2 })],
    });
    mount(<ComputerDisplayChip sessionId="c" />);
    expect(await screen.findByText("Computer: Queued #2")).toBeTruthy();
    cleanup();
    mount(<ComputerDisplayChip sessionId="other" />);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText(/Computer:/)).toBeNull();
  });
});

vi.mock("~/components/computer-terminal", () => ({
  ComputerTerminal: () => <div>Interactive guest PTY</div>,
}));
it("offers Terminal alongside Computer, and in Terminal has only the title and close in its header", async () => {
  pim("none");
  mount(<ComputerDialog open onOpenChange={() => {}} />);
  fireEvent.click(await screen.findByRole("button", { name: "Terminal" }));
  expect(await screen.findByText("Interactive guest PTY")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Computer" })).toBeNull();
  expect(screen.getByRole("button", { name: "Close" })).toBeTruthy();
});

it("opens a headless managed computer directly in Terminal", async () => {
  pim("none", { ...online, computer: { screen: false, desktop: false } });
  mount(<ComputerDialog open initialTerminal onOpenChange={() => {}} />);
  expect(await screen.findByText("Interactive guest PTY")).toBeTruthy();
  expect(screen.queryByRole("navigation", { name: "Displays" })).toBeNull();
});

describe("how the keyboard reaches the desktop", () => {
  const userAgent = (value: string) =>
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value,
    });
  afterEach(() => Reflect.deleteProperty(navigator, "userAgent"));

  it("offers Capture Keys, off, and ⌘→Ctrl, on for a Mac and off elsewhere, while the desktop is shown", async () => {
    userAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)");
    pim("none");
    mount(<ComputerDialog open onOpenChange={() => {}} />);
    const capture = await screen.findByRole("button", { name: "Capture Keys" });
    const cmd = screen.getByRole("button", { name: "⌘→Ctrl" });
    expect(capture.getAttribute("aria-pressed")).toBe("false");
    expect(cmd.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(capture);
    fireEvent.click(cmd);
    expect(capture.getAttribute("aria-pressed")).toBe("true");
    expect(cmd.getAttribute("aria-pressed")).toBe("false");
    cleanup();
    userAgent("Mozilla/5.0 (X11; Linux x86_64) Chrome/130");
    pim("none");
    mount(<ComputerDialog open onOpenChange={() => {}} />);
    expect(
      (await screen.findByRole("button", { name: "⌘→Ctrl" })).getAttribute(
        "aria-pressed",
      ),
    ).toBe("false");
  });

  it("offers them for the desktop only, not the terminal", async () => {
    pim("none");
    mount(<ComputerDialog open onOpenChange={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Terminal" }));
    expect(screen.queryByRole("button", { name: "Capture Keys" })).toBeNull();
    expect(screen.queryByRole("button", { name: "⌘→Ctrl" })).toBeNull();
  });
});

describe("personal Outpost coding projects folder settings", () => {
  it("shows the configured folder, saves changes to PUT /api/computer/coding-root, and surfaces validation errors", async () => {
    let currentRoot = "/Users/ada/Developer/Pim";
    const puts: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        if (input === "/api/computer") {
          return Response.json({
            state: "online",
            managed: false,
            pairedAt: 1,
            error: null,
            computer: {
              agent: "pim-computer/0.2.0",
              hostname: "studio",
              platform: "darwin",
              arch: "arm64",
              user: "ada",
              root: "/Users/ada/pim",
              codingProjectsDir: currentRoot,
              browser: null,
              screen: true,
              desktop: true,
              connectedAt: 1,
            },
          });
        }
        if (input === "/api/computer/coding-root" && init?.method === "PUT") {
          const body = JSON.parse(String(init.body)) as {
            projectsRoot: string;
          };
          puts.push(body.projectsRoot);
          if (body.projectsRoot === "/") {
            return Response.json(
              { message: "cannot be the filesystem root" },
              { status: 400 },
            );
          }
          currentRoot = body.projectsRoot;
          return Response.json({
            projectsRoot: currentRoot,
            defaultProjectsRoot: "/Users/ada/Developer/Pim",
            stateDir: "/Users/ada/.pim/coding-workspaces",
          });
        }
        return Response.json({});
      }),
    );

    mount(<ComputerSection />);
    const input = (await screen.findByLabelText(
      "Coding projects folder",
    )) as HTMLInputElement;
    expect(input.value).toBe("/Users/ada/Developer/Pim");

    fireEvent.change(input, { target: { value: "/Users/ada/Code/Pim" } });
    fireEvent.click(screen.getByRole("button", { name: "Save folder" }));
    await vi.waitFor(() => expect(puts).toEqual(["/Users/ada/Code/Pim"]));
    expect(
      (screen.getByRole("button", { name: "Save folder" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    fireEvent.change(input, { target: { value: "/" } });
    fireEvent.click(screen.getByRole("button", { name: "Save folder" }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "cannot be the filesystem root",
    );
  });
});
