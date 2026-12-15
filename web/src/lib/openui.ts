import {
  isInShareScope,
  normalizeWorkspacePath,
  OPENUI_COMPONENTS_ROOT,
  type OpenUiComponentManifest,
  type OpenUiShareMode,
  parseComponentManifest,
} from "@pim/ui-lang";
import { decodeFile } from "~/lib/file-text";
import { FILES_ROOT, pim, readFile, writeFile } from "~/lib/pim-api";

/**
 * What a `.openui` canvas's `Query` and `Mutation` may do: read and write
 * workspace files through Pim's file APIs, with every path held strictly
 * inside `/workspace` before a request is made. In a share, reads go through
 * the link's scoped endpoint and writes are refused outright, whatever the
 * mode; `@ToAssistant` gating is the canvas's, not the tools'.
 */

export type { OpenUiShareMode };

/** How the canvas reaches files: the owner's own APIs, or a share link's scoped reads. */
export type OpenUiFileAccess =
  | { kind: "owner" }
  | {
      kind: "shared";
      owner: string;
      link: string;
      path: string;
      roots: string[];
      mode: OpenUiShareMode;
    };

/** The file operations the tool provider is built over, so tests can stand in for Pim. */
export type OpenUiFileOps = {
  readText: (path: string) => Promise<string>;
  writeText: (path: string, text: string) => Promise<void>;
  list: (
    path: string,
  ) => Promise<{ name: string; path: string; type: string }[]>;
};

const decodeText = (bytes: Uint8Array): string => {
  const decoded = decodeFile(bytes);
  return decoded.kind === "text"
    ? decoded.text
    : new TextDecoder().decode(bytes);
};

/** The owner's file operations, over Pim's file APIs. */
export const ownerFileOps: OpenUiFileOps = {
  readText: async (path) => decodeText((await readFile(path)).bytes),
  writeText: async (path, text) => {
    await writeFile(path, text);
  },
  list: async (path) => (await pim.files(path)).entries,
};

/** A value an OpenUI program meant as a workspace path, held to the root or refused with the reason. */
export function workspacePathArg(value: unknown, allowRoot = false): string {
  if (allowRoot && value === FILES_ROOT) return FILES_ROOT;
  const path = normalizeWorkspacePath(value);
  if (path === null)
    throw new Error(
      `${String(value)} is not a file under ${FILES_ROOT}: use an absolute workspace path`,
    );
  return path;
}

/** A `.json` file's text as the value it holds; other files as their text. */
export function fileValueOf(path: string, text: string): unknown {
  if (!path.endsWith(".json")) return { path, text };
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return { path, text };
  }
}

/** The tools a `.openui` canvas offers, plus the paths its reads touched. */
export type WorkspaceToolProvider = {
  workspace_read: (args: Record<string, unknown>) => Promise<unknown>;
  workspace_write: (args: Record<string, unknown>) => Promise<unknown>;
  workspace_list: (args: Record<string, unknown>) => Promise<unknown>;
  queriedPaths: () => string[];
};

/**
 * The `Query`/`Mutation` tools a `.openui` canvas offers the OpenUI runtime:
 * `workspace_read {path}`, `workspace_write {path, content}` and
 * `workspace_list {path}`. Every path the canvas reads is remembered, so the
 * canvas can watch those files and redraw when one changes. A write is
 * refused before any request when the mode allows none.
 */
export function workspaceToolProvider(
  access: OpenUiFileAccess,
  ops: OpenUiFileOps = ownerFileOps,
  onRead?: (path: string) => void,
): WorkspaceToolProvider {
  const readPaths = new Set<string>();
  const read = async (value: unknown): Promise<unknown> => {
    const path = workspacePathArg(value);
    if (access.kind === "shared") {
      if (!isInShareScope(path, access.path, access.roots))
        throw new Error(`${path} is outside what this link shares`);
      const { text } = await pim.sharedOpenUiFile(
        access.owner,
        access.link,
        path,
      );
      readPaths.add(path);
      onRead?.(path);
      return fileValueOf(path, text);
    }
    const text = await ops.readText(path);
    readPaths.add(path);
    onRead?.(path);
    return fileValueOf(path, text);
  };
  const provider = {
    workspace_read: async (args: Record<string, unknown>) => read(args.path),
    workspace_write: async (args: Record<string, unknown>) => {
      // A share link never writes, in either mode; the owner's own canvas may.
      if (access.kind === "shared")
        throw new Error("This shared canvas may not write files");
      const path = workspacePathArg(args.path);
      const content =
        typeof args.content === "string"
          ? args.content
          : JSON.stringify(args.content ?? "");
      await ops.writeText(path, content);
      return { path, written: true };
    },
    workspace_list: async (args: Record<string, unknown>) => {
      const path = workspacePathArg(args.path, true);
      if (
        access.kind === "shared" &&
        !isInShareScope(path, access.path, access.roots)
      )
        throw new Error(`${path} is outside what this link shares`);
      return ops.list(path);
    },
    queriedPaths: () => [...readPaths],
  };
  return provider;
}

/**
 * Discovers the registered custom components: every folder under
 * `/workspace/components` with a valid `component.json`. A folder whose
 * manifest is missing or invalid is skipped, never half-registered.
 */
export async function discoverOpenUiComponents(
  list: (path: string) => Promise<{ name: string; type: string }[]> = async (
    path,
  ) => (await pim.files(path)).entries,
  read: (path: string) => Promise<string> = async (path) =>
    decodeText((await readFile(path)).bytes),
): Promise<OpenUiComponentManifest[]> {
  let folders: { name: string; type: string }[];
  try {
    folders = await list(OPENUI_COMPONENTS_ROOT);
  } catch {
    return [];
  }
  const manifests: OpenUiComponentManifest[] = [];
  for (const folder of folders) {
    if (folder.type !== "directory") continue;
    try {
      const parsed = parseComponentManifest(
        await read(`${OPENUI_COMPONENTS_ROOT}/${folder.name}/component.json`),
      );
      if (parsed.ok && parsed.manifest.name === folder.name)
        manifests.push(parsed.manifest);
    } catch {
      // Not a component folder.
    }
  }
  return manifests;
}

/** The address a custom component's page is served from, for the owner. */
export const ownerComponentAssetBase = (name: string): string =>
  `/api/openui-components/${encodeURIComponent(name)}/assets/`;

/** The address a custom component's page is served from, inside a share link. */
export const sharedComponentAssetBase = (
  owner: string,
  link: string,
  name: string,
): string =>
  `/api/shared-openui/${encodeURIComponent(owner)}/${encodeURIComponent(link)}/assets/${encodeURIComponent(`/workspace/components/${name}`)}/`;
