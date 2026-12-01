export type Entry = { path: string; name: string; type: "file" | "directory" };
export type Document = { text: string; revision: string };
export type Change = { path: string; revision?: string };
export interface FilesBridge {
  list(input: { path: string }): Promise<{ entries: Entry[] }>;
  read(input: { path: string }): Promise<Document>;
  write(input: {
    path: string;
    text: string;
    expectedRevision: string | "absent";
  }): Promise<{ revision: string }>;
  watch(
    input: { path: string },
    callback: (event: Change) => void,
  ): Promise<() => void>;
}

declare global {
  interface Window {
    pim?: { files?: FilesBridge };
  }
}

export function injectedBridge(): FilesBridge | undefined {
  const files = window.pim?.files;
  return files &&
    [files.list, files.read, files.write, files.watch].every(
      (fn) => typeof fn === "function",
    )
    ? files
    : undefined;
}

export function errorCode(error: unknown): string {
  return typeof error === "object" && error !== null && "code" in error
    ? String(error.code)
    : "unavailable";
}

export function invalidPathCharacters(text: string): boolean {
  return [...text].some(
    (char) =>
      char === "\\" || char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127,
  );
}

function absolute(path: string): string {
  if (!path.startsWith("/") || invalidPathCharacters(path))
    throw new Error(
      "Use an absolute computer folder path without control characters or backslashes.",
    );
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "..")
      throw new Error("Parent directory segments are not allowed.");
    if (part && part !== ".") parts.push(part);
  }
  return `/${parts.join("/")}`;
}

export function withinRoot(root: string, path: string): string {
  const result = absolute(path.startsWith("/") ? path : `${root}/${path}`);
  if (result !== root && !result.startsWith(root === "/" ? "/" : `${root}/`))
    throw new Error("This path is outside the configured Notes folder.");
  return result;
}

export function configuration(search: string): { root: string; path?: string } {
  const params = new URLSearchParams(search);
  const root = absolute(params.get("root") || "/workspace/documents/notes");
  const input = params.get("path");
  const path = input ? withinRoot(root, input) : undefined;
  if (path && !path.toLowerCase().endsWith(".md"))
    throw new Error("Notes opens Markdown (.md) files.");
  return { root, path };
}

// All privileged calls stay behind this adapter. The host still authorizes paths,
// including symlinks; lexical checks here are only a second UI boundary.
export class NotesFiles implements FilesBridge {
  constructor(
    private bridge: FilesBridge,
    readonly root: string,
  ) {}
  list({ path }: { path: string }) {
    return this.bridge.list({ path: withinRoot(this.root, path) });
  }
  read({ path }: { path: string }) {
    return this.bridge.read({ path: withinRoot(this.root, path) });
  }
  write(input: { path: string; text: string; expectedRevision: string }) {
    return this.bridge.write({
      ...input,
      path: withinRoot(this.root, input.path),
    });
  }
  watch({ path }: { path: string }, callback: (event: Change) => void) {
    const safe = withinRoot(this.root, path);
    return this.bridge.watch({ path: safe }, (event) => {
      try {
        if (withinRoot(this.root, event.path) === safe) callback(event);
      } catch {
        /* Ignore events outside the requested path. */
      }
    });
  }
}
