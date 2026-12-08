// @vitest-environment happy-dom

import type { ThinkingLevel } from "@pim/shared/thinking";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { barSize, ThinkingPicker } from "~/components/chat/thinking-picker";

const wide = (matches: boolean) =>
  vi.stubGlobal("matchMedia", () => ({
    matches,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));

beforeEach(() => {
  vi.useFakeTimers();
  wide(true);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup(
  levels: ThinkingLevel[] = ["low", "medium", "high", "xhigh"],
  level: ThinkingLevel = "medium",
) {
  const mutate = vi.fn();
  render(
    <ThinkingPicker
      thinking={{ levels, level, choose: { mutate, isPending: false } }}
    />,
  );
  return mutate;
}

const trigger = () => screen.getByRole("button", { name: /^Thinking: / });
const slider = () => screen.getByRole("slider");
const open = () => fireEvent.click(trigger());
const settle = () => act(() => vi.advanceTimersByTime(250));

it("opens a bar of the offered levels, as a slider on the current one, and only on the brain's click", () => {
  setup();
  expect(screen.queryByRole("slider")).toBeNull();
  open();
  expect(slider().getAttribute("aria-valuemin")).toBe("0");
  expect(slider().getAttribute("aria-valuemax")).toBe("3");
  expect(slider().getAttribute("aria-valuenow")).toBe("1");
  expect(slider().getAttribute("aria-valuetext")).toBe("Medium");
  expect(document.activeElement).toBe(slider());
  expect(
    [...slider().querySelectorAll("[data-level]")].map((e) =>
      e.getAttribute("data-level"),
    ),
  ).toEqual(["low", "medium", "high", "xhigh"]);
});

it("steps with the arrow keys, jumps with Home and End, and chooses on Enter, giving focus back", () => {
  const mutate = setup();
  open();
  fireEvent.keyDown(slider(), { key: "ArrowRight" });
  expect(slider().getAttribute("aria-valuetext")).toBe("High");
  fireEvent.keyDown(slider(), { key: "ArrowUp" });
  fireEvent.keyDown(slider(), { key: "ArrowUp" });
  expect(slider().getAttribute("aria-valuetext")).toBe("Extra high");
  fireEvent.keyDown(slider(), { key: "Home" });
  expect(slider().getAttribute("aria-valuetext")).toBe("Low");
  fireEvent.keyDown(slider(), { key: "ArrowLeft" });
  expect(slider().getAttribute("aria-valuenow")).toBe("0");
  fireEvent.keyDown(slider(), { key: "End" });
  fireEvent.keyDown(slider(), { key: "ArrowDown" });
  expect(mutate).not.toHaveBeenCalled();
  fireEvent.keyDown(slider(), { key: "Enter" });
  expect(mutate).toHaveBeenCalledExactlyOnceWith("high");
  settle();
  expect(screen.queryByRole("slider")).toBeNull();
  expect(document.activeElement).toBe(trigger());
});

it("closes on Escape without choosing, and keeps focus on the brain", () => {
  const mutate = setup();
  open();
  fireEvent.keyDown(slider(), { key: "End" });
  fireEvent.keyDown(window, { key: "Escape" });
  settle();
  expect(screen.queryByRole("slider")).toBeNull();
  expect(mutate).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(trigger());
});

it("chooses the segment a tap or a drag ends on, once, on release", () => {
  const mutate = setup(["off", "low", "medium", "max"], "low");
  open();
  settle();
  const track = slider().querySelector("[data-level]")
    ?.parentElement as HTMLElement;
  // Four segments across 0 to 100.
  track.getBoundingClientRect = () => ({ left: 0, width: 100 }) as DOMRect;
  const at = (clientX: number) => ({
    clientX,
    button: 0,
    pointerType: "mouse",
  });
  fireEvent.pointerDown(track, at(10));
  expect(slider().getAttribute("aria-valuetext")).toBe("Off");
  fireEvent.pointerMove(track, at(60));
  fireEvent.pointerMove(track, at(90));
  expect(slider().getAttribute("aria-valuetext")).toBe("Max");
  expect(mutate).not.toHaveBeenCalled();
  fireEvent.pointerUp(track, at(60));
  expect(mutate).toHaveBeenCalledExactlyOnceWith("medium");
});

it("does not choose again when the level released on is the current one", () => {
  const mutate = setup();
  open();
  settle();
  const track = slider().querySelector("[data-level]")
    ?.parentElement as HTMLElement;
  track.getBoundingClientRect = () => ({ left: 0, width: 100 }) as DOMRect;
  fireEvent.pointerDown(track, { clientX: 30, button: 0 });
  fireEvent.pointerUp(track, { clientX: 30 });
  expect(mutate).not.toHaveBeenCalled();
  settle();
  expect(screen.queryByRole("slider")).toBeNull();
});

it("closes on a click outside and after a moment unused, keeping the level it shows", () => {
  const mutate = setup();
  open();
  fireEvent.keyDown(slider(), { key: "ArrowRight" });
  act(() => vi.advanceTimersByTime(2400));
  expect(slider()).toBeTruthy();
  fireEvent.keyDown(slider(), { key: "ArrowRight" });
  act(() => vi.advanceTimersByTime(2400));
  expect(slider()).toBeTruthy();
  act(() => vi.advanceTimersByTime(300));
  expect(mutate).toHaveBeenCalledExactlyOnceWith("xhigh");
  settle();
  expect(screen.queryByRole("slider")).toBeNull();

  mutate.mockClear();
  open();
  fireEvent.keyDown(slider(), { key: "ArrowLeft" });
  fireEvent.pointerDown(document.body);
  expect(mutate).toHaveBeenCalledExactlyOnceWith("low");
  settle();
  expect(screen.queryByRole("slider")).toBeNull();
});

it("shows a menu of the levels instead on a narrow screen", () => {
  wide(false);
  const mutate = setup();
  fireEvent.pointerDown(trigger(), { button: 0, ctrlKey: false });
  expect(screen.queryByRole("slider")).toBeNull();
  fireEvent.click(screen.getByRole("menuitem", { name: "High" }));
  expect(mutate).toHaveBeenCalledExactlyOnceWith("high");
});

// A composer row 0 to 600px wide, in px, whose picker ends at 600: what sits
// before it is given its right edge in `data-right`.
function inRow(
  right: number | null,
  levels: ThinkingLevel[] = [
    "off",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ],
) {
  const mutate = vi.fn();
  const element = (rightEdge: number | null) => (
    <div data-composer-row data-right="600" data-left="0">
      <div data-left="0" data-right="40" />
      {rightEdge !== null && (
        <div data-left={rightEdge - 36} data-right={rightEdge} />
      )}
      <ThinkingPicker
        thinking={{
          levels,
          level: "medium",
          choose: { mutate, isPending: false },
        }}
      />
    </div>
  );
  const view = render(element(right));
  return { view, element, mutate };
}

const stubBoxes = () =>
  vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      const picker = this.dataset.slot === "thinking-picker";
      const right = picker ? 600 : Number(this.dataset.right ?? 0);
      const left = picker ? 564 : Number(this.dataset.left ?? 0);
      return { left, right, width: right - left } as DOMRect;
    });

it("sizes the bar to the room it has, and has none for it below what a bar needs", () => {
  // 7 levels: the brain, a slot of at least 1rem each, and the name.
  expect(barSize(16.25, 7)).toEqual({ slot: 1.25, width: 16.25 });
  expect(barSize(100, 7)?.width).toBe(16.25);
  expect(barSize(15, 7)).toEqual({ slot: (15 - 7.5) / 7, width: 15 });
  expect(barSize(14.5, 7)?.slot).toBe(1);
  expect(barSize(14.4, 7)).toBeNull();
  expect(barSize(9.5, 2)?.slot).toBe(1);
  expect(barSize(9.4, 2)).toBeNull();
});

it("never covers another control: the bar fits the free space left of it, or the levels open as a menu", () => {
  stubBoxes();
  // A control ends at 354, so the free room is 600 - 354 - 6 = 240px = 15rem:
  // the bar compresses its segments to fit.
  const tight = inRow(354);
  fireEvent.click(trigger());
  settle();
  expect(slider().style.width).toBe("15rem");
  const slot = slider().querySelector<HTMLElement>("[data-level]")?.style.width;
  expect(Number.parseFloat(slot ?? "")).toBeCloseTo((15 - 7.5) / 7, 5);
  // Escape, then the control moves to 363: 231px is under the 232px a 7-level bar needs.
  fireEvent.keyDown(window, { key: "Escape" });
  settle();
  tight.view.rerender(tight.element(363));
  fireEvent.pointerDown(trigger(), { button: 0, ctrlKey: false });
  expect(screen.queryByRole("slider")).toBeNull();
  expect(screen.getByRole("menuitem", { name: "High" })).toBeTruthy();
});

it("opens the full bar with the row empty, and a short bar where fewer levels fit", () => {
  stubBoxes();
  const { view } = inRow(null);
  fireEvent.click(trigger());
  settle();
  expect(slider().style.width).toBe("16.25rem");
  view.unmount();

  // 7 levels do not fit before a control ending at 400, but 2 do.
  const two = inRow(400, ["minimal", "high"]);
  fireEvent.click(trigger());
  settle();
  expect(slider().style.width).toBe("10rem");
  two.view.unmount();
  inRow(400);
  fireEvent.click(trigger());
  expect(screen.queryByRole("slider")).toBeNull();
});

it("does not count a control that steps aside while the bar is open, and says when it is open", () => {
  stubBoxes();
  const onOpenChange = vi.fn();
  // A control ends right against the picker, at 560, but yields.
  render(
    <div data-composer-row data-left="0" data-right="600">
      <div data-left="0" data-right="40" />
      <div data-yields-to-thinking data-left="524" data-right="560" />
      <ThinkingPicker
        onOpenChange={onOpenChange}
        thinking={{
          levels: ["low", "medium", "high"],
          level: "medium",
          choose: { mutate: () => {}, isPending: false },
        }}
      />
    </div>,
  );
  expect(onOpenChange).not.toHaveBeenCalled();
  open();
  expect(slider()).toBeTruthy();
  expect(onOpenChange).toHaveBeenLastCalledWith(true);
  // It steps back in only once the bar has shrunk away.
  fireEvent.keyDown(window, { key: "Escape" });
  expect(onOpenChange).toHaveBeenLastCalledWith(true);
  settle();
  expect(onOpenChange).toHaveBeenLastCalledWith(false);
});
