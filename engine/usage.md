# Liquid Glass Engine: Usage

A WebGPU liquid-glass renderer for DOM pages. Hosts (`<button>`, `<div>`, `<nav>`, ...) stay normal, accessible elements; the engine paints refracting, frosted, dispersive glass behind them, pinned to the host (target: at most 1 CSS px of drift, every frame, including scroll, sticky/fixed hosts and resize).

## What is included

```
engine/glass-engine.js       the engine (window.LiquidGlass). Vanilla JS, no build, no deps.
engine/glass-components.js   optional component layer (window.LiquidGlassUI): button, badge, card,
                             toggle, slider, tabs, navbar, sheet, popover, field, generic glass.
engine/components.html       full responsive demo page built only from the components
                             (?bg=coral|grid|stripes|checker|text|mixed|photo|video, ?debug=1).
engine/assets/backgrounds.js window.LGBackgrounds: seeded procedural patterned backgrounds (demo helper).
engine/examples.html         small API demo.
```

Requirements: a WebGPU browser (Chrome/Edge, Safari 18+, recent Firefox) on a secure context (`https://` or `http://localhost`; a plain LAN `http://` IP hides `navigator.gpu`). Without WebGPU the engine switches to a CSS `backdrop-filter` fallback (see [No WebGPU](#no-webgpu)).

## Quick start

```html
<script src="engine/glass-engine.js"></script>
<script src="engine/glass-components.js"></script> <!-- optional -->

<nav id="nav" data-glass="navbar">...</nav>
<button data-glass="button" data-variant="prominent">Book</button>

<script>
  const glass = new LiquidGlass({
    background: "bg.jpg",            // URL | Image | Canvas | Video | Blob | ImageBitmap
    backgroundScroll: true,          // fill width, pan with scroll (page-long backgrounds)
  });

  // Low level: any element becomes glass.
  const slab = glass.attach(document.querySelector("#cta"), { shape: "pill", refract: 1.6 });

  // Components: declarative via data-glass attributes (watches DOM changes).
  const ui = LiquidGlassUI(glass, { accent: "#0a84ff" });
  ui.mount();
</script>
```

The API is synchronous: call `attach()` immediately. Rendering starts once the GPU device and background are ready (`await glass.ready`, `await glass.firstFrame` if you need to wait). Until the first GPU frame hosts show CSS glass.

## Engine API

### `new LiquidGlass(options)`

| Option | Default | Meaning |
|---|---|---|
| `container` | `document.body` | Element the canvases are inserted into. |
| `background` | none | Background source (see [Backgrounds](#backgrounds-and-media)). |
| `backgroundScroll` | `false` | Legacy shorthand for `{fit:"width", attachment:"scroll"}`. |
| `fit`, `attachment`, `repeat`, `position`, `parallax`, `dynamic`, `quality`, `maxSize` | see below | Background options, also accepted here. |
| `zIndex` | `0` | z-index of the engine canvas. |
| `pixelRatio` / `maxPixelRatio` | tier cap (1.5 mobile, 2 otherwise) | Override or cap DPR. |
| `pixelBudget` | tier budget | Device px per layer cap (`Infinity` = off). |
| `tier` (alias `quality`) | `"auto"` | `"auto" \| "mobile" \| "balanced" \| "high"`. |
| `fpsWarn` | `24` | Console warning if drawn-frame average falls below this fps (0 = off). |
| `touchPressDelay` | `100` | ms a touch/pen press must be held (moving < 10 px) before the `active` state shows, so scroll flicks don't flash pressed glass. `0` = instant press. |
| `frameBudget` | `12` | ms engine cost per frame before render scale steps down. |
| `adaptiveResolution` | `true` | Allow automatic render-scale reduction. The old engine option `adaptive` still works but is deprecated (one console warning): it clashes with the per-slab `adaptive` param (background-aware glass). |
| `fixedBackdrop` | `"bg"` | `"dom"`: `position:fixed` hosts without an explicit `backdrop` use the DOM backdrop (exact while scrolling, see Guidelines). |
| `progressiveMips` | `false` | Opt-in: build a large static background's blur pyramid over several frames instead of one shot. Measured on a 4096 px canvas (laptop), it was slower (max frame 37-46 ms vs 13.5-14.9 ms one-shot), because the full-size first resample still lands in one frame, so it is off by default. No rAF once done either way. |
| `domRefraction` | `false` | Bend live page content behind `backdrop:"dom"` slabs, not just blur it. Chromium only. See [Refracting live content](#refracting-live-content). |
| `fallback` | `"css"` | `"css"` or `"none"`: CSS glass when WebGPU is unavailable. |
| `reducedMotion` | `"auto"` | `"auto" \| true \| false`. |
| `scrollSync`, `overlayZ` | auto | Layer tuning (advanced). |
| `debug` | none | `{outlines:true}` paints a magenta SDF outline per slab. |
| `maxSlabs` | 4096 | Soft cap; `attach()` refuses beyond it. The renderer culls to the visible set, so hundreds of slabs are fine. |

### Slabs

- `engine.attach(el, options) -> slab`. Attaching an already-attached element merges options and returns the same slab. Returns `null` (with a warning) for non-elements or past `maxSlabs`.
- `engine.update(slab, options)` or `slab.update(options)`. Any param, `shape`, `transition`, `hover/active/focus/states`, `responsive`, `layer`, `backdrop`, `z`, `parent`, `radius:"auto"`, `track`. A param set to `null` reverts to its default; `hover:null` clears that state.
- `engine.detach(slab)`: removes glass, restores the host's inline styles. The element stays in the DOM.
- `engine.button({text, parent, onClick, shape, className, ...options}) -> {element, slab}`.
- `engine.card({content, html, parent, shape, className, ...options}) -> {element, slab}`. `content` (Node, text, or an array of those) is inserted safely (text as `textContent`). `html` is kept for TRUSTED markup only (it is `innerHTML`; never pass user input).
- `engine.group(elements, {axis:"horizontal"|"vertical", loop:true}) -> {elements, destroy()}`: arrow keys, Home and End move focus.
- `engine.getInstanceRects()`: last rendered rect of every drawn slab in viewport px (use it to measure drift against `getBoundingClientRect()`).
- `engine.destroy()`: removes canvases and listeners, restores hosts. Safe to call even while backgrounds are still loading.

### Slab methods

| Method | Purpose |
|---|---|
| `slab.update(opts)` | See above. |
| `slab.setState(name, on=true)` / `slab.getState(name)` | Switch a named state (`hover`, `active`, `focus`, or custom from `states:{...}`). Priority is the order given; `active > hover > focus`. |
| `slab.animateTo(target, opts)` | Drive the glass (and, with `sync` (default), the host's CSS `translate`/`scale`) with a dt-based spring or tween. `target`: `{x,y,w,h}` (viewport px; `space:"doc"` for document px) or `{rectOf: el}` to follow an element's live rect; may also carry `radius`/`radii` and any visual param. `opts`: `{stiffness, damping}` or `{spring:{...}}`, or `{duration, easing}`, `{deform: true\|number}` (velocity squash/stretch), `{instant}`, `{sync:false}`. Returns `Promise<boolean>` (true = settled). Damping is a ratio (1 = critical). Reduced motion makes it critically damped. |
| `slab.setGeometry(rect, opts)` | `animateTo` with `instant:true`; `null` releases. |
| `slab.release()` | Stop driving; geometry follows the DOM again. `slab.driven` tells whether driven. |
| `slab.track(ms=500)` | Ask the engine to re-measure this slab every frame for a while (use for CSS animations the engine cannot detect). `attach(el, {track:"always"})` tracks permanently. |

### Backgrounds and media

The glass refracts the engine's background texture, not live DOM. To get glass over arbitrary page content, either use a page-sized background (a canvas you paint, a photo) or register media elements as content (below).

- `engine.setBackground(src, opts)`: URL string (fetched, decoded off-thread), `HTMLImageElement`, `HTMLCanvasElement`, `HTMLVideoElement` (uploaded on each new video frame; paused video costs nothing), `Blob`, `ImageBitmap`, `OffscreenCanvas`. The previous background is kept if loading fails (an `error` event fires). The newest request always wins.
- `engine.setBackgroundOptions(opts)`: change mapping without re-uploading.
- `engine.invalidateBackground()` (alias `refreshBackground()`): re-upload a canvas you mutated. `{dynamic:true}` re-uploads every frame.

Background options:

| Option | Values | Default |
|---|---|---|
| `fit` | `cover \| contain \| stretch \| repeat \| width` | `cover` |
| `attachment` | `fixed \| scroll \| parallax` (+ `parallax: 0..1`, or `"parallax(0.3)"`, or a number) | `fixed` |
| `repeat` | `mirror \| clamp \| repeat` | `mirror` (no edge smear) |
| `position` | `[x,y]`, keywords, or percentages | centre |
| `dynamic`, `quality`, `maxSize` | live source, tier override, texture size cap | auto |

Content layers (images/video that glass must refract, e.g. a carousel):

```js
if (glass.capabilities.content) {
  const h = glass.addContent(imgOrVideoOrCanvas, { hide: true }); // hide:false keeps the DOM copy visible
  h.refresh();   // after mutating a canvas / swapping an image
  h.remove();    // same as glass.removeContent(el)
}
```

`addContent` accepts `<img>`, `<video>`, `<canvas>` (throws otherwise). The engine paints the media under the glass and makes the DOM copy transparent (unless `hide:false`); overflow-clipping ancestors (carousel viewports) clip it. `refreshContent(el)` re-uploads.

### Events and observability

```js
glass.on("ready", e => {});                    // backend decided
glass.on("frame", ({now, dt, cpuMs, instances, rects}) => {}); // after submit
glass.on("error", ({type, message, error}) => {});  // types include init, gpu, background, device-lost
glass.on("layout", ({epoch}) => {});           // viewport / layout epoch changed
glass.on("beforeframe", ({now, dt}) => {});    // start of each engine frame, before measuring (move hosts here for zero lag)
glass.on("restored", e => {});                 // device recovered after loss
glass.on("tone", ({slab, host, tone, lum, backdrop}) => {}); // adaptive slab flipped light/dark
glass.off(evt, fn);
```

- `engine.ready`, `engine.firstFrame`: Promises (they resolve, never reject; check `stats.backend`).
- `engine.stats`: `backend` (`"pending" | "webgpu" | "css-fallback" | "none"`), `adapter`, `tier`, `dpr`, `effectiveDpr`, `renderScale`, `fps`, `lastCpuMs`, `slabsTotal`, `slabsVisible`, `instancesDrawn`, `draws`, `gpuErrors`, `deviceLosses`, background stats (`bgUploads`, `bgTexSize`, `bgBytes`, `bgTier`, ...), content stats (`contents`, ...).
- `engine.capabilities`: `{renderer, drive, overlay, scrollBand, maxSlabs, params:[...], content}`. Feature-detect with it (e.g. `capabilities.content` before `addContent`).
- `engine.debug.outlines = true`: magenta SDF outline; compare with the host's own outline to verify alignment.
- `engine.relayout()`: force a re-measure after changes the engine cannot see.
- `LiquidGlass.PARAM_SPEC`, `LiquidGlass.SHAPE_DEFAULTS`, `LiquidGlass.parseColor`, `window.LiquidGlassParams` (keys): for building parameter panels.

### Background-aware glass

Set `adaptive` (0..1, or `true`/`false` as shorthand for 1/0, e.g. `attach(el, {adaptive: true})`) on a slab (`attach(el, {adaptive: 1})`, `slab.update({adaptive: 0.6})`, or `data-glass-params="adaptive:1"`). The engine then:

- samples the average backdrop colour under the slab on the GPU (a 4x4 grid read from the Gaussian mip pyramid, so `addContent()` media counts), reads it back asynchronously (ring of 3 buffers, never blocks a frame), and only when the slab or the backdrop moved or changed (throttled to about 12 Hz);
- shifts the glass toward light or dark glass: on a light backdrop less white lift, a slight dark tint and a darker rim; on a dark backdrop more lift and a stronger specular. The value is critically damped (about 0.4 s) and fades in, so there are no pops;
- sets `--lg-bg-lum` (0..1, damped) and `data-lg-tone="light|dark"` on the host. `light` means the backdrop is bright, so use dark text (hysteresis 0.46/0.58 plus a 90 ms debounce, no flicker);
- fires `glass.on("tone", fn)` on every flip, and exposes `slab.backdrop = {lum, r, g, b, minLum, maxLum, chroma, tone}`.

```css
.card[data-lg-tone=light] { color: #0d1218; }
.card[data-lg-tone=dark]  { color: #fff; }
.card { transition: color .18s; }
```

Feature-detect with `engine.capabilities.bgAware`. Stats: `stats.bgAwareRuns`, `stats.bgAwareCpuMs`. Idle stays at 0 rAF. In the CSS fallback (no WebGPU) the attributes are never set: style the default (no `data-lg-tone`) state for good contrast. Up to 256 adaptive slabs are sampled per pass. Demo: the "Background-aware glass" section of `components.html`.

### Refracting live content

The shader can only sample the engine's own background: browsers do not let a script read how the page was painted, so `backdrop:"dom"` slabs (pinned navbars and the like) show a CSS blur under the engine's rim. With `new LiquidGlass({domRefraction: true})` the browser does the bending instead: each such slab gets an SVG displacement filter in `backdrop-filter`, using the same rule as the shader.

- Uses the slab's `refract`, `curve`, `dispersion` and `frost` (`frost: 0..1` keeps it clear), and its CSS `border-radius`.
- Chromium only (Chrome, Edge). Elsewhere, and without WebGPU, the plain blur remains.
- Only the outermost slab refracts; nested slabs (a tab indicator, a toggle thumb) keep the blur so the bend is not applied twice.
- It is an approximation of the shader: no mip-pyramid frost, and the colour split is constant across the rim rather than fading with `proximity^1.8`.
- Cost: one displacement map per refracting slab, redrawn after its size settles; the filter is only touched when size or optics change, not while it scrolls. Meant for a few small surfaces, not large panels.

```js
const glass = new LiquidGlass({ background, domRefraction: true });
glass.attach(navPill, { backdrop: "dom", refract: 1.1, curve: 3, dispersion: 0.4, frost: 0.8 });
```

### No WebGPU

When WebGPU is missing, `stats.backend` becomes `"css-fallback"`. Hosts get class `lg-fallback` and a CSS `backdrop-filter` blur/saturate with rim shading; radius, blur (from `frost`) and tint follow the slab's params, and the background is painted by a Canvas2D twin so glass stays visible and aligned (in band mode). The only console output is a "WebGPU not supported" notice. Refraction and dispersion are not available in this mode. `fallback:"none"` disables the styling. The 2D twin repaints on every `setBackground()` and `invalidateBackground()`, including a new canvas of the same size.

## Parameters

All parameters are plain numbers, accepted by `attach()`, state objects (`hover`, `active`, `focus`), and `update()`. They animate toward targets at `transition.rate`. Order of precedence: engine default, shape preset, your options, matching `responsive` override, `radius:"auto"`.

"Sentinel" params (default `-1`) mean "derive from the legacy param". Any value below 0 snaps instead of animating.

| Param | Range | Default | Visual effect |
|---|---|---|---|
| `corner` | 0..1 | 0.8 | Corner radius as a fraction of the short half-edge (1 = pill/circle). Legacy; overridden by the radii below. |
| `radiusTL`, `radiusTR`, `radiusBR`, `radiusBL` | -1..300 | -1 | Per-corner radius in CSS px (-1 = from `corner`). |
| `refract` | 0..5 | 0.98 | Refraction depth: how far the background is bent near the rim. |
| `curve` | 0.5..15 | 9.5 | Dome curvature. Higher concentrates refraction at the rim; lower bends the whole surface (lens look). |
| `blur` | 0..5 | 0.2 | Frost amount (legacy units; frost sigma = blur x 0.9 px). |
| `frost` | -1..60 | -1 | Frost sigma in CSS px (-1 = from `blur`). 0 = perfectly clear. |
| `dispersion` | 0..3 | 0.6 | Chromatic split (rainbow fringe) at the rim. |
| `border` | 0..1 | 0.25 | Rim highlight (legacy: width and brightness together). |
| `borderWidth` | -1..12 | -1 | Rim band width in CSS px (-1 = from `border`). |
| `borderBrightness` | -1..1 | -1 | Rim brightness added (-1 = from `border`). |
| `specular` | 0..1 | 0 | Strength of a directional rim light (sharp highlight on one side). |
| `specularAngle` | -180..180 | -45 | Light direction in degrees (0 = from the right, -90 = from the top). |
| `specularPower` | 1..64 | 8 | Specular tightness (higher = thinner highlight). |
| `tint` | 0..0.3 | 0.06 | Uniform white lift (legacy; helps visibility on dark backgrounds). |
| `tintR`, `tintG`, `tintB` | 0..1 | 1 | Tint colour channels. |
| `tintAmount` | 0..1 | 0 | Tint colour mix (alpha). 0 = no colour tint. |
| `saturation` | 0..3 | 1 | Vibrancy of what is seen through the glass (1 = unchanged). |
| `shadowDark` | 0..1 | 0.1 | Peak drop-shadow opacity at the edge. |
| `shadowSpread` | 0..3 | 0.4 | Shadow reach (x short half-edge). |
| `shadowThick` | 0.1..10 | 4.5 | Shadow falloff exponent (higher = tighter). |
| `opacity` | 0..1 | 1 | Whole-slab opacity. |
| `adaptive` | 0..1 | 0 | Background-aware glass (iOS 26 style). See [Background-aware glass](#background-aware-glass). 0 = off (no extra work, no change). |

Convenience inputs (normalised to the keys above): `shadow:{dark,spread,thick}`, `radius: px` (all corners; `"auto"` derives from the host's CSS `border-radius`), `radii:[tl,tr,br,bl]`, `tintColor: "#hex" | "rgb()" | any CSS colour | [r,g,b(,a)]` (alpha becomes `tintAmount` unless given), `tintAlpha` (alias of `tintAmount`). Also `scale` in state objects (CSS scale tween of the host).

Other attach options: `shape` (`square | rectangle | circle | pill | bar | card | tab | custom`; presets only set corner/blur/border), `hover/active/focus`, `states`, `transition: {duration, easing, rate}`, `responsive` (media-query overrides), `layer: "base" | "overlay"`, `backdrop: "bg" | "dom"`, `z`, `parent` (nested glass), `interactive:false` (no pointer/keyboard state handling), `track`.

### Presets

```js
const clear     = { frost: 0, refract: 2.8, curve: 5, dispersion: 2, border: 0.35, specular: 0.55, tint: 0.02, saturation: 1.15 };
const frosted   = { frost: 4, refract: 1.25, curve: 8, dispersion: 0.9, border: 0.34, tint: 0.12, saturation: 1.8 };
const tinted    = { frost: 1.5, refract: 2, curve: 6, tintColor: "#0a84ff", tintAmount: 0.38, specular: 0.5, saturation: 1.6 };
const dispersed = { frost: 0, refract: 3, curve: 4, dispersion: 3, border: 0.4, specular: 0.4 };
glass.attach(el, { shape: "card", ...clear });
```

The component materials (`regular`, `clear`, `thin`, `thick`, `prominent`) are tuned presets of the same kind.

## Components (`glass-components.js`)

`const ui = LiquidGlassUI(engine, {accent, budget, forceCss, drive:"auto"|"dom"|"engine", blurScale, overlay})`. Include it after the engine. Each factory returns a controller `{el, type, surfaces, slabs, get(), set(v), on(evt, fn) -> off, relayout(), destroy()}` and fires bubbling DOM events `lg:change`, `lg:input`, `lg:open`, `lg:close`.

Factories: `ui.button`, `ui.badge`, `ui.card`, `ui.toggle` (switch), `ui.slider` (range), `ui.tabs` (segmented), `ui.navbar` (tabbar), `ui.sheet` (modal), `ui.popover` (menu, tooltip), `ui.field` (search), `ui.glass(el, opts)` (generic panel). Utilities: `ui.mount(root, {observe})`, `ui.get(el|sel)`, `ui.move(el, container)`, `ui.relayout()`, `ui.alignment()` (drift per surface), `ui.stats()`, `ui.caps`, `ui.materials`, `ui.unmount()`, `ui.destroy()`.

Declarative attributes (after `ui.mount()`, which also watches added/removed nodes and `disabled`):

| Attribute | Meaning |
|---|---|
| `data-glass="button\|badge\|card\|toggle\|slider\|tabs\|segmented\|navbar\|sheet\|popover\|field\|glass"` | Component type. |
| `data-material="regular\|clear\|thin\|thick\|prominent"` | Look preset. |
| `data-variant="prominent"`, `data-tint="#hex"`, `data-accent="#hex"` | Tinted/accent look. |
| `data-glass-params="refract:2;shadow.dark:0.3;radii:32 32 6 6"` | Any params from the table. |
| `data-glass-sm`, `-md`, `-lg` | Param overrides below 640px, 640-1023px, 1024px and up. |
| `data-glass-priority="40"` | Higher priority gets engine glass first when over budget. |
| `data-glass-target="#id"` | Button opens/toggles that sheet or popover. |
| `data-glass-close` | Closes the enclosing sheet/popover. |
| `data-detents="0.6,0.94"`, `data-open-detent`, `data-modal="false"`, `data-place="side"` | Sheet options. |
| `data-collapse` | Navbar collapse behaviour. |
| `data-interactive`, `data-live`, `data-overlay` | Interactive card, aria-live badge, force overlay layer. |
| `data-glass-backdrop="dom"` | Container whose descendants refract live DOM/media (see Guidelines). |

Snippets:

```html
<button data-glass="button" data-variant="prominent">Book</button>
<span data-glass="badge" data-tint="#30d158">Live</span>
<div data-glass="card" data-material="thick" data-glass-params="radius:28">...</div>
<button data-glass="toggle" aria-checked="true" aria-label="Torch"></button>
<input type="range" min="0" max="100" value="40" data-glass="slider" aria-label="Depth">
<div data-glass="segmented" role="tablist"><button role="tab">Day</button><button role="tab">Night</button></div>
<nav data-glass="navbar">...</nav>
<div id="s" data-glass="sheet" data-detents="0.5,0.9">...</div>
<button data-glass="button" data-glass-target="#s">Open</button>
```

```js
const tabs = ui.tabs(el);      tabs.select("night", {animate: true});
const tg = ui.toggle(el);      tg.toggle();  tg.on("change", v => {});
const sh = ui.sheet(el);       sh.open(triggerEl);  sh.setDetent(0.9);  sh.close();
ui.badge(el).set("5");         // pulse
```

Touch and pen: a press becomes `active` (pressed look) only after a 100 ms hold with less than 10 px movement (`TOUCH_PRESS_MS` in the engine), so flicking to scroll does not flash the pressed state. Mouse presses are immediate.

Accessibility is built in: native buttons, `role="switch"` with `aria-checked`, native range kept on top of the glass thumb, tablist with arrow/Home/End keys, sheets with a focus trap, Esc and `inert` page, 44px touch targets, no hover on `(hover:none)`.

### Motion

- Liquid jiggle (spring overshoot, wobble, velocity squash/stretch) applies ONLY to toggle thumbs, slider thumbs and sliding tab/segmented indicators. While pressed or dragged they grow into a clear liquid pill (low frost, strong refraction and dispersion); on release they return to a small frosted REST look. The slider thumb stays on the track line (only X moves).
- Sheets, modals, popovers, menus, cards, buttons, navbars and hover/press are critically damped: no overshoot, no stretch.
- `prefers-reduced-motion` removes jiggle everywhere.
- Engine-driven motion is done through `animateTo`/`setGeometry` in the same frame as the host, so it never drifts.

## Backgrounds and media

- Glass shows refraction only when something with structure is behind it. Patterned backgrounds (grids, stripes, checkers, typography, coral-reef style detail) reveal the effect best; a flat colour shows only rim, shadow and tint. See `components.html?bg=grid|stripes|checker|text|mixed|coral`.
- Backgrounds work best page-sized with `attachment:"scroll"` so they move with content and stay in sync with the glass. For very tall narrow pages use a wide band with `repeat:"mirror"` so detail is not lost to the texture size cap.
- Media (photos, video) are best as page CONTENT, not as the background: put `<img>`/`<video>` in the layout and register them with `engine.addContent(el)` (or put them inside a `data-glass-backdrop="dom"` container when using the components). Photo/video as the page background also works (`setBackground(videoEl)`, `?bg=photo|video` in the demo); video uploads only on new frames.
- A canvas background that you repaint needs `engine.invalidateBackground()`.

## Guidelines

- Prefer low blur (`frost` 0 to 2) for the liquid look. Heavy frost hides refraction and dispersion and costs nothing extra, but flattens the effect.
- Zero drift: keep glass pinned by letting the engine move hosts (`animateTo`/`setGeometry`, or component motion) rather than animating `transform` yourself. The engine writes the CSS `translate` and `scale` properties on driven hosts; avoid also setting those. Verify with `engine.debug.outlines = true` (or `?debug=1` in the demo): the host outline and the glass outline must coincide.
- Rotated hosts: a static 2D rotation on the host itself (`transform: rotate(...)` or the `rotate` property) is followed: the glass, rim and refraction are rotated with the element. Skewed hosts and rotated ancestors still get the axis-aligned bounding box. A rotation that animates is picked up on the next style change; call `engine.relayout()` after changing it from script.
- Sticky hosts are only treated as pinned after the engine has seen a scroll. At the top of a page their glass is drawn on the in-flow layer; use `position: fixed` for a top bar that must be right from the first frame.
- Vertical tabs (`aria-orientation="vertical"`) support click and arrow keys; drag-to-scrub is horizontal only. Style the column layout yourself.
- CSS animations the engine cannot detect: call `slab.track(ms)` or attach with `track:"always"`. After layout changes it cannot see, call `engine.relayout()`.
- Fixed and sticky elements: supported. Use `layer:"overlay"` (the components do this for navbars, sheets, popovers). Do not apply `transform`, `filter` or `will-change: transform` on ancestors of fixed hosts (they become the containing block).
- Pinned navbars that must not shimmer over scrolling content: use `backdrop:"dom"` on the slab (or `fixedBackdrop:"dom"` on the engine for all fixed hosts; the demo navbar uses `data-glass-backdrop="dom"`). With the default `"bg"` backdrop a fixed overlay refracts about 10 px stale for one frame at scroll start, because the main thread redraws it while the compositor scrolls. Use it (or put the host in a `data-glass-backdrop="dom"` container with components). The glass then blurs the live page through a CSS backdrop underlay in the same stacking order, rather than re-sampling the background texture. Trade-off: that surface shows a blurred DOM backdrop (reduced refraction fidelity) instead of the engine's lens.
- Mobile and performance: the engine renders only when something changed (zero work when idle), culls slabs outside the viewport, and steps render scale down when over `frameBudget`. Tiers cap texture size (mobile 2048 px, 4.2M texels; balanced 4096, 8.4M; high 4096, 16.8M). Pass `pixelRatio: 1` or lower `maxPixelRatio` on weak GPUs. Keep many tiny glass pills at low `frost`; fragment cost grows with covered area, not slab count. Prefer `quality: "mobile"` when targeting phones explicitly.
- Hosts keep their own layout, text, colours and ARIA. The engine only sets `background: transparent`, `z-index` (if unset), `position: relative` (if static), and `translate`/`scale` while driving; all are restored on `detach()`.
- Unlimited slabs are allowed, but components beyond `budget` or without an overlay layer render as CSS glass rather than being dropped.

## Notes and open items

- Verified (Chrome, localhost): the Quick start pattern (engine + `LiquidGlassUI.mount()` + `attach`, canvas background) reaches `stats.backend === "webgpu"`, draws all slabs, 0 GPU errors, no console errors.
- TODO(confirm): `backdrop:"dom"` on non-fixed hosts inside nested stacking contexts was reported flaky (G6); components fall back to CSS glass there.
- TODO(confirm): tier/mobile texture numbers come from G2's report.

## Slab content: glass that bends its own surface (tab-pill lens)

`engine.setSlabContent(slabOrHost, canvas | null, { pad })` registers a 2D canvas
that is painted ON a slab's surface (for tabs: the bar's rim and labels). The
canvas covers the slab's rect grown by `pad` CSS px; draw it at
`devicePixelRatio`. Call `engine.refreshSlabContent(slab)` after repainting.
The slab itself, or any child glass (`parentSlab`), samples it through the real
glass shader (same refract / curve / dispersion offsets as the backdrop) with
weight `contentMix` (param, 0..1, default 0 = off). Content pixels are drawn
opaque even on see-through slabs (DOM underlays). All canvases share one atlas
texture, re-uploaded only on refresh. `engine.capabilities.slabContent` tells
you it is available (WebGPU renderer only; the fallbacks ignore it).

Tabs use it with `ui.tabs(el, { refractContent: true })`: the pill's ACTIVE
state raises `contentMix` to 1 and grows to `contentScale` (default 1.7, so it
bulges past the bar's outline) with `contentRefract` (1.6) and
`contentDispersion` (1.1, rim band only). A click holds the ACTIVE pulse for `contentHold` ms
(420). While active, the pill becomes a short bubble (`contentRound`: width =
1.55 x height, centred on the pill). The content lens uses the SAME sign as the backdrop refraction: a convex lens
samples toward the centre (sample = p - n * S, S >= 0, n = outward normal), so
interior content is dragged out and stretched across the rim band, and nothing
from beyond the edge is pulled in. The centre is flat (about 1.0x). S grows as
t^2 over a rim band of 0.55 x short half-edge, with slope at most 0.95 (no
fold). Dispersion splits only that band. Strength scales with `contentMix`.
Debug: `{contentDebug:true}` or `window.LG_CONTENT_DEBUG = 1` before the tabs
are built paints a test pattern (grid, red horizontal bar, blue vertical bars)
instead of the labels. The canvas
also paints the page colour around the bar (`contentBackdrop`: CSS colour or
`false`), so where the bubble overhangs the bar it shows the page. DOM labels stay; inside the pill they are
cross-faded to `1 - min(1, 10 x contentMix)` (= shader coverage) with a mask on the bar (removed at rest), so
there is never a doubled label. `contentRim` = CSS colour or `false` (default:
bar text colour at 28 %). Repaints on label/selection/class change, resize,
DPR change, colour-scheme change and font load. Off by default.
The lens rim has a thin dark outline with a narrow colour fringe inside it
(fringe width scales with dispersion), and the active state adds a small lift
(`tint` 0.045), so the bubble reads as glass.
The hidden-label region follows the engine's velocity stretch (slab.deform).

### Live tuning of the tab content lens
- `engine.setContentLens(slabOrHost, {band, bend, falloff, zoom, fringe, fringeWidth, outline, outlineWidth})`: per-slab lens shape and rim look. Changes apply live; `null` resets to the defaults (`CONTENT_LENS`).
- `ui.tabs(el, {refractContent: true, tune: {...}})` takes the initial values. `tabs.tune({...})` changes them live (no reload), `tabs.tuneValues()` returns the current values, and `tabs.pin(true|false)` holds or releases the bubble mid-travel.
- Keys (defaults = "Reference-like"):
  - lens: band .7, bend .47 (rim slope = falloff × bend; keep it under 1 or the lens folds), falloff 2, zoom .02
  - rim: fringe .8, fringeWidth 1.6, outline .55, outlineWidth 1.1
  - glass: refract 1.6, dispersion 1.4, tint .07, specular .8 (top edge)
  - drop shadow: shadowDark .22, shadowSpread .7, shadowThick 3
  - shape and timing: scale 1.7, round 1.55, hold 420 ms, grow 520 / release 300 (spring stiffness)
  - canvas: rim .45 (bar outline alpha), overhang 1 (page band alpha)
- Experiments (off by default): `growY` (extra vertical growth while active, 1 = off); `barShrink` (content minified toward the pill centre inside the lens, 0 = off; engine lens key); `counterZoom` (magnifies the centre back, fading out over the rim band, 0 = off; engine lens key). `tabs.barSurface` exposes the bar surface (`.slab`) so tools can `engine.update` the bar glass.
- Test-only hook: `window.LG_CONTENT_SCENE = (ctx, w, h) => {...}` replaces the painted labels with a synthetic scene. It is meant for automated visual tests.
- `colorShift` (tune, 0..1, default 1): while the pill moves, each tab's label colour blends between the neutral and selected CSS colours by the pill's overlap with that tab (smoothstep of the mover footprint, the same value that drives the glass). The colour is applied inline to the DOM tabs and repainted into the lens content, so the copies inside and outside the bubble match. At rest the inline colours are removed, so the CSS colours are exact. `0` gives the old hard swap. `tabs.pin(true, frac)` holds the bubble at `frac` of the way to the next tab; relayout keeps it pinned. The test scene hook receives the weights: `LG_CONTENT_SCENE(ctx, w, h, weights)`.
- `tabs.tune(values, {instant: true})` (test harness): a pinned bubble lands at once with no springs, so one frame can be rendered and read back synchronously. `tabs.glassRect()` returns the bubble's box in viewport px. `tabs.pin(true, frac)` keeps its fraction across `tune()` and relayout.

## See-through tab pill and toggle lens

Added options, all off by default:

| Option | Where | Effect |
|---|---|---|
| `seeThrough` 0..1 | tabs `tune` | The pill lets the live page through, resting and lensed. The bar is cut out under the pill (canvas glass and DOM underlay), so the bar's straight edge cannot show through. With `domRefraction`, the pill gets its own DOM lens and bends the page too. |
| `restDim` 0..1 | tabs `tune` | Darkens the pill body at rest, fading out as the lens comes on. |
| `parentBody` 0..1 | tabs `tune` | How much of the bar's frost and tint the lensed pill re-applies. |
| `lensOpaque` 0/1 | tabs `tune` | 1 hides the real, unbent bar edge behind the lensed pill. |
| `clampX`, `endOverhang`, `fringeSoft` | tabs `tune` | Keep the bubble inside the bar ends, let it pass them, soften the colour split. |
| `thumbRest`, `thumbActive`, `lensOnSwitch` | `ui.toggle` options | Resting and lens looks for the thumb; show the lens on click and keyboard switches too. |

## Findings (bugs fixed and their causes)

- **Double edge on the pill:** `lensOpaque: 0` showed the straight bar edge next to the bent copy of it. Keep it 1, or use `seeThrough`, which cuts the bar out instead. A bent arc at the bar ends is a separate thing and is still there.
- **Colour flicker and jitter after a move:** the release spring (damping 0.5) dipped below zero and sprang back, switching the lens on again for about 200 ms. It now stays at rest once it gets there.
- **No motion after destroying and recreating the engine:** the module-level spring loop stayed hooked to the first engine. It now re-hooks to each new engine and keeps a `requestAnimationFrame` backstop.
- **Drag could not pass the bar ends from some tabs:** the drag clamped the origin tab's box, which is wider than the bubble for wide tabs. It now clamps the pill's centre by the bubble width.
- **Looks like plain frosted glass:** blur hides the bend. On a 44 px bar, `frost` about 1.2 to 2 with `refract` .45 shows it; `refract` .9 tore the text.
- **Labels vanished while the pill moved (iOS Safari):** WebKit loads each new mask image asynchronously and hides the element until it is ready. WebKit now gets a `clip-path` instead of the mask image.
- **Glass drifted from the header during iOS overscroll:** Safari shifts the rects of all fixed boxes, including the overlay canvas. The engine now reads the canvas position every frame.
- **Tab pill and toggle thumb still drifted:** re-targeting a driven slab reused its old layout box, so the next measure added the movement twice. The box is now re-read on every re-target.
- **Labels turned pixelated after several swipes:** adaptive resolution stepped down and rarely stepped back up. For a small piece of glass with text, pass `adaptiveResolution: false`.
- **Jagged bent text:** `feDisplacementMap` samples nearest-neighbour. The DOM lens map is drawn at device resolution and the filter ends with a 0.6 px blur.

## Method notes

- Commit and tag each approved look before the next change; change one thing per commit.
- Test with real mouse input, from every tab, after navigation, and after turning the engine off and on. A fresh-load test misses these bugs.
- Compare resting and pinned frames against the tagged version by pixel hash.

## Still open

- The click overshoot stretch is sometimes missing after the engine is recreated.
- Checked by hand on iOS Safari; not yet tried in Firefox.
