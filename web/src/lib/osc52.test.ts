import { describe, expect, it } from "vitest";
import { decodeOsc52 } from "./osc52";

const b64 = (text: string) =>
  btoa(String.fromCharCode(...new TextEncoder().encode(text)));

describe("decodeOsc52", () => {
  it("decodes the payload after the selection as UTF-8", () => {
    expect(decodeOsc52(`c;${b64("héllo ✓ 日本語 🙂")}`)).toBe(
      "héllo ✓ 日本語 🙂",
    );
    expect(decodeOsc52(`;${b64("no selection")}`)).toBe("no selection");
    expect(decodeOsc52(`pc;${b64("a;b")}`)).toBe("a;b");
  });
  it("ignores queries, empty copies and payloads that are not base64 or UTF-8", () => {
    expect(decodeOsc52("c;?")).toBeNull();
    expect(decodeOsc52("c;")).toBeNull();
    expect(decodeOsc52("c;!!!not base64")).toBeNull();
    expect(decodeOsc52(`c;${btoa("\xff\xfe")}`)).toBeNull();
  });
});
