/** The shell control channel carries requests, never credentials or caller identities. */
export const PIM_CLI_EXIT = 75;
const PREFIX = "PIM-CONTROL-1:";
export const PIM_CLI_USAGE = "pim app open PATH [--data-root PATH] | pim app list [--json] | pim app inspect PATH [--json] | pim open DOCUMENT --with APP | pim files list PATH | pim files read PATH | pim files write PATH --expected REVISION --text TEXT | pim skills list [--json] | pim skills sync | pim skills reset NAME";

/**
 * Installed in each authorized shell invocation, including the managed guest's POSIX shell. A request ends the command; the originating tool prints its result.
 * A PimOS computer also has a `pim` program of its own (services/computer/bin/pim-cli.ts, docs/pimos-hooks.md): this function would hide it, so the commands only it has,
 * and `open` without `--with`, run it.
 */
export const PIM_CLI_SHELL = `pim() {
 case "$1" in
  send|attach|ask|approve|worktree|sessions|event) pim_hooks=1 ;;
  open) case " $* " in *' --with '*) pim_hooks= ;; *) pim_hooks=1 ;; esac ;;
  *) pim_hooks= ;;
 esac
 if [ -n "$pim_hooks" ] && [ -x "\${PIM_HOOK_CLI:-/usr/local/bin/pim}" ]; then "\${PIM_HOOK_CLI:-/usr/local/bin/pim}" "$@"; return $?; fi
 if [ "$#" -eq 0 ] || [ "$1" = '--help' ] || [ "$1" = '-h' ]; then
  printf '%s\\n' '${PIM_CLI_USAGE}'
  printf '%s\\n' 'Run one pim request per shell call. Results and approval requests appear in the shell tool response; pipelines cannot consume them.'
  return 0
 fi
 case "$PWD" in "$PIM_WORKSPACE"|"$PIM_WORKSPACE"/*) pim_cwd="/workspace\${PWD#"$PIM_WORKSPACE"}" ;; *) printf '%s\\n' 'pim: start in the computer workspace' >&2; return 2 ;; esac
 printf '${PREFIX}'
 { printf '%s\\000' "$pim_cwd"; printf '%s\\000' "$@"; } | base64 | tr -d '\\n'
 printf '\\n'
 return ${PIM_CLI_EXIT}
}
`;

export type ComputerCliRequest =
 | { operation: "file-list"; path: string }
 | { operation: "file-read"; path: string }
 | { operation: "file-write"; path: string; expectedRevision: string; text: string }
 | { operation: "skills-list" }
 | { operation: "skills-sync" }
 | { operation: "skills-reset"; name: string }
 | { operation: "list" }
 | { operation: "inspect"; root: string }
 | { operation: "open"; root: string; documentRoot?: string; document?: string };

function pathOf(value: string | undefined, cwd: string): string {
 if (!value || value.includes("\0")) throw new Error("A computer path is required.");
 const segments = (value.startsWith("/") ? value : `${cwd}/${value}`).split("/");
 const normalized: string[] = [];
 for (const segment of segments) {
  if (segment === "..") normalized.pop();
  else if (segment && segment !== ".") normalized.push(segment);
 }
 const path = `/${normalized.join("/")}`;
 if (path !== "/workspace" && !path.startsWith("/workspace/")) throw new Error("Paths must stay under /workspace.");
 return path;
}

/** Only a complete, bounded frame from a successfully terminated control request is admitted. Caller attribution is supplied by the shell tool, never this payload. */
export function computerCliRequest(stdout: string, exitCode: number | null): ComputerCliRequest | null {
 if (exitCode !== PIM_CLI_EXIT || !stdout.startsWith(PREFIX)) return null;
 if (stdout.length > 16_384 || !/^PIM-CONTROL-1:[A-Za-z0-9+/=]+\n?$/.test(stdout)) throw new Error("Malformed Pim control request. Run one pim command per shell call.");
 const bytes = Uint8Array.from(atob(stdout.slice(PREFIX.length).trim()), (c) => c.charCodeAt(0));
 const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
 if (!decoded.endsWith("\0")) throw new Error("Incomplete Pim control request.");
 const [cwdRaw, ...raw] = decoded.slice(0, -1).split("\0");
 const cwd = pathOf(cwdRaw, "/workspace");
 const args = raw.slice();
 if (((args[0] === "app" && ["list", "inspect"].includes(args[1] ?? "")) || (args[0] === "skills" && args[1] === "list")) && args.at(-1) === "--json") args.pop();
 if (args[0] === "files" && args[1] === "list" && args.length === 3) return { operation: "file-list", path: pathOf(args[2], cwd) };
 if (args[0] === "files" && args[1] === "read" && args.length === 3) return { operation: "file-read", path: pathOf(args[2], cwd) };
 if (args[0] === "files" && args[1] === "write" && args.length === 7 && args[3] === "--expected" && args[5] === "--text" && args[4]) return { operation: "file-write", path: pathOf(args[2], cwd), expectedRevision: args[4], text: args[6]! };
 if (args[0] === "skills" && args[1] === "list" && args.length === 2) return { operation: "skills-list" };
 if (args[0] === "skills" && args[1] === "sync" && args.length === 2) return { operation: "skills-sync" };
 if (args[0] === "skills" && args[1] === "reset" && args.length === 3 && /^[a-z0-9][a-z0-9-]*$/.test(args[2]!)) return { operation: "skills-reset", name: args[2]! };
 if (args[0] === "app" && args[1] === "list" && args.length === 2) return { operation: "list" };
 if (args[0] === "app" && args[1] === "inspect" && args.length === 3) return { operation: "inspect", root: pathOf(args[2], cwd) };
 if (args[0] === "app" && args[1] === "open" && (args.length === 3 || (args.length === 5 && args[3] === "--data-root"))) return { operation: "open", root: pathOf(args[2], cwd), ...(args[4] ? { documentRoot: pathOf(args[4], cwd) } : {}) };
 if (args[0] === "open" && args[2] === "--with" && args.length === 4) return { operation: "open", root: pathOf(args[3], cwd), document: pathOf(args[1], cwd) };
 throw new Error(`Unknown Pim command. Usage: ${PIM_CLI_USAGE}`);
}
