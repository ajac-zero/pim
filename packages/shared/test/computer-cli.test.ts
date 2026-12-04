import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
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
 it("hands the commands only a PimOS computer's own pim program has to it, and keeps the control channel's open --with and app", () => {
  const run = (command: string, program: string) => {
   try {
    return { status: 0, stdout: execFileSync("/bin/sh", ["-c", `${PIM_CLI_SHELL}\n${command}`], { cwd: "/tmp", env: { PATH: process.env.PATH, PIM_WORKSPACE: "/tmp", PIM_HOOK_CLI: program }, encoding: "utf8" }) };
   } catch (error) {
    return error as { status: number; stdout: string };
   }
  };
  // A program that says what it was given and fails with 3, so that it is told from the control channel (75).
  const program = "/tmp/pim-hook-cli-test.sh";
  writeFileSync(program, "#!/bin/sh\necho \"program: $*\"\nexit 3\n", { mode: 0o755 });
  try {
   expect(run("pim send 'build done'", program)).toMatchObject({ status: 3, stdout: "program: send build done\n" });
   expect(run("pim open tmux:build", program)).toMatchObject({ status: 3, stdout: "program: open tmux:build\n" });
   expect(run("pim open a.md --with notes", program).status).toBe(75);
   expect(run("pim app list", program).status).toBe(75);
   // Without the program, as on a computer that has none, every command is the control channel's.
   expect(run("pim send hi", "/nonexistent/pim").status).toBe(75);
  } finally {
   rmSync(program, { force: true });
  }
 });
 it("requires revisions on shared writes and preserves text option values", () => {
  expect(computerCliRequest(frame("/workspace", "files", "write", "doc.md", "--expected", "absent", "--text", "--json"), 75)).toEqual({ operation: "file-write", path: "/workspace/doc.md", expectedRevision: "absent", text: "--json" });
  expect(() => computerCliRequest(frame("/workspace", "files", "write", "doc.md", "--text", "replacement"), 75)).toThrow("Unknown");
  expect(computerCliRequest(frame("/workspace", "files", "read", "doc.md"), 75)).toEqual({ operation: "file-read", path: "/workspace/doc.md" });
 });
 it("lists, syncs and resets skills, and takes nothing else of them", () => {
  expect(computerCliRequest(frame("/workspace", "skills", "list"), 75)).toEqual({ operation: "skills-list" });
  expect(computerCliRequest(frame("/workspace/apps", "skills", "list", "--json"), 75)).toEqual({ operation: "skills-list" });
  expect(computerCliRequest(frame("/workspace", "skills", "sync"), 75)).toEqual({ operation: "skills-sync" });
  expect(computerCliRequest(frame("/workspace", "skills", "reset", "computer-apps"), 75)).toEqual({ operation: "skills-reset", name: "computer-apps" });
  // A name is a skill's folder, never a path out of the skills folder, and reset names exactly one.
  for (const bad of [["reset"], ["reset", "../x"], ["reset", "a", "b"], ["sync", "--json"], ["delete", "x"]]) {
   expect(() => computerCliRequest(frame("/workspace", "skills", ...bad), 75)).toThrow("Unknown");
  }
 });
 it("rejects oversized and incomplete envelopes", () => {
  expect(() => computerCliRequest(`PIM-CONTROL-1:${"A".repeat(17_000)}`, 75)).toThrow("Malformed");
  expect(() => computerCliRequest(`PIM-CONTROL-1:${Buffer.from("/workspace").toString("base64")}`, 75)).toThrow("Incomplete");
 });
});
