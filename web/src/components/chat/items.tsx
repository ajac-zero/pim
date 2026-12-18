import type {
  ModelIdentity,
  ModelNotice,
  Provenance,
} from "@pim/shared/transcript";
import { splitUiResponse, type UiResponse } from "@pim/ui-lang";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  memo,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { AgentIcon } from "~/components/agent-icon";
import { AppIcon } from "~/components/app-icon";
import {
  CodemodeDialog,
  type CodemodeReplRequest,
} from "~/components/chat/codemode-dialog";
import { imageContent } from "~/components/chat/composer";
import { Markdown } from "~/components/chat/markdown-lazy";
import { ReplyImages } from "~/components/chat/reply-blocks";
import { FileLink } from "~/components/file-link";
import { type TranslationKey, useI18n } from "~/components/i18n";
import {
  AppWindow,
  Bell,
  Blocks,
  Brain,
  CalendarClock,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  Clock,
  Code,
  Contact,
  Copy,
  Folder,
  GitFork,
  Globe,
  History,
  ImageIcon,
  Lightbulb,
  ListChecks,
  Loader2,
  Mail,
  MessageCircle,
  Monitor,
  Pencil,
  type PimIcon,
  RefreshCw,
  Repeat,
  RotateCcw,
  Search,
  Shapes,
  ShieldCheck,
  Workflow,
  Wrench,
  X,
  Zap,
} from "~/components/icons";
import { Action, Actions } from "~/components/ui/actions";
import { Button } from "~/components/ui/button";
import { CodeBlock } from "~/components/ui/code-block";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "~/components/ui/collapsible";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "~/components/ui/popover";
import {
  type ApprovalField,
  approvalView,
  type CodeLanguage,
} from "~/lib/approval-view";
import { usePersistedFlag } from "~/lib/open-state";
import {
  type InputImagePart,
  type MessageItem,
  messageText,
} from "~/lib/openresponses";
import {
  type Agent,
  type Approval,
  type ApprovalStatus,
  FILES_ROOT,
  fileContentUrl,
  pim,
  type UserContent,
} from "~/lib/pim-api";
import type {
  CodingNotice,
  PimNotice,
  WorkStep,
  WorkTime,
} from "~/lib/pim-view";
import { cn } from "~/lib/utils";

function useCopy(text: string) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };
  return { copied, copy };
}

/** When a message was said: the time, with the date when it wasn't today. */
function MessageTime({ at, className }: { at: number; className?: string }) {
  const { formatDate } = useI18n();
  const date = new Date(at);
  const now = new Date();
  const options: Intl.DateTimeFormatOptions =
    date.toDateString() === now.toDateString()
      ? { timeStyle: "short" }
      : date.getFullYear() === now.getFullYear()
        ? { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }
        : { dateStyle: "medium", timeStyle: "short" };
  return (
    <time
      dateTime={date.toISOString()}
      title={formatDate(date, { dateStyle: "full", timeStyle: "short" })}
      className={cn(
        "shrink-0 tabular-nums opacity-0 pointer-coarse:opacity-100 transition-opacity motion-reduce:transition-none group-has-focus-visible/user:opacity-100 group-hover/user:opacity-100 group-has-focus-visible/assistant:opacity-100 group-hover/assistant:opacity-100 group-has-focus-visible/notice:opacity-100 group-hover/notice:opacity-100 group-focus-visible/notice:opacity-100",
        className,
      )}
    >
      {formatDate(date, options)}
    </time>
  );
}

/** A message's actions, copy and any others, shown while the message is hovered or focused. */
function MessageActions({
  text,
  label,
  className,
  children,
}: {
  /** What copy copies; nothing to copy, no copy button. */
  text: string;
  label: string;
  className: string;
  children?: ReactNode;
}) {
  const { copied, copy } = useCopy(text);
  return (
    <Actions
      className={cn(
        "opacity-0 pointer-coarse:opacity-100 transition-opacity motion-reduce:transition-none",
        className,
      )}
    >
      {text.length > 0 && (
        <MessageAction label={label} onClick={copy}>
          {copied ? (
            <Check className="size-3.5" />
          ) : (
            <Copy className="size-3.5" />
          )}
        </MessageAction>
      )}
      {children}
    </Actions>
  );
}

function MessageAction({
  label,
  onClick,
  disabled,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <Action
      size="icon"
      className="size-7 text-muted-foreground"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
    >
      {children}
    </Action>
  );
}

/** A message of the person's, being edited in its place, to send again changed. */
function MessageEditor({
  text,
  onSend,
  onCancel,
}: {
  text: string;
  onSend: (text: string) => Promise<void>;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState(text);
  const [sending, setSending] = useState(false);
  const ready = draft.trim() !== "" && draft !== text && !sending;
  const send = () => {
    if (!ready) return;
    setSending(true);
    onSend(draft).finally(() => setSending(false));
  };
  return (
    <form
      className="flex w-full max-w-[88%] flex-col gap-2 rounded-2xl border bg-background px-4 pt-3 pb-2.5 transition-colors focus-within:border-ring/60 md:max-w-[80%]"
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
    >
      <textarea
        // biome-ignore lint/a11y/noAutofocus: the person just asked to edit this message.
        autoFocus
        aria-label={t("editMessage")}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onFocus={(event) =>
          event.target.setSelectionRange(draft.length, draft.length)
        }
        onKeyDown={(event) => {
          if (event.key === "Escape") onCancel();
          if (
            event.key === "Enter" &&
            !event.shiftKey &&
            !event.nativeEvent.isComposing
          ) {
            event.preventDefault();
            send();
          }
        }}
        className="field-sizing-content max-h-[50vh] min-h-6 w-full resize-none bg-transparent text-[15px] leading-relaxed outline-none"
      />
      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
          {t("cancel")}
        </Button>
        <Button type="submit" size="sm" disabled={!ready}>
          {sending && <Loader2 className="size-3.5 animate-spin" />}
          {t("sendEdited")}
        </Button>
      </div>
    </form>
  );
}

/* ------------------------------ user message ----------------------------- */

const SAVED_IMAGE_LINK =
  /^\[[^\]\n]*\]\(<\/workspace\/uploads\/[^>\n]*\.(?:png|jpe?g|webp|gif)>\)[ \t]*$/gim;

export const UserMessage = memo(function UserMessage({
  item,
  at,
  onEdit,
  onRetry,
  busy,
  status,
  via,
}: {
  item: MessageItem;
  /** When it was sent, in ms; without it no time shows. */
  at?: number;
  /** The computer app that sent it for the person, named so it isn't taken for what they typed. */
  via?: string;
  /** Sends the message again changed, in a fork of the chat up to it (by the message's id); without it, it can't be edited. */
  onEdit?: (id: string, content: UserContent) => Promise<void>;
  /**
   * Asks again from this message in the same chat, once the user agrees that
   * the messages after it go (by the message's id); without it, no Retry shows.
   */
  onRetry?: (id: string) => Promise<void>;
  /** The agent is at work in the chat, which Retry would cut off. */
  busy?: boolean;
  /** For a message not in the transcript yet, how sending it goes, in place of its time. */
  status?: ReactNode;
}) {
  const { t } = useI18n();
  const [editing, setEditing] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const text = messageText(item);
  const id = item.id;
  const images =
    typeof item.content === "string"
      ? []
      : item.content.flatMap((part) => {
          const url =
            part.type === "input_image"
              ? (part as InputImagePart).image_url
              : undefined;
          return url ? [url] : [];
        });
  // A saved image the message carries is shown as its preview, so its link to
  // the file isn't shown too. The message carries its first saved images only,
  // so the links past them stay.
  let previewed = 0;
  const shown =
    images.length > 0
      ? text
          .replace(SAVED_IMAGE_LINK, (link) =>
            previewed++ < images.length ? "" : link,
          )
          .replace(/\n{3,}/g, "\n\n")
          .trim()
      : text;
  const answered = splitUiResponse(shown);

  return (
    <div
      data-speaker="user"
      className="group/user flex w-full flex-col items-end gap-1.5"
    >
      {images.length > 0 && (
        <div className="flex max-w-[85%] flex-wrap justify-end gap-1.5">
          {images.map((src, index) => (
            <img
              // biome-ignore lint/suspicious/noArrayIndexKey: a message's images never reorder.
              key={index}
              src={src}
              alt={t("attachedImage")}
              className="max-h-60 max-w-full rounded-2xl border object-contain"
            />
          ))}
        </div>
      )}
      {via && (
        <span className="inline-flex max-w-[88%] items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[13px] text-muted-foreground">
          <AppWindow className="size-3.5 shrink-0" />
          <span className="truncate">{t("sentViaApp", { app: via })}</span>
        </span>
      )}
      {editing && onEdit && id ? (
        <MessageEditor
          text={text}
          onCancel={() => setEditing(false)}
          // The images go again with the new text, as Pim keeps them.
          onSend={async (changed) =>
            onEdit(id, [
              { type: "text", text: changed },
              ...(await Promise.all(images.map(imageContent))),
            ])
          }
        />
      ) : (
        shown.length > 0 && (
          <div className="min-w-0 max-w-[88%] md:max-w-[80%] rounded-2xl bg-bubble px-4 py-3 text-bubble-foreground">
            {answered ? (
              // A form's answers come back as a small chip and its table;
              // the trailer they rode in stays hidden.
              <>
                <span className="mb-1.5 inline-flex items-center gap-1 rounded-full bg-current/15 px-2 py-0.5 text-[13px] font-medium">
                  <ListChecks className="size-3.5" />
                  {t("uiAnsweredForm", { block: answered.response.block })}
                </span>
                <Markdown text={answered.readable} bubble />
              </>
            ) : (
              <Markdown text={shown} bubble />
            )}
          </div>
        )
      )}
      {/* Under the message, like an agent's, mirrored to the right. */}
      <div className="-mt-0.5 flex h-7 items-center gap-1.5 text-muted-foreground text-xs">
        {!editing && (
          <MessageActions
            text={text}
            label={t("copyMessage")}
            className="group-has-focus-visible/user:opacity-100 group-hover/user:opacity-100"
          >
            {onEdit && id && (
              <MessageAction
                label={t("editMessage")}
                onClick={() => setEditing(true)}
              >
                <Pencil className="size-3.5" />
              </MessageAction>
            )}
            {onRetry && id && (
              <MessageAction
                label={t("retryFromHere")}
                disabled={busy || retrying}
                onClick={() => {
                  if (!window.confirm(t("retryFromHereConfirm"))) return;
                  setRetrying(true);
                  onRetry(id).finally(() => setRetrying(false));
                }}
              >
                <RefreshCw className="size-3.5" />
              </MessageAction>
            )}
          </MessageActions>
        )}
        {status ?? (at !== undefined && <MessageTime at={at} />)}
      </div>
    </div>
  );
});

/* --------------------------- assistant message --------------------------- */

const modelName = (model: ModelIdentity) =>
  `${model.provider}/${model.model}${model.served ? ` (${model.served})` : ""}`;

/**
 * The model that ran the request that made a message, as it was recorded then (not the chat's current choice, which a fallback can have replaced), and a count of the other
 * models whose successful requests the message rests on. A message with no recorded model says so and names none.
 */
function ModelBadge({ provenance }: { provenance: Provenance }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const hovered = useRef(false);
  const { emitter, contributors, complete } = provenance;
  const others = contributors.filter(
    (model) => !emitter || modelName(model) !== modelName(emitter),
  );
  // A popover, not a tooltip: a tap or a key opens it as a hover does, and the mouse opens it by hovering.
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-model={emitter ? modelName(emitter) : "unknown"}
          className="min-w-0 max-w-48 cursor-default truncate rounded outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onPointerEnter={(event) => {
            if (event.pointerType !== "mouse") return;
            hovered.current = true;
            setOpen(true);
          }}
          onPointerLeave={(event) => {
            if (event.pointerType !== "mouse") return;
            hovered.current = false;
            setOpen(false);
          }}
          // A click on what hovering opened keeps it open, instead of toggling it shut.
          onClick={(event) => {
            if (hovered.current) event.preventDefault();
          }}
        >
          {emitter ? emitter.model : t("modelUnknown")}
          {others.length > 0 && ` +${others.length}`}
        </button>
      </PopoverTrigger>
      <PopoverContent
        className="w-auto max-w-80 space-y-0.5 p-2.5 text-xs"
        onOpenAutoFocus={(event) => event.preventDefault()}
      >
        <div>
          {emitter
            ? t("modelSentBy", { model: modelName(emitter) })
            : t("modelNotRecorded")}
        </div>
        {others.length > 0 && (
          <div>
            {t("modelAlsoWorked", {
              models: others.map(modelName).join(", "),
            })}
          </div>
        )}
        {!complete && emitter && <div>{t("modelStepsUnknown")}</div>}
      </PopoverContent>
    </Popover>
  );
}

/** Who wrote a message another agent handed over: its icon and name, above the message. */
export const Speaker = memo(function Speaker({
  name,
  agent,
}: {
  name: string;
  agent?: Agent;
}) {
  return (
    <div className="mb-1.5 flex min-w-0 items-center gap-2 text-muted-foreground text-[13px]">
      {agent && (
        <AgentIcon agent={agent} tile className="size-5 shrink-0 rounded-md" />
      )}
      <span className="truncate">{name}</span>
    </div>
  );
});

export const EMPTY_IMAGES: Readonly<Record<string, string>> = Object.freeze({});

export const AssistantMessage = memo(function AssistantMessage({
  item,
  text: textProp,
  at,
  streaming,
  attachments,
  untrusted,
  ownImages,
  images = EMPTY_IMAGES,
  speaker,
  mention,
  pinned,
  onFork,
  onForkMessage,
  uiSend,
  submitted,
  messageId,
  chat,
  provenance,
}: {
  item?: MessageItem;
  /** Direct message text, avoiding fresh MessageItem wrappers so React.memo hits across thread updates. */
  text?: string;
  /** The models behind it, when it is the agent's reply; none for a task another agent handed over, or in a public link's copy. */
  provenance?: Provenance;
  /** Opens a new chat with what was said through this message; without it, it can't be forked. */
  onFork?: () => Promise<void>;
  /** Stable fork callback keyed by messageId, avoiding per-row closures. */
  onForkMessage?: (messageId: string) => Promise<void>;
  /** Keeps its time and copy button showing, rather than only on hover: for the latest message of a chat. */
  pinned?: boolean;
  /** Who wrote it, when another agent handed it over. */
  speaker?: ReactNode;
  /** Set when the message mentions the person: what the chat's button to mentions finds it by. */
  mention?: string;
  /** When it was sent, in ms; without it no time shows. */
  at?: number;
  streaming?: boolean;
  /** Shown outside the person's own app, as a public link's copy is: as `Markdown`'s untrusted text. */
  untrusted?: boolean;
  /** With `untrusted`: Pim's own stored images are shown, for a thread only the signed-in person reads. */
  ownImages?: boolean;
  /** What goes with the message, under its text: its widgets. */
  attachments?: ReactNode;
  /** The copies Pim keeps of the images its cards show, by their addresses on the web; null until they're kept. */
  images?: Readonly<Record<string, string>> | null;
  /** How a ui block sends the turn its form asks for: the composer's own send path. */
  uiSend?: (text: string) => Promise<void>;
  /** What this message's ui forms were answered, as its chat's later user turns say. */
  submitted?: ReadonlyMap<string, UiResponse>;
  /** This message's id, which the trailer of a form's turn names it by. */
  messageId?: string;
  /** The chat it is in, for the widgets its ```widget blocks draw from the person's data; none where there are none to show. */
  chat?: string;
}) {
  const { t } = useI18n();
  const [forking, setForking] = useState(false);
  const text = textProp ?? (item ? messageText(item) : "");
  const canFork = Boolean(onFork || (onForkMessage && messageId));

  // No bubble: an agent's message has the transcript's whole width for its
  // text, tables and code. Its footer keeps its height while it streams, so
  // the time and actions don't push the thread when it finishes.
  return (
    <div
      data-speaker="assistant"
      data-mention={mention}
      className="group/assistant w-full min-w-0"
    >
      {speaker}
      <ReplyImages
        images={images}
        streaming={streaming ?? false}
        send={uiSend}
        submitted={submitted}
        messageId={messageId}
        chat={chat}
      >
        <Markdown
          text={text}
          streaming={streaming}
          untrusted={untrusted}
          ownImages={ownImages}
        />
      </ReplyImages>
      {attachments}
      <div className="mt-1 flex h-7 items-center gap-1.5 text-muted-foreground text-xs">
        {!streaming && (
          <>
            {provenance && <ModelBadge provenance={provenance} />}
            {at !== undefined && (
              <MessageTime
                at={at}
                className={pinned ? "opacity-100" : undefined}
              />
            )}
            <MessageActions
              text={text}
              label={t("copyResponse")}
              className={cn(
                "group-has-focus-visible/assistant:opacity-100 group-hover/assistant:opacity-100",
                pinned && "opacity-100",
              )}
            >
              {canFork && (
                <MessageAction
                  label={t("forkChat")}
                  disabled={forking}
                  onClick={() => {
                    const run = onFork
                      ? onFork()
                      : onForkMessage && messageId
                        ? onForkMessage(messageId)
                        : Promise.resolve();
                    setForking(true);
                    run.finally(() => setForking(false));
                  }}
                >
                  {forking ? (
                    <Loader2 className="size-3.5 animate-spin" />
                  ) : (
                    <GitFork className="size-3.5" />
                  )}
                </MessageAction>
              )}
            </MessageActions>
          </>
        )}
      </div>
    </div>
  );
});

/* ------------------------------ sent by email ----------------------------- */

/** A message Pim sent to the person's inbox: its subject, and the message on demand. */
export const EmailedMessage = memo(function EmailedMessage({
  subject,
  text,
}: {
  subject: string;
  text: string;
}) {
  const { t } = useI18n();
  const [open, setOpen] = usePersistedFlag(
    `email:${subject}:${text.slice(0, 120)}`,
  );
  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className="w-full rounded-2xl bg-muted px-4 py-3"
    >
      <CollapsibleTrigger className="group flex w-full min-w-0 items-center gap-2 text-left text-sm">
        <Mail className="size-4 shrink-0 text-muted-foreground" />
        <span className="shrink-0 text-muted-foreground">
          {t("emailedYou")}
        </span>
        <span className="min-w-0 flex-1 truncate font-medium">{subject}</span>
        <ChevronRight className="size-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-90" />
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-2 border-t pt-2">
        <Markdown text={text} />
      </CollapsibleContent>
    </Collapsible>
  );
});

/* ---------------------------- Pim's own inputs --------------------------- */

const NOTICE_ICONS = {
  approval: ShieldCheck,
  schedule: Bell,
  event: Zap,
  task: Workflow,
  coding: Code,
  reset: RotateCcw,
  compaction: History,
  model: RefreshCw,
} as const;

/**
 * A model that stalled and was asked again, or was replaced by a fallback for the rest of the chat: one muted line in the chat, in the person's language. It is the app's note, not
 * something either side said, so it has nothing to open.
 */
export const ModelSwitchNotice = memo(function ModelSwitchNotice({
  notice,
}: {
  notice: ModelNotice;
}) {
  const { t } = useI18n();
  const Icon = notice.kind === "retry" ? RefreshCw : Repeat;
  const text =
    notice.kind === "retry"
      ? t("modelRetryNotice", { model: notice.model })
      : t(
          notice.cause === "stalled"
            ? "modelStalledNotice"
            : "modelFailedNotice",
          { from: notice.from, to: notice.to },
        );
  return (
    <div
      role="note"
      data-notice="model"
      className="flex w-full items-start justify-center gap-1.5 px-3 py-1 text-center text-muted-foreground text-[13px]"
    >
      <Icon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      <span className="[overflow-wrap:anywhere]">{text}</span>
    </div>
  );
});

/**
 * Something Pim fed itself rather than something the user said: an approval
 * decision, a scheduled task firing, a connector event. Shown as a compact,
 * expandable line so the conversation reads as the user experienced it.
 */
export const EventNotice = memo(function EventNotice({
  notice,
  id,
  at,
  children,
}: {
  notice: PimNotice;
  id?: string;
  at?: number;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const [open, setOpen] = usePersistedFlag(
    id ?? `notice:${notice.kind}:${notice.title}:${notice.text.slice(0, 120)}`,
  );
  const Icon = NOTICE_ICONS[notice.kind];
  if (notice.coding) {
    return (
      <CodingNoticeCard
        coding={notice.coding}
        title={notice.title}
        id={id}
        Icon={Icon}
      />
    );
  }
  return (
    <div
      id={id}
      data-notice={notice.kind}
      tabIndex={id ? -1 : undefined}
      className="group/notice flex w-full flex-col items-center rounded-xl outline-none"
    >
      <div className="relative flex max-w-full justify-center">
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          className="inline-flex max-w-full items-center gap-1.5 px-3 py-1 text-muted-foreground text-[13px] transition-colors hover:text-foreground"
        >
          <Icon className="size-3.5 shrink-0" />
          <span className="truncate">
            {notice.kind === "compaction" ? t("compactedNotice") : notice.title}
          </span>
          <ChevronRight
            className={cn(
              "size-3 shrink-0 transition-transform",
              open && "rotate-90",
            )}
          />
        </button>
        {at !== undefined && notice.kind === "task" && (
          <div className="absolute top-full whitespace-nowrap text-muted-foreground text-xs">
            <MessageTime at={at} />
          </div>
        )}
      </div>
      {open && (
        <div
          className={cn(
            "mt-2 w-full space-y-3 rounded-xl border bg-muted/50 p-3",
            at !== undefined && notice.kind === "task" && "mt-5",
          )}
        >
          {notice.kind === "compaction" ? (
            <div className="max-h-96 overflow-y-auto text-sm">
              <Markdown text={notice.text} />
            </div>
          ) : (
            <pre className="max-h-64 overflow-y-auto whitespace-pre-wrap font-mono text-xs leading-relaxed [overflow-wrap:anywhere]">
              {notice.text}
            </pre>
          )}
          {children}
        </div>
      )}
    </div>
  );
});

/** A coding thread's turn ending, as a card: what happened and where, with what it last said folded away. */
function CodingNoticeCard({
  coding,
  title,
  id,
  Icon,
}: {
  coding: CodingNotice;
  title: string;
  id?: string;
  Icon: typeof Code;
}) {
  const { t } = useI18n();
  const [open, setOpen] = usePersistedFlag(
    id ??
      `coding-notice:${title}:${coding.state ?? ""}:${coding.commit ?? ""}:${(coding.said ?? "").slice(0, 80)}`,
  );
  const facts = [coding.state, coding.commit].filter(Boolean);
  return (
    <div
      id={id}
      data-notice="coding"
      className="w-full rounded-xl border bg-muted/50 px-3 py-2 text-[13px]"
    >
      <div className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
        <Icon className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate">{title}</span>
        {coding.link && (
          <a
            href={coding.link}
            className="shrink-0 underline-offset-2 hover:text-foreground hover:underline"
          >
            {t("codingOpenThread")}
          </a>
        )}
      </div>
      {facts.length > 0 && (
        <div className="mt-1 flex gap-2 font-mono text-muted-foreground text-xs">
          {coding.state && <span data-part="state">{coding.state}</span>}
          {coding.commit && <span data-part="commit">{coding.commit}</span>}
        </div>
      )}
      {coding.said && (
        <>
          <button
            type="button"
            onClick={() => setOpen((value) => !value)}
            aria-expanded={open}
            className="mt-1 inline-flex items-center gap-1 text-muted-foreground text-xs hover:text-foreground"
          >
            <ChevronRight
              className={cn(
                "size-3 shrink-0 transition-transform",
                open && "rotate-90",
              )}
            />
            {t("codingLastSaid")}
          </button>
          {open && (
            <pre className="mt-1 max-h-64 overflow-y-auto whitespace-pre-wrap font-mono text-xs leading-relaxed [overflow-wrap:anywhere]">
              {coding.said}
            </pre>
          )}
        </>
      )}
    </div>
  );
}

/* -------------------------------- approvals ------------------------------ */

/**
 * A gated tool call waiting for an answer: what Pim wants to do, and
 * Approve/Deny. It sits in the activity box beside the chat, not in the
 * conversation, where the call is only a step; once decided it's gone from here.
 */
export const ApprovalBlock = memo(function ApprovalBlock({
  approval,
}: {
  approval: Approval;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const decide = useMutation({
    mutationFn: (
      decision: "approve" | "deny" | "always" | { choice: string },
    ) =>
      typeof decision === "object"
        ? pim.decide(
            approval.id,
            refuses({ value: decision.choice }) ? "deny" : "approve",
            false,
            decision.choice,
          )
        : decision === "always"
          ? pim.decide(approval.id, "approve", true)
          : pim.decide(approval.id, decision),
    onSuccess: (decided, decision) => {
      queryClient.setQueryData<Approval[]>(["approvals"], (approvals) =>
        approvals?.map((candidate) =>
          candidate.id === decided.id ? decided : candidate,
        ),
      );
      if (decision === "always") {
        queryClient.invalidateQueries({ queryKey: ["permissions"] });
      }
    },
    onError: (error) => toast.error(error.message),
  });
  // Someone in a circle asked: who, and through which circle. Or a member of this Pim's team.
  const asker = approval.requestedBy
    ? t("guestAsked", {
        username: approval.requestedBy.username,
        circle: approval.requestedBy.circleName,
      })
    : approval.member
      ? t("memberAsked", { member: approval.member.name })
      : null;
  const view = useMemo(() => approvalView(approval), [approval]);

  return (
    <article className="w-full min-w-0 rounded-xl border bg-background p-3">
      <p className="flex items-center gap-1.5 text-muted-foreground text-xs">
        <ShieldCheck className="size-3.5 shrink-0" />
        {t("approvalRequested")}
      </p>
      <p
        className="mt-1.5 line-clamp-4 font-medium text-sm [overflow-wrap:anywhere]"
        title={view.title}
      >
        {view.title}
      </p>
      {approval.reason && (
        <p className="mt-1 text-muted-foreground text-xs [overflow-wrap:anywhere]">
          {approval.reason}
        </p>
      )}
      {asker && <p className="mt-1 text-muted-foreground text-xs">{asker}</p>}
      {approval.note && (
        <p className="mt-1 text-muted-foreground text-sm [overflow-wrap:anywhere]">
          “{approval.note}”
        </p>
      )}
      {view.fields.length > 0 && (
        <Collapsible className="mt-2" defaultOpen={approval.action === "shell"}>
          <CollapsibleTrigger className="group flex items-center gap-1 text-muted-foreground text-xs hover:text-foreground">
            <ChevronRight className="size-3.5 shrink-0 transition-transform group-data-[state=open]:rotate-90" />
            {t("details")}
          </CollapsibleTrigger>
          <CollapsibleContent>
            <ApprovalFields fields={view.fields} />
          </CollapsibleContent>
        </Collapsible>
      )}
      {approval.elicitation && (
        <div
          data-part="elicitation"
          className="mt-2 max-h-72 overflow-y-auto rounded-lg border bg-muted/40 px-3 py-2 text-sm [overflow-wrap:anywhere]"
        >
          <Markdown text={approval.elicitation.message} />
        </div>
      )}
      {approval.elicitation ? (
        <ElicitationChoices
          choices={approval.elicitation.choices}
          disabled={decide.isPending}
          onChoose={(choice) => decide.mutate({ choice })}
        />
      ) : (
        <div className="mt-3 flex flex-wrap justify-end gap-2">
          {/* The countdown sits on the button the timeout will press. */}
          <Button
            size="sm"
            variant="outline"
            onClick={() => decide.mutate("deny")}
            disabled={decide.isPending}
          >
            {/* A guest's request waits a day: no countdown for that. */}
            {approval.expiresAt !== null &&
            approval.onTimeout === "deny" &&
            !approval.requestedBy ? (
              <CountdownRing
                from={approval.createdAt}
                until={approval.expiresAt}
              />
            ) : (
              <X className="size-4" />
            )}{" "}
            {t("deny")}
          </Button>
          {/* Approve, with "always" one step away in its menu rather than a button of its own. */}
          <div className="flex">
            <Button
              size="sm"
              onClick={() => decide.mutate("approve")}
              disabled={decide.isPending}
              className={cn(approval.tool !== null && "rounded-r-none pr-3")}
            >
              {approval.expiresAt !== null && approval.onTimeout !== "deny" ? (
                <CountdownRing
                  from={approval.createdAt}
                  until={approval.expiresAt}
                />
              ) : (
                <Check className="size-4" />
              )}{" "}
              {t("approve")}
            </Button>
            {approval.tool !== null && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    size="icon-sm"
                    disabled={decide.isPending}
                    aria-label={t("moreApprovalOptions")}
                    className="rounded-l-none border-primary-foreground/20 border-l"
                  >
                    <ChevronDown className="size-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem
                    className="cursor-pointer"
                    onSelect={() => decide.mutate("always")}
                  >
                    <CheckCheck />{" "}
                    {approval.requestedBy
                      ? t("alwaysApproveForCircle", {
                          circle: approval.requestedBy.circleName,
                        })
                      : t("alwaysApprove")}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        </div>
      )}
    </article>
  );
});

const refuses = (choice: { value: string }) => /^DENY/i.test(choice.value);

/** The choices a connected service offers for its own question, as it sent them: the ones that refuse first and quiet, then the ways to allow, the first of them the main button. */
function ElicitationChoices({
  choices,
  disabled,
  onChoose,
}: {
  choices: { value: string; label: string }[];
  disabled: boolean;
  onChoose: (value: string) => void;
}) {
  const ordered = [
    ...choices.filter(refuses),
    ...choices.filter((c) => !refuses(c)),
  ];
  const main = choices.find((c) => !refuses(c));
  return (
    <div className="mt-3 flex flex-wrap justify-end gap-2">
      {ordered.map((choice) => (
        <Button
          key={choice.value}
          size="sm"
          data-choice={choice.value}
          variant={
            refuses(choice)
              ? "outline"
              : choice === main
                ? "default"
                : "secondary"
          }
          onClick={() => onChoose(choice.value)}
          disabled={disabled}
        >
          {choice.label}
        </Button>
      ))}
    </div>
  );
}

/** A ring that empties as `until` nears, with the seconds left inside (minutes, above 99 seconds). */
function CountdownRing({ from, until }: { from: number; until: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 200);
    return () => clearInterval(timer);
  }, []);
  const left = Math.max(0, until - now);
  const shown =
    left > 99_000
      ? `${Math.ceil(left / 60_000)}m`
      : `${Math.ceil(left / 1000)}`;
  const radius = 12;
  const circumference = 2 * Math.PI * radius;
  return (
    <svg
      viewBox="0 0 32 32"
      className="size-8 shrink-0 -rotate-90"
      role="img"
      aria-label={shown}
    >
      <circle
        cx="16"
        cy="16"
        r={radius}
        fill="none"
        stroke="currentColor"
        strokeOpacity={0.25}
        strokeWidth={2.5}
      />
      <circle
        cx="16"
        cy="16"
        r={radius}
        fill="none"
        stroke="currentColor"
        strokeWidth={2.5}
        strokeLinecap="round"
        strokeDasharray={circumference}
        strokeDashoffset={circumference * (1 - left / (until - from))}
      />
      {/* Turned back upright. Digits are about 0.72em tall, so a baseline 0.36em below the middle centres their ink, whatever the font. */}
      <text
        x="16"
        y="16"
        dy="0.36em"
        transform="rotate(90 16 16)"
        textAnchor="middle"
        fill="currentColor"
        fontSize="10"
        fontWeight="500"
        style={{ fontVariantNumeric: "tabular-nums" }}
      >
        {shown}
      </text>
    </svg>
  );
}

const FIELD_LABEL_CLASS =
  "font-mono text-muted-foreground text-xs [overflow-wrap:anywhere]";

/** A value too long for a line: highlighted, wrapped, and capped in height. */
function ApprovalCode({
  code,
  language,
}: {
  code: string;
  language: CodeLanguage;
}) {
  return (
    <div className="max-h-64 overflow-y-auto rounded-lg border bg-muted/40 scrollbar-thin">
      {language === "text" ? (
        <pre className="whitespace-pre-wrap px-3 py-2.5 font-mono text-xs leading-relaxed [overflow-wrap:anywhere]">
          {code}
        </pre>
      ) : (
        <CodeBlock
          code={code}
          language={language}
          className="my-0 rounded-none border-0 bg-transparent [&_pre]:!bg-transparent [&_pre]:px-3 [&_pre]:py-2.5 [&_pre]:text-xs [&_pre]:whitespace-pre-wrap [&_pre]:[overflow-wrap:anywhere] [&_code]:text-xs"
        />
      )}
    </div>
  );
}

function ApprovalFields({ fields }: { fields: readonly ApprovalField[] }) {
  if (fields.length === 0) return null;
  return (
    <dl className="mt-2.5 space-y-2.5">
      {fields.map((field) =>
        field.kind === "image" ? (
          <div key={field.name} className="min-w-0 space-y-1">
            <dt className={FIELD_LABEL_CLASS}>{field.name}</dt>
            <dd>
              <ApprovalImage src={field.src} />
            </dd>
          </div>
        ) : field.kind === "text" ? (
          <div key={field.name} className="flex min-w-0 items-baseline gap-2">
            <dt className={cn(FIELD_LABEL_CLASS, "shrink-0")}>{field.name}</dt>
            <dd className="min-w-0 font-mono text-xs [overflow-wrap:anywhere]">
              {field.text}
            </dd>
          </div>
        ) : (
          <div key={field.name} className="min-w-0 space-y-1">
            <dt className={FIELD_LABEL_CLASS}>{field.name}</dt>
            <dd>
              <ApprovalCode code={field.code} language={field.language} />
            </dd>
          </div>
        ),
      )}
    </dl>
  );
}

/** An image a request would use, as Pim reads it to act on it; a note when it can't. */
function ApprovalImage({ src }: { src: string }) {
  const { t } = useI18n();
  const [missing, setMissing] = useState(false);
  if (missing) {
    return (
      <p className="text-muted-foreground text-sm">
        {t("approvalImageMissing")}
      </p>
    );
  }
  return (
    <img
      src={src}
      alt=""
      onError={() => setMissing(true)}
      className="block size-24 rounded-xl border bg-background object-cover"
    />
  );
}

/* ---------------------------- generated images --------------------------- */

/** The image `generate_image` saved, by its path in your files; null for an answer that isn't one (an error). */
export function generatedImagePath(output: unknown): string | null {
  if (typeof output !== "string") return null;
  try {
    const path = (JSON.parse(output) as { image?: { path?: unknown } }).image
      ?.path;
    return typeof path === "string" && path.startsWith(`${FILES_ROOT}/`)
      ? path
      : null;
  } catch {
    // Not JSON: an error the tool reported.
    return null;
  }
}

/** An image an agent made, from your files, opening the file. */
export const GeneratedImage = memo(function GeneratedImage({
  path,
  prompt,
}: {
  path: string;
  /** What the agent asked for: the image's description. */
  prompt?: string;
}) {
  const { t } = useI18n();
  const [missing, setMissing] = useState(false);
  if (missing) {
    return (
      <p className="mb-4 w-fit rounded-2xl border px-3 py-2.5 text-muted-foreground text-sm">
        {t("generatedImageDeleted")}
      </p>
    );
  }
  return (
    <FileLink
      path={path}
      title={prompt}
      className="mb-4 block w-fit max-w-full overflow-hidden rounded-2xl border transition-opacity hover:opacity-90"
    >
      <img
        src={fileContentUrl(path)}
        alt={prompt ?? path.slice(path.lastIndexOf("/") + 1)}
        onError={() => setMissing(true)}
        className="block max-h-96 max-w-full object-contain sm:max-w-sm"
      />
    </FileLink>
  );
});

/* ------------------------------- indicators ------------------------------ */

/** The agent at work; with `since`, how long its model has been on its answer, counting up. */
export function ThinkingDot({ since = null }: { since?: number | null }) {
  return (
    <div
      data-thinking
      className="flex h-6 w-fit items-center gap-1 text-muted-foreground"
    >
      <span className="size-1.5 animate-pulse rounded-full bg-current motion-reduce:animate-none" />
      <span className="size-1.5 animate-pulse rounded-full bg-current [animation-delay:150ms] motion-reduce:animate-none" />
      <span className="size-1.5 animate-pulse rounded-full bg-current [animation-delay:300ms] motion-reduce:animate-none" />
      {since !== null && <ThinkingFor since={since} />}
    </div>
  );
}

function ThinkingFor({ since }: { since: number }) {
  const { t } = useI18n();
  return (
    <span className="ml-1.5 text-[13px] tabular-nums">
      {t("thinkingFor", { time: useElapsed(since) })}
    </span>
  );
}

/** The time since `since`, updated every second. */
function useElapsed(since: number): string {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  // The space's clock and this device's may differ a little.
  return duration(Math.max(0, now - since));
}

function Elapsed({ since }: { since: number }) {
  return <>{useElapsed(since)}</>;
}

/** How the steps that use a tool are named and marked, by the tool's name; other tools get a wrench and their name. */
const TOOL_STEPS: ReadonlyArray<[RegExp, TranslationKey, PimIcon]> = [
  [/^web_search$/, "stepSearchingWeb", Search],
  [/^fetch_url$/, "stepReadingPage", Globe],
  [/^http_request$/, "stepWebRequest", Globe],
  [/^(?:outpost_)?browser_/, "stepUsingBrowser", Monitor],
  [/^(?:outpost_)?desktop_/, "stepUsingBrowser", Monitor],
  [/^(?:outpost_)?(app|artifact)_/, "stepArtifact", Shapes],
  [/^generate_image$/, "stepImage", ImageIcon],
  [/^(note|recall|zoom|forget|optmem)$/, "stepMemory", Brain],
  [/scheduled?_task/, "stepSchedule", CalendarClock],
  [
    /^(connector_call|connector_tools|mcp_call|(list|connect|find)_(connectors?|apps?))$/,
    "stepApps",
    Blocks,
  ],
  [/^(?:outpost_)?file_/, "stepFiles", Folder],
  [/^delegate$/, "stepDelegating", Contact],
];

/** The connector a tool belongs to, by the tool's name as the agent calls it. */
export type ToolApps = ReadonlyMap<
  string,
  { name: string; icon: string | null }
>;

/**
 * A step as the person reads it, and its mark: a lightbulb for a heading of
 * the agent's reasoning, a connector's own icon for its tools, a symbol for Pim's.
 */
export function stepView(
  step: WorkStep,
  apps: ToolApps,
  t: (key: TranslationKey, values?: Record<string, string>) => string,
): { text: string; mark: string; icon: ReactNode } {
  // Level with the first line of the step's text.
  const iconClass = "mt-[3px] size-3.5 shrink-0";
  // What the agent wrote beside its tool calls, in its own words.
  if (step.said) {
    return {
      text: step.text ?? "",
      mark: "said",
      icon: <MessageCircle className={iconClass} />,
    };
  }
  if (step.tool === null) {
    return {
      text: step.text ?? "",
      mark: "thought",
      icon: <Lightbulb className={iconClass} />,
    };
  }
  const effectiveTool =
    (step.tool === "codemode" && step.nested?.length === 1
      ? step.nested[0]?.tool
      : undefined) ?? step.tool;
  const app = apps.get(effectiveTool);
  if (app) {
    return {
      text: step.text ?? t("stepUsing", { tool: app.name }),
      mark: `app:${app.name}`,
      icon: <AppIcon name={app.name} icon={app.icon} className={iconClass} />,
    };
  }
  const known = TOOL_STEPS.find(([pattern]) => pattern.test(effectiveTool));
  const Icon = known?.[2] ?? Wrench;
  const nestedLabel =
    step.tool === "codemode" && step.nested && step.nested.length > 0
      ? step.nested
          .map((call) =>
            call.outpost
              ? `${call.tool.replaceAll("_", " ")} (${call.outpost})`
              : call.tool.replaceAll("_", " "),
          )
          .join(", ")
      : null;
  return {
    text:
      step.text ??
      nestedLabel ??
      (known
        ? t(known[1])
        : t("stepUsing", { tool: effectiveTool.replaceAll("_", " ") })),
    mark: known?.[1] ?? "tool",
    icon: <Icon className={iconClass} />,
  };
}

/** Whether `ms` is worth a mention: a second or more. */
const shown = (ms: number) => ms >= 1000;

/** "42s", "2m 5s", "1h 3m". */
function duration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** How a gated call stands, after its step: approved, denied, or waiting for an answer. */
function ApprovalMark({ status }: { status: ApprovalStatus }) {
  const { t } = useI18n();
  const Icon = status === "approved" ? Check : status === "denied" ? X : Clock;
  const label =
    status === "pending"
      ? t("approvalRequested")
      : t(status === "approved" ? "approved" : "denied");
  return (
    <Icon
      role="img"
      aria-label={label}
      className={cn(
        "mt-[3px] size-3.5 shrink-0",
        status === "approved" && "text-success",
        status === "denied" && "text-destructive",
      )}
    />
  );
}

/** How many times a step was taken and how long it took in all, or how long it has gone on, and how much of it waited for approval. */
function StepTime({
  count,
  ms,
  since,
  waitedMs,
}: {
  count: number;
  ms?: number | null;
  since?: number;
  waitedMs: number;
}) {
  const { t } = useI18n();
  const parts: ReactNode[] = [];
  // A step that waited for approval shows how long it ran apart from the wait, then the wait.
  if (since !== undefined) parts.push(<Elapsed key="since" since={since} />);
  else if (ms != null && shown(ms - waitedMs))
    parts.push(duration(ms - waitedMs));
  if (shown(waitedMs))
    parts.push(t("stepWaited", { time: duration(waitedMs) }));
  if (parts.length === 0 && count === 1) return null;
  return (
    <span className="text-muted-foreground/70 tabular-nums">
      {count > 1 && ` ×${count}`}
      {parts.map((part, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the parts keep their order.
        <span key={index}> · {part}</span>
      ))}
    </span>
  );
}

/** Where a fold's time went, after how long it took: the parts of a second or more. */
function WorkBreakdown({ time }: { time: WorkTime }) {
  const { t } = useI18n();
  const parts = [
    shown(time.thinking) &&
      t("workThinking", { time: duration(time.thinking) }),
    shown(time.tools) && t("workTools", { time: duration(time.tools) }),
    shown(time.approvals) &&
      t("workApprovals", { time: duration(time.approvals) }),
  ].filter((part) => part !== false);
  if (parts.length === 0) return null;
  return (
    <span className="text-muted-foreground/70 tabular-nums">
      {parts.map((part) => ` · ${part}`).join("")}
    </span>
  );
}

/** The list the steps are in: bare while live, indented under its fold otherwise. */
export function StepList({
  live,
  children,
}: {
  live: boolean;
  children: ReactNode;
}) {
  return (
    <ol
      aria-live={live ? "polite" : undefined}
      className={cn(
        "space-y-1.5 text-muted-foreground text-[13px]",
        !live && "mt-2 border-l pl-3",
      )}
    >
      {children}
    </ol>
  );
}

/** One step of the list: its mark, then what it says. */
export function StepRow({
  icon,
  children,
}: {
  icon: ReactNode;
  children: ReactNode;
}) {
  return (
    <li className="flex gap-2 duration-300 animate-in fade-in-0 motion-reduce:animate-none">
      {icon}
      {children}
    </li>
  );
}

/**
 * The agent's work as a list of its steps: growing as it goes (`live`),
 * then folded before the message it led to into one line with how long it
 * took, which opens to the steps again.
 */
export const WorkedSteps = memo(function WorkedSteps({
  steps,
  ms,
  time = null,
  live,
  apps,
  stateKey,
  onOpenCodemode,
  onOpenCodemodeRepl,
}: {
  steps: WorkStep[];
  ms: number | null;
  /** Where the time went: the model's answers, the tools, and waiting for approvals. */
  time?: WorkTime | null;
  live: boolean;
  apps: ToolApps;
  /** Stable row key, under which expanded state survives virtual unmounting. */
  stateKey?: string;
  /** Opens a `codemode` call's inspector in the chat's canvas; absent, its step opens only the dialog. */
  onOpenCodemode?: (callId: string) => void;
  /** Opens the chat's REPL from the inspector dialog, optionally running the call's script there. */
  onOpenCodemodeRepl?: (request: CodemodeReplRequest) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = usePersistedFlag(
    stateKey ?? `work:${steps[0]?.at ?? ""}:${steps[0]?.text ?? ""}`,
  );
  // The `codemode` call being inspected, by id: looked up in the steps as
  // they grow, so the dialog (and the run) updates while it is open.
  const [inspectCallId, setInspectCallId] = useState<string | null>(null);
  const inspecting = inspectCallId
    ? steps.find((step) => step.callId === inspectCallId)
    : undefined;
  // A tool used again and again is one step, with how many times and how long in all.
  const views: (ReturnType<typeof stepView> & {
    approval?: WorkStep["approval"];
    outpost?: string;
    nested?: WorkStep["nested"];
    callId?: string;
    tool: string | null;
    count: number;
    at?: number;
    ms?: number | null;
    waitedMs: number;
  })[] = [];
  for (const step of steps) {
    const view = stepView(step, apps, t);
    const last = views.at(-1);
    // A `codemode` call is its own step, never merged with another: each carries its own script.
    if (
      last &&
      step.tool !== "codemode" &&
      last.tool !== "codemode" &&
      !step.nested?.length &&
      !last.nested?.length &&
      last.text === view.text &&
      last.mark === view.mark &&
      last.outpost === step.outpost &&
      last.approval === step.approval
    ) {
      last.count++;
      // Still going while any of them is; the last one's start is where its clock runs from.
      last.ms =
        last.ms === null || step.ms === null
          ? null
          : last.ms === undefined && step.ms === undefined
            ? undefined
            : (last.ms ?? 0) + (step.ms ?? 0);
      if (step.ms === null) last.at = step.at;
      last.waitedMs += step.waitedMs ?? 0;
      continue;
    }
    views.push({
      ...view,
      approval: step.approval,
      outpost: step.outpost,
      nested: step.nested,
      callId: step.callId,
      tool: step.tool,
      count: 1,
      at: step.at,
      ms: step.ms,
      waitedMs: step.waitedMs ?? 0,
    });
  }
  // A call waiting for its answer stays in view, so it isn't lost in a folded list.
  const waiting = steps.some((step) => step.approval === "pending");
  const list = (
    <StepList live={live}>
      {views.map((view, index) => {
        const label = (
          <span
            className={cn(
              "min-w-0 [overflow-wrap:anywhere]",
              view.mark === "said"
                ? "line-clamp-6 whitespace-pre-line"
                : "line-clamp-2",
            )}
            title={view.text}
          >
            {view.text}
            {view.outpost && !view.text.includes(view.outpost) && (
              <span className="ml-1.5 inline-flex items-center rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                {view.outpost}
              </span>
            )}
            <StepTime
              count={view.count}
              ms={view.ms}
              since={live && view.ms === null ? view.at : undefined}
              waitedMs={view.waitedMs}
            />
          </span>
        );
        // A `codemode` step opens its inspector: the script it ran is the agent's work, worth reading.
        const inspectable =
          view.tool === "codemode" && view.callId !== undefined;
        return (
          <StepRow
            // biome-ignore lint/suspicious/noArrayIndexKey: the steps only grow, in order.
            key={index}
            icon={view.icon}
          >
            {inspectable ? (
              <button
                type="button"
                onClick={() => setInspectCallId(view.callId ?? null)}
                title={view.text}
                className="min-w-0 cursor-pointer rounded-sm text-left transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {label}
              </button>
            ) : (
              label
            )}
            {view.approval && <ApprovalMark status={view.approval} />}
          </StepRow>
        );
      })}
    </StepList>
  );
  const dialog = (
    <CodemodeDialog
      step={inspecting}
      open={inspectCallId !== null}
      onOpenChange={(next) => {
        if (!next) setInspectCallId(null);
      }}
      {...(onOpenCodemode && { onOpenInCanvas: onOpenCodemode })}
      {...(onOpenCodemodeRepl && { onOpenRepl: onOpenCodemodeRepl })}
    />
  );
  if (live) {
    return (
      <div data-work className="w-full">
        {list}
        {dialog}
      </div>
    );
  }
  return (
    <div data-work className="w-full">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="inline-flex items-center gap-1 text-muted-foreground text-[13px] transition-colors hover:text-foreground"
      >
        {ms === null ? t("worked") : t("workedFor", { time: duration(ms) })}
        {time && <WorkBreakdown time={time} />}
        <ChevronRight
          className={cn(
            "size-3 shrink-0 transition-transform",
            open && "rotate-90",
          )}
        />
      </button>
      {(open || waiting) && list}
      {dialog}
    </div>
  );
});
