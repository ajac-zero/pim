import { THINKING_LEVELS, type ThinkingLevel } from "@pim/shared/thinking";
import { useId } from "react";

// The centerline of the Slab Brain icon (`Brain` in web/scripts/slab-symbols.mjs)
// and its midline, drawn flat here so the fill can rise inside it.
const BRAIN =
  "M 12 5 C 10.6 2.1 6.4 3 6.2 6 C 3.3 6.1 2.2 9.1 3.9 11 C 1.9 13.3 3.6 16.2 6 16.3 C 6.3 19.7 10.6 20 12 17.6 C 13.4 20 17.7 19.7 18 16.3 C 20.4 16.2 22.1 13.3 20.1 11 C 21.8 9.1 20.7 6.1 17.8 6 C 17.6 3 13.4 2.1 12 5 Z";
const MIDLINE = "M 12 5 V 17.6";

// The brain's outline spans y 2 to 20.1. The fill rises from just under the
// bottom to just over the top, so the lowest level is empty and the highest full.
const BOTTOM = 20.5;
const TOP = 1.5;
// The brain is narrow at its base, so the first level above empty starts higher
// than an equal step, to look different from empty; the rest rise evenly to full.
const FIRST = 0.25;

function filled(level: ThinkingLevel) {
  const step = THINKING_LEVELS.indexOf(level);
  if (step === 0) return 0;
  return FIRST + ((1 - FIRST) * (step - 1)) / (THINKING_LEVELS.length - 2);
}

/**
 * A brain outline that fills from the bottom like a meter: empty at `off`, full
 * at `max`, and between in steps of the seven levels, so a level looks the
 * same whichever model offers it. It is decorative; name the level where it
 * is shown. Size it as the model logos beside it, with a `size-*` class.
 */
export function ThinkingMeter({
  level,
  className,
}: {
  level: ThinkingLevel;
  className?: string;
}) {
  const id = useId().replaceAll(":", "");
  const top = BOTTOM - filled(level) * (BOTTOM - TOP);
  return (
    <svg
      viewBox="1 0 22 22"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.85}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-thinking-level={level}
      className={className}
    >
      <defs>
        {/* The fill, with the midline left open in it. */}
        <mask id={`${id}-fill`}>
          <rect
            x="0"
            y={top}
            width="24"
            height="24"
            fill="white"
            stroke="none"
          />
          <path d={MIDLINE} stroke="black" />
        </mask>
        <clipPath id={`${id}-empty`}>
          <rect x="0" y="0" width="24" height={top} />
        </clipPath>
      </defs>
      <path
        d={BRAIN}
        fill="currentColor"
        stroke="none"
        mask={`url(#${id}-fill)`}
      />
      <path d={BRAIN} />
      <path d={MIDLINE} clipPath={`url(#${id}-empty)`} />
    </svg>
  );
}
