import base from "../../../vitest.config";

/** The web app's test config, over the fixtures `setup.test.ts` runs: files that leave work behind. */
export default {
  ...base,
  test: { ...base.test, include: ["src/test/leftovers/*.fixture.ts"] },
};
