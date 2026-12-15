import { Renderer } from "@openuidev/react-lang";
import {
  compile,
  createOpenUiParser,
  httpUrlOf,
  type OpenUiComponentManifest,
  openUiShouldReload,
  shareModeAllows,
  type UiState,
} from "@pim/ui-lang";
import { useEffect, useMemo, useRef, useState } from "react";
import { Markdown } from "~/components/chat/markdown-lazy";
import {
  buildOpenUiLibrary,
  type CustomComponentRegistration,
  PimUi,
} from "~/components/chat/ui-library";
import { useI18n } from "~/components/i18n";
import {
  discoverOpenUiComponents,
  type OpenUiFileAccess,
  type OpenUiFileOps,
  ownerComponentAssetBase,
  sharedComponentAssetBase,
  workspaceToolProvider,
} from "~/lib/openui";
import { pimClient } from "~/lib/pim-client";

/**
 * A `.openui` file drawn live in the canvas: OpenUI Lang rendered with Pim's
 * library (plus any registered custom components), its `Query`/`Mutation`
 * tools reading and writing workspace files, and a live watch on the file
 * and every file it queried, so an agent's or another viewer's edit redraws
 * every open canvas without a refresh. `$state` stays local to this viewer.
 * `@ToAssistant` goes to the chat beside the canvas (`onAssistant`), and is
 * never offered to an anonymous share viewer: a share's mode gates it, and
 * the tool provider refuses its writes, before anything runs.
 */
export function OpenUiCanvas({
  path,
  source,
  access,
  manifests,
  ops,
  onAssistant,
}: {
  /** The `.openui` file's workspace path. */
  path: string;
  /** Its source now, as the file session (or the share) has it. */
  source: string;
  /** How this canvas reaches files, and for a share, what its viewers may do. */
  access: OpenUiFileAccess;
  /** Registered custom components to draw; discovered from `/workspace/components` when omitted. */
  manifests?: OpenUiComponentManifest[];
  /** The owner's file operations; Pim's file APIs when omitted. */
  ops?: OpenUiFileOps;
  /** Sends a `@ToAssistant` turn to the chat beside this canvas. Without one, such actions do nothing. */
  onAssistant?: (text: string) => Promise<void> | void;
}) {
  const { t } = useI18n();
  const [discovered, setDiscovered] = useState<
    OpenUiComponentManifest[] | null
  >(null);
  const [tick, setTick] = useState(0);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const keptState = useRef<Record<string, unknown>>({});
  const watched = useRef(new Set<string>());
  const stops = useRef<(() => void)[]>([]);
  const firstSource = useRef(source);

  const isShared = access.kind === "shared";
  const mode = isShared ? access.mode : "owner";
  const interactive = mode === "owner" || shareModeAllows(mode, "state");

  useEffect(() => {
    if (manifests !== undefined || isShared) return;
    let live = true;
    void discoverOpenUiComponents().then((found) => {
      if (live) setDiscovered(found);
    });
    return () => {
      live = false;
    };
  }, [manifests, isShared]);

  const registrations: CustomComponentRegistration[] = useMemo(() => {
    const all = manifests ?? discovered ?? [];
    return all.map((manifest) => ({
      manifest,
      assetBase:
        access.kind === "shared"
          ? sharedComponentAssetBase(access.owner, access.link, manifest.name)
          : ownerComponentAssetBase(manifest.name),
    }));
  }, [access, discovered, manifests]);

  const library = useMemo(
    () => buildOpenUiLibrary(registrations),
    [registrations],
  );
  const program = useMemo(() => compile(source), [source]);
  const root = useMemo(() => {
    try {
      return createOpenUiParser(registrations.map((r) => r.manifest)).parse(
        source,
      ).root;
    } catch {
      return null;
    }
  }, [registrations, source]);

  const provider = useMemo(() => {
    const built = workspaceToolProvider(access, ops, (queried) => {
      if (access.kind !== "owner" || watched.current.has(queried)) return;
      watched.current.add(queried);
      stops.current.push(
        pimClient.watchFile(queried, () => {
          if (openUiShouldReload(path, built.queriedPaths(), queried))
            setTick((value) => value + 1);
        }),
      );
    });
    return built;
  }, [access, ops, path]);

  // The file itself changing elsewhere redraws its queries too, through the session's text.
  useEffect(() => {
    if (source !== firstSource.current) setTick((value) => value + 1);
    firstSource.current = source;
  }, [source]);

  useEffect(() => {
    const held = stops.current;
    return () => {
      for (const stop of held) stop();
      watched.current.clear();
    };
  }, []);

  const onAction = (event: {
    type: string;
    params?: Record<string, unknown>;
    humanFriendlyMessage?: string;
  }) => {
    if (mode === "view") return;
    if (event.type === "continue_conversation") {
      if (mode !== "owner" || onAssistant === undefined) return;
      const text = event.humanFriendlyMessage ?? "";
      if (text === "") return;
      const context = event.params?.context;
      const turn =
        context === undefined
          ? text
          : `${text}\n\n${typeof context === "string" ? context : JSON.stringify(context)}`;
      setBusy(true);
      void Promise.resolve(onAssistant(turn))
        .then(() => setProblem(null))
        .catch(() => setProblem(t("uiSendFailed")))
        .finally(() => setBusy(false));
      return;
    }
    if (event.type === "open_url") {
      const url = httpUrlOf(String(event.params?.url ?? ""));
      if (url !== null && window.confirm(t("uiOpenUrlConfirm", { url })))
        window.open(url, "_blank", "noopener,noreferrer");
      return;
    }
    if (event.type === "Copy") {
      void navigator.clipboard
        ?.writeText(String(event.params?.text ?? ""))
        .catch(() => {});
    }
  };

  const [submittedForms, setSubmittedForms] = useState<UiState["submitted"]>(
    {},
  );

  if (root === null) {
    return (
      <div className="min-w-0">
        {program.fallbackMarkdown.trim() !== "" && (
          <Markdown text={program.fallbackMarkdown} untrusted />
        )}
        <p className="mt-1 text-[13px] text-muted-foreground">
          {t("uiFallbackNote")}
        </p>
        {program.fallbackMarkdown.trim() === "" && (
          <pre className="overflow-auto whitespace-pre-wrap text-sm">
            {source}
          </pre>
        )}
      </div>
    );
  }

  return (
    <div className="min-w-0">
      <PimUi.Provider
        value={{
          settled: interactive,
          busy,
          program,
          submittedForms,
          submitForm: (formId, values, graded) => {
            setSubmittedForms((held) => ({
              ...held,
              [formId]: { values, graded },
            }));
          },
          formSettled: () => {},
          reportValue: () => {},
        }}
      >
        <Renderer
          key={tick}
          response={source}
          library={library}
          toolProvider={{
            workspace_read: provider.workspace_read,
            workspace_write: provider.workspace_write,
            workspace_list: provider.workspace_list,
          }}
          initialState={keptState.current}
          onAction={onAction}
          onStateUpdate={(state) => {
            keptState.current = state;
          }}
          onError={(errors) => {
            setProblem(errors[0]?.message ?? null);
          }}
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
