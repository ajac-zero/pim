import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { computerCliRequest, PIM_CLI_SHELL } from "../src/computer-cli.ts";

const frame = (...args: string[]) => `PIM-CONTROL-1:${Buffer.from(`${args.join("\0")}\0`).toString("base64")}\n`;

describe("the attributed shell control channel", () => {
 it("accepts only complete control output with the dedicated exit code", () => {
  const request = frame("/workspace", "app", "list", "--json");
  expect(computerCliRequest(request, 75)).toEqual({ operation: "list" });
  expect(computerCliRequest(request, 0)).toBeNull();
  expect(computerCliRequest(`log\n${request}`, 75)).toBeNull();
  expect(() => computerCliRequest(`${request}more output`, 75)).toThrow("Malformed");
 });
 it("resolves document and application paths without accepting attribution or grants", () => {
  expect(computerCliRequest(frame("/workspace/apps", "open", "../docs/a.md", "--with", "notes"), 75)).toEqual({ operation: "open", root: "/workspace/apps/notes", document: "/workspace/docs/a.md" });
  expect(() => computerCliRequest(frame("/workspace", "app", "open", "../../etc"), 75)).toThrow("/workspace");
  expect(() => computerCliRequest(frame("/workspace", "app", "open", ".", "--chat", "other"), 75)).toThrow("Unknown");
  expect(() => computerCliRequest(frame("/workspace", "app", "open", ".", "--grant", "write"), 75)).toThrow("Unknown");
 });
 it("runs in a POSIX guest shell with spaces and Unicode and no credential environment", () => {
  let stdout = "";
  try {
   execFileSync("/bin/sh", ["-c", `${PIM_CLI_SHELL}\npim app open 'café space' --data-root docs`], { cwd: "/tmp", env: { PATH: process.env.PATH, PIM_WORKSPACE: "/tmp" }, encoding: "utf8" });
  } catch (error) {
   const result = error as { status: number; stdout: string };
   expect(result.status).toBe(75);
   stdout = result.stdout;
  }
  expect(computerCliRequest(stdout, 75)).toEqual({ operation: "open", root: "/workspace/café space", documentRoot: "/workspace/docs" });
 });
 it("requires revisions on shared writes and preserves text option values", () => {
  expect(computerCliRequest(frame("/workspace", "files", "write", "doc.md", "--expected", "absent", "--text", "--json"), 75)).toEqual({ operation: "file-write", path: "/workspace/doc.md", expectedRevision: "absent", text: "--json" });
  expect(() => computerCliRequest(frame("/workspace", "files", "write", "doc.md", "--text", "replacement"), 75)).toThrow("Unknown");
  expect(computerCliRequest(frame("/workspace", "files", "read", "doc.md"), 75)).toEqual({ operation: "file-read", path: "/workspace/doc.md" });
 });
 it("rejects oversized and incomplete envelopes", () => {
  expect(() => computerCliRequest(`PIM-CONTROL-1:${"A".repeat(17_000)}`, 75)).toThrow("Malformed");
  expect(() => computerCliRequest(`PIM-CONTROL-1:${Buffer.from("/workspace").toString("base64")}`, 75)).toThrow("Incomplete");
 });
});
