import { THINKING_LEVELS, type ThinkingLevel } from "@pim/shared/thinking";
import {
  type ComponentProps,
  type KeyboardEvent,
  type PointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { ThinkingChoice } from "~/components/chat/model-menu";
import { ThinkingMeter } from "~/components/chat/thinking-meter";
import { type TranslationKey, useI18n } from "~/components/i18n";
import { Check, Loader2 } from "~/components/icons";
import { Button } from "~/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";

const THINKING_NAMES: Record<ThinkingLevel, TranslationKey> = {
  off: "thinkingOff",
  minimal: "thinkingMinimal",
  low: "thinkingLow",
  medium: "thinkingMedium",
  high: "thinkingHigh",
  xhigh: "thinkingXhigh",
  max: "thinkingMax",
};

// Tailwind's `sm`: below it the levels open as a menu, since a thumb has no room
// to scrub a bar and the controls row has none to spare.
const WIDE = "(min-width: 40rem)";

function subscribeWide(onChange: () => void) {
  const media = window.matchMedia(WIDE);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

function useWideViewport() {
  return useSyncExternalStore(
    subscribeWide,
    () => window.matchMedia(WIDE).matches,
    () => true,
  );
}

function useThinkingName() {
  const { t } = useI18n();
  return (level: ThinkingLevel) => t(THINKING_NAMES[level]);
}

/**
 * The brain button the levels open from, with the level as its tooltip. It
 * takes the props a trigger is given, so a menu or the level bar can own it.
 */
function ThinkingTrigger({
  thinking,
  className,
  ...props
}: { thinking: ThinkingChoice } & ComponentProps<typeof Button>) {
  const { t } = useI18n();
  const label = t("chooseThinking", {
    level: t(THINKING_NAMES[thinking.level]),
  });
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            aria-label={label}
            disabled={thinking.choose.isPending}
            className={cn(
              "size-9 shrink-0 rounded-full text-muted-foreground",
              className,
            )}
            {...props}
          >
            {thinking.choose.isPending ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              <ThinkingMeter level={thinking.level} className="size-4.5" />
            )}
          </Button>
        </TooltipTrigger>
        <TooltipContent side="top" sideOffset={6} showArrow={false}>
          {label}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

// The bar's parts in rem: the brain, a slot for each level, which gives way
// down to its minimum when room is short, and the level's name.
const BRAIN_REM = 2.25;
const SLOT_REM = 1.25;
const SLOT_MIN_REM = 1;
const NAME_REM = 5.25;
// The space kept between the bar and the control it grows toward, as the
// row's own gap.
const GAP_PX = 6;

/**
 * The bar's width and the width of a segment's slot in `room` rem, or none when
 * the row has no room for a bar worth using, with its brain, its name and at
 * least `SLOT_MIN_REM` for each of `count` levels.
 */
export function barSize(room: number, count: number) {
  if (room < BRAIN_REM + SLOT_MIN_REM * count + NAME_REM) return null;
  const slot = Math.min(SLOT_REM, (room - BRAIN_REM - NAME_REM) / count);
  return { slot, width: BRAIN_REM + slot * count + NAME_REM };
}

/**
 * How far, in rem, the bar can grow left of `root` before it would meet another
 * control in its row: the nearest right edge among everything before it, in the
 * row or in the groups it sits in, except what steps aside while the bar is open
 * (`data-yields-to-thinking`). Unlimited outside a composer's row.
 */
function roomLeftOf(root: HTMLElement) {
  const row = root.closest("[data-composer-row]");
  if (!row) return Number.POSITIVE_INFINITY;
  let limit =
    row.getBoundingClientRect().left +
    (Number.parseFloat(getComputedStyle(row).paddingLeft) || 0);
  for (let node: Element | null = root; node && node !== row; ) {
    for (let at = node.previousElementSibling; at; ) {
      const box = at.getBoundingClientRect();
      if (box.width > 0 && !at.hasAttribute("data-yields-to-thinking"))
        limit = Math.max(limit, box.right);
      at = at.previousElementSibling;
    }
    node = node.parentElement;
  }
  const rem =
    Number.parseFloat(getComputedStyle(document.documentElement).fontSize) ||
    16;
  return Math.floor(root.getBoundingClientRect().right - limit - GAP_PX) / rem;
}

/**
 * The chat's thinking level (reasoning effort), beside the model picker: the
 * levels its model takes natively, with the one it thinks at now marked.
 * The choice holds for every turn of this chat until it is changed. On a wide
 * screen the brain opens into a bar of levels in place, as far as the row has
 * room for it without covering another control; where it has none, and on a
 * narrow screen, it opens a menu. A control marked `data-yields-to-thinking`
 * before it is not in the way: the owner of the row takes it out of the layout
 * while `onOpenChange` says the bar is open, which lasts until it has shrunk
 * back, and puts it back after.
 */
export function ThinkingPicker({
  thinking,
  onOpenChange,
}: {
  thinking: ThinkingChoice;
  onOpenChange?: (open: boolean) => void;
}) {
  const wide = useWideViewport();
  const rootRef = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState(Number.POSITIVE_INFINITY);
  // What stands before the picker in the row changes with what is in the
  // composer, which renders it again, and with the row's own width.
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (root) setRoom(roomLeftOf(root));
  });
  useEffect(() => {
    const row = rootRef.current?.closest("[data-composer-row]");
    if (!row) return;
    const observer = new ResizeObserver(() => {
      if (rootRef.current) setRoom(roomLeftOf(rootRef.current));
    });
    observer.observe(row);
    return () => observer.disconnect();
  }, []);
  const size = wide ? barSize(room, thinking.levels.length) : null;
  return (
    <div
      ref={rootRef}
      data-slot="thinking-picker"
      className="relative size-9 shrink-0"
    >
      {size ? (
        <ThinkingBar
          thinking={thinking}
          size={size}
          onOpenChange={onOpenChange}
        />
      ) : (
        <ThinkingMenu thinking={thinking} />
      )}
    </div>
  );
}

function ThinkingMenu({ thinking }: { thinking: ThinkingChoice }) {
  const { t } = useI18n();
  const name = useThinkingName();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <ThinkingTrigger thinking={thinking} />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        side="top"
        className="w-56 max-w-[calc(100vw-2rem)]"
      >
        <DropdownMenuLabel className="font-normal text-muted-foreground text-xs">
          {t("thinkingForChat")}
        </DropdownMenuLabel>
        {thinking.levels.map((level) => (
          <DropdownMenuItem
            key={level}
            onSelect={() => {
              if (level !== thinking.level) thinking.choose.mutate(level);
            }}
            className="min-h-11 gap-3"
          >
            <ThinkingMeter level={level} className="size-5 text-foreground" />
            <span className="min-w-0 flex-1 truncate">{name(level)}</span>
            {level === thinking.level && (
              <Check className="size-4 text-primary" />
            )}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// `enter` mounts the bar at the size of the brain, `open` grows it, `leave`
// shrinks it back before it unmounts.
type Stage = "closed" | "enter" | "open" | "leave";

const IDLE_MS = 2500;
const LEAVE_MS = 200;
const STAGGER_MS = 25;

/**
 * The thinking level as a bar that opens in place of the brain, growing left
 * into the controls row's empty space so the model logo and send button stay
 * where they are. The brain leads the bar and still shows the level. A level
 * is a segment: tap one, or drag across them, and the level is chosen on
 * release. Arrow keys step through them, Home and End jump to the ends, Enter
 * chooses and Escape closes without choosing. The bar closes after a choice,
 * on a click outside or after a moment without use; the first two give focus
 * back to the brain, and the last two keep the level the bar shows.
 */
function ThinkingBar({
  thinking,
  size,
  onOpenChange,
}: {
  thinking: ThinkingChoice;
  size: NonNullable<ReturnType<typeof barSize>>;
  onOpenChange?: ((open: boolean) => void) | undefined;
}) {
  const { t } = useI18n();
  const name = useThinkingName();
  const { levels } = thinking;
  const [stage, setStage] = useState<Stage>("closed");
  const [index, setIndex] = useState(0);
  const [hover, setHover] = useState<number | null>(null);
  // The segments take the pointer once the bar has stopped growing, so a pointer
  // resting where the brain was does not preview the levels that slide past it.
  const [ready, setReady] = useState(false);
  const stageRef = useRef<Stage>("closed");
  const indexRef = useRef(0);
  const dragging = useRef(false);
  const refocus = useRef(false);
  const idle = useRef<number | undefined>(undefined);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const expanded = stage === "enter" || stage === "open";
  const mounted = stage !== "closed";
  useEffect(() => {
    if (!mounted) return;
    onOpenChange?.(true);
    return () => onOpenChange?.(false);
  }, [mounted, onOpenChange]);
  const within = (node: Node | null) =>
    !!node &&
    !!(triggerRef.current?.contains(node) || barRef.current?.contains(node));

  const go = useCallback((next: Stage) => {
    stageRef.current = next;
    setStage(next);
  }, []);
  const select = (next: number) => {
    indexRef.current = next;
    setIndex(next);
  };
  const finish = ({ commit, focus }: { commit: boolean; focus: boolean }) => {
    if (stageRef.current !== "open" && stageRef.current !== "enter") return;
    const level = levels[indexRef.current];
    if (commit && level && level !== thinking.level)
      thinking.choose.mutate(level);
    refocus.current = focus;
    dragging.current = false;
    setHover(null);
    setReady(false);
    go("leave");
  };

  // Any use of the bar starts the wait for it to close again; the timer runs
  // the latest `finish`, which knows the level the chat has by then.
  const latest = useRef(finish);
  latest.current = finish;
  const poke = useCallback(() => {
    window.clearTimeout(idle.current);
    idle.current = window.setTimeout(
      () => latest.current({ commit: true, focus: true }),
      IDLE_MS,
    );
  }, []);

  const openBar = () => {
    select(Math.max(0, levels.indexOf(thinking.level)));
    go("enter");
  };

  // The bar is mounted at the brain's size; read its layout so the next
  // render, at full size, transitions, and put focus on it.
  useLayoutEffect(() => {
    if (stage !== "enter") return;
    barRef.current?.getBoundingClientRect();
    barRef.current?.focus({ preventScroll: true });
    go("open");
  }, [stage, go]);

  useEffect(() => {
    if (stage !== "open") return;
    const timer = window.setTimeout(() => setReady(true), LEAVE_MS);
    return () => window.clearTimeout(timer);
  }, [stage]);

  useEffect(() => {
    if (stage === "enter") poke();
    if (stage !== "leave") return;
    window.clearTimeout(idle.current);
    const timer = window.setTimeout(() => go("closed"), LEAVE_MS);
    return () => window.clearTimeout(timer);
  }, [stage, go, poke]);

  // Focus goes back to the brain, which waits until a choice is saved when the
  // brain is disabled meanwhile.
  const pending = thinking.choose.isPending;
  useEffect(() => {
    if (stage === "enter" || stage === "open") return;
    if (!refocus.current || pending) return;
    refocus.current = false;
    triggerRef.current?.focus({ preventScroll: true });
  }, [stage, pending]);

  useEffect(() => {
    if (!expanded) return;
    const outside = (event: Event) => {
      if (!within(event.target as Node)) finish({ commit: true, focus: false });
    };
    // In the capture phase on the window, ahead of a dialog the composer is in,
    // which would close with Escape too.
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      event.preventDefault();
      finish({ commit: false, focus: true });
    };
    document.addEventListener("pointerdown", outside, true);
    window.addEventListener("keydown", onEscape, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("keydown", onEscape, true);
    };
  });

  useEffect(() => () => window.clearTimeout(idle.current), []);

  const segmentAt = (event: PointerEvent) => {
    const box = trackRef.current?.getBoundingClientRect();
    if (!box || box.width === 0) return indexRef.current;
    const at = Math.floor(
      ((event.clientX - box.left) / box.width) * levels.length,
    );
    return Math.min(levels.length - 1, Math.max(0, at));
  };

  const onPointerDown = (event: PointerEvent) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    dragging.current = true;
    poke();
    select(segmentAt(event));
    setHover(segmentAt(event));
  };
  const onPointerMove = (event: PointerEvent) => {
    poke();
    const at = segmentAt(event);
    setHover(at);
    if (dragging.current) select(at);
  };
  const onPointerUp = (event: PointerEvent) => {
    if (!dragging.current) return;
    select(segmentAt(event));
    finish({ commit: true, focus: true });
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const last = levels.length - 1;
    const to = {
      ArrowRight: indexRef.current + 1,
      ArrowUp: indexRef.current + 1,
      ArrowLeft: indexRef.current - 1,
      ArrowDown: indexRef.current - 1,
      Home: 0,
      End: last,
    }[event.key];
    poke();
    if (to !== undefined) {
      event.preventDefault();
      select(Math.min(last, Math.max(0, to)));
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      finish({ commit: true, focus: true });
    }
  };

  const shown = levels[hover ?? index] ?? thinking.level;
  const rank = THINKING_LEVELS.indexOf(levels[index] ?? thinking.level);
  const grown = stage === "open";

  return (
    <>
      <ThinkingTrigger
        thinking={thinking}
        ref={triggerRef}
        aria-expanded={expanded}
        tabIndex={expanded ? -1 : undefined}
        aria-hidden={expanded || undefined}
        onClick={openBar}
        className={cn(expanded && "pointer-events-none opacity-0")}
      />
      {stage !== "closed" && (
        <div
          ref={barRef}
          role="slider"
          tabIndex={0}
          aria-label={t("thinkingForChat")}
          aria-valuemin={0}
          aria-valuemax={levels.length - 1}
          aria-valuenow={index}
          aria-valuetext={name(levels[index] ?? thinking.level)}
          title={name(shown)}
          onKeyDown={onKeyDown}
          onBlur={(event) => {
            if (!within(event.relatedTarget))
              finish({ commit: true, focus: false });
          }}
          style={{ width: `${grown ? size.width : BRAIN_REM}rem` }}
          className={cn(
            "absolute top-0 right-0 z-10 flex h-9 items-center overflow-hidden rounded-full bg-muted text-foreground outline-none transition-[width,opacity] duration-200 ease-out focus-visible:ring-[3px] focus-visible:ring-ring motion-reduce:transition-none",
            grown ? "opacity-100" : "pointer-events-none opacity-0",
          )}
        >
          <span
            aria-hidden="true"
            onClick={() => finish({ commit: true, focus: true })}
            className="flex size-9 shrink-0 items-center justify-center"
          >
            <ThinkingMeter level={shown} className="size-4.5" />
          </span>
          <div
            ref={trackRef}
            aria-hidden="true"
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={() => {
              dragging.current = false;
              select(Math.max(0, levels.indexOf(thinking.level)));
            }}
            onPointerLeave={() => !dragging.current && setHover(null)}
            className={cn(
              "flex h-full shrink-0 cursor-pointer touch-none items-center",
              !ready && "pointer-events-none",
            )}
          >
            {levels.map((level, i) => (
              <span
                key={level}
                data-level={level}
                className="flex h-full items-center justify-center"
                style={{ width: `${size.slot}rem` }}
              >
                <span
                  className={cn(
                    "h-2 w-3 rounded-full transition-[opacity,transform,background-color] duration-150 motion-reduce:transition-none",
                    level !== "off" && THINKING_LEVELS.indexOf(level) <= rank
                      ? "bg-foreground"
                      : hover === i
                        ? "bg-foreground/50"
                        : "bg-foreground/20",
                    grown ? "scale-100 opacity-100" : "scale-x-50 opacity-0",
                  )}
                  style={{
                    // The stagger delays growing in, not the fill changing.
                    transitionDelay: grown
                      ? `${i * STAGGER_MS}ms, ${i * STAGGER_MS}ms, 0ms`
                      : "0ms",
                  }}
                />
              </span>
            ))}
          </div>
          <span
            aria-hidden="true"
            className="min-w-0 flex-1 truncate pr-3 pl-1 text-xs"
          >
            {name(shown)}
          </span>
        </div>
      )}
    </>
  );
}
