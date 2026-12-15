import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { PimMark } from "~/components/app-sidebar";
import { OpenUiCanvas } from "~/components/chat/openui-view";
import { useI18n } from "~/components/i18n";
import { Loader2 } from "~/components/icons";
import { baseName } from "~/lib/files";
import { ApiError, pim } from "~/lib/pim-api";
import { cn } from "~/lib/utils";

export const Route = createFileRoute("/shared-openui/$owner/$linkId")({
  component: SharedOpenUiPage,
});

/**
 * A `.openui` file's public link: the file and the data beside it, for
 * anyone, signed in or not. A view-only link draws it read-only; an
 * interactive link allows answering on the page, but never sends a turn to
 * the owner's assistant or writes a file — the server holds the same rule,
 * serving only the shared file and its scoped roots.
 */
function SharedOpenUiPage() {
  const { owner, linkId } = Route.useParams();
  const { t } = useI18n();
  const [source, setSourceView] = useState(false);
  const { data: shared, error } = useQuery({
    queryKey: ["shared-openui", owner, linkId],
    queryFn: () => pim.sharedOpenUi(owner, linkId),
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });
  const title = shared ? baseName(shared.path) : null;
  useEffect(() => {
    if (title) document.title = `${title} · Pim`;
  }, [title]);

  if (error) {
    return (
      <main className="flex min-h-svh items-center justify-center px-6 text-center text-muted-foreground">
        {error instanceof ApiError && error.status === 404
          ? t("sharedChatGone")
          : error.message}
      </main>
    );
  }
  if (!shared) {
    return (
      <main className="flex min-h-svh items-center justify-center">
        <Loader2 className="size-5 animate-spin text-muted-foreground" />
      </main>
    );
  }
  return (
    <div className="flex min-h-svh flex-col">
      <header className="sticky top-0 z-10 border-border border-b bg-background">
        <div className="mx-auto flex h-13 w-full max-w-3xl items-center gap-2 px-4">
          <h1 className="min-w-0 truncate text-[15px]">{title}</h1>
          <div
            role="group"
            aria-label={title ?? undefined}
            className="ml-auto flex shrink-0 rounded-md border p-0.5 text-xs"
          >
            {[false, true].map((showSource) => (
              <button
                key={String(showSource)}
                type="button"
                aria-pressed={source === showSource}
                className={cn(
                  "rounded px-2 py-0.5",
                  source === showSource
                    ? "bg-muted font-medium"
                    : "text-muted-foreground",
                )}
                onClick={() => setSourceView(showSource)}
              >
                {t(showSource ? "artifactSource" : "filePreview")}
              </button>
            ))}
          </div>
        </div>
      </header>
      <main className="mx-auto w-full max-w-3xl flex-1 px-4 py-8">
        {source ? (
          <pre className="overflow-auto whitespace-pre-wrap text-sm">
            {shared.source}
          </pre>
        ) : (
          <OpenUiCanvas
            path={shared.path}
            source={shared.source}
            access={{
              kind: "shared",
              owner,
              link: linkId,
              path: shared.path,
              roots: shared.roots,
              mode: shared.mode,
            }}
          />
        )}
      </main>
      <footer className="flex flex-col items-center gap-3 px-6 pt-4 pb-10 text-center text-[13px] text-muted-foreground">
        <PimMark className="h-4" />
        {t("sharedChatFooter")}
      </footer>
    </div>
  );
}
