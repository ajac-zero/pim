import type { AgentEvent, EntryRecord } from "@earendil-works/pi-durable";
import {
  FILE_CHANGES,
  INTRODUCTION,
  REPLY_REMINDER,
} from "@pim/shared/transcript";
import { describe, expect, it } from "vitest";
import type { FunctionCallItem } from "~/lib/openresponses";
import type { AgentTask } from "~/lib/pim-api";
import {
  codingNoticeOf,
  conversationMarkdown,
  EMPTY_STREAM,
  emailOf,
  findCodemodeStep,
  layoutThread,
  noticeOf,
  projectEntry,
  projectMessage,
  reduceAll,
  type StreamState,
  type ThreadEntry,
  taskHistory,
  thinkingSince,
  type WorkApproval,
} from "~/lib/pim-view";

/* Event and entry builders. Casts keep fixtures to the fields the view reads. */

const user = (id: number, text: string, timestamp = 0): EntryRecord =>
  ({
    id,
    kind: "pi.message",
    model: [{ role: "user", content: [{ type: "text", text }], timestamp }],
  }) as unknown as EntryRecord;

const assistant = (
  id: number,
  content: unknown[],
  fields: Record<string, unknown> = {},
): EntryRecord =>
  ({
    id,
    kind: "pi.message",
    model: [{ role: "assistant", content, ...fields }],
  }) as unknown as EntryRecord;

const toolResult = (
  id: number,
  toolCallId: string,
  text: string,
  isError = false,
  timestamp?: number,
): EntryRecord =>
  ({
    id,
    kind: "pi.message",
    model: [
      {
        role: "toolResult",
        toolCallId,
        toolName: "web_fetch",
        content: [{ type: "text", text }],
        isError,
        timestamp,
      },
    ],
  }) as unknown as EntryRecord;

const snapshot = (fields: Record<string, unknown> = {}): AgentEvent =>
  ({
    type: "snapshot",
    entries: [],
    tools: [],
    compactions: [],
    inbox: [],
    agent: {},
    usage: {},
    ...fields,
  }) as unknown as AgentEvent;

const event = (fields: Record<string, unknown>) =>
  fields as unknown as AgentEvent;

/** Entries as compact strings, so expectations read like the thread. */
function describeEntries(entries: readonly ThreadEntry[]): string[] {
  return entries.map((entry) => {
    if (entry.kind === "notice") {
      return `${entry.key} notice:${entry.notice.kind} ${entry.notice.title}`;
    }
    if (entry.kind === "handoff")
      return `${entry.key} ${entry.from}: ${entry.text}`;
    const item = entry.item as unknown as Record<string, unknown>;
    switch (item.type) {
      case "message": {
        const [part] = item.content as Array<{ text: string }>;
        return `${entry.key} ${item.role}: ${part?.text}`;
      }
      case "reasoning": {
        const [part] = item.summary as Array<{ text: string }>;
        return `${entry.key} reasoning: ${part?.text}`;
      }
      case "function_call":
        return `${entry.key} call ${item.call_id} ${item.name}(${item.arguments})`;
      case "function_call_output":
        return `${entry.key} output ${item.call_id} [${item.status}]: ${item.output}`;
      default:
        return `${entry.key} ${String(item.type)}`;
    }
  });
}

/** The harness's reminder in chats from before agents answered in plain text. */
const DELIVERY_REMINDER =
  "[Delivery required] Use send_to_user to deliver your answer now.";

const run = (events: AgentEvent[], from: StreamState = EMPTY_STREAM) =>
  reduceAll(from, events);

describe("snapshot", () => {
  it("hides private delivery corrections and the introduction prompt older chats opened with without hiding the person's message", () => {
    const state = run([
      snapshot({
        entries: [
          user(1, `${INTRODUCTION} The person just joined.`),
          user(2, "Please answer."),
          user(3, DELIVERY_REMINDER),
          user(4, REPLY_REMINDER),
          user(5, `Why does it say ${INTRODUCTION}?`),
        ],
      }),
    ]);
    expect(describeEntries(state.view.entries)).toEqual([
      "2 user: Please answer.",
      `5 user: Why does it say ${INTRODUCTION}?`,
    ]);
  });

  it("projects the transcript, Pim's own inputs, and in-flight work", () => {
    const state = run([
      snapshot({
        entries: [
          { id: 0, kind: "pi.system" },
          user(1, "What's on the HN front page?"),
          assistant(2, [
            { type: "thinking", thinking: "I should fetch it." },
            { type: "text", text: "" },
            {
              type: "toolCall",
              id: "call-a",
              name: "web_fetch",
              arguments: { url: "https://news.ycombinator.com" },
            },
          ]),
          toolResult(3, "call-a", "<html>…</html>"),
          user(4, "[Scheduled task 9] Morning briefing\nSummarize my day."),
          user(5, "[From Coach]\nRun **5 km** today."),
        ],
        run: { inputs: ["s1"] },
        generation: {
          attempt: 1,
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Here's" }],
          },
        },
        tools: [
          { callId: "call-b", name: "memory_note", status: "running" },
          { callId: "call-c", name: "web_fetch", status: "done" },
        ],
        inbox: [
          { id: 2, mode: "followUp", content: "And the weather?" },
          {
            id: 3,
            mode: "steer",
            content: [
              { type: "text", text: "Only the top 3" },
              { type: "image", mimeType: "image/png", url: "/api/images/i" },
            ],
          },
          // Pim's own input and a written entry aren't the person's to change.
          { id: 4, mode: "followUp", content: "[Task update] Done." },
          { id: 5, mode: "write" },
        ],
      }),
    ]);

    expect(describeEntries(state.view.entries)).toEqual([
      "1 user: What's on the HN front page?",
      "2:0 reasoning: I should fetch it.",
      '2:2 call call-a web_fetch({"url":"https://news.ycombinator.com"})',
      "3 output call-a [completed]: <html>…</html>",
      "4 notice:schedule Morning briefing",
      "5 Coach: Run **5 km** today.",
    ]);
    expect(describeEntries(state.view.live)).toEqual([
      "live:0 assistant: Here's",
    ]);
    expect(state.view.running).toBe(true);
    expect(state.view.tools).toEqual([
      { callId: "call-b", name: "memory_note", output: "" },
    ]);
    expect(state.view.queue).toEqual([
      { id: 2, text: "And the weather?", images: 0, steer: false },
      { id: 3, text: "Only the top 3", images: 1, steer: true },
    ]);
  });

  it("keeps the images the person sent, after their text, by URL once kept", () => {
    const state = run([
      snapshot({
        entries: [
          {
            id: 1,
            kind: "pi.message",
            model: [
              {
                role: "user",
                content: [
                  {
                    type: "image",
                    data: "",
                    mimeType: "image/png",
                    url: "/api/images/a1",
                  },
                  { type: "text", text: "What is this?" },
                  {
                    type: "image",
                    data: "iVBORw0KGgo=",
                    mimeType: "image/png",
                  },
                  {
                    type: "image",
                    mimeType: "image/png",
                    mediaRef: { sha256: "b".repeat(64), bytes: 9 },
                  },
                ],
                timestamp: 0,
              },
            ],
          } as unknown as EntryRecord,
        ],
      }),
    ]);
    const [entry] = state.view.entries;
    expect(entry).toMatchObject({
      kind: "item",
      source: "user",
      item: {
        role: "user",
        content: [
          { type: "input_text", text: "What is this?" },
          { type: "input_image", image_url: "/api/images/a1" },
          {
            type: "input_image",
            image_url: "data:image/png;base64,iVBORw0KGgo=",
          },
          { type: "input_image", image_url: `/api/media/${"b".repeat(64)}` },
        ],
      },
    });
  });

  it("replaces everything a previous snapshot showed", () => {
    const first = run([
      snapshot({ entries: [user(1, "old")], run: { inputs: ["s1"] } }),
    ]);
    const second = run([snapshot({ entries: [user(5, "new")] })], first);
    expect(describeEntries(second.view.entries)).toEqual(["5 user: new"]);
    expect(second.view.running).toBe(false);
  });
});

describe("streaming", () => {
  it("builds the live message from deltas, then files it under its entry", () => {
    const streaming = run([
      snapshot({ entries: [user(1, "hi")] }),
      event({ type: "run_start", inputs: ["s1"] }),
      event({
        type: "message_start",
        message: { role: "assistant", content: [] },
      }),
      event({
        type: "message_update",
        changes: [
          {
            type: "thinking_start",
            contentIndex: 0,
            block: { type: "thinking", thinking: "" },
          },
          { type: "thinking_delta", contentIndex: 0, delta: "Greet " },
          { type: "thinking_delta", contentIndex: 0, delta: "back." },
          {
            type: "text_start",
            contentIndex: 1,
            block: { type: "text", text: "" },
          },
          { type: "text_delta", contentIndex: 1, delta: "Hel" },
        ],
      }),
      event({
        type: "message_update",
        changes: [{ type: "text_delta", contentIndex: 1, delta: "lo!" }],
      }),
    ]);

    expect(describeEntries(streaming.view.live)).toEqual([
      "live:0 reasoning: Greet back.",
      "live:1 assistant: Hello!",
    ]);
    expect(streaming.view.running).toBe(true);

    const done = run(
      [
        event({
          type: "message_end",
          entry: assistant(2, [
            { type: "thinking", thinking: "Greet back." },
            { type: "text", text: "Hello!" },
          ]),
        }),
        event({ type: "run_end", inputs: ["s1"] }),
      ],
      streaming,
    );
    expect(describeEntries(done.view.entries)).toEqual([
      "1 user: hi",
      "2:0 reasoning: Greet back.",
      "2:1 assistant: Hello!",
    ]);
    expect(done.view.live).toEqual([]);
    expect(done.view.running).toBe(false);
  });

  it("files the user's message without touching the live assistant message", () => {
    const state = run([
      snapshot(),
      event({
        type: "message_start",
        message: { role: "assistant", content: [] },
      }),
      event({
        type: "message_update",
        changes: [
          {
            type: "text_start",
            contentIndex: 0,
            block: { type: "text", text: "Wor" },
          },
        ],
      }),
      event({ type: "message_end", entry: user(7, "and another thing") }),
    ]);
    expect(describeEntries(state.view.entries)).toEqual([
      "7 user: and another thing",
    ]);
    expect(describeEntries(state.view.live)).toEqual(["live:0 assistant: Wor"]);
  });
});

describe("streaming a message Pim sends", () => {
  it("grows send_to_user's message as its arguments stream", () => {
    const state = run([
      snapshot({ entries: [user(1, "hi")] }),
      event({ type: "run_start", inputs: ["s1"] }),
      event({
        type: "message_start",
        message: { role: "assistant", content: [] },
      }),
      event({
        type: "message_update",
        changes: [
          {
            type: "toolcall_start",
            contentIndex: 0,
            block: {
              type: "toolCall",
              id: "c1",
              name: "send_to_user",
              arguments: { complete: false, message: "Hel" },
            },
          },
          {
            type: "toolcall_delta",
            contentIndex: 0,
            path: ["message"],
            delta: "lo ",
          },
        ],
      }),
      event({
        type: "message_update",
        changes: [
          {
            type: "toolcall_delta",
            contentIndex: 0,
            path: ["message"],
            delta: "there",
          },
        ],
      }),
    ]);
    expect(describeEntries(state.view.live)).toEqual([
      'live:0 call c1 send_to_user({"complete":false,"message":"Hello there"})',
    ]);
  });
});

/** Rows as compact strings: the entries each holds, by key. */
function describeRows(rows: ReturnType<typeof layoutThread>): string[] {
  return rows.map((row) =>
    row.kind === "reply"
      ? `reply ${row.key}: ${row.text}`
      : `${row.kind} ${row.key}`,
  );
}

const layout = (
  entries: EntryRecord[],
  shown: (call: FunctionCallItem) => boolean = () => false,
) =>
  describeRows(
    layoutThread(run([snapshot({ entries })]).view.entries, { shown }),
  );

describe("layoutThread", () => {
  const search = {
    type: "toolCall",
    id: "s",
    name: "web_search",
    arguments: { query: "Private search terms" },
  };
  const send = (id: string, message: string) => ({
    type: "toolCall",
    id,
    name: "send_to_user",
    arguments: { message },
  });

  it("shows explicit sends, but never private text, tool calls, or results", () => {
    expect(
      layout([
        user(1, "Weather?"),
        assistant(2, [{ type: "text", text: "Let me look." }, search]),
        toolResult(3, "s", "sunny"),
        assistant(4, [send("m", "It's sunny.")]),
        toolResult(5, "m", "Sent."),
        assistant(6, [{ type: "text", text: "Told them." }]),
      ]),
    ).toEqual(["entry 1", "reply 4:0: It's sunny."]);
  });

  it("shows the provenance the server kept with each send, and says it is unknown for a send that has none", () => {
    const neon = { provider: "ai-gateway", model: "gemini-4-neon" };
    const kept = { emitter: neon, contributors: [neon], complete: true };
    const rows = layoutThread(
      [
        ...projectMessage(
          {
            role: "assistant",
            content: [{ ...send("a", "Kept"), provenance: kept }],
          } as never,
          "2",
        ),
        ...projectMessage(
          { role: "assistant", content: [send("b", "Older")] } as never,
          "4",
        ),
      ],
      { shown: () => false },
    );
    expect(
      rows.flatMap((row) => (row.kind === "reply" ? [row.provenance] : [])),
    ).toEqual([kept, { emitter: null, contributors: [], complete: false }]);
  });

  it("times the person's message by when they sent it, and an agent's by when it finished writing it", () => {
    const rows = layoutThread(
      run([
        snapshot({
          entries: [
            user(1, "Weather?", 1_000),
            // The request started at 2 s and took 3.5 s.
            assistant(2, [send("m", "It's sunny.")], {
              timestamp: 2_000,
              durationMs: 3_500,
            }),
          ],
        }),
      ]).view.entries,
      { shown: () => false },
    );
    expect(
      rows.map((row) =>
        row.kind === "reply"
          ? row.at
          : row.kind === "entry" && row.entry.kind === "item"
            ? row.entry.at
            : null,
      ),
    ).toEqual([1_000, 5_500]);
  });

  it("never uses private text or tool activity as a fallback when no message was sent", () => {
    const entries = [
      user(1, "Weather?"),
      assistant(2, [
        { type: "thinking", thinking: "Private thought." },
        { type: "text", text: "Looking." },
        search,
      ]),
      toolResult(3, "s", "sunny"),
      assistant(4, [{ type: "text", text: "Sunny." }]),
    ];
    expect(layout(entries)).toEqual(["entry 1"]);
    const rows = layoutThread(run([snapshot({ entries })]).view.entries, {
      shown: () => false,
    });
    expect(JSON.stringify(rows)).not.toContain("Private thought");
    expect(JSON.stringify(rows)).not.toContain("Sunny.");
    expect(JSON.stringify(rows)).not.toContain("Looking.");
    expect(JSON.stringify(rows)).not.toContain("Private search terms");
    expect(JSON.stringify(rows)).not.toContain("sunny");
  });

  it("filters tool activity, private text, and reasoning from a live generation too", () => {
    const state = run([
      snapshot({
        entries: [user(1, "hi")],
        run: { inputs: ["s1"] },
        generation: {
          attempt: 1,
          message: {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "Do not expose this." },
              { type: "text", text: "Nor this." },
              search,
            ],
          },
        },
      }),
    ]);
    expect(
      describeRows(layoutThread(state.view.live, { shown: () => false })),
    ).toEqual([]);
  });

  it("keeps a progress send followed by tool work, but hides the private final answer", () => {
    expect(
      layout([
        user(1, "Find the answer."),
        assistant(2, [send("m", "I’ll look into it.")]),
        toolResult(3, "m", "Sent."),
        assistant(4, [search]),
        toolResult(5, "s", "Found it."),
        assistant(6, [
          { type: "thinking", thinking: "Compose the final." },
          { type: "text", text: "The answer is 42." },
        ]),
      ]),
    ).toEqual(["entry 1", "reply 2:0: I’ll look into it."]);
  });

  it("lets work Pim gave itself stay silent", () => {
    expect(
      layout([
        user(1, "Watch the price."),
        assistant(2, [send("m", "Will do.")]),
        toolResult(3, "m", "Sent."),
        user(4, "[Scheduled task] Check the price."),
        assistant(5, [{ type: "text", text: "Unchanged; nothing to say." }]),
      ]),
    ).toEqual(["entry 1", "reply 2:0: Will do.", "entry 4"]);
  });

  it("hides a message the tool refused: it never reached the person", () => {
    const entries = run([
      snapshot({
        entries: [
          user(1, "My bills?"),
          assistant(2, [send("a", "Bills:")]),
          toolResult(
            3,
            "a",
            "Not sent: ledger/bills isn't a widget you can show.",
            true,
          ),
          assistant(4, [send("b", "No ledger here.")]),
          toolResult(5, "b", "Sent."),
        ],
      }),
    ]).view.entries;
    // As the chat decides it: a call whose result is an error was refused.
    const failed = new Set(
      entries.flatMap((entry) =>
        entry.kind === "item" &&
        entry.item.type === "function_call_output" &&
        entry.item.status === "incomplete"
          ? [entry.item.call_id]
          : [],
      ),
    );
    expect(
      describeRows(
        layoutThread(entries, {
          shown: () => false,
          refused: (call) => failed.has(call.call_id),
        }),
      ),
    ).toEqual(["entry 1", "reply 4:0: No ledger here."]);
  });

  it("keeps user-facing approval and artifact surfaces without exposing surrounding tool work", () => {
    const gated = {
      type: "toolCall",
      id: "h",
      name: "http_request",
      arguments: {},
    };
    const artifact = {
      type: "toolCall",
      id: "a",
      name: "artifact_create",
      arguments: { title: "Dinner plan" },
    };
    expect(
      layout(
        [
          user(1, "Plan dinner and order a pizza."),
          assistant(2, [search, gated, search, artifact]),
        ],
        (call) => ["http_request", "artifact_create"].includes(call.name),
      ),
    ).toEqual(["entry 1", "entry 2:1", "entry 2:3"]);
  });
});

describe("an agent's reply as plain text", () => {
  /** What the Runner writes: an answer marked as written in plain text. */
  const said = (
    id: number,
    content: unknown[],
    fields: Record<string, unknown> = {},
  ) =>
    assistant(id, content, {
      directReply: true,
      stopReason: "stop",
      ...fields,
    });
  const text = (t: string) => ({ type: "text", text: t });
  const search = {
    type: "toolCall",
    id: "s",
    name: "web_search",
    arguments: { query: "Private search terms" },
  };
  const work = { running: false };
  const rows = (entries: EntryRecord[], running = false) =>
    layoutThread(run([snapshot({ entries })]).view.entries, {
      shown: () => false,
      work: { ...work, running },
    });
  const kinds = (list: ReturnType<typeof layoutThread>) =>
    list.map((row) =>
      row.kind === "reply"
        ? `reply ${row.key}: ${row.text}`
        : row.kind === "work"
          ? `work ${row.steps.map((step) => (step.said ? `said(${step.text})` : (step.tool ?? step.text))).join(",")}`
          : `entry ${row.key}`,
    );

  it("is the text of the turn's final answer, and the text before it, beside tool calls or in an earlier message, is a note in the work", () => {
    expect(
      kinds(
        rows([
          user(1, "Weather?"),
          said(2, [
            { type: "thinking", thinking: "**Checking**\n\nPrivate." },
            text("Let me look."),
            search,
          ]),
          toolResult(3, "s", "sunny"),
          said(4, [text("Half an answer")]),
          user(5, REPLY_REMINDER),
          said(6, [text("It's sunny.")]),
        ]),
      ),
    ).toEqual([
      "entry 1",
      "work Checking,said(Let me look.),web_search,said(Half an answer)",
      "reply 6:0: It's sunny.",
    ]);
  });

  it("is drawn when the model thought before it, and while it streams after a thought", () => {
    const thought = { type: "thinking", thinking: "Hmm." };
    expect(
      kinds(rows([user(1, "Hi"), said(2, [thought, text("Hello.")])])),
    ).toEqual(["entry 1", "reply 2:1: Hello."]);
    const state = run([
      snapshot({ entries: [user(1, "hi")] }),
      event({ type: "run_start", inputs: ["s1"] }),
      event({
        type: "message_start",
        message: { role: "assistant", content: [] },
      }),
      event({
        type: "message_update",
        changes: [
          { type: "thinking_start", contentIndex: 0, block: thought },
          { type: "text_start", contentIndex: 1, block: text("Hel") },
        ],
      }),
    ]);
    expect(
      kinds(
        layoutThread([...state.view.entries, ...state.view.live], {
          shown: () => false,
          work: { running: true },
        }),
      ),
    ).toEqual(["entry 1", "reply live:1: Hel"]);
  });

  it("is only a message the Runner marked: an older chat's text stays private, and a failed answer's is no reply", () => {
    expect(
      kinds(
        rows([
          user(1, "Hi"),
          assistant(2, [text("Private note from before.")], {
            stopReason: "stop",
          }),
          user(3, "Again"),
          said(4, [text("Cut off")], { stopReason: "error" }),
        ]),
      ),
    ).toEqual(["entry 1", "entry 3"]);
  });

  it("is nothing when the answer has no text, but the work before it still shows", () => {
    expect(
      kinds(
        rows([
          user(1, "[Scheduled task] check the news"),
          said(2, [search]),
          toolResult(3, "s", "nothing new"),
          said(4, [text(" \n")]),
        ]),
      ),
    ).toEqual(["entry 1", "work web_search"]);
  });

  it("keeps the model chip: the provenance the server kept with the message", () => {
    const neon = { provider: "ai-gateway", model: "gemini-4-neon" };
    const kept = { emitter: neon, contributors: [neon], complete: true };
    const list = layoutThread(
      [
        ...projectMessage(
          {
            role: "assistant",
            directReply: true,
            provenance: kept,
            content: [text("Hi")],
          } as never,
          "2",
        ),
        ...projectMessage({ role: "user", content: "Next" } as never, "3"),
        ...projectMessage(
          {
            role: "assistant",
            directReply: true,
            content: [text("Older")],
          } as never,
          "4",
        ),
      ],
      { shown: () => false },
    );
    expect(
      list.flatMap((row) => (row.kind === "reply" ? [row.provenance] : [])),
    ).toEqual([kept, { emitter: null, contributors: [], complete: false }]);
  });

  it("draws a reply while it streams, and folds the text into the work when a tool call follows it", () => {
    const streaming = (changes: unknown[]) =>
      run([
        snapshot({ entries: [user(1, "hi")] }),
        event({ type: "run_start", inputs: ["s1"] }),
        event({
          type: "message_start",
          message: { role: "assistant", content: [] },
        }),
        event({ type: "message_update", changes }),
      ]);
    const layoutOf = (state: StreamState) =>
      kinds(
        layoutThread([...state.view.entries, ...state.view.live], {
          shown: () => false,
          work: { running: true },
        }),
      );
    const start = { type: "text_start", contentIndex: 0, block: text("Sun") };
    expect(layoutOf(streaming([start]))).toEqual([
      "entry 1",
      "reply live:0: Sun",
    ]);
    expect(
      layoutOf(
        streaming([
          start,
          { type: "toolcall_start", contentIndex: 1, block: search },
        ]),
      ),
    ).toEqual(["entry 1", "work said(Sun),web_search"]);
  });

  it("shows an email the agent sent as a call of its own, not a step of the work", () => {
    const email = {
      type: "toolCall",
      id: "e",
      name: "email_me",
      arguments: { message: "The report", title: "Report" },
    };
    const list = layoutThread(
      run([
        snapshot({
          entries: [
            user(1, "Email it"),
            said(2, [email]),
            toolResult(3, "e", "Emailed it to a@b.c."),
            said(4, [text("Done.")]),
          ],
        }),
      ]).view.entries,
      { shown: (call) => call.name === "email_me", work: { running: false } },
    );
    expect(kinds(list)).toEqual(["entry 1", "entry 2:0", "reply 4:0: Done."]);
    expect(
      emailOf(
        list[1]?.kind === "entry" && list[1].entry.kind === "item"
          ? (list[1].entry.item as FunctionCallItem)
          : ({} as FunctionCallItem),
      ),
    ).toEqual({ subject: "Report", text: "The report" });
  });

  it("reads as the conversation does in the copied Markdown", () => {
    const entries = run([
      snapshot({
        entries: [
          user(1, "Weather?"),
          said(2, [text("Looking."), search]),
          toolResult(3, "s", "sunny"),
          said(4, [text("Sunny.")]),
        ],
      }),
    ]).view.entries;
    expect(conversationMarkdown(entries, "Pim")).toBe(
      "## User\n\nWeather?\n\n---\n\n## Agent: Pim\n\nSunny.",
    );
  });
});

describe("work rows", () => {
  const search = {
    type: "toolCall",
    id: "s",
    name: "web_search",
    arguments: { query: "Private search terms" },
  };
  const send = (id: string, message: string) => ({
    type: "toolCall",
    id,
    name: "send_to_user",
    arguments: { message },
  });
  const entries = [
    user(1, "Plan my trip.", 1_000),
    assistant(
      2,
      [
        {
          type: "thinking",
          thinking: "**Checking flights**\n\nPrivate detail about May.",
        },
        search,
      ],
      { timestamp: 2_000, durationMs: 1_000 },
    ),
    // The search ran from the end of its answer, at 3 s, to 4 s.
    toolResult(3, "s", "Private result", false, 4_000),
    // The request started at 4 s and took 3 s: the send went at 7 s.
    assistant(4, [send("m", "Found flights.")], {
      timestamp: 4_000,
      durationMs: 3_000,
    }),
    toolResult(5, "m", "Sent."),
    assistant(6, [search], { timestamp: 8_000, durationMs: 500 }),
  ];
  const rows = (
    running: boolean,
    lines: Record<string, string> = {},
    approvals: Record<string, WorkApproval> = {},
  ) =>
    layoutThread(run([snapshot({ entries })]).view.entries, {
      shown: () => false,
      work: { running, lines, approvals },
    });

  it("folds the work before a message into its headings and tools, timed from the row before", () => {
    expect(rows(false).slice(0, 3)).toEqual([
      expect.objectContaining({ kind: "entry", key: "1" }),
      {
        kind: "work",
        key: "work:2:0",
        steps: [
          { tool: null, text: "Checking flights" },
          { tool: "web_search", text: null, at: 3_000, ms: 1_000 },
        ],
        ms: 6_000,
        // The search's second; the rest the model's answers and the wait before the first.
        time: { thinking: 5_000, tools: 1_000, approvals: 0 },
        live: false,
      },
      expect.objectContaining({ kind: "reply", key: "4:0", at: 7_000 }),
    ]);
    // Never the reasoning's text, a tool's arguments or its results.
    for (const secret of [
      "Private detail",
      "Private search",
      "Private result",
    ]) {
      expect(JSON.stringify(rows(false))).not.toContain(secret);
    }
  });

  it("lists the work after the last message as it goes, and folds it once the run is over", () => {
    expect(rows(true).at(-1)).toEqual({
      kind: "work",
      key: "work:6:0",
      steps: [{ tool: "web_search", text: null, at: 8_500, ms: null }],
      ms: null,
      time: null,
      live: true,
    });
    expect(rows(false).at(-1)).toEqual({
      kind: "work",
      key: "work:6:0",
      steps: [{ tool: "web_search", text: null, at: 8_500, ms: null }],
      ms: 1_500,
      time: { thinking: 1_500, tools: 0, approvals: 0 },
      live: false,
    });
  });

  it("shows the utility model's line in place of the tool call it describes", () => {
    const work = rows(false, { s: "Looking for flights in May" })[1];
    expect(work).toMatchObject({
      steps: [
        { tool: null, text: "Checking flights" },
        { tool: "web_search", text: "Looking for flights in May" },
      ],
    });
  });
});

describe("codemode steps", () => {
  const code = 'await text(await o.shell({ command: "uptime" }))';
  const call = {
    type: "toolCall",
    id: "cm1",
    name: "codemode",
    arguments: { code },
  };
  const entries = (isError: boolean) => [
    user(1, "Check uptime", 1_000),
    assistant(2, [call], { timestamp: 2_000, durationMs: 1_000 }),
    toolResult(
      3,
      "cm1",
      isError ? "Script error:\nboom" : "Script completed\nOutput:\nup 2d",
      isError,
      5_000,
    ),
  ];
  const stepOf = (list: EntryRecord[], running: boolean) => {
    const rows = layoutThread(run([snapshot({ entries: list })]).view.entries, {
      shown: () => false,
      work: { running },
    });
    const work = rows.find((row) => row.kind === "work");
    if (work?.kind !== "work") throw new Error("No work row");
    return work.steps[0];
  };

  it("keeps a running codemode call's id and script, with no output yet", () => {
    const step = stepOf(entries(false).slice(0, 2), true);
    expect(step).toMatchObject({
      tool: "codemode",
      callId: "cm1",
      code,
      ms: null,
    });
    expect(step?.output).toBeUndefined();
    expect(step?.isError).toBeUndefined();
  });

  it("keeps a finished codemode call's output and whether it errored", () => {
    expect(stepOf(entries(false), false)).toMatchObject({
      tool: "codemode",
      callId: "cm1",
      code,
      output: "Script completed\nOutput:\nup 2d",
      isError: false,
      ms: 2_000,
    });
    expect(stepOf(entries(true), false)).toMatchObject({
      tool: "codemode",
      callId: "cm1",
      code,
      output: "Script error:\nboom",
      isError: true,
    });
  });

  it("finds a codemode step by call id among committed and live work", () => {
    const committed = run([snapshot({ entries: entries(false) })]).view.entries;
    expect(findCodemodeStep(committed, "cm1")).toMatchObject({
      callId: "cm1",
      output: expect.stringContaining("up 2d"),
    });
    expect(findCodemodeStep(committed, "other")).toBeUndefined();
  });
});

describe("layoutThread approvals", () => {
  it("marks a gated call's step with its approval's status instead of drawing a card", () => {
    const entries = run([
      snapshot({
        entries: [
          user(1, "Go"),
          assistant(2, [
            { type: "toolCall", id: "a", name: "shell", arguments: {} },
            { type: "toolCall", id: "b", name: "shell", arguments: {} },
          ]),
        ],
      }),
    ]).view.entries;
    const [, work] = layoutThread(entries, {
      shown: () => false,
      work: {
        running: true,
        lines: { a: "Run a command", b: "Run a command" },
        approvals: {
          a: { status: "approved", createdAt: 0, decidedAt: 1 },
          b: { status: "denied", createdAt: 0, decidedAt: 1 },
        },
      },
    });
    expect(work).toMatchObject({
      steps: [
        {
          tool: "shell",
          text: "Run a command",
          approval: "approved",
        },
        { tool: "shell", text: "Run a command", approval: "denied" },
      ],
    });
  });
});

describe("layoutThread time", () => {
  it("tells the time calls waited for approval apart from their tools' and the model's", () => {
    const call = (id: string) => ({
      type: "toolCall",
      id,
      name: "shell",
      arguments: {},
    });
    const entries = run([
      snapshot({
        entries: [
          user(1, "Go", 0),
          // Two commands, asked side by side as the answer ended at 2 s.
          assistant(2, [call("a"), call("b")], {
            timestamp: 1_000,
            durationMs: 1_000,
          }),
          toolResult(3, "b", "done", false, 2_500),
          toolResult(4, "a", "done", false, 7_000),
          assistant(
            5,
            [
              {
                type: "toolCall",
                id: "m",
                name: "send_to_user",
                arguments: { message: "Done." },
              },
            ],
            { timestamp: 7_000, durationMs: 2_000 },
          ),
        ],
      }),
    ]).view.entries;
    const [, work] = layoutThread(entries, {
      shown: () => false,
      work: {
        running: false,
        approvals: {
          a: { status: "approved", createdAt: 2_000, decidedAt: 6_500 },
          b: { status: "denied", createdAt: 2_000, decidedAt: 2_400 },
        },
      },
    });
    expect(work).toMatchObject({
      steps: [
        { tool: "shell", at: 2_000, ms: 5_000, waitedMs: 4_500 },
        { tool: "shell", at: 2_000, ms: 500, waitedMs: 400 },
      ],
      ms: 9_000,
      // The round ran 5 s, all but 0.1 s of it waiting; the model took the rest.
      time: { thinking: 4_000, tools: 100, approvals: 4_900 },
    });
  });
});

describe("thinkingSince", () => {
  const call = (id: string) => ({
    type: "toolCall",
    id,
    name: "shell",
    arguments: {},
  });
  const since = (entries: EntryRecord[]) =>
    thinkingSince(run([snapshot({ entries })]).view.entries);

  it("is when the model began its answer: after the latest result, but not while a call goes on", () => {
    const asked = [
      // A call stopped before its result, in an earlier turn, holds nothing up.
      user(1, "Try it", 0),
      assistant(2, [call("old")], { timestamp: 100, durationMs: 100 }),
      user(3, "Go", 1_000),
      assistant(4, [call("a")], { timestamp: 1_500, durationMs: 500 }),
    ];
    expect(since(asked)).toBeNull();
    expect(since([...asked, toolResult(5, "a", "done", false, 4_000)])).toBe(
      4_000,
    );
    expect(since(asked.slice(0, 3))).toBe(1_000);
  });
});

describe("conversationMarkdown", () => {
  it("copies the whole readable conversation with distinct speakers and unchanged Markdown", () => {
    const send = (id: string, message: string, extra = {}) => ({
      type: "toolCall",
      id,
      name: "send_to_user",
      arguments: { message, ...extra },
    });
    const entries = run([
      snapshot({
        entries: [
          user(1, "Explain **this**.\n\n```ts\nconst n = 3;\n```"),
          user(2, INTRODUCTION),
          assistant(3, [
            { type: "thinking", thinking: "Private reasoning" },
            { type: "text", text: "Private draft" },
            send("failed", "Never delivered"),
          ]),
          toolResult(4, "failed", "Private error", true),
          user(5, "[Scheduled task] Check progress."),
          assistant(6, [send("reply", "A [link](https://example.com).")]),
          toolResult(7, "reply", "Sent."),
          assistant(8, [
            send("mail", "The full report.", { channel: "email" }),
          ]),
          user(9, "One more question."),
          assistant(10, [send("last", "The last answer.")]),
          user(11, "[From Coach]\nRun *5 km*."),
        ],
      }),
    ]).view.entries;
    expect(conversationMarkdown(entries, "Ada")).toBe(
      [
        "## User\n\nExplain **this**.\n\n```ts\nconst n = 3;\n```",
        "## System\n\n[Scheduled task] Check progress.",
        "## Agent: Ada\n\nA [link](https://example.com).",
        "## Agent: Ada (email)\n\nThe full report.",
        "## User\n\nOne more question.",
        "## Agent: Ada\n\nThe last answer.",
        "## Agent: Coach\n\nRun *5 km*.",
      ].join("\n\n---\n\n"),
    );
  });

  it("marks image-only messages and keeps Markdown in agent names out of headings", () => {
    const entries = run([
      snapshot({
        entries: [
          {
            ...user(1, ""),
            model: [
              {
                role: "user",
                content: [
                  { type: "image", mimeType: "image/png", data: "abc" },
                ],
                timestamp: 0,
              },
            ],
          },
          assistant(2, [
            {
              type: "toolCall",
              id: "reply",
              name: "send_to_user",
              arguments: { message: "A photo." },
            },
          ]),
        ],
      }),
    ]).view.entries;
    expect(conversationMarkdown(entries, "A*B\n# C")).toBe(
      "## User\n\n[Attached image]\n\n---\n\n## Agent: A\\*B \\# C\n\nA photo.",
    );
    expect(conversationMarkdown([], "Ada")).toBe("");
  });
});

describe("tools", () => {
  it("follows streamed output: append, front trim, replace", () => {
    const update = (output: unknown) =>
      event({
        type: "tool_execution_update",
        toolCallId: "call-a",
        toolName: "bash",
        output,
      });
    const states: string[] = [];
    let state = run([
      snapshot(),
      event({
        type: "tool_execution_start",
        toolCallId: "call-a",
        toolName: "bash",
        args: {},
      }),
    ]);
    for (const output of [
      { append: "abc" },
      { trimStart: 1, append: "de" },
      { trimStart: 2 },
      { set: "fresh" },
    ]) {
      state = run([update(output)], state);
      states.push(state.view.tools[0]?.output ?? "");
    }
    expect(states).toEqual(["abc", "bcde", "de", "fresh"]);

    const ended = run(
      [
        event({
          type: "tool_execution_end",
          toolCallId: "call-a",
          toolName: "bash",
          entry: toolResult(3, "call-a", "exit 1", true),
        }),
      ],
      state,
    );
    expect(ended.view.tools).toEqual([]);
    expect(describeEntries(ended.view.entries)).toEqual([
      "3 output call-a [incomplete]: exit 1",
    ]);
  });
});

describe("entries", () => {
  it("shows an entry once, however many events carry it", () => {
    const entry = user(1, "hi");
    const state = run([
      snapshot({ entries: [entry] }),
      event({ type: "entry_appended", entry }),
      event({ type: "message_end", entry }),
    ]);
    expect(describeEntries(state.view.entries)).toEqual(["1 user: hi"]);
  });

  it("shows only the context after a reset", () => {
    const state = run([
      snapshot({
        entries: [
          user(1, "before"),
          assistant(2, [{ type: "text", text: "ok" }]),
        ],
      }),
      event({ type: "entry_appended", entry: { id: 3, kind: "pi.reset" } }),
      event({ type: "message_end", entry: user(4, "after") }),
    ]);
    expect(describeEntries(state.view.entries)).toEqual([
      "3 notice:reset New context",
      "4 user: after",
    ]);
  });
});

describe("compaction", () => {
  const compaction = (id: number, head: number, summary: string) =>
    ({
      id,
      kind: "pi.compaction",
      head,
      model: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${summary}\n</summary>`,
            },
          ],
          timestamp: 5,
        },
      ],
    }) as unknown as EntryRecord;

  it("shows a continuation's summary as a notice, not as something the user said", () => {
    const state = run([
      snapshot({ entries: [compaction(1, 1, "## Goal\nTrip")] }),
    ]);
    expect(describeEntries(state.view.entries)).toEqual([
      "1 notice:compaction Compacted earlier conversation",
    ]);
    expect(state.view.entries[0]).toMatchObject({
      notice: { text: "## Goal\nTrip" },
    });
  });

  it("puts a live compaction's summary before the entries it keeps, and drops what it summarized", () => {
    const state = run([
      snapshot({
        entries: [
          user(1, "one"),
          assistant(2, [{ type: "text", text: "two" }]),
          user(3, "three"),
          assistant(4, [{ type: "text", text: "four" }]),
        ],
      }),
      event({ type: "message_end", entry: compaction(5, 3, "so far") }),
    ]);
    expect(describeEntries(state.view.entries)).toEqual([
      "5 notice:compaction Compacted earlier conversation",
      "3 user: three",
      "4:0 assistant: four",
    ]);
  });
});

describe("errors", () => {
  const unanswered = (reason: string, detail?: string) =>
    run([
      snapshot(),
      event({
        type: "submission",
        record: { id: "s1", status: "unanswered", reason, detail },
      }),
    ]);

  it("reports unanswered submissions, except ones the user stopped", () => {
    expect(unanswered("no_model").view.error).toEqual({ reason: "no_model" });
    expect(unanswered("aborted").view.error).toBeNull();
    expect(unanswered("withdrawn").view.error).toBeNull();
  });

  it("names the ChatGPT usage limit, though it arrives as a 429", () => {
    const detail = `OpenAI API error (429): {"error":{"code":"subscription_sharing_usage_limit_exceeded","message":"The ChatGPT user has reached their Subscription Sharing usage limit."}}
Check your ChatGPT usage: https://chatgpt.com/settings/usage`;
    expect(unanswered("model_error", detail).view.error).toMatchObject({
      problem: "usage_limit",
    });
    expect(
      unanswered(
        "model_error",
        "Pim usage quota exceeded: today's 300 model requests are used up. It resets at midnight UTC.",
      ).view.error,
    ).toMatchObject({ problem: "quota" });
    expect(
      unanswered(
        "model_error",
        "OpenAI API error (503): upstream connect error",
      ).view.error,
    ).toMatchObject({ problem: "busy" });
  });

  it("shows the provider's own answer, without its credentials", () => {
    const leaky = `400 {"error":{"code":400,"message":"Invalid JSON payload received. Unknown name \\"patternProperties\\" at 'tools[0].function_declarations[3].parameters': Cannot find field.","status":"INVALID_ARGUMENT"}} Authorization: Bearer sk-secret-token-1234567890abcdef; see https://gateway.example.com/v1/messages?key=AIzaSyA-1234567890abcdefghijklmnopqrstu`;
    const failed = unanswered("model_error", leaky);
    const faulted = run([
      snapshot(),
      event({
        type: "task_failed",
        taskId: "t",
        kind: "pi.generation",
        message: leaky,
      }),
    ]);
    const states = [
      failed.view.error,
      faulted.view.error,
      run([
        snapshot({
          generation: { attempt: 1, retry: { at: 5, error: leaky } },
        }),
      ]).view.retry,
      run([
        snapshot(),
        event({ type: "auto_retry_start", at: 5, errorMessage: leaky }),
      ]).view.retry,
    ];
    for (const shown of states) {
      expect(shown).toMatchObject({
        problem: "other",
        code: "400",
        detail: expect.stringContaining(
          `Unknown name \\"patternProperties\\" at 'tools[0].function_declarations[3].parameters'`,
        ),
      });
      const text = JSON.stringify(shown);
      expect(text).not.toContain("sk-secret-token");
      expect(text).not.toContain("AIzaSy");
      expect(text).toContain("gateway.example.com/v1/messages?key=[REDACTED]");
    }
  });

  it("shows a run held after a model error by its problem, and clears it once the run goes on", () => {
    const held = run([
      snapshot(),
      event({
        type: "auto_retry_start",
        at: 0,
        errorMessage: "subscription_sharing_usage_limit_exceeded",
      }),
    ]);
    expect(held.view.retry).toMatchObject({ at: 0, problem: "usage_limit" });
    const resumed = run([
      snapshot(),
      event({ type: "auto_retry_start", at: 0, errorMessage: "x" }),
      event({ type: "auto_retry_end" }),
    ]);
    expect(resumed.view.retry).toBeNull();
  });

  it("reads a fault as a model problem only for model tasks", () => {
    const fault = (kind: string, message: string) =>
      event({ type: "task_failed", taskId: "t", kind, message });
    const unauthorized =
      "Request failed (401): Bearer sk-secret-token for alice@example.com at https://tools.example.com/x";
    for (const kind of ["pi.tool", "pim.schedule"]) {
      const state = run([snapshot(), fault(kind, unauthorized)]);
      expect(state.view.error).toEqual({ taskFailed: true });
      expect(JSON.stringify(state.view)).not.toContain("sk-secret-token");
    }
    expect(
      run([snapshot(), fault("pi.generation", unauthorized)]).view.error,
    ).toMatchObject({ problem: "unauthorized" });
    expect(
      run([
        snapshot(),
        fault(
          "pi.generation",
          'authentication_error: {"code":"missing_credentials"}',
        ),
      ]).view.error,
    ).toMatchObject({ problem: "unauthorized" });
    expect(
      run([
        snapshot(),
        fault(
          "pi.generation",
          '400 {"type":"error","error":{"type":"invalid_request_error","message":"secret detail"}}',
        ),
      ]).view.error,
    ).toMatchObject({ problem: "other", code: "400 invalid_request_error" });
    expect(
      run([
        snapshot(),
        fault("pi.compaction", "subscription_sharing_usage_limit_exceeded"),
      ]).view.error,
    ).toMatchObject({ problem: "usage_limit" });
  });

  it("keeps a fault's problem over the input's later reason, but not over its model error", () => {
    const settle = (reason: string, detail?: string) =>
      event({
        type: "submission",
        record: { id: "s1", status: "unanswered", reason, detail },
      });
    const fault = (kind: string, message: string) =>
      event({ type: "task_failed", taskId: "t", kind, message });
    expect(
      run([
        snapshot(),
        fault("pi.generation", "OpenAI API error (401): unauthorized"),
        settle("faulted"),
      ]).view.error,
    ).toMatchObject({ problem: "unauthorized" });
    expect(
      run([
        snapshot(),
        fault("pi.tool", "boom"),
        settle("model_error", "subscription_sharing_usage_limit_exceeded"),
      ]).view.error,
    ).toMatchObject({ problem: "usage_limit" });
    expect(
      run([
        snapshot(),
        settle(
          "model_error",
          "The ChatGPT user has reached their Subscription Sharing usage limit. Ask the user to try again after their usage limit resets or use an API key instead.",
        ),
      ]).view.error,
    ).toMatchObject({ problem: "usage_limit" });
  });

  it("clears the error when the next run starts", () => {
    const state = run([
      snapshot(),
      event({ type: "task_failed", taskId: "t", kind: "run", message: "boom" }),
    ]);
    expect(state.view.error).toEqual({ taskFailed: true });
    expect(
      run([event({ type: "run_start", inputs: [] })], state).view.error,
    ).toBeNull();
  });
});

it("keeps handoffs anchored while linking each answer to its own notice, not an earlier mention of waiting", () => {
  const task = (
    id: string,
    parent: string | null = null,
    call: string | null = null,
  ): AgentTask => ({
    id,
    parent,
    call,
    session: null,
    agent: { id, name: id },
    from: { id: "lead", name: "Lead" },
    task: `Work for ${id}`,
    state: "completed",
    result: "An answer.",
    createdAt: 100,
    updatedAt: 200,
  });
  const tasks = [
    task("research"),
    task("writer"),
    task("child", "research"),
    task("later"),
    task("unrelated"),
    task("awaited", null, "third"),
  ];
  const handoff = (id: number, call: string) =>
    assistant(id, [
      { type: "toolCall", id: call, name: "delegate", arguments: {} },
    ]);
  const entries = run([
    snapshot({
      entries: [
        user(1, "Plan Lisbon."),
        handoff(2, "first"),
        toolResult(
          3,
          "first",
          "Task research: Researcher is on it.\nTask writer: Writer is on it.",
        ),
        user(4, "Mostly outdoors."),
        user(
          5,
          "[Task update] Researcher answered\n\nResearcher finished task research:\nMay is mild.\n\nWriter is waiting for the person's approval on task writer; its answer will come in a later update.",
          500,
        ),
        handoff(6, "second"),
        toolResult(7, "second", "Task later: Researcher is on it."),
        user(
          8,
          "[Task update] Writer was canceled\n\nTask writer for Writer was canceled: Canceled by the person.",
        ),
        user(
          9,
          "[Task update] Researcher didn't finish\n\nResearcher didn't finish task later: It didn't finish: unanswered.",
        ),
        handoff(10, "third"),
      ],
    }),
  ]).view.entries;
  const history = taskHistory(entries, tasks);
  expect(history.delegations.get("first")?.map((task) => task.id)).toEqual([
    "research",
    "writer",
    "child",
  ]);
  expect(history.delegations.get("second")?.map((task) => task.id)).toEqual([
    "later",
  ]);
  // A call that waits for its answers has no result yet: its tasks name it.
  expect(history.delegations.get("third")?.map((task) => task.id)).toEqual([
    "awaited",
  ]);
  expect([...history.completions]).toEqual([
    ["research", "5"],
    ["writer", "8"],
    ["later", "9"],
  ]);
  expect(history.notices.get("5")?.map((task) => task.id)).toEqual([
    "research",
  ]);
  expect(entries.find((entry) => entry.key === "5")?.at).toBe(500);
  expect(
    layoutThread(entries, {
      shown: (call) => history.delegations.has(call.call_id),
    }).map((row) => row.key),
  ).toEqual(["1", "2:0", "4", "5", "6:0", "8", "9", "10:0"]);
  const beforeAnswers = taskHistory(entries.slice(0, 4), tasks);
  expect(
    beforeAnswers.delegations.get("first")?.map((task) => task.id),
  ).toEqual(["research", "writer", "child"]);
  expect(beforeAnswers.completions.size).toBe(0);
  expect(
    taskHistory(
      entries.filter((entry) => entry.key !== "2:0"),
      tasks,
    ).notices.get("5"),
  ).toEqual([]);
});

describe("noticeOf", () => {
  it("recognizes Pim's prefixes only at the start", () => {
    expect(
      noticeOf("[Approval a1] Approved: send the email\nResult: sent"),
    ).toEqual({
      kind: "approval",
      title: "Approved: send the email",
      text: "[Approval a1] Approved: send the email\nResult: sent",
      approval: "a1",
    });
    expect(noticeOf("[Connector event] github: issue opened")?.kind).toBe(
      "event",
    );
    expect(noticeOf("[App event] github: issue opened")?.kind).toBe("event");
    expect(
      noticeOf(
        '[Trigger "Morning brief" tg_1] Check the news.\n\n(Due at 2026-11-16T08:00:00.000Z.)',
      ),
    ).toMatchObject({ kind: "schedule", title: "Check the news." });
    expect(noticeOf("Please check [Approval a1] for me")).toBeNull();
    expect(noticeOf("[Approval]")).toBeNull();
  });

  it("clips long titles to 120 characters", () => {
    const title = noticeOf(`[Connector event] ${"x".repeat(200)}`)?.title ?? "";
    expect(title).toHaveLength(120);
    expect(title.endsWith("…")).toBe(true);
  });
});

describe("a coding thread's turn ending", () => {
  const FULL = [
    "[Coding thread abc123] It finished its turn.",
    "State: idle. Its spend isn't metered, so its budget isn't enforced.",
    "Link: https://pim.example/coding/abc123",
    "Its changes are committed as 0123456789abcdef.",
    "It last said:",
    "Fixed the bug.",
    "",
    "Tests pass.",
    'Look with coding_transcript (use tail=true or role="assistant", then coding_transcript_output for full messages), coding_status, coding_diff or coding_tests; tell it more with coding_steer. Never steer a thread just to ask for a summary or diff printout. Tell the person what matters.',
  ].join("\n");

  it("is a notice with its parts, not the person's message", () => {
    const notice = noticeOf(FULL);
    expect(notice?.kind).toBe("coding");
    expect(notice?.text).toBe(FULL);
    expect(notice?.coding).toEqual({
      threadId: "abc123",
      outcome: "finished its turn",
      state: "idle",
      link: "https://pim.example/coding/abc123",
      commit: "0123456",
      said: "Fixed the bug.\n\nTests pass.",
    });
    const entries = run([snapshot({ entries: [user(1, FULL)] })]).view.entries;
    expect(entries.map((entry) => entry.kind)).toEqual(["notice"]);
  });

  it("reads a message without a commit or what it said", () => {
    const text =
      "[Coding thread t9] It stopped with an error (boom).\nState: failed. Spent $0.40 of its $5 budget.\nLink: /coding/t9\nLook with coding_status.";
    expect(codingNoticeOf(text)).toEqual({
      threadId: "t9",
      outcome: "stopped with an error (boom)",
      state: "failed",
      link: "/coding/t9",
    });
  });

  it("reads what it said when no instructions follow, and a message with no details", () => {
    expect(
      codingNoticeOf(
        "[Coding thread t1] It was cancelled.\nIt last said:\nBye",
      ),
    ).toEqual({ threadId: "t1", outcome: "was cancelled", said: "Bye" });
    expect(codingNoticeOf("[Coding thread t2] It finished its turn.")).toEqual({
      threadId: "t2",
      outcome: "finished its turn",
    });
  });

  it("leaves other text alone", () => {
    expect(codingNoticeOf("[Coding thread")).toBeNull();
    expect(noticeOf("I started a [Coding thread x] today")).toBeNull();
  });
});

describe("files that changed since the agent's last turn", () => {
  it("shows the person's message without Pim's note of them", () => {
    const entries = projectMessage(
      {
        role: "user",
        content: [
          {
            type: "text",
            text: `${FILE_CHANGES}\n/workspace/a.ts (changed)\n-x\n+y\n\n`,
          },
          { type: "text", text: "Fix the rest" },
        ],
        timestamp: 1,
      },
      "m1",
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      kind: "item",
      source: "user",
      item: { content: [{ type: "input_text", text: "Fix the rest" }] },
    });
  });
});

describe("a message a computer app sent for the person", () => {
  const project = (content: unknown) =>
    projectMessage({ role: "user", content, timestamp: 1 } as never, "m1");

  it("is the person's own message, named for the app in place of the line that says so", () => {
    for (const content of [
      "[Via app: Sketchpad]\nMake the sky darker",
      [
        { type: "text", text: "[Via app: Sketchpad]\nMake the sky darker" },
        { type: "image", data: "AAAA", mimeType: "image/png" },
      ],
    ]) {
      const [entry, ...rest] = project(content);
      expect(rest).toEqual([]);
      expect(entry).toMatchObject({
        kind: "item",
        source: "user",
        via: "Sketchpad",
        item: {
          content: [
            { type: "input_text", text: "Make the sky darker" },
            ...(typeof content === "string"
              ? []
              : [
                  {
                    type: "input_image",
                    image_url: "data:image/png;base64,AAAA",
                  },
                ]),
          ],
        },
      });
    }
  });

  it("is not claimed by text that only looks like it, or is not at the start", () => {
    for (const text of [
      "x [Via app: Sketchpad]\nhi",
      "[Via app: ]\nhi",
      "[Via app: a\nb]\nhi",
    ]) {
      expect(project(text)[0]).not.toHaveProperty("via");
    }
  });
});

describe("a model that was asked again or replaced", () => {
  const retry = { kind: "retry", model: "gemini-4-neon" };
  const fallback = {
    kind: "fallback",
    from: "gemini-4-neon",
    to: "gpt-6.1-sol",
    cause: "stalled",
  };
  const search = {
    type: "toolCall",
    id: "s",
    name: "web_search",
    arguments: {},
  };
  const neon = { provider: "ai-gateway", model: "gemini-4-neon" };
  const sol = { provider: "openai", model: "gpt-6.1-sol" };
  const send = (provenance?: unknown) => ({
    type: "toolCall",
    id: "m",
    name: "send_to_user",
    arguments: { message: "Found it." },
    ...(provenance ? { provenance } : {}),
  });
  const kept = { emitter: sol, contributors: [neon, sol], complete: true };
  const entries = (notices?: unknown[]) => [
    user(1, "Weather?", 1_000),
    assistant(2, [search], {
      timestamp: 2_000,
      durationMs: 500,
      ...(notices ? { modelNotices: notices } : {}),
    }),
    toolResult(3, "s", "sunny", false, 3_000),
    assistant(4, [send(kept)], { timestamp: 4_000, durationMs: 500 }),
  ];
  const rows = (notices?: unknown[]) =>
    layoutThread(run([snapshot({ entries: entries(notices) })]).view.entries, {
      shown: () => false,
      work: { running: false },
    });

  it("is a notice before the answer it belongs to, one for each, saying which model", () => {
    const projected = projectEntry(
      assistant(2, [search], { modelNotices: [retry, fallback] }),
    );
    expect(
      projected.map((e) =>
        e.kind === "notice" ? [e.key, e.notice.kind, e.notice.model] : [e.key],
      ),
    ).toEqual([["2:n0", "model", retry], ["2:n1", "model", fallback], ["2:0"]]);
    expect(projected[1]?.kind === "notice" && projected[1].notice.title).toBe(
      "gemini-4-neon stalled twice; continuing with gpt-6.1-sol for the rest of this chat",
    );
    // An answer that was not asked again has none.
    expect(projectEntry(assistant(2, [search])).map((e) => e.key)).toEqual([
      "2:0",
    ]);
  });

  it("changes nothing of what the work and the sends around it are: not the work's steps, not a send's provenance, not who spoke", () => {
    const plain = rows();
    const told = rows([retry, fallback]);
    // The notices are rows of their own; every other row is as it was.
    const others = told.filter(
      (row) =>
        !(
          row.kind === "entry" &&
          row.entry.kind === "notice" &&
          row.entry.notice.kind === "model"
        ),
    );
    expect(told).toHaveLength(plain.length + 2);
    expect(others).toEqual(plain);
    expect(
      told.flatMap((row) => (row.kind === "reply" ? [row.provenance] : [])),
    ).toEqual([kept]);
    // It is shown where it happened, before the work of its answer.
    expect(describeRows(told).slice(0, 4)).toEqual([
      "entry 1",
      "entry 2:n0",
      "entry 2:n1",
      "work work:2:0",
    ]);
  });

  it("is not part of the conversation that is copied", () => {
    const told = run([snapshot({ entries: entries([retry, fallback]) })]).view
      .entries;
    expect(conversationMarkdown(told, "Pim")).toBe(
      conversationMarkdown(
        run([snapshot({ entries: entries() })]).view.entries,
        "Pim",
      ),
    );
  });
});
