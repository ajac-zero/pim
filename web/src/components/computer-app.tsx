import { type ReactNode, useEffect, useRef, useState } from "react";
import { useI18n } from "~/components/i18n";
import { X } from "~/components/icons";
import { Button } from "~/components/ui/button";
import { type AppDraft, chatComposers } from "~/lib/chat-composers";
import { cn } from "~/lib/utils";

type App = {
  id: string;
  identity: string;
  /** The code the person reviewed when they granted access; grants hold only while it is the code the app has now. */
  grantedIdentity?: string | null;
  title: string;
  entry: string;
  assetBase: string;
  documentRoot: string | null;
  requested: string[];
  grants: string[];
};
async function api(path: string, body?: unknown) {
  const response = await fetch(
    `/api/computer-apps/${path}`,
    body === undefined
      ? undefined
      : {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
  );
  const value = await response.json();
  if (!response.ok)
    throw Object.assign(
      new Error(value.message ?? value.error ?? "Computer app request failed"),
      { code: value.error ?? "failed" },
    );
  return value;
}
/** How many of an app's chat calls the web app lets through a minute, by what they do; the server holds the same limits. */
const CHAT_RATES = { compose: 30, send: 5 } as const;
/** What an app is told when a chat call fails; any other failure is `failed`. */
const CHAT_ERRORS = [
  "no_chat",
  "not_granted",
  "too_large",
  "rate_limited",
  "invalid",
  "unavailable",
  "refused",
];

/**
 * A static computer app. On a page of its own it has no `onClose`; in the canvas beside a chat, `tabs` (when several tabs are open) take the place of its title, `onClose` closes it,
 * and `chat` is the chat it is beside, the one it may add to the message box of or send to: without one, `pim.chat.compose` fails with `no_chat`.
 */
export function ComputerAppView({
  appId,
  document,
  tabs,
  chat,
  onClose,
}: {
  appId: string;
  document?: string;
  tabs?: ReactNode;
  chat?: string;
  onClose?: () => void;
}) {
  const { t } = useI18n();
  const [app, setApp] = useState<App>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const frame = useRef<HTMLIFrameElement>(null);
  // The chat can change under a frame that stays mounted, as the canvas moves to another chat.
  const chatRef = useRef(chat);
  chatRef.current = chat;
  useEffect(() => {
    let active = true;
    api(appId).then(
      (a) => {
        if (active) setApp(a);
      },
      (e) => {
        if (active) setError(e.message);
      },
    );
    return () => {
      active = false;
    };
  }, [appId]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: remounting the frame cancels replies from its previous page.
  useEffect(() => {
    let active = true;
    let inFlight = 0;
    let start = 0;
    let count = 0;
    const chatCalls = { compose: [] as number[], send: [] as number[] };
    let chatInFlight = 0;
    // A call to put something in the chat: it goes to Pim to be checked and, for a send, placed; a draft is then added to the chat's message box.
    const chatCall = (
      source: Window,
      m: { id: number; op: "compose" | "send"; args: Record<string, unknown> },
    ) => {
      const answer = (reply: object) => {
        if (active)
          source.postMessage(
            { type: "pim:chat:reply", id: m.id, ...reply },
            "*",
          );
      };
      const fail = (code: string, message: string) =>
        answer({ error: { code, message } });
      const session = chatRef.current;
      if (!session)
        return fail("no_chat", "This app is not open beside a chat");
      const now = Date.now();
      const recent = chatCalls[m.op].filter((time) => now - time < 60_000);
      chatCalls[m.op] = recent;
      if (recent.length >= CHAT_RATES[m.op] || chatInFlight >= 2)
        return fail("rate_limited", "Too many calls; try again in a minute");
      recent.push(now);
      chatInFlight++;
      api(`${appId}/chat/${m.op}`, {
        args: { text: m.args.text, attachments: m.args.attachments },
        identity: app?.identity,
        session,
      })
        .then((value: AppDraft) => {
          if (m.op === "send") return answer({ value: { delivered: "sent" } });
          chatComposers.add(session, {
            from: app?.title ?? "",
            text: value.text,
            attachments: value.attachments,
          });
          answer({ value: { delivered: "draft" } });
        })
        .catch((e: { code?: string; message?: string }) =>
          fail(
            CHAT_ERRORS.includes(e.code ?? "") ? (e.code as string) : "failed",
            e.message ?? "Failed",
          ),
        )
        .finally(() => {
          chatInFlight--;
        });
    };
    const onMessage = (event: MessageEvent) => {
      if (
        app?.id !== appId ||
        !event.source ||
        !frame.current?.contentWindow ||
        event.source !== frame.current.contentWindow ||
        event.origin !== "null"
      )
        return;
      const m = event.data;
      if (
        m?.type === "pim:chat:call" &&
        Number.isSafeInteger(m.id) &&
        (m.op === "compose" || m.op === "send") &&
        m.args &&
        typeof m.args === "object" &&
        !Array.isArray(m.args)
      )
        return chatCall(event.source as Window, m);
      if (
        m?.type !== "pim:files:call" ||
        !Number.isSafeInteger(m.id) ||
        !["read", "write", "list"].includes(m.op) ||
        !m.args ||
        typeof m.args !== "object"
      )
        return;
      const now = Date.now();
      if (now - start > 1000) {
        start = now;
        count = 0;
      }
      if (++count > 30 || inFlight >= 8) return;
      const source = event.source as Window;
      inFlight++;
      api(`${appId}/files/${m.op}`, { args: m.args, identity: app?.identity })
        .then(
          (value) => {
            if (active)
              source.postMessage(
                { type: "pim:files:reply", id: m.id, value },
                "*",
              );
          },
          (e) => {
            if (active)
              source.postMessage(
                {
                  type: "pim:files:reply",
                  id: m.id,
                  error: { message: e.message, code: e.code },
                },
                "*",
              );
          },
        )
        .finally(() => {
          inFlight--;
        });
    };
    window.addEventListener("message", onMessage);
    return () => {
      active = false;
      window.removeEventListener("message", onMessage);
    };
  }, [appId, attempt, app?.identity]);
  if (!app || app.id !== appId)
    return <p className="p-4">{error || "Opening computer app…"}</p>;
  const query = new URLSearchParams();
  if (document) query.set("path", document);
  if (app.documentRoot) query.set("root", app.documentRoot);
  // The person's review of the access the app asks for, in plain words. It takes a row of its own under the title or tabs, and stays until they have allowed what the app asks of the code it has now. File access means nothing without a document folder.
  const wanted = app.requested.filter(
    (capability) => app.documentRoot || !capability.startsWith("files:"),
  );
  const allowed = app.grantedIdentity === app.identity ? app.grants : [];
  const words: Record<string, string> = {
    "files:read": t("appReadFiles", { root: app.documentRoot ?? "" }),
    "files:write": t("appWriteFiles", { root: app.documentRoot ?? "" }),
    "chat:compose": t("appComposeChat"),
    "chat:send": t("appSendChat"),
  };
  const grant = wanted.some((capability) => !allowed.includes(capability)) ? (
    <div className="flex flex-col items-start gap-2 border-b px-4 py-2 text-sm">
      <p>{t("appWantsTo", { app: app.title })}</p>
      <ul className="list-disc pl-5">
        {wanted.map((capability) => (
          <li key={capability}>{words[capability]}</li>
        ))}
      </ul>
      <Button
        variant="outline"
        onClick={() =>
          void api(`${appId}/grants`, {
            capabilities: wanted,
            reviewed: {
              identity: app.identity,
              documentRoot: app.documentRoot,
            },
          })
            .then(() => {
              setAttempt((x) => x + 1);
              return api(appId);
            })
            .then(setApp, (e) => setError(e.message))
        }
      >
        {t("allowApp")}
      </Button>
    </div>
  ) : null;
  return (
    <main className="flex min-h-0 flex-1 flex-col">
      <div
        className={cn(
          "flex items-center border-b",
          onClose ? "min-h-13 shrink-0 gap-2 px-4" : "gap-3 p-3",
        )}
      >
        {tabs ??
          (onClose ? (
            <h1 className="min-w-0 flex-1 truncate font-semibold">
              {app.title}
            </h1>
          ) : (
            <span className="flex-1">{app.title}</span>
          ))}
        <Button
          variant="outline"
          onClick={() =>
            void api(appId).then(
              (value) => {
                setApp(value);
                setError("");
                setAttempt((x) => x + 1);
              },
              (e) => setError(e.message),
            )
          }
        >
          Reload
        </Button>
        {onClose && (
          <Button
            size="icon"
            variant="ghost"
            className="size-8 shrink-0"
            aria-label={t("close")}
            title={t("close")}
            onClick={onClose}
          >
            <X className="size-4" />
          </Button>
        )}
      </div>
      {grant}
      {error && (
        <p role="alert" className="p-3 text-destructive">
          {error}
        </p>
      )}
      <iframe
        key={attempt}
        ref={frame}
        title={app.title}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        src={`${app.assetBase}${app.entry}?${query}`}
        className="min-h-0 flex-1 border-0"
      />
    </main>
  );
}
