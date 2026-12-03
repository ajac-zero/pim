import { useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { BrowserDialog } from "~/components/chat/browser-dialog";
import { useI18n } from "~/components/i18n";
import { AppWindow } from "~/components/icons";
import { Action } from "~/components/ui/actions";
import { floatingButtonClass } from "~/components/ui/conversation";
import { browserQuery } from "~/lib/queries";
import { cn } from "~/lib/utils";

/** How often the chat looks at its browser while it works, for a window that opened or a page that changed. */
const BROWSER_REFRESH_MS = 4_000;

/** A live button, which fades in when it first has something to open, as the scroll to bottom button does. */
const liveButton = (visible: boolean) =>
  cn(
    floatingButtonClass(visible),
    "relative animate-in bg-background fade-in text-muted-foreground hover:text-foreground [&_svg]:size-4",
  );

/**
 * What the chat's agents are using on the person's computer, as buttons
 * floating over the thread in the row of the scroll to bottom button, at the composer's right corner, each its icon alone
 * (what it shows is its tooltip): the chat's browser window while it's open.
 * It opens over the page, as the Computer dialog does, to watch or take over.
 */
export function LiveButtons({
  sessionId,
  working,
}: {
  sessionId: string;
  /** Whether the chat's agents are working now, when either may change. */
  working: boolean;
}) {
  const { t } = useI18n();
  const [shown, setShown] = useState(false);
  const { data: browser } = useQuery({
    ...browserQuery(sessionId),
    refetchInterval: working ? BROWSER_REFRESH_MS : false,
  });
  // The last page stays while its button fades out.
  const lastPage = useRef(browser?.page);
  if (browser?.page) lastPage.current = browser.page;
  const page = browser?.page;
  const shownPage = lastPage.current;
  const title = shownPage ? shownPage.title || hostOf(shownPage.url) : "";
  return (
    // Floats over the thread above the composer's right corner, in the row of
    // the scroll to bottom button, so it doesn't make the composer taller.
    <div className="pointer-events-none absolute bottom-full right-3 mb-2 flex">
      {shownPage && (
        <Action
          tooltip={t("openBrowser", { title })}
          className={liveButton(!!page)}
          variant="outline"
          aria-hidden={!page}
          tabIndex={page ? 0 : -1}
          onClick={() => setShown(true)}
        >
          <AppWindow />
        </Action>
      )}
      <BrowserDialog session={sessionId} open={shown} onOpenChange={setShown} />
    </div>
  );
}

/** Where a page is from, as a person reads it. */
function hostOf(url: string): string {
  if (url.startsWith("data:")) return "HTML";
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}
