/**
 * The text an OSC 52 sequence asks the terminal to put on the clipboard (`52;<selection>;<base64>`, the payload xterm.js hands
 * its handler), or null for a clipboard query (`?`), an empty or malformed payload, which are not copies. The bytes are UTF-8.
 */
export function decodeOsc52(data: string): string | null {
  const payload = data.slice(data.indexOf(";") + 1).trim();
  if (!payload || payload === "?") return null;
  try {
    const bytes = Uint8Array.from(atob(payload), (c) => c.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}
