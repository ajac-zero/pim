import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useI18n } from "~/components/i18n";
import {
  cacheWarmth,
  coldMissCost,
  compactWouldSave,
  SHOWN_COLD_COST,
} from "~/lib/cache-warmth";
import type { SessionContext } from "~/lib/pim-api";
import { sessionContextQuery, sessionsQuery } from "~/lib/queries";

/** How often the estimate is worked out again; the cache's minutes are what it follows. */
const TICK_MS = 15_000;

export type CacheStatus = {
  state: "warm" | "cooling" | "cold";
  likely: boolean;
  /** What re-reading the context would cost; null when unknown. */
  cost: number | null;
  /** Compacting before the next message would save money. */
  compactSaves: boolean;
};

/** The estimate for a chat's context, as of `now`; null before the chat's model has answered. */
export function cacheStatus(
  context: NonNullable<SessionContext["context"]>,
  now: number,
): CacheStatus | null {
  if (!context.lastCallAt) return null;
  const { state, likely } = cacheWarmth(
    context.provider,
    context.model,
    now - Date.parse(context.lastCallAt),
  );
  const cost = coldMissCost(context.tokens, context.inputPricePerM);
  return {
    state,
    likely,
    cost,
    compactSaves: compactWouldSave(state, context.tokens, cost),
  };
}

/** The chat's cache status, kept current as the minutes pass; null in a visit, before an answer, or while the context is not known. */
export function useCacheStatus(sessionId: string): CacheStatus | null {
  const { data: sessions } = useQuery(sessionsQuery());
  const session = sessions?.find((candidate) => candidate.id === sessionId);
  const tokens = session?.contextTokens;
  const { data: context } = useQuery({
    ...sessionContextQuery(sessionId, tokens),
    enabled: tokens !== undefined && !session?.visit,
  });
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, []);
  if (!context || session?.visit) return null;
  return cacheStatus(context, now);
}

export function useMoney() {
  const { formatNumber } = useI18n();
  return (value: number) =>
    formatNumber(value, {
      style: "currency",
      currency: "USD",
      maximumFractionDigits: value < 1 ? 3 : 2,
    });
}

/** "Warm", or "Cold · ~$1.35 to re-warm" once re-warming costs enough to say. */
export function CacheWarmthLine({ status }: { status: CacheStatus }) {
  const { t } = useI18n();
  const money = useMoney();
  const label = t(
    status.state === "cooling"
      ? "cacheCooling"
      : status.state === "warm"
        ? status.likely
          ? "cacheLikelyWarm"
          : "cacheWarm"
        : status.likely
          ? "cacheLikelyCold"
          : "cacheCold",
  );
  const rewarm =
    status.state === "cold" &&
    status.cost !== null &&
    status.cost >= SHOWN_COLD_COST;
  return (
    <>
      {rewarm
        ? t("cacheColdCost", { state: label, amount: money(status.cost ?? 0) })
        : label}
      {status.compactSaves && ` ${t("cacheCompactHint")}`}
    </>
  );
}
