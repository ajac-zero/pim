// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ArtifactsDialog } from "./artifacts-dialog";

vi.mock("@tanstack/react-query", () => ({
  queryOptions: (options: unknown) => options,
  useQuery: ({ queryKey }: { queryKey: string[] }) => ({
    data:
      queryKey[0] === "computer-apps"
        ? [
            {
              id: "standalone-notes",
              title: "Standalone Notes",
              root: "/workspace/apps/notes",
            },
          ]
        : queryKey[0] === "artifacts"
          ? {
              artifacts: [
                {
                  id: "old-note",
                  title: "Old built-in note",
                  kind: "markdown",
                },
              ],
            }
          : [],
  }),
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: React.ReactNode }) => (
    <a href="/app">{children}</a>
  ),
}));
vi.mock("~/components/i18n", () => ({
  useI18n: () => ({ t: (key: string) => key, formatDate: () => "Today" }),
}));
afterEach(cleanup);

it("offers standalone Notes without the retired built-in notes grid", () => {
  render(<ArtifactsDialog open onOpenChange={() => {}} />);
  expect(screen.getByText("Standalone Notes")).toBeTruthy();
  expect(screen.queryByText("Old built-in note")).toBeNull();
  expect(screen.queryByText("Legacy notes · read-only")).toBeNull();
});
