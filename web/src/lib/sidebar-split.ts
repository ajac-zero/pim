/**
 * How the sidebar shares its height between Folders and Chats when both are
 * open. The person's choice is the share Folders has, a ratio, so it keeps
 * its proportion when the window's height changes.
 */

/** The least height an open section keeps: its title row and about one row of its list. */
export const SECTION_MIN = 72;

/** Folders' share while the person hasn't chosen one and its list is measured at zero. */
export const DEFAULT_RATIO = 0.4;

/** A stored ratio, or null when it isn't one a split can have. */
export function validRatio(value: number): number | null {
  return Number.isFinite(value) && value > 0 && value < 1 ? value : null;
}

/**
 * The ratios Folders can have in `total` pixels so that neither section is
 * smaller than SECTION_MIN. Too short to give each its minimum, they halve it.
 */
export function ratioBounds(total: number): { min: number; max: number } {
  if (total < 2 * SECTION_MIN) return { min: 0.5, max: 0.5 };
  return { min: SECTION_MIN / total, max: 1 - SECTION_MIN / total };
}

/** A ratio kept within what `total` pixels allow, rounded to keep what is stored short. */
export function clampRatio(ratio: number, total: number): number {
  const { min, max } = ratioBounds(total);
  return Math.round(Math.min(max, Math.max(min, ratio)) * 10_000) / 10_000;
}

/** The ratio for a divider `offset` pixels below the top of the `total` pixels the sections share. */
export function ratioAt(offset: number, total: number): number {
  return total > 0 ? clampRatio(offset / total, total) : DEFAULT_RATIO;
}
