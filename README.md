# Semantic Dark

A local-first Chrome Manifest V3 extension for semantic dark-mode rendering. It
avoids a whole-page inversion filter: HTML colors, CSS gradients, SVG paint
relationships, raster diagrams, and ordinary images take separate paths.

## What works now

- HTML backgrounds, surfaces, text, borders, decoration, and caret colors use
  WebKit's public `apple-invert-lightness()` color transform through reversible
  extension-owned CSS variables. An HSL half-turn followed by the fixed sRGB
  matrix replaces the old role-specific lightness bands.
- Generated `::before`/`::after` surfaces, gradients, text, and borders use the
  same semantic mapping. Common path-local pointer and keyboard-focus state
  changes are re-sampled before their first rendered frame.
- Dynamic pages stay dark across interactions. Class changes and inserted
  content are remapped before the next paint (a 16 ms budget within a second of
  user input, 8 ms for ambient mutations; the rest continues at idle time), and
  CSSOM or palette changes remap each element in place instead of first
  restoring its authored light colors.
- CSS gradients keep their geometry and transparent gutters while solid color
  stops are remapped. Text contrast is checked across the mapped luminance range, including inherited
  and pseudo-element text. If no foreground can pass that range, a dark overlay
  preserves gradient geometry while making the text readable.
- Text contrast is constrained to at least 4.5:1; important non-text colors use
  a 3:1 floor. The matrix keeps colors recognizable; any necessary contrast
  correction adjusts OKLCH lightness rather than imposing a new role palette.
- Mapped surfaces keep at least a subtle 1.12:1 separation from the configured
  canvas, and their authored lightness order remains monotonic. This preserves
  card, table-band, and callout hierarchy without turning every region gray.
- Inline SVG text is handled as a paint group. `fill`, `stroke`, `paint-order`,
  and `stroke-width` are interpreted together, so a white background halo
  becomes a dark halo instead of a thick white outline.
- SVG presentation attributes, author CSS, inheritance, `currentColor`, local
  gradient stops, repeated chart colors, and large backdrop rectangles have
  targeted handling and exact restore journals.
- Raster assets are classified as photo, icon, diagram, screenshot, or unknown
  from bounded pixel statistics, then refined with local `alt`, title, role, and
  URL evidence. Unknown is a rejection state, not a fifth content class.
- High-confidence diagrams use an OKLab palette/region transform rather than a
  frame-wide invert. Palette colors use the shared WebKit transform; it preserves
  alpha, enforces contrast, and
  abstains when the pixel/background analysis is unsafe.
- Diagram computation runs in a dedicated worker behind an extension-origin
  host iframe. This keeps synchronous main-thread work below 1 ms in the E2E
  fixture and still works when the page sets `worker-src 'none'`.
- Open shadow roots and dynamically inserted DOM are observed. A small
  MAIN-world shim reports CSSOM and `attachShadow` changes to the isolated
  content script.
- Pages that already provide a dark appearance are detected from authored
  markers, `color-scheme` negotiation, and sampled foreground/surface evidence,
  then left untouched. Uncertain pages fail closed and can be overridden
  manually.
- When a still-light page exposes a reversible official dark-mode switch,
  automatic mode prefers that switch over the Semantic Dark transform. Generic
  flips cover `data-theme` / `data-color-mode` / `auto` / `system`, boolean
  `dark="false"`, light-to-dark root classes, and inert dark alternate
  stylesheets. Zhihu, Bilibili, and Juejin are seed hosts whose official CSS
  can turn on even when the light page has no `data-theme=light` yet. A marker
  we just wrote is not enough: the page must actually look dark, or the
  snapshot is restored and the transform lane runs. See
  [docs/OFFICIAL-THEME.md](docs/OFFICIAL-THEME.md). Sites whose switch is still
  unknown are listed in
  [docs/MANUS-OFFICIAL-THEME-HANDOFF.md](docs/MANUS-OFFICIAL-THEME-HANDOFF.md).
- Automatic mode follows the system appearance: it remains inactive in light
  mode and transforms eligible pages only while the system uses dark mode.
- Per-site automatic/manual mode, background, and contrast settings are stored
  locally. Stop, palette change, and popup disable restore the original
  DOM/SVG/image state and revoke generated Blob URLs.

By default, processing stays inside the browser. To classify an image the page
cannot read (served without CORS headers), the service worker re-requests that
image URL without cookies or a referrer and uses the pixels in memory only.
Experimental local logo repair sends only bounded pixels, background colors and
numeric hints to the loopback companion, never a cloud endpoint. See [PRIVACY.md](PRIVACY.md) for the data boundary.

## Load it in Chrome

```bash
pnpm install
pnpm build
```

Open `chrome://extensions`, enable Developer mode, choose **Load unpacked**, and
select the generated `dist/` directory.

## Verify

```bash
pnpm verify
pnpm e2e
```

E2E requires a locally installed Chrome. macOS uses the standard application
path automatically; elsewhere set `CHROME_PATH=/absolute/path/to/chrome`.

The E2E test starts a local fixture with a strict worker CSP, launches a
temporary system-Chrome profile with only this extension, checks
DOM/SVG/gradient/pseudo-element contrast, exercises hover-state restoration,
confirms system light/dark changes restore and reapply the transformation,
confirms authored dark pages remain untouched, prefers a page's official dark
switch when one exists, audits popup target sizes in
light and dark appearances, measures raster-worker timing, toggles the site
through the real popup, and writes screenshots to `artifacts/`.

## Asset decision interface

`ImageThemeEngine` separates observation, action selection and execution. The
shipped default is still the deterministic feature router. An optional local
`AssetDecisionProvider` receives bounded source RGBA (long edge at most 128 px),
classification features, source identity, configured canvas and observed element /
parent background colors. Those background samples are not a full compositor
backdrop reconstruction.

The versioned action contract supports `keep`, `dim`, `monochrome`, `diagram`
(the Apple-mapped palette executor), and a white `backplate` for eligible
transparent artwork. The existing eligibility gate stays outside provider
control. Providers select actions, not arbitrary CSS or RGB. Invalid responses,
errors and the 500 ms deadline fall back to preserving the asset. Disable,
resource replacement, detachment and changed sampled backgrounds invalidate
late results, including worker output. Stale observations are debounced and
reobserved instead of leaving the asset permanently unprocessed. Backplates leave image pixels untouched
and restore by removing the extension's marker.

Version 0.4.1 adds a numeric visibility check for transparent logos on known
solid backdrops. A dark logo that cannot reach 3:1 contrast gets a white backing
when that backing meets the threshold, without any model call. A model-selected
backing that would hide bright logo strokes is rejected.

The popup's **Local logo repair (experimental)** switch is per host and off by
default. It enables a real local companion for transparent colored logos and
for large bright raster figures (white-paper diagrams and screenshots); other
images keep their normal processing. The outer policy still decides which
actions the companion may choose, and confident photos never get a diagram
recolor. The companion uses already-installed,
validated OneJev weights, keeps at most 32 input-hash decisions in memory, and
has an explicit call cap. No weights are bundled or downloaded automatically.
Unavailable, busy or slow companions preserve the image. Turning the switch off
cancels page work; stop the companion separately to release its model memory.

See [System 1 integration and evidence](docs/SYSTEM1-V041.md) for the launch
command, actual-model E2E and remaining quality/latency limits. New-input model
utility has not been established by this small diagnostic; the successful cache
path must not be reported as uncached inference performance.

## ML status

The installed extension uses a deterministic visual-feature router with an
explicit safety gate. The repository also contains the audited experiment code
and pinned source manifest under `ml/`: source/content leakage guards, a
14,180-parameter RGBA CNN, prediction-v2 contracts, validation-only OOD
threshold selection, and ONNX export. Corpus and run artifacts intentionally
stay under `~/scratch-data` rather than in the source tree.

The first controlled run found that a pure CNN classifies known assets well but
is not a reliable rejection mechanism. The best offline design keeps the
heuristic safety gate and uses a 5.8 KB linear router over the existing visual
features for known-class routing; it slightly beat the CNN hybrid without an
ONNX runtime. It remains offline until a genuinely cross-site corpus verifies
the result. See [BENCHMARK.md](BENCHMARK.md) for exact numbers and limitations;
see [ml/README.md](ml/README.md) for CNN reproduction.

Historical paired-theme evaluation retains the frozen pre-matrix role mapper;
those reports do not describe the current matrix-based runtime.

The model, if eventually adopted, will only choose a routing policy. Final
colors remain governed by the deterministic contrast and palette solvers.
The [development plan](PLAN.md) explains the deliberately small paired-theme
testbed and the evidence required before any device model can affect rendering.

## Known boundaries

- Cross-origin stylesheet fetching and recursive `@import` rewriting are not
  implemented.
- Pseudo-elements other than `::before`/`::after`, closed/UA shadow roots,
  external SVG internals, bitmap CSS background images, canvas, WebGL, and
  video are not semantically rewritten. Computed CSS gradients are supported.
- Cross-origin images without CORS headers are classified from a bounded
  service-worker fetch (2 MiB, no credentials, public hosts only, each redirect hop
  re-checked). Their pixels are never written back to the page, so
  diagrams among them get a CSS filter instead of the palette-aware raster
  recolor. Images the relay cannot fetch are left unchanged.
- An authored dark component inside a light page (dark navbar, code block,
  footer, large modal scrim) is kept dark when it carries readable light text;
  the detection is heuristic and samples a bounded number of descendants.
- Interaction refresh is deliberately bounded to the composed event path and
  small direct-child sets. Deep descendant or broad sibling selectors driven
  only by `:hover`/`:focus` can still require a later CSS-selector-aware pass.
- Source-probe transition suppression is document-scoped. Open shadow content
  is mapped, but an authored color transition inside it may still play while
  automatic mode activates or restores the site's own theme.
- Animated SVG paint mutations are not fully journaled yet.
- Raster recoloring currently reads and re-encodes the full same-origin image;
  it has a one-megapixel cap and runs asynchronously. Wall time varies with
  Chrome and hardware; the tested integration path keeps synchronous
  main-thread work below 2 ms.
- Broad `<all_urls>` host access is suitable for local testing. Store release
  needs an explicit permission/onboarding design and a privacy review.

## License

[MIT](LICENSE), with the WebKit-derived color transform under its retained
BSD-style notice in [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt). That notice
is also included in `dist/`. This uses the public legacy transform, not the
private Safari 27.3 Adaptive Dark Mode controller.
