/** Review every drawing in both states, at 84px and at 16px enlarged 4× without smoothing. */
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Resvg } from "@resvg/resvg-js";
import sharp from "sharp";
import { DEPTH, geometry, SW } from "./build-slab-icons.mjs";

const out = resolve(process.argv[2] ?? ".amp/in/orb-backup/slab-sheets");
await mkdir(out, { recursive: true });
const entries = Object.entries(geometry);
const width = 1280;
const tileWidth = 320;
const tileHeight = 210;
const header = 64;
const clipped = [];
const iconOptions = { font: { loadSystemFonts: false } };

function drawingSVG(drawing, pressed, size, color, padded = false) {
  const frame = pressed ? drawing.pressed : drawing.frame;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="${padded ? "-12 -12 48 48" : "0 0 24 24"}" fill="none" color="${color}" stroke-width="${SW}" stroke-linecap="round" stroke-linejoin="round"><g transform="translate(0 ${pressed ? DEPTH : 0})">${frame ? `<path d="${frame}" fill="currentColor" fill-rule="evenodd"/>` : ""}${drawing.strokes ? `<path d="${drawing.strokes}" stroke="currentColor"/>` : ""}</g></svg>`;
}

// Rasterize beyond the view box as well: SVG clipping must not hide a geometry error.
for (const [name, drawing] of entries) {
  for (const pressed of [false, true]) {
    const image = new Resvg(drawingSVG(drawing, pressed, 480, "#000", true), iconOptions).render();
    const rgba = image.pixels;
    let bounds = [480, 480, 0, 0];
    for (let y = 0; y < 480; y++) for (let x = 0; x < 480; x++) {
      if (rgba[(y * 480 + x) * 4 + 3] > 16) {
        bounds = [Math.min(bounds[0], x), Math.min(bounds[1], y), Math.max(bounds[2], x), Math.max(bounds[3], y)];
      }
    }
    if (bounds[0] < 120 || bounds[1] < 120 || bounds[2] >= 360 || bounds[3] >= 360)
      clipped.push({ name, pressed, bounds: bounds.map((n) => (n - 120) / 10) });
  }
}

for (const [mode, background, color] of [["light", "#fafafa", "#24262d"], ["dark", "#191c26", "#e1e4ed"]]) {
  for (let start = 0; start < entries.length; start += 24) {
    const batch = entries.slice(start, start + 24);
    const height = header + Math.ceil(batch.length / 4) * tileHeight;
    const layers = [];
    const labels = [`<text x="20" y="25" font-size="18">Slab · ${mode} · ${start + 1}–${start + batch.length} / ${entries.length}</text><text x="20" y="48" font-size="12">Each tile: Rest / Pressed at 84px, then 16px × 4 nearest-neighbor. SW = ${SW}, depth = ${DEPTH}.</text>`];
    for (const [i, [name, drawing]] of batch.entries()) {
      const left = (i % 4) * tileWidth;
      const top = header + Math.floor(i / 4) * tileHeight;
      labels.push(`<text x="${left + 20}" y="${top + 18}" font-size="14">${name}</text>`);
      for (const [j, pressed] of [false, true].entries()) {
        const large = new Resvg(drawingSVG(drawing, pressed, 84, color), iconOptions).render().asPng();
        const small = new Resvg(drawingSVG(drawing, pressed, 16, color), iconOptions).render().asPng();
        layers.push({ input: large, left: left + 40 + j * 150, top: top + 30 });
        layers.push({ input: await sharp(small).resize(64, 64, { kernel: "nearest" }).png().toBuffer(), left: left + 52 + j * 150, top: top + 130 });
      }
    }
    const labelSVG = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><g fill="${color}" font-family="Inter, sans-serif">${labels.join("")}</g></svg>`;
    layers.push({ input: new Resvg(labelSVG).render().asPng(), left: 0, top: 0 });
    await sharp({ create: { width, height, channels: 4, background } }).composite(layers).png().toFile(`${out}/${mode}-${start / 24 + 1}.png`);
  }
}
await writeFile(`${out}/bounds.json`, JSON.stringify(clipped, null, 2));
console.log(`Rendered ${entries.length} icons, both states, both sizes, both modes to ${out}.`);
if (clipped.length) {
  console.error("Geometry outside 24×24:", clipped);
  process.exitCode = 1;
} else {
  console.log("All resting and pressed ink fits inside 24×24.");
}
