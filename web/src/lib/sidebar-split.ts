/**
 * How the sidebar shares its height between its open sections. The person's
 * choice is a weight for each section, kept in this browser: an open section
 * gets its weight's share of the height the open sections share, so the
 * choice keeps its proportion when the window's height changes.
 */
import { useSyncExternalStore } from "react";

/** The least height an open section keeps: its title row and about one row of its list. */
export const SECTION_MIN = 72;

const KEY = "pim-sidebar-weights";

/** The weight each section the person has sized was given, by section. */
export type Weights = Readonly<Record<string, number>>;

/** The weights in `raw` that a section can have, which are positive numbers; anything else is no choice at all. */
export function parseWeights(raw: string | null): Weights {
  try {
    const stored: unknown = JSON.parse(raw ?? "{}");
    if (typeof stored !== "object" || stored === null || Array.isArray(stored))
      return {};
    return Object.fromEntries(
      Object.entries(stored).filter(
        (entry): entry is [string, number] =>
          typeof entry[1] === "number" &&
          Number.isFinite(entry[1]) &&
          entry[1] > 0,
      ),
    );
  } catch {
    return {};
  }
}

/**
 * The weights of the open sections, in order, or null while the person has
 * sized none of them. An open section they haven't sized, such as one just
 * docked, is as heavy as the others are on average.
 */
export function resolveWeights(
  open: readonly string[],
  weights: Weights,
): number[] | null {
  const known = open.flatMap((id) => weights[id] ?? []);
  if (known.length === 0) return null;
  const mean = known.reduce((sum, weight) => sum + weight, 0) / known.length;
  return open.map((id) => weights[id] ?? mean);
}

/** The ratios the upper of two sections can have in `total` pixels so that neither is smaller than SECTION_MIN. Too short for two minimums, they halve it. */
export function ratioBounds(total: number): { min: number; max: number } {
  if (total < 2 * SECTION_MIN) return { min: 0.5, max: 0.5 };
  return { min: SECTION_MIN / total, max: 1 - SECTION_MIN / total };
}

/** A ratio kept within what `total` pixels allow, rounded to keep what is stored short. */
export function clampRatio(ratio: number, total: number): number {
  const { min, max } = ratioBounds(total);
  return Math.round(Math.min(max, Math.max(min, ratio)) * 10_000) / 10_000;
}

/** The upper section's ratio for a divider `offset` pixels below its top, in the `total` pixels the two share. */
export function ratioAt(offset: number, total: number): number {
  return total > 0 ? clampRatio(offset / total, total) : 0.5;
}

/**
 * `weights` with the sections at `upper` and `lower` giving the lower one
 * `lowerShare` of what the two weigh together, and every other section
 * keeping its proportion. They are scaled to add up to one, which keeps what
 * is stored short.
 */
export function resizePair(
  weights: readonly number[],
  upper: number,
  lower: number,
  lowerShare: number,
): number[] {
  const pair = (weights[upper] ?? 0) + (weights[lower] ?? 0);
  const next = weights.map((weight, index) =>
    index === upper
      ? pair * (1 - lowerShare)
      : index === lower
        ? pair * lowerShare
        : weight,
  );
  const total = next.reduce((sum, weight) => sum + weight, 0);
  return next.map((weight) => Math.round((weight / total) * 10_000) / 10_000);
}

const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

function readRaw() {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

/** The sizes the person chose for the sections, kept in this browser; null puts back the default sizes. */
export function useSplitWeights(): [Weights, (next: Weights | null) => void] {
  const raw = useSyncExternalStore(subscribe, readRaw, () => null);
  const set = (next: Weights | null) => {
    try {
      if (next === null) localStorage.removeItem(KEY);
      else localStorage.setItem(KEY, JSON.stringify(next));
    } catch {
      // Without storage nothing is kept.
    }
    for (const listener of listeners) listener();
  };
  return [parseWeights(raw), set];
}
