# Pim Slab icons

## Origin

Slab is Pim's original SVG icon set, drawn for its web UI from the owner's approved Slab / Pressed specification. The drawings are centerline geometry, not traced or modified library icons. The working method is to audit and deduplicate metaphors, establish shared parts, draw neighbors together, generate silhouettes, and inspect every icon at its actual display size as well as enlarged before using it. The source drawings live in `web/scripts/slab-utilities.mjs` and `web/scripts/slab-symbols.mjs`; generated React exports live in `web/src/components/icons/`.

## Rules

- The canvas is `viewBox="0 0 24 24"`, with `fill="none"` on the SVG. Use only `currentColor`. Primary stroke width `SW` is `1.85` units and extrusion `DEPTH` is `1.55`: at the 16px size controls use, that is a 1.23px stroke and a 2.27px slab, bold enough on dark themes without swallowing small counters. Heavier values closed the interiors of multi-part icons at 16px. Keep interior detail to a few bold curves, since anything finer blurs at 16px: a globe is an outline, an equator and one meridian, not a grid. Leave at least one stroke of open counter inside every loop and between neighboring parts. All detail strokes have round caps and joins.
- Aim for centerlines within x=3–21 and y=3–19.5. Appendages may approach the edge, but every painted pixel in both states must fit within 24×24. Reserve `SW / 2 + DEPTH` (about 2.5 units) below the source drawing. The render script checks ink outside the view box, not just the clipped output.
- Use 2-unit corners for ordinary panels, 3-unit corners for soft bodies, and smooth curves for organic forms. Avoid details separated by less than one stroke, and size a front panel (Copy) so its interior stays clearly open above the slab. Circles and pointed silhouettes may optically overshoot their rectangular neighbors, but should not look heavier. Center the combined frame and depth, not just the original centerline.
- Every closed outer body becomes one filled even-odd frame, with a vertical extrusion straight down. Union overlapping outer silhouettes before offsetting, so internal construction seams disappear. Keep inner details and external appendages as ordinary `SW` strokes; they do not get an extrusion of their own.
- Open icons (arrows, chevrons, check, X, plus, minus, menu, spinner) use rounded `SW` strokes without a fake closed body. Their pressed drawing still shifts down by `DEPTH`. The exception is a drawing with a `solid` path (Activity): a pulse is a lone thin line that looks light beside its neighbors, so its stroked outline is filled and extruded like a body.
- Pressed removes the depth and shifts the entire drawing, including details and appendages, down by `DEPTH` (1.55 units, the `translate` in `pim-icon.tsx` and `--pim-icon-shift` in `app.css`). Swap silhouettes immediately, without crossfading or easing, so there is never a double edge. This also needs no reduced-motion exception.
- Brand marks, Pim's wordmark, uploaded images, emoji, data charts, countdown rings, context meters, and SVG content supplied by people or agents are not utility icons and keep their own drawing rules.

## Exact extrusion pipeline

The generator uses `paper` and `paperjs-offset` as development dependencies. `outerUnion` is the union of closed centerline silhouettes. Do not replace the sweep with only two translated copies: their union pinches curved side walls.

```js
const SW = 1.85;
const DEPTH = 1.55;
const solidBody = PaperOffset.offset(outerUnion, SW / 2, { join: 'round' });
const innerHole = PaperOffset.offset(outerUnion, -SW / 2, { join: 'round' });

// True vertical extrusion sweep (Minkowski sum with [0, DEPTH]).
function extrudeDown(shape, depth, steps = 16) {
  let acc = shape.clone();
  for (let i = 1; i <= steps; i++) {
    const shifted = shape.clone();
    shifted.translate(new paper.Point(0, (depth * i) / steps));
    const next = acc.unite(shifted);
    acc.remove(); shifted.remove();
    acc = next;
  }
  return acc;
}

const extrudedBody = extrudeDown(solidBody, DEPTH, 16);
const slabFrame = extrudedBody.subtract(innerHole);
const pressedFrame = solidBody.subtract(innerHole);
```

Resting frames render as a single `<path d={frameD} fill="currentColor" fillRule="evenodd" />`. Pressed frames and details render inside `<g transform="translate(0 1.55)">`. No Paper code runs in the browser. Device notification symbols use the same resting drawings, with the pressed layer hidden even without page CSS. Lucide remains a dependency only for the separate JSX app runtime that exposes it to apps built inside Pim; it is not Pim's UI icon source.

## Using and extending

Import from `~/components/icons`. Named exports such as `SearchIcon`, `BellIcon`, `ChatNewIcon`, `PlugIcon`, `TerminalIcon`, `MonitorIcon`, `FolderIcon`, and `SettingsIcon` accept `PimIconProps` (standard SVG props, a `size`, a forwarded SVG ref, and optional `pressed`). Existing short names remain aliases where appropriate; `PenLine` and `Pencil` share one drawing. There is one drawing per metaphor, not per screen or theme, including Pixel.

Use 16–20px for controls, 24px for menus and headers, and 32–40px for agent tiles. CSS sizing classes keep working. Decorative icons default to `aria-hidden="true"`; a label, labelled-by reference, or child title makes the SVG available to assistive technology. Label icon-only buttons on the button itself.

Inside enabled `button`, `[role="button"]`, `a[href]`, `[role="menuitem"]`, `[role="tab"]` and `summary` elements, CSS selects Pressed on `:active` or `aria-pressed="true"`. Space uses the browser's native active state on buttons. Custom role-buttons remain responsible for their keyboard interaction and can set `pressed` explicitly. `pressed={true}` forces Pressed; `pressed={false}` forces Rest; omit it for automatic behavior. Disabled controls (`:disabled` or `aria-disabled="true"`) do not auto-press. One SVG preserves the layout box; closed drawings have two groups and open drawings only one. There are no IDs or nested SVGs.

Shared parts include rounded panels (Terminal / AppWindow / Monitor), folded files, circles (Search / Clock / Help), plug bodies, and user silhouettes. For a new icon, compare at least three neighbors: Search for curved side walls and handle weight, Bell for a curved brim and external parts, and Terminal for panel corners and internal spacing. File variants must keep the same folded silhouette; action arrows must keep the same span and stroke as Plus and Check.

Regenerate with `node web/scripts/build-slab-icons.mjs`, then format and organize the generated module with `pnpm --filter pim-web exec biome check --write src/components/icons/index.ts`. Render with `node web/scripts/render-slab-icons.mjs [output-directory]`. The default output is the ignored `.amp/in/orb-backup/slab-sheets/` directory. Inspect all PNGs: batches of at most 24, light and dark, both states at 84px, and 16px enlarged 4× using nearest-neighbor, looking in particular for counters that close up into a blob at 16px. Resolve clipping, crowded details, uneven visual weight and extrusion seams before reviewing the app sidebar, chat and pressed controls in a browser.
