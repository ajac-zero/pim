import {
  type CSSProperties,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useI18n } from "~/components/i18n";
import { ResizeHandle } from "~/components/ui/resize-handle";
import {
  clampRatio,
  ratioAt,
  ratioBounds,
  resizePair,
  resolveWeights,
  SECTION_MIN,
  useSplitWeights,
} from "~/lib/sidebar-split";

export type SplitSection = {
  id: string;
  title: string;
  open: boolean;
  node: ReactNode;
};

/**
 * The sidebar's sections, one above the other in the order the person chose,
 * sharing the height between them. A collapsed section shrinks to its title
 * row and the open ones take what it leaves, so collapsed sections stack at
 * the top. Between two open sections is a handle the person drags to choose
 * how much each gets; the choice is a weight per section kept in this
 * browser. Until they choose, every open section but the last is as tall as
 * its content, up to 40%, and the last takes the rest. Each section scrolls
 * on its own, and a section keeps its place in the tree when the order
 * changes, so what is running in one is not lost.
 */
export function SidebarSplit({ sections }: { sections: SplitSection[] }) {
  const { t } = useI18n();
  const wrap = useRef<HTMLDivElement>(null);
  const boxes = useRef(new Map<string, HTMLDivElement>());
  const [stored, setStored] = useSplitWeights();
  // The pixels each section has now, for sections the person hasn't sized.
  const [heights, setHeights] = useState<Record<string, number>>({});
  const layout = sections.map((section) => section.id).join();
  // biome-ignore lint/correctness/useExhaustiveDependencies: the sections observed are the ones `layout` names.
  useLayoutEffect(() => {
    const measure = () => {
      const next = Object.fromEntries(
        [...boxes.current].map(([id, box]) => [
          id,
          box.getBoundingClientRect().height,
        ]),
      );
      setHeights((now) =>
        JSON.stringify(now) === JSON.stringify(next) ? now : next,
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    if (wrap.current) observer.observe(wrap.current);
    for (const box of boxes.current.values()) observer.observe(box);
    return () => observer.disconnect();
  }, [layout]);

  const open = sections.filter((section) => section.open);
  const openIds = open.map((section) => section.id);
  // Sizing means something only where two sections share the height.
  const chosen = open.length >= 2 ? resolveWeights(openIds, stored) : null;
  const current = chosen ?? openIds.map((id) => heights[id] ?? 0);

  const styleOf = (section: SplitSection): CSSProperties => {
    const index = openIds.indexOf(section.id);
    if (!section.open) return { flex: "none" };
    if (open.length === 1) return { flex: "1 1 0%" };
    if (chosen) {
      return { flex: `${chosen[index]} 1 0%`, minHeight: SECTION_MIN };
    }
    return index === open.length - 1
      ? { flex: "1 1 0%", minHeight: SECTION_MIN }
      : { flex: "0 1 auto", maxHeight: "40%" };
  };

  /** The handle on the top of the open section at `index`, which sizes it against the open section above. */
  const handle = (index: number) => {
    const upper = open[index - 1];
    const lower = open[index];
    if (!upper || !lower) return null;
    const upperHeight = heights[upper.id] ?? 0;
    const lowerHeight = heights[lower.id] ?? 0;
    const total = upperHeight + lowerHeight;
    const weights = (current[index - 1] ?? 0) + (current[index] ?? 0);
    const lowerShare = weights > 0 ? (current[index] ?? 0) / weights : 0.5;
    const { min, max } = ratioBounds(total);
    return (
      <ResizeHandle
        label={t("resizeSections", { above: upper.title, below: lower.title })}
        edge="top"
        value={(1 - clampRatio(1 - lowerShare, total)) * 100}
        min={(1 - max) * 100}
        max={(1 - min) * 100}
        step={4}
        onChange={(percent) => {
          const next = resizePair(
            current,
            index - 1,
            index,
            1 - clampRatio(1 - percent / 100, total),
          );
          setStored({
            ...stored,
            ...Object.fromEntries(openIds.map((id, i) => [id, next[i] ?? 0])),
          });
        }}
        onReset={() => setStored(null)}
        fromPointer={(y) => {
          const above = boxes.current.get(upper.id)?.getBoundingClientRect();
          const below = boxes.current.get(lower.id)?.getBoundingClientRect();
          if (!above || !below) return (1 - lowerShare) * 100;
          // Collapsed sections between the two keep their height, which the divider's position includes.
          const between = below.top - (above.top + above.height);
          return (
            (1 -
              ratioAt(y - above.top - between, above.height + below.height)) *
            100
          );
        }}
      />
    );
  };

  return (
    <div ref={wrap} className="flex min-h-0 flex-1 flex-col">
      {sections.map((section, position) => (
        <div
          key={section.id}
          data-section={section.id}
          ref={(box) => {
            if (box) boxes.current.set(section.id, box);
            else boxes.current.delete(section.id);
          }}
          style={styleOf(section)}
          className={
            position === 0
              ? "relative flex min-h-0 flex-col"
              : "relative flex min-h-0 flex-col border-sidebar-border border-t"
          }
        >
          {/* Nothing to resize while a section is collapsed, or has no open section above it. */}
          {section.open && handle(openIds.indexOf(section.id))}
          {section.node}
        </div>
      ))}
    </div>
  );
}
