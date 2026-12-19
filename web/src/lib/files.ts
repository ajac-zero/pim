import type { BundledLanguage } from "shiki";
import { FILES_ROOT, fileContentUrl } from "~/lib/pim-api";

/** The folder a file or folder is in; the root has none. */
export function parentOf(path: string): string | null {
  if (path === FILES_ROOT) return null;
  return path.slice(0, path.lastIndexOf("/")) || FILES_ROOT;
}

/** The last part of a path: a file's or folder's name. */
export function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** A path as people read it: from your files, without the folder agents see them in. */
export function displayPath(path: string): string {
  return path === FILES_ROOT ? "" : path.slice(FILES_ROOT.length + 1);
}

const IMAGES = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif"]);
const AUDIO = new Set(["mp3", "wav"]);
const VIDEO = new Set(["mp4", "webm"]);
/** Text files the preview shows highlighted, and the language each is in. */
const CODE: Record<string, BundledLanguage> = {
  json: "json",
  js: "javascript",
  mjs: "javascript",
  ts: "typescript",
  py: "python",
  html: "html",
  css: "css",
  xml: "xml",
  svg: "xml",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  sh: "shellscript",
  sql: "sql",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hh: "cpp",
  hxx: "cpp",
  inl: "cpp",
  // Shiki has no CUDA grammar; C++ covers its syntax apart from the qualifiers.
  cu: "cpp",
  cuh: "cpp",
  rs: "rust",
  go: "go",
  jsx: "jsx",
  tsx: "tsx",
};
const PLAIN = new Set(["txt", "csv", "tsv", "log", "ics", "vcf"]);

export type FilePreview =
  | {
      kind:
        | "image"
        | "audio"
        | "video"
        | "pdf"
        | "markdown"
        | "openui"
        | "text"
        | "none";
    }
  | { kind: "code"; language: BundledLanguage };

/** How the app shows a file, by its name; the bytes are served as inert data whatever it is. */
export function previewOf(name: string): FilePreview {
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  if (IMAGES.has(extension)) return { kind: "image" };
  if (AUDIO.has(extension)) return { kind: "audio" };
  if (VIDEO.has(extension)) return { kind: "video" };
  if (extension === "pdf") return { kind: "pdf" };
  if (extension === "md" || extension === "markdown")
    return { kind: "markdown" };
  if (extension === "openui") return { kind: "openui" };
  const language = CODE[extension];
  if (language) return { kind: "code", language };
  if (PLAIN.has(extension) || extension === "") return { kind: "text" };
  return { kind: "none" };
}

/** Where Pim serves the copies it keeps of an image: a person's sent image, and the copy Pim kept of an image a reply showed by a web address. */
const KEPT_IMAGE = /^\/api\/images\/[\w-]+$/;

/**
 * Where the app loads an image an agent named from, or null when it isn't Pim's own: a kept copy, or a
 * canonical image file in the person's workspace (`/workspace/...`), loaded through Pim's file address,
 * which serves only the signed-in person's files and guesses no other store. Written any other way — an
 * address from elsewhere, a query, a path that leaves its folder or names no image file — it loads nothing.
 */
export function ownedImageUrl(address: string): string | null {
  if (KEPT_IMAGE.test(address)) return address;
  if (!address.startsWith(`${FILES_ROOT}/`)) return null;
  let path: string;
  try {
    path = decodeURIComponent(address);
  } catch {
    return null;
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: a path holding a control character, a query or an escape is not one Pim serves.
  if (/[?#\\\u0000-\u001f\u007f-\u009f]/.test(path)) return null;
  const parts = path.split("/");
  if (
    parts.length < 3 ||
    parts.some(
      (part, index) =>
        index >= 2 && (part === "" || part === "." || part === ".."),
    )
  )
    return null;
  return previewOf(path).kind === "image" ? fileContentUrl(path) : null;
}
