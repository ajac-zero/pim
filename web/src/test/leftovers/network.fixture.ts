// @vitest-environment happy-dom
import { it } from "vitest";

it("fetches without a stub", async () => {
  // The app handles the failure, as here, so only the setup can tell.
  await fetch("/api/themes").catch(() => {});
});
