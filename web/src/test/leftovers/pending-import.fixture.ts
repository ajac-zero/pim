import { it } from "vitest";

it("ends while an import is still loading, as with a lazy component", () => {
  void import("./slow-module");
});
