import { useEffect, useRef, useState } from "react";
import { Button } from "~/components/ui/button";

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
export function ComputerAppView({
  appId,
  document,
}: {
  appId: string;
  document?: string;
}) {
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
  return (
    <main className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-3 border-b p-3">
        <span className="flex-1">{app.title}</span>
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
        {app.documentRoot && app.requested.length > 0 && (
          <Button
            variant="outline"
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
        )}
      </div>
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
