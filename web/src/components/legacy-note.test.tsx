// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { LegacyNoteView } from "~/components/legacy-note";
import { type ArtifactDetail, pim } from "~/lib/pim-api";
import { artifactVersionQuery } from "~/lib/queries";

const artifact: ArtifactDetail = {
  id: "legacy",
  title: "Recovered title",
  kind: "markdown",
  session: null,
  version: 3,
  versions: 2,
  files: 1,
  size: 12,
  sha256: "digest",
  createdAt: 0,
  updatedAt: 0,
  circles: [],
  history: [3, 1].map((version) => ({
    version,
    sha256: "digest",
    size: 12,
    source: "agent" as const,
    restoredFrom: null,
    createdAt: 0,
  })),
};
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function mount(version = 3, migrated = false) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(artifactVersionQuery("legacy", version).queryKey, {
    id: "legacy",
    title: "Recovered title",
    kind: "markdown",
    version,
    latest: 3,
    sha256: "digest",
    size: 12,
    source: "agent",
    restoredFrom: null,
    createdAt: 0,
    path: "note.md",
    files: [],
    content:
      version === 1 ? "Retained historical text" : "Latest uncompacted text",
  });
  const changed = vi.fn();
  const root = createRootRoute({
    component: () => (
      <LegacyNoteView
        artifact={
          migrated
            ? {
                ...artifact,
                computerApp: {
                  appId: "notes",
                  documentPath: "/workspace/notes/legacy/document.md",
                  link: "/computer-apps/notes?document=doc",
                },
              }
            : artifact
        }
        version={version}
        onVersion={changed}
      />
    ),
  });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: "/" }),
    ]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { client, changed };
}
it("shows latest legacy text without loading a writable editor and preserves retained version selection", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json([])),
  );
  const { client, changed } = await mount();
  await screen.findByText("Latest uncompacted text");
  expect(screen.getByText("Read-only legacy note")).toBeTruthy();
  expect(
    screen.getByText(/Attachments are not copied; originals remain in Pim/),
  ).toBeTruthy();
  expect(screen.getByText(/links may not work in Notes/)).toBeTruthy();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(
    screen.queryByRole("button", { name: /save|restore|rename/i }),
  ).toBeNull();
  fireEvent.change(screen.getByLabelText("Retained version"), {
    target: { value: "1" },
  });
  expect(changed).toHaveBeenCalledWith(1);
  expect(
    screen.getByRole("link", { name: "Download" }).getAttribute("href"),
  ).toContain("/versions/3/download");
  client.clear();
});
it("requires an explicit eligible app selection before migration and leaves text readable on failure", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json([
        {
          id: "notes",
          title: "Installed Notes",
          documentRoot: "/workspace/notes",
          grants: ["files:read", "files:write"],
        },
        {
          id: "wrong-scope",
          title: "Other app",
          documentRoot: "/workspace/other",
          grants: ["files:read", "files:write"],
        },
      ]),
    ),
  );
  const migrate = vi
    .spyOn(pim, "migrateLegacyNote")
    .mockRejectedValue(new Error("Computer offline"));
  const { client } = await mount();
  const button = await screen.findByRole("button", {
    name: "Migrate to computer files",
  });
  expect((button as HTMLButtonElement).disabled).toBe(true);
  expect(screen.queryByRole("option", { name: "Other app" })).toBeNull();
  fireEvent.change(screen.getByLabelText("Installed Notes app"), {
    target: { value: "notes" },
  });
  expect(migrate).not.toHaveBeenCalled();
  fireEvent.click(button);
  await waitFor(() => expect(migrate).toHaveBeenCalledWith("legacy", "notes"));
  expect((await screen.findByRole("alert")).textContent).toContain(
    "The legacy source is retained",
  );
  expect(screen.getByText("Latest uncompacted text")).toBeTruthy();
  client.clear();
});
it("keeps a migrated historical version readable and links to the new document", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const { client } = await mount(1, true);
  await screen.findByText("Retained historical text");
  expect(
    screen
      .getByRole("link", { name: "Open the migrated document in Notes." })
      .getAttribute("href"),
  ).toContain("/computer-apps/notes");
  expect(fetch).not.toHaveBeenCalled();
  expect(
    screen.getByText(/Attachments are not copied; originals remain in Pim/),
  ).toBeTruthy();
  expect(
    screen.queryByRole("button", { name: "Migrate to computer files" }),
  ).toBeNull();
  client.clear();
});
