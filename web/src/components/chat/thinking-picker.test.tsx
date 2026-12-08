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
import { ThinkingPicker } from "~/components/chat/thinking-picker";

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
