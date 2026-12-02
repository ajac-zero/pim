import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import { Markdown } from "~/components/chat/markdown-lazy";
import { useI18n } from "~/components/i18n";
import {
  ArrowLeft,
  Code,
  Download,
  Eye,
  MessageCircle,
  X,
} from "~/components/icons";
import { Button } from "~/components/ui/button";
import { CodeBlock } from "~/components/ui/code-block";
import { type ArtifactDetail, artifactDownloadUrl, pim } from "~/lib/pim-api";
import { artifactVersionQuery } from "~/lib/queries";
import { newChatSearch } from "~/lib/start-chat";

type MigrationApp = {
  id: string;
  title: string;
  documentRoot: string | null;
  grants: string[];
};

/** Legacy notes stay readable until verified file cutover. They have no editor or live socket. */
export function LegacyNoteView({
  artifact,
  version,
  onVersion,
  onClose,
  tabs,
}: {
  artifact: ArtifactDetail;
  version: number;
  onVersion: (version: number) => void;
  onClose?: () => void;
  tabs?: ReactNode;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [source, setSource] = useState(false);
  const [target, setTarget] = useState("");
  const document = useQuery(artifactVersionQuery(artifact.id, version));
  const apps = useQuery({
    queryKey: ["computer-apps"],
    enabled: !artifact.computerApp,
    queryFn: async () => {
      const response = await fetch("/api/computer-apps");
      if (!response.ok)
        throw new Error(
          "Connect your computer to choose the installed Notes app.",
        );
      return response.json() as Promise<MigrationApp[]>;
    },
  });
  const ready =
    apps.data?.filter(
      (app) =>
        app.documentRoot === "/workspace/notes" &&
        app.grants?.includes("files:read") &&
        app.grants.includes("files:write"),
    ) ?? [];
  const migrate = useMutation({
    mutationFn: () => pim.migrateLegacyNote(artifact.id, target),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ["artifacts", artifact.id],
      });
      onVersion(artifact.version);
    },
  });
  const versions = [
    ...new Set([
      artifact.version,
      ...artifact.history.map((entry) => entry.version),
    ]),
  ];
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex h-13 shrink-0 items-center gap-2 border-b px-4">
        {!onClose && (
          <Button asChild size="icon" variant="ghost">
            <Link to="/artifacts" aria-label={t("allArtifacts")}>
              <ArrowLeft className="size-4" />
            </Link>
          </Button>
        )}
        {tabs ?? (
          <h1 className="min-w-0 flex-1 truncate font-semibold">
            {artifact.title}
          </h1>
        )}
        <label className="sr-only" htmlFor={`legacy-version-${artifact.id}`}>
          Retained version
        </label>
        <select
          id={`legacy-version-${artifact.id}`}
          value={version}
          onChange={(event) => onVersion(Number(event.target.value))}
          className="h-8 rounded-full border bg-background px-3 text-sm"
        >
          {!versions.includes(version) && (
            <option value={version}>Version {version}</option>
          )}
          {versions.map((value) => (
            <option key={value} value={value}>
              Version {value}
              {value === artifact.version ? " · latest" : ""}
            </option>
          ))}
        </select>
        <Button size="sm" variant="outline" onClick={() => setSource(!source)}>
          {source ? <Eye className="size-4" /> : <Code className="size-4" />}
          {source ? t("artifactPreview") : t("artifactSource")}
        </Button>
        <Button asChild size="sm" variant="outline">
          <a href={artifactDownloadUrl(artifact.id, version)} download>
            <Download className="size-4" />
            {t("download")}
          </a>
        </Button>
        {!onClose && (
          <Button asChild size="sm" variant="outline">
            <Link
              to="."
              search={newChatSearch(undefined, `/artifacts/${artifact.id}\n\n`)}
              aria-label={t("chatWithAgent")}
            >
              <MessageCircle className="size-4" />
              {t("chatWithAgent")}
            </Link>
          </Button>
        )}
        {onClose && (
          <Button
            size="icon"
            variant="ghost"
            aria-label={t("close")}
            onClick={onClose}
          >
            <X className="size-4" />
          </Button>
        )}
      </header>
      <section
        className="space-y-2 border-b px-4 py-3 text-sm"
        aria-label="Legacy note migration"
      >
        <p className="font-medium">Read-only legacy note</p>
        <a
          className="underline"
          href={`/api/notes/${encodeURIComponent(artifact.id)}/export`}
          download
        >
          Download recovery archive
        </a>
        <p>
          Computer-file migration moves note text and retained history only.
          Attachments are not copied; originals remain in Pim. Old attachment
          links may not work in Notes. The recovery download includes retained
          attachments.
        </p>
        {artifact.computerApp ? (
          <p>
            This retained version stays available here.{" "}
            <a className="underline" href={artifact.computerApp.link}>
              Open the migrated document in Notes.
            </a>
          </p>
        ) : (
          <>
            <p>
              Migrate this note to computer files to edit it in Notes. Its
              latest text and retained versions remain readable here. Migration
              preserves the source and activates the new document only after
              verifying its files.
            </p>
            {ready.length > 0 ? (
              <div className="flex flex-wrap items-center gap-2">
                <label htmlFor={`legacy-target-${artifact.id}`}>
                  Installed Notes app
                </label>
                <select
                  id={`legacy-target-${artifact.id}`}
                  value={target}
                  disabled={migrate.isPending}
                  onChange={(event) => setTarget(event.target.value)}
                  className="h-8 rounded-full border bg-background px-3"
                >
                  <option value="">Choose an app</option>
                  {ready.map((app) => (
                    <option key={app.id} value={app.id}>
                      {app.title}
                    </option>
                  ))}
                </select>
                <Button
                  size="sm"
                  disabled={!target || migrate.isPending}
                  onClick={() => migrate.mutate()}
                >
                  {migrate.isPending
                    ? "Verifying computer files…"
                    : "Migrate to computer files"}
                </Button>
              </div>
            ) : (
              <p className="text-muted-foreground">
                {apps.error?.message ??
                  "Install Notes on your computer, open it with document root /workspace/notes, and grant its requested read and write access to enable migration."}
              </p>
            )}
            {migrate.error && (
              <p role="alert">
                {migrate.error.message} The legacy source is retained. Check the
                computer connection and app access before retrying.
              </p>
            )}
          </>
        )}
      </section>
      <div className="min-h-0 flex-1 overflow-auto p-4 scrollbar-thin">
        {document.error ? (
          <div className="space-y-3">
            <p role="alert">{document.error.message}</p>
            {version !== artifact.version && (
              <Button
                variant="outline"
                onClick={() => onVersion(artifact.version)}
              >
                Open latest version
              </Button>
            )}
          </div>
        ) : document.data ? (
          source ? (
            <CodeBlock code={document.data.content ?? ""} language="markdown" />
          ) : (
            <Markdown text={document.data.content ?? ""} untrusted />
          )
        ) : (
          <p>{t("loading")}</p>
        )}
      </div>
    </div>
  );
}
