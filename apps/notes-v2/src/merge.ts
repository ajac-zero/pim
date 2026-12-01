import { merge } from "node-diff3";

export function mergeText(
  original: string,
  local: string,
  remote: string,
): string | null {
  if (local === remote || remote === original) return local;
  if (local === original) return remote;
  // Keep line terminators as tokens so the final newline is preserved exactly.
  const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const result = merge(lines(local), lines(original), lines(remote));
  return result.conflict ? null : result.result.join("");
}
