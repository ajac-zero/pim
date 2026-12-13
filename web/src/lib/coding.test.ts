import type { AgentEvent, EntryRecord } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import {
  type CodingStreamMessage,
  type CodingThreadState,
  type CodingThreadSummary,
  codingByChat,
  codingStateBadge,
  codingUnread,
  EMPTY_LIVE,
  inlineSpans,
  type LiveTranscript,
  mergeMessages,
  ndjson,
  projectCodingEntries,
  reduceLive,
  splitSuggestedReplies,
  startInput,
  startProblems,
  startProfile,
  stateReasonKey,
  transcriptRows,
  writingMessage,
} from "~/lib/coding";

const user = (id: string, text: string) =>
  ({
    id,
    conversationId: "c",
    kind: "pi.message",
    model: [{ role: "user", content: text, timestamp: 1 }],
  }) as unknown as EntryRecord;

const assistant = (id: string, content: unknown[]) =>
  ({
    id,
    conversationId: "c",
    kind: "pi.message",
    model: [
      {
        role: "assistant",
        content,
        api: "faux",
        provider: "faux",
        model: "faux",
        stopReason: "stop",
        timestamp: 2,
        usage: {},
      },
    ],
  }) as unknown as EntryRecord;

const toolResult = (
  id: string,
  callId: string,
  text: string,
  isError = false,
) =>
  ({
    id,
    conversationId: "c",
    kind: "pi.message",
    model: [
      {
        role: "toolResult",
        toolCallId: callId,
        toolName: "test",
        content: [{ type: "text", text }],
        isError,
        timestamp: 3,
      },
    ],
  }) as unknown as EntryRecord;

const snapshot = (entries: EntryRecord[], extra = {}): CodingStreamMessage =>
  ({
    type: "snapshot",
    entries,
    tools: [],
    compactions: [],
    inbox: [],
    agent: {},
    usage: {},
    ...extra,
  }) as unknown as CodingStreamMessage;

const events = (...list: unknown[]): CodingStreamMessage => ({
  type: "events",
  events: list as AgentEvent[],
});

const fold = (messages: CodingStreamMessage[]): LiveTranscript =>
  messages.reduce(reduceLive, EMPTY_LIVE);

describe("the live transcript", () => {
  const task = user("1", "Fix the flaky date test");
  const call = assistant("2", [
    { type: "text", text: "Running the tests first." },
    {
      type: "toolCall",
      id: "call-1",
      name: "test",
      arguments: { command: "pnpm test" },
    },
  ]);
  const result = toolResult("3", "call-1", "1 failed, 12 passed", true);

  it("keeps one row per entry however often the stream repeats it, reconnects included", () => {
    const live = fold([
      snapshot([task, call]),
      events({ type: "message_end", entry: call }),
      events({
        type: "tool_execution_end",
        toolCallId: "call-1",
        toolName: "test",
        entry: result,
      }),
      // A reconnect's snapshot names every entry again.
      snapshot([task, call, result]),
      events({ type: "entry_appended", entry: result }),
    ]);
    expect(live.messages.map((message) => message.id)).toEqual(["1", "2", "3"]);
    const rows = transcriptRows(live.messages);
    expect(rows.map((row) => row.kind)).toEqual(["task", "text", "tool"]);
    // The result rides on its call rather than being a row of its own.
    expect(rows[2]).toMatchObject({
      kind: "tool",
      name: "test",
      result: { error: true },
    });
  });

  it("shows what the agent reasoned as a row before what it said, from the transcript's parts and the stream's entries alike", () => {
    const thought = assistant("2", [
      { type: "thinking", thinking: "The test depends on the clock." },
      { type: "text", text: "Running the tests first." },
    ]);
    const rows = transcriptRows(fold([snapshot([task, thought])]).messages);
    expect(rows.map((row) => row.kind)).toEqual(["task", "thinking", "text"]);
    expect(rows[1]).toMatchObject({
      kind: "thinking",
      text: "The test depends on the clock.",
      writing: false,
    });
    // The transcript route gives the same reasoning as a part of the message.
    expect(
      transcriptRows([
        {
          id: "2",
          role: "assistant",
          timestamp: 2,
          parts: [
            { type: "thinking", text: "The test depends on the clock." },
            { type: "text", text: "Running the tests first." },
          ],
        },
      ]).map((row) => row.kind),
    ).toEqual(["thinking", "text"]);
    // A message of nothing but reasoning is still shown; an empty one says nothing.
    expect(
      transcriptRows(
        fold([
          snapshot([
            assistant("5", [{ type: "thinking", thinking: "Hm." }]),
            assistant("6", [{ type: "thinking", thinking: "  " }]),
          ]),
        ]).messages,
      ).map((row) => row.kind),
    ).toEqual(["thinking"]);
  });

  it("calls the person's later messages steers", () => {
    const rows = transcriptRows(
      fold([snapshot([task, call, user("4", "Only touch src/date.ts")])])
        .messages,
    );
    expect(rows.filter((row) => row.kind === "task")).toHaveLength(1);
    expect(rows.at(-1)).toMatchObject({
      kind: "steer",
      text: "Only touch src/date.ts",
    });
  });

  it("shows a steer the agent has not read yet as queued, and it becomes an ordinary steer once delivered", () => {
    const base = fold([snapshot([task, call])]).messages;
    const queued = {
      id: "steer:op-1",
      role: "user" as const,
      timestamp: 2,
      steerQueued: true as const,
      parts: [{ type: "text" as const, text: "Only touch src/date.ts" }],
    };
    const waiting = transcriptRows([...base, queued]);
    expect(waiting.at(-1)).toMatchObject({
      kind: "steer",
      text: "Only touch src/date.ts",
      queued: true,
    });
    // Delivered: the transcript route gives the real user message instead, an ordinary steer row.
    const delivered = {
      id: "4",
      role: "user" as const,
      timestamp: 3,
      parts: [{ type: "text" as const, text: "Only touch src/date.ts" }],
    };
    const read = transcriptRows([...base, delivered]);
    expect(read.at(-1)).toMatchObject({
      kind: "steer",
      text: "Only touch src/date.ts",
    });
    expect((read.at(-1) as { queued?: boolean }).queued).toBeUndefined();
    expect(read.filter((row) => row.kind === "task")).toHaveLength(1);
  });

  it("replaces a queued steer's live entry with its delivered message, under the same id", () => {
    const queuedEntry = {
      id: "steer:op-1",
      conversationId: "c",
      kind: "steer.queued",
      model: [
        { role: "user", content: "Only touch src/date.ts", timestamp: 2 },
      ],
    } as unknown as EntryRecord;
    const deliveredEntry = {
      id: "steer:op-1",
      conversationId: "c",
      kind: "pi.message",
      model: [
        { role: "user", content: "Only touch src/date.ts", timestamp: 3 },
      ],
    } as unknown as EntryRecord;
    const queued = projectCodingEntries([queuedEntry]);
    expect(queued).toMatchObject([
      { id: "steer:op-1", role: "user", steerQueued: true },
    ]);
    const merged = mergeMessages(
      queued,
      projectCodingEntries([deliveredEntry]),
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ id: "steer:op-1", role: "user" });
    expect(merged[0]?.steerQueued).toBeUndefined();
  });

  it("shows a budget stop as a notice", () => {
    const stop = {
      id: "5",
      conversationId: "c",
      kind: "app.budget_stop",
      data: { budgetUsd: 3, spentUsd: 3.0123 },
    } as unknown as EntryRecord;
    const rows = transcriptRows(fold([snapshot([task, stop])]).messages);
    expect(rows[1]).toEqual({
      key: "5",
      kind: "notice",
      text: "Stopped: the thread spent $3.01 of its $3 budget.",
    });
    // A CLI harness that estimates no cost is stopped at its token ceiling, and says so in tokens, not dollars.
    const ceiling = {
      ...stop,
      data: {
        budgetUsd: 3,
        spentUsd: 0,
        tokens: 3_012_345,
        tokenCeiling: 3_000_000,
      },
    } as unknown as EntryRecord;
    expect(
      transcriptRows(fold([snapshot([task, ceiling])]).messages)[1],
    ).toMatchObject({
      text: "Stopped: the thread used 3,012,345 of the 3,000,000 tokens its $3 budget allows.",
    });
  });

  it("follows a message being written and drops it once written", () => {
    const started = fold([
      snapshot([task]),
      events(
        { type: "run_start", inputs: [] },
        {
          type: "message_start",
          message: { role: "assistant", content: [], timestamp: 2 },
        },
        {
          type: "message_update",
          changes: [
            {
              type: "text_start",
              contentIndex: 0,
              block: { type: "text", text: "" },
            },
            { type: "text_delta", contentIndex: 0, delta: "Look" },
            { type: "text_delta", contentIndex: 0, delta: "ing" },
          ],
        },
      ),
    ]);
    expect(started.running).toBe(true);
    const writing = writingMessage(started.writing);
    expect(transcriptRows(started.messages, writing).at(-1)).toMatchObject({
      kind: "text",
      text: "Looking",
      writing: true,
    });
    const done = reduceLive(
      started,
      events({
        type: "message_end",
        entry: assistant("2", [{ type: "text", text: "Looking" }]),
      }),
    );
    expect(done.writing).toBeNull();
    expect(transcriptRows(done.messages).at(-1)).toMatchObject({
      writing: false,
    });
  });

  it("collects what a command prints until it ends", () => {
    const running = fold([
      events({
        type: "tool_execution_start",
        toolCallId: "call-1",
        toolName: "bash",
        args: {},
      }),
      { type: "output", tool: "bash", callId: "call-1", data: "line 1\n" },
      { type: "output", tool: "bash", callId: "call-1", data: "line 2\n" },
    ]);
    expect(running.tools).toEqual([
      { callId: "call-1", name: "bash", output: "line 1\nline 2\n" },
    ]);
    const ended = reduceLive(
      running,
      events({
        type: "tool_execution_end",
        toolCallId: "call-1",
        toolName: "bash",
      }),
    );
    expect(ended.tools).toEqual([]);
  });

  it("builds a CLI harness's message from its pieces until the whole message is appended", () => {
    const writing = fold([
      { type: "partial", kind: "thinking", text: "The test " },
      { type: "partial", kind: "thinking", text: "uses local time." },
      { type: "partial", kind: "text", text: "Pinning " },
      { type: "partial", kind: "text", text: "the zone." },
    ]);
    expect(writing.writing?.content).toEqual([
      { type: "thinking", thinking: "The test uses local time." },
      { type: "text", text: "Pinning the zone." },
    ]);
    const appended = reduceLive(
      writing,
      events({
        type: "entry_appended",
        entry: assistant("2", [{ type: "text", text: "Pinning the zone." }]),
      }),
    );
    expect(appended.writing).toBeNull();
    expect(transcriptRows(appended.messages).at(-1)).toMatchObject({
      kind: "text",
      text: "Pinning the zone.",
      writing: false,
    });
  });
});

describe("the stream's lines", () => {
  it("reads objects split across chunks, skips a bad line, and keeps a last line without a newline", async () => {
    const encoder = new TextEncoder();
    const chunks = [
      '{"type":"a"}\n{"ty',
      'pe":"b"}\nnot json\n\n',
      '{"type":"c"}',
    ];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    });
    const seen: unknown[] = [];
    for await (const value of ndjson(body)) seen.push(value);
    expect(seen).toEqual([{ type: "a" }, { type: "b" }, { type: "c" }]);
  });
});

describe("the start form", () => {
  const form = {
    repo: "https://github.com/acme/widgets",
    ref: "",
    task: "Fix the flaky date test",
    budget: "",
    modelProvider: "openai",
    model: "gpt-5.5",
  };

  const base = () => ({ ...form });

  it("asks for a GitHub repository and a task", () => {
    expect(startProblems({ ...form, repo: "", task: " " })).toEqual({
      repo: "codingRepoMissing",
      task: "codingTaskMissing",
    });
    for (const repo of [
      "acme/widgets",
      "http://github.com/acme/widgets",
      "https://github.com/acme",
      "https://github.com/acme/widgets/tree/main",
    ]) {
      expect(startProblems({ ...form, repo }).repo).toBe("codingRepoInvalid");
    }
    expect(
      startProblems({ ...form, repo: "https://github.com/acme/widgets/" }),
    ).toEqual({});
    expect(startProblems({ ...form, task: "x".repeat(2001) }).task).toBe(
      "codingTaskTooLong",
    );
  });

  it("asks for the model, which no harness has a default for", () => {
    // Pi's is one of the space's models, chosen with its provider.
    expect(startProblems({ ...form, model: "" }).model).toBe(
      "codingModelMissing",
    );
    expect(startProblems({ ...form, modelProvider: "" }).model).toBe(
      "codingModelMissing",
    );
    expect(startProblems({ ...form, model: "  " }).model).toBe(
      "codingModelMissing",
    );
    // A CLI's is typed, with no provider to choose.
    const { modelProvider: _, ...typed } = form;
    for (const harness of [
      "claude-code",
      "codex",
      "antigravity",
      "muse",
      "mistral-vibe",
    ] as const) {
      expect(startProblems({ ...typed, harness, model: "" }).model).toBe(
        "codingModelMissing",
      );
      expect(startProblems({ ...typed, harness })).toEqual({});
    }
    // Amp's is written as provider/model.
    expect(startProblems({ ...typed, harness: "amp", model: "" }).model).toBe(
      "codingModelMissing",
    );
    for (const model of ["gpt-6.1-sol", "/gpt-6.1-sol", "openai/"]) {
      expect(startProblems({ ...typed, harness: "amp", model }).model).toBe(
        "codingAmpModelInvalid",
      );
    }
    expect(
      startProblems({ ...typed, harness: "amp", model: "openai/gpt-6.1-sol" }),
    ).toEqual({});
  });

  it("names the model as each harness takes it", () => {
    expect(startProfile(form)).toEqual({
      providerId: "openai",
      model: "gpt-5.5",
    });
    expect(startProfile({ ...form, modelProvider: undefined })).toBeNull();
    expect(startProfile({ ...form, model: "" })).toBeNull();
    expect(
      startProfile({ ...form, harness: "claude-code", model: " sonnet " }),
    ).toEqual({ providerId: "claude-code", model: "sonnet" });
    expect(
      startProfile({ ...form, harness: "antigravity", model: "gemini-4-neon" }),
    ).toEqual({ providerId: "antigravity", model: "gemini-4-neon" });
    expect(
      startProfile({ ...form, harness: "muse", model: " muse-ember-1.1 " }),
    ).toEqual({ providerId: "meta", model: "muse-ember-1.1" });
    expect(
      startProfile({ ...form, harness: "amp", model: "openai/gpt-6.1-sol" }),
    ).toEqual({ providerId: "openai", model: "gpt-6.1-sol" });
    expect(
      startProfile({ ...form, harness: "amp", model: "smart" }),
    ).toBeNull();
  });

  it("takes a budget only above zero", () => {
    for (const budget of ["0", "-1", "abc"]) {
      expect(startProblems({ ...form, budget }).budget).toBe(
        "codingBudgetInvalid",
      );
    }
    expect(startProblems({ ...form, budget: "0.5" })).toEqual({});
  });

  it("sends only what was given, trimmed", () => {
    expect(
      startInput(
        {
          repo: " https://github.com/acme/widgets/ ",
          ref: " ",
          task: " Fix it ",
          budget: "5",
          modelProvider: "own:p1",
          model: " local ",
        },
        "op-1",
      ),
    ).toEqual({
      repo: "https://github.com/acme/widgets",
      task: "Fix it",
      budgetUsd: 5,
      profile: { providerId: "own:p1", model: "local" },
      operationId: "op-1",
    });
    const base = {
      repo: "https://github.com/acme/widgets",
      ref: "",
      task: "Fix it",
      budget: "",
      modelProvider: "openai",
      model: "gpt-5.5",
    };
    expect(startInput({ ...base, harness: "pi" }, "op-2")).not.toHaveProperty(
      "harness",
    );
    expect(
      startInput({ ...base, harness: "claude-code" }, "op-3"),
    ).toMatchObject({
      harness: "claude-code",
      profile: { providerId: "claude-code", model: "gpt-5.5" },
    });
  });

  it("pins the pool the destination names, and leaves an unregistered outpost to registration first", () => {
    const base = {
      repo: "https://github.com/acme/widgets",
      ref: "",
      task: "Fix it",
      budget: "",
      modelProvider: "openai",
      model: "gpt-5.5",
    };
    expect(
      startInput({ ...base, destination: "compose-1" }, "op-6"),
    ).toMatchObject({
      pool: "compose-1",
    });
    expect(
      startInput({ ...base, destination: "computer:pc1" }, "op-7"),
    ).not.toHaveProperty("pool");
    expect(
      startInput(
        { ...base, destination: "computer:pc1" },
        "op-8",
        "outpost-abc",
      ),
    ).toMatchObject({ pool: "outpost-abc" });
    expect(
      startInput(
        {
          ...base,
          harness: "amp",
          model: "openai/gpt-5.5",
          destination: "compose-1",
        },
        "op-9",
      ),
    ).not.toHaveProperty("pool");
  });

  it("never builds a start without a model", () => {
    const { model: _, ...without } = base();
    expect(() => startInput(without, "op-4")).toThrow(/needs a model/);
    expect(() => startInput({ ...without, model: " " }, "op-5")).toThrow(
      /needs a model/,
    );
  });
});

describe("why a thread stopped", () => {
  it("names what an expired wait was for", () => {
    expect(stateReasonKey("queue_expired:low_disk")).toEqual({
      key: "codingReasonQueueExpired",
      reason: "low_disk",
    });
    expect(stateReasonKey(null)).toBeNull();
  });
});

describe("codingStateBadge", () => {
  it("maps each state onto the mark a chat's icon has", () => {
    const states: Record<CodingThreadState, string | null> = {
      provisioning: "setting-up",
      queued: "queued",
      running: "working",
      waiting_input: "attention",
      failed: "error",
      idle: null,
      archived: null,
    };
    for (const [state, mark] of Object.entries(states)) {
      expect(codingStateBadge(state as CodingThreadState)).toBe(mark);
    }
  });
});

describe("unread coding threads", () => {
  it("marks an idle thread whose last turn ended after it was last viewed", () => {
    expect(codingStateBadge("idle", true)).toBe("unread");
    expect(codingStateBadge("idle", false)).toBeNull();
    expect(codingStateBadge("archived", true)).toBeNull();
    // Working, attention and error keep priority.
    expect(codingStateBadge("running", true)).toBe("working");
    expect(codingStateBadge("waiting_input", true)).toBe("attention");
    expect(codingStateBadge("failed", true)).toBe("error");
  });

  it("is unread only when the last turn ended after the last view", () => {
    expect(codingUnread({ lastTurnEndedAt: null, lastSeenAt: null })).toBe(
      false,
    );
    expect(codingUnread({ lastTurnEndedAt: 5, lastSeenAt: null })).toBe(true);
    expect(codingUnread({ lastTurnEndedAt: 5, lastSeenAt: 4 })).toBe(true);
    expect(codingUnread({ lastTurnEndedAt: 5, lastSeenAt: 5 })).toBe(false);
    expect(codingUnread({ lastTurnEndedAt: 5, lastSeenAt: 9 })).toBe(false);
  });
});

describe("codingByChat", () => {
  const thread = (id: string, chat: string | null, createdAt: number) =>
    ({ id, chat, createdAt }) as CodingThreadSummary;

  it("groups threads under the chat that started them, oldest first, and leaves out the rest", () => {
    const byChat = codingByChat([
      thread("late", "a", 30),
      thread("other", "b", 20),
      thread("alone", null, 15),
      thread("early", "a", 10),
    ]);
    expect([...byChat.keys()].sort()).toEqual(["a", "b"]);
    expect(byChat.get("a")?.map((t) => t.id)).toEqual(["early", "late"]);
  });
});

describe("suggested replies", () => {
  const BLOCK =
    "<suggested-replies>\n**Push the branch** and open a PR\nMake CUDA qualifiers highlight in previews too\n</suggested-replies>";

  it("takes the block out and keeps each line as a reply, sent without its emphasis", () => {
    const { text, replies } = splitSuggestedReplies(`Done.\n\n${BLOCK}`);
    expect(text).toBe("Done.");
    expect(replies.map((reply) => reply.prompt)).toEqual([
      "Push the branch and open a PR",
      "Make CUDA qualifiers highlight in previews too",
    ]);
    expect(replies[0]?.spans).toEqual([
      { text: "Push the branch", bold: true },
      { text: " and open a PR" },
    ]);
  });

  it("drops list markers, blank lines and attributes, and reads any case", () => {
    const { text, replies } = splitSuggestedReplies(
      "Ok\n\n<Suggested-Replies kind=x>\n- one\n\n2) two `code`\n• __three__\n</SUGGESTED-REPLIES>",
    );
    expect(text).toBe("Ok");
    expect(replies.map((reply) => reply.prompt)).toEqual([
      "one",
      "two code",
      "three",
    ]);
  });

  it("leaves the tags in code, as text about them", () => {
    const fenced = `How to:\n\n\`\`\`\n${BLOCK}\n\`\`\`\n\nUse \`<suggested-replies>a</suggested-replies>\` so.`;
    expect(splitSuggestedReplies(fenced)).toEqual({
      text: fenced,
      replies: [],
    });
  });

  it("hides an unclosed block, and the start of its tag, only while the message is being written", () => {
    expect(
      splitSuggestedReplies("Done.\n\n<suggested-replies>\n**Push", true),
    ).toEqual({ text: "Done.", replies: [] });
    expect(splitSuggestedReplies("Done.\n\n<suggested-repl", true).text).toBe(
      "Done.",
    );
    expect(splitSuggestedReplies("a <b", true).text).toBe("a <b");
    const unclosed = "Done.\n\n<suggested-replies>\nPush";
    expect(splitSuggestedReplies(unclosed).text).toBe(unclosed);
  });

  it("gives a message of only suggestions an empty text, and a closed block while writing its replies", () => {
    expect(splitSuggestedReplies(BLOCK, true)).toMatchObject({
      text: "",
      replies: [{}, {}],
    });
  });

  it("reads emphasis, code and link labels, and escapes", () => {
    expect(
      inlineSpans("*a* **b _c_** `d` [e](https://x.test) \\*h\\*"),
    ).toEqual([
      { text: "a", italic: true },
      { text: " " },
      { text: "b ", bold: true },
      { text: "c", bold: true, italic: true },
      { text: " " },
      { text: "d", code: true },
      { text: " " },
      { text: "e" },
      { text: " *h*" },
    ]);
  });

  it("marks the rows it comes from", () => {
    const rows = transcriptRows([
      {
        id: "1",
        role: "assistant",
        parts: [{ type: "text", text: BLOCK }],
        timestamp: 1,
      },
    ]);
    expect(rows).toMatchObject([{ kind: "text", text: "", replies: [{}, {}] }]);
  });
});
