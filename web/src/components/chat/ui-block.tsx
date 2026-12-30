import { Renderer } from "@openuidev/react-lang";
import {
  compile,
  createUiStreamParser,
  extraState,
  formSummary,
  httpUrlOf,
  initialUiState,
  stateSummary,
  storableState,
  stringOf,
  turnFits,
  type UiProgram,
  type UiResponse,
  type UiState,
  uiBlockId,
  uiTurn,
  type Value,
} from "@pim/ui-lang";
import {
  memo,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Markdown } from "~/components/chat/markdown-lazy";
import { Reply } from "~/components/chat/reply-blocks";
import { PimUi, pimLibrary } from "~/components/chat/ui-library";
import { useI18n } from "~/components/i18n";
import { pim, type StoredUiState } from "~/lib/pim-api";
import { loadUiStates, UiStateWriter } from "~/lib/ui-state";

/**
 * A ```ui block of an agent's message, drawn with OpenUI Lang and Pim's own
 * components (@openuidev/react-lang's Renderer over the library in
 * ui-library.tsx). While the block streams in, OpenUI's streaming parser
 * renders it progressively; its fields stay editable but nothing sends or
 * runs until the fence closes. What a block holds is kept by Pim as it
 * changes (see lib/ui-state.ts), so a reload, or a remount after being
 * scrolled away, draws it as it was — drafts, $state, and locked forms
 * alike. A form's @ToAssistant turn goes through the composer's own send
 * path, once, with the score and answers appended and the structured
 * trailer riding along, so the form stays locked however it is drawn again.
 * A block the parser cannot draw at all — a legacy v2 block, say — shows as
 * its fallback Markdown or as code, with a note, and never crashes.
 */

/** A ```ui fence, as the model wrote it. */
export function isUiBlock(language: string): boolean {
  return language === "ui";
}

/**
 * What the person typed into a block while it streamed, by message and place,
 * for the block drawn anew when the stream ends and the message is drawn
 * another way. An entry whose block goes while the stream is still going waits
 * `CARRY_FOR_MS` for the block that replaces it, then is dropped, so nothing
 * typed into a block that never comes back is kept for good.
 */
const carried = new Map<
  string,
  { values: UiState["values"]; expires: ReturnType<typeof setTimeout> | null }
>();

/** How long what was typed waits for the block that replaces its own: the new one draws within a parse or two. */
export const CARRY_FOR_MS = 5000;

/** What was typed in the block at `key`, made if there is none yet and kept for as long as a block holds it. */
function claimCarried(
  key: string,
  values?: UiState["values"],
): UiState["values"] {
  let entry = carried.get(key);
  if (entry === undefined) {
    entry = { values: values ?? {}, expires: null };
    carried.set(key, entry);
  } else if (values !== undefined) entry.values = values;
  if (entry.expires !== null) clearTimeout(entry.expires);
  entry.expires = null;
  return entry.values;
}

/** The block that held what was typed at `key` is gone before its stream finished: it is dropped unless a block claims it in time. */
function releaseCarried(key: string, values: UiState["values"]): void {
  const entry = carried.get(key);
  if (entry === undefined || entry.values !== values) return;
  if (entry.expires !== null) clearTimeout(entry.expires);
  entry.expires = setTimeout(() => {
    if (carried.get(key) === entry) carried.delete(key);
  }, CARRY_FOR_MS);
}

/** What was typed at `key` is no longer wanted. */
function dropCarried(key: string): void {
  const entry = carried.get(key);
  if (entry?.expires != null) clearTimeout(entry.expires);
  carried.delete(key);
}

/** The component name a field's value is kept under in the Renderer's store, by its tag. */
const FIELD_COMPONENT: Record<string, string> = {
  input: "TextInput",
  number: "NumberInput",
  select: "Select",
  checkbox: "Checkbox",
  slider: "Slider",
};

/** A UiState as the Renderer reads it back: $state and controls at the top, form fields under their form. */
function rendererState(
  program: UiProgram,
  state: UiState,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of program.stateKeys) {
    if (key.includes(".")) continue;
    const value = state.values[key];
    if (value !== undefined) out[key] = value;
  }
  for (const form of Object.values(program.forms)) {
    const fields: Record<string, { value: Value; componentType: string }> = {};
    for (const field of form.fields) {
      const value =
        state.submitted[form.id]?.values[field.key] ?? state.values[field.key];
      if (value !== undefined)
        fields[field.name] = {
          value,
          componentType: FIELD_COMPONENT[field.tag] as string,
        };
    }
    if (Object.keys(fields).length > 0) out[form.id] = fields;
  }
  return out;
}

/** The state a block starts with: what Pim kept of it, relocked for any form its chat already answered. */
function seededState(
  program: UiProgram,
  submitted: ReadonlyMap<string, UiResponse> | undefined,
  stored?: StoredUiState["state"],
): UiState {
  const state = initialUiState();
  Object.assign(state.values, stored?.values);
  Object.assign(state.revealed, stored?.revealed);
  Object.assign(state.submitted, stored?.submitted);
  for (const [formId, response] of submitted ?? []) {
    const spec = program.forms[formId];
    if (spec === undefined) continue;
    state.submitted[formId] = {
      values: response.values,
      graded: Object.fromEntries(
        spec.fields
          .filter((field) => field.graded)
          .map((field) => [field.key, response.graded[field.key] === true]),
      ),
    };
    state.revealed[formId] = true;
    // Only the form's own fields: a trailer is text of a turn, and may name anything.
    const keys = new Set(spec.fields.map((field) => field.key));
    for (const [key, value] of Object.entries(response.values)) {
      if (keys.has(key)) state.values[key] = value;
    }
    if (response.state !== undefined)
      Object.assign(state.values, response.state);
  }
  return state;
}

/** Draws one block of ui source; its fallback, when it can't be drawn. */
export const UiBlock = memo(function UiBlock({
  source,
  fallback,
  open: openInText = false,
  slot,
  block,
}: {
  source: string;
  /** Its source as a code block, kept for where nothing else can be shown. */
  fallback: ReactNode;
  /** Whether it is the fence its message has open at its end. */
  open?: boolean;
  /** Which of its message's ui blocks it is, by order. */
  slot?: number;
  /** Its id within its message (see `uiBlockIds`), which Pim keeps its state under. */
  block?: string;
}) {
  const { streaming, messageId } = useContext(Reply);
  const { t } = useI18n();
  const open = streaming && openInText;
  // OpenUI's streaming parser, fed the source as it arrives: it decides what
  // can already be drawn, and the Renderer draws the same tree live.
  const stream = useMemo(() => createUiStreamParser(), []);
  const parsed = stream.set(source, !open);
  // The compiled block (forms, state keys) for grading and keeping. Reading
  // it is cheap beside the draw, and a partial source still names its forms.
  const program = useMemo(() => compile(source), [source]);
  if (parsed.root === null) {
    if (open)
      return <div className="my-4 h-24 animate-pulse rounded-2xl bg-muted" />;
    const error = program.diagnostics.find(
      (diagnostic) => diagnostic.severity === "error",
    );
    return (
      <div className="my-4 min-w-0">
        {program.fallbackMarkdown.trim() !== "" && (
          <Markdown text={program.fallbackMarkdown} untrusted />
        )}
        <p className="mt-1 text-[13px] text-muted-foreground">
          {t("uiFallbackNote")}
          {error && <span className="text-destructive"> {error.message}</span>}
        </p>
        {program.fallbackMarkdown.trim() === "" && fallback}
      </div>
    );
  }
  return (
    <UiProgramView
      source={source}
      program={program}
      block={block ?? uiBlockId(source)}
      complete={!open}
      carryKey={
        messageId !== undefined && slot !== undefined
          ? `${messageId}#${slot}`
          : undefined
      }
    />
  );
});

/** One whole block, holding its state between the events that change it. */
function UiProgramView({
  source,
  program,
  block,
  complete,
  carryKey,
}: {
  source: string;
  program: UiProgram;
  /** Its id within its message (see `uiBlockId`), which Pim keeps its state under. */
  block: string;
  /**
   * False while the block streams in: nothing is kept or sent until the
   * fence closes, though what is typed is carried to the block that
   * replaces this one.
   */
  complete: boolean;
  /** Where what the person typed while it streamed is carried to the block that replaces this one when the message is drawn anew. */
  carryKey: string | undefined;
}) {
  const reply = useContext(Reply);
  const { t } = useI18n();
  /** The state the Renderer starts from, and a tick that redraws it from Pim's kept state when that arrives late. */
  const seedTypedCount = useRef(0);
  const [seed, setSeed] = useState<UiState>(() => {
    const state = seededState(program, reply.submitted);
    if (carryKey !== undefined) {
      const typed = complete
        ? (carried.get(carryKey)?.values ?? {})
        : claimCarried(carryKey);
      for (const [key, value] of Object.entries(typed)) {
        if (program.stateKeys.includes(key)) {
          state.values[key] = value;
          seedTypedCount.current += 1;
        }
      }
    }
    return state;
  });
  const [remount, setRemount] = useState(0);
  /** The live state mirrored out of the Renderer: what the person has set, by key. */
  const live = useRef<UiState>({
    values: { ...seed.values },
    revealed: { ...seed.revealed },
    submitted: { ...seed.submitted },
  });
  const [submittedForms, setSubmittedForms] = useState(live.current.submitted);
  const submittedRef = useRef(submittedForms);
  submittedRef.current = submittedForms;
  const [problem, setProblem] = useState<string | null>(null);
  const sending = useRef(false);
  const [busy, setBusy] = useState(false);
  /**
   * Whether the person has changed anything since the block was drawn: what Pim kept then doesn't replace it.
   * What was typed while this block streamed in counts, so the block that replaces it saves it.
   */
  const touched = useRef(seedTypedCount.current > 0);
  /** The form whose submit action is running right now, so its turn is recognised as it arrives. */
  const pendingForm = useRef<string | null>(null);
  const programRef = useRef(program);
  programRef.current = program;
  const completeRef = useRef(complete);
  completeRef.current = complete;

  // Only a message the person can talk in is theirs to keep state for: a public copy has no Pim to ask.
  const message =
    reply.send !== undefined ? reply.messageId?.split(":")[0] : undefined;
  const messageRef = useRef(message);
  messageRef.current = message;
  const blockRef = useRef(block);
  blockRef.current = block;
  const writer = useRef<UiStateWriter | null>(null);
  if (writer.current === null) {
    writer.current = new UiStateWriter(
      (version, state, submitted) =>
        pim.saveUiState(
          messageRef.current as string,
          blockRef.current,
          { version, state, submitted },
          ...(reply.chat ? ([reply.chat] as const) : ([] as const)),
        ),
      // Submitted from elsewhere: it is as it was submitted here too.
      (stored) => {
        adoptSeeded(
          seededState(programRef.current, reply.submitted, stored.state),
        );
      },
    );
  }

  /** Takes a state made elsewhere (Pim's kept state, a trailer's) as this block's own. */
  const adoptSeeded = (state: UiState) => {
    live.current = {
      values: { ...state.values },
      revealed: { ...state.revealed },
      submitted: { ...state.submitted },
    };
    submittedRef.current = state.submitted;
    setSubmittedForms(state.submitted);
    setSeed(state);
    setRemount((tick) => tick + 1);
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: read once, when the block is drawn; `adoptSeeded` and `reply` only reach the state it is drawn from.
  useEffect(() => {
    const saving = writer.current;
    if (message === undefined) return;
    let current = true;
    loadUiStates(message)
      .then((blocks) => {
        const stored = blocks[block];
        if (!current || stored === undefined) return;
        saving?.adopt(stored.version);
        if (!touched.current)
          adoptSeeded(
            seededState(programRef.current, reply.submitted, stored.state),
          );
      })
      // Not there to read: the block is as the message drew it, and what is typed is still saved.
      .catch(() => {});
    return () => {
      current = false;
      // Leaving the page or the chat doesn't lose the last change.
      saving?.flush();
    };
  }, [message, block]);

  /** Has Pim keep the live state: for good once every form is answered and nothing is left to send. */
  const keep = (submittedFlag?: boolean) => {
    if (messageRef.current === undefined || !completeRef.current) return;
    const forms = Object.keys(programRef.current.forms);
    const done =
      submittedFlag ??
      (forms.length > 0 &&
        forms.every((form) => live.current.submitted[form] !== undefined) &&
        !sending.current);
    writer.current?.write(storableState(live.current), {
      submitted: done,
      now: done,
    });
  };

  /** Lets a submitted form be answered again, after a send that didn't go. */
  const unlock = (form: string) => {
    const freed: UiState = {
      values: { ...live.current.values },
      revealed: { ...live.current.revealed },
      submitted: { ...live.current.submitted },
    };
    delete freed.submitted[form];
    delete freed.revealed[form];
    live.current = freed;
    submittedRef.current = freed.submitted;
    setSubmittedForms(freed.submitted);
    keep(false);
  };

  /** What the Renderer reports changed, folded into this block's state and kept. */
  const onStateUpdate = (reported: Record<string, unknown>) => {
    touched.current = true;
    const current = programRef.current;
    for (const [key, value] of Object.entries(reported)) {
      if (key.startsWith("$")) {
        if (current.stateKeys.includes(key))
          live.current.values[key] = value as Value;
        continue;
      }
      const form = current.forms[key];
      if (form !== undefined && typeof value === "object" && value !== null) {
        for (const [fieldName, held] of Object.entries(
          value as Record<string, unknown>,
        )) {
          const field = form.fields.find(
            (candidate) => candidate.name === fieldName,
          );
          if (field === undefined) continue;
          const fieldValue =
            typeof held === "object" && held !== null && "value" in held
              ? (held as { value: Value }).value
              : (held as Value);
          if (fieldValue !== undefined)
            live.current.values[field.key] = fieldValue;
        }
        continue;
      }
      if (current.stateKeys.includes(key))
        live.current.values[key] = value as Value;
    }
    if (!completeRef.current) {
      if (carryKey !== undefined) claimCarried(carryKey, live.current.values);
      return;
    }
    keep();
  };

  /** Runs one action event the Renderer hands up: a turn to send, a link to open, text to copy. */
  const onAction = (event: {
    type: string;
    params?: Record<string, unknown>;
    humanFriendlyMessage?: string;
    formName?: string;
  }) => {
    if (!completeRef.current) return;
    if (event.type === "continue_conversation") {
      const formId = event.formName ?? pendingForm.current ?? undefined;
      const messageText = event.humanFriendlyMessage ?? "";
      const spec =
        formId !== undefined ? programRef.current.forms[formId] : undefined;
      const submitted =
        formId !== undefined ? live.current.submitted[formId] : undefined;
      if (
        reply.send !== undefined &&
        spec !== undefined &&
        submitted !== undefined
      ) {
        if (sending.current) return;
        const values = Object.fromEntries(
          spec.fields.map((field) => [
            field.key,
            stringOf(submitted.values[field.key] ?? ""),
          ]),
        );
        const response: UiResponse = {
          block: formId as string,
          ...(reply.messageId !== undefined
            ? { messageId: reply.messageId }
            : {}),
          values,
          graded: submitted.graded,
          ...(event.params?.context !== undefined
            ? { context: event.params.context }
            : {}),
        };
        const extra = extraState(programRef.current, live.current);
        if (Object.keys(extra).length > 0) response.state = extra;
        const summary = formSummary(spec, submitted);
        const readable = [
          messageText.includes("Score:")
            ? messageText
            : [messageText, summary].filter(Boolean).join("\n\n"),
          stateSummary(extra),
        ]
          .filter((part) => part !== "")
          .join("\n\n");
        const turn = uiTurn(readable, response);
        if (!turnFits(turn)) {
          unlock(formId as string);
          setProblem(t("uiTurnTooLong"));
          return;
        }
        sending.current = true;
        setBusy(true);
        void reply
          .send(turn)
          .then(() => {
            setProblem(null);
            sending.current = false;
            setBusy(false);
            keep(true);
          })
          .catch(() => {
            sending.current = false;
            setBusy(false);
            unlock(formId as string);
            setProblem(t("uiSendFailed"));
          });
        return;
      }
      // A plain @ToAssistant: its message is the person's turn, its context rides along readably.
      if (reply.send !== undefined && messageText !== "") {
        if (sending.current) return;
        const context = event.params?.context;
        const text =
          context === undefined
            ? messageText
            : `${messageText}\n\n${typeof context === "string" ? context : JSON.stringify(context)}`;
        sending.current = true;
        setBusy(true);
        void reply
          .send(text)
          .then(() => setProblem(null))
          .catch(() => setProblem(t("uiSendFailed")))
          .finally(() => {
            sending.current = false;
            setBusy(false);
          });
      }
      return;
    }
    if (event.type === "open_url") {
      // Checked again here, whatever the model wrote: only an http or https address is ever opened, and only if the person says so after seeing all of it.
      const url = httpUrlOf(String(event.params?.url ?? ""));
      if (url !== null && window.confirm(t("uiOpenUrlConfirm", { url }))) {
        window.open(url, "_blank", "noopener,noreferrer");
      }
      return;
    }
    if (event.type === "Copy") {
      void navigator.clipboard
        ?.writeText(String(event.params?.text ?? ""))
        .catch(() => {});
    }
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: the context's own functions read refs
  const pimContext = useMemo(
    () => ({
      settled: complete,
      busy,
      program,
      submittedForms,
      submitForm: (
        formId: string,
        values: Record<string, Value>,
        graded: Record<string, boolean>,
      ) => {
        touched.current = true;
        pendingForm.current = formId;
        live.current.submitted[formId] = { values, graded };
        live.current.revealed[formId] = true;
        Object.assign(live.current.values, values);
        submittedRef.current = live.current.submitted;
        setSubmittedForms({ ...live.current.submitted });
        setProblem(null);
      },
      formSettled: () => {
        pendingForm.current = null;
        keep();
      },
      reportValue: (key: string, value: Value) => {
        touched.current = true;
        live.current.values[key] = value;
        if (!completeRef.current) {
          if (carryKey !== undefined)
            claimCarried(carryKey, live.current.values);
          return;
        }
        keep();
      },
    }),
    [complete, busy, program, submittedForms],
  );

  // A block that goes while its message is still arriving doesn't keep what was typed in it for good (see `carried`).
  useEffect(() => {
    if (!carryKey || complete) return;
    claimCarried(carryKey, live.current.values);
    return () => releaseCarried(carryKey, live.current.values);
  }, [carryKey, complete]);

  // The block is whole: what the person typed while it streamed is kept, under its final id.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when it becomes complete
  useEffect(() => {
    if (!complete) return;
    if (touched.current) keep();
    if (carryKey) dropCarried(carryKey);
  }, [complete]);

  return (
    <div className="my-4 min-w-0 rounded-2xl border bg-background p-4">
      <PimUi.Provider value={pimContext}>
        <Renderer
          key={remount}
          response={source}
          library={pimLibrary}
          isStreaming={!complete}
          initialState={rendererState(program, seed)}
          onAction={onAction}
          onStateUpdate={onStateUpdate}
        />
      </PimUi.Provider>
      {problem !== null && (
        <p className="mt-3 text-[13px] text-destructive" role="alert">
          {problem}
        </p>
      )}
    </div>
  );
}
