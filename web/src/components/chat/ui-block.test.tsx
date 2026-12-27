// @vitest-environment happy-dom

import {
  checkUiState,
  compile,
  MAX_TURN_BYTES,
  UI_EXAMPLE,
  type UiResponse,
  type UiState,
  uiBlockId,
  uiResponseOf,
  uiTurn,
} from "@pim/ui-lang";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactElement } from "react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vitest";
import { UserMessage } from "~/components/chat/items";
import { Markdown } from "~/components/chat/markdown";
import { ReplyImages } from "~/components/chat/reply-blocks";
import { CARRY_FOR_MS } from "~/components/chat/ui-block";
import type { MessageItem } from "~/lib/openresponses";
import {
  ApiError,
  fileContentUrl,
  pim,
  type StoredUiState,
} from "~/lib/pim-api";
import { resetThemes } from "~/lib/themes";
import { themeList } from "~/test/theme-list";

/** What Pim keeps of the blocks of message m1, as the API would hold it. */
let kept: Record<string, StoredUiState>;
let saveUiState: MockInstance<typeof pim.saveUiState>;

beforeEach(() => {
  kept = {};
  // Code blocks load the color themes, which no server answers here.
  vi.stubGlobal("fetch", async () => Response.json(themeList));
  vi.spyOn(pim, "uiStates").mockImplementation(async () =>
    structuredClone(kept),
  );
  saveUiState = vi
    .spyOn(pim, "saveUiState")
    .mockImplementation(async (_message, block, body) => {
      kept[block] = {
        version: body.version + 1,
        state: body.state,
        submitted: body.submitted,
        updatedAt: 0,
      };
      return structuredClone(kept[block] as StoredUiState);
    });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetThemes();
});

/** A block, in a message that can send turns the way the chat does. */
function shown(
  source: string,
  {
    send,
    submitted,
    streaming = false,
  }: {
    send?: (text: string) => Promise<void>;
    submitted?: ReadonlyMap<string, UiResponse>;
    streaming?: boolean;
  } = {},
) {
  const client = new QueryClient();
  return render(
    <QueryClientProvider client={client}>
      <ReplyImages
        images={{}}
        streaming={streaming}
        send={send}
        submitted={submitted}
        messageId="m1"
      >
        <Markdown text={`\`\`\`ui\n${source}\n\`\`\``} />
      </ReplyImages>
    </QueryClientProvider>,
  );
}

/** The id Pim keeps the example's state under. */
const BLOCK = uiBlockId(UI_EXAMPLE);

const submit = () =>
  fireEvent.click(screen.getByRole("button", { name: "Check and send" }));

/** A field of the form, by the key its state is kept under. */
const field = (key: string) =>
  document.querySelector<HTMLInputElement | HTMLSelectElement>(
    `[data-field="${key}"] input, [data-field="${key}"] select`,
  ) as HTMLInputElement | HTMLSelectElement;

const fillAll = () => {
  fireEvent.change(field("knn.d1"), { target: { value: "5" } });
  fireEvent.change(field("knn.d2"), { target: { value: "7" } });
  fireEvent.change(field("knn.pred"), { target: { value: "B" } });
};

const submitButton = () =>
  screen.getByRole("button", {
    name: "Check and send",
  }) as HTMLButtonElement;

/** A submitted state for the example form, as keeping it would hold it. */
function answeredState(values: Record<string, string>): UiState {
  return {
    values,
    revealed: { knn: true },
    submitted: {
      knn: {
        values,
        graded: { "knn.d1": true, "knn.d2": true, "knn.pred": true },
      },
    },
  };
}

describe("a ui block in a reply", () => {
  it("draws its table and form, keeping its answers off the page", () => {
    const { container } = shown(UI_EXAMPLE);
    expect(container.textContent).toContain("(1, 1)");
    expect(container.textContent).toContain("Predicted label");
    expect(screen.getByRole("button", { name: "Check and send" })).toBeTruthy();
    // Neither the answers nor their explanations are anywhere in the markup.
    expect(field("knn.d2").value).toBe("");
    expect(container.innerHTML).not.toContain("0.01");
    expect(container.innerHTML).not.toContain("(2-1)²+(3-1)²");
  });

  it("shows a legacy v2 block as code with a note, and never crashes", () => {
    const { container } = shown('<form id="x"><gauge/></form>');
    expect(container.textContent).toContain("couldn't be shown");
    expect(container.textContent).toContain("<gauge/>");
  });

  it("grades what was filled in, locks the form and sends exactly one turn", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    shown(UI_EXAMPLE, { send });
    fireEvent.change(field("knn.d1"), { target: { value: "4" } });
    fireEvent.change(field("knn.d2"), { target: { value: "13" } });
    fireEvent.change(field("knn.pred"), { target: { value: "B" } });
    submit();
    // The marks show, with what was expected and why where it was wrong.
    expect(screen.getAllByLabelText("Wrong")).toHaveLength(2);
    expect(screen.getAllByLabelText("Correct")).toHaveLength(1);
    await waitFor(() => expect(screen.getByText(/Expected 5/)).toBeTruthy());
    expect(screen.getByText(/\(2-1\)²\+\(3-1\)²/)).toBeTruthy();
    // The form is locked: nothing can be changed or sent again.
    expect(field("knn.d1").disabled).toBe(true);
    expect(submitButton().disabled).toBe(true);
    submit();
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    const turn = send.mock.calls[0]?.[0] ?? "";
    // The turn reads as Markdown, and its answers ride in a hidden trailer.
    expect(turn).toContain("Quiz submitted");
    expect(turn).toContain("Quiz (form knn)");
    expect(turn).toContain("| d to (1, 1) | 4 ✗ |");
    expect(turn).toContain("Score: 1 / 3");
    expect(turn).toContain("```ui-response");
    const response: UiResponse = JSON.parse(
      /```ui-response\n([\s\S]*?)\n```/.exec(turn)?.[1] ?? "{}",
    );
    expect(response).toEqual({
      block: "knn",
      messageId: "m1",
      values: { "knn.d1": "4", "knn.d2": "13", "knn.pred": "B" },
      graded: { "knn.d1": false, "knn.d2": true, "knn.pred": false },
    });
  });

  it("unlocks the form and says so when the send fails", async () => {
    const send = vi.fn().mockRejectedValue(new Error("offline"));
    shown(UI_EXAMPLE, { send });
    fillAll();
    submit();
    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    expect(screen.getByRole("alert").textContent).toContain("Couldn't send");
    // Unlocked: the person can change their answer and send again.
    expect(field("knn.d1").disabled).toBe(false);
    submit();
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  });

  it("keeps submit disabled, with a hint, until every required field is filled", () => {
    shown(UI_EXAMPLE);
    expect(submitButton().disabled).toBe(true);
    expect(submitButton().getAttribute("aria-describedby")).toBeTruthy();
    expect(screen.getByText("Fill in every field to submit")).toBeTruthy();
    fireEvent.change(field("knn.d1"), { target: { value: "5" } });
    fireEvent.change(field("knn.pred"), { target: { value: "B" } });
    expect(submitButton().disabled).toBe(true);
    // A number field must hold a finite number.
    fireEvent.change(field("knn.d2"), { target: { value: "1e999" } });
    expect(submitButton().disabled).toBe(true);
    fireEvent.change(field("knn.d2"), { target: { value: "7" } });
    expect(submitButton().disabled).toBe(false);
    expect(screen.queryByText("Fill in every field to submit")).toBeNull();
  });

  it("lets a field marked required false stay blank", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    shown(
      [
        'a = TextInput("a", "A")',
        'note = TextInput("note", "Note", null, null, false)',
        'form = Form("f", null, "Check and send", @ToAssistant("Done"), [a, note])',
        "root = Stack([form])",
      ].join("\n"),
      { send },
    );
    expect(submitButton().disabled).toBe(true);
    fireEvent.change(field("f.a"), { target: { value: "x" } });
    expect(submitButton().disabled).toBe(false);
    submit();
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  });

  it("sends a slider and a checkbox outside the form with the turn", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    shown(
      [
        "$seats = 8",
        'sld = Slider("seats", "Seats", 1, 50, $seats)',
        'annual = Checkbox("annual", "Annual")',
        'a = TextInput("a", "A")',
        'form = Form("f", null, "Check and send", @ToAssistant("Done"), [a])',
        "root = Stack([sld, annual, form])",
      ].join("\n"),
      { send },
    );
    fireEvent.change(screen.getByRole("slider"), { target: { value: "12" } });
    fireEvent.click(screen.getByLabelText("Annual"));
    fireEvent.change(field("f.a"), { target: { value: "x" } });
    submit();
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    const turn = send.mock.calls[0]?.[0] ?? "";
    expect(turn).toContain("seats: 12");
    expect(uiResponseOf(turn)).toMatchObject({
      block: "f",
      values: { "f.a": "x" },
      state: expect.objectContaining({ $seats: 12 }),
    });
  });

  it("sends a turn of exactly the most a turn may be, and refuses one byte more", async () => {
    const turnOf = async (padding: number) => {
      cleanup();
      const send = vi.fn().mockResolvedValue(undefined);
      shown(
        [
          'a = TextInput("a")',
          `form = Form("f", null, "Send", @ToAssistant("${"a".repeat(padding)}"), [a])`,
          "root = Stack([form])",
        ].join("\n"),
        { send },
      );
      fireEvent.change(field("f.a"), { target: { value: "x" } });
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      return send;
    };
    // What a turn is besides its padding, measured from one with some padding.
    const bare = await turnOf(100);
    await waitFor(() => expect(bare).toHaveBeenCalledTimes(1));
    const overhead =
      new TextEncoder().encode(bare.mock.calls[0]?.[0]).length - 100;
    const at = await turnOf(MAX_TURN_BYTES - overhead);
    await waitFor(() => expect(at).toHaveBeenCalledTimes(1));
    expect(new TextEncoder().encode(at.mock.calls[0]?.[0]).length).toBe(
      MAX_TURN_BYTES,
    );
    const over = await turnOf(MAX_TURN_BYTES - overhead + 1);
    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    expect(screen.getByRole("alert").textContent).toContain("too long to send");
    expect(over).not.toHaveBeenCalled();
    // The form is open again, to be answered shorter.
    expect(field("f.a").disabled).toBe(false);
  });

  it("sends once however many times a filled form is submitted", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    shown(UI_EXAMPLE, { send });
    fillAll();
    submit();
    submit();
    fireEvent.submit(document.querySelector("form") as HTMLFormElement);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(submitButton().disabled).toBe(true);
  });

  it("re-locks a form its chat already answered, without sending anything", () => {
    const send = vi.fn();
    const response: UiResponse = {
      block: "knn",
      values: { "knn.d1": "5", "knn.d2": "13", "knn.pred": "A" },
      graded: { "knn.d1": true, "knn.d2": true, "knn.pred": true },
    };
    const { container } = shown(UI_EXAMPLE, {
      send,
      submitted: new Map([["knn", response]]),
    });
    expect(field("knn.d1").disabled).toBe(true);
    expect((field("knn.d1") as HTMLInputElement).value).toBe("5");
    expect(screen.getAllByLabelText("Correct")).toHaveLength(3);
    expect(send).not.toHaveBeenCalled();
    expect(container.innerHTML).not.toContain("```ui-response");
  });

  it("shows a placeholder until a block still being written has something to draw", () => {
    const { container } = render(
      <ReplyImages images={{}} streaming>
        <Markdown text={"```ui\n<for"} streaming />
      </ReplyImages>,
    );
    expect(container.querySelector(".animate-pulse")).toBeTruthy();
    expect(container.textContent).not.toContain("(1, 1)");
  });
});

describe("the turn a form sends", () => {
  it("renders compactly: a chip, its table, and no trailer", async () => {
    const client = new QueryClient();
    const turn = uiTurn(
      "Form knn\n\n| Field | Answer |\n| --- | --- |\n| d1 | 5 ✓ |\n\nScore: 1 / 1",
      {
        block: "knn",
        values: { "knn.d1": "5" },
        graded: { "knn.d1": true },
      },
    );
    const item = {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: turn }],
    } as unknown as MessageItem;
    const { container, getByText } = render(
      <QueryClientProvider client={client}>
        <UserMessage item={item} />
      </QueryClientProvider>,
    );
    expect(getByText("Answered a form (knn)")).toBeTruthy();
    await waitFor(() =>
      expect(container.querySelector("table")?.textContent).toContain("d1"),
    );
    expect(container.querySelector("table")?.textContent).toContain("5");
    // The trailer the answers rode in is nowhere on the page.
    expect(container.innerHTML).not.toContain("ui-response");
    expect(container.innerHTML).not.toContain("messageId");
  });
});

describe("what a ui block holds, kept by Pim", () => {
  it("draws a draft again after the block is shown anew, from what Pim kept", async () => {
    const first = shown(UI_EXAMPLE, { send: vi.fn() });
    fireEvent.change(field("knn.d1"), { target: { value: "5" } });
    fireEvent.change(field("knn.pred"), { target: { value: "B" } });
    // Leaving the chat saves the last change without waiting for a pause.
    first.unmount();
    await waitFor(() => expect(saveUiState).toHaveBeenCalledTimes(1));
    expect(kept[BLOCK]?.state.values).toMatchObject({
      "knn.d1": "5",
      "knn.pred": "B",
    });
    shown(UI_EXAMPLE, { send: vi.fn() });
    await waitFor(() => expect(field("knn.d1").value).toBe("5"));
    expect(field("knn.pred").value).toBe("B");
    // A draft isn't a submission: still open to change.
    expect(field("knn.d1").disabled).toBe(false);
  });

  it("keeps two blocks of one source apart: each draws and saves under its own id", async () => {
    const twice = `\`\`\`ui\n${UI_EXAMPLE}\n\`\`\`\n\nAnd again:\n\n\`\`\`ui\n${UI_EXAMPLE}\n\`\`\``;
    const held = (d1: string) => ({
      version: 2,
      state: { values: { "knn.d1": d1 }, revealed: {}, submitted: {} },
      submitted: false,
      updatedAt: 0,
    });
    // The first keeps the id every block had; the second's is that and its number.
    kept[BLOCK] = held("5");
    kept[`${BLOCK}-1`] = held("9");
    const draw = () => (
      <QueryClientProvider client={new QueryClient()}>
        <ReplyImages
          images={{}}
          streaming={false}
          send={vi.fn()}
          messageId="m1"
        >
          <Markdown text={twice} />
        </ReplyImages>
      </QueryClientProvider>
    );
    const view = render(draw());
    const d1s = () => [
      ...document.querySelectorAll<HTMLInputElement>(
        '[data-field="knn.d1"] input',
      ),
    ];
    await waitFor(() =>
      expect(d1s().map((input) => input.value)).toEqual(["5", "9"]),
    );
    // Changing the second saves the second, and only it.
    fireEvent.change(d1s()[1] as HTMLInputElement, { target: { value: "7" } });
    view.unmount();
    await waitFor(() => expect(saveUiState).toHaveBeenCalledTimes(1));
    expect(saveUiState.mock.calls[0]?.[1]).toBe(`${BLOCK}-1`);
    expect(kept[BLOCK]?.state.values).toEqual({ "knn.d1": "5" });
    expect(kept[`${BLOCK}-1`]?.state.values).toMatchObject({ "knn.d1": "7" });
  });

  it("still reads what Pim kept under a block's id from before blocks of one source were told apart", async () => {
    // The only block of its source has the id it always had.
    kept[BLOCK] = {
      version: 1,
      state: { values: { "knn.d1": "4" }, revealed: {}, submitted: {} },
      submitted: false,
      updatedAt: 0,
    };
    shown(UI_EXAMPLE, { send: vi.fn() });
    await waitFor(() => expect(field("knn.d1").value).toBe("4"));
  });

  it("keeps what the person typed over what Pim answers late with", async () => {
    kept[BLOCK] = {
      version: 3,
      state: { values: { "knn.d1": "9" }, revealed: {}, submitted: {} },
      submitted: false,
      updatedAt: 0,
    };
    shown(UI_EXAMPLE, { send: vi.fn() });
    fireEvent.change(field("knn.d1"), { target: { value: "5" } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(field("knn.d1").value).toBe("5");
  });

  it("saves once after a pause, whatever was typed in between", async () => {
    vi.useFakeTimers();
    shown(UI_EXAMPLE, { send: vi.fn() });
    for (const value of ["1", "12", "123"]) {
      fireEvent.change(field("knn.d1"), { target: { value } });
      await vi.advanceTimersByTimeAsync(200);
    }
    // 200 ms after the last change, 600 after the first: nothing yet.
    expect(saveUiState).not.toHaveBeenCalled();
    // Typing wasn't blocked: the field holds what was typed.
    expect(field("knn.d1").value).toBe("123");
    await vi.advanceTimersByTimeAsync(300);
    expect(saveUiState).toHaveBeenCalledTimes(1);
    expect(saveUiState).toHaveBeenCalledWith("m1", BLOCK, {
      version: 0,
      state: expect.objectContaining({
        values: expect.objectContaining({ "knn.d1": "123" }),
      }),
      submitted: false,
    });
  });

  it("tries a write that failed again, slower each time, then goes on from the version it holds", async () => {
    vi.useFakeTimers();
    saveUiState
      .mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new ApiError(502, "bad gateway"));
    shown(UI_EXAMPLE, { send: vi.fn() });
    fireEvent.change(field("knn.d1"), { target: { value: "5" } });
    await vi.advanceTimersByTimeAsync(500);
    expect(saveUiState).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(saveUiState).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(saveUiState).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1999);
    expect(saveUiState).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(saveUiState).toHaveBeenCalledTimes(3);
    // Every try carried the same state, over the version Pim never confirmed.
    const tries = saveUiState.mock.calls.map(([, , body]) => body);
    expect(new Set(tries.map((body) => JSON.stringify(body))).size).toBe(1);
    expect(tries[0]?.version).toBe(0);
    expect(kept[BLOCK]?.state.values?.["knn.d1"]).toBe("5");
    // Saved: nothing more is sent.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(saveUiState).toHaveBeenCalledTimes(3);
  });

  it("locks a form from what Pim kept as submitted, with no trailer in the chat", async () => {
    kept[BLOCK] = {
      version: 4,
      state: answeredState({ "knn.d1": "5", "knn.d2": "13", "knn.pred": "A" }),
      submitted: true,
      updatedAt: 0,
    };
    const send = vi.fn();
    shown(UI_EXAMPLE, { send });
    await waitFor(() => expect(field("knn.d1").disabled).toBe(true));
    expect(field("knn.d1").value).toBe("5");
    expect(screen.getAllByLabelText("Correct")).toHaveLength(3);
    expect(send).not.toHaveBeenCalled();
    expect(saveUiState).not.toHaveBeenCalled();
  });

  it("takes only a form's own fields from the answers its chat holds, so Pim isn't sent keys it would refuse", async () => {
    const source = [
      'sld = Slider("seats", null, 1, 50)',
      'a = TextInput("a")',
      'form = Form("f", null, null, @ToAssistant("Done"), [a])',
      "root = Stack([sld, form])",
    ].join("\n");
    const response: UiResponse = {
      block: "f",
      messageId: "m1",
      values: { "f.a": "typed", bogus: "1", constructor: "2" },
      graded: {},
    };
    const parsed = uiResponseOf(
      uiTurn("Answers", JSON.parse(JSON.stringify(response))),
    ) as UiResponse;
    // A key a turn's JSON gives as its own, as `__proto__` is when parsed.
    Object.defineProperty(parsed.values, "__proto__", {
      value: "3",
      enumerable: true,
    });
    shown(source, {
      send: vi.fn(),
      submitted: new Map([["f", parsed]]),
    });
    expect(field("f.a").value).toBe("typed");
    fireEvent.change(screen.getByRole("slider"), { target: { value: "12" } });
    await act(async () => {
      await vi.waitFor(() => expect(saveUiState).toHaveBeenCalled(), {
        timeout: 3000,
      });
    });
    const saved = saveUiState.mock.calls[0]?.[2].state.values ?? {};
    for (const key of Object.keys(saved)) {
      expect(
        key === "__proto__" || key === "bogus" || key === "constructor",
      ).toBe(false);
    }
    expect(saved["f.a"]).toBe("typed");
    expect(checkUiState(compile(source), { values: saved }).ok).toBe(true);
  });

  it("marks the block submitted once its turn was sent, and not before", async () => {
    let placed = () => {};
    const send = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          placed = resolve;
        }),
    );
    shown(UI_EXAMPLE, { send });
    fillAll();
    submit();
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    // Locked here, but the turn isn't placed: Pim holds it as an answer still open.
    expect(saveUiState.mock.calls.every(([, , body]) => !body.submitted)).toBe(
      true,
    );
    placed();
    await waitFor(() =>
      expect(saveUiState.mock.lastCall?.[2]).toMatchObject({
        submitted: true,
        state: { submitted: { knn: expect.anything() } },
      }),
    );
    expect(kept[BLOCK]?.submitted).toBe(true);
  });

  it("doesn't mark it submitted when the turn failed to send, and lets the form be answered again", async () => {
    shown(UI_EXAMPLE, {
      send: vi.fn().mockRejectedValue(new Error("offline")),
    });
    fillAll();
    submit();
    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    await waitFor(() => expect(kept[BLOCK]?.state.submitted).toEqual({}));
    expect(kept[BLOCK]?.submitted).toBe(false);
  });

  it("stops writing and locks what a stale write finds submitted elsewhere", async () => {
    saveUiState.mockRejectedValueOnce(
      new ApiError(409, "submitted", {
        current: {
          version: 7,
          state: answeredState({
            "knn.d1": "5",
            "knn.d2": "7",
            "knn.pred": "B",
          }),
          submitted: true,
          updatedAt: 0,
        },
      }),
    );
    shown(UI_EXAMPLE, { send: vi.fn() });
    fireEvent.change(field("knn.d1"), { target: { value: "9" } });
    fireEvent.change(field("knn.d2"), { target: { value: "7" } });
    fireEvent.change(field("knn.pred"), { target: { value: "B" } });
    await waitFor(() => expect(field("knn.d1").disabled).toBe(true), {
      timeout: 2000,
    });
    expect(saveUiState).toHaveBeenCalledTimes(1);
  });

  it("keeps nothing for a copy that can't send turns", async () => {
    shown(UI_EXAMPLE);
    fireEvent.change(field("knn.d1"), { target: { value: "5" } });
    await new Promise((resolve) => setTimeout(resolve, 650));
    expect(pim.uiStates).not.toHaveBeenCalled();
    expect(saveUiState).not.toHaveBeenCalled();
  });

  it("goes over a block saved from elsewhere since, the last writer winning", async () => {
    vi.useFakeTimers();
    saveUiState.mockRejectedValueOnce(
      new ApiError(409, "saved since", {
        current: {
          version: 5,
          state: { values: {}, revealed: {}, submitted: {} },
          submitted: false,
          updatedAt: 0,
        },
      }),
    );
    shown(UI_EXAMPLE, { send: vi.fn() });
    fireEvent.change(field("knn.d1"), { target: { value: "5" } });
    await vi.advanceTimersByTimeAsync(500);
    expect(saveUiState).toHaveBeenCalledTimes(2);
    expect(saveUiState.mock.calls.map(([, , body]) => body.version)).toEqual([
      0, 5,
    ]);
    expect(kept[BLOCK]?.state.values?.["knn.d1"]).toBe("5");
  });
});

/** A slider-driven price calculator over $state. */
const CALCULATOR = [
  "$seats = 8",
  'sld = Slider("seats", "Seats", 1, 50, $seats, 1, "seats")',
  'lab = Text($seats + " seats cost $" + $seats * 29 + " a month")',
  "root = Stack([sld, lab])",
].join("\n");

const slider = (name: string) =>
  document.querySelector<HTMLInputElement>(
    `[data-field="${name}"] input`,
  ) as HTMLInputElement;

describe("reactive $state in a reply", () => {
  it("recalculates a derived value as the slider moves", () => {
    const { container } = shown(CALCULATOR, { send: vi.fn() });
    expect(container.textContent).toContain("8 seats cost $232 a month");
    expect(slider("seats").value).toBe("8");
    expect(container.querySelector("output")?.textContent).toBe("8 seats");
    fireEvent.change(slider("seats"), { target: { value: "20" } });
    expect(container.textContent).toContain("20 seats cost $580 a month");
    expect(container.querySelector("output")?.textContent).toBe("20 seats");
    expect(slider("seats").value).toBe("20");
  });

  it("recalculates from a checkbox as it is ticked", () => {
    const { container } = shown(
      [
        "$vat = false",
        'vat = Checkbox("vat", "Add VAT", null, null, null, $vat)',
        'lab = Text($vat ? "Total 120" : "Total 100")',
        "root = Stack([vat, lab])",
      ].join("\n"),
      { send: vi.fn() },
    );
    expect(container.textContent).toContain("Total 100");
    fireEvent.click(screen.getByLabelText("Add VAT"));
    expect(container.textContent).toContain("Total 120");
    expect((screen.getByLabelText("Add VAT") as HTMLInputElement).checked).toBe(
      true,
    );
    fireEvent.click(screen.getByLabelText("Add VAT"));
    expect(container.textContent).toContain("Total 100");
  });

  it("draws a chart from state and draws it again when the slider moves", () => {
    const { container } = shown(
      [
        "$seats = 2",
        'sld = Slider("seats", "Seats", 1, 10, $seats)',
        'pts = [{label: "Solo", value: $seats * 10}, {label: "Team", value: $seats * 25}]',
        'chart = BarChart(pts, "label", "value", "Monthly cost")',
        'badge = Badge("Estimate", "warn")',
        "root = Stack([sld, chart, badge])",
      ].join("\n"),
      { send: vi.fn() },
    );
    const cells = () =>
      [...container.querySelectorAll("figure tbody td")].map(
        (cell) => cell.textContent,
      );
    expect(cells()).toEqual(["Solo", "20", "Team", "50"]);
    expect(container.querySelector("figure")?.getAttribute("data-chart")).toBe(
      "bar",
    );
    expect(
      container.querySelector('[role="img"]')?.getAttribute("aria-label"),
    ).toBe("Monthly cost");
    expect(
      [...container.querySelectorAll("figure th")].map(
        (cell) => cell.textContent,
      ),
    ).toEqual(["label", "value"]);
    fireEvent.change(slider("seats"), { target: { value: "4" } });
    expect(cells()).toEqual(["Solo", "40", "Team", "100"]);
    expect(container.querySelector('[data-tone="warn"]')?.textContent).toBe(
      "Estimate",
    );
  });

  it("keeps a slider's and a checkbox's state outside a form through Pim's writer, in a shape Pim accepts", async () => {
    vi.useFakeTimers();
    const source = [
      "$seats = 8",
      'sld = Slider("seats", "Seats", 1, 50, $seats, 1, "seats")',
      'lab = Text($seats + " seats cost $" + $seats * 29 + " a month")',
      'vat = Checkbox("vat", "Add VAT")',
      "root = Stack([sld, lab, vat])",
    ].join("\n");
    shown(source, { send: vi.fn() });
    fireEvent.change(slider("seats"), { target: { value: "30" } });
    fireEvent.click(screen.getByLabelText("Add VAT"));
    await vi.advanceTimersByTimeAsync(500);
    expect(saveUiState).toHaveBeenCalledTimes(1);
    expect(saveUiState).toHaveBeenCalledWith("m1", uiBlockId(source), {
      version: 0,
      state: expect.objectContaining({
        values: expect.objectContaining({ $seats: 30 }),
      }),
      submitted: false,
    });
    const body = saveUiState.mock.calls[0]?.[2];
    expect(checkUiState(compile(source), body?.state).ok).toBe(true);
  });

  it("draws a block again as Pim kept it", async () => {
    kept[uiBlockId(CALCULATOR)] = {
      version: 3,
      state: { values: { $seats: 40 }, revealed: {}, submitted: {} },
      submitted: false,
      updatedAt: 0,
    };
    const { container } = shown(CALCULATOR, { send: vi.fn() });
    await waitFor(() =>
      expect(container.textContent).toContain("40 seats cost $1160 a month"),
    );
    expect(slider("seats").value).toBe("40");
  });

  it("switches tabs bound to $state", () => {
    const { container } = shown(
      [
        "$tab = 0",
        't1 = TabItem("One", [Text("First page")])',
        't2 = TabItem("Two", [Text("Second page")])',
        "tabs = Tabs([t1, t2], $tab)",
        "root = Stack([tabs])",
      ].join("\n"),
      { send: vi.fn() },
    );
    expect(container.textContent).toContain("First page");
    fireEvent.click(screen.getByRole("tab", { name: "Two" }));
    expect(container.textContent).toContain("Second page");
    expect(
      screen.getByRole("tab", { name: "Two" }).getAttribute("aria-selected"),
    ).toBe("true");
  });
});

describe("actions a button runs", () => {
  const browser = (answer: boolean) => {
    const confirm = vi.fn((_message?: string) => answer);
    const opened = vi.fn(
      (_url?: string | URL, _target?: string, _features?: string) => null,
    );
    vi.stubGlobal("confirm", confirm);
    vi.stubGlobal("open", opened);
    return { confirm, opened };
  };

  it("opens an http address only after asking, with the whole address shown", () => {
    const { confirm, opened } = browser(true);
    shown(
      [
        'btn = Button("Open the docs", @OpenUrl("https://example.com/docs?a=1&b=2#top"))',
        "root = Stack([btn])",
      ].join("\n"),
    );
    expect(confirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Open the docs" }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0]?.[0]).toContain(
      "https://example.com/docs?a=1&b=2#top",
    );
    expect(opened).toHaveBeenCalledWith(
      "https://example.com/docs?a=1&b=2#top",
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("opens nothing when the person says no", () => {
    const { opened } = browser(false);
    shown(
      'btn = Button("Go", @OpenUrl("https://example.com"))\nroot = Stack([btn])',
    );
    fireEvent.click(screen.getByRole("button", { name: "Go" }));
    expect(opened).not.toHaveBeenCalled();
  });

  it("refuses a non-http address, plain or kept, without asking", async () => {
    const { confirm, opened } = browser(true);
    shown(
      'btn = Button("Go", @OpenUrl("javascript:alert(1)"))\nroot = Stack([btn])',
    );
    fireEvent.click(screen.getByRole("button", { name: "Go" }));
    expect(confirm).not.toHaveBeenCalled();
    expect(opened).not.toHaveBeenCalled();
    cleanup();
    const source = [
      '$dest = "https://example.com"',
      'btn = Button("Go", @OpenUrl($dest))',
      "root = Stack([btn])",
    ].join("\n");
    // What Pim kept is no more trusted than the block's own text.
    kept[uiBlockId(source)] = {
      version: 1,
      state: {
        values: { $dest: "javascript:alert(1)" },
        revealed: {},
        submitted: {},
      },
      submitted: false,
      updatedAt: 0,
    };
    shown(source, { send: vi.fn() });
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.click(screen.getByRole("button", { name: "Go" }));
    expect(confirm).not.toHaveBeenCalled();
    expect(opened).not.toHaveBeenCalled();
  });

  it("copies text to the clipboard", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    shown('btn = Button("Copy it", @Copy("hello there"))\nroot = Stack([btn])');
    fireEvent.click(screen.getByRole("button", { name: "Copy it" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("hello there"));
  });

  it("sends a @ToAssistant message with its context, once per click", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    shown(
      'btn = Button("Ask", @ToAssistant("Tell me more", {n: 1}))\nroot = Stack([btn])',
      { send },
    );
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0]?.[0]).toContain("Tell me more");
    expect(send.mock.calls[0]?.[0]).toContain('"n":1');
  });

  it("sends a plain button's label when it has no action", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    shown('btn = Button("Plain ask")\nroot = Stack([btn])', { send });
    fireEvent.click(screen.getByRole("button", { name: "Plain ask" }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0]?.[0]).toBe("Plain ask");
  });
});

describe("more quiz grading", () => {
  it("grades text regardless of case and surrounding space", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    shown(
      [
        'a = TextInput("capital", "Capital", "Paris")',
        'form = Form("geo", "Geography", "Check", @ToAssistant("Done"), [a])',
        "root = Stack([form])",
      ].join("\n"),
      { send },
    );
    fireEvent.change(field("geo.capital"), { target: { value: "  paris " } });
    fireEvent.click(screen.getByRole("button", { name: "Check" }));
    expect(screen.getAllByLabelText("Correct")).toHaveLength(1);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0]?.[0]).toContain("Score: 1 / 1");
  });

  it("grades a choice exactly, case included", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    shown(
      [
        'a = Select("pred", "Predicted", ["A", "a"], "A")',
        'form = Form("f", null, "Check", @ToAssistant("Done"), [a])',
        "root = Stack([form])",
      ].join("\n"),
      { send },
    );
    fireEvent.change(field("f.pred"), { target: { value: "a" } });
    fireEvent.click(screen.getByRole("button", { name: "Check" }));
    expect(screen.getAllByLabelText("Wrong")).toHaveLength(1);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0]?.[0]).toContain("Score: 0 / 1");
  });

  it("checks a form's checkbox and slider when it is submitted", () => {
    const send = vi.fn().mockResolvedValue(undefined);
    shown(
      [
        'ok = Checkbox("ok", "Sure", true, null, true)',
        'n = Slider("n", "Pick", 0, 10, null, 1, null, 4)',
        'form = Form("f", null, null, @ToAssistant("Done"), [ok, n])',
        "root = Stack([form])",
      ].join("\n"),
      { send },
    );
    const submitButton = () =>
      screen.getByRole("button", { name: "Submit" }) as HTMLButtonElement;
    expect(submitButton().disabled).toBe(true);
    fireEvent.click(screen.getByLabelText("Sure"));
    fireEvent.change(slider("f.n"), { target: { value: "7" } });
    expect(submitButton().disabled).toBe(false);
    fireEvent.click(submitButton());
    expect(screen.getByText("Expected 4")).toBeTruthy();
    expect(screen.getAllByRole("img", { name: "Wrong" })).toHaveLength(1);
    expect(screen.getAllByRole("img", { name: "Correct" })).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("plays an audio clip in the chat and refuses an unsafe address", () => {
    const play = vi.fn().mockResolvedValue(undefined);
    const pause = vi.fn();
    vi.spyOn(window.HTMLMediaElement.prototype, "play").mockImplementation(
      play,
    );
    vi.spyOn(window.HTMLMediaElement.prototype, "pause").mockImplementation(
      pause,
    );
    const { container } = shown(
      'clip = AudioClip("/workspace/clip.mp3", "Listen")\nroot = Stack([clip])',
    );
    const button = screen.getByRole("button", { name: /Listen/ });
    expect(container.querySelector("audio")?.getAttribute("src")).toBe(
      fileContentUrl("/workspace/clip.mp3"),
    );
    fireEvent.click(button);
    expect(play).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: /Listen/ }));
    expect(pause).toHaveBeenCalledTimes(1);
    cleanup();
    shown(
      'clip = AudioClip("javascript:alert(1)", "Bad clip")\nroot = Stack([clip])',
    );
    expect(document.querySelector("audio")).toBeNull();
    expect(screen.queryByRole("button", { name: /Bad clip/ })).toBeNull();
    expect(screen.getByText("Bad clip")).toBeTruthy();
  });

  it("loads a workspace clip through Pim's file address", () => {
    const { container } = shown(
      'clip = AudioClip("/workspace/sfx/shot.wav", "SSG")\nroot = Stack([clip])',
    );
    expect(container.querySelector("audio")?.getAttribute("src")).toBe(
      fileContentUrl("/workspace/sfx/shot.wav"),
    );
    expect(screen.getByRole("button", { name: /SSG/ })).toBeTruthy();
  });
});

describe("a ui block while its message streams", () => {
  const send = vi.fn(async (_text: string) => {});
  const client = new QueryClient();
  const fence = (source: string) => `Here you go:\n\n\`\`\`ui\n${source}`;
  const view = (text: string, streaming: boolean) => (
    <QueryClientProvider client={client}>
      <ReplyImages images={{}} streaming={streaming} send={send} messageId="m1">
        <Markdown text={text} streaming={streaming} />
      </ReplyImages>
    </QueryClientProvider>
  );
  const fields = () => document.querySelectorAll("[data-field]").length;
  const submitButton = () =>
    document.querySelector<HTMLButtonElement>('[data-part="submit"]');

  beforeEach(() => {
    vi.useFakeTimers();
    send.mockClear();
  });

  /** The source arriving in thirds, as `render` shows it. */
  async function arrive(
    rerender: (ui: ReactElement) => void,
    each: () => void,
  ) {
    for (const end of [0.3, 0.6, 0.85, 1]) {
      rerender(
        view(
          fence(UI_EXAMPLE.slice(0, Math.floor(UI_EXAMPLE.length * end))),
          true,
        ),
      );
      await act(async () => {
        vi.advanceTimersByTime(20);
      });
      each();
    }
  }

  it("shows each component as its statement completes, and never throws", async () => {
    const { rerender, container } = render(view(fence(""), true));
    const seen: number[] = [];
    await arrive(rerender, () => {
      seen.push(fields());
      expect(container.textContent).not.toMatch(/unterminated|<number|<row/);
    });
    // Components arrive one after another, never leaving once there.
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
    expect(new Set(seen).size).toBeGreaterThan(1);
    rerender(view(`${fence(UI_EXAMPLE)}\n\`\`\``, false));
    expect(fields()).toBe(3);
  });

  it("draws an open fence that briefly equals an earlier whole one as the open one, and leaves the earlier whole", async () => {
    const source = [
      'a = TextInput("a", "A", null, null, false)',
      'form = Form("f", null, "Go", null, [a])',
      "root = Stack([form])",
    ].join("\n");
    const text = `\`\`\`ui\n${source}\n\`\`\`\n\nAgain:\n\n\`\`\`ui\n${source}`;
    render(view(text, true));
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    const buttons = [
      ...document.querySelectorAll<HTMLButtonElement>('[data-part="submit"]'),
    ];
    expect(buttons).toHaveLength(2);
    // The first is whole: it can be submitted. The second is still arriving: it can't.
    expect(buttons.map((button) => button.disabled)).toEqual([false, true]);
  });

  it("carries what is typed in each of two identical blocks to the block that replaces it", async () => {
    const source = [
      'a = TextInput("a", "A")',
      'form = Form("f", null, null, null, [a])',
      "root = Stack([form])",
    ].join("\n");
    const both = (second: string, streaming: boolean) =>
      `\`\`\`ui\n${source}\n\`\`\`\n\nAgain:\n\n\`\`\`ui\n${second}${streaming ? "" : "\n```"}`;
    const { rerender } = render(view(both(source, true), true));
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    const inputs = () => [
      ...document.querySelectorAll<HTMLInputElement>(
        '[data-field="f.a"] input',
      ),
    ];
    expect(inputs()).toHaveLength(2);
    fireEvent.change(inputs()[1] as HTMLInputElement, {
      target: { value: "second" },
    });
    rerender(view(both(source, false), false));
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    // What was typed in the second is still in the second, and not in the first.
    expect(inputs().map((input) => input.value)).toEqual(["", "second"]);
  });

  it("keeps a value typed mid-stream through the end, and saves it under the final id", async () => {
    const { rerender } = render(view(fence(""), true));
    let typed = false;
    await arrive(rerender, () => {
      if (!typed && fields() >= 1) {
        typed = true;
        fireEvent.change(field("knn.d1"), { target: { value: "5" } });
      }
      if (typed) expect(field("knn.d1").value).toBe("5");
    });
    expect(typed).toBe(true);
    // Nothing is written under the ids of cuts of the block.
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    expect(saveUiState).not.toHaveBeenCalled();
    rerender(view(`${fence(UI_EXAMPLE)}\n\`\`\``, false));
    expect(field("knn.d1").value).toBe("5");
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    expect(saveUiState).toHaveBeenCalledTimes(1);
    expect(saveUiState.mock.calls[0]?.[1]).toBe(BLOCK);
    expect(kept[BLOCK]?.state?.values?.["knn.d1"]).toBe("5");
  });

  it("keeps fields editable but submit disabled until the stream completes", async () => {
    const { rerender } = render(view(fence(""), true));
    await arrive(rerender, () => {});
    // Every field is there and can be filled in; nothing can be sent.
    fillAll();
    expect(field("knn.d1").value).toBe("5");
    expect(submitButton()?.disabled).toBe(true);
    fireEvent.submit(document.querySelector("form") as HTMLFormElement);
    submitButton()?.click();
    expect(send).not.toHaveBeenCalled();
    rerender(view(`${fence(UI_EXAMPLE)}\n\`\`\``, false));
    expect(submitButton()?.disabled).toBe(false);
    submit();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("keeps the last good render when a newer cut is broken", async () => {
    const { rerender, container } = render(view(fence(""), true));
    const good = 't = Text("Hello there")\nroot = Stack([t])\n';
    rerender(view(fence(good), true));
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(container.textContent).toContain("Hello there");
    rerender(view(fence(`${good}x = Bogus(`), true));
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    // The broken cut is held back: what stood, stands.
    expect(container.textContent).toContain("Hello there");
    expect(container.textContent).not.toContain("couldn't be shown");
  });

  it("carries nothing on when a block goes mid-stream, but to the block that replaces it in the same commit", async () => {
    const source = [
      'a = TextInput("a", "A")',
      'form = Form("f", null, null, null, [a])',
      "root = Stack([form])",
    ].join("\n");
    const text = fence(source);
    const input = () =>
      document.querySelector<HTMLInputElement>(
        '[data-field="f.a"] input',
      ) as HTMLInputElement;
    const mounted = async (element: ReactElement) => {
      const shown = render(element);
      await act(async () => {
        vi.advanceTimersByTime(300);
      });
      return shown;
    };
    // Replaced in one commit, as when the message is drawn anew: what was typed comes along, and again to the next.
    const first = await mounted(<div key="one">{view(text, true)}</div>);
    fireEvent.change(input(), { target: { value: "typed" } });
    first.rerender(<div key="two">{view(text, true)}</div>);
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(input().value).toBe("typed");
    first.rerender(<div key="three">{view(text, true)}</div>);
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(input().value).toBe("typed");
    // Gone with the stream unfinished, and nothing waits for a block that never comes.
    first.unmount();
    await act(async () => {
      vi.advanceTimersByTime(CARRY_FOR_MS - 1);
    });
    const soon = await mounted(view(text, true));
    // A block that comes back in time still finds it.
    expect(input().value).toBe("typed");
    soon.unmount();
    await act(async () => {
      vi.advanceTimersByTime(CARRY_FOR_MS + 1);
    });
    const later = await mounted(view(text, true));
    expect(input().value).toBe("");
    later.unmount();
  });
});
