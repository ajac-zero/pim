import { describe, expect, it } from "vitest";
import { mergeText } from "../src/merge";

describe("line merge", () => {
  it.each([
    ["a\nb\nc\n", "A\nb\nc\n", "a\nb\nC\n", "A\nb\nC\n"],
    ["a\nb\nc", "A\nb\nc", "a\nb\nC", "A\nb\nC"],
    ["a\nb\nc\n", "a\nc\n", "a\nb\nc\nd\n", "a\nc\nd\n"],
    ["a\nb\nc\n", "x\na\nb\nc\n", "a\nb\nc\ny\n", "x\na\nb\nc\ny\n"],
    [
      "a\r\nb\r\nc\r\n",
      "A\r\nb\r\nc\r\n",
      "a\r\nb\r\nC\r\n",
      "A\r\nb\r\nC\r\n",
    ],
    ["", "same", "same", "same"],
    ["a\n", "a\n", "", ""],
    ["a\n", "local", "a\n", "local"],
  ])("preserves safe changes and exact line endings", (base, local, remote, expected) => {
    expect(mergeText(base, local, remote)).toBe(expected);
    expect(mergeText(base, remote, local)).toBe(expected);
  });
  it.each([
    ["a\nb\n", "A\nb\n", "other\nb\n"],
    ["", "local", "remote"],
    ["a\nb\nc\n", "a\nc\n", "a\nB\nc\n"],
    ["a\nb\n", "a\nx\nb\n", "a\ny\nb\n"],
    ["a\n", "a", "b\n"],
  ])("refuses overlapping changes", (base, local, remote) => {
    expect(mergeText(base, local, remote)).toBeNull();
  });
});
