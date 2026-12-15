import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { useI18n } from "~/components/i18n";
import { Globe, Link2, X } from "~/components/icons";
import { Button } from "~/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import type { OpenUiShareMode } from "~/lib/pim-api";
import { pim } from "~/lib/pim-api";
import { openUiLinkQuery } from "~/lib/queries";
import { cn } from "~/lib/utils";

/** Copies a link, or shows it when the clipboard can't take it. */
function copyLink(url: string, done: string) {
  void navigator.clipboard.writeText(url).then(
    () => toast.success(done),
    () => toast(url),
  );
}

/**
 * A `.openui` file's public link: anyone with it can view the file and the
 * data beside it. The link is made view-only, or interactive when the owner
 * asks — interactive allows answering on the page itself, never sending a
 * turn or writing a file. Turning it off ends it.
 */
export function OpenUiLinkMenu({ path }: { path: string }) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const { data: link } = useQuery(openUiLinkQuery(path));
  const change = useMutation({
    mutationFn: (mode: OpenUiShareMode | null) =>
      mode === null
        ? pim.unshareOpenUi(path).then(() => null)
        : pim.shareOpenUi(path, mode),
    onSuccess: (made) => {
      if (!made) toast.success(t("chatLinkTurnedOff"));
      else copyLink(made.url, t("chatLinkCopied"));
    },
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: ["openui-link", path] }),
    onError: (failure) => toast.error(failure.message),
  });
  const label = t(link ? "openuiLinkOn" : "openuiShare");
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="size-8 shrink-0"
          aria-label={label}
          title={label}
          disabled={link === undefined}
        >
          <Globe className={cn("size-4.5", link && "text-link")} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-80">
        <DropdownMenuLabel className="font-normal text-muted-foreground text-xs leading-5">
          {t(link ? "openuiLinkShared" : "openuiShareHint")}
        </DropdownMenuLabel>
        {link ? (
          <>
            <DropdownMenuItem
              onSelect={() => copyLink(link.url, t("chatLinkCopied"))}
            >
              <Link2 />
              {t("copyLink")}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={change.isPending || link.mode === "interactive"}
              onSelect={() => change.mutate("interactive")}
            >
              <Globe />
              {t("openuiShareInteractive")}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={change.isPending || link.mode === "view"}
              onSelect={() => change.mutate("view")}
            >
              <Globe />
              {t("openuiShareView")}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={change.isPending}
              onSelect={() => change.mutate(null)}
            >
              <X />
              {t("chatLinkTurnOff")}
            </DropdownMenuItem>
          </>
        ) : (
          <>
            <DropdownMenuItem
              disabled={change.isPending}
              onSelect={() => change.mutate("view")}
            >
              <Globe />
              {t("openuiShareView")}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={change.isPending}
              onSelect={() => change.mutate("interactive")}
            >
              <Globe />
              {t("openuiShareInteractive")}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
