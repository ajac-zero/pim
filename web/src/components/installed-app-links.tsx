import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Package } from "~/components/icons";
import { SIDEBAR_TOOLTIP_CLASS } from "~/components/sidebar-panels";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "~/components/ui/tooltip";

/** Installed apps stay reachable independently of legacy content galleries. */
export function InstalledAppLinks({
  showTitles = false,
  onOpen,
}: {
  showTitles?: boolean;
  onOpen?: () => void;
}) {
  const {
    data: apps,
    isError,
    refetch,
  } = useQuery({
    queryKey: ["computer-apps"],
    queryFn: async () => {
      const response = await fetch("/api/computer-apps");
      if (!response.ok) throw new Error("Computer apps unavailable");
      return response.json() as Promise<{ id: string; title: string }[]>;
    },
    refetchInterval: 30_000,
  });
  if (isError) {
    return (
      <button
        type="button"
        className="px-1 text-muted-foreground text-xs"
        onClick={() => void refetch()}
        title="Retry loading installed computer apps"
      >
        Computer apps unavailable
      </button>
    );
  }
  return apps?.map((app) => (
    <Tooltip key={app.id}>
      <TooltipTrigger asChild>
        <Link
          to="/computer-apps/$appId"
          params={{ appId: app.id }}
          search={{ document: undefined }}
          target={`computer-app-${app.id}`}
          rel="noopener noreferrer"
          onClick={onOpen}
          aria-label={app.title}
          className={
            showTitles
              ? "flex items-center gap-3 rounded-xl px-3 py-2 text-sm hover:bg-sidebar-accent"
              : "flex size-10 shrink-0 items-center justify-center rounded-xl text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-foreground"
          }
        >
          <Package className="size-4.5 shrink-0" />
          {showTitles && <span className="truncate">{app.title}</span>}
        </Link>
      </TooltipTrigger>
      <TooltipContent side="right" className={SIDEBAR_TOOLTIP_CLASS}>
        {app.title}
      </TooltipContent>
    </Tooltip>
  ));
}
