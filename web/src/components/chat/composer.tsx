import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Dialog } from "radix-ui";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { AppIcon } from "~/components/app-icon";
import { ArtifactIcon } from "~/components/artifact-icon";
import {
  type CacheRetentionChoice,
  ModelMark,
  ModelMenuItems,
  type ThinkingChoice,
  useSessionModel,
} from "~/components/chat/model-menu";
import { ThinkingMeter } from "~/components/chat/thinking-meter";
import { FileKindIcon } from "~/components/file-kind-icon";
import { type TranslationKey, useI18n } from "~/components/i18n";
import {
  AlertCircle,
  ArrowUp,
  AudioLines,
  Camera,
  Check,
  Loader2,
  Paperclip,
  Plus,
  Sparkles,
  Square,
  X,
} from "~/components/icons";
import { Button } from "~/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import {
  PromptInput,
  type PromptInputAttachment,
  type PromptInputMessage,
  PromptInputProvider,
  PromptInputSubmit,
  PromptInputTextarea,
  usePromptInputAttachments,
  usePromptInputController,
} from "~/components/ui/prompt-input";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "~/components/ui/tooltip";
import {
  type AppDraft,
  ComposeError,
  chatComposers,
} from "~/lib/chat-composers";
import { baseName } from "~/lib/files";
import {
  type Agent,
  ApiError,
  type DirectoryApp,
  FILES_ROOT,
  type ModelInfo,
  type ModelSettings,
  pim,
  type UserContent,
} from "~/lib/pim-api";
import {
  agentsQuery,
  appDirectoryQuery,
  appsQuery,
  artifactQuery,
  computerQuery,
} from "~/lib/queries";
import { cn } from "~/lib/utils";

export interface ComposerProps {
  onSend: (content: UserContent) => void;
  onStop?: () => void;
  /** Pim is working on this session. Sending still works: Pim queues it. */
  busy: boolean;
  disabled?: boolean;
  placeholder?: string;
  /** Optional context below the input, such as whose agent this chat visits. */
  disclaimer?: ReactNode;
  autoFocus?: boolean;
  /** Editable text to start a new message with; nothing is sent automatically. */
  initialInput?: string;
  /** Replaces the text and focuses the box each time it changes, such as for a suggestion to edit. */
  fill?: { text: string; id: number };
  /** Keeps unsent text under this key, such as the chat's id, while other chats are open. */
  draftKey?: string;
  /** Beside the attach buttons, such as whom a new chat is with. */
  controls?: ReactNode;
  /**
   * The agent the chat is with, whose connectors an @ offers and whose model
   * the chat starts on; none shows no picker.
   */
  agent?: Pick<Agent, "id" | "name">;
  /**
   * The chat's id, whose model the picker chooses for this chat alone. A
   * chat not yet started has none, and no picker.
   */
  session?: string;
  /**
   * For a chat not yet started: the model it will begin on, chosen in the
   * picker (`useDraftModel`), in place of the chat's own.
   */
  draftModel?: Pick<
    ReturnType<typeof useSessionModel>,
    "settings" | "current" | "pinned" | "fallback"
  > & { choose: ModelChoice; thinking?: ThinkingChoice | undefined };
  /**
   * Whether attachments are saved to your files, where your agents read
   * them. Not in a visit or a guest's app, whose agent can't reach your
   * computer: there only images go, to a model that sees them.
   */
  uploads?: boolean;
  /** Hides the attach and camera buttons, for a composer whose destination takes only text. */
  hideAttach?: boolean;
}

/** The mention being typed just before the caret: an @ at the start of a word, and what follows it. */
const MENTION = /(?:^|\s)@([^\s@]{0,40})$/;

/** What an @ offers: a connector, with whether the chat's agent works with it already. */
type MentionChoice = { app: DirectoryApp; listed: boolean };

/** A connector picked from an @, and the text its mention replaces. */
type AppMention = { app: DirectoryApp; start: number; end: number };

/** How many choices an @ shows at once. */
const MAX_MENTION_CHOICES = 6;

/** Unsent text by draft key, for this page's lifetime. */
const drafts = new Map<string, string>();

/** Image types Pim takes, as the server checks them. */
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];
const MAX_IMAGES = 4;
/** What a picked image may be before it's shrunk. */
const MAX_PICKED_BYTES = 20_000_000;
/** Where attachments are saved, and how many and how large, as the server allows uploads. */
const UPLOADS = `${FILES_ROOT}/uploads`;
const MAX_UPLOADS = 10;
const MAX_UPLOAD_BYTES = 25_000_000;
/**
 * Longest side, and size, an image is sent at. Models see no more detail in
 * a larger one, and every model request in the chat carries it again.
 */
const MAX_EDGE = 1568;
const MAX_SENT_BYTES = 1_000_000;

/** The part of the browser's speech recognizer that dictation uses. */
interface Recognizer {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult:
    | ((event: {
        results: ArrayLike<ArrayLike<{ transcript: string }>>;
      }) => void)
    | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

/** The browser's speech recognizer, where it has one (Chrome, Edge, Safari). */
function speechRecognizer(): (new () => Recognizer) | undefined {
  const w = window as unknown as {
    SpeechRecognition?: new () => Recognizer;
    webkitSpeechRecognition?: new () => Recognizer;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition;
}

/**
 * Dictation into the draft: while listening, what is heard is appended to the
 * text the draft held when listening began.
 */
function useVoiceInput(text: string, setText: (text: string) => void) {
  const { locale, t } = useI18n();
  const [listening, setListening] = useState(false);
  const recognition = useRef<Recognizer | null>(null);
  useEffect(() => () => recognition.current?.abort(), []);
  const toggle = () => {
    const Recognition = speechRecognizer();
    if (!Recognition) return;
    if (recognition.current) {
      recognition.current.stop();
      return;
    }
    const next = new Recognition();
    const before = text.trim() ? `${text.trimEnd()} ` : "";
    next.lang = locale;
    next.continuous = true;
    next.interimResults = true;
    next.onresult = (event) => {
      let heard = "";
      for (const result of Array.from(event.results))
        heard += result[0]?.transcript ?? "";
      setText(before + heard.trimStart());
    };
    next.onerror = (event) => {
      if (event.error !== "no-speech" && event.error !== "aborted")
        toast.error(t("voiceInputFailed"));
    };
    next.onend = () => {
      recognition.current = null;
      setListening(false);
    };
    recognition.current = next;
    setListening(true);
    next.start();
  };
  return { supported: Boolean(speechRecognizer()), listening, toggle };
}

/**
 * Takes a photo with the device's camera and attaches it. On a phone the
 * input opens the camera app; a computer opens its file picker instead. It
 * sits inside `PromptInput` so the photo goes through the same limits as a
 * picked file.
 */
function CameraButton({
  disabled,
  allowed,
  onBlocked,
}: {
  disabled?: boolean;
  allowed: boolean;
  onBlocked: () => void;
}) {
  const { t } = useI18n();
  const attachments = usePromptInputAttachments();
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        capture="environment"
        className="hidden"
        tabIndex={-1}
        aria-hidden
        onChange={(event) => {
          if (event.currentTarget.files)
            attachments.add(event.currentTarget.files);
          event.currentTarget.value = "";
        }}
      />
      <Button
        type="button"
        size="icon"
        variant="ghost"
        aria-label={t("takePhoto")}
        title={t("takePhoto")}
        disabled={disabled}
        onClick={() => (allowed ? inputRef.current?.click() : onBlocked())}
        className="size-9 shrink-0 rounded-full bg-muted text-muted-foreground"
      >
        <Camera className="size-4.5" />
      </Button>
    </>
  );
}

/**
 * Composer for text and attachments. `~/components/ui/prompt-input` handles
 * IME-safe Enter-to-send, auto-resize, paste and drop. Images go to a model
 * that can see them; with `uploads`, every attachment is also saved to your
 * files and linked in the message, so the agent can read it there. While
 * Pim is busy, the button is Stop when the box is empty and Send (a queued
 * follow-up) when there is something to send.
 */
export function Composer(props: ComposerProps) {
  return (
    <PromptInputProvider
      initialInput={
        (props.draftKey ? drafts.get(props.draftKey) : undefined) ??
        props.initialInput
      }
    >
      <ComposerInner {...props} />
    </PromptInputProvider>
  );
}

function ComposerInner({
  onSend,
  onStop,
  busy,
  disabled,
  placeholder,
  disclaimer,
  autoFocus,
  draftKey,
  fill,
  agent,
  session,
  draftModel,
  controls,
  uploads = false,
  hideAttach = false,
}: ComposerProps) {
  const { t } = useI18n();
  const controller = usePromptInputController();
  const text = controller.textInput.value;
  // The reference stays in the message sent to Pim, but reads as a titled chip.
  const reference =
    /^\/artifacts\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\?v=\d+)?(?:\n\n|$)/i.exec(
      text,
    );
  const { data: artifact } = useQuery({
    ...artifactQuery(reference?.[1]?.toLowerCase() ?? ""),
    enabled: Boolean(reference),
  });
  // Missing or unknown references stay editable as text.
  const prefix = artifact && reference ? reference[0] : "";
  const inputText = text.slice(prefix.length);
  useEffect(() => {
    if (!draftKey) return;
    if (text) drafts.set(draftKey, text);
    else drafts.delete(draftKey);
  }, [draftKey, text]);
  const sessionModel = useSessionModel(session ?? "", agent?.id);
  const { settings, current, pinned, fallback, choose, thinking } =
    draftModel ?? sessionModel;
  const cacheRetention = draftModel ? undefined : sessionModel.cacheRetention;
  const model = current;
  const seesImages = model?.images ?? false;
  const { data: computer } = useQuery({ ...computerQuery(), enabled: uploads });
  // The computer Pim keeps wakes when it's asked for files.
  const saves =
    uploads && (computer?.state === "online" || computer?.managed === true);
  const inputId = useId();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const touchInput = window.matchMedia("(pointer: coarse)").matches;
  useEffect(() => {
    if (!autoFocus || touchInput) return;
    const input = textareaRef.current;
    if (input) input.setSelectionRange(input.value.length, input.value.length);
  }, [autoFocus, touchInput]);
  useEffect(() => {
    if (!fill) return;
    controller.textInput.setInput(fill.text);
    const input = textareaRef.current;
    input?.focus();
    input?.setSelectionRange(fill.text.length, fill.text.length);
  }, [fill, controller.textInput.setInput]);
  // Typing @ offers connectors, by the start of a word of their name: the ones
  // the chat's agent works with first, then those you connected, then the rest
  // of the directory.
  const [caret, setCaret] = useState(0);
  const [highlighted, setHighlighted] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const typed = inputText.slice(0, caret);
  const mention = MENTION.exec(typed);
  const query = mention?.[1]?.toLowerCase();
  const { data: agents } = useQuery({
    ...agentsQuery(),
    enabled: Boolean(agent),
  });
  const self = agents?.find((candidate) => candidate.id === agent?.id);
  const { data: directory = [] } = useQuery({
    ...appDirectoryQuery(),
    enabled: Boolean(self),
  });
  const { data: connected = [] } = useQuery({
    ...appsQuery(),
    enabled: Boolean(self),
  });
  const listed = new Set(self?.apps ?? []);
  const rank = (app: DirectoryApp) =>
    listed.has(app.ref)
      ? 0
      : connected.some((server) => server.app === app.ref)
        ? 1
        : 2;
  const choices: MentionChoice[] =
    query === undefined || dismissed === typed
      ? []
      : [
          ...(self ? directory : [])
            .filter((app) =>
              app.name
                .toLowerCase()
                .split(/\s+/)
                .some((word) => word.startsWith(query)),
            )
            .sort((a, b) => rank(a) - rank(b))
            .map((app) => ({ app, listed: listed.has(app.ref) })),
        ].slice(0, MAX_MENTION_CHOICES);
  const mentionId = useId();
  /** Puts `@name` in place of the text between `start` and `end`. */
  const insertMention = (name: string, start: number, end: number) => {
    const next = `${inputText.slice(0, start)}@${name} ${inputText.slice(end)}`;
    controller.textInput.setInput(
      (prefix ? `${prefix.trimEnd()}\n\n` : "") + next,
    );
    const position = start + name.length + 2;
    setCaret(position);
    setHighlighted(0);
    queueMicrotask(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(position, position);
    });
  };
  // A connector the agent doesn't work with yet is added to it, and connected,
  // once you say so; then it's mentioned.
  const [adding, setAdding] = useState<AppMention | null>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const queryClient = useQueryClient();
  const addApp = useMutation({
    mutationFn: async ({ app }: AppMention) => {
      if (!self) return null;
      await pim.updateAgent(self.id, { apps: [...self.apps, app.ref] });
      const server = connected.find((candidate) => candidate.app === app.ref);
      if (server?.state === "ready") return null;
      return (await pim.connectApp(app.ref)).authUrl ?? null;
    },
    onSuccess: (authUrl, { app, start, end }) => {
      queryClient.invalidateQueries({ queryKey: ["agents"] });
      queryClient.invalidateQueries({ queryKey: ["apps"] });
      queryClient.invalidateQueries({ queryKey: ["permissions"] });
      if (authUrl) window.open(authUrl, "_blank", "noopener");
      setAdding(null);
      insertMention(app.name, start, end);
    },
    onError: (error) => toast.error(error.message),
  });
  const pickMention = (choice: MentionChoice) => {
    if (query === undefined) return;
    const start = caret - query.length - 1;
    if (!choice.listed) {
      setAdding({ app: choice.app, start, end: caret });
      return;
    }
    insertMention(choice.app.name, start, caret);
  };
  const [preparing, setPreparing] = useState(false);
  const files = controller.attachments.files;
  const attached = useAttachmentUploads(files, saves);
  const voice = useVoiceInput(text, controller.textInput.setInput);
  const hasText = text.trim().length > 0;
  const hasContent = hasText || files.length > 0;
  // What a computer app added to the draft, which the person reviews before sending: named above it until it is sent or cleared.
  const [fromApps, setFromApps] = useState<string[]>([]);
  useEffect(() => {
    if (!hasContent) setFromApps([]);
  }, [hasContent]);
  // An app's attachments are held as the person's own would be: with the same limits and types, and no more than the chat can take.
  const addDraft = ({ from, text: added, attachments }: AppDraft) => {
    if (disabled)
      throw new ComposeError(
        "unavailable",
        "The chat isn't ready for a message",
      );
    const incoming = attachments.map(
      (a) =>
        new File(
          [Uint8Array.from(atob(a.data), (c) => c.charCodeAt(0))],
          a.name,
          {
            type: a.mime,
          },
        ),
    );
    if (incoming.length > 0) {
      const room = hideAttach
        ? 0
        : saves
          ? MAX_UPLOADS
          : seesImages
            ? MAX_IMAGES
            : 0;
      if (!saves && incoming.some((file) => !IMAGE_TYPES.includes(file.type)))
        throw new ComposeError("refused", t("imagesOnly"));
      if (room === 0)
        throw new ComposeError(
          "refused",
          t("modelCantSeeImages", { model: model?.name ?? "" }),
        );
      if (files.length + incoming.length > room)
        throw new ComposeError(
          "refused",
          t(saves ? "tooManyFiles" : "tooManyImages", { count: room }),
        );
      controller.attachments.add(incoming, from);
    }
    const addition = added.trim();
    if (addition)
      controller.textInput.setInput((now) =>
        now.trim() ? `${now.trimEnd()}\n\n${addition}` : addition,
      );
    setFromApps((now) => (now.includes(from) ? now : [...now, from]));
    const input = textareaRef.current;
    input?.focus();
    queueMicrotask(() =>
      input?.setSelectionRange(input.value.length, input.value.length),
    );
  };
  const addDraftRef = useRef(addDraft);
  addDraftRef.current = addDraft;
  useEffect(
    () =>
      session
        ? chatComposers.register(session, (draft) => addDraftRef.current(draft))
        : undefined,
    [session],
  );
  // The utility model rewrites the draft in place.
  const improve = useMutation({
    mutationFn: (draft: string) => pim.improvePrompt(draft),
    onSuccess: (improved) => {
      controller.textInput.setInput(improved);
      queueMicrotask(() => textareaRef.current?.focus());
    },
    onError: (error) => toast.error(error.message),
  });
  const canImprove = !disabled && hasText && !improve.isPending;
  const canSend = !disabled && !preparing && !improve.isPending && hasContent;
  const showStop = busy && !hasContent && Boolean(onStop);

  const cantSeeImages = () =>
    toast.info(t("modelCantSeeImages", { model: model?.name ?? "" }));

  const attachmentTitle = (file: PromptInputAttachment) =>
    file.from
      ? `${file.filename} (${t("addedFromApp", { app: file.from })})`
      : file.filename;

  const send = (content: UserContent) => {
    // Clear any saved draft before onSend, which may unmount this composer
    // immediately (for example, NewChatDialog dismissing on submit) before
    // PromptInput's post-submit clear() effect can run.
    if (draftKey) drafts.delete(draftKey);
    // Dismiss the phone's keyboard, including when sending opens a new chat.
    if (touchInput) textareaRef.current?.blur();
    onSend(content);
    if (!touchInput) queueMicrotask(() => textareaRef.current?.focus());
  };

  const handleSubmit = async (message: PromptInputMessage) => {
    // Throwing tells PromptInput not to clear the text, so Enter on a
    // disabled composer doesn't wipe what the user typed.
    if (!canSend) throw new Error("Composer is not ready to send.");
    const typed = message.text.trim();
    if (message.files.length === 0) {
      send(typed);
      return;
    }
    setPreparing(true);
    try {
      const pictures = seesImages
        ? message.files.filter((file) => IMAGE_TYPES.includes(file.mediaType))
        : [];
      const shown = pictures.slice(0, MAX_IMAGES);
      const [images, saved] = await Promise.all([
        Promise.all(
          shown.map((file) =>
            imageContent(file.url).catch(() => {
              throw new Error(t("couldNotReadImage"));
            }),
          ),
        ),
        saves ? Promise.all(message.files.map(attached.save)) : [],
      ]);
      // Each saved file is linked by its path, which opens it in the chat and
      // tells the agent where it is. An image the model is shown follows its
      // own link, so the agent knows which file it is; the images past
      // MAX_IMAGES are only linked, and the agent is told to open them.
      const parts: Exclude<UserContent, string> = typed
        ? [{ type: "text", text: typed }]
        : [];
      saved.forEach((path, index) => {
        const gap = index > 0 ? "\n" : typed ? "\n\n" : "";
        parts.push({
          type: "text",
          text: `${gap}[${baseName(path)}](<${path}>)`,
        });
        const file = message.files[index];
        const image = file && images[shown.indexOf(file)];
        if (image) parts.push(image);
      });
      if (saves && pictures.length > shown.length) {
        parts.push({
          type: "text",
          text: `\n\n${t("imagesNotShown", { count: MAX_IMAGES })}`,
        });
      }
      if (!saves) parts.push(...images);
      send(
        images.length > 0
          ? parts
          : parts
              .map((part) => (part.type === "text" ? part.text : ""))
              .join(""),
      );
      // The files are in the message now, so removing them from the composer mustn't delete them.
      attached.release();
    } catch (error) {
      toast.error((error as Error).message);
      throw error;
    } finally {
      setPreparing(false);
    }
  };

  return (
    <div className="relative w-full">
      {choices.length > 0 && (
        <div
          id={mentionId}
          role="listbox"
          aria-label={t("mentionApp")}
          className="absolute bottom-full left-0 z-20 mb-2 w-64 animate-in rounded-xl border bg-popover p-1 text-popover-foreground shadow-[0_8px_30px_-6px_rgb(0_0_0/0.18)] duration-150 fade-in"
        >
          {choices.map((choice, index) => (
            <button
              key={choice.app.ref}
              type="button"
              role="option"
              aria-selected={index === highlighted % choices.length}
              // Keeps the caret in the text, where the name goes.
              onMouseDown={(event) => event.preventDefault()}
              onMouseEnter={() => setHighlighted(index)}
              onClick={() => pickMention(choice)}
              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm aria-selected:bg-muted"
            >
              <AppIcon
                name={choice.app.name}
                icon={choice.app.icon}
                className="size-5 text-[11px]"
              />
              <span className="min-w-0 flex-1 truncate">{choice.app.name}</span>
              {!choice.listed && (
                <span className="flex shrink-0 items-center gap-0.5 text-muted-foreground text-xs">
                  <Plus className="size-3" />
                  {t("mentionAdd")}
                </span>
              )}
            </button>
          ))}
        </div>
      )}

      {self && (
        <Dialog.Root
          open={adding !== null}
          onOpenChange={(open) => {
            if (!open && !addApp.isPending) setAdding(null);
          }}
        >
          <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-50 bg-black/30 data-[state=open]:animate-in data-[state=open]:fade-in-0" />
            <Dialog.Content
              // You picked the connector to add it, so Enter adds it.
              onOpenAutoFocus={(event) => {
                event.preventDefault();
                addButtonRef.current?.focus();
              }}
              // Back to the text, where the mention was being typed.
              onCloseAutoFocus={(event) => {
                event.preventDefault();
                textareaRef.current?.focus();
              }}
              className="fixed top-1/2 left-1/2 z-50 w-[calc(100%-2rem)] max-w-sm -translate-x-1/2 -translate-y-1/2 rounded-[18px] border bg-background p-6 shadow-xl data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95"
            >
              {adding && (
                <>
                  <AppIcon
                    name={adding.app.name}
                    icon={adding.app.icon}
                    className="size-10 text-base"
                  />
                  <Dialog.Title className="mt-4 font-semibold text-xl">
                    {t("letAgentUseApp", {
                      agent: self.name,
                      app: adding.app.name,
                    })}
                  </Dialog.Title>
                  <Dialog.Description className="mt-2 text-muted-foreground text-sm">
                    {t(
                      connected.some(
                        (server) =>
                          server.app === adding.app.ref &&
                          server.state === "ready",
                      )
                        ? "letAgentUseAppHint"
                        : "letAgentUseAppSignIn",
                      { agent: self.name, app: adding.app.name },
                    )}
                  </Dialog.Description>
                  <div className="mt-6 flex justify-end gap-2">
                    <Dialog.Close asChild>
                      <Button variant="secondary" disabled={addApp.isPending}>
                        {t("cancel")}
                      </Button>
                    </Dialog.Close>
                    <Button
                      ref={addButtonRef}
                      onClick={() => addApp.mutate(adding)}
                      disabled={addApp.isPending}
                    >
                      {addApp.isPending && (
                        <Loader2 className="size-4 animate-spin" />
                      )}
                      {t("addAppTo", { agent: self.name })}
                    </Button>
                  </div>
                </>
              )}
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      )}

      <PromptInput
        onSubmit={handleSubmit}
        // The whole field is the input: a click on its empty space, such as
        // the controls row, focuses the text.
        onClick={(event) => {
          if (!(event.target as Element).closest("button, a, textarea"))
            textareaRef.current?.focus();
        }}
        accept={saves ? undefined : IMAGE_TYPES.join(",")}
        multiple
        maxFiles={saves ? MAX_UPLOADS : seesImages ? MAX_IMAGES : 0}
        maxFileSize={saves ? MAX_UPLOAD_BYTES : MAX_PICKED_BYTES}
        onError={({ code }) => {
          if (code === "accept") toast.error(t("imagesOnly"));
          else if (code === "max_file_size")
            toast.error(t(saves ? "fileTooLarge" : "imageTooLarge"));
          else if (saves)
            toast.error(t("tooManyFiles", { count: MAX_UPLOADS }));
          else if (seesImages)
            toast.error(t("tooManyImages", { count: MAX_IMAGES }));
          else cantSeeImages();
        }}
        className={cn(
          "relative rounded-2xl border bg-background transition-colors",
          "focus-within:border-ring/60",
        )}
      >
        {prefix && artifact && (
          <div className="px-4 pt-3">
            <span className="inline-flex max-w-full items-center gap-2 rounded-full bg-muted py-1 pr-1 pl-3 text-sm">
              <ArtifactIcon
                kind={artifact.kind}
                className="size-4 shrink-0 text-muted-foreground"
              />
              <span className="truncate">{artifact.title}</span>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="size-6 shrink-0 rounded-full text-muted-foreground"
                aria-label={t("removeArtifact", { name: artifact.title })}
                disabled={disabled || improve.isPending}
                onClick={() => {
                  controller.textInput.setInput(inputText);
                  textareaRef.current?.focus();
                }}
              >
                <X className="size-3" />
              </Button>
            </span>
          </div>
        )}
        {fromApps.length > 0 && (
          <p className="px-4 pt-3 text-muted-foreground text-xs">
            {t("addedFromApp", { app: fromApps.join(", ") })}
          </p>
        )}
        {/* An image is a small preview of itself; any other file is a chip,
            as the app above is, with its kind and its name. */}
        {files.length > 0 && (
          <ul className="flex flex-wrap items-center gap-2 px-4 pt-3">
            {files.map((file) =>
              IMAGE_TYPES.includes(file.mediaType) ? (
                <li
                  key={file.id}
                  title={attachmentTitle(file)}
                  className="relative"
                >
                  <img
                    src={file.url}
                    alt={file.filename}
                    className="size-8 rounded-lg border object-cover"
                  />
                  {attached.state[file.id] === "uploading" && (
                    <span className="absolute inset-0 grid place-items-center rounded-lg bg-background/60">
                      <Loader2 className="size-3.5 animate-spin" />
                    </span>
                  )}
                  {attached.state[file.id] === "failed" && (
                    <span
                      title={t("uploadFailed")}
                      className="absolute inset-0 grid place-items-center rounded-lg bg-background/60 text-destructive"
                    >
                      <AlertCircle className="size-3.5" />
                    </span>
                  )}
                  <Button
                    type="button"
                    size="icon"
                    variant="secondary"
                    aria-label={t("removeImage", { name: file.filename })}
                    onClick={() => controller.attachments.remove(file.id)}
                    className="-top-1.5 -right-1.5 absolute size-4 rounded-full border shadow-sm"
                  >
                    <X className="size-2.5" />
                  </Button>
                </li>
              ) : (
                <li
                  key={file.id}
                  title={attachmentTitle(file)}
                  className="inline-flex max-w-60 items-center gap-1.5 rounded-full bg-muted py-1 pr-1 pl-3 text-sm"
                >
                  <FileKindIcon name={file.filename} type={file.mediaType} />
                  <span className="min-w-0 truncate">{file.filename}</span>
                  {attached.state[file.id] === "uploading" && (
                    <Loader2 className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
                  )}
                  {attached.state[file.id] === "saved" && (
                    <Check className="size-3.5 shrink-0 text-muted-foreground" />
                  )}
                  {attached.state[file.id] === "failed" && (
                    <AlertCircle
                      aria-label={t("uploadFailed")}
                      className="size-3.5 shrink-0 text-destructive"
                    />
                  )}
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="size-6 shrink-0 rounded-full text-muted-foreground"
                    aria-label={t("removeImage", { name: file.filename })}
                    onClick={() => controller.attachments.remove(file.id)}
                  >
                    <X className="size-3" />
                  </Button>
                </li>
              ),
            )}
          </ul>
        )}
        {/* The text takes the full width, with its padding outside the scrolling
            box so scrolled lines stop short of the border; the controls sit in a
            row below it, which has room for more of them. */}
        <div className="px-4 pt-3.5 pb-1">
          <PromptInputTextarea
            ref={textareaRef}
            id={inputId}
            value={inputText}
            onChange={(event) => {
              setCaret(event.currentTarget.selectionStart);
              setHighlighted(0);
              controller.textInput.setInput(
                (prefix ? `${prefix.trimEnd()}\n\n` : "") +
                  event.currentTarget.value,
              );
            }}
            onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
            aria-controls={choices.length > 0 ? mentionId : undefined}
            onKeyDown={(event) => {
              if (choices.length > 0) {
                const step =
                  event.key === "ArrowDown"
                    ? 1
                    : event.key === "ArrowUp"
                      ? -1
                      : 0;
                if (step !== 0) {
                  event.preventDefault();
                  setHighlighted(
                    (highlighted + step + choices.length) % choices.length,
                  );
                  return;
                }
                if (event.key === "Enter" || event.key === "Tab") {
                  event.preventDefault();
                  pickMention(
                    choices[highlighted % choices.length] as MentionChoice,
                  );
                  return;
                }
                if (event.key === "Escape") {
                  event.preventDefault();
                  setDismissed(typed);
                  return;
                }
              }
              if (prefix && !inputText && event.key === "Backspace") {
                event.preventDefault();
                controller.textInput.setInput("");
              }
            }}
            placeholder={placeholder ?? t("messagePim")}
            disabled={disabled || improve.isPending}
            autoFocus={autoFocus && !touchInput}
          />
        </div>
        <div className="flex items-center gap-1.5 p-2.5 pt-1">
          {!hideAttach && (
            <>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                aria-label={t(saves ? "attachFiles" : "attachImages")}
                title={t(saves ? "attachFiles" : "attachImages")}
                disabled={disabled}
                onClick={() =>
                  saves || seesImages
                    ? controller.attachments.openFileDialog()
                    : cantSeeImages()
                }
                className="size-9 shrink-0 rounded-full bg-muted text-muted-foreground"
              >
                <Paperclip className="size-4.5" />
              </Button>
              <CameraButton
                disabled={disabled}
                onBlocked={cantSeeImages}
                allowed={saves || seesImages}
              />
            </>
          )}
          {controls}
          <div className="ml-auto flex items-center gap-1.5">
            {(hasText || improve.isPending) && (
              <Button
                type="button"
                size="icon"
                variant="ghost"
                aria-label={t("improvePrompt")}
                title={t("improvePrompt")}
                disabled={!canImprove}
                onClick={() => improve.mutate(text.trim())}
                className="size-9 shrink-0 rounded-full text-muted-foreground"
              >
                {improve.isPending ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <Sparkles className="size-4" />
                )}
              </Button>
            )}
            {settings &&
              current &&
              fallback &&
              agent &&
              (session || draftModel) && (
                <>
                  {thinking && (
                    <ThinkingPicker
                      thinking={thinking}
                      cacheRetention={cacheRetention}
                    />
                  )}
                  <ModelPicker
                    settings={settings}
                    current={current}
                    pinned={pinned}
                    fallback={fallback}
                    choose={choose}
                    agent={agent}
                  />
                </>
              )}
            {voice.supported && !hasContent && !showStop && !preparing ? (
              <Button
                type="button"
                size="icon"
                aria-label={t(
                  voice.listening ? "stopVoiceInput" : "voiceInput",
                )}
                title={t(voice.listening ? "stopVoiceInput" : "voiceInput")}
                disabled={disabled}
                onClick={voice.toggle}
                className={cn(
                  "size-9 shrink-0 rounded-full",
                  voice.listening && "animate-pulse",
                )}
              >
                {voice.listening ? (
                  <Square className="size-4 fill-current" />
                ) : (
                  <AudioLines className="size-5" />
                )}
              </Button>
            ) : (
              <PromptInputSubmit
                status={
                  showStop ? "streaming" : preparing ? "submitted" : "ready"
                }
                onStop={onStop}
                disabled={!showStop && !canSend}
              >
                {showStop ? (
                  <Square className="size-4 fill-current" />
                ) : preparing ? undefined : (
                  <ArrowUp className="size-5" />
                )}
              </PromptInputSubmit>
            )}
          </div>
        </div>
      </PromptInput>

      {disclaimer != null && (
        <p className="flex items-center justify-center gap-1.5 px-2 pt-2 pb-1 text-center text-muted-foreground text-xs">
          {disclaimer}
        </p>
      )}
    </div>
  );
}

/** What the picker chooses with: a mutation, or for a chat not yet started, setting its draft. */
type ModelChoice = {
  mutate: (model: Pick<ModelInfo, "provider" | "id"> | null) => void;
  isPending: boolean;
};

/**
 * The chat's model, as its logo beside Send, with its name on hover. Choosing
 * here sets the model of this chat alone; "Default" has it follow its agent's
 * again, which Settings → Model and the agent's settings change.
 */
function ModelPicker({
  settings,
  current,
  pinned,
  fallback,
  choose,
  agent,
}: {
  settings: ModelSettings;
  /** The model the chat runs on now. */
  current: ModelInfo;
  /** Whether it was chosen for this chat, rather than followed from its agent. */
  pinned: boolean;
  /** The agent's model, which "Default" goes back to. */
  fallback: ModelInfo;
  choose: ModelChoice;
  agent: Pick<Agent, "id" | "name">;
}) {
  const { t } = useI18n();
  return (
    <DropdownMenu>
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                aria-label={t("chooseModel", { model: current.name })}
                disabled={choose.isPending}
                className="size-9 shrink-0 rounded-full text-muted-foreground"
              >
                {choose.isPending ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <ModelMark
                    settings={settings}
                    model={current}
                    className="size-4.5"
                  />
                )}
              </Button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent side="top" sideOffset={6} showArrow={false}>
            {current.name}
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
      <DropdownMenuContent
        align="end"
        side="top"
        className="w-72 max-w-[calc(100vw-2rem)]"
      >
        <DropdownMenuLabel className="font-normal text-muted-foreground text-xs">
          {t("modelForChat", { name: agent.name })}
        </DropdownMenuLabel>
        <ModelMenuItems
          settings={settings}
          current={current}
          pinned={pinned}
          fallback={fallback}
          choose={choose.mutate}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const THINKING_NAMES: Record<ThinkingChoice["level"], TranslationKey> = {
  off: "thinkingOff",
  minimal: "thinkingMinimal",
  low: "thinkingLow",
  medium: "thinkingMedium",
  high: "thinkingHigh",
  xhigh: "thinkingXhigh",
  max: "thinkingMax",
};

const CACHE_RETENTION_NAMES: Record<"auto" | "short" | "long", TranslationKey> =
  {
    auto: "cacheRetentionAuto",
    short: "cacheRetentionShort",
    long: "cacheRetentionLong",
  };

/**
 * The chat's thinking level (reasoning effort), beside the model picker: the
 * levels its model takes natively, with the one it thinks at now marked.
 * The choice holds for every turn of this chat until it is changed, and the
 * menu says what changing it costs the prompt cache before the person does.
 * Under the levels, an existing chat also chooses how long the provider keeps
 * its cached prefix (auto by workload, or 5 minutes / 1 hour).
 */
function ThinkingPicker({
  thinking,
  cacheRetention,
}: {
  thinking: ThinkingChoice;
  cacheRetention?: CacheRetentionChoice;
}) {
  const { t } = useI18n();
  const label = t("chooseThinking", {
    level: t(THINKING_NAMES[thinking.level]),
  });
  return (
    <DropdownMenu>
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                aria-label={label}
                disabled={thinking.choose.isPending}
                className="size-9 shrink-0 rounded-full text-muted-foreground"
              >
                {thinking.choose.isPending ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <ThinkingMeter level={thinking.level} className="size-4.5" />
                )}
              </Button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent side="top" sideOffset={6} showArrow={false}>
            {label}
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
      <DropdownMenuContent
        align="end"
        side="top"
        className="w-56 max-w-[calc(100vw-2rem)]"
      >
        <DropdownMenuLabel className="font-normal text-muted-foreground text-xs">
          {t("thinkingForChat")}
        </DropdownMenuLabel>
        {thinking.levels.map((level) => (
          <DropdownMenuItem
            key={level}
            onSelect={() => {
              if (level !== thinking.level) thinking.choose.mutate(level);
            }}
            className="min-h-11 gap-3"
          >
            <ThinkingMeter level={level} className="size-5 text-foreground" />
            <span className="min-w-0 flex-1 truncate">
              {t(THINKING_NAMES[level])}
            </span>
            {level === thinking.level && (
              <Check className="size-4 text-primary" />
            )}
          </DropdownMenuItem>
        ))}
        <p className="px-2 pt-2 text-muted-foreground text-xs">
          {t("thinkingCacheWarning")}
        </p>
        {cacheRetention && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className="font-normal text-muted-foreground text-xs">
              {t("cacheRetentionLabel")}
            </DropdownMenuLabel>
            {(
              Object.keys(CACHE_RETENTION_NAMES) as (
                | "auto"
                | "short"
                | "long"
              )[]
            ).map((choice) => (
              <DropdownMenuItem
                key={choice}
                disabled={cacheRetention.choose.isPending}
                onSelect={() => {
                  if (choice !== cacheRetention.choice)
                    cacheRetention.choose.mutate(choice);
                }}
                className="min-h-11 gap-3"
              >
                <span className="min-w-0 flex-1 truncate">
                  {t(CACHE_RETENTION_NAMES[choice])}
                </span>
                {choice === cacheRetention.choice && (
                  <Check className="size-4 text-primary" />
                )}
              </DropdownMenuItem>
            ))}
            <p className="px-2 pt-1 pb-1 text-muted-foreground text-xs">
              {t("cacheRetentionHint")}
            </p>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

type UploadState = "uploading" | "saved" | "failed";

/**
 * Saves attachments to your files as they are attached, one at a time, since
 * your computer takes them over one connection and many at once leave most
 * waiting until the browser gives up. `state` is what the chips show; `save`
 * gives an attachment's path, once it's saved: sending waits on it, and
 * tries again for one that failed. Taking an attachment off deletes its file,
 * unless `release` says the message has it.
 */
function useAttachmentUploads(
  files: readonly PromptInputAttachment[],
  enabled: boolean,
) {
  const [state, setState] = useState<Record<string, UploadState>>({});
  const jobs = useRef(new Map<string, Promise<string>>());
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const mark = (id: string, next: UploadState | null) =>
    setState((all) => {
      const { [id]: _, ...rest } = all;
      return next ? { ...rest, [id]: next } : rest;
    });

  const save = (file: PromptInputAttachment): Promise<string> => {
    let job = jobs.current.get(file.id);
    if (!job) {
      job = queue.current.then(async () => {
        mark(file.id, "uploading");
        try {
          const path = await uploadAttachment(file);
          mark(file.id, "saved");
          return path;
        } catch (error) {
          jobs.current.delete(file.id);
          mark(file.id, "failed");
          throw new Error(`${file.filename}: ${(error as Error).message}`);
        }
      });
      jobs.current.set(file.id, job);
      queue.current = job.catch(() => undefined);
    }
    return job;
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: `save` and `mark` only use refs and a state setter
  useEffect(() => {
    if (!enabled) return;
    for (const file of files) {
      if (!jobs.current.has(file.id)) save(file).catch(() => undefined);
    }
    for (const [id, job] of jobs.current) {
      if (files.some((file) => file.id === id)) continue;
      jobs.current.delete(id);
      mark(id, null);
      job.then((path) => pim.deleteFile(path)).catch(() => undefined);
    }
  }, [files, enabled]);

  return {
    state,
    save,
    release: () => {
      jobs.current.clear();
      setState({});
    },
  };
}

/**
 * Saves one attachment to your files, under `UPLOADS`, by its own name: a
 * name already there gets a number, as `cv (2).pdf`, so nothing is replaced.
 * Gives its path.
 */
async function uploadAttachment(file: PromptInputAttachment): Promise<string> {
  const listed = await pim.files(UPLOADS).catch((error: unknown) => {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  });
  const taken = new Set(listed?.entries.map((entry) => entry.name));
  // Characters that would end a Markdown link, or no name at all, give way.
  const name =
    file.filename.replace(/[\p{Cc}<>[\]\\]/gu, "_").replace(/^\.+$/, "") ||
    "file";
  const dot = name.lastIndexOf(".");
  const [stem, extension] =
    dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  let free = name;
  for (let n = 2; taken.has(free); n++) free = `${stem} (${n})${extension}`;
  const path = `${UPLOADS}/${free}`;
  await pim.uploadFile(path, await (await fetch(file.url)).blob());
  return path;
}

/**
 * A picked image as Pim takes it: as it is when it's small enough, else
 * shrunk to fit and sent as a JPEG.
 */
export async function imageContent(
  url: string,
): Promise<{ type: "image"; data: string; mimeType: string }> {
  const blob = await (await fetch(url)).blob();
  const bitmap = await createImageBitmap(blob);
  try {
    let scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
    let sent = blob;
    if (
      scale < 1 ||
      blob.size > MAX_SENT_BYTES ||
      !IMAGE_TYPES.includes(blob.type)
    ) {
      do {
        sent = await jpeg(bitmap, scale);
        scale *= 0.75;
      } while (sent.size > MAX_SENT_BYTES && scale > 0.05);
    }
    return { type: "image", data: await base64(sent), mimeType: sent.type };
  } finally {
    bitmap.close();
  }
}

function jpeg(bitmap: ImageBitmap, scale: number): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const context = canvas.getContext("2d");
  if (!context) return Promise.reject(new Error("No canvas"));
  // JPEG has no transparency: what was clear becomes white, not black.
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) =>
    canvas.toBlob(
      (out) => (out ? resolve(out) : reject(new Error("Could not encode"))),
      "image/jpeg",
      0.85,
    ),
  );
}

function base64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}
