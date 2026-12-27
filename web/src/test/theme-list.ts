import type { ThemeList } from "@pim/shared/themes";

/** What `/api/themes` answers, with the one theme code blocks need: highlighting fails on an empty list. */
export const themeList: ThemeList = {
  default: "test",
  themes: [
    {
      id: "test",
      name: "Test",
      extension: "pim",
      code: { light: "github-light", dark: "github-dark" },
    },
  ],
};
