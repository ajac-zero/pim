import {
  type CSSProperties,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useI18n } from "~/components/i18n";
import { ResizeHandle, useStoredSize } from "~/components/ui/resize-handle";
import {
  clampRatio,
  DEFAULT_RATIO,
  ratioAt,
  ratioBounds,
  SECTION_MIN,
  validRatio,
} from "~/lib/sidebar-split";

/**
 * The sidebar's two lists, one above the other, sharing the height between
 * them; the person chooses which is on top. A collapsed list shrinks to its
 * title row and the other takes what it leaves, so two collapsed lists stack
 * at the top. With both open, the line between them is a handle the person
 * drags to choose how much each gets; the choice is a ratio of the height
 * kept in this browser. Until they choose, the top list is as tall as its
 * content, up to 40%, and the bottom takes the rest. Each list scrolls on its
 * own.
 */
export function SidebarSplit({
  topOpen,
  bottomOpen,
  top,
  bottom,
}: {
  topOpen: boolean;
  bottomOpen: boolean;
  top: ReactNode;
  bottom: ReactNode;
}) {
  const { t } = useI18n();
  const wrap = useRef<HTMLDivElement>(null);
  const topBox = useRef<HTMLDivElement>(null);
  const [stored, setStored] = useStoredSize("pim-sidebar-split", Number.NaN);
  const saved = validRatio(stored);
  // The pixels the two sections share and the top one has now, for an unchosen split.
  const [box, setBox] = useState({ total: 0, top: 0 });
  useLayoutEffect(() => {
    const measure = () =>
      setBox({
        total: wrap.current?.getBoundingClientRect().height ?? 0,
        top: topBox.current?.getBoundingClientRect().height ?? 0,
      });
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    if (wrap.current) observer.observe(wrap.current);
    if (topBox.current) observer.observe(topBox.current);
    return () => observer.disconnect();
  }, []);

  const ratio = clampRatio(
    saved ??
      (box.top > 0 && box.total > 0 ? box.top / box.total : DEFAULT_RATIO),
    box.total,
  );
  const { min, max } = ratioBounds(box.total);
  // The handle sizes the bottom list, the one it sits on, as a percentage.
  const bottomPercent = (1 - ratio) * 100;

  const topStyle: CSSProperties = !topOpen
    ? { flex: "none" }
    : !bottomOpen
      ? { flex: "1 1 0%" }
      : saved === null
        ? { flex: "0 1 auto", maxHeight: "40%" }
        : { flex: `${saved} 1 0%`, minHeight: SECTION_MIN };
  const bottomStyle: CSSProperties = !bottomOpen
    ? { flex: "none" }
    : !topOpen || saved === null
      ? { flex: "1 1 0%" }
      : { flex: `${1 - saved} 1 0%`, minHeight: SECTION_MIN };

  return (
    <div ref={wrap} className="flex min-h-0 flex-1 flex-col">
      <div ref={topBox} style={topStyle} className="flex min-h-0 flex-col">
        {top}
      </div>
      <div
        style={bottomStyle}
        className="relative flex min-h-0 flex-col border-sidebar-border border-t"
      >
        {/* Nothing to resize while either list is collapsed. */}
        {topOpen && bottomOpen && (
          <ResizeHandle
            label={t("resizeChatsList")}
            edge="top"
            value={bottomPercent}
            min={(1 - max) * 100}
            max={(1 - min) * 100}
            step={4}
            onChange={(percent) =>
              setStored(clampRatio(1 - percent / 100, box.total))
            }
            onReset={() => setStored(null)}
            fromPointer={(y) => {
              const area = wrap.current?.getBoundingClientRect();
              return area
                ? (1 - ratioAt(y - area.top, area.height)) * 100
                : bottomPercent;
            }}
          />
        )}
        {bottom}
      </div>
    </div>
  );
}
