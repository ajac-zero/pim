import { type ReactNode, useEffect, useRef, useState } from "react";
import { useI18n } from "~/components/i18n";
import { X } from "~/components/icons";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";

type App = {
  id: string;
  identity: string;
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
      { code: value.code ?? "failed" },
    );
  return value;
}
/** A static computer app. On a page of its own it has no `onClose`; in the canvas beside a chat, `tabs` (when several tabs are open) take the place of its title and `onClose` closes it. */
export function ComputerAppView({
  appId,
  document,
  tabs,
  onClose,
}: {
  appId: string;
  document?: string;
  tabs?: ReactNode;
  onClose?: () => void;
}) {
  const { t } = useI18n();
  const [app, setApp] = useState<App>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const frame = useRef<HTMLIFrameElement>(null);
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
  // The person's review of the access the app asks for. In the canvas, which is narrow, it takes a row of its own under the tabs.
  const grant =
    app.documentRoot && app.requested.length > 0 ? (
      <Button
        variant="outline"
        className="h-auto min-h-9 whitespace-normal text-left"
        onClick={() =>
          void api(`${appId}/grants`, {
            capabilities: app.requested,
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
        Allow {app.requested.join(", ")} in {app.documentRoot}
      </Button>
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
        {!onClose && grant}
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
      {onClose && grant && <div className="border-b px-4 py-2">{grant}</div>}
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
