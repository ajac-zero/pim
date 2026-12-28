// @vitest-environment happy-dom
import type { EntryRecord } from "@earendil-works/pi-durable";
import { HARNESS_DISCLOSURES } from "@pim/shared/harnesses";
import {
  focusManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatsPanel } from "~/components/app-sidebar";
import { WithChatTabs } from "~/components/chat/tabs";
import {
  CodingApiProvider,
  CodingConnectionsSection,
  CodingPage,
  CodingThreadPage,
  SIGN_IN_POLL_MS,
} from "~/components/coding";
import {
  CodingSubthreadRow,
  useCodingByChat,
} from "~/components/coding-subthread-row";
import type {
  CodingApi,
  CodingEnvironment,
  CodingRepoSettings,
  CodingStreamMessage,
  CodingThreadSummary,
  CodingThreadView,
  GiteaStatus,
  HarnessLoginStatus,
  HarnessSignIn,
  TranscriptMessage,
} from "~/lib/coding";
import { startProblems } from "~/lib/coding";
import {
  type Account,
  ApiError,
  type ModelSettings,
  type Session,
} from "~/lib/pim-api";
import {
  accountQuery,
  agentsQuery,
  approvalsQuery,
  modelQuery,
  sessionsQuery,
} from "~/lib/queries";
import { pinTab, pruneTabs } from "~/lib/tabs";
import { resetThemes } from "~/lib/themes";

// Code blocks load the color themes; with no server here, they get an empty list.
beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ default: "pim", themes: [] })),
  );
});

afterEach(() => {
  cleanup();
  resetThemes();
  vi.unstubAllGlobals();
});

/** One opening of the live stream, which the test feeds and closes. */
class Connection {
  readonly #queue: CodingStreamMessage[] = [];
  #wake: (() => void) | null = null;
  #closed = false;
  send(message: CodingStreamMessage) {
    this.#queue.push(message);
    this.#wake?.();
  }
  close() {
    this.#closed = true;
    this.#wake?.();
  }
  async *read(signal: AbortSignal): AsyncGenerator<CodingStreamMessage> {
    for (;;) {
      const next = this.#queue.shift();
      if (next) {
        yield next;
        continue;
      }
      if (this.#closed || signal.aborted) return;
      await new Promise<void>((resolve) => {
        this.#wake = resolve;
        signal.addEventListener("abort", () => resolve());
      });
      this.#wake = null;
    }
  }
}

const noEnvironment: CodingEnvironment = {
  state: "none",
  key: null,
  source: null,
  builtAt: null,
  restoredFromKey: null,
  provisionMs: null,
  restoreMs: null,
  setupMs: null,
  snapshotMs: null,
  snapshotBytes: null,
  snapshotKept: null,
  readyFrom: null,
  preparedAt: null,
  rebuildRequested: false,
  toolchains: [],
  dependencies: [],
  testCommands: [],
  notes: [],
  services: [],
  cachePaths: [],
};

const view = (overrides: Partial<CodingThreadView> = {}): CodingThreadView => ({
  id: "t1",
  threadId: "t1",
  url: "/coding/t1",
  task: "Fix the flaky date test",
  status: "idle",
  state: "idle",
  stateReason: null,
  stateDetail: null,
  repo: {
    url: "https://github.com/acme/widgets",
    ref: "main",
    branch: "fix-date-test-t1",
    baseSha: "abc",
  },
  profile: { providerId: "p", model: "m" },
  harness: "pi",
  workspaceProvider: "manager",
  provider: "manager",
  pool: "manager",
  placementReason: "priority",
  placement: {
    kind: "priority",
    pool: "manager",
    provider: "manager",
    priority: 1,
    skipped: [],
  },
  slot: "held",
  queue: null,
  budgetUsd: 3,
  spentUsd: 0.42,
  currentOperation: null,
  inbox: 0,
  checkpoint: null,
  createdBy: { type: "person" },
  parentThread: null,
  environment: noEnvironment,
  createdAt: Date.UTC(2026, 10, 9, 10),
  updatedAt: Date.UTC(2026, 10, 9, 10),
  ...overrides,
  ...(overrides.state ? { status: overrides.state } : {}),
});

const notConnected = (): HarnessLoginStatus => ({
  harness: "claude-code",
  connected: false,
  updatedAt: null,
  byteLength: null,
});

const SIGN_IN_URL = "https://claude.ai/oauth/authorize?code=true&state=s";

const signIn = (state: HarnessSignIn["state"]): HarnessSignIn => ({
  harness: "claude-code",
  state,
  url: state === "waiting_code" ? SIGN_IN_URL : null,
  userCode: null,
  error: null,
});

const DEVICE_URL = "https://auth.openai.com/codex/device";

/** Codex's device-code sign-in, as the API says it. */
const deviceSignIn = (state: HarnessSignIn["state"]): HarnessSignIn => ({
  harness: "codex",
  state,
  url: state === "waiting_code" ? DEVICE_URL : null,
  userCode: state === "waiting_code" ? "K7QM-4XT9P" : null,
  error: null,
});

/** A fake of the API: every route answers from what the test sets, and every live stream is a `Connection`. */
function fakeApi(thread = view(), messages: TranscriptMessage[] = []) {
  const connections: Connection[] = [];
  const api = {
    list: vi.fn<CodingApi["list"]>(async () => ({
      threads: [] as CodingThreadSummary[],
    })),
    start: vi.fn<CodingApi["start"]>(async () => view({ id: "t2" })),
    thread: vi.fn<CodingApi["thread"]>(async () => thread),
    transcript: vi.fn<CodingApi["transcript"]>(async () => ({ messages })),
    steer: vi.fn<CodingApi["steer"]>(async () => thread),
    abort: vi.fn<CodingApi["abort"]>(async () =>
      view({ state: "idle", stateReason: "aborted" }),
    ),
    continue: vi.fn<CodingApi["continue"]>(async () =>
      view({ state: "running" }),
    ),
    cancel: vi.fn<CodingApi["cancel"]>(async () =>
      view({ state: "idle", stateReason: "cancelled" }),
    ),
    seen: vi.fn<CodingApi["seen"]>(async () => ({ seen: true as const })),
    archive: vi.fn<CodingApi["archive"]>(async () =>
      view({ state: "archived" }),
    ),
    push: vi.fn<CodingApi["push"]>(async () => ({
      approval: "a1",
      status: "pending" as const,
      branch: thread.repo.branch,
      head: "def",
      bytes: 100,
      summary: "",
    })),
    rebuildEnvironment: vi.fn<CodingApi["rebuildEnvironment"]>(async () => ({
      ...thread.environment,
      state: "building" as const,
    })),
    repoSettings: vi.fn<CodingApi["repoSettings"]>(
      async (): Promise<CodingRepoSettings> => ({
        repo: "acme/widgets",
        setupScript: null,
        updatedAt: null,
      }),
    ),
    setRepoSettings: vi.fn<CodingApi["setRepoSettings"]>(
      async (_url, setupScript): Promise<CodingRepoSettings> => ({
        repo: "acme/widgets",
        setupScript,
        updatedAt: 1,
      }),
    ),
    events: vi.fn<CodingApi["events"]>((_id, signal) => {
      const connection = new Connection();
      connections.push(connection);
      return connection.read(signal);
    }),
    gitea: {
      status: vi.fn<CodingApi["gitea"]["status"]>(async () => ({
        configured: true,
        connected: false,
        login: null,
        needsReconnect: false,
      })),
      disconnect: vi.fn<CodingApi["gitea"]["disconnect"]>(async () => ({
        configured: true,
        connected: false,
        login: null,
        needsReconnect: false,
      })),
    },
    vault: {
      status: vi.fn<CodingApi["vault"]["status"]>(async () => notConnected()),
      disconnect: vi.fn<CodingApi["vault"]["disconnect"]>(async () =>
        notConnected(),
      ),
      signIn: vi.fn<CodingApi["vault"]["signIn"]>(async () =>
        signIn("waiting_code"),
      ),
      signInStatus: vi.fn<CodingApi["vault"]["signInStatus"]>(async () =>
        signIn("waiting_code"),
      ),
      sendCode: vi.fn<CodingApi["vault"]["sendCode"]>(async () =>
        signIn("connected"),
      ),
      cancelSignIn: vi.fn<CodingApi["vault"]["cancelSignIn"]>(async () =>
        signIn("none"),
      ),
      saveApiKey: vi.fn<CodingApi["vault"]["saveApiKey"]>(async (harness) => ({
        harness,
        connected: true,
        updatedAt: 1,
        byteLength: null,
      })),
      refreshQuota: vi.fn<CodingApi["vault"]["refreshQuota"]>(
        async (harness) => ({ harness, quota: null }),
      ),
    },
  } satisfies CodingApi;
  return { api, connections };
}

const model = { provider: "test", id: "model", name: "Model", images: false };
const modelSettings: ModelSettings = {
  model,
  default: model,
  choices: [model],
  workersAi: false,
  utility: { model: null, default: null, choices: [] },
  compaction: { model: null, default: null, choices: [] },
  chatgpt: { connected: false, email: null, error: null },
  providers: [],
};

/** Choose the space's one model in the start form's menu, as a person does. */
const chooseModel = async () =>
  fireEvent.change(await screen.findByRole("combobox", { name: /Model/ }), {
    target: { value: JSON.stringify([model.provider, model.id]) },
  });

/** Type the model a harness other than Pi is started on. */
const typeModel = (value: string) =>
  fireEvent.change(screen.getByRole("textbox", { name: /Model/ }), {
    target: { value },
  });

function renderWith(
  api: CodingApi,
  page: () => ReactNode,
  at = "/",
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  }),
) {
  // A push asks for an approval; the approvals Pim has are none here.
  client.setQueryData(approvalsQuery().queryKey, []);
  // The steer form's composer reads the model and the agents for its model menu.
  client.setQueryData(agentsQuery().queryKey, []);
  client.setQueryData(modelQuery().queryKey, modelSettings);
  const root = createRootRoute({ component: page });
  const router = createRouter({
    routeTree: root.addChildren(
      ["/coding", "/coding/$threadId", "/chat/$sessionId"].map((path) =>
        createRoute({ getParentRoute: () => root, path }),
      ),
    ),
    history: createMemoryHistory({ initialEntries: [at] }),
  });
  render(
    <QueryClientProvider client={client}>
      <CodingApiProvider api={api}>
        <RouterProvider router={router} />
      </CodingApiProvider>
    </QueryClientProvider>,
  );
  return router;
}

const threadPage = (api: CodingApi) =>
  renderWith(api, () => <CodingThreadPage id="t1" />);

const summary = (
  overrides: Partial<CodingThreadSummary> = {},
): CodingThreadSummary => ({
  id: "t1",
  url: "/coding/t1",
  repo: "https://github.com/acme/widgets",
  ref: "main",
  branch: "fix-date-test-t1",
  task: "Fix the flaky date test",
  state: "idle",
  stateReason: null,
  queue: null,
  createdBy: { type: "person" },
  parent: null,
  chat: null,
  harness: "pi",
  spentUsd: 0.42,
  budgetUsd: 3,
  createdAt: Date.UTC(2026, 10, 9, 10),
  updatedAt: Date.UTC(2026, 10, 9, 10),
  lastTurnEndedAt: null,
  lastSeenAt: null,
  ...overrides,
});

describe("pinned chats on a thread's page", () => {
  it("stay as tabs above the thread, and unpin from there", async () => {
    pruneTabs(new Set());
    pinTab("travel");
    pinTab("work");
    const { api } = fakeApi();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    client.setQueryData(sessionsQuery().queryKey, [
      { id: "travel", title: "Travel" },
      { id: "work", title: "Work" },
    ] as never);
    renderWith(
      api,
      () => (
        <WithChatTabs>
          <CodingThreadPage id="t1" />
        </WithChatTabs>
      ),
      "/",
      client,
    );
    const nav = await screen.findByRole("navigation", { name: "Open chats" });
    expect(
      within(nav)
        .getAllByRole("link")
        .map((link) => link.getAttribute("href")),
    ).toEqual(["/chat/travel", "/chat/work"]);
    expect(within(nav).queryByRole("link", { current: "page" })).toBeNull();
    await screen.findByText("fix-date-test-t1");
    fireEvent.click(within(nav).getAllByRole("button")[0] as HTMLElement);
    await waitFor(() =>
      expect(within(nav).getAllByRole("link")).toHaveLength(1),
    );
    pruneTabs(new Set());
  });
});

describe("the list", () => {
  it("shows each thread's repository, branch, state, place in the queue, spend and link", async () => {
    const { api } = fakeApi();
    api.list.mockResolvedValue({
      threads: [
        summary({
          id: "t2",
          repo: "https://github.com/acme/gadgets",
          branch: "gadgets-t2",
          state: "queued",
          queue: { position: 2, reason: "slots_full" },
          spentUsd: 0,
          budgetUsd: 5,
        }),
        summary(),
      ],
    });
    renderWith(api, CodingPage);
    const rows = await screen.findAllByRole("link", { name: /acme\// });
    expect(rows.map((row) => row.getAttribute("href"))).toEqual([
      "/coding/t2",
      "/coding/t1",
    ]);
    const queued = within(rows[0] as HTMLElement);
    expect(queued.getByText("acme/gadgets")).toBeTruthy();
    expect(queued.getByText("gadgets-t2")).toBeTruthy();
    expect(queued.getByText("Queued")).toBeTruthy();
    expect(queued.getByText("#2 in the queue")).toBeTruthy();
    expect(queued.getByText("$0.00 of $5.00")).toBeTruthy();
    const idle = within(rows[1] as HTMLElement);
    expect(idle.getByText("Idle")).toBeTruthy();
    expect(idle.queryByText(/in the queue/)).toBeNull();
    expect(idle.getByText("$0.42 of $3.00")).toBeTruthy();
  });

  it("says when there are none", async () => {
    const { api } = fakeApi();
    renderWith(api, CodingPage);
    expect(await screen.findByText("No coding threads yet")).toBeTruthy();
  });
});

describe("the start form", () => {
  const field = (name: RegExp) =>
    screen.getByRole("textbox", { name }) as HTMLInputElement;

  it("says what's missing or wrong and sends nothing until it's right", async () => {
    const { api } = fakeApi();
    renderWith(api, CodingPage);
    const start = await screen.findByRole("button", { name: "Start" });
    fireEvent.click(start);
    expect(screen.getByText("Enter the repository's address.")).toBeTruthy();
    expect(screen.getByText("Say what the thread should do.")).toBeTruthy();
    // No model is chosen for the person: the form waits for one.
    expect(
      screen.getByText("Choose the model the thread runs on."),
    ).toBeTruthy();
    expect(field(/Repository/).getAttribute("aria-invalid")).toBe("true");

    fireEvent.change(field(/Repository/), {
      target: { value: "http://github.com/acme/widgets" },
    });
    fireEvent.change(field(/Task/), { target: { value: "Fix it" } });
    fireEvent.change(field(/Budget/), { target: { value: "0" } });
    fireEvent.click(start);
    expect(screen.getByText(/Use a GitHub or Gitea address/)).toBeTruthy();
    expect(screen.getByText("Enter an amount above zero.")).toBeTruthy();
    expect(screen.queryByText("Say what the thread should do.")).toBeNull();
    expect(api.start).not.toHaveBeenCalled();
  });

  it("offers no model until one is chosen, and sends nothing without it", async () => {
    const { api } = fakeApi();
    renderWith(api, CodingPage);
    const menu = (await screen.findByRole("combobox", {
      name: /Model/,
    })) as HTMLSelectElement;
    // Nothing is selected for the person, and the empty choice can't be picked again.
    expect(menu.value).toBe("");
    const empty = within(menu).getByRole("option", {
      name: "Choose a model",
    }) as HTMLOptionElement;
    expect(empty.disabled).toBe(true);
    expect(
      within(menu)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["Choose a model", "Model"]);
    fireEvent.change(field(/Repository/), {
      target: { value: "https://github.com/acme/widgets" },
    });
    fireEvent.change(field(/Task/), { target: { value: "Fix it" } });
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    expect(
      screen.getByText("Choose the model the thread runs on."),
    ).toBeTruthy();
    expect(menu.getAttribute("aria-invalid")).toBe("true");
    expect(api.start).not.toHaveBeenCalled();
    await chooseModel();
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(api.start).toHaveBeenCalledTimes(1));
  });

  it("starts the thread with what was given and opens its page", async () => {
    const { api } = fakeApi();
    const router = renderWith(api, CodingPage, "/coding");
    fireEvent.change(
      await screen.findByRole("textbox", { name: /Repository/ }),
      {
        target: { value: "https://github.com/acme/widgets" },
      },
    );
    fireEvent.change(field(/Task/), { target: { value: " Fix it " } });
    fireEvent.change(field(/Budget/), { target: { value: "5" } });
    await chooseModel();
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(api.start).toHaveBeenCalledTimes(1));
    expect(api.start.mock.calls[0]).toEqual([
      {
        repo: "https://github.com/acme/widgets",
        task: "Fix it",
        budgetUsd: 5,
        profile: { providerId: "test", model: "model" },
        operationId: expect.any(String),
      },
    ]);
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/coding/t2"),
    );
  });

  it("says when no grant covers the repository", async () => {
    const { api } = fakeApi();
    api.start.mockRejectedValue(
      new ApiError(403, "Not allowed", { code: "forbidden" }),
    );
    renderWith(api, CodingPage);
    fireEvent.change(
      await screen.findByRole("textbox", { name: /Repository/ }),
      {
        target: { value: "https://github.com/acme/secret" },
      },
    );
    fireEvent.change(field(/Task/), { target: { value: "Fix it" } });
    await chooseModel();
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "No coding grant covers that repository. Ask an admin for access.",
    );
  });
});

const entry = (id: string, message: unknown) =>
  ({
    id,
    conversationId: "c",
    kind: "pi.message",
    model: [message],
  }) as unknown as EntryRecord;
const userEntry = (id: string, text: string) =>
  entry(id, { role: "user", content: text, timestamp: 1 });
const assistantEntry = (id: string, content: unknown[]) =>
  entry(id, {
    role: "assistant",
    content,
    stopReason: "stop",
    timestamp: 2,
    usage: {},
  });
const snapshot = (entries: EntryRecord[]): CodingStreamMessage =>
  ({
    type: "snapshot",
    entries,
    tools: [],
    inbox: [],
  }) as unknown as CodingStreamMessage;

describe("a thread's page", () => {
  it("shows a queued thread's place and why it waits, and cancels it", async () => {
    const { api } = fakeApi(
      view({
        state: "queued",
        slot: "queued",
        queue: { position: 2, reason: "slots_full" },
      }),
    );
    threadPage(api);
    expect(await screen.findByText("Queued, position 2")).toBeTruthy();
    expect(
      screen.getByText(/Every workspace slot of your space is in use/),
    ).toBeTruthy();
    // Nothing to push before it starts.
    expect(screen.queryByRole("button", { name: "Push" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(api.cancel).toHaveBeenCalledWith("t1"));
    expect(
      await screen.findByText("Cancelled before it started."),
    ).toBeTruthy();
  });

  it("words the other queue reasons plainly", async () => {
    const { api } = fakeApi(
      view({
        state: "queued",
        queue: {
          position: 1,
          reason: "low_disk",
          detail: "9% of the disk free",
        },
      }),
    );
    threadPage(api);
    expect(
      await screen.findByText(/low on disk space.*\(9% of the disk free\)/),
    ).toBeTruthy();
  });

  it("steers a running thread from the message box, whose one Stop button aborts it", async () => {
    const { api } = fakeApi(view({ state: "running", currentOperation: "op" }));
    threadPage(api);
    const steer = await screen.findByPlaceholderText(/^Steer the coding agent/);
    expect(screen.queryByRole("checkbox")).toBeNull();
    // Stop is only in the message box, not the header.
    const stops = screen.getAllByRole("button", { name: "Stop generating" });
    expect(stops).toHaveLength(1);
    expect(
      within(screen.getByRole("banner")).queryByRole("button", {
        name: "Stop",
      }),
    ).toBeNull();

    fireEvent.change(steer, { target: { value: "Only touch src/date.ts" } });
    expect(
      screen.queryByRole("button", { name: "Stop generating" }),
    ).toBeNull();
    fireEvent.keyDown(steer, { key: "Enter" });
    await waitFor(() => expect(api.steer).toHaveBeenCalledTimes(1));
    expect(api.steer.mock.calls[0]).toEqual([
      "t1",
      { text: "Only touch src/date.ts", operationId: expect.any(String) },
    ]);
    await waitFor(() => expect((steer as HTMLTextAreaElement).value).toBe(""));

    fireEvent.click(screen.getByRole("button", { name: "Stop generating" }));
    await waitFor(() => expect(api.abort).toHaveBeenCalledWith("t1"));
  });

  it("allows steering Amp HTTP threads and offers Stop", async () => {
    const { api } = fakeApi(
      view({
        harness: "amp",
        provider: "amp-http",
        providerKind: "agent-hosted",
        state: "running",
        currentOperation: "op",
        orb: { url: "https://ampcode.com/threads/T-http" },
      }),
    );
    threadPage(api);
    expect(
      await screen.findByPlaceholderText(/^Steer the coding agent/),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Stop generating" }),
    ).toBeTruthy();
  });

  it("asks what to do next in an idle thread, with no Stop", async () => {
    const { api } = fakeApi();
    threadPage(api);
    expect(
      await screen.findByPlaceholderText(
        "Tell the coding agent what to do next…",
      ),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Stop generating" }),
    ).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  describe("an agent's reply with images and suggested replies", () => {
    const OWN = "/api/images/3f1beb2b-bded-4fda-96cc-1af7192f24b6";
    const REPLY = [
      `![Light](${OWN}) ![Dark](/api/images/9a1beb2b-bded-4fda-96cc-1af7192f24b7)`,
      "![Evil](https://evil.example/pixel.png) ![Rel](//evil.example/p.png) ![Api](/api/export) ![Data](data:image/png;base64,AAAA)",
      "",
      "<suggested-replies>",
      "**Push the branch** and open a PR",
      "Make CUDA qualifiers highlight in previews too",
      "</suggested-replies>",
    ].join("\n");
    const said = (text: string): TranscriptMessage[] => [
      {
        id: "1",
        role: "user",
        parts: [{ type: "text", text: "Go" }],
        timestamp: 1,
      },
      {
        id: "2",
        role: "assistant",
        parts: [{ type: "text", text }],
        timestamp: 2,
      },
    ];

    it("shows a mirrored video attachment as a video with controls", async () => {
      const mp4 = "/api/images/3f1beb2b-bded-4fda-96cc-1af7192f24b6.mp4";
      const { api } = fakeApi(view(), said(`![Robot wave video](${mp4})`));
      threadPage(api);
      const list = await screen.findByRole("list", { name: "Conversation" });
      await waitFor(() => expect(list.querySelector("video")).not.toBeNull());
      const video = list.querySelector("video");
      expect(video?.getAttribute("src")).toBe(mp4);
      expect(video?.hasAttribute("controls")).toBe(true);
      expect(list.textContent).not.toContain("Image blocked");
    });

    it("shows only Pim's own images, no tag, and the suggestions as buttons that steer", async () => {
      const { api } = fakeApi(view(), said(REPLY));
      threadPage(api);
      const first = await screen.findByRole("button", {
        name: "Push the branch and open a PR",
      });
      expect(first.querySelector("strong")?.textContent).toBe(
        "Push the branch",
      );
      expect(
        screen.getByRole("button", {
          name: "Make CUDA qualifiers highlight in previews too",
        }),
      ).toBeTruthy();
      const list = screen.getByRole("list", { name: "Conversation" });
      expect(
        [...list.querySelectorAll("img")].map((img) => img.getAttribute("src")),
      ).toEqual([OWN, "/api/images/9a1beb2b-bded-4fda-96cc-1af7192f24b7"]);
      expect(list.textContent).not.toContain("suggested-replies");
      expect(list.textContent).not.toContain("Image blocked: Light");
      expect(list.textContent).toContain("[Image blocked: Evil]");

      fireEvent.click(first);
      await waitFor(() => expect(api.steer).toHaveBeenCalledTimes(1));
      expect(api.steer.mock.calls[0]).toEqual([
        "t1",
        {
          text: "Push the branch and open a PR",
          operationId: expect.any(String),
        },
      ]);
    });

    it("fills the message box instead of sending when ⌘ or Ctrl is held", async () => {
      const { api } = fakeApi(view(), said(REPLY));
      threadPage(api);
      const second = await screen.findByRole("button", {
        name: "Make CUDA qualifiers highlight in previews too",
      });
      fireEvent.click(second, { metaKey: true });
      const box = await screen.findByPlaceholderText(
        "Tell the coding agent what to do next…",
      );
      await waitFor(() =>
        expect((box as HTMLTextAreaElement).value).toBe(
          "Make CUDA qualifiers highlight in previews too",
        ),
      );
      expect(api.steer).not.toHaveBeenCalled();
    });

    it("hides them while the thread runs, after a newer steer, and in an archived thread, still without the tag", async () => {
      for (const [thread, messages] of [
        [view({ state: "running", currentOperation: "op" }), said(REPLY)],
        [
          view(),
          [
            ...said(REPLY),
            {
              id: "3",
              role: "user" as const,
              parts: [{ type: "text" as const, text: "Push it" }],
              timestamp: 3,
            },
          ],
        ],
        [view({ state: "archived" }), said(REPLY)],
      ] as const) {
        const { api } = fakeApi(thread, [...messages]);
        threadPage(api);
        const list = await screen.findByRole("list", { name: "Conversation" });
        await waitFor(() =>
          expect(list.querySelectorAll("img").length).toBe(2),
        );
        expect(
          screen.queryByRole("button", { name: /Push the branch/ }),
        ).toBeNull();
        expect(list.textContent).not.toContain("suggested-replies");
        cleanup();
      }
    });
  });

  it("says a failed thread has no workspace backend and who must set one up", async () => {
    const { api } = fakeApi(
      view({
        state: "failed",
        stateReason: "no_backend",
        stateDetail: "Set PIM_CODING_MANAGER_URL and PIM_CODING_MANAGER_TOKEN.",
      }),
    );
    threadPage(api);
    expect(
      await screen.findByText(/has no workspace backend set up/),
    ).toBeTruthy();
    expect(screen.getByText(/The Pim's owner must set one up/)).toBeTruthy();
    expect(screen.getByText(/PIM_CODING_MANAGER_URL/)).toBeTruthy();
    expect(screen.getByText("Failed")).toBeTruthy();
    // Steering a failed thread does nothing; continuing it does.
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() =>
      expect(api.continue).toHaveBeenCalledWith("t1", {
        operationId: expect.any(String),
      }),
    );
  });

  it.each([
    "Codex usage limit reached: quota exhausted; resets tomorrow",
    "Provider outage: HTTP 503",
  ])("shows the failure and a visible Continue button: %s", async (detail) => {
    const { api } = fakeApi(
      view({
        harness: "codex",
        state: "failed",
        stateReason: "error",
        stateDetail: detail,
      }),
    );
    threadPage(api);
    expect(await screen.findByText(detail)).toBeTruthy();
    const button = screen.getByRole("button", { name: "Continue" });
    expect(button.textContent).toContain("Continue");
    fireEvent.click(button);
    await waitFor(() =>
      expect(api.continue).toHaveBeenCalledWith("t1", {
        operationId: expect.any(String),
      }),
    );
    expect(api.start).not.toHaveBeenCalled();
  });

  it("shows a budget stop in the transcript and continues with a bigger budget", async () => {
    const { api } = fakeApi(
      view({
        state: "failed",
        stateReason: "budget",
        spentUsd: 3,
        budgetUsd: 3,
      }),
      [
        {
          id: "1",
          role: "user",
          parts: [{ type: "text", text: "Fix it" }],
          timestamp: 1,
        },
        {
          id: "9",
          role: "notice",
          parts: [
            {
              type: "text",
              text: "Stopped: the thread spent $3.00 of its $3 budget.",
            },
          ],
          timestamp: 0,
        },
      ],
    );
    threadPage(api);
    expect(
      await screen.findByText(
        /Stopped at its budget: it spent \$3\.00 of \$3\.00/,
      ),
    ).toBeTruthy();
    const notice = await screen.findByText(
      "Stopped: the thread spent $3.00 of its $3 budget.",
    );
    expect(notice.getAttribute("data-kind")).toBe("notice");

    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(api.continue).not.toHaveBeenCalled();
    const budget = screen.getByRole("textbox", { name: /New budget/ });
    expect((budget as HTMLInputElement).value).toBe("6");
    fireEvent.change(budget, { target: { value: "2" } });
    expect(
      screen.getByText("Enter more than it has spent already."),
    ).toBeTruthy();
    fireEvent.change(budget, { target: { value: "10" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() =>
      expect(api.continue).toHaveBeenCalledWith("t1", {
        budgetUsd: 10,
        operationId: expect.any(String),
      }),
    );
  });

  it("says plainly, not as an error, that pushing needs the GitHub App", async () => {
    const { api } = fakeApi(
      view({
        checkpoint: {
          seq: 1,
          sha: "def",
          message: "Fix",
          operationId: null,
          createdAt: 1,
        },
      }),
    );
    api.push.mockRejectedValue(
      new ApiError(
        409,
        "GitHub App not configured: ask the Pim owner to set it up",
        {
          code: "github_app_not_configured",
        },
      ),
    );
    threadPage(api);
    const push = await screen.findByRole("button", { name: "Push" });
    fireEvent.click(push);
    await waitFor(() => expect(api.push).toHaveBeenCalledWith("t1"));
    const status = await screen.findByText(/GitHub App not configured/);
    expect(status.getAttribute("role")).toBe("status");
    expect(screen.queryByRole("alert")).toBeNull();
    expect((push as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows a push waiting for approval", async () => {
    const { api } = fakeApi(
      view({
        checkpoint: {
          seq: 1,
          sha: "def",
          message: "Fix",
          operationId: null,
          createdAt: 1,
        },
      }),
    );
    threadPage(api);
    fireEvent.click(await screen.findByRole("button", { name: "Push" }));
    expect(
      await screen.findByText("Push fix-date-test-t1 to GitHub"),
    ).toBeTruthy();
    expect(screen.getByText("Waiting for approval")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy();
  });

  it("archives only once confirmed, and an archived thread can only be read", async () => {
    const { api } = fakeApi();
    threadPage(api);
    fireEvent.click(await screen.findByRole("button", { name: "Archive" }));
    expect(api.archive).not.toHaveBeenCalled();
    const confirm = screen.getByRole("group");
    fireEvent.click(within(confirm).getByRole("button", { name: "Archive" }));
    await waitFor(() => expect(api.archive).toHaveBeenCalledWith("t1"));
    expect(
      await screen.findByText(/Archived: its workspace was deleted/),
    ).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "Archive" })).toBeNull();
  });

  it("an archived outpost thread whose files remain can discard its workspace", async () => {
    const { api } = fakeApi(
      view({
        state: "archived",
        workspaceProvider: "outpost:ada:pc1",
        workspacePresent: true,
      }),
    );
    threadPage(api);
    fireEvent.click(
      await screen.findByRole("button", { name: "Discard workspace" }),
    );
    expect(api.archive).not.toHaveBeenCalled();
    const confirm = screen.getByRole("group");
    fireEvent.click(
      within(confirm).getByRole("button", { name: "Discard workspace" }),
    );
    await waitFor(() =>
      expect(api.archive).toHaveBeenCalledWith("t1", {
        discardUnsaved: true,
      }),
    );
  });

  it("shows an Amp thread's tool steps, its own tool names and failures included, and a call still running without a result", async () => {
    // As the server maps an Amp thread: the call on the assistant's message, each result a message of its own, no empty user message for them.
    const { api } = fakeApi(view({ harness: "amp" }), [
      {
        id: "1",
        role: "user",
        parts: [{ type: "text", text: "Fix the parser" }],
        timestamp: 1,
      },
      {
        id: "2",
        role: "assistant",
        parts: [
          { type: "text", text: "Reading it." },
          {
            type: "tool-call",
            id: "toolu_1",
            name: "Read",
            arguments: { path: "src/parser.ts" },
          },
          {
            type: "tool-call",
            id: "toolu_2",
            name: "edit_file",
            arguments: { path: "src/parser.ts", old_str: "a", new_str: "b" },
          },
          {
            type: "tool-call",
            id: "toolu_3",
            name: "mcp__linear__create_issue",
            arguments: { odd: [1, { x: 2 }] },
          },
          {
            type: "tool-call",
            id: "toolu_4",
            name: "Bash",
            arguments: { cmd: "sleep 9" },
          },
        ],
        timestamp: 2,
      },
      {
        id: "3:toolu_1",
        role: "tool",
        parts: [
          {
            type: "tool-result",
            id: "toolu_1",
            name: "Read",
            content: [{ type: "text", text: "export const parse = 1;" }],
            error: false,
          },
        ],
        timestamp: 3,
      },
      {
        id: "3:toolu_2",
        role: "tool",
        parts: [
          {
            type: "tool-result",
            id: "toolu_2",
            name: "edit_file",
            content: [{ type: "text", text: "old_str not found" }],
            error: true,
          },
        ],
        timestamp: 3,
      },
      {
        id: "3:toolu_3",
        role: "tool",
        parts: [
          {
            type: "tool-result",
            id: "toolu_3",
            name: "mcp__linear__create_issue",
            content: [{ type: "text", text: '{"id":"LIN-1"}' }],
            error: false,
          },
        ],
        timestamp: 3,
      },
    ]);
    threadPage(api);
    await waitFor(() =>
      expect(
        document.querySelectorAll("details[data-kind='tool']"),
      ).toHaveLength(4),
    );
    const steps = [
      ...document.querySelectorAll<HTMLDetailsElement>(
        "details[data-kind='tool']",
      ),
    ];
    // Each call shows its input, and its result when it has one.
    expect(steps[0]?.textContent).toContain("src/parser.ts");
    expect(steps[0]?.textContent).toContain("export const parse = 1;");
    expect(steps[1]?.textContent).toContain("Failed");
    expect(steps[1]?.textContent).toContain("old_str not found");
    // A tool Pim has no word for is still a step, named after the tool, with its input as JSON.
    expect(steps[2]?.querySelector("summary")?.textContent).toContain(
      "mcp  linear  create issue",
    );
    expect(steps[2]?.querySelector("pre")?.textContent).toContain('"x": 2');
    // A call with no result yet says so; the person's task is the only user message shown.
    expect(steps[3]?.querySelector("summary")?.textContent).toContain(
      "No result",
    );
    expect(screen.getAllByText("Fix the parser")).toHaveLength(1);
  });

  it("folds tool calls by default and shows test runs apart", async () => {
    const { api } = fakeApi(view(), [
      {
        id: "1",
        role: "user",
        parts: [{ type: "text", text: "Fix it" }],
        timestamp: 1,
      },
      {
        id: "2",
        role: "assistant",
        parts: [
          {
            type: "tool-call",
            id: "c1",
            name: "bash",
            arguments: { command: "ls src" },
          },
          {
            type: "tool-call",
            id: "c2",
            name: "test",
            arguments: { command: "pnpm test" },
          },
        ],
        timestamp: 2,
      },
      {
        id: "3",
        role: "tool",
        parts: [
          {
            type: "tool-result",
            id: "c1",
            name: "bash",
            content: [{ type: "text", text: "date.ts" }],
            error: false,
          },
        ],
        timestamp: 3,
      },
      {
        id: "4",
        role: "tool",
        parts: [
          {
            type: "tool-result",
            id: "c2",
            name: "test",
            content: [{ type: "text", text: "1 failed, 12 passed" }],
            error: true,
          },
        ],
        timestamp: 4,
      },
    ]);
    threadPage(api);
    await waitFor(() =>
      expect(document.querySelector("details[data-kind='tool']")).toBeTruthy(),
    );
    const bash = document.querySelector<HTMLDetailsElement>(
      "details[data-kind='tool']",
    );
    expect(bash?.getAttribute("data-kind")).toBe("tool");
    // Tool calls are steps of the chat's step list.
    expect(bash?.closest("ol > li")).toBeTruthy();
    expect(bash?.open).toBe(false);
    // The folded row has the label and status only; the command is in the body.
    expect(bash?.querySelector("summary")?.textContent).not.toContain("ls src");
    expect(bash?.querySelector("pre")?.textContent).toContain("ls src");
    const test = document.querySelector<HTMLDetailsElement>(
      "details[data-kind='test']",
    );
    expect(test?.getAttribute("data-kind")).toBe("test");
    expect(test?.open).toBe(false);
    expect(test?.querySelector("summary")?.textContent).not.toContain(
      "pnpm test",
    );
    // A test's outcome shows on its folded row.
    expect(
      within(test as HTMLElement).getAllByText("1 failed, 12 passed")[0],
    ).toBeTruthy();
  });

  it("shows what the agent reasoned, folded to a line, from the transcript and as it arrives live", async () => {
    const { api, connections } = fakeApi(view({ state: "running" }), [
      {
        id: "1",
        role: "user",
        parts: [{ type: "text", text: "Fix it" }],
        timestamp: 1,
      },
      {
        id: "2",
        role: "assistant",
        parts: [
          { type: "thinking", text: "The failing test reads the clock." },
          { type: "text", text: "Found the cause." },
        ],
        timestamp: 2,
      },
    ]);
    threadPage(api);
    expect(await screen.findByText("Found the cause.")).toBeTruthy();
    // Folded to one line, opening to what the agent reasoned, before what it said.
    const row = document.querySelector("li[data-kind=thinking]") as HTMLElement;
    expect(row).toBeTruthy();
    expect(within(row).getByText("Thought")).toBeTruthy();
    const details = row.querySelector("details") as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(details.textContent).toContain("The failing test reads the clock.");
    fireEvent.click(within(row).getByText("Thought"));
    expect(
      within(row).getByText("The failing test reads the clock."),
    ).toBeTruthy();
    expect(
      row.compareDocumentPosition(
        screen.getByText("Found the cause.").closest("li") as HTMLElement,
      ) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // What the stream appends has its reasoning too, with a heading for its line.
    await waitFor(() => expect(connections).toHaveLength(1));
    (connections[0] as Connection).send({
      type: "events",
      events: [
        {
          type: "entry_appended",
          entry: assistantEntry("3", [
            { type: "thinking", thinking: "**Checking the fix**\n\nRun it." },
            { type: "text", text: "Fixed it." },
          ]),
        },
      ],
    } as unknown as CodingStreamMessage);
    expect(await screen.findByText("Fixed it.")).toBeTruthy();
    const rows = document.querySelectorAll("li[data-kind=thinking]");
    expect(rows).toHaveLength(2);
    expect(rows[1]?.querySelector("summary")?.textContent).toBe(
      "Checking the fix",
    );
  });

  it("shows each message the person sent once, however the transcript and the stream both give it", async () => {
    const { api, connections } = fakeApi(view({ state: "running" }), [
      {
        id: "2",
        role: "user",
        parts: [{ type: "text", text: "Fix the parser" }],
        timestamp: 1,
      },
      {
        id: "3",
        role: "assistant",
        parts: [{ type: "text", text: "On it." }],
        timestamp: 2,
      },
      {
        id: "6",
        role: "user",
        parts: [{ type: "text", text: "Also add a test" }],
        timestamp: 3,
      },
    ]);
    threadPage(api);
    expect(await screen.findByText("Also add a test")).toBeTruthy();
    await waitFor(() => expect(connections).toHaveLength(1));
    const first = connections[0] as Connection;
    // The stream names the same messages again, its ids numbers where the transcript's are strings.
    first.send(
      snapshot([
        { ...userEntry("2", "Fix the parser"), id: 2 } as never,
        {
          ...assistantEntry("3", [{ type: "text", text: "On it." }]),
          id: 3,
        } as never,
        { ...userEntry("6", "Also add a test"), id: 6 } as never,
      ]),
    );
    first.send({
      type: "events",
      events: [
        {
          type: "entry_appended",
          entry: { ...userEntry("6", "Also add a test"), id: 6 },
        },
      ],
    } as unknown as CodingStreamMessage);
    await waitFor(() => expect(api.events).toHaveBeenCalled());
    // The header's title repeats the task's first line, so the task is counted in the conversation.
    const conversation = within(
      screen.getByRole("list", { name: "Conversation" }),
    );
    expect(conversation.getAllByText("Fix the parser")).toHaveLength(1);
    expect(conversation.getAllByText("Also add a test")).toHaveLength(1);
    expect(conversation.getAllByText("On it.")).toHaveLength(1);
  });

  it("shows only the conversation: no Changes or Tests, and neither is fetched", async () => {
    const { api } = fakeApi(view(), [
      {
        id: "1",
        role: "user",
        parts: [{ type: "text", text: "Fix it" }],
        timestamp: 1,
      },
    ]);
    threadPage(api);
    expect(
      await screen.findByRole("list", { name: "Conversation" }),
    ).toBeTruthy();
    expect(screen.queryByRole("tab")).toBeNull();
    expect(screen.queryByRole("tablist")).toBeNull();
    for (const name of ["Changes", "Tests", "Thread"]) {
      expect(screen.queryByText(name)).toBeNull();
    }
    // The page only reads the thread, its transcript and its stream.
    expect(
      Object.keys(api).filter((key) => /^(diff|tests)$/.test(key)),
    ).toEqual([]);
  });

  it("keeps the task to the transcript, with the rest of the thread's facts as one compact row", async () => {
    const { api } = fakeApi(
      view({ createdBy: { type: "agent", agent: "a1", chat: "chat-1" } }),
      [
        {
          id: "1",
          role: "user",
          parts: [{ type: "text", text: "Fix the flaky date test" }],
          timestamp: 1,
        },
      ],
    );
    threadPage(api);
    // The task shows once: as the transcript's first message, not again above it.
    expect(await screen.findAllByText("Fix the flaky date test")).toHaveLength(
      1,
    );
    // The branch, spend and start are icon items; the base ref moved into the branch's tooltip.
    const branch = screen.getByText("fix-date-test-t1").closest("div");
    expect(branch?.getAttribute("title")).toBe("fix-date-test-t1 from main");
    expect(screen.getByText("$0.42 of $3.00")).toBeTruthy();
    const started = screen.getByRole("link", {
      name: /Started from a chat/,
    });
    expect(started.getAttribute("href")).toBe("/chat/chat-1");
  });

  it("shows the pool a thread runs in, its priority, and why it is there", async () => {
    const { api } = fakeApi(
      view({
        pool: "big",
        provider: "compose",
        workspaceProvider: "compose",
        placementReason: "overflow",
        placement: {
          kind: "overflow",
          pool: "big",
          provider: "compose",
          priority: 2,
          skipped: [
            { pool: "small", reason: "full" },
            { pool: "off", reason: "disabled" },
          ],
        },
      }),
      [
        {
          id: "1",
          role: "user",
          parts: [{ type: "text", text: "Fix the flaky date test" }],
          timestamp: 1,
        },
      ],
    );
    threadPage(api);
    // The pool it took a slot in, with why and where the pool stands, and the provider behind it in the tooltip.
    const pool = await screen.findByText("big");
    const item = pool.closest("div");
    expect(item?.getAttribute("title")).toBe(
      "Its workspace runs in the pool big on Sandbox manager (overflow, priority 2)",
    );
    expect(item?.textContent).toBe("Runs onbig · overflow · priority 2");
  });

  it("follows the live stream, opening it again when it ends, without repeating rows", async () => {
    const task = userEntry("1", "Fix the flaky date test");
    const looking = assistantEntry("2", [
      { type: "text", text: "Looking at the test." },
    ]);
    const done = assistantEntry("3", [{ type: "text", text: "Fixed it." }]);
    const { api, connections } = fakeApi(
      view({ state: "running", currentOperation: "op" }),
      [
        {
          id: "1",
          role: "user",
          parts: [{ type: "text", text: "Fix the flaky date test" }],
          timestamp: 1,
        },
        {
          id: "2",
          role: "assistant",
          parts: [{ type: "text", text: "Looking at the test." }],
          timestamp: 2,
        },
      ],
    );
    threadPage(api);
    expect(await screen.findByText("Looking at the test.")).toBeTruthy();
    await waitFor(() => expect(connections).toHaveLength(1));
    const first = connections[0] as Connection;
    first.send(snapshot([task, looking]));
    first.send({
      type: "events",
      events: [
        { type: "message_end", entry: done },
        { type: "message_end", entry: done },
      ],
    } as unknown as CodingStreamMessage);
    expect(await screen.findByText("Fixed it.")).toBeTruthy();

    first.close();
    await waitFor(() => expect(connections).toHaveLength(2));
    (connections[1] as Connection).send(snapshot([task, looking, done]));
    await waitFor(() => expect(api.events).toHaveBeenCalledTimes(2));

    await waitFor(() => {
      expect(screen.getAllByText("Fix the flaky date test")).toHaveLength(2); // the header's title and the transcript's first message, not repeated
      expect(screen.getAllByText("Looking at the test.")).toHaveLength(1);
      expect(screen.getAllByText("Fixed it.")).toHaveLength(1);
    });
  });

  it("offers no Continue for a stopped Amp thread named amp-orbs, and warns that archiving reaches Amp", async () => {
    const { api } = fakeApi(
      view({
        harness: "amp",
        provider: "amp-orbs",
        providerKind: "agent-hosted",
        state: "failed",
        stateReason: "orb_error",
        orb: { url: "https://ampcode.com/threads/T-http" },
      }),
    );
    threadPage(api);
    fireEvent.click(await screen.findByRole("button", { name: "Archive" }));
    expect(screen.getByText(/It is archived on Amp too/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
  });

  it("reads an agent-hosted thread again when an entry is appended, and when the page is focused again", async () => {
    const { api, connections } = fakeApi(
      view({
        harness: "amp",
        provider: "amp-orbs",
        providerKind: "agent-hosted",
      }),
    );
    threadPage(api);
    await screen.findByPlaceholderText(
      "Tell the coding agent what to do next…",
    );
    await waitFor(() => expect(connections).toHaveLength(1));
    const threads = api.thread.mock.calls.length;
    const transcripts = api.transcript.mock.calls.length;
    (connections[0] as Connection).send({
      type: "events",
      events: [
        {
          type: "entry_appended",
          entry: assistantEntry("9", [{ type: "text", text: "From Amp." }]),
        },
      ],
    } as unknown as CodingStreamMessage);
    await waitFor(() => {
      expect(api.thread.mock.calls.length).toBeGreaterThan(threads);
      expect(api.transcript.mock.calls.length).toBeGreaterThan(transcripts);
    });
    // Back from the agent's own site, the thread and its transcript are read again, though they aren't stale.
    const focused = {
      threads: api.thread.mock.calls.length,
      transcripts: api.transcript.mock.calls.length,
    };
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    await waitFor(() => {
      expect(api.thread.mock.calls.length).toBeGreaterThan(focused.threads);
      expect(api.transcript.mock.calls.length).toBeGreaterThan(
        focused.transcripts,
      );
    });
  });

  it("says a thread that isn't in the space doesn't exist", async () => {
    const { api } = fakeApi();
    api.thread.mockRejectedValue(
      new ApiError(404, "No such thread", { code: "not_found" }),
    );
    threadPage(api);
    expect((await screen.findByRole("alert")).textContent).toBe(
      "There's no such coding thread in your space.",
    );
  });
});

describe("the settings tab", () => {
  it("lists each harness login to connect, and no threads", async () => {
    const { api } = fakeApi();
    api.list.mockResolvedValue({ threads: [summary()] });
    api.vault.status.mockImplementation(async (harness) => ({
      ...notConnected(),
      harness,
      connected: harness === "codex",
    }));
    renderWith(api, CodingConnectionsSection);
    for (const name of [
      "Claude Code",
      "Codex",
      "Antigravity",
      "Amp",
      "Mistral Vibe",
    ]) {
      expect(
        await screen.findByRole("region", { name: `Connect ${name}` }),
      ).toBeTruthy();
    }
    const codex = screen.getByRole("region", { name: "Connect Codex" });
    expect(await within(codex).findByText("Connected")).toBeTruthy();
    expect(
      within(codex).getByRole("button", { name: "Disconnect" }),
    ).toBeTruthy();
    expect(api.list).not.toHaveBeenCalled();
    expect(screen.queryByText("Fix the flaky date test")).toBeNull();
  });
});

describe("the Gitea card", () => {
  const status = (over: Partial<GiteaStatus>): GiteaStatus => ({
    configured: true,
    connected: false,
    login: null,
    needsReconnect: false,
    ...over,
  });
  const render = (role: "admin" | "member", given: GiteaStatus) => {
    const { api } = fakeApi();
    api.gitea.status.mockResolvedValue(given);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    client.setQueryData(accountQuery().queryKey, { role } as Account);
    renderWith(api, CodingConnectionsSection, "/", client);
    return api;
  };
  const card = () => screen.findByRole("region", { name: "Gitea" });

  it("names the redirect URI and the secrets when Gitea isn't configured, with no input", async () => {
    render("admin", status({ configured: false }));
    const region = await card();
    expect(
      await within(region).findByText(/PIM_GITEA_CLIENT_SECRET/),
    ).toBeTruthy();
    expect(
      within(region).getByText(/\/api\/coding\/gitea\/callback/),
    ).toBeTruthy();
    expect(region.querySelector("input")).toBeNull();
    expect(within(region).queryByRole("link")).toBeNull();
  });

  it("sends the admin to Gitea to connect, or to reconnect", async () => {
    render("admin", status({}));
    const link = await within(await card()).findByRole("link", {
      name: "Connect Gitea",
    });
    expect(link.getAttribute("href")).toBe("/api/coding/gitea/authorize");
    cleanup();
    render(
      "admin",
      status({ connected: true, login: "ada", needsReconnect: true }),
    );
    expect(
      (
        await within(await card()).findByRole("link", {
          name: "Reconnect Gitea",
        })
      ).getAttribute("href"),
    ).toBe("/api/coding/gitea/authorize");
  });

  it("shows the login, and the admin disconnects", async () => {
    const api = render("admin", status({ connected: true, login: "ada" }));
    const region = await card();
    expect(await within(region).findByText("Connected as ada.")).toBeTruthy();
    fireEvent.click(within(region).getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(api.gitea.disconnect).toHaveBeenCalledTimes(1));
    expect(await within(region).findByText("Not connected")).toBeTruthy();
  });

  it("gives a member no way to connect or disconnect", async () => {
    render("member", status({}));
    const region = await card();
    expect(await within(region).findByText(/Only the Pim owner/)).toBeTruthy();
    expect(within(region).queryByRole("link")).toBeNull();
    cleanup();
    render("member", status({ connected: true, login: "ada" }));
    expect(
      await within(await card()).findByText("Connected as ada."),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Disconnect" })).toBeNull();
  });
});

describe("the repository address", () => {
  const form = { repo: "", ref: "", task: "x", budget: "" };
  it("takes an https repository address, and the server decides which hosts it serves", () => {
    const bad = (repo: string) => startProblems({ ...form, repo }).repo;
    expect(bad("https://github.com/acme/widgets")).toBeUndefined();
    expect(bad("https://gitea.example.test/acme/widgets")).toBeUndefined();
    expect(bad("http://gitea.example.test/a/b")).toBe("codingRepoInvalid");
    expect(bad("https://gitea.example.test/a")).toBe("codingRepoInvalid");
  });

  const project = "https://ampcode.com/@ajac-zero/baku-modeling";

  it("takes an Amp project only by its own address, and only for Amp", () => {
    const amp = (repo: string) =>
      startProblems({ ...form, harness: "amp", repo }).repo;
    expect(amp(project)).toBeUndefined();
    expect(amp(`${project}.git/`)).toBeUndefined();
    expect(startProblems({ ...form, repo: project }).repo).toBe(
      "codingRepoAmpOnly",
    );
    for (const bad of [
      "https://ampcode.com/threads/T-1",
      "https://ampcode.com/ajac-zero/baku-modeling",
      "http://ampcode.com/@ajac-zero/baku-modeling",
      `${project}?ref=main`,
      "https://ampcode.com.evil.example/@ajac-zero/baku-modeling",
      "https://user@ampcode.com/@ajac-zero/baku-modeling",
      "https://github.com/@ajac-zero/baku-modeling",
    ]) {
      expect(amp(bad), bad).toBe("codingRepoInvalid");
    }
  });

  it("starts an Amp project with Amp alone, saying what Pim can't do with it", async () => {
    const { api } = fakeApi();
    renderWith(api, CodingPage, "/coding");
    fireEvent.change(
      await screen.findByRole("textbox", { name: /Repository/ }),
      { target: { value: project } },
    );
    expect(screen.getByText(/Pim can't diff it/)).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: /Task/ }), {
      target: { value: "Fit the model" },
    });
    await chooseModel();
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    expect(screen.getByText(/Only Amp can work on/)).toBeTruthy();
    expect(api.start).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("radio", { name: "Amp" }));
    expect(screen.queryByText(/Only Amp can work on/)).toBeNull();
    typeModel("openai/gpt-6.1-sol");
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(api.start).toHaveBeenCalledTimes(1));
    expect(api.start.mock.calls[0]?.[0]).toMatchObject({
      repo: project,
      harness: "amp",
    });
  });

  it.each([
    ["https://gitea.example.test/acme/widgets", "acme/widgets", true],
    ["https://github.com/acme/widgets", "acme/widgets", false],
    [project, "@ajac-zero/baku-modeling", false],
  ])(
    "marks a thread on %s as Gitea's only when it is",
    async (url, name, gitea) => {
      const { api } = fakeApi(view({ repo: { ...view().repo, url } }));
      threadPage(api);
      expect(await screen.findByRole("link", { name })).toBeTruthy();
      expect(screen.queryByText("Gitea") !== null).toBe(gitea);
      // An Amp project's orb is prepared by Amp: Pim has no setup script for it.
      expect(
        screen.queryByRole("button", { name: /^Environment:/ }) !== null,
      ).toBe(url !== project);
    },
  );
});

describe("the harness", () => {
  it("keeps model notices visible and refreshes the model when a live turn changes it", async () => {
    const initial: TranscriptMessage = {
      id: "model-resolved-1",
      role: "notice",
      parts: [
        { type: "text", text: "Model: openai · gpt-6.1-sol · space default" },
      ],
      timestamp: 1,
    };
    const changed: TranscriptMessage = {
      id: "model-resolved-2",
      role: "notice",
      parts: [
        { type: "text", text: "Model: cloudflare · fallback · space default" },
      ],
      timestamp: 2,
    };
    const { api, connections } = fakeApi(
      view({
        state: "running",
        currentOperation: "op",
        resolvedProfile: {
          provider: "openai",
          model: "gpt-6.1-sol",
          source: "space default",
        },
      }),
      [initial],
    );
    threadPage(api);
    expect(
      (
        await screen.findByText("Model: openai · gpt-6.1-sol · space default")
      ).getAttribute("data-kind"),
    ).toBe("notice");
    await waitFor(() => expect(connections).toHaveLength(1));
    api.thread.mockResolvedValue(
      view({
        state: "running",
        currentOperation: "op",
        resolvedProfile: {
          provider: "cloudflare",
          model: "fallback",
          source: "space default",
        },
      }),
    );
    api.transcript.mockResolvedValue({ messages: [initial, changed] });
    connections[0]?.send({
      type: "events",
      events: [
        {
          type: "message_end",
          entry: assistantEntry("3", [{ type: "text", text: "Done." }]),
        },
      ],
    } as unknown as CodingStreamMessage);
    expect(
      (
        await screen.findByText("Model: cloudflare · fallback · space default")
      ).getAttribute("data-kind"),
    ).toBe("notice");
    await waitFor(() =>
      expect(
        within(screen.getByRole("banner")).getByText(
          "cloudflare · fallback · space default",
        ),
      ).toBeTruthy(),
    );
    expect(
      screen.getAllByText("Model: openai · gpt-6.1-sol · space default"),
    ).toHaveLength(1);
  });

  it.each(["space default", "explicit"] as const)(
    "shows the resolved model and its %s source in the header",
    async (source) => {
      const { api } = fakeApi(
        view({
          resolvedProfile: { provider: "openai", model: "gpt-6.1-sol", source },
        }),
      );
      threadPage(api);
      const header = await screen.findByRole("banner");
      expect(
        within(header).getByText(`openai · gpt-6.1-sol · ${source}`),
      ).toBeTruthy();
    },
  );

  it("is named with its mark in the thread's header", async () => {
    const { api } = fakeApi(view({ harness: "claude-code" }));
    threadPage(api);
    const header = (await screen.findByRole("banner")) as HTMLElement;
    expect(within(header).getByText("Claude Code")).toBeTruthy();
    // The title is the header's primary text; the repository is secondary.
    expect(within(header).getByText("Fix the flaky date test")).toBeTruthy();
    // The same header as a chat's holds the thread's title and its actions.
    expect(
      within(header).getByRole("link", { name: "acme/widgets" }),
    ).toBeTruthy();
    expect(within(header).getByRole("button", { name: "Push" })).toBeTruthy();
    // One header: no second bar, and no way back to the list in it.
    expect(screen.getAllByRole("banner")).toHaveLength(1);
    expect(
      within(header).queryByRole("link", { name: /All coding threads/ }),
    ).toBeNull();
    // Only the conversation: no Changes or Tests to switch to.
    expect(within(header).queryByRole("tab")).toBeNull();
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(screen.queryByText("Changes")).toBeNull();
    expect(screen.queryByText("Tests")).toBeNull();
    expect(header.querySelector("[data-harness='claude-code']")).toBeTruthy();
  });

  it("falls back to the repository in the header when the task has no title", async () => {
    const { api } = fakeApi(view({ task: " " }));
    threadPage(api);
    const header = (await screen.findByRole("banner")) as HTMLElement;
    expect(
      within(header).getByRole("link", { name: "acme/widgets" }),
    ).toBeTruthy();
  });

  it("is chosen in the start form, which then offers to connect Claude Code", async () => {
    const { api } = fakeApi();
    renderWith(api, CodingPage, "/coding");
    const pi = await screen.findByRole("radio", { name: "Pi" });
    expect(pi.getAttribute("aria-checked")).toBe("true");
    expect(
      screen.queryByRole("region", { name: "Connect Claude Code" }),
    ).toBeNull();

    fireEvent.click(screen.getByRole("radio", { name: "Claude Code" }));
    expect(
      await screen.findByRole("region", { name: "Connect Claude Code" }),
    ).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: /Repository/ }), {
      target: { value: "https://github.com/acme/widgets" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: /Task/ }), {
      target: { value: "Fix it" },
    });
    // A CLI is asked for a model the person types; none is filled in.
    expect(
      (screen.getByRole("textbox", { name: /Model/ }) as HTMLInputElement)
        .value,
    ).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    expect(
      screen.getByText("Choose the model the thread runs on."),
    ).toBeTruthy();
    expect(api.start).not.toHaveBeenCalled();
    typeModel("sonnet");
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(api.start).toHaveBeenCalledTimes(1));
    expect(api.start.mock.calls[0]?.[0]).toMatchObject({
      repo: "https://github.com/acme/widgets",
      task: "Fix it",
      harness: "claude-code",
      profile: { providerId: "claude-code", model: "sonnet" },
    });
  });

  it("asks a Claude Code thread waiting for a login to connect, then continues it", async () => {
    const { api } = fakeApi(
      view({
        harness: "claude-code",
        state: "waiting_input",
        stateReason: "login_required",
      }),
    );
    threadPage(api);
    expect(
      await screen.findByText("Claude Code needs you to connect your account."),
    ).toBeTruthy();
    const panel = await screen.findByRole("region", {
      name: "Connect Claude Code",
    });
    expect(within(panel).getByText("Not connected")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Continue" })).toBeTruthy();
  });

  it("shows the text a Claude Code turn is writing as it arrives", async () => {
    const { api, connections } = fakeApi(
      view({
        harness: "claude-code",
        state: "running",
        currentOperation: "op",
      }),
    );
    threadPage(api);
    await waitFor(() => expect(connections).toHaveLength(1));
    const live = connections[0] as Connection;
    live.send({ type: "partial", kind: "text", text: "Reading the " });
    live.send({ type: "partial", kind: "text", text: "date test." });
    // The streaming text is split into words as it is shown.
    await waitFor(() =>
      expect(document.body.textContent).toContain("Reading the date test."),
    );
  });
});

describe("connecting Claude Code", () => {
  const openPanel = async (api: CodingApi) => {
    renderWith(api, CodingPage, "/coding");
    fireEvent.click(await screen.findByRole("radio", { name: "Claude Code" }));
    return screen.findByRole("region", { name: "Connect Claude Code" });
  };

  it("says what connecting means, then relays the CLI's sign-in page and code until it's connected", async () => {
    const { api } = fakeApi();
    const panel = within(await openPanel(api));
    expect(await panel.findByText("Not connected")).toBeTruthy();
    const disclosure = HARNESS_DISCLOSURES["claude-code"];
    expect(panel.getByText(disclosure.title)).toBeTruthy();
    for (const paragraph of disclosure.paragraphs) {
      expect(panel.getByText(paragraph)).toBeTruthy();
    }

    fireEvent.click(panel.getByRole("button", { name: "Connect Claude Code" }));
    const link = (await panel.findByRole("link", {
      name: /Sign in to Claude Code/,
    })) as HTMLAnchorElement;
    expect(link.href).toBe(SIGN_IN_URL);
    expect(link.target).toBe("_blank");
    expect(link.rel).toBe("noopener noreferrer");

    const send = panel.getByRole("button", { name: "Connect" });
    expect((send as HTMLButtonElement).disabled).toBe(true);
    vi.mocked(api.vault.status).mockResolvedValue({
      ...notConnected(),
      connected: true,
      updatedAt: 1,
      byteLength: 10,
    });
    fireEvent.change(panel.getByRole("textbox", { name: "Code" }), {
      target: { value: "  code#state  " },
    });
    fireEvent.click(send);
    await waitFor(() =>
      expect(api.vault.sendCode).toHaveBeenCalledWith(
        "claude-code",
        "code#state",
      ),
    );
    expect(await panel.findByText("Connected")).toBeTruthy();
    expect(panel.queryByRole("textbox", { name: "Code" })).toBeNull();

    fireEvent.click(panel.getByRole("button", { name: "Disconnect" }));
    await waitFor(() =>
      expect(api.vault.disconnect).toHaveBeenCalledWith("claude-code"),
    );
    expect(await panel.findByText("Not connected")).toBeTruthy();
  });

  it("says why a code didn't work and offers to start the sign-in again", async () => {
    const { api } = fakeApi();
    vi.mocked(api.vault.sendCode).mockResolvedValue({
      ...signIn("waiting_code"),
      state: "failed",
      error: "Claude Code didn't accept that code.",
    });
    const panel = within(await openPanel(api));
    fireEvent.click(
      await panel.findByRole("button", { name: "Connect Claude Code" }),
    );
    fireEvent.change(await panel.findByRole("textbox", { name: "Code" }), {
      target: { value: "wrong" },
    });
    fireEvent.click(panel.getByRole("button", { name: "Connect" }));
    expect((await panel.findByRole("alert")).textContent).toBe(
      "Claude Code didn't accept that code.",
    );
    expect(panel.getByText("Not connected")).toBeTruthy();
    expect(
      panel.getByRole("button", { name: "Connect Claude Code" }),
    ).toBeTruthy();
  });

  it("cancels a sign-in", async () => {
    const { api } = fakeApi();
    const panel = within(await openPanel(api));
    fireEvent.click(
      await panel.findByRole("button", { name: "Connect Claude Code" }),
    );
    fireEvent.click(await panel.findByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(api.vault.cancelSignIn).toHaveBeenCalledWith("claude-code"),
    );
    expect(
      await panel.findByRole("button", { name: "Connect Claude Code" }),
    ).toBeTruthy();
  });
});

describe("connecting Antigravity", () => {
  const openPanel = async (api: CodingApi) => {
    renderWith(api, CodingPage, "/coding");
    fireEvent.click(await screen.findByRole("radio", { name: "Antigravity" }));
    return screen.findByRole("region", { name: "Connect Antigravity" });
  };

  it("says what connecting means, with its logo, then relays the sign-in page and takes the pasted code", async () => {
    const { api } = fakeApi();
    const region = await openPanel(api);
    expect(region.querySelector("[data-harness='antigravity']")).toBeTruthy();
    const panel = within(region);
    expect(await panel.findByText("Not connected")).toBeTruthy();
    const disclosure = HARNESS_DISCLOSURES.antigravity;
    expect(panel.getByText(disclosure.title)).toBeTruthy();
    for (const paragraph of disclosure.paragraphs) {
      expect(panel.getByText(paragraph)).toBeTruthy();
    }
    fireEvent.click(panel.getByRole("button", { name: "Connect Antigravity" }));
    const link = (await panel.findByRole("link", {
      name: /Sign in to Antigravity/,
    })) as HTMLAnchorElement;
    expect(link.href).toBe(SIGN_IN_URL);
    fireEvent.change(panel.getByRole("textbox", { name: "Code" }), {
      target: { value: " 4/0Aabc " },
    });
    fireEvent.click(panel.getByRole("button", { name: "Connect" }));
    await waitFor(() =>
      expect(api.vault.sendCode).toHaveBeenCalledWith("antigravity", "4/0Aabc"),
    );
  });

  it("starts a thread on the model typed for it, whose spend is not metered", async () => {
    const { api } = fakeApi();
    await openPanel(api);
    fireEvent.change(screen.getByRole("textbox", { name: /Repository/ }), {
      target: { value: "https://github.com/acme/widgets" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: /Task/ }), {
      target: { value: "Fix it" },
    });
    expect(
      (screen.getByRole("textbox", { name: /Model/ }) as HTMLInputElement)
        .placeholder,
    ).toBe("gemini-4-neon");
    typeModel("gemini-4-neon");
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(api.start).toHaveBeenCalledTimes(1));
    expect(api.start.mock.calls[0]?.[0]).toMatchObject({
      harness: "antigravity",
      profile: { providerId: "antigravity", model: "gemini-4-neon" },
    });
  });

  it("shows a thread's spend as not metered, as Codex's is", async () => {
    const { api } = fakeApi(
      view({ harness: "antigravity", spentUsd: 0, budgetUsd: null }),
    );
    threadPage(api);
    expect(await screen.findByText("Spend not metered")).toBeTruthy();
  });

  it("shows what is left of the subscription and the last turn's use, instead of saying the spend is not metered", async () => {
    const { api } = fakeApi(
      view({
        harness: "codex",
        spentUsd: 0,
        budgetUsd: null,
        quota: {
          harness: "codex",
          plan: "plus",
          capturedAt: "2026-12-12T10:00:00.000Z",
          buckets: [
            {
              id: "5h",
              label: "5h",
              window: "5h",
              usedPercent: 18,
              remainingPercent: 82,
              resetsAt: "2026-12-12T15:00:00.000Z",
            },
            {
              id: "weekly",
              label: "Weekly",
              window: "weekly",
              usedPercent: 55,
              remainingPercent: 45,
              resetsAt: "2026-12-15T00:00:00.000Z",
            },
          ],
        },
        lastQuotaDelta: {
          harness: "codex",
          capturedAt: "2026-12-12T09:58:00.000Z",
          sharedOverlap: true,
          buckets: [
            { id: "5h", usedPercent: 3 },
            { id: "weekly", usedPercent: 1 },
          ],
        },
      }),
    );
    threadPage(api);
    expect(await screen.findByText(/82% left of 5h/)).toBeTruthy();
    expect(screen.queryByText("Spend not metered")).toBeNull();
    expect(await screen.findByText(/Last turn:/)).toBeTruthy();
    expect(screen.getByText(/~3% \(5h\)/)).toBeTruthy();
    expect(screen.getByText(/\(shared\)/)).toBeTruthy();
  });
});

describe("connecting Muse Code", () => {
  const MUSE_KEY = "LLM_1607358788850350_SECRETSECRET0123";
  const MUSE_URL = "https://auth.meta.com/oauth/device/?code=NFQD-SWST";
  /** Muse Code's device-code sign-in, as the API says it. */
  const museSignIn = (state: HarnessSignIn["state"]): HarnessSignIn => ({
    harness: "muse",
    state,
    url: state === "waiting_code" ? MUSE_URL : null,
    userCode: state === "waiting_code" ? "NFQD-SWST" : null,
    error: null,
  });
  const museApi = (
    status: Partial<HarnessLoginStatus> = {},
    thread?: CodingThreadView,
  ) => {
    const { api } = fakeApi(thread);
    vi.mocked(api.vault.status).mockResolvedValue({
      ...notConnected(),
      harness: "muse",
      ...status,
    });
    vi.mocked(api.vault.signIn).mockResolvedValue(museSignIn("waiting_code"));
    vi.mocked(api.vault.signInStatus).mockResolvedValue(
      museSignIn("waiting_code"),
    );
    return api;
  };
  const openPanel = async (api: CodingApi) => {
    renderWith(api, CodingPage, "/coding");
    fireEvent.click(await screen.findByRole("radio", { name: "Muse Code" }));
    return screen.findByRole("region", { name: "Connect Muse Code" });
  };

  it("offers the Meta account sign-in first and a key as the other way, saves the key from a masked field, and never shows it again", async () => {
    const api = museApi();
    const region = await openPanel(api);
    const panel = within(region);
    expect(await panel.findByText("Not connected")).toBeTruthy();
    expect(region.querySelector("[data-harness='muse']")).toBeTruthy();
    const disclosure = HARNESS_DISCLOSURES.muse;
    expect(panel.getByText(disclosure.title)).toBeTruthy();
    for (const paragraph of disclosure.paragraphs) {
      expect(panel.getByText(paragraph)).toBeTruthy();
    }
    expect(
      panel.getByRole("button", { name: "Connect Muse Code" }),
    ).toBeTruthy();
    expect(
      panel.getByText(
        "Or connect a Model API key of yours, which is billed pay-as-you-go.",
      ),
    ).toBeTruthy();
    // Where to make a key, opening apart from Pim.
    const link = panel.getByRole("link", {
      name: /dev\.meta\.ai/,
    }) as HTMLAnchorElement;
    expect(link.href).toBe("https://dev.meta.ai/");
    expect(link.rel).toBe("noopener noreferrer");
    const field = panel.getByLabelText("API key") as HTMLInputElement;
    expect(field.type).toBe("password");
    const save = panel.getByRole("button", {
      name: "Save",
    }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    // The server's answer says which way Muse Code is connected.
    vi.mocked(api.vault.saveApiKey).mockResolvedValue({
      harness: "muse",
      connected: true,
      updatedAt: 1,
      byteLength: null,
      method: "api_key",
    });
    fireEvent.change(field, { target: { value: `  ${MUSE_KEY}  ` } });
    fireEvent.click(save);
    await waitFor(() =>
      expect(api.vault.saveApiKey).toHaveBeenCalledWith("muse", MUSE_KEY),
    );
    // Connected from the answer alone, with the key's own note and no sign-in left to start.
    vi.mocked(api.vault.saveApiKey).mockClear();
    expect(await panel.findByText("Connected")).toBeTruthy();
    expect(
      panel.getByText(
        "Coding threads that use Muse Code run with your key. Pim won't show it again.",
      ),
    ).toBeTruthy();
    expect(panel.queryByLabelText("API key")).toBeNull();
    expect(
      panel.queryByRole("button", { name: "Connect Muse Code" }),
    ).toBeNull();
    expect(document.body.textContent).not.toContain(MUSE_KEY);
  });

  it("shows the page and the code to confirm there, with nothing to paste, and polls until Muse Code is connected with the account's note", async () => {
    const api = museApi();
    const panel = within(await openPanel(api));
    fireEvent.click(
      await panel.findByRole("button", { name: "Connect Muse Code" }),
    );
    const link = (await panel.findByRole("link", {
      name: /Sign in to Muse Code/,
    })) as HTMLAnchorElement;
    expect(link.href).toBe(MUSE_URL);
    expect(link.target).toBe("_blank");
    expect(panel.getByText("NFQD-SWST")).toBeTruthy();
    expect(panel.queryByRole("textbox")).toBeNull();
    expect(api.vault.sendCode).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(api.vault.signInStatus).toHaveBeenCalledWith("muse"),
    );
    vi.mocked(api.vault.status).mockResolvedValue({
      ...notConnected(),
      harness: "muse",
      connected: true,
      updatedAt: 1,
      method: "subscription",
    });
    vi.mocked(api.vault.signInStatus).mockResolvedValue(
      museSignIn("connected"),
    );
    expect(
      await panel.findByText("Connected", undefined, {
        timeout: SIGN_IN_POLL_MS * 2,
      }),
    ).toBeTruthy();
    expect(
      panel.getByText(
        "Coding threads that use Muse Code run with your account.",
      ),
    ).toBeTruthy();
    expect(panel.queryByLabelText("API key")).toBeNull();
    fireEvent.click(panel.getByRole("button", { name: "Disconnect" }));
    await waitFor(() =>
      expect(api.vault.disconnect).toHaveBeenCalledWith("muse"),
    );
  });

  it("says a connected key is a key, and offers to disconnect it", async () => {
    const api = museApi({ connected: true, updatedAt: 1, method: "api_key" });
    const panel = within(await openPanel(api));
    expect(
      await panel.findByText(
        "Coding threads that use Muse Code run with your key. Pim won't show it again.",
      ),
    ).toBeTruthy();
    expect(panel.getByRole("button", { name: "Disconnect" })).toBeTruthy();
  });

  it("starts a thread on the model typed for it, named for Meta, whose spend is not metered", async () => {
    const api = museApi();
    await openPanel(api);
    fireEvent.change(screen.getByRole("textbox", { name: /Repository/ }), {
      target: { value: "https://github.com/acme/widgets" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: /Task/ }), {
      target: { value: "Fix it" },
    });
    expect(
      (screen.getByRole("textbox", { name: /Model/ }) as HTMLInputElement)
        .placeholder,
    ).toBe("muse-spark-1.2");
    typeModel("muse-ember-1.1");
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(api.start).toHaveBeenCalledTimes(1));
    expect(api.start.mock.calls[0]?.[0]).toMatchObject({
      harness: "muse",
      profile: { providerId: "meta", model: "muse-ember-1.1" },
    });
  });

  it("shows a thread's spend as not metered, and asks a thread waiting for a login to connect", async () => {
    threadPage(
      museApi(
        {},
        view({
          harness: "muse",
          spentUsd: 0,
          budgetUsd: null,
          state: "waiting_input",
          stateReason: "login_required",
        }),
      ),
    );
    expect(await screen.findByText("Spend not metered")).toBeTruthy();
    expect(
      await screen.findByText("Muse Code needs you to connect your account."),
    ).toBeTruthy();
  });

  it("shows what is left of each subscription window and refreshes it on demand", async () => {
    const quota = {
      harness: "muse",
      plan: "pro",
      capturedAt: "2026-12-12T10:00:00.000Z",
      buckets: [
        {
          id: "5h",
          label: "5h",
          window: "5h",
          usedPercent: 18,
          remainingPercent: 82,
          resetsAt: "2026-12-12T15:00:00.000Z",
        },
        {
          id: "weekly",
          label: "Weekly",
          window: "weekly",
          usedPercent: 55,
          remainingPercent: 45,
          resetsAt: "2026-12-15T00:00:00.000Z",
        },
      ],
      resetCredits: [{ title: "Reset", expiresAt: "2026-12-20T00:00:00.000Z" }],
    };
    const api = museApi({ connected: true, method: "subscription", quota });
    vi.mocked(api.vault.refreshQuota).mockResolvedValue({
      harness: "muse",
      quota: {
        ...quota,
        buckets: [
          {
            id: "5h",
            label: "5h",
            window: "5h",
            usedPercent: 30,
            remainingPercent: 70,
            resetsAt: "2026-12-12T15:00:00.000Z",
          },
        ],
      },
    });
    const region = await openPanel(api);
    const panel = within(region);
    expect(await panel.findByText("Plan: pro")).toBeTruthy();
    expect(panel.getByText(/82% left/)).toBeTruthy();
    expect(panel.getByText(/45% left/)).toBeTruthy();
    expect(panel.getByText(/1 reset credit\(s\) available/)).toBeTruthy();
    // Refresh asks again, and the fresh reading replaces the cached one in place.
    fireEvent.click(panel.getByRole("button", { name: "Refresh" }));
    await waitFor(() =>
      expect(api.vault.refreshQuota).toHaveBeenCalledWith("muse"),
    );
    expect(await panel.findByText(/70% left/)).toBeTruthy();
  });

  it("shows Antigravity's separate model groups as separate allowances", async () => {
    const { api } = fakeApi();
    vi.mocked(api.vault.status).mockResolvedValue({
      ...notConnected(),
      harness: "antigravity",
      connected: true,
      method: "subscription",
      quota: {
        harness: "antigravity",
        plan: null,
        capturedAt: "2026-12-12T10:00:00.000Z",
        buckets: [
          {
            id: "gemini-models:5h",
            group: "Gemini Models",
            label: "5h",
            window: "5h",
            usedPercent: 18,
            remainingPercent: 82,
          },
          {
            id: "claude-and-gpt-models:5h",
            group: "Claude and GPT models",
            label: "5h",
            window: "5h",
            usedPercent: 40,
            remainingPercent: 60,
          },
        ],
      },
    });
    renderWith(api, CodingPage, "/coding");
    fireEvent.click(await screen.findByRole("radio", { name: "Antigravity" }));
    const panel = within(
      await screen.findByRole("region", { name: "Connect Antigravity" }),
    );
    expect(await panel.findByText(/Gemini Models · 5h/)).toBeTruthy();
    expect(panel.getByText(/Claude and GPT models · 5h/)).toBeTruthy();
    expect(panel.getByText(/82% left/)).toBeTruthy();
    expect(panel.getByText(/60% left/)).toBeTruthy();
  });
});

describe("connecting Codex", () => {
  const openPanel = async (api: CodingApi) => {
    renderWith(api, CodingPage, "/coding");
    fireEvent.click(await screen.findByRole("radio", { name: "Codex" }));
    return screen.findByRole("region", { name: "Connect Codex" });
  };
  const codexApi = (thread?: CodingThreadView) => {
    const { api } = fakeApi(thread);
    vi.mocked(api.vault.status).mockResolvedValue({
      ...notConnected(),
      harness: "codex",
    });
    vi.mocked(api.vault.signIn).mockResolvedValue(deviceSignIn("waiting_code"));
    vi.mocked(api.vault.signInStatus).mockResolvedValue(
      deviceSignIn("waiting_code"),
    );
    return api;
  };

  it("is chosen in the start form, says what connecting means, and starts a Codex thread", async () => {
    const api = codexApi();
    const panel = within(await openPanel(api));
    expect(await panel.findByText("Not connected")).toBeTruthy();
    const disclosure = HARNESS_DISCLOSURES.codex;
    expect(panel.getByText(disclosure.title)).toBeTruthy();
    for (const paragraph of disclosure.paragraphs) {
      expect(panel.getByText(paragraph)).toBeTruthy();
    }
    expect(
      screen.queryByRole("region", { name: "Connect Claude Code" }),
    ).toBeNull();
    fireEvent.change(screen.getByRole("textbox", { name: /Repository/ }), {
      target: { value: "https://github.com/acme/widgets" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: /Task/ }), {
      target: { value: "Fix it" },
    });
    typeModel("default");
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(api.start).toHaveBeenCalledTimes(1));
    expect(api.start.mock.calls[0]?.[0]).toMatchObject({
      harness: "codex",
      profile: { providerId: "codex", model: "default" },
    });
  });

  it("shows the page and the code to enter there, with nothing to paste, and polls until Codex is connected", async () => {
    const api = codexApi();
    const panel = within(await openPanel(api));
    fireEvent.click(
      await panel.findByRole("button", { name: "Connect Codex" }),
    );
    const link = (await panel.findByRole("link", {
      name: /Sign in to Codex/,
    })) as HTMLAnchorElement;
    expect(link.href).toBe(DEVICE_URL);
    expect(link.target).toBe("_blank");
    expect(link.rel).toBe("noopener noreferrer");
    expect(panel.getByText("K7QM-4XT9P")).toBeTruthy();
    expect(panel.getByText("Waiting for you to enter the code…")).toBeTruthy();
    expect(panel.queryByRole("textbox")).toBeNull();
    expect(api.vault.sendCode).not.toHaveBeenCalled();

    // The first time it is asked, the sign-in still waits; the next, the CLI has finished.
    await waitFor(() =>
      expect(api.vault.signInStatus).toHaveBeenCalledWith("codex"),
    );
    vi.mocked(api.vault.status).mockResolvedValue({
      ...notConnected(),
      harness: "codex",
      connected: true,
      updatedAt: 1,
      byteLength: 10,
    });
    vi.mocked(api.vault.signInStatus).mockResolvedValue(
      deviceSignIn("connected"),
    );
    expect(
      await panel.findByText("Connected", undefined, {
        timeout: SIGN_IN_POLL_MS * 2,
      }),
    ).toBeTruthy();
    expect(panel.queryByText("K7QM-4XT9P")).toBeNull();
    expect(
      vi.mocked(api.vault.signInStatus).mock.calls.length,
    ).toBeGreaterThanOrEqual(2);

    fireEvent.click(panel.getByRole("button", { name: "Disconnect" }));
    await waitFor(() =>
      expect(api.vault.disconnect).toHaveBeenCalledWith("codex"),
    );
  });

  it("says why the sign-in failed, offers to start again, and cancels one", async () => {
    const api = codexApi();
    vi.mocked(api.vault.signInStatus).mockResolvedValue({
      ...deviceSignIn("failed"),
      error: "Codex's sign-in didn't finish (it exited 1): start again",
    });
    const panel = within(await openPanel(api));
    fireEvent.click(
      await panel.findByRole("button", { name: "Connect Codex" }),
    );
    expect((await panel.findByRole("alert")).textContent).toBe(
      "Codex's sign-in didn't finish (it exited 1): start again",
    );
    expect(panel.queryByText("K7QM-4XT9P")).toBeNull();

    vi.mocked(api.vault.signInStatus).mockResolvedValue(
      deviceSignIn("waiting_code"),
    );
    fireEvent.click(panel.getByRole("button", { name: "Connect Codex" }));
    await panel.findByText("K7QM-4XT9P");
    fireEvent.click(panel.getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(api.vault.cancelSignIn).toHaveBeenCalledWith("codex"),
    );
    expect(
      await panel.findByRole("button", { name: "Connect Codex" }),
    ).toBeTruthy();
  });

  it("asks a Codex thread waiting for a login to connect", async () => {
    threadPage(
      codexApi(
        view({
          harness: "codex",
          state: "waiting_input",
          stateReason: "login_required",
        }),
      ),
    );
    expect(
      await screen.findByText("Codex needs you to connect your account."),
    ).toBeTruthy();
    expect(
      await screen.findByRole("region", { name: "Connect Codex" }),
    ).toBeTruthy();
  });
});

describe("a coding subthread in the chat list", () => {
  const row = (overrides: Partial<CodingThreadSummary> = {}) =>
    renderWith(fakeApi().api, () => (
      <ul>
        <CodingSubthreadRow thread={summary(overrides)} depth={1} />
      </ul>
    ));

  it("shows the harness mark, the task's first line, a state mark and a link to its page", async () => {
    row({
      harness: "codex",
      task: "Fix the flaky date test\nIt fails on Sundays.",
      state: "running",
    });
    const link = await screen.findByRole("link");
    expect(link.getAttribute("href")).toBe("/coding/t1");
    expect(within(link).getByText("Fix the flaky date test")).toBeTruthy();
    expect(link.querySelector("[data-harness='codex']")).toBeTruthy();
    expect(within(link).getByRole("img", { name: "Working" })).toBeTruthy();
  });

  it("falls back to the repository for a title, and marks a thread waiting for the person", async () => {
    row({ task: "  ", state: "waiting_input" });
    const link = await screen.findByRole("link");
    expect(within(link).getByText("acme/widgets")).toBeTruthy();
    expect(within(link).getByRole("img", { name: "Needs input" })).toBeTruthy();
  });

  it("is listed under the chat it was started from, by the list's own query", async () => {
    const { api } = fakeApi();
    api.list.mockResolvedValue({
      threads: [
        summary({ id: "a", chat: "chat-1" }),
        summary({ id: "b", chat: "chat-2" }),
        summary({ id: "c", chat: null }),
      ],
    });
    const Under = () => {
      const under = useCodingByChat().get("chat-1") ?? [];
      return (
        <ul>
          {under.map((thread) => (
            <CodingSubthreadRow key={thread.id} thread={thread} depth={1} />
          ))}
        </ul>
      );
    };
    renderWith(api, Under);
    const links = await screen.findAllByRole("link");
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/coding/a",
    ]);
  });

  it("leaves out an archived thread, and drops a thread once it is archived", async () => {
    const { api } = fakeApi();
    api.list.mockResolvedValue({
      threads: [
        summary({ id: "a", chat: "chat-1", state: "idle" }),
        summary({ id: "old", chat: "chat-1", state: "archived" }),
      ],
    });
    const Under = () => (
      <ul>
        {(useCodingByChat().get("chat-1") ?? []).map((thread) => (
          <CodingSubthreadRow key={thread.id} thread={thread} depth={1} />
        ))}
      </ul>
    );
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    renderWith(api, Under, "/", client);
    const hrefs = async () =>
      (await screen.findAllByRole("link")).map((link) =>
        link.getAttribute("href"),
      );
    expect(await hrefs()).toEqual(["/coding/a"]);

    // What the Worker's "sessions" broadcast makes the page do.
    api.list.mockResolvedValue({
      threads: [
        summary({ id: "a", chat: "chat-1", state: "archived" }),
        summary({ id: "old", chat: "chat-1", state: "archived" }),
      ],
    });
    await act(() =>
      client.invalidateQueries({ queryKey: ["coding", "threads"] }),
    );
    await waitFor(() => expect(screen.queryAllByRole("link")).toEqual([]));
  });
});

describe("archived coding threads in the chat list", () => {
  it("are listed under Done, and live ones are not", async () => {
    const { api } = fakeApi();
    api.list.mockResolvedValue({
      threads: [
        summary({ id: "live", task: "Still going", state: "idle" }),
        summary({ id: "old", task: "Finished long ago", state: "archived" }),
      ],
    });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    client.setQueryData(sessionsQuery().queryKey, []);
    renderWith(
      api,
      () => <ChatsPanel awaitingApproval={new Set()} />,
      "/",
      client,
    );
    const archived = await screen.findByRole("region", { name: "Done" });
    fireEvent.click(within(archived).getByRole("button"));
    expect(within(archived).getByRole("link").getAttribute("href")).toBe(
      "/coding/old",
    );
    expect(screen.queryByText("Still going")).toBeNull();
  });

  it("starts every nested subthread list folded", async () => {
    const { api } = fakeApi();
    api.list.mockResolvedValue({ threads: [] });
    const chat = (id: string, overrides: Partial<Session> = {}): Session => ({
      id,
      title: id,
      createdAt: 1,
      updatedAt: 1,
      busy: false,
      responseAt: null,
      unread: false,
      done: true,
      agent: { id: "a_pim", name: "Pim" },
      ...overrides,
    });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    client.setQueryData(sessionsQuery().queryKey, [
      chat("parent"),
      chat("child", {
        startedBy: {
          session: "parent",
          agent: { id: "a_pim", name: "Pim" },
          task: "t",
          state: "completed",
        },
      }),
    ]);
    renderWith(
      api,
      () => <ChatsPanel awaitingApproval={new Set()} />,
      "/",
      client,
    );
    const archived = await screen.findByRole("region", { name: "Done" });
    fireEvent.click(within(archived).getByRole("button", { name: /Done/ }));
    expect(within(archived).getByText("parent")).toBeTruthy();
    expect(within(archived).queryByText("child")).toBeNull();
  });
});

describe("marks in the chat list", () => {
  it("show unread responses on active chats but not on Done ones", async () => {
    const { api } = fakeApi();
    api.list.mockResolvedValue({ threads: [] });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    const chat = (id: string, done: boolean) => ({
      id,
      title: id,
      busy: false,
      createdAt: 1,
      updatedAt: 2,
      responseAt: 2,
      unread: true,
      done,
      visit: { username: "ada", available: true },
    });
    client.setQueryData(sessionsQuery().queryKey, [
      chat("live-chat", false),
      chat("old-chat", true),
    ]);
    renderWith(
      api,
      () => <ChatsPanel awaitingApproval={new Set()} />,
      "/",
      client,
    );
    const archived = await screen.findByRole("region", { name: "Done" });
    fireEvent.click(within(archived).getByRole("button"));
    expect(within(archived).getByText("old-chat")).toBeTruthy();
    expect(within(archived).queryByLabelText("Unread response")).toBeNull();
    expect(screen.getAllByLabelText("Unread response")).toHaveLength(1);
  });

  it("show a busy chat waiting for the person's approval as waiting for them, not working", async () => {
    const { api } = fakeApi();
    api.list.mockResolvedValue({ threads: [] });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    const chat = (id: string) => ({
      id,
      title: id,
      busy: true,
      createdAt: 1,
      updatedAt: 2,
      responseAt: 2,
      unread: false,
      archived: false,
      visit: { username: "ada", available: true },
    });
    client.setQueryData(sessionsQuery().queryKey, [
      chat("asking"),
      chat("at-work"),
    ]);
    renderWith(
      api,
      () => <ChatsPanel awaitingApproval={new Set(["asking"])} />,
      "/",
      client,
    );
    const row = (name: string) =>
      screen.getByText(name).closest("li") as HTMLElement;
    await screen.findByText("asking");
    expect(
      within(row("asking")).getByLabelText("Waiting for your approval"),
    ).toBeTruthy();
    expect(within(row("asking")).queryByLabelText("Working")).toBeNull();
    expect(within(row("at-work")).getByLabelText("Working")).toBeTruthy();
  });
});

describe("connecting with an API key", () => {
  const VIBE_KEY = "mistral-SECRET-0123456789abcdef";
  const AMP_KEY = "sgamp_user_SECRET_0123456789";
  const keyApi = (
    harness: "mistral-vibe" | "amp",
    thread?: CodingThreadView,
  ) => {
    const { api } = fakeApi(thread);
    vi.mocked(api.vault.status).mockResolvedValue({
      ...notConnected(),
      harness,
    });
    return api;
  };

  it("offers Mistral Vibe in the start form, saves its key from a masked field, and says it's connected at once, never showing the key again", async () => {
    const api = keyApi("mistral-vibe");
    renderWith(api, CodingPage, "/coding");
    fireEvent.click(await screen.findByRole("radio", { name: "Mistral Vibe" }));
    const region = await screen.findByRole("region", {
      name: "Connect Mistral Vibe",
    });
    const panel = within(region);
    expect(await panel.findByText("Not connected")).toBeTruthy();
    expect(region.querySelector("[data-harness='mistral-vibe']")).toBeTruthy();
    const disclosure = HARNESS_DISCLOSURES["mistral-vibe"];
    expect(panel.getByText(disclosure.title)).toBeTruthy();
    for (const paragraph of disclosure.paragraphs) {
      expect(panel.getByText(paragraph)).toBeTruthy();
    }
    // Where to make a key, opening apart from Pim.
    const link = panel.getByRole("link", {
      name: /console\.mistral\.ai/,
    }) as HTMLAnchorElement;
    expect(link.href).toBe("https://console.mistral.ai/api-keys");
    expect(link.target).toBe("_blank");
    expect(link.rel).toBe("noopener noreferrer");
    // Its subscription sign-in is offered first, with the key as the other way (below, as Muse Code's is).
    expect(
      panel.getByRole("button", { name: "Connect Mistral Vibe" }),
    ).toBeTruthy();

    const field = panel.getByLabelText("API key") as HTMLInputElement;
    expect(field.type).toBe("password");
    const save = panel.getByRole("button", {
      name: "Save",
    }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    // The server's answer says which way Mistral Vibe is connected.
    vi.mocked(api.vault.saveApiKey).mockResolvedValue({
      harness: "mistral-vibe",
      connected: true,
      updatedAt: 1,
      byteLength: null,
      method: "api_key",
    });
    fireEvent.change(field, { target: { value: `  ${VIBE_KEY}  ` } });
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() =>
      expect(api.vault.saveApiKey).toHaveBeenCalledWith(
        "mistral-vibe",
        VIBE_KEY,
      ),
    );
    // Connected straight from the answer, without the page loading again or the status being asked.
    expect(await panel.findByText("Connected")).toBeTruthy();
    expect(
      panel.getByText(
        "Coding threads that use Mistral Vibe run with your key. Pim won't show it again.",
      ),
    ).toBeTruthy();
    expect(panel.queryByLabelText("API key")).toBeNull();
    expect(document.body.innerHTML).not.toContain("SECRET");

    // A thread can be started on it.
    fireEvent.change(screen.getByRole("textbox", { name: /Repository/ }), {
      target: { value: "https://github.com/acme/widgets" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: /Task/ }), {
      target: { value: "Fix it" },
    });
    typeModel("mistral-medium-3.5");
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(api.start).toHaveBeenCalledTimes(1));
    expect(api.start.mock.calls[0]?.[0]).toMatchObject({
      harness: "mistral-vibe",
      profile: { providerId: "mistral-vibe", model: "mistral-medium-3.5" },
    });
  });

  it("saves the key with Save or Enter without submitting the start form, and nests no form in a form", async () => {
    const api = keyApi("mistral-vibe");
    renderWith(api, CodingPage, "/coding");
    fireEvent.click(await screen.findByRole("radio", { name: "Mistral Vibe" }));
    const panel = within(
      await screen.findByRole("region", { name: "Connect Mistral Vibe" }),
    );
    expect(document.querySelector("form form")).toBeNull();
    const startForm = document.querySelector("form") as HTMLFormElement;
    const submitted = vi.fn((event: Event) => event.preventDefault());
    startForm.addEventListener("submit", submitted);

    const field = await panel.findByLabelText("API key");
    fireEvent.change(field, { target: { value: VIBE_KEY } });
    fireEvent.click(panel.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.vault.saveApiKey).toHaveBeenCalledTimes(1));
    expect(await panel.findByText("Connected")).toBeTruthy();
    expect(submitted).not.toHaveBeenCalled();

    fireEvent.click(panel.getByRole("button", { name: "Disconnect" }));
    const again = await panel.findByLabelText("API key");
    fireEvent.change(again, { target: { value: VIBE_KEY } });
    fireEvent.keyDown(again, { key: "Enter" });
    await waitFor(() => expect(api.vault.saveApiKey).toHaveBeenCalledTimes(2));
    expect(submitted).not.toHaveBeenCalled();
    expect(api.start).not.toHaveBeenCalled();
  });

  it("asks an Amp thread waiting for its token to connect, goes on with it once saved, and disconnects", async () => {
    const api = keyApi(
      "amp",
      view({
        harness: "amp",
        state: "waiting_input",
        stateReason: "login_required",
      }),
    );
    threadPage(api);
    expect(
      await screen.findByText("Amp needs you to connect your account."),
    ).toBeTruthy();
    const panel = within(
      await screen.findByRole("region", { name: "Connect Amp" }),
    );
    expect(await panel.findByText("Not connected")).toBeTruthy();
    expect(
      (panel.getByRole("link", { name: /ampcode\.com/ }) as HTMLAnchorElement)
        .href,
    ).toBe("https://ampcode.com/settings");
    const field = panel.getByLabelText("Access token") as HTMLInputElement;
    expect(field.type).toBe("password");
    const threadCalls = vi.mocked(api.thread).mock.calls.length;
    fireEvent.change(field, { target: { value: AMP_KEY } });
    fireEvent.click(panel.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(api.vault.saveApiKey).toHaveBeenCalledWith("amp", AMP_KEY),
    );
    expect(await panel.findByText("Connected")).toBeTruthy();
    // The thread, which goes on now, is asked for again.
    await waitFor(() =>
      expect(vi.mocked(api.thread).mock.calls.length).toBeGreaterThan(
        threadCalls,
      ),
    );
    expect(document.body.innerHTML).not.toContain("SECRET");

    vi.mocked(api.vault.disconnect).mockResolvedValue({
      ...notConnected(),
      harness: "amp",
    });
    fireEvent.click(panel.getByRole("button", { name: "Disconnect" }));
    await waitFor(() =>
      expect(api.vault.disconnect).toHaveBeenCalledWith("amp"),
    );
    expect(await panel.findByText("Not connected")).toBeTruthy();
    expect(
      (panel.getByLabelText("Access token") as HTMLInputElement).value,
    ).toBe("");
  });

  it("starts Amp on Orbs using the existing Connect field", async () => {
    const api = keyApi("amp");
    renderWith(api, CodingPage, "/coding");
    fireEvent.click(await screen.findByRole("radio", { name: "Amp" }));
    expect(
      await screen.findByRole("region", { name: "Connect Amp" }),
    ).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: /Repository/ }), {
      target: { value: "https://github.com/acme/widgets" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: /Task/ }), {
      target: { value: "Fix it" },
    });
    // Amp's model is named with its provider.
    typeModel("gpt-6.1-sol");
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    expect(screen.getByText("Write the model as provider/model.")).toBeTruthy();
    expect(api.start).not.toHaveBeenCalled();
    typeModel("openai/gpt-6.1-sol");
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(api.start).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.start).mock.calls[0]?.[0]).toMatchObject({
      harness: "amp",
      provider: "orbs",
      profile: { providerId: "openai", model: "gpt-6.1-sol" },
    });
  });

  it("says why a key was refused, keeping the field to fix it", async () => {
    const api = keyApi("amp");
    vi.mocked(api.vault.saveApiKey).mockRejectedValue(
      new ApiError(400, "This key should start with sgamp_", null),
    );
    renderWith(api, CodingPage, "/coding");
    fireEvent.click(await screen.findByRole("radio", { name: "Amp" }));
    const panel = within(
      await screen.findByRole("region", { name: "Connect Amp" }),
    );
    fireEvent.change(await panel.findByLabelText("Access token"), {
      target: { value: VIBE_KEY },
    });
    fireEvent.click(panel.getByRole("button", { name: "Save" }));
    expect((await panel.findByRole("alert")).textContent).toBe(
      "This key should start with sgamp_",
    );
    expect(panel.getByText("Not connected")).toBeTruthy();
    expect(panel.getByLabelText("Access token")).toBeTruthy();
    expect(document.body.textContent).not.toContain("SECRET");
  });
});

describe("the environment", () => {
  const env = (overrides: Partial<CodingEnvironment>): CodingEnvironment => ({
    ...noEnvironment,
    ...overrides,
  });
  const chip = async (environment: CodingEnvironment, thread = {}) => {
    const fake = fakeApi(view({ environment, ...thread }));
    threadPage(fake.api);
    const button = await screen.findByRole("button", {
      name: /^Environment: .*Show details$/,
    });
    return { ...fake, button };
  };

  it("names each state in the chip", async () => {
    const ago = Date.now() - 3 * 3600_000;
    expect(
      (await chip(env({ state: "cached", builtAt: ago }))).button.textContent,
    ).toBe("Environment: cached · 3 hours ago");
    cleanup();
    expect((await chip(env({ state: "building" }))).button.textContent).toBe(
      "Environment: building…",
    );
    cleanup();
    expect((await chip(env({ state: "restoring" }))).button.textContent).toBe(
      "Environment: restoring…",
    );
    cleanup();
    expect((await chip(env({ state: "failed" }))).button.textContent).toBe(
      "Environment: setup failed",
    );
    cleanup();
    const none = await chip(env({ state: "none" }));
    expect(none.button.textContent).toBe("Environment: none");
    expect(none.button.className).toContain("text-muted-foreground");
  });

  it("shows the timings and the failure as text, never as markup", async () => {
    const { button } = await chip(
      env({
        state: "failed",
        source: "settings",
        provisionMs: 1500,
        setupMs: 42000,
        error: "<img src=x onerror=alert(1)> npm ERR!",
      }),
    );
    fireEvent.click(button);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("<img src=x onerror=alert(1)> npm ERR!");
    expect(alert.querySelector("img")).toBeNull();
    expect(
      screen.getByText("Workspace and checkout").nextSibling?.textContent,
    ).toBe("1.5 s");
    expect(screen.getByText("Setup").nextSibling?.textContent).toBe("42 s");
    expect(screen.queryByText("Restore")).toBeNull();
  });

  it("lists the toolchains and dependencies set up from the repository's files, what failed and why, and its checks", async () => {
    const { button } = await chip(
      env({
        state: "cached",
        builtAt: null,
        readyFrom: "setup",
        toolchains: [
          {
            tool: "go",
            version: "1.22.5",
            source: "manifest",
            from: "go.mod",
            status: "failed",
            error:
              "`mise use --global --yes go@1.22.5` exited 1: <b>offline</b>",
          },
          {
            tool: "node",
            version: null,
            source: "image",
            from: "package.json",
            status: "present",
          },
        ],
        dependencies: [
          {
            tool: "go",
            command: "go mod download",
            from: "go.sum",
            status: "skipped",
          },
        ],
        testCommands: [
          { command: "make test", source: "make", from: "Makefile" },
          {
            command: "go vet ./...",
            source: "ci",
            from: ".gitea/workflows/ci.yml",
          },
        ],
        notes: [
          ".gitea/workflows/ci.yml starts the services postgres, which aren't running here",
        ],
      }),
    );
    // The chip warns, and says how many steps failed: the image's Node is no step.
    expect(button.className).toContain("text-destructive");
    expect(button.getAttribute("aria-label")).toBe(
      "Environment: cached · 2 of 2 setup steps failed. Show details",
    );
    fireEvent.click(button);
    await screen.findByText("Toolchains");
    expect(screen.getByText("Set up in this workspace.")).toBeTruthy();
    const row = (text: string | RegExp) =>
      screen.getByText(text).closest("li") as HTMLElement;
    const go = row(/^go 1\.22\.5/);
    expect(go.textContent).toContain("from go.mod");
    expect(within(go).getByText("failed").className).toContain(
      "text-destructive",
    );
    // The failure is the repository's text, shown as text.
    expect(within(go).getByText(/exited 1/).textContent).toBe(
      "`mise use --global --yes go@1.22.5` exited 1: <b>offline</b>",
    );
    expect(go.querySelector("b")).toBeNull();
    expect(within(row(/^node/)).getByText("in the image")).toBeTruthy();
    expect(within(row("go mod download")).getByText("skipped")).toBeTruthy();
    expect(row("go vet ./...").textContent).toBe(
      "go vet ./... from .gitea/workflows/ci.yml",
    );
    expect(screen.getByText(/starts the services postgres/)).toBeTruthy();
  });

  it("says when the environment came from a cached snapshot", async () => {
    const { button } = await chip(
      env({
        state: "cached",
        builtAt: 1,
        readyFrom: "snapshot",
        toolchains: [
          {
            tool: "python",
            version: "3.12",
            source: "mise",
            from: "mise.toml",
            status: "cached",
          },
        ],
      }),
    );
    expect(button.className).not.toContain("text-destructive");
    fireEvent.click(button);
    expect(
      await screen.findByText("Restored from a cached snapshot."),
    ).toBeTruthy();
    expect(screen.getByText("cached")).toBeTruthy();
  });

  it("says a failed setup in a banner with its error, and retries it", async () => {
    const error = "The setup script exited 3: fail-me";
    const { api } = await chip(env({ state: "failed", error }), {
      stateReason: "environment_failed",
      stateDetail: error,
    });
    expect(
      await screen.findByText("The environment's setup failed."),
    ).toBeTruthy();
    expect(screen.getAllByText(error).length).toBeGreaterThan(0);
    expect(api.rebuildEnvironment).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(api.rebuildEnvironment).toHaveBeenCalledWith("t1"),
    );
    await waitFor(() =>
      expect(screen.queryByText("The environment's setup failed.")).toBeNull(),
    );
  });

  it("rebuilds only after the person confirms, and shows the new state", async () => {
    const { api, button } = await chip(env({ state: "cached", builtAt: 1 }));
    fireEvent.click(button);
    fireEvent.click(
      await screen.findByRole("button", { name: "Rebuild environment" }),
    );
    expect(
      screen.getByText(
        "Re-runs the setup script and replaces the cached environment.",
      ),
    ).toBeTruthy();
    expect(api.rebuildEnvironment).not.toHaveBeenCalled();
    const group = screen.getByRole("group");
    fireEvent.click(
      within(group).getByRole("button", { name: "Rebuild environment" }),
    );
    await waitFor(() =>
      expect(api.rebuildEnvironment).toHaveBeenCalledWith("t1"),
    );
    await waitFor(() =>
      expect(button.textContent).toBe("Environment: building…"),
    );
  });

  it("says a turn in progress is why it can't rebuild, and explains a 409", async () => {
    const running = await chip(env({ state: "cached", builtAt: 1 }), {
      state: "running",
      currentOperation: "op",
    });
    fireEvent.click(running.button);
    expect(
      (
        (await screen.findByRole("button", {
          name: "Rebuild environment",
        })) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    cleanup();

    const building = await chip(env({ state: "building" }));
    fireEvent.click(building.button);
    expect(
      (
        (await screen.findByRole("button", {
          name: "Rebuild environment",
        })) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    cleanup();

    const idle = await chip(env({ state: "cached", builtAt: 1 }));
    idle.api.rebuildEnvironment.mockRejectedValue(
      new ApiError(409, "A turn is running", { code: "conflict" }),
    );
    fireEvent.click(idle.button);
    fireEvent.click(
      await screen.findByRole("button", { name: "Rebuild environment" }),
    );
    fireEvent.click(
      within(screen.getByRole("group")).getByRole("button", {
        name: "Rebuild environment",
      }),
    );
    expect((await screen.findByRole("alert")).textContent).toContain(
      "A turn is running, so it can't be rebuilt now",
    );
  });

  describe("the setup script", () => {
    const open = async (script: string | null) => {
      const fake = await chip(env({ state: "none" }));
      fake.api.repoSettings.mockResolvedValue({
        repo: "acme/widgets",
        setupScript: script,
        updatedAt: script === null ? null : 1,
      });
      fireEvent.click(fake.button);
      fireEvent.click(
        await screen.findByRole("button", { name: "Edit setup script" }),
      );
      const box = (await screen.findByRole("textbox", {
        name: "Setup script",
      })) as HTMLTextAreaElement;
      await waitFor(() => expect(box.value).toBe(script ?? ""));
      return { ...fake, box };
    };

    it("loads, saves and clears the repository's script", async () => {
      const { api, box } = await open("npm ci");
      expect(api.repoSettings).toHaveBeenCalledWith(
        "https://github.com/acme/widgets",
      );
      expect(screen.getByText(/\.pim\/setup\.sh is used/)).toBeTruthy();
      fireEvent.change(box, { target: { value: "pnpm i" } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await waitFor(() =>
        expect(api.setRepoSettings).toHaveBeenCalledWith(
          "https://github.com/acme/widgets",
          "pnpm i",
        ),
      );
      expect((await screen.findByRole("status")).textContent).toBe("Saved");
      fireEvent.click(screen.getByRole("button", { name: "Clear" }));
      await waitFor(() =>
        expect(api.setRepoSettings).toHaveBeenLastCalledWith(
          "https://github.com/acme/widgets",
          null,
        ),
      );
      await waitFor(() => expect(box.value).toBe(""));
    });

    it("refuses a script over 64 KiB, counting bytes", async () => {
      const { api, box } = await open(null);
      // 40,000 characters of 2 bytes each is over the limit, though under it as characters.
      fireEvent.change(box, { target: { value: "é".repeat(40000) } });
      expect((await screen.findByRole("alert")).textContent).toContain(
        "at most 64 KiB",
      );
      expect(
        (screen.getByRole("button", { name: "Save" }) as HTMLButtonElement)
          .disabled,
      ).toBe(true);
      fireEvent.change(box, { target: { value: "é".repeat(32768) } });
      expect(
        (screen.getByRole("button", { name: "Save" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false);
      expect(api.setRepoSettings).not.toHaveBeenCalled();
    });
  });
});

describe("live coding activity", () => {
  const activity = {
    running: true,
    lastActivityAt: Date.now() - 1000000,
    current: [
      {
        name: "test",
        summary: "command=vitest run",
        startedAt: Date.now() - 1000000,
        elapsedMs: 1000000,
        timeoutMs: 900000,
      },
    ],
    steps: [],
    stalls: [{ key: "test:1", reason: "past declared timeout", since: 1 }],
  };
  it("shows the command, elapsed time, last activity and stalled badge on the list", async () => {
    const { api } = fakeApi();
    api.list.mockResolvedValue({
      threads: [summary({ state: "running", activity })],
    });
    renderWith(api, CodingPage);
    await screen.findByText("Stalled");
    expect(screen.getByText(/command=vitest run/)).toBeTruthy();
    expect(screen.getByRole("status").textContent).toMatch(/10\d{2} s/);
    expect(screen.getByText(/Last activity:/)).toBeTruthy();
  });
  it("shows the same server activity on the thread page", async () => {
    const { api } = fakeApi(view({ state: "running", activity }));
    threadPage(api);
    await screen.findByText("Stalled");
    expect(screen.getByText(/command=vitest run/)).toBeTruthy();
    expect(screen.getByText(/Last activity:/)).toBeTruthy();
  });

  it("shows a personal Outpost's visible projects folder when selected as destination", async () => {
    const { api } = fakeApi();
    const withDestinations = {
      ...api,
      destinations: vi.fn(async () => ({
        pools: [],
        outposts: [
          {
            computerId: "pc1",
            name: "Studio Mac",
            online: true,
            availability: "online",
            platform: "darwin",
            codingProjectsDir: "/Users/ada/Developer/Pim",
            supportsCoding: true,
            blockedReason: null,
            poolId: "outpost-ada-pc1",
          },
        ],
      })),
    };
    renderWith(withDestinations, CodingPage);
    const select = await screen.findByRole("combobox", {
      name: /Runs on/i,
    });
    fireEvent.change(select, { target: { value: "outpost-ada-pc1" } });
    expect(
      await screen.findByText(/Projects folder: \/Users\/ada\/Developer\/Pim/),
    ).toBeTruthy();
  });
});
