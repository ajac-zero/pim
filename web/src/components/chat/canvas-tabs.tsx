import { useQuery } from "@tanstack/react-query";
import { Terminal } from "~/components/icons";
import {
  isCodemodeReplTab,
  isFilePath,
  parseCodemodeTab,
  parseComputerAppTab,
} from "~/lib/canvas";
import { baseName } from "~/lib/files";
import { artifactQuery, computerAppsQuery } from "~/lib/queries";
import { cn } from "~/lib/utils";

function TabName({ tab }: { tab: string }) {
  const repl = isCodemodeReplTab(tab);
  const computerApp = parseComputerAppTab(tab);
  const codemode = parseCodemodeTab(tab);
  const { data } = useQuery({
    ...artifactQuery(tab),
    enabled: !repl && !isFilePath(tab) && !computerApp && !codemode,
  });
  const { data: apps } = useQuery({
    ...computerAppsQuery(),
    enabled: !!computerApp,
  });
  if (repl) return "REPL";
  if (codemode) return "Codemode";
  if (computerApp) {
    const title = apps?.find((app) => app.id === computerApp.appId)?.title;
    return `${title ?? "…"}${computerApp.document ? ` · ${baseName(computerApp.document)}` : ""}`;
  }
  return isFilePath(tab) ? baseName(tab) : (data?.title ?? "…");
}

/** The files and apps open in the canvas together, as tabs that take the place of a title. */
export function CanvasTabs({
  tabs,
  active,
  onSelect,
}: {
  tabs: string[];
  active: string;
  onSelect: (tab: string) => void;
}) {
  return (
    <div
      role="tablist"
      className="flex min-w-0 flex-1 overflow-x-auto scrollbar-thin"
    >
      {tabs.map((tab) => (
        <button
          key={tab}
          type="button"
          role="tab"
          aria-selected={tab === active}
          title={
            isFilePath(tab)
              ? tab
              : (parseComputerAppTab(tab)?.document ?? undefined)
          }
          onClick={() => onSelect(tab)}
          className={cn(
            "inline-flex h-12 max-w-48 shrink-0 items-center gap-1.5 truncate border-b-2 px-3 pt-0.5 text-sm",
            tab === active
              ? "border-foreground font-medium"
              : "border-transparent text-muted-foreground hover:text-foreground",
          )}
        >
          {isCodemodeReplTab(tab) && (
            <Terminal className="size-3.5 shrink-0" aria-hidden />
          )}
          <span className="truncate">
            <TabName tab={tab} />
          </span>
        </button>
      ))}
    </div>
  );
}
