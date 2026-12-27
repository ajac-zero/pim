import { useI18n } from "~/components/i18n";
import { Button } from "~/components/ui/button";

/** A list that didn't load: why, and a way to ask again. */
export function LoadFailed({
  error,
  onRetry,
}: {
  error: Error;
  onRetry: () => void;
}) {
  const { t } = useI18n();
  return (
    <div role="alert" className="space-y-2 py-4 text-sm">
      <p>{t("loadFailed")}</p>
      <p className="text-muted-foreground text-xs">{error.message}</p>
      <Button variant="secondary" size="sm" onClick={onRetry}>
        {t("tryAgain")}
      </Button>
    </div>
  );
}
