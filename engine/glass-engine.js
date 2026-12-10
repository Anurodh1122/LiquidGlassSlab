// glass-engine.js — reusable liquid-glass engine (WebGPU).
//
// One shared WebGPU canvas paints up to MAX_SLABS glass surfaces anchored to DOM
// host elements. The shader is the same effect tuned in the playground: SDF
// gradient refraction, chromatic dispersion, AA boundary, border lift, drop
// shadow (Darkness/Spread/Thickness), whole-slab tint. Each slab can be a
// button, card, tab, etc. — the host stays interactive, the engine just paints
// the glass behind it.
//
// WebGPU notes vs the old WebGL1 build:
//   - Async adapter/device init. The public API stays synchronous: attach/
//     setBackground/etc. just record state; rendering begins once the device is
//     ready (and a background has been uploaded). `engine.ready` /
//     `engine.firstFrame` are Promises for callers that want to wait.
//   - Per-slab params live in a STORAGE buffer (flat f32, STRIDE per slab) — no
//     WGSL uniform-array 16-byte stride padding to fight.
//   - high-performance adapter (skipped on Windows, where powerPreference is
//     currently ignored — crbug.com/369219127), DPR cap, FPS guard.
//   - WebGPU-only: if WebGPU is unavailable the hosts stay normal DOM (no glass)
//     and a console error explains why. (The standalone playground keeps a WebGL1
//     fallback; the engine is the modern path.)
//
// API: see usage.md.
//
// FILE LAYOUT: the file is split into fenced regions, each owned by one working
// group (see _agents/plan.md §4 and the CONTRACT block in REGION:CONFIG). Edit
// only inside the region you own. The whole file is one IIFE so internal names
// never leak into (or clash with) other classic scripts on the page.

(function () {
"use strict";

// ==== [REGION:CONFIG] ====
// Owner: G0 (contract, frozen) — constants/defaults may be extended by any group
// via a contract request to the orchestrator.
//
// ┌──────────────────────────────── CONTRACT ────────────────────────────────┐
// │ Frozen by G0. Cross-region needs go through this block; ask the          │
// │ orchestrator before changing anything listed here.                       │
// └──────────────────────────────────────────────────────────────────────────┘
//
// 0. REGIONS + OWNERS (plan §4)
//    CONFIG      G0   constants, defaults, instance layout, materials
//    WGSL_GLASS  G1   glass shader(s)            (B1: adaptive snippet in colorOps)
//    WGSL_BG     G2   bg blit / mip / procedural WGSL
//    SLAB        G3   class Slab + engine-side DOM tracking (SlabTrackingImpl)
//    BACKGROUND  G2   BackgroundImpl: sources, upload, mapping
//    RENDERER    G1   RendererImpl + packInstance(): pipelines, buffers, draw
//    LAYERS      G5   LayersImpl: canvases (G0 stub = one legacy canvas)
//    SCHEDULER   G4   SchedulerImpl: init/loop/frame/resize/loss/stats/events
//    VIEWPORT    G4   ViewportImpl: viewport manager (plan-responsive §B1)
//    FALLBACK    G4   FallbackImpl: CSS fallback (G0 stubs are no-ops)
//    BGAWARE     B1   BgAwareImpl: adaptive glass (backdrop sampling, tone)
//    API         G3 (attach/detach/update/group bodies), G4 (constructor
//                option parsing); class LiquidGlass + mixin install + globals.
//
//    Method pattern: every region except SLAB/API contributes engine methods as
//    an object literal `const <Name>Impl = { ... }`. REGION:API installs them
//    on LiquidGlass.prototype via installMixins(); a name defined twice (across
//    mixins or vs the class body) logs a console.error at load — rename yours.
//    Each region initialises its own engine fields in its `_init<Region>()`
//    (called from the constructor) and tears them down in `_destroy<Region>()`
//    (called from destroy()).
//
// 1. INSTANCE LAYOUT (G1↔G3 contract, plan §2.2 + §6 B1 `adapt` reservation)
//    INST_FLOATS = 40 floats = 10 × vec4 = 160 B per instance (vec4-aligned).
//    (Plan §2.2 said 32/128 B; G0 added `edge` for the per-parameter border/
//    specular controls and `adapt` reserved for BGAWARE.)
//    Offsets (floats) are in INST below; the WGSL twin is WGSL_INST.
//      rect   cx, cy, w, h            layer-space CSS px, AFTER slab.scale
//      radii  tl, tr, br, bl          CSS px, after scale (radiusXX < 0 →
//                                     legacy corner*min(w,h)/2)
//      optics refract, curve, frostSigmaPx, dispersion   (frost < 0 →
//                                     blur*FROST_PER_BLUR)
//      light  border, specular, saturation, lift (= legacy `tint`)
//      tint   r, g, b, amount         colored tint (0..1 rgb), mix amount
//      shadow dark, spread, thick, opacity (= current.opacity * slab.opacity)
//      clip   x0, y0, x1, y1          layer-space CSS px (none = ±1e6)
//      morph  deformAmt, dirX, dirY, parentIndex (-1 = none; index in the
//             same draw's instance array)
//      edge   borderWidthPx, borderBrightness, specularAngleDeg, specularPower
//             (borderWidth/borderBrightness < 0 → legacy derive from border)
//      adapt  adaptive (0..1), backdrop luminance (damped), fade-in 0..1, 0
//             (written by packInstance from slab._lg, owned by BGAWARE)
//    packInstance(f32, i, slab, layerOrigin, parentIndex=-1) lives in RENDERER
//    and reads ONLY the slab contract fields below.
//    G0 note: the legacy shader still reads the flat STRIDE=14 buffer; the
//    renderer packs BOTH (legacy for drawing, Inst for getInstanceRects()).
//    G1 replaces the legacy buffer/shader; keep `this._inst` + `this._drawn`.
//
// 1b. VISUAL PARAMETERS (PARAM_SPEC below = single source of truth; also
//    exported as LiquidGlass.PARAM_SPEC for live parameter panels and as
//    window.LiquidGlassParams = its keys). All are plain numbers in
//    slab.base/target/current, animate toward state targets, and are accepted
//    by attach() options, hover/active/focus states and slab.update():
//      shape   corner, radiusTL, radiusTR, radiusBR, radiusBL
//      optics  refract (depth), curve, blur (legacy), frost (σ CSS px),
//              dispersion
//      light   border (legacy combined), borderWidth (px), borderBrightness,
//              specular, specularAngle (deg), specularPower
//      color   tint (white lift, legacy), tintR, tintG, tintB, tintAmount
//              (= tint alpha), saturation
//      shadow  shadowDark, shadowSpread, shadowThick
//      misc    opacity, adaptive (0..1: background-aware glass, REGION:BGAWARE.
//              Samples the backdrop under the slab, tints the glass toward
//              light/dark and sets host --lg-bg-lum + data-lg-tone=light|dark;
//              event "tone"; capabilities.bgAware; 0 = off, zero cost)
//    Convenience inputs (normalizeParams): shadow:{dark,spread,thick},
//    radius:px (all corners), radii:[tl,tr,br,bl], tintColor:"#hex"|"rgb(a)()"|
//    any CSS color|[r,g,b(,a)] (0..1, or 0..255 if any > 1; alpha → tintAmount
//    unless given), tintAlpha (alias of tintAmount). A param set to null in
//    update() reverts to the shape/engine default. Sentinel params (< 0 =
//    "derive from legacy") snap instead of lerping when crossing the sentinel.
//    update() also accepts shape (re-applies the preset under user overrides),
//    transition (merged), and hover/active/focus:null (clears that state).
//    G0: the legacy shader renders only the legacy 10 params; the new ones are
//    stored, animated and packed into Inst, and become visible with G1.
//
// 2. SLAB CONTRACT FIELDS (class Slab, REGION:SLAB; G3 owns semantics)
//    slab.host          HTMLElement
//    slab.geom          {x, y, w, h, space:"doc"|"viewport"} | null — UNSCALED
//                       layout rect (top-left + size, CSS px). G0 fills it in
//                       DOCUMENT space (gBCR + window scroll) from a batched
//                       per-frame read of every visible slab (fixes H3: pure
//                       position shifts are caught). gBCR already includes the
//                       CSS transform, so G0 keeps scale = 1.
//    slab.scale         number — engine-driven scale about the rect centre
//    slab.radii         getter → [tl,tr,br,bl] resolved CSS px (unscaled) from
//                       current (radiusXX, else corner × short half-edge)
//    slab.clip          null | {x0, y0, x1, y1} in the same space as geom
//    slab.current       every PARAM_SPEC key (numbers) — animated values the
//                       renderer reads
//    slab.opacity       0..1 engine-driven multiplier (fades); user opacity is
//                       the `opacity` param
//    slab.deform        {amt, dx, dy}
//    slab.parentSlab    Slab | null
//    slab.layer         "base" | "overlay"
//    slab.order         number — draw-order key (G0: attach sequence; G3 →
//                       cached DOM order)
//    slab.visible       boolean (getter/setter over slab._visible; false until
//                       the IntersectionObserver reports)
//    slab.tick(dt, now) → animating:boolean. dt in SECONDS (clamped ≤ 0.1),
//                       now = performance.now() ms. Advances params/springs and
//                       sets slab._rectDirty when the rect must be re-measured.
//    Harness-compat (keep): slab._lastRect (last gBCR), slab._visible.
//
// 3. BACKGROUND CONTRACT (REGION:BACKGROUND, G2)
//    engine._bg = {texture, view, mipLevels, width, height, version} | null
//                 version increments on every upload (content version).
//    engine._bgMapping(layer) → Float32Array(8), REUSED (copy to keep):
//                 [0..1] originCss.xy  bg top-left in layer CSS px
//                 [2..3] sizeCss.xy    displayed bg size in CSS px
//                 [4] repeatMode (0 clamp, 1 mirror)  [5] parallax (0..1)
//                 [6] attachmentFlag (0 fixed, 1 scroll)  [7] pad
//                 Shader UV = (posLayerCss - origin) / size.
//    engine._bgUpdate(now) → animating:boolean (dynamic source pending, or a
//                 progressive mip build running).
//    F3 progressive mips: large static uploads (> BG_PROG_PX ≈ 6M px of passes)
//    build the Gaussian pyramid in scissored strips, about BG_PROG_PX px per
//    frame (≤ ~8 ms GPU). bg.prog != null while building; _bgMipCount reads 1
//    meanwhile (in-shader blur on the complete level 0). Engine option
//    progressiveMips:true opts in to the spread build (default false since F4: measured slower). No rAF once done.
//    F3 engine options: fixedBackdrop:"bg"|"dom" (default "bg"): "dom" gives
//    position:fixed hosts without an explicit `backdrop` the compositor-exact
//    DOM backdrop (no 1-frame stale refraction at scroll start, G5b).
//    adaptiveResolution is the render-scale option; engine option `adaptive`
//    is a DEPRECATED alias (console.warn once) because it clashes with the
//    per-slab `adaptive` param (BGAWARE, 0..1 or true/false shorthand).
//    Touch/pen presses become `active` after a hold of engine option
//    `touchPressDelay` ms (default 100; 0 = instant press, F5) with < 10 px
//    move (F2, REGION:SLAB _bind) so scroll flicks don't flash.
//    engine.bgReady (bool), engine._bgDirty (bool: bg must be repainted even
//    with 0 instances; the renderer clears it after a successful draw).
//    engine.setBackground(src) is public (API surface lives in BACKGROUND).
//
// 4. LAYERS CONTRACT (REGION:LAYERS, G5)
//    engine._layers = [{name, canvas, ctx, kind:"bg"|"glass", bg:boolean,
//                       space:"doc"|"viewport", originCss:{x,y}, sizeCss:{w,h},
//                       scale, z}]
//    G0 stub: one legacy layer {name:"main", kind:"glass", bg:true,
//    space:"viewport"} drawing background + glass together. originCss is the
//    canvas' viewport position (refreshed by the renderer at draw time).
//    engine._layoutLayers() applies pending canvas sizing (engine._layoutDirty);
//    returns true if anything was reallocated. engine.canvas / engine.ctx are
//    aliases of _layers[0] (harness-compat). engine.cssW/cssH = main sizeCss.
//    originCss is in the SAME space as slab.geom (G0: document space = canvas
//    viewport position + window scroll, refreshed by the renderer each draw),
//    so instance rect = geom - originCss. The renderer also keeps the
//    viewport-space origin of the last submit for getInstanceRects().
//
// 5. SCHEDULER CONTRACT (REGION:SCHEDULER, G4)
//    engine._kick(reason)   schedule one rAF if none pending (no-op if destroyed)
//    engine._tick(ts)       the rAF callback (name kept for the harness)
//    engine._frame(now, dt) per frame, in this order:
//                             _bgUpdate(now) → slab.tick(dt, now) for each slab
//                             → _measureDirty() → _layoutLayers() → _render()
//                           returns animating:boolean.
//    engine._render()       → drew:boolean (RENDERER; calls _draw()).
//    engine.needsRedraw     set by anyone who changed something visible.
//    engine._dirty()        needsRedraw = true + _kick("dirty").
//    G0 keeps the legacy CONTINUOUS loop (engine._loopAlways = true); G4 turns
//    it into on-demand by re-kicking only when _frame() returns true.
//    engine._emit(evt, data); engine.on(evt, fn) / engine.off(evt, fn).
//    Events: "ready" (engine), "frame" ({now, dt, cpuMs, instances, rects} —
//    fired after queue.submit; rects = getInstanceRects(), only computed when a
//    listener exists), "error" ({type, message, error}; types: init, gpu,
//    background, device-lost, ...), "layout" ({epoch}: viewport/layout epoch
//    changed), "beforeframe" ({now, dt}: start of each _frame, before measuring;
//    component drivers move hosts here), "restored" (engine: device recovered
//    after a loss), "tone" ({slab, host, tone, lum, first, backdrop}: adaptive slab flipped
//    light/dark). Later: "backdrop".
//    Capabilities: engine.capabilities = {renderer, drive, overlay, scrollBand,
//    maxSlabs, params, content, bgAware}. Content APIs (capabilities.content):
//    addContent(el,{hide}) → {element, refresh(), remove()} for <img>/<video>/
//    <canvas>, removeContent(el), refreshContent(el).
//
// 6. OBSERVABILITY (public)
//    engine.ready       Promise → engine. Resolves (never rejects) once the
//                       backend is decided; check stats.backend.
//    engine.firstFrame  Promise → engine. Resolves after the first submit (or
//                       immediately if backend = "none").
//    engine.stats = {ticks, draws, bgDraws, instancesDrawn, slabsTotal,
//      slabsVisible, lastCpuMs, gpuMs:null, renderScale:1, dpr, effectiveDpr,
//      tier, layers, canvasReallocs, layoutEpochs, measureCount, gpuErrors,
//      deviceLosses, backend:"pending"|"webgpu"|"css-fallback"|"none",
//      adapter}
//      canvasReallocs = backing-store size changes; layoutEpochs = resize /
//      DPR / orientation epochs (G0: counts _resize calls); measureCount =
//      host getBoundingClientRect reads; tier = "auto" until G4's VIEWPORT.
//    engine.debug = {outlines:false}. When true, the shader paints exactly
//      1 CSS px of #ff00ff along each slab's SDF zero contour (|d| ≤ 0.5 px),
//      glass otherwise unchanged. Toggling it triggers a redraw.
//    engine.getInstanceRects() → [{host, slab, x, y, left, top, right, bottom,
//      width, height}] — last RENDERED rects (after scale) in viewport CSS px,
//      as of the scroll position of that submit. Drift = this vs host gBCR.
//    Measuring: _measureDirty() reads window scroll once, then gBCR of every
//      visible or _rectDirty slab in one batch (no DOM writes in between);
//      only real geometry changes (or a scroll change) request a redraw.
//
// 7. SHARED ENGINE FIELDS
//    engine.device, engine.adapter, engine.format, engine.dpr, engine.slabs,
//    engine.container, engine._gpuReady (device+pipeline live),
//    engine._destroyed. NOTE: engine.ready is now a Promise, not a boolean.

// 16 covers most UI compositions (nav + cards + buttons on one screen). Bump if
// needed; the shader loop and the storage buffer scale linearly.
const MAX_SLABS = 16;
// Floats packed per slab in the LEGACY storage buffer (must match WGSL
// accessors): cx, cy, w, h, corner, refract, curve, blur, dispersion, border,
// tint, shadowDark, shadowSpread, shadowThick.
const STRIDE = 14;

// New instance layout (see CONTRACT §1).
const INST_FLOATS = 40;
const INST = {
  RECT: 0,
  RADII: 4,
  OPTICS: 8,
  LIGHT: 12,
  TINT: 16,
  SHADOW: 20,
  CLIP: 24,
  MORPH: 28,
  EDGE: 32,
  ADAPT: 36,
};
const WGSL_INST = `
struct Inst {
  rect   : vec4<f32>, // cx, cy, w, h            (layer-space CSS px)
  radii  : vec4<f32>, // tl, tr, br, bl          (CSS px)
  optics : vec4<f32>, // refract, curve, frostSigmaPx, dispersion
  light  : vec4<f32>, // border, specular, saturation, lift(legacy tint)
  tint   : vec4<f32>, // r, g, b, amount
  shadow : vec4<f32>, // dark, spread, thick, opacity
  clip   : vec4<f32>, // x0, y0, x1, y1          (layer-space CSS px)
  morph  : vec4<f32>, // deformAmt, dirX, dirY, parentIndex (-1 = none)
  edge   : vec4<f32>, // borderWidthPx, borderBrightness, specularAngleDeg, specularPower
  adapt  : vec4<f32>, // adaptive, backdrop luminance, fade-in, rotation rad (F5)
};
`;
// Legacy `blur` → frost sigma in CSS px (plan §2.2). G1 calibrates.
const FROST_PER_BLUR = 0.9;
// "No clip" sentinel for Inst.clip.
const NO_CLIP = 1e6;

const IS_MOBILE =
  typeof navigator !== "undefined" &&
  /Mobi|Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
const IS_WINDOWS =
  typeof navigator !== "undefined" &&
  (navigator.userAgentData?.platform === "Windows" ||
    /Windows/i.test(navigator.userAgent));

// Defaults match the playground. Per-attach option overrides these; per-shape
// preset overrides DEFAULT_PARAMS before the user opts.
const DEFAULT_PARAMS = {
  corner: 0.8,
  refract: 0.98,
  curve: 9.5,
  blur: 0.2,
  dispersion: 0.6,
  border: 0.25,
  tint: 0.06,
  shadowDark: 0.1,
  shadowSpread: 0.4,
  shadowThick: 4.5,
};

const SHAPE_DEFAULTS = {
  square: { corner: 0.65 },
  rectangle: { corner: 0.95 },
  circle: { corner: 1.0 },
  pill: { corner: 1.0 },
  bar: { corner: 1.0, blur: 0.5, border: 0.2 },
  card: { corner: 0.45, blur: 1.4 },
  tab: { corner: 0.5, blur: 0.6, border: 0.2 },
  custom: {},
};

// Every visual parameter (CONTRACT §1b). def = engine default (legacy values
// identical to DEFAULT_PARAMS); min/max/step are UI hints for parameter panels.
// sentinel: values < 0 mean "derive from the legacy param".
const PARAM_SPEC = {
  corner: { def: 0.8, min: 0, max: 1, step: 0.01, group: "shape", desc: "corner radius as a fraction of the short half-edge (legacy)" },
  radiusTL: { def: -1, min: -1, max: 300, step: 1, group: "shape", sentinel: true, desc: "top-left radius in CSS px (-1 = from corner)" },
  radiusTR: { def: -1, min: -1, max: 300, step: 1, group: "shape", sentinel: true, desc: "top-right radius in CSS px (-1 = from corner)" },
  radiusBR: { def: -1, min: -1, max: 300, step: 1, group: "shape", sentinel: true, desc: "bottom-right radius in CSS px (-1 = from corner)" },
  radiusBL: { def: -1, min: -1, max: 300, step: 1, group: "shape", sentinel: true, desc: "bottom-left radius in CSS px (-1 = from corner)" },
  refract: { def: 0.98, min: 0, max: 5, step: 0.01, group: "optics", desc: "refraction depth (offset × short half-edge)" },
  curve: { def: 9.5, min: 0.5, max: 15, step: 0.1, group: "optics", desc: "dome curvature; higher = refraction concentrated at the rim" },
  blur: { def: 0.2, min: 0, max: 5, step: 0.05, group: "optics", desc: "frosted blur (legacy units)" },
  frost: { def: -1, min: -1, max: 60, step: 0.5, group: "optics", sentinel: true, desc: "frost sigma in CSS px (-1 = from blur)" },
  dispersion: { def: 0.6, min: 0, max: 3, step: 0.01, group: "optics", desc: "chromatic split at the rim" },
  border: { def: 0.25, min: 0, max: 1, step: 0.01, group: "light", desc: "rim highlight (legacy: width + brightness together)" },
  borderWidth: { def: -1, min: -1, max: 12, step: 0.1, group: "light", sentinel: true, desc: "rim band width in CSS px (-1 = from border)" },
  borderBrightness: { def: -1, min: -1, max: 1, step: 0.01, group: "light", sentinel: true, desc: "rim brightness added (-1 = from border)" },
  specular: { def: 0, min: 0, max: 1, step: 0.01, group: "light", desc: "directional rim light strength" },
  specularAngle: { def: -45, min: -180, max: 180, step: 1, group: "light", desc: "light direction in degrees (0 = from the right, -90 = from the top)" },
  specularPower: { def: 8, min: 1, max: 64, step: 1, group: "light", desc: "specular tightness" },
  tint: { def: 0.06, min: 0, max: 0.3, step: 0.005, group: "color", desc: "uniform white lift (legacy)" },
  tintR: { def: 1, min: 0, max: 1, step: 0.01, group: "color", desc: "tint color red (0..1)" },
  tintG: { def: 1, min: 0, max: 1, step: 0.01, group: "color", desc: "tint color green (0..1)" },
  tintB: { def: 1, min: 0, max: 1, step: 0.01, group: "color", desc: "tint color blue (0..1)" },
  tintAmount: { def: 0, min: 0, max: 1, step: 0.01, group: "color", desc: "tint color mix (alpha)" },
  saturation: { def: 1, min: 0, max: 3, step: 0.01, group: "color", desc: "vibrancy: mix(luma, color, s)" },
  shadowDark: { def: 0.1, min: 0, max: 1, step: 0.01, group: "shadow", desc: "peak shadow opacity at the edge" },
  shadowSpread: { def: 0.4, min: 0, max: 3, step: 0.01, group: "shadow", desc: "shadow reach (× short half-edge)" },
  shadowThick: { def: 4.5, min: 0.1, max: 10, step: 0.1, group: "shadow", desc: "shadow falloff exponent" },
  opacity: { def: 1, min: 0, max: 1, step: 0.01, group: "misc", desc: "whole-slab opacity" },
  adaptive: { def: 0, min: 0, max: 1, step: 0.01, group: "misc", desc: "background-aware adaptation (BGAWARE)" },
  contentMix: { def: 0, min: 0, max: 1, step: 0.01, group: "misc", desc: "weight of the slab content canvas (own or parent's, setSlabContent) refracted by this glass; 0 = off, zero cost" },
};
const PARAM_KEYS = Object.keys(PARAM_SPEC);
const PARAM_DEFAULTS = Object.fromEntries(PARAM_KEYS.map((k) => [k, PARAM_SPEC[k].def]));
const SENTINEL_KEYS = new Set(PARAM_KEYS.filter((k) => PARAM_SPEC[k].sentinel));

// Parse a color into [r, g, b, a] (0..1). Accepts [r,g,b(,a)] (0..1, or 0..255
// if any channel > 1), #rgb/#rgba/#rrggbb/#rrggbbaa, rgb()/rgba(), or any CSS
// color (resolved via a 1×1 canvas). Returns null if unparseable.
let _colorCtx = null;
function parseColor(c) {
  if (Array.isArray(c)) {
    const big = c.slice(0, 3).some((v) => v > 1);
    const k = big ? 1 / 255 : 1;
    return [c[0] * k, c[1] * k, c[2] * k, c[3] ?? 1];
  }
  if (typeof c !== "string") return null;
  let s = c.trim();
  let m = /^#([0-9a-f]{3,8})$/i.exec(s);
  if (m && [3, 4, 6, 8].includes(m[1].length)) {
    let h = m[1];
    if (h.length <= 4) h = [...h].map((x) => x + x).join("");
    const v = (i) => parseInt(h.slice(i, i + 2), 16) / 255;
    return [v(0), v(2), v(4), h.length === 8 ? v(6) : 1];
  }
  if (!/^rgba?\(/i.test(s)) {
    try {
      _colorCtx = _colorCtx || document.createElement("canvas").getContext("2d");
      _colorCtx.fillStyle = "#000";
      _colorCtx.fillStyle = s;
      s = _colorCtx.fillStyle; // normalised to #rrggbb or rgba(...)
      if (s[0] === "#") return parseColor(s);
    } catch {
      return null;
    }
  }
  m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+%?))?\s*\)$/i.exec(s);
  if (!m) return null;
  let a = m[4] === undefined ? 1 : parseFloat(m[4]);
  if (m[4] && m[4].endsWith("%")) a /= 100;
  return [m[1] / 255, m[2] / 255, m[3] / 255, a];
}

// Normalise user-facing options (attach opts, a state object, update opts) into
// flat PARAM_SPEC keys. null values are kept (update(): revert to default).
function normalizeParams(src) {
  const out = {};
  if (!src) return out;
  for (const k of PARAM_KEYS) {
    const v = src[k];
    if (v === null || (typeof v === "number" && Number.isFinite(v))) out[k] = v;
  }
  if (typeof src.adaptive === "boolean") out.adaptive = src.adaptive ? 1 : 0;
  const sh = src.shadow;
  if (sh) {
    if (sh.dark !== undefined) out.shadowDark = sh.dark;
    if (sh.spread !== undefined) out.shadowSpread = sh.spread;
    if (sh.thick !== undefined) out.shadowThick = sh.thick;
  }
  if (typeof src.radius === "number") {
    out.radiusTL = out.radiusTR = out.radiusBR = out.radiusBL = src.radius;
  } else if (src.radius === null) {
    out.radiusTL = out.radiusTR = out.radiusBR = out.radiusBL = null;
  }
  if (Array.isArray(src.radii)) {
    const r = src.radii;
    out.radiusTL = r[0];
    out.radiusTR = r[1] ?? r[0];
    out.radiusBR = r[2] ?? r[0];
    out.radiusBL = r[3] ?? r[1] ?? r[0];
  } else if (src.radii === null) {
    out.radiusTL = out.radiusTR = out.radiusBR = out.radiusBL = null;
  }
  if (src.tintAlpha !== undefined && out.tintAmount === undefined) out.tintAmount = src.tintAlpha;
  if (src.tintColor === null) {
    out.tintR = out.tintG = out.tintB = null;
  } else if (src.tintColor !== undefined) {
    const c = parseColor(src.tintColor);
    if (c) {
      out.tintR = c[0];
      out.tintG = c[1];
      out.tintB = c[2];
      if (out.tintAmount === undefined && c[3] < 1) out.tintAmount = c[3];
    } else {
      console.warn("LiquidGlass: unparseable tintColor", src.tintColor);
    }
  }
  return out;
}

const DEFAULT_TRANSITION = {
  duration: 220,
  easing: "cubic-bezier(0.34, 1.56, 0.64, 1)", // bouncy
  rate: 0.2, // per-frame lerp for shader params
};

// Inline host style properties the engine may write; saved on attach and
// restored on detach (longhands so a restore never clobbers unrelated parts).
const SAVED_HOST_STYLES = [
  "background-color",
  "background-image",
  "background-position",
  "background-size",
  "background-repeat",
  "background-attachment",
  "background-origin",
  "background-clip",
  "transform",
  "transform-origin",
  "transition-property",
  "transition-duration",
  "transition-timing-function",
  "transition-delay",
  "transition-behavior",
  "position",
  "z-index",
];
// ==== [/REGION:CONFIG] ====

// ==== [REGION:WGSL_GLASS] ====
// Owner: G1. Glass shaders (plan §2.2). ONE module, two pipelines:
//   vs_bg / fs_bg       fullscreen background blit (opaque layers, layer.bg)
//   vs_glass / fs_glass  one instanced quad per slab (rect + shadow reach + AA,
//                        ∩ clip), premultiplied "over" blend, drawn in slab-list
//                        order. The fragment evaluates ONLY its own slab, so
//                        cost = Σ quad area (fixes L1-L4; the AA fringe is never
//                        cut because the quad always covers sd ≤ AA + 2 px).
// Blend: out = (a·inside, a + (1-a)·s) · opacity with src one / dst
// one-minus-src-alpha gives dst·(1-s)(1-a) + a·inside = the legacy
// mix(mix(bg, 0, s), inside, a), but per slab in z-order.
// Pipeline-overridable TIER: 0 mobile, 1 balanced, 2 high (plan-responsive B5).
// Every param is clamped here (M5); NaN/Inf never reach the GPU (packInstance).
// Continuity (liquid controls): every visual param, the frost LOD (0 → max),
// the bicubic↔trilinear choice and the dispersion split all blend
// continuously, so REST↔ACTIVE animations never pop.

const WGSL_GLASS = `
struct Globals {
  res      : vec2<f32>,   // backing-store size (device px)
  pxPerCss : vec2<f32>,   // device px per layer CSS px (x, y)
  bgOrigin : vec2<f32>,   // bg top-left in layer CSS px  (_bgMapping[0..1])
  bgSize   : vec2<f32>,   // displayed bg size, CSS px   (_bgMapping[2..3])
  bgTexels : vec2<f32>,   // bg level-0 size in texels
  layerCss : vec2<f32>,   // layer size in CSS px
  mipCount : f32,         // bg mip levels (1 = no pyramid: in-shader blur)
  repeat   : f32,         // 0 clamp, 1 mirror, 2 repeat     (_bgMapping[4])
  dpr      : f32,         // device px per CSS px (max axis)
  count    : f32,         // instances in this draw
  flags    : vec4<f32>,   // x: debug outlines (1 = on), yzw reserved
};
@group(0) @binding(0) var<uniform> G : Globals;
@group(0) @binding(1) var samp : sampler;
@group(0) @binding(2) var bgTex : texture_2d<f32>;
${WGSL_INST}
@group(0) @binding(3) var<storage, read> inst : array<Inst>;
// Slab content (setSlabContent): one atlas of 2D canvases painted by the page
// (e.g. a tab bar's labels + rim) and 2 vec4 per instance:
//   [2i]   mix (contentMix), anchor instance index (-1 none), pad CSS px, 0
//   [2i+1] atlas UV rect u0, v0, u1, v1
// The canvas covers the anchor's rect grown by pad; the glass samples it at
// the same refracted, dispersed positions as the backdrop.
@group(0) @binding(4) var cntTex : texture_2d<f32>;
@group(0) @binding(5) var<storage, read> cnt : array<vec4<f32>>;

override TIER : u32 = 2u;        // 0 mobile, 1 balanced, 2 high
const AA_PX      : f32 = 1.5;    // coverage AA half-width, CSS px (legacy)
const LUMA = vec3<f32>(0.2126, 0.7152, 0.0722);

// ---------------- background sampling ----------------
fn wrapUV(uv : vec2<f32>) -> vec2<f32> {
  if (G.repeat > 1.5) { return fract(uv); }
  if (G.repeat > 0.5) {
    let m = uv - 2.0 * floor(uv * 0.5);
    return 1.0 - abs(m - 1.0);
  }
  return uv;
}
// Layer CSS px → bg UV (CONTRACT §3: UV = (pos - origin) / size).
fn bgUV(pCss : vec2<f32>) -> vec2<f32> {
  return wrapUV((pCss - G.bgOrigin) / max(G.bgSize, vec2<f32>(1e-3)));
}
fn texPerCss() -> f32 {
  let t = G.bgTexels / max(G.bgSize, vec2<f32>(1e-3));
  return max(t.x, t.y);
}
fn maxLod() -> f32 {
  return max(G.mipCount - 1.0, 0.0);
}
// Minimum LOD so a bg denser than the screen doesn't alias (texels per
// device px > 1).
fn lodAA() -> f32 {
  return clamp(log2(max(texPerCss() / max(G.dpr, 1e-3), 1.0)), 0.0, maxLod());
}
// Pyramid LOD for a frost sigma in CSS px. Continuous in sigma.
fn lodFor(sigmaCss : f32) -> f32 {
  // G2 pyramid: level k = level 0 blurred by sigma_k = sqrt(4^k - 1) texels
  // → lod = 0.5·log2(1 + sigma²) (smooth from 0, no kink).
  let st = sigmaCss * texPerCss();
  return clamp(max(0.5 * log2(1.0 + st * st), lodAA()), 0.0, maxLod());
}
fn tapL(pCss : vec2<f32>, lod : f32) -> vec3<f32> {
  return textureSampleLevel(bgTex, samp, bgUV(pCss), lod).rgb;
}
// Cubic B-spline from 4 bilinear taps (GPU Gems 2 ch. 20) on the grid of
// level floor(lod), sampled at the fractional lod (trilinear in between):
// removes the blocky look of high mips.
fn tapBicubic(pCss : vec2<f32>, lod : f32) -> vec3<f32> {
  let dims = vec2<f32>(textureDimensions(bgTex, u32(floor(lod))));
  let st = bgUV(pCss) * dims - 0.5;
  let i = floor(st);
  let f = st - i;
  let f2 = f * f;
  let f3 = f2 * f;
  let w0 = (1.0 - 3.0 * f + 3.0 * f2 - f3) / 6.0;
  let w1 = (4.0 - 6.0 * f2 + 3.0 * f3) / 6.0;
  let w2 = (1.0 + 3.0 * f + 3.0 * f2 - 3.0 * f3) / 6.0;
  let w3 = f3 / 6.0;
  let g0 = w0 + w1;
  let g1 = w2 + w3;
  let h0 = (i - 0.5 + w1 / g0) / dims;
  let h1 = (i + 1.5 + w3 / g1) / dims;
  let a = textureSampleLevel(bgTex, samp, vec2<f32>(h0.x, h0.y), lod).rgb;
  let b = textureSampleLevel(bgTex, samp, vec2<f32>(h1.x, h0.y), lod).rgb;
  let c = textureSampleLevel(bgTex, samp, vec2<f32>(h0.x, h1.y), lod).rgb;
  let d = textureSampleLevel(bgTex, samp, vec2<f32>(h1.x, h1.y), lod).rgb;
  return mix(mix(a, b, g1.x), mix(c, d, g1.x), g1.y);
}
// Pyramid tap: trilinear at low LOD, bicubic at high LOD, with a CONTINUOUS
// blend between them (high: lod 0.5..1.5, balanced: 1.5..2.5, mobile:
// trilinear only) so an animated frost never pops.
fn pyrTap(pCss : vec2<f32>, lod : f32) -> vec3<f32> {
  if (TIER == 0u) { return tapL(pCss, lod); }
  let lo = select(1.5, 0.5, TIER == 2u);
  let k = smoothstep(lo, lo + 1.0, lod);
  if (k <= 0.0) { return tapL(pCss, lod); }
  let bc = tapBicubic(pCss, lod);
  if (k >= 1.0) { return bc; }
  return mix(tapL(pCss, lod), bc, k);
}
// Single-level fallback (no pyramid yet, mipCount = 1): N×N Gaussian grid on
// level 0. high 5×5 = the legacy kernel (exp(-r²/3), sigma = 1.2247 taps),
// balanced 4×4, mobile 3×3. split: R/G/B at their own dispersion offsets.
fn gaussGrid(pR : vec2<f32>, pG : vec2<f32>, pB : vec2<f32>, sigma : f32, split : bool) -> vec3<f32> {
  let lod0 = lodAA();
  var n = 5;
  var stepPx = sigma / 1.2247;
  var k = 1.0 / 3.0;
  if (TIER == 1u) { n = 4; stepPx = sigma; k = 0.5; }
  if (TIER == 0u) { n = 3; stepPx = sigma; k = 0.5; }
  // Below ~0.05 texel the grid collapses onto one tap anyway (continuous).
  if (sigma * texPerCss() < 0.05) { n = 1; }
  let c0 = f32(n - 1) * 0.5;
  var sum = vec3<f32>(0.0);
  var total = 0.0;
  for (var y = 0; y < n; y++) {
    for (var x = 0; x < n; x++) {
      let o = vec2<f32>(f32(x) - c0, f32(y) - c0);
      let w = exp(-dot(o, o) * k);
      let off = o * stepPx;
      if (split) {
        sum += vec3<f32>(tapL(pR + off, lod0).r, tapL(pG + off, lod0).g, tapL(pB + off, lod0).b) * w;
      } else {
        sum += tapL(pG + off, lod0) * w;
      }
      total += w;
    }
  }
  return sum / total;
}
// Frosted, refracted backdrop. pX = sample position per channel (CSS px).
fn frost(pR : vec2<f32>, pG : vec2<f32>, pB : vec2<f32>, sigma : f32, split : bool) -> vec3<f32> {
  if (G.mipCount < 1.5) { return gaussGrid(pR, pG, pB, sigma, split); }
  let lod = lodFor(sigma);
  if (split) {
    return vec3<f32>(pyrTap(pR, lod).r, pyrTap(pG, lod).g, pyrTap(pB, lod).b);
  }
  return pyrTap(pG, lod);
}

// ---------------- shape ----------------
struct Geo {
  pc        : vec2<f32>,  // offset from the slab centre (CSS px, undeformed)
  half      : vec2<f32>,  // half size (CSS px)
  shortHalf : f32,
  sd        : f32,        // signed distance, CSS px (< 0 inside), deformed
  n         : vec2<f32>,  // outward unit normal of the (deformed) shape
  nr        : vec2<f32>,  // smooth refraction normal (no interior fold)
};

// Per-corner rounded box (iq): radius picked by quadrant. y grows downwards,
// radii = tl, tr, br, bl, each clamped to [0, short half-edge].
fn sdCorner(pw : vec2<f32>, half : vec2<f32>, radii : vec4<f32>, shortHalf : f32) -> vec3<f32> {
  let rr = clamp(radii, vec4<f32>(0.0), vec4<f32>(shortHalf));
  let left = select(rr.w, rr.x, pw.y < 0.0);
  let right = select(rr.z, rr.y, pw.y < 0.0);
  let r = select(right, left, pw.x < 0.0);
  let q = abs(pw) - half + r;
  let sd = min(max(q.x, q.y), 0.0) + length(max(q, vec2<f32>(0.0))) - r;
  // Analytic gradient (replaces the 4 extra SDF evaluations of sdNormal).
  var g : vec2<f32>;
  if (q.x > 0.0 && q.y > 0.0) {
    g = normalize(q);
  } else if (q.x > q.y) {
    g = vec2<f32>(1.0, 0.0);
  } else {
    g = vec2<f32>(0.0, 1.0);
  }
  g = g * select(vec2<f32>(-1.0), vec2<f32>(1.0), pw >= vec2<f32>(0.0));
  return vec3<f32>(sd, g);
}

// Geometry of slab I at layer position p. Squash & stretch (morph = deformAmt,
// dirX, dirY): volume-preserving warp, stretch a = 1 + amt along the motion
// direction d and 1/a across it, plus a slight bulge of the LEADING (+d) half
// while stretching. The SDF is evaluated in warped space (stays a smooth
// rounded pill: the two halves join with a continuous tangent) and the
// gradient is pulled back through the warp's Jacobian, so the distance (AA,
// outline, shadow) and the refraction normal follow the deformed shape.
fn geoOf(I : Inst, p : vec2<f32>) -> Geo {
  var g : Geo;
  g.half = max(I.rect.zw * 0.5, vec2<f32>(0.5));
  g.shortHalf = min(g.half.x, g.half.y);
  // F5: rotated host. rect.zw is the un-rotated size; work in the host's
  // local frame (rotate by -angle) and rotate the normals back at the end.
  let rc = cos(I.adapt.w);
  let rs = sin(I.adapt.w);
  let dp = p - I.rect.xy;
  g.pc = vec2<f32>(rc * dp.x + rs * dp.y, -rs * dp.x + rc * dp.y);
  var pw = g.pc;
  let amt = clamp(I.morph.x, -0.8, 4.0);
  let dl = dot(I.morph.yz, I.morph.yz);
  let deformed = abs(amt) > 1e-4 && dl > 1e-8;
  var d = vec2<f32>(1.0, 0.0);
  var au = 1.0;
  var ap = 1.0;
  if (deformed) {
    d = I.morph.yz * inverseSqrt(dl);
    let a = max(1.0 + amt, 0.2);
    let pu = dot(g.pc, d);
    // leading-edge bulge: up to +25% reach on the front half when stretching
    let bulge = 1.0 + 0.25 * clamp(amt, 0.0, 1.0);
    au = select(a, a * bulge, pu > 0.0);
    ap = 1.0 / a;
    let pp = g.pc - pu * d;
    pw = (pu / au) * d + pp / ap;
  }
  let s = sdCorner(pw, g.half, I.radii, g.shortHalf);
  var n = s.yz;
  // Refraction normal: the box SDF's interior gradient is axis-aligned and
  // flips along the diagonals (an X fold under a strong lens). Deep inside,
  // use the gradient of the inflated "stadium" (all radii = short half-edge:
  // radial caps + straight strip, continuous everywhere), blended back to
  // the true per-corner normal within ~35% of the short half-edge of the rim.
  let qs = abs(pw) - g.half + g.shortHalf;
  var ns : vec2<f32>;
  if (qs.x > 0.0 && qs.y > 0.0) {
    ns = normalize(qs);
  } else if (qs.x > qs.y) {
    ns = vec2<f32>(1.0, 0.0);
  } else {
    ns = vec2<f32>(0.0, 1.0);
  }
  ns = ns * select(vec2<f32>(-1.0), vec2<f32>(1.0), pw >= vec2<f32>(0.0));
  let wIn = smoothstep(0.0, 0.35 * g.shortHalf, -s.x);
  var nr = normalize(mix(n, ns, wIn) + vec2<f32>(1e-6, 0.0));
  var sd = s.x;
  if (deformed) {
    // grad_p sd = J^T grad_w sd, J = d dT / au + (I - d dT) / ap (symmetric)
    let nu = dot(n, d);
    let gw = (nu / au) * d + (n - nu * d) / ap;
    let gl = max(length(gw), 1e-4);
    n = gw / gl;
    let ru = dot(nr, d);
    nr = normalize((ru / au) * d + (nr - ru * d) / ap + vec2<f32>(1e-6, 0.0));
    sd = sd / gl; // first-order distance in layer space (f / |grad f|)
  }
  g.sd = sd;
  g.n = vec2<f32>(rc * n.x - rs * n.y, rs * n.x + rc * n.y);
  g.nr = vec2<f32>(rc * nr.x - rs * nr.y, rs * nr.x + rc * nr.y);
  return g;
}

// Legacy dome refraction: offset (CSS px) toward the centre, strongest at the
// rim (curve high) or spread over the whole slab (curve ≈ 1 → a lens that
// magnifies by ≈ 1 / (1 - refract) near the centre).
fn refractOf(I : Inst, g : Geo) -> vec2<f32> {
  let prox = 1.0 - clamp(-g.sd / g.shortHalf, 0.0, 1.0);
  let t = pow(prox, clamp(I.optics.y, 0.05, 64.0));
  return -g.nr * t * clamp(I.optics.x, 0.0, 10.0) * g.shortHalf;
}

// Saturation, colored tint, white lift, border ring, specular rim. Shared by a
// slab and (nested glass) its parent.
fn colorOps(I : Inst, cIn : vec3<f32>, g : Geo) -> vec3<f32> {
  var c = cIn;
  let l = dot(c, LUMA);
  c = max(mix(vec3<f32>(l), c, clamp(I.light.z, 0.0, 5.0)), vec3<f32>(0.0));
  c = mix(c, clamp(I.tint.rgb, vec3<f32>(0.0), vec3<f32>(1.0)), clamp(I.tint.a, 0.0, 1.0));
  // Background-aware (B1): adapt = (adaptive, backdrop luminance, fade-in).
  // k = 0 dark backdrop .. 1 light backdrop. adaptive = 0 → untouched.
  let ad = clamp(I.adapt.x, 0.0, 1.0) * clamp(I.adapt.z, 0.0, 1.0);
  let kL = smoothstep(0.35, 0.75, I.adapt.y);
  var lift = clamp(I.light.w, -1.0, 1.0);
  if (ad > 0.0) {
    lift = lift * (1.0 - 0.9 * ad * kL) + 0.10 * ad * (1.0 - kL); // light: less white, dark: more
    c = mix(c, c * 0.80, ad * kL);                                   // light: slight dark tint
  }
  c += vec3<f32>(lift);
  let depthPx = -g.sd;
  let border = clamp(I.light.x, 0.0, 1.0);
  // edge.x/y < 0 → legacy derive from border (band = max(border²·0.04·short,
  // 0.6·AA) px, brightness 0.10 + 0.22·border, none at border ≤ 0.001).
  var bw = I.edge.x;
  if (bw < 0.0) { bw = max(border * border * 0.04 * g.shortHalf, AA_PX * 0.6); }
  bw = min(bw, 100.0);
  var bb = I.edge.y;
  if (bb < 0.0) { bb = select(0.0, 0.10 + border * 0.22, border > 0.001); }
  bb = min(bb, 2.0);
  if (bb > 0.0) {
    let ring = 1.0 - smoothstep(bw - AA_PX, bw + AA_PX, depthPx);
    c += vec3<f32>(ring * bb);
    if (ad > 0.0) { c -= vec3<f32>(ring * bb * 0.9 * ad * kL); } // light: darker rim so the edge reads
  }
  let spec = clamp(I.light.y, 0.0, 4.0);
  if (spec > 0.0) {
    // Light from specularAngle (0 = from the right, -90 = from the top);
    // main lobe on the lit rim, a weaker one on the opposite rim (not mobile).
    let ang = radians(I.edge.z);
    let L = vec2<f32>(cos(ang), sin(ang));
    let k = clamp(I.edge.w, 1.0, 256.0);
    let ndl = dot(g.n, L);
    var lobe = pow(max(ndl, 0.0), k);
    if (TIER != 0u) { lobe += 0.35 * pow(max(-ndl, 0.0), k); }
    let sw = max(max(bw, 1.0) * 2.0, 0.12 * g.shortHalf) + AA_PX;
    let ring = 1.0 - smoothstep(0.0, sw, depthPx);
    c += vec3<f32>(spec * lobe * ring * (1.0 + 0.6 * ad * (1.0 - kL)));
  }
  return c;
}

// Premultiplied slab-content texel at layer position q (0 outside the canvas).
fn cntTap(C0 : vec4<f32>, C1 : vec4<f32>, q : vec2<f32>) -> vec4<f32> {
  let A = inst[u32(C0.y)];
  let half = max(A.rect.zw * 0.5 + vec2<f32>(C0.z), vec2<f32>(0.5));
  let uv = (q - A.rect.xy + half) / (2.0 * half);
  if (any(uv < vec2<f32>(0.0)) || any(uv > vec2<f32>(1.0))) { return vec4<f32>(0.0); }
  return textureSampleLevel(cntTex, samp, mix(C1.xy, C1.zw, uv), 0.0);
}

fn cntAA(C0 : vec4<f32>, C1 : vec4<f32>, q : vec2<f32>, st : vec2<f32>, aa : bool) -> vec4<f32> {
  if (!aa) { return cntTap(C0, C1, q); }
  return (cntTap(C0, C1, q - st) + cntTap(C0, C1, q) * 2.0 + cntTap(C0, C1, q + st)) * 0.25;
}

// Glass interior colour of slab I (index ii) at p. *ca ← content coverage.
// Exponential rim ramp (lensModel 2): 0 at the band's inner edge, 1 at the
// pill edge, eased in with a smoothstep so the band start has no kink.
fn expRamp(t : f32, k : f32) -> f32 {
  return (exp(k * t) - 1.0) / (exp(k) - 1.0) * smoothstep(0.0, 0.35, t);
}

// Where the slab-content lens maps p (same formula as the content block in
// glassColor, without dispersion): xy = sample point, z = lens coverage kA.
// Used to look at the PARENT (the bar) through the same lens, so the bar's
// own edge/tint is bent exactly like its painted content and does not show a
// second, unbent copy inside the pill. z = 0 (no lens): unchanged.
// seeThrough of instance ii (content slot 6 .x), 0 when unset
fn seeOf(ii : u32) -> f32 {
  if (7u * ii + 6u >= arrayLength(&cnt)) { return 0.0; }
  return clamp(cnt[7u * ii + 6u].x, 0.0, 1.0);
}

fn lensPoint(I : Inst, ii : u32, p : vec2<f32>, g : Geo) -> vec3<f32> {
  if (7u * ii + 4u >= arrayLength(&cnt)) { return vec3<f32>(p, 0.0); }
  let C0 = cnt[7u * ii];
  let k = clamp(C0.x, 0.0, 1.0);
  if (k <= 0.0 || C0.y < 0.0) { return vec3<f32>(p, 0.0); }
  let L2 = cnt[7u * ii + 2u];
  let L4 = cnt[7u * ii + 4u];
  let rf = clamp(I.optics.x, 0.0, 10.0) * k;
  let bw = max(g.shortHalf * clamp(L2.x, 0.05, 1.0), 1.0);
  let tr = 1.0 - clamp(-g.sd / bw, 0.0, 1.0);
  let M = 1.0 + L2.w * rf;
  let fo = clamp(L2.z, 1.0, 6.0);
  let A = clamp(L2.y, 0.0, 2.0) * min(rf / 1.6, 1.0);
  let cap = L4.z > 0.5 && L4.z < 1.5;
  let tc = min(tr, 0.985);
  let sq = sqrt(max(1.0 - tc * tc, 1e-4));
  var trn = select(pow(tr, fo), (1.0 - sq) / (1.0 - sqrt(1.0 - 0.985 * 0.985)), cap);
  if (L4.z > 1.5) { trn = expRamp(tr, clamp(L2.z, 0.5, 12.0)); }
  let shr = 1.0 + max(L4.x, 0.0) * k;
  let cz = 1.0 + max(L4.y, 0.0) * k * (1.0 - tr);
  let za = I.rect.xy + vec2<f32>(C0.w, 0.0);
  let base = za + (p - za) * shr / (max(M, 0.2) * cz);
  return vec3<f32>(base - g.nr * A * bw * trn, min(1.0, k * 10.0));
}

fn glassColor(I : Inst, ii : u32, p : vec2<f32>, g : Geo, ca : ptr<function, f32>) -> vec3<f32> {
  let off = refractOf(I, g);
  let prox = 1.0 - clamp(-g.sd / g.shortHalf, 0.0, 1.0);
  let dispIn = clamp(I.optics.w, 0.0, 5.0);
  var disp = dispIn * pow(prox, 1.8);
  // mobile: cheap chroma, faded in continuously above dispersion ≈ 0.3
  if (TIER == 0u) { disp = disp * smoothstep(0.2, 0.4, dispIn); }
  let dR = off * (1.0 + 0.28 * disp);
  let dB = off * (1.0 - 0.28 * disp);
  var sigma = clamp(I.optics.z, 0.0, 200.0);

  // Nested glass (morph.w = parent index): look through the parent at the
  // refracted point: the parent's offset, combined frost sqrt(sp² + sc²) and
  // the parent's colour ops, weighted by the parent's coverage there.
  var pOff = vec2<f32>(0.0);
  var aP = 0.0;
  var gP : Geo;
  var P : Inst;
  let pi = i32(I.morph.w);
  // pi is a GLOBAL index (layers draw with firstInstance), so bound by the
  // buffer, not this layer's count.
  // parentBody (content slot 5 .x): for a slab with content, how much of
  // the parent's BODY (frost + colour ops) it re-applies; 1 = old behaviour,
  // 0 = only the parent's bend/edges, so its body is its own (clear pill
  // over a frosted bar)
  var bodyW = 1.0;
  if (7u * ii + 5u < arrayLength(&cnt)) {
    // at rest too: the pill's body stays its own (no jump when the lens fades)
    let C5 = cnt[7u * ii + 5u];
    if (C5.y > 0.5) { bodyW = clamp(C5.x, 0.0, 1.0); }
  }
  if (pi >= 0 && u32(pi) < arrayLength(&inst) && u32(pi) != ii) {
    P = inst[u32(pi)];
    // under a content lens, see the parent through the lens too (edge fix)
    let lp = lensPoint(I, ii, p, g);
    gP = geoOf(P, mix(p + off, lp.xy, lp.z));
    aP = 1.0 - smoothstep(-AA_PX, AA_PX, gP.sd);
    if (aP > 0.001) {
      pOff = refractOf(P, gP) * aP;
      let sP = clamp(P.optics.z, 0.0, 200.0) * aP * bodyW;
      sigma = sqrt(sigma * sigma + sP * sP);
    }
  }
  // Per-channel taps only where the R/B split is visible (≥ 0.1 texel).
  let split = length(dR - dB) * texPerCss() > 0.1;
  var c = frost(p + dR + pOff, p + off + pOff, p + dB + pOff, sigma, split);
  if (aP > 0.001) { c = mix(c, colorOps(P, c, gP), aP * bodyW); }
  // Slab content: painted ON the anchor surface (not behind its glass), so it
  // takes this slab's own bend + dispersion only, not the parent's.
  if (7u * ii + 4u < arrayLength(&cnt)) {
    let C0 = cnt[7u * ii];
    let k = clamp(C0.x, 0.0, 1.0);
    let kA = min(1.0, k * 10.0); // coverage leads the lens strength
    if (k > 0.0 && C0.y >= 0.0 && u32(C0.y) < arrayLength(&inst)) {
      let C1 = cnt[7u * ii + 1u];
      // lens shape (setContentLens): band, bend, falloff, zoom
      let L2 = cnt[7u * ii + 2u];
      // rim look: fringe amount, fringe width px, outline darkness, outline px
      let L3 = cnt[7u * ii + 3u];
      // experiments: barShrink (content minified toward the centre inside the
      // lens), counterZoom (magnifies the centre back, fading out over the rim)
      let L4 = cnt[7u * ii + 4u];
      // Content lens, SAME sign as the backdrop (refractOf): a convex lens
      // samples TOWARD THE CENTRE, so interior content is dragged out and
      // stretched across the rim band; nothing beyond the edge is pulled in.
      // Centre flat (zoom ~1). Inward shift S = bend * bw * t^falloff over the
      // rim band bw; slope falloff*bend < 1 keeps the map monotonic (no fold).
      // Dispersion splits only that band.
      let rf = clamp(I.optics.x, 0.0, 10.0) * k;
      let ctr = I.rect.xy;
      let bw = max(g.shortHalf * clamp(L2.x, 0.05, 1.0), 1.0);
      let tr = 1.0 - clamp(-g.sd / bw, 0.0, 1.0);
      let M = 1.0 + L2.w * rf;
      let fo = clamp(L2.z, 1.0, 6.0);
      let A = clamp(L2.y, 0.0, 2.0) * min(rf / 1.6, 1.0);
      // lensModel (L4.z): 0 = power falloff tr^falloff (default);
      // 1 = circular-arc (spherical-cap) sag 1 - sqrt(1 - tr^2): displacement
      // follows the cap's height, steepening only near the rim, and the
      // dispersion follows the same profile (narrow fringe at the rim)
      let cap = L4.z > 0.5 && L4.z < 1.5;
      let tc = min(tr, 0.985);
      let sq = sqrt(max(1.0 - tc * tc, 1e-4));
      var trn = select(pow(tr, fo), (1.0 - sq) / (1.0 - sqrt(1.0 - 0.985 * 0.985)), cap);
      var dtr = select(fo * pow(tr, fo - 1.0), (tc / sq) / (1.0 - sqrt(1.0 - 0.985 * 0.985)), cap);
      // lensModel 2: exponential ramp (exp(k t) - 1) / (exp(k) - 1) eased in
      // by smoothstep over the first 35 % of the band (no kink where the band
      // starts), k = falloff slot (0.5..12); steep near the pill edge
      if (L4.z > 1.5) {
        let ek = clamp(L2.z, 0.5, 12.0);
        trn = expRamp(tr, ek);
        dtr = (expRamp(min(tr + 0.01, 1.0), ek) - expRamp(max(tr - 0.01, 0.0), ek)) / 0.02;
      }
      let S = -A * bw * trn;
      // fringeSoft (slot 5 .z): spread the split over the whole band (tr, not
      // the steep profile), widen it, and blur/desaturate it with extra taps
      let fsft = clamp(cnt[7u * ii + 5u].z, 0.0, 1.0);
      let dsp = 0.28 * clamp(I.optics.w, 0.0, 5.0) * mix(select(tr, trn, cap), sqrt(tr), fsft) * (1.0 + 1.5 * fsft);
      let shr = 1.0 + max(L4.x, 0.0) * k;
      let cz = 1.0 + max(L4.y, 0.0) * k * (1.0 - tr);
      // zoom anchor (C0.w): magnify about a point dx from the pill centre
      // (the target tab's centre) instead of the pill centre; 0 = centre
      let za = ctr + vec2<f32>(C0.w, 0.0);
      let base = za + (p - za) * shr / (max(M, 0.2) * cz);
      let fp = abs(1.0 / max(M, 0.2) - A * dtr);
      let st = g.nr * clamp(fp, 0.0, 24.0) / 3.0;
      let aa = fp > 1.5;
      var tG = cntAA(C0, C1, base + g.nr * S, st, aa) * kA;
      var tR = tG;
      var tB = tG;
      if (dsp * abs(S) > 0.05) {
        tR = cntAA(C0, C1, base + g.nr * S * (1.0 + dsp), st, aa) * kA;
        tB = cntAA(C0, C1, base + g.nr * S * (1.0 - dsp), st, aa) * kA;
        if (fsft > 0.001) {
          let tM1 = cntAA(C0, C1, base + g.nr * S * (1.0 + 0.5 * dsp), st, aa) * kA;
          let tM2 = cntAA(C0, C1, base + g.nr * S * (1.0 - 0.5 * dsp), st, aa) * kA;
          let av = (tR + tM1 + tG + tM2 + tB) * 0.2;
          let fw = 0.75 * fsft;
          tR = mix(tR, av, fw);
          tB = mix(tB, av, fw);
          tG = mix(tG, av, fw);
        }
      }
      c = vec3<f32>(c.r * (1.0 - tR.a) + tR.r, c.g * (1.0 - tG.a) + tG.g, c.b * (1.0 - tB.a) + tB.b);
      *ca = max(max(tR.a, tG.a), tB.a);
      // lensOpaque (L4.w): while the lens is on, the pill is opaque glass, so
      // a backdrop:"dom" underlay (the bar's own DOM edge) does not show
      // through unbent between the pill rim and the bent bar edge
      *ca = max(*ca, kA * clamp(L4.w, 0.0, 1.0) * (1.0 - seeOf(ii)));
      // lens rim: thin outline with a narrow colour fringe just inside it
      let dpx = -g.sd;
      let ow = max(L3.w, 0.1);
      let fr = max(L3.y, 0.1) * (1.0 + 2.0 * fsft);
      let dark = 1.0 - smoothstep(0.2 * ow, ow, dpx);
      let e0 = ow + 0.1;
      let eR = 1.0 - smoothstep(e0, e0 + fr, dpx);
      let eG = 1.0 - smoothstep(e0 + 0.5 * fr, e0 + 1.5 * fr, dpx);
      let eB = 1.0 - smoothstep(e0 + fr, e0 + 2.0 * fr, dpx);
      let fringe = vec3<f32>(eR - eG, eG - 0.5 * (eR + eB), eB - eG) * L3.x * (1.0 - 0.5 * fsft);
      // outline: dark on dark glass, pale grey on light glass
      c = mix(c, c * 0.45, dark * kA * clamp(L3.z, 0.0, 1.0) * (1.0 - 0.6 * dot(c, LUMA))) + fringe * kA;
      *ca = max(*ca, dark * kA * step(0.001, L3.z));
    }
  }
  var res = colorOps(I, c, g);
  // restDim (slot 5 .w): darker body at rest, fading out with the lens
  if (7u * ii + 5u < arrayLength(&cnt)) {
    let C5r = cnt[7u * ii + 5u];
    if (C5r.y > 0.5 && C5r.w > 0.0) {
      let kR = min(1.0, clamp(cnt[7u * ii].x, 0.0, 1.0) * 10.0);
      res = res * (1.0 - clamp(C5r.w, 0.0, 1.0) * (1.0 - kR));
      // opaque too: otherwise the bar's own grey shows through the dimmed body
      *ca = max(*ca, (1.0 - kR) * (1.0 - seeOf(ii)));
    }
  }
  return res;
}

// ---------------- background blit ----------------
struct BgOut {
  @builtin(position) pos : vec4<f32>,
};
@vertex
fn vs_bg(@builtin(vertex_index) vi : u32) -> BgOut {
  // one oversized triangle covering the viewport
  let xy = vec2<f32>(f32((vi << 1u) & 2u), f32(vi & 2u));
  var o : BgOut;
  o.pos = vec4<f32>(xy * 2.0 - 1.0, 0.0, 1.0);
  return o;
}
@fragment
fn fs_bg(f : BgOut) -> @location(0) vec4<f32> {
  return vec4<f32>(tapL(f.pos.xy / G.pxPerCss, lodAA()), 1.0);
}

// ---------------- instanced glass ----------------
struct GlassOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) @interpolate(flat) ii : u32,
};

@vertex
fn vs_glass(@builtin(vertex_index) vi : u32, @builtin(instance_index) ii : u32) -> GlassOut {
  let I = inst[ii];
  let half = max(I.rect.zw * 0.5, vec2<f32>(0.5));
  let shortHalf = min(half.x, half.y);
  var reach = 0.0;
  if (I.shadow.x > 0.0) { reach = clamp(I.shadow.y, 0.0, 10.0) * shortHalf; }
  // deform: stretch a (+25% bulge) along d, 1/a across → bound by the max
  let a = max(1.0 + clamp(I.morph.x, -0.8, 4.0), 0.2);
  let k = max(a * (1.0 + 0.25 * clamp(I.morph.x, 0.0, 1.0)), 1.0 / a);
  let e0 = (half + vec2<f32>(reach)) * k;
  // F5: bound of the rotated box
  let rc = abs(cos(I.adapt.w));
  let rs = abs(sin(I.adapt.w));
  let ext = vec2<f32>(rc * e0.x + rs * e0.y, rs * e0.x + rc * e0.y) + vec2<f32>(AA_PX + 2.0);
  let lo = max(I.rect.xy - ext, max(I.clip.xy, vec2<f32>(-4.0)));
  let hi = max(min(I.rect.xy + ext, min(I.clip.zw, G.layerCss + vec2<f32>(4.0))), lo);
  var corner = array<vec2<f32>, 6>(
    vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 0.0), vec2<f32>(0.0, 1.0),
    vec2<f32>(0.0, 1.0), vec2<f32>(1.0, 0.0), vec2<f32>(1.0, 1.0)
  );
  let q = mix(lo, hi, corner[vi]);
  let ndc = q / max(G.layerCss, vec2<f32>(1.0)) * 2.0 - 1.0;
  var o : GlassOut;
  o.pos = vec4<f32>(ndc.x, -ndc.y, 0.0, 1.0);
  o.ii = ii;
  return o;
}

@fragment
fn fs_glass(f : GlassOut) -> @location(0) vec4<f32> {
  let I = inst[f.ii];
  let p = f.pos.xy / G.pxPerCss; // pixel centre in layer CSS px
  if (any(p < I.clip.xy) || any(p >= I.clip.zw)) { return vec4<f32>(0.0); }
  let g = geoOf(I, p);

  // Debug: 1 CSS px band on the SDF zero contour. Half-open interval of
  // length exactly 1 (biased 0.01 inward) → one pixel centre per scanline.
  if (G.flags.x > 0.5 && g.sd > -0.51 && g.sd <= 0.49) {
    return vec4<f32>(1.0, 0.0, 1.0, 1.0);
  }
  let op = clamp(I.shadow.w, 0.0, 1.0);
  if (op <= 0.0) { return vec4<f32>(0.0); }

  // Drop shadow (legacy units: distance / short half-edge).
  let dn = max(g.sd, 0.0) / g.shortHalf;
  var s = 1.0 - smoothstep(0.0, max(I.shadow.y, 1e-4), dn);
  s = pow(s, clamp(I.shadow.z, 0.1, 20.0)) * clamp(I.shadow.x, 0.0, 1.0);

  let a = 1.0 - smoothstep(-AA_PX, AA_PX, g.sd);
  if (a <= 0.001) {
    if (s <= 0.0) { return vec4<f32>(0.0); }
    return vec4<f32>(0.0, 0.0, 0.0, s * op);
  }
  var ca = 0.0;
  let inside = glassColor(I, f.ii, p, g, &ca);
  // Content is opaque ink on the surface: a see-through slab (opacity < 1,
  // e.g. over a DOM underlay) still shows it at full strength.
  let opE = op + (1.0 - op) * clamp(ca, 0.0, 1.0);
  var outC = vec4<f32>(inside * a, a + (1.0 - a) * s) * opE;
  // a seeThrough child pill cuts this slab out under itself (slot 6 .y set by
  // the packer on the parent only), so the parent's straight edge and body do
  // not show through the see-through pill
  if (7u * f.ii + 6u < arrayLength(&cnt) && cnt[7u * f.ii + 6u].y > 0.5) {
    var cut = 0.0;
    let n = arrayLength(&inst);
    for (var j = 0u; j < n; j = j + 1u) {
      if (j == f.ii || inst[j].morph.w != f32(f.ii)) { continue; }
      let sj = seeOf(j);
      if (sj <= 0.0) { continue; }
      let gj = geoOf(inst[j], p);
      cut = max(cut, sj * (1.0 - smoothstep(-AA_PX, AA_PX, gj.sd)) * step(1e-4, inst[j].shadow.w));
    }
    outC = outC * (1.0 - cut);
  }
  return outC;
}
`;
// ==== [/REGION:WGSL_GLASS] ====

// ==== [REGION:WGSL_BG] ====
// Owner: G2. Background blit / mip-generation / procedural WGSL (plan §2.3).
//
// Gaussian mip pyramid. Level k is built from level k-1 by a SEPARABLE
// blur-then-decimate: an H pass (level k-1 → temp, width halved) and a V pass
// (temp → level k, height halved). Each pass is a 12-tap Gaussian with
// σ = √3 source texels centred between the two source texels that fold into a
// destination texel. σ adds in quadrature, so level k is the level-0 image
// blurred by
//     σ_k = sqrt(4^k - 1) level-0 texels   (1.73, 3.87, 7.94, 15.97, … ≈ 2^k)
// → for a frost of σ_t level-0 texels, lod = 0.5 * log2(1 + σ_t²)
//   (σ_t = frostCssPx * texelsPerCssPx, texelsPerCssPx = _bgMapping()[7]).
// Edges follow the display wrap mode (bgP.wrap: 0 clamp, 1 mirror, 2 repeat)
// so a mirrored / tiled background blurs seamlessly across its border.
// textureLoad + integer wrap (no sampler) keeps odd sizes and 1-texel levels
// exact. A resample pass (box filter of bilinear taps) shrinks an over-budget
// source into level 0 on the GPU.

// Gaussian tap weights for the 12-tap pass (distances ±0.5 … ±5.5 texels).
const BG_MIP_SIGMA = Math.sqrt(3);
const BG_MIP_W = (() => {
  const w = [];
  for (let j = -5; j <= 6; j++) w.push(Math.exp(-((j - 0.5) ** 2) / (2 * BG_MIP_SIGMA * BG_MIP_SIGMA)));
  const s = w.reduce((a, b) => a + b, 0);
  return w.map((v) => v / s);
})();

const WGSL_BG = `
struct BgP {
  wrap : u32,          // 0 clamp, 1 mirror, 2 repeat
  pad  : u32,
  dst0 : vec2<f32>,    // level-0 size (resample pass)
};
@group(0) @binding(0) var bgSrc  : texture_2d<f32>;
@group(0) @binding(1) var<uniform> bgP : BgP;
@group(0) @binding(2) var bgSamp : sampler;

// Fullscreen triangle.
@vertex
fn bg_vs(@builtin(vertex_index) vi : u32) -> @builtin(position) vec4<f32> {
  let x = f32((vi << 1u) & 2u);
  let y = f32(vi & 2u);
  return vec4<f32>(x * 2.0 - 1.0, 1.0 - y * 2.0, 0.0, 1.0);
}

fn bgWrap(i : i32, n : i32) -> i32 {
  if (bgP.wrap == 2u) { return ((i % n) + n) % n; }
  if (bgP.wrap == 1u) {
    let p = 2 * n;
    var m = ((i % p) + p) % p;
    if (m >= n) { m = p - 1 - m; }
    return m;
  }
  return clamp(i, 0, n - 1);
}

fn bgTap(c : vec2<i32>, dims : vec2<i32>) -> vec4<f32> {
  return textureLoad(bgSrc, vec2<i32>(bgWrap(c.x, dims.x), bgWrap(c.y, dims.y)), 0);
}

// One separable blur-then-decimate pass along dir (1,0) or (0,1).
fn bgDown(pos : vec2<f32>, dir : vec2<i32>) -> vec4<f32> {
  let dims = vec2<i32>(textureDimensions(bgSrc, 0));
  let o = vec2<i32>(pos);
  let b = o + o * dir; // along dir: 2*o (dest centre sits between 2o and 2o+1)
  var s = vec4<f32>(0.0);
${BG_MIP_W.map((w, k) => `  s = s + bgTap(b + dir * ${k - 5}, dims) * ${w.toFixed(8)};`).join("\n")}
  return s;
}

@fragment
fn bg_down_h(@builtin(position) p : vec4<f32>) -> @location(0) vec4<f32> {
  return bgDown(p.xy, vec2<i32>(1, 0));
}
@fragment
fn bg_down_v(@builtin(position) p : vec4<f32>) -> @location(0) vec4<f32> {
  return bgDown(p.xy, vec2<i32>(0, 1));
}

// Over-budget source → level 0: box filter of n×n bilinear taps spanning the
// source footprint of one destination texel (n = ceil(scale), ≤ 8 per axis).
@fragment
fn bg_resample(@builtin(position) p : vec4<f32>) -> @location(0) vec4<f32> {
  let sdim = vec2<f32>(textureDimensions(bgSrc, 0));
  let uv = p.xy / bgP.dst0;
  let sc = sdim / bgP.dst0;
  let n = clamp(ceil(sc), vec2<f32>(1.0, 1.0), vec2<f32>(8.0, 8.0));
  var s = vec4<f32>(0.0);
  for (var j = 0.0; j < n.y; j = j + 1.0) {
    for (var i = 0.0; i < n.x; i = i + 1.0) {
      let off = ((vec2<f32>(i, j) + 0.5) / n - 0.5) * sc / sdim;
      s = s + textureSampleLevel(bgSrc, bgSamp, uv + off, 0.0);
    }
  }
  return s / (n.x * n.y);
}
`;

// Content layers (addContent): one composite texture per frame-with-motion,
// covering the viewport band (region R, document space, `s` texels per CSS
// px). Pass 1 paints the background pyramid into it, pass 2 draws every
// visible page media element (img/video/canvas) as a quad with its
// border-radius, object-fit and overflow clip. The composite then gets the
// same Gaussian pyramid, and the glass samples it in place of the background
// (same bind slot, mapping and LOD rule — no glass-shader change).
const WGSL_CONTENT = `
struct CmpBg {
  mo    : vec2<f32>,   // bg origin, region CSS px
  ms    : vec2<f32>,   // bg size, CSS px
  s     : f32,         // composite texels per CSS px
  lod   : f32,         // bg pyramid LOD matching the composite resolution
  pad   : vec2<f32>,
};
@group(0) @binding(0) var cTex  : texture_2d<f32>;
@group(0) @binding(1) var<uniform> cb : CmpBg;
@group(0) @binding(2) var cSamp : sampler;

@vertex
fn cmp_vs(@builtin(vertex_index) vi : u32) -> @builtin(position) vec4<f32> {
  let x = f32((vi << 1u) & 2u);
  let y = f32(vi & 2u);
  return vec4<f32>(x * 2.0 - 1.0, 1.0 - y * 2.0, 0.0, 1.0);
}
@fragment
fn cmp_bg(@builtin(position) p : vec4<f32>) -> @location(0) vec4<f32> {
  let css = p.xy / cb.s;
  let c = textureSampleLevel(cTex, cSamp, (css - cb.mo) / cb.ms, cb.lod);
  return vec4<f32>(c.rgb, 1.0);
}
`;
const WGSL_CONTENT_QUAD = `
struct Cnt {
  rect  : vec4<f32>,   // x, y, w, h   region CSS px (element box)
  radii : vec4<f32>,   // tl, tr, br, bl CSS px
  clip  : vec4<f32>,   // x0, y0, x1, y1 region CSS px
  img   : vec4<f32>,   // object-fit image box x, y, w, h
  reg   : vec4<f32>,   // regionW, regionH (CSS px), s, 0
};
@group(0) @binding(0) var qTex  : texture_2d<f32>;
@group(0) @binding(1) var<uniform> q : Cnt;
@group(0) @binding(2) var qSamp : sampler;

@vertex
fn cnt_vs(@builtin(vertex_index) vi : u32) -> @builtin(position) vec4<f32> {
  let a = max(q.rect.xy, q.clip.xy) - vec2<f32>(1.0, 1.0);
  let b = min(q.rect.xy + q.rect.zw, q.clip.zw) + vec2<f32>(1.0, 1.0);
  var C = array<vec2<f32>, 6>(vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 0.0), vec2<f32>(0.0, 1.0),
                              vec2<f32>(0.0, 1.0), vec2<f32>(1.0, 0.0), vec2<f32>(1.0, 1.0));
  let c = mix(a, b, C[vi]);
  let n = c / q.reg.xy;
  return vec4<f32>(n.x * 2.0 - 1.0, 1.0 - n.y * 2.0, 0.0, 1.0);
}
@fragment
fn cnt_fs(@builtin(position) pp : vec4<f32>) -> @location(0) vec4<f32> {
  let p = pp.xy / q.reg.z;
  let uv = (p - q.img.xy) / q.img.zw;
  let col = textureSample(qTex, qSamp, uv);
  // rounded box (per-corner radius by quadrant)
  let h = q.rect.zw * 0.5;
  let l = p - (q.rect.xy + h);
  var r = select(q.radii.x, q.radii.y, l.x > 0.0);
  if (l.y > 0.0) { r = select(q.radii.w, q.radii.z, l.x > 0.0); }
  r = min(r, min(h.x, h.y));
  let k = abs(l) - h + vec2<f32>(r, r);
  let d = min(max(k.x, k.y), 0.0) + length(max(k, vec2<f32>(0.0, 0.0))) - r;
  var a = clamp(0.5 - d * q.reg.z, 0.0, 1.0);
  let inClip = p.x >= q.clip.x && p.y >= q.clip.y && p.x < q.clip.z && p.y < q.clip.w;
  let inImg = all(uv >= vec2<f32>(0.0, 0.0)) && all(uv <= vec2<f32>(1.0, 1.0));
  a = a * select(0.0, 1.0, inClip && inImg);
  return col * a;
}
`;
// ==== [/REGION:WGSL_BG] ====

// ==== [REGION:SLAB] ====
// Owner: G3. class Slab (per-host state) + SlabTrackingImpl (engine-side DOM
// tracking: observers, layout epochs, CSS-motion tracking, measuring, clip,
// z-order, visibility). See CONTRACT §2.
//
// DRIFT MODEL (G3):
//  - slab.geom is DOCUMENT space, measured by _measureDirty() in one read-only
//    batch per frame (host gBCR + overflow-ancestor rects). All engine DOM
//    WRITES (engine `scale`/`translate` on hosts) happen earlier in the same
//    frame, in slab.tick(), so a frame costs at most one style/layout flush.
//  - A frame is requested (engine._kick) by LAYOUT EPOCHS: ResizeObserver on
//    hosts, their parents, <html>, <body> and the container; a MutationObserver
//    (childList/class/style/characterData); document.fonts; capture-phase
//    `load` (img/video/iframe/link); breakpoint changes (responsive option);
//    engine.relayout(). Each epoch marks every slab dirty; style/childList
//    epochs also re-detect sticky/fixed, clip ancestors, opacity, parent,
//    radius:"auto" and DOM order (cached per element per pass).
//  - CSS MOTION: transitionrun/animationstart (capture) register the running
//    Animation objects (document.getAnimations()); while one is running the
//    affected slabs are re-measured every frame and the loop is kept alive.
//    transform/opacity motion affects only slabs inside its target; layout
//    properties (height, margin, top...) affect all slabs; paint-only ones
//    (color, background...) are ignored. WAAPI element.animate() fires no
//    event: call slab.track(anim|ms|promise) or engine.track(...).
//  - Visibility is geometric (our own measure vs the viewport, expanded by the
//    shadow reach, ∩ clip) so a slab is drawn in the same frame it scrolls in.
//    The IntersectionObserver (rootMargin from the max shadow reach) is only a
//    "measure me" hint; cached doc-space geoms are checked each frame without
//    DOM reads, and scroll events from an inner scroller dirty its slabs.
//  - ROTATION (F5): the host's own 2D rotation (computed transform, read on
//    style epochs) goes to Inst adapt.w; the un-rotated size (offsetWidth/
//    Height × matrix scale) is read with the rect. Centre = AABB centre; geom
//    stays the AABB for culling. Skew and rotated ANCESTORS are still AABB.
//  - Compositor scroll: the canvas redraws on the main thread, so on-screen
//    lag during fling is G5's scroll band (in-frame drift here is 0).

// Inline host properties the engine may write besides SAVED_HOST_STYLES.
const SLAB_EXTRA_STYLES = ["scale", "translate"];
// Named-state priority (first = strongest). Unknown names rank before hover.
const STATE_PRIORITY = ["disabled", "active", "pressed", "dragging", "selected", "checked", "hover", "focus"];
// Easing without overshoot for prefers-reduced-motion.
const CALM_EASING = "cubic-bezier(0.2, 0.8, 0.2, 1)";
// CSS properties whose animation never moves anything (ignored for tracking).
const PAINT_ONLY_PROPS = /^(color|background(-color|-image|-position.*|-size)?|box-shadow|text-shadow|outline(-.*)?|border(-(top|right|bottom|left))?-color|fill|stroke|filter|backdrop-filter|caret-color|text-decoration-color|accent-color|visibility|mask.*|clip-path|cursor|z-index)$/;
// Properties that move/fade only the target's own subtree.
const SUBTREE_PROPS = /^(transform|translate|rotate|scale|opacity|offset(-.*)?|perspective(-origin)?|transform-origin)$/;

// Safety clamps for user params (L12): values outside break the shader.
const PARAM_SAFE = {
  corner: [0, 1], curve: [0.05, 64], blur: [0, 50], refract: [0, 20], dispersion: [0, 10],
  border: [0, 1], tint: [0, 1], shadowDark: [0, 1], shadowSpread: [0, 10], shadowThick: [0.1, 64],
  frost: [-1, 200], borderWidth: [-1, 100], borderBrightness: [-1, 4], specular: [0, 4],
  specularPower: [1, 256], tintR: [0, 1], tintG: [0, 1], tintB: [0, 1], tintAmount: [0, 1],
  saturation: [0, 10], opacity: [0, 1], adaptive: [0, 1],
  radiusTL: [-1, 1e5], radiusTR: [-1, 1e5], radiusBR: [-1, 1e5], radiusBL: [-1, 1e5],
};
const _warnedParam = new Set();
// Normalised params → validated copy (nulls kept: they mean "revert").
function validateParams(p) {
  for (const k of Object.keys(p)) {
    const v = p[k];
    const r = PARAM_SAFE[k];
    if (v === null || !r) continue;
    const c = Math.min(r[1], Math.max(r[0], v));
    if (c !== v) {
      if (!_warnedParam.has(k)) {
        _warnedParam.add(k);
        console.warn(`LiquidGlass: ${k}=${v} out of range [${r[0]}, ${r[1]}], clamped.`);
      }
      p[k] = c;
    }
  }
  return p;
}

// CSS easing string → f(t). Supports cubic-bezier(), linear, ease*, steps-free.
const _easeCache = new Map();
function easingFn(str) {
  str = String(str || "ease").trim();
  let f = _easeCache.get(str);
  if (f) return f;
  const named = {
    linear: [0, 0, 1, 1], ease: [0.25, 0.1, 0.25, 1], "ease-in": [0.42, 0, 1, 1],
    "ease-out": [0, 0, 0.58, 1], "ease-in-out": [0.42, 0, 0.58, 1],
  };
  let c = named[str];
  const m = /^cubic-bezier\(\s*([-\d.e]+)\s*,\s*([-\d.e]+)\s*,\s*([-\d.e]+)\s*,\s*([-\d.e]+)\s*\)$/i.exec(str);
  if (m) c = [+m[1], +m[2], +m[3], +m[4]];
  if (!c) c = named.ease;
  const [x1, y1, x2, y2] = c;
  const bx = (t) => 3 * x1 * t * (1 - t) * (1 - t) + 3 * x2 * t * t * (1 - t) + t * t * t;
  const by = (t) => 3 * y1 * t * (1 - t) * (1 - t) + 3 * y2 * t * t * (1 - t) + t * t * t;
  const dx = (t) => 3 * x1 * (1 - t) * (1 - t) + 6 * (x2 - x1) * t * (1 - t) + 3 * (1 - x2) * t * t;
  f = (x) => {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    let t = x;
    for (let i = 0; i < 8; i++) {
      const d = dx(t);
      if (Math.abs(d) < 1e-6) break;
      t -= (bx(t) - x) / d;
      t = Math.min(1, Math.max(0, t));
    }
    return by(t);
  };
  _easeCache.set(str, f);
  return f;
}

// Resolve a geometry target to {x, y, w, h} in viewport CSS px (reads DOM).
function targetRectVp(t) {
  if (t.rectOf) {
    const r = t.rectOf.getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  }
  return { x: +t.x || 0, y: +t.y || 0, w: Math.max(0, +(t.w ?? t.width) || 0), h: Math.max(0, +(t.h ?? t.height) || 0) };
}

class Slab {
  constructor(host, opts, engine) {
    this.host = host;
    this.engine = engine;
    this.shape = opts.shape || "square";

    // base = engine defaults < shape preset < user params < matching
    // responsive overrides < radius:"auto" (all PARAM_SPEC keys).
    this._userParams = {};
    for (const [k, v] of Object.entries(validateParams(normalizeParams(opts))))
      if (v !== null) this._userParams[k] = v;
    this._radiusAuto = opts.radius === "auto";
    this._autoRadii = null;
    this._responsive = [];
    this._setResponsive(opts.responsive);
    this._rebuildBase();

    // States: hover/active/focus (+ named via opts.states / setState()).
    this._states = {};
    this._stateOn = {};
    for (const st of ["hover", "active", "focus"]) this._setState(st, opts[st]);
    if (opts.states) for (const [k, v] of Object.entries(opts.states)) this._setState(k, v);

    this.current = { ...this.base };
    this.target = { ...this.base };

    this.transition = { ...DEFAULT_TRANSITION, ...(opts.transition || {}) };

    // ---- Contract fields (CONTRACT §2) ----
    this.geom = null;
    this.scale = 1; // DOM-tracked slabs: gBCR already includes every CSS scale
    this.clip = null;
    this.opacity = 1; // = host/ancestor CSS opacity × engine fade (_fade)
    this.deform = { amt: 0, dx: 0, dy: 0 };
    this.velocity = { x: 0, y: 0 }; // CSS px/s of driven geometry
    this.parentSlab = opts.parent && opts.parent instanceof Slab ? opts.parent : null;
    this._parentAuto = opts.parent === undefined || opts.parent === "auto";
    this.layer = opts.layer || "base";
    this.backdrop = opts.backdrop === "dom" ? "dom" : "bg"; // G5: overlay underlay mode
    this._bdExplicit = opts.backdrop !== undefined; // F3: engine fixedBackdrop applies only when unset
    this.z = +opts.z || 0;
    this.order = engine._orderSeq++;
    this._ioVisible = false; // IntersectionObserver hint
    this._visible = false; // drawn this frame (geometric, see header)
    this._rectDirty = true;
    this._lastRect = null;
    this._hidden = false; // visibility:hidden
    this._domOpacity = 1;
    this._fade = 1;
    this._opacityLive = false;
    this._viewportSpace = false; // sticky/fixed host or ancestor (G5 overlay)
    this._clipEls = [];
    this.quad = null;
    this.angle = 0;
    this._alwaysTrack = opts.track === "always";
    this._trackUntil = 0;
    this._trackN = 0;

    // Engine scale tween (hover/active/... `scale`) — written to the CSS
    // `scale` property, composes with the user's own transform.
    this._sc = { from: 1, to: 1, t0: 0, dur: 0, val: 1 };
    this._drive = null; // driven geometry (animateTo / setGeometry)
    this._written = null; // last engine-written "scale|translate" key

    // Save every inline style we may write; _dispose() restores them.
    const s = host.style;
    this._hadStyleAttr = host.hasAttribute("style");
    this._savedStyles = [...SAVED_HOST_STYLES, ...SLAB_EXTRA_STYLES].map((p) => [
      p,
      s.getPropertyValue(p),
      s.getPropertyPriority(p),
    ]);
    s.background = "transparent";
    if (getComputedStyle(host).position === "static") s.position = "relative";
    if (!s.zIndex) s.zIndex = "1";

    this._ac = new AbortController();
    this.interactive = opts.interactive !== false;
    if (this.interactive) this._bind();
  }

  get visible() {
    return this._visible;
  }
  set visible(v) {
    this._visible = !!v;
  }

  // ---------------------------------------------------------- interaction --
  // Pointer events: hover only for a mouse (no sticky hover on touch); active
  // on pointerdown for every pointer, cleared on up/cancel/leave or when a
  // touch moves > 10 px (a scroll). Keyboard Space/Enter = active. Focus state
  // only for :focus-visible (keyboard focus, not mouse clicks).
  _bind() {
    const h = this.host;
    const o = { signal: this._ac.signal };
    let down = null, pressT = 0;
    this._ac.signal.addEventListener("abort", () => clearTimeout(pressT));
    const set = (name, on) => {
      if (!!this._stateOn[name] === on) return;
      this._stateOn[name] = on;
      this._refreshState();
    };
    h.addEventListener("pointerenter", (e) => { if (e.pointerType === "mouse") set("hover", true); }, o);
    h.addEventListener("pointerleave", () => { clearTimeout(pressT); set("hover", false); set("active", false); down = null; }, o);
    h.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      down = { x: e.clientX, y: e.clientY, id: e.pointerId };
      // F2: touch/pen press shows after a short hold. A scroll gesture starts
      // with pointerdown, and an immediate press morphed every card under the
      // finger (and, through nested glass, its badges' backdrop) mid-scroll.
      clearTimeout(pressT);
      const TOUCH_PRESS_MS = this.engine._touchPressMs ?? 100; // F5: engine option touchPressDelay
      if (e.pointerType === "mouse" || TOUCH_PRESS_MS <= 0) set("active", true);
      else pressT = setTimeout(() => { pressT = 0; if (down) set("active", true); }, TOUCH_PRESS_MS);
    }, o);
    h.addEventListener("pointermove", (e) => {
      if (down && e.pointerId === down.id && e.pointerType !== "mouse" &&
          Math.hypot(e.clientX - down.x, e.clientY - down.y) > 10) {
        down = null;
        clearTimeout(pressT);
        set("active", false);
      }
    }, o);
    const up = () => { down = null; clearTimeout(pressT); set("active", false); };
    h.addEventListener("pointerup", up, o);
    h.addEventListener("pointercancel", up, o);
    h.addEventListener("lostpointercapture", up, o);
    h.addEventListener("keydown", (e) => {
      if ((e.key === " " || e.key === "Enter") && !e.repeat) set("active", true);
    }, o);
    h.addEventListener("keyup", (e) => { if (e.key === " " || e.key === "Enter") set("active", false); }, o);
    h.addEventListener("focusin", (e) => {
      let fv = true;
      try { fv = e.target.matches(":focus-visible"); } catch {}
      set("focus", fv);
    }, o);
    h.addEventListener("focusout", (e) => {
      if (e.relatedTarget && h.contains(e.relatedTarget)) return;
      set("focus", false);
      set("active", false);
    }, o);
  }

  // ---------------------------------------------------------- params/states --
  // base = PARAM_DEFAULTS < shape preset < user params < responsive < auto radius.
  _rebuildBase() {
    const shape = normalizeParams(SHAPE_DEFAULTS[this.shape] || {});
    const b = { ...PARAM_DEFAULTS, ...shape, ...this._userParams };
    for (const r of this._responsive) if (r.mql.matches) Object.assign(b, r.params);
    if (this._radiusAuto && this._autoRadii) {
      [b.radiusTL, b.radiusTR, b.radiusBR, b.radiusBL] = this._autoRadii;
    }
    this.base = b;
  }

  // responsive: {"(max-width: 640px)": {...params, hover, active, focus,
  // states:{}, layer}} — merged in declaration order above base, below states.
  _setResponsive(spec) {
    for (const r of this._responsive) r.mql.removeEventListener("change", r.fn);
    this._responsive = [];
    if (!spec || typeof matchMedia !== "function") return;
    for (const [q, raw] of Object.entries(spec)) {
      if (!raw) continue;
      const mql = matchMedia(q);
      const params = {};
      for (const [k, v] of Object.entries(validateParams(normalizeParams(raw))))
        if (v !== null) params[k] = v;
      const states = {};
      for (const st of ["hover", "active", "focus"]) if (st in raw) states[st] = this._normState(raw[st]);
      if (raw.states) for (const [k, v] of Object.entries(raw.states)) states[k] = this._normState(v);
      const fn = () => {
        if (this._disposed) return;
        this._rebuildBase();
        this._applyLayer();
        this._refreshState();
        this.engine._epoch?.({ geom: true, style: true });
      };
      mql.addEventListener("change", fn);
      this._responsive.push({ mql, params, states, layer: raw.layer, fn });
    }
    this._applyLayer();
  }

  _applyLayer() {
    let layer = this._layerBase ?? this.layer;
    this._layerBase = layer;
    for (const r of this._responsive) if (r.mql.matches && r.layer) layer = r.layer;
    this.layer = layer;
  }

  _normState(raw) {
    if (!raw) return null;
    const params = {};
    for (const [k, v] of Object.entries(validateParams(normalizeParams(raw))))
      if (v !== null) params[k] = v;
    return { params, scale: typeof raw.scale === "number" ? raw.scale : undefined };
  }

  // Set (or clear with null/undefined) a state definition.
  _setState(name, raw) {
    if (name === "hover" || name === "active" || name === "focus") this[name] = raw || null;
    this._states[name] = this._normState(raw);
  }

  // Effective state definition (a matching responsive override wins).
  _effState(name) {
    for (let i = this._responsive.length - 1; i >= 0; i--) {
      const r = this._responsive[i];
      if (r.mql.matches && name in r.states) return r.states[name];
    }
    return this._states[name];
  }

  // Public: programmatic named state (selected, checked, disabled, pressed,
  // dragging, custom). States are defined via attach({states:{name:{...}}}).
  setState(name, on = true) {
    on = !!on;
    if (!!this._stateOn[name] === on) return this;
    this._stateOn[name] = on;
    this._refreshState();
    return this;
  }
  getState(name) {
    return !!this._stateOn[name];
  }

  // Resolved per-corner radii [tl,tr,br,bl] in unscaled CSS px (CONTRACT §2).
  get radii() {
    const p = this.current;
    const g = this.geom;
    const legacy = g ? (p.corner || 0) * Math.min(g.w, g.h) * 0.5 : 0;
    return [p.radiusTL, p.radiusTR, p.radiusBR, p.radiusBL].map((r) =>
      r >= 0 ? r : legacy,
    );
  }

  _refreshState() {
    if (this._disposed) return;
    const rank = (n) => {
      const i = STATE_PRIORITY.indexOf(n);
      return i >= 0 ? i : STATE_PRIORITY.indexOf("hover") - 0.5;
    };
    const names = Object.keys(this._stateOn).filter((n) => this._stateOn[n]).sort((a, b) => rank(a) - rank(b));
    const chain = [];
    for (const n of names) {
      const st = this._effState(n);
      if (st) chain.push(st);
    }

    this.target = {};
    for (const k of PARAM_KEYS) {
      let v = this.base[k];
      for (const o of chain) {
        if (o.params[k] !== undefined) {
          v = o.params[k];
          break;
        }
      }
      this.target[k] = v;
    }

    let scale = 1.0;
    for (const o of chain) {
      if (o.scale !== undefined) {
        scale = o.scale;
        break;
      }
    }
    const sc = this._sc;
    if (scale !== sc.to) {
      sc.from = sc.val;
      sc.to = scale;
      sc.t0 = performance.now();
      sc.dur = this.engine._rm() ? Math.min(this.transition.duration, 120) : this.transition.duration;
    }
    this.engine._dirty();
  }

  // dt-based exponential approach: legacy per-frame `rate` at 60 Hz, same
  // wall-clock feel at any refresh rate (L6).
  _tickParams(dt) {
    const rate = Math.min(Math.max(this.transition.rate ?? 0.2, 0), 1);
    const k = 1 - Math.pow(1 - rate, dt * 60);
    let changed = false;
    for (const key of PARAM_KEYS) {
      const t = this.target[key];
      const c = this.current[key];
      if (c === t) continue;
      if (Math.abs(t - c) < 0.0005 || (SENTINEL_KEYS.has(key) && (t < 0 || c < 0))) {
        this.current[key] = t;
      } else {
        this.current[key] = c + (t - c) * k;
      }
      changed = true;
    }
    const d = this._drive;
    if (d && d.r) {
      this.current.radiusTL = d.r.cur[0];
      this.current.radiusTR = d.r.cur[1];
      this.current.radiusBR = d.r.cur[2];
      this.current.radiusBL = d.r.cur[3];
    }
    return changed;
  }

  _tickScale(now) {
    const sc = this._sc;
    if (sc.val === sc.to) return false;
    const p = sc.dur > 0 ? (now - sc.t0) / sc.dur : 1;
    if (p >= 1) {
      sc.val = sc.to;
      return true; // one more frame so the final value is drawn
    }
    const ease = easingFn(this.engine._rm() ? CALM_EASING : this.transition.easing);
    sc.val = sc.from + (sc.to - sc.from) * ease(p);
    return true;
  }

  // Contract: advance animation by dt seconds → animating. All engine DOM
  // writes happen here (before the frame's measure batch).
  tick(dt, now = performance.now()) {
    if (this._disposed) return false;
    let animating = this._tickParams(dt);
    if (this._tickScale(now)) animating = true;
    if (this._drive && this._tickDrive(dt, now)) animating = true;
    this._writeHost();
    const e = this.engine;
    if (this._alwaysTrack || now < this._trackUntil || this._trackN > 0 || e._motionAffects?.(this, now)) {
      this._rectDirty = true;
      animating = true;
    }
    return animating;
  }

  // Write the engine's CSS `scale` (state scale × driven size) and
  // `translate` (driven position) — only when they change; restored to the
  // saved inline values when back to identity.
  _writeHost() {
    let sx = this._sc.val, sy = sx, tx = 0, ty = 0;
    const d = this._drive;
    if (d && d.sync && d.base) {
      const b = d.base;
      sx *= b.w > 0 ? d.cur.w / b.w : 1;
      sy *= b.h > 0 ? d.cur.h / b.h : 1;
      tx = d.cur.x + d.cur.w / 2 - (b.x + b.w / 2) + d.tx0;
      ty = d.cur.y + d.cur.h / 2 - (b.y + b.h / 2) + d.ty0;
    }
    const s = this.host.style;
    const identity = Math.abs(sx - 1) < 1e-5 && Math.abs(sy - 1) < 1e-5 && !d?.sync;
    if (identity) {
      if (this._written) {
        this._restoreStyles(SLAB_EXTRA_STYLES);
        this._written = null;
      }
      this._wsx = this._wsy = 1;
      this._wtx = this._wty = 0;
      return;
    }
    const sv = Math.abs(sx - sy) < 1e-6 ? `${+sx.toFixed(5)}` : `${+sx.toFixed(5)} ${+sy.toFixed(5)}`;
    const tv = d?.sync ? `${+tx.toFixed(3)}px ${+ty.toFixed(3)}px` : null;
    const key = sv + "|" + tv;
    if (key === this._written) return;
    s.scale = sv;
    if (tv !== null) s.translate = tv;
    this._written = key;
    this._wsx = sx;
    this._wsy = sy;
    this._wtx = d?.sync ? tx - d.tx0 : 0;
    this._wty = d?.sync ? ty - d.ty0 : 0;
  }

  _restoreStyles(props) {
    const s = this.host.style;
    for (const [p, v, prio] of this._savedStyles) {
      if (props && !props.includes(p)) continue;
      if (v) s.setProperty(p, v, prio);
      else s.removeProperty(p);
    }
  }

  // ---------------------------------------------------------- driven geometry --
  // slab.animateTo({x,y,w,h} | {rectOf: el}, {stiffness, damping} | {spring:
  // {stiffness, damping}} | {duration, easing}) → Promise<boolean settled>.
  //   x/y/w/h are viewport CSS px (or {space:"doc"}); rectOf follows the
  //   element's live rect every frame. Also accepts radius/radii (animated
  //   with the geometry) and any visual param (lerped as by update()).
  //   opts.sync (default true): the engine writes the host's CSS translate +
  //   scale in the same tick, so the host follows the glass with no DOM lag.
  //   opts.deform: true|number → squash/stretch from velocity (slab.deform).
  // Damping is a ratio (1 = critical). dt-based, sub-stepped at 240 Hz, so the
  // motion is identical at 60/120/144 Hz. Reduced motion → critically damped.
  animateTo(target, opts = {}) {
    if (this._disposed || !target) return Promise.resolve(false);
    const e = this.engine;
    const sx = window.scrollX || 0, sy = window.scrollY || 0;
    const vp = targetRectVp(target);
    const prev = this._drive;
    const space = this._viewportSpace ? "viewport" : "doc";
    const toSpace = (r, from) => {
      if (from === space) return { ...r };
      const k = space === "doc" ? 1 : -1;
      return { x: r.x + k * sx, y: r.y + k * sy, w: r.w, h: r.h };
    };
    const tgt = toSpace(vp, target.rectOf ? "viewport" : target.space || opts.space || "viewport");
    // Start from the current driven rect, else the measured host box.
    let cur, vel;
    if (prev && prev.space === space) {
      cur = { ...prev.cur };
      vel = { ...prev.vel };
    } else {
      const r = this.host.getBoundingClientRect();
      cur = toSpace({ x: r.left, y: r.top, w: r.width / this._sc.val, h: r.height / this._sc.val }, "viewport");
      cur.x += (r.width - cur.w) / 2;
      cur.y += (r.height - cur.h) / 2;
      vel = { x: 0, y: 0, w: 0, h: 0 };
    }
    // Base layout box of the host (visual box minus engine-written offsets).
    let base = prev?.base || null;
    let tx0 = 0, ty0 = 0;
    const sync = opts.sync !== false;
    if (sync) {
      // Always re-read the layout box: the new target is in today's
      // coordinates. Keeping the previous base while the box had moved (iOS
      // overscroll) made the next measure add that movement a second time.
      const r = this.host.getBoundingClientRect();
      const wsx = this._wsx || 1, wsy = this._wsy || 1;
      const bw = r.width / wsx, bh = r.height / wsy;
      const fresh = toSpace({
        x: r.left + r.width / 2 - (this._wtx || 0) - bw / 2,
        y: r.top + r.height / 2 - (this._wty || 0) - bh / 2,
        w: bw, h: bh,
      }, "viewport");
      // the spring's current position moves with the box
      if (base && prev.space === space && !prev.rectOf) {
        cur.x += fresh.x - base.x;
        cur.y += fresh.y - base.y;
      }
      base = fresh;
    }
    if (prev) { tx0 = prev.tx0; ty0 = prev.ty0; }
    const sp = opts.spring || opts;
    const reduce = !!e._rm();
    const d = {
      space, cur, vel, tgt, base, sync, tx0, ty0,
      rectOf: target.rectOf || null,
      mode: opts.instant ? "set" : opts.duration !== undefined && !opts.stiffness && !opts.spring ? "tween" : "spring",
      k: Math.max(1, +sp.stiffness || 300),
      z: reduce ? Math.max(1, +sp.damping || 1) : Math.max(0.05, +sp.damping || 0.8),
      dur: Math.max(0, +opts.duration || 0) * (reduce ? 0.5 : 1),
      ease: easingFn(reduce ? CALM_EASING : opts.easing || "cubic-bezier(0.3, 0.7, 0.3, 1)"),
      t0: performance.now(),
      from: { ...cur },
      deform: opts.deform === true ? 1 : +opts.deform || 0,
      settled: false,
      r: null,
    };
    // Radii (animated with the geometry).
    const rp = normalizeParams({ radius: target.radius, radii: target.radii });
    if (rp.radiusTL !== undefined && rp.radiusTL !== null) {
      const t4 = [rp.radiusTL, rp.radiusTR, rp.radiusBR, rp.radiusBL];
      const c4 = prev?.r ? prev.r.cur.slice() : this.radii.slice();
      d.r = { cur: c4, from: c4.slice(), tgt: t4, vel: [0, 0, 0, 0] };
      Object.assign(this._userParams, { radiusTL: t4[0], radiusTR: t4[1], radiusBR: t4[2], radiusBL: t4[3] });
    } else if (prev?.r) d.r = prev.r;
    if (d.mode === "set") {
      d.cur = { ...tgt };
      d.vel = { x: 0, y: 0, w: 0, h: 0 };
      if (d.r) d.r.cur = d.r.tgt.slice();
      d.settled = true;
    }
    // Other params ride along as an update().
    const rest = { ...target };
    for (const k of ["x", "y", "w", "h", "width", "height", "rectOf", "space", "radius", "radii"]) delete rest[k];
    if (Object.keys(rest).length) this.update(rest);
    else if (d.r) { this._rebuildBase(); this._refreshState(); }
    prev?.resolve?.(false);
    d.promise = new Promise((res) => (d.resolve = res));
    if (d.settled) { d.resolve(true); d.resolve = null; }
    this._drive = d;
    this._rectDirty = true;
    e._dirty();
    return d.promise;
  }

  // Pin the glass (and, with sync, the host) to a rect immediately; null
  // returns the slab to pure DOM tracking.
  setGeometry(rect, opts = {}) {
    if (rect === null || rect === undefined) return this.release();
    return this.animateTo(rect, { ...opts, instant: true });
  }

  // Stop driving: geometry follows the DOM again, engine translate removed.
  release() {
    const d = this._drive;
    if (!d) return Promise.resolve(true);
    d.resolve?.(false);
    this._drive = null;
    this.velocity.x = this.velocity.y = 0;
    this.deform.amt = 0;
    this._rectDirty = true;
    this.engine._dirty();
    return Promise.resolve(true);
  }

  get driven() {
    return !!this._drive;
  }

  _tickDrive(dt, now) {
    const d = this._drive;
    const keys = ["x", "y", "w", "h"];
    let moving = false;
    if (d.mode === "tween" && !d.settled) {
      const p = d.dur > 0 ? Math.min(1, (now - d.t0) / d.dur) : 1;
      const f = d.ease(p);
      for (const k of keys) {
        const nv = d.from[k] + (d.tgt[k] - d.from[k]) * f;
        d.vel[k] = dt > 0 ? (nv - d.cur[k]) / dt : 0;
        d.cur[k] = nv;
      }
      if (d.r) for (let i = 0; i < 4; i++) d.r.cur[i] = d.r.from[i] + (d.r.tgt[i] - d.r.from[i]) * f;
      moving = p < 1;
    } else if (d.mode === "spring" && !d.settled) {
      const k = d.k, c = 2 * Math.sqrt(k) * d.z;
      const steps = Math.max(1, Math.ceil(dt * 240)), h = dt / steps;
      for (let s = 0; s < steps; s++) {
        for (const q of keys) {
          const a = -k * (d.cur[q] - d.tgt[q]) - c * d.vel[q];
          d.vel[q] += a * h;
          d.cur[q] += d.vel[q] * h;
        }
        if (d.r) for (let i = 0; i < 4; i++) {
          const a = -k * (d.r.cur[i] - d.r.tgt[i]) - c * d.r.vel[i];
          d.r.vel[i] += a * h;
          d.r.cur[i] += d.r.vel[i] * h;
        }
      }
      for (const q of keys) if (Math.abs(d.cur[q] - d.tgt[q]) > 0.02 || Math.abs(d.vel[q]) > 1) moving = true;
      if (d.r) for (let i = 0; i < 4; i++) if (Math.abs(d.r.cur[i] - d.r.tgt[i]) > 0.02) moving = true;
    } else if (d.settled && d.rectOf) {
      // settled + rectOf: follow the element's live rect directly
      for (const q of keys) d.cur[q] = d.tgt[q];
    }
    if (!moving && !d.settled) {
      for (const q of keys) { d.cur[q] = d.tgt[q]; d.vel[q] = 0; }
      if (d.r) { d.r.cur = d.r.tgt.slice(); d.r.vel = [0, 0, 0, 0]; }
      d.settled = true;
      d.resolve?.(true);
      d.resolve = null;
      moving = true; // draw the final frame
    }
    // velocity (centre) + optional squash/stretch
    const vx = d.vel.x + d.vel.w / 2, vy = d.vel.y + d.vel.h / 2;
    this.velocity.x = d.settled ? 0 : vx;
    this.velocity.y = d.settled ? 0 : vy;
    if (d.deform && !this.engine._rm()) {
      const sp = Math.hypot(this.velocity.x, this.velocity.y);
      this.deform.amt = Math.min(0.25, (sp / 4000) * d.deform);
      this.deform.dx = sp > 1e-3 ? this.velocity.x / sp : 0;
      this.deform.dy = sp > 1e-3 ? this.velocity.y / sp : 0;
    } else this.deform.amt = 0;
    return moving;
  }

  // Public: keep re-measuring this slab every frame for ms / until a promise
  // or Animation settles (WAAPI, JS-driven motion the engine can't see).
  track(what = 500) {
    const now = performance.now();
    if (typeof what === "number") this._trackUntil = Math.max(this._trackUntil, now + what);
    else {
      const p = what && (what.finished || (typeof what.then === "function" ? what : null));
      if (p) {
        this._trackN++;
        const done = () => { this._trackN = Math.max(0, this._trackN - 1); this.engine._dirty(); };
        Promise.resolve(p).then(done, done);
      }
    }
    this._rectDirty = true;
    this.engine._dirty();
    return this;
  }

  // ---------------------------------------------------------- measuring --
  // Read the host rect into _lastRect + geom in DOCUMENT space (sx/sy =
  // window scroll read once per batch by _measureDirty). → geometry changed?
  // Driven slabs: the glass is the driven rect; the read refreshes the host's
  // base layout box (visual box minus engine-written offsets).
  _measure(sx, sy) {
    const r = this.host.getBoundingClientRect();
    this._lastRect = r;
    this._rectDirty = false;
    let x, y, w, h;
    const d = this._drive;
    if (d) {
      const off = d.space === "doc" ? 1 : 0;
      if (d.sync) {
        const wsx = this._wsx || 1, wsy = this._wsy || 1;
        const bw = r.width / wsx, bh = r.height / wsy;
        const nb = {
          x: r.left + r.width / 2 - (this._wtx || 0) - bw / 2 + off * sx,
          y: r.top + r.height / 2 - (this._wty || 0) - bh / 2 + off * sy,
          w: bw, h: bh,
        };
        // G5: the host's layout box moved (resize / reflow / reparent) → the
        // driven rect follows it in the SAME frame (it is anchored to the
        // layout box), instead of one frame late via the component's own
        // ResizeObserver. A deliberate re-target comes later and overrides.
        const ob = d.base;
        if (ob && !d.rectOf) {
          const ddx = nb.x - ob.x, ddy = nb.y - ob.y;
          if ((ddx || ddy) && Math.abs(ddx) < 1e5 && Math.abs(ddy) < 1e5) {
            for (const o of [d.cur, d.tgt, d.from]) if (o) (o.x += ddx), (o.y += ddy);
          }
        }
        d.base = nb;
      }
      if (d.rectOf) {
        const t = d.rectOf.getBoundingClientRect();
        d.tgt = { x: t.left + off * sx, y: t.top + off * sy, w: t.width, h: t.height };
        if (d.settled) d.cur = { ...d.tgt };
      }
      const c = d.cur, s = this._sc.val;
      const k = d.space === "doc" ? 0 : 1; // viewport → doc
      w = c.w * s;
      h = c.h * s;
      x = c.x + (c.w - w) / 2 + k * sx;
      y = c.y + (c.h - h) / 2 + k * sy;
    } else {
      x = r.left + sx;
      y = r.top + sy;
      w = r.width;
      h = r.height;
      const rs = this._rotS; // F5: rotated host → un-rotated size
      if (rs && this.angle) {
        // exact un-rotated size from the AABB (offsetWidth is rounded):
        // W = c·w + s·h, H = s·w + c·h; near 45° fall back to offset* × scale
        const ar = (this.angle * Math.PI) / 180, c = Math.abs(Math.cos(ar)), sn = Math.abs(Math.sin(ar)), det = c * c - sn * sn;
        let rw = this.host.offsetWidth * rs[0], rh = this.host.offsetHeight * rs[1];
        if (Math.abs(det) > 0.2) (rw = (c * r.width - sn * r.height) / det), (rh = (c * r.height - sn * r.width) / det);
        if (rw !== this._rotW || rh !== this._rotH) (this._rotW = rw), (this._rotH = rh), (this._rotDirty = true);
      }
    }
    let g = this.geom;
    if (!g) g = this.geom = { x: NaN, y: NaN, w: NaN, h: NaN, space: "doc" };
    if (g.x === x && g.y === y && g.w === w && g.h === h && !this._rotDirty) return false;
    this._rotDirty = false;
    g.x = x;
    g.y = y;
    g.w = w;
    g.h = h;
    g.space = "doc";
    return true;
  }

  // Accepts every attach() option (CONTRACT §1b): any param (null reverts it
  // to the default), shape, transition, hover/active/focus/states (null
  // clears), responsive, layer, z, parent, radius:"auto", track.
  update(opts = {}) {
    if (opts.shape !== undefined && opts.shape !== this.shape) this.shape = opts.shape || "square";
    for (const [k, v] of Object.entries(validateParams(normalizeParams(opts)))) {
      if (v === null) delete this._userParams[k];
      else this._userParams[k] = v;
    }
    if ("radius" in opts || "radii" in opts) {
      this._radiusAuto = opts.radius === "auto";
      if (this._radiusAuto) this.engine._epoch?.({ style: true });
    }
    if ("responsive" in opts) this._setResponsive(opts.responsive);
    this._rebuildBase();
    for (const st of ["hover", "active", "focus"]) {
      if (st in opts) this._setState(st, opts[st]);
    }
    if (opts.states) for (const [k, v] of Object.entries(opts.states)) this._setState(k, v);
    if (opts.transition) this.transition = { ...this.transition, ...opts.transition };
    if (opts.layer !== undefined) { this._layerBase = opts.layer || "base"; this._applyLayer(); }
    if (opts.backdrop !== undefined) (this.backdrop = opts.backdrop === "dom" ? "dom" : "bg"), (this._bdExplicit = true); // G5
    if (opts.z !== undefined) { this.z = +opts.z || 0; this.engine._epoch?.({ order: true }); }
    if (opts.parent !== undefined) {
      this._parentAuto = opts.parent === "auto";
      this.parentSlab = opts.parent instanceof Slab ? opts.parent : null;
      if (this._parentAuto) this.engine._epoch?.({ style: true });
    }
    if (opts.track !== undefined) this._alwaysTrack = opts.track === "always";
    this._refreshState();
  }

  // Remove listeners and restore the host's original inline styles.
  _dispose() {
    if (this._disposed) return;
    this._disposed = true;
    this._ac.abort();
    for (const r of this._responsive) r.mql.removeEventListener("change", r.fn);
    this._drive?.resolve?.(false);
    this._drive = null;
    this._restoreStyles(null);
    if (!this._hadStyleAttr && !this.host.getAttribute("style")) this.host.removeAttribute("style");
  }
}

const SlabTrackingImpl = {
  _initTracking() {
    this._orderSeq = 0;
    this._trackAC = new AbortController();
    const sig = { signal: this._trackAC.signal };
    this._ep = { geom: true, style: true, order: true, pending: false };
    this._scrollerSlabs = new Map();
    this._motion = new Map(); // Animation → {target, global, opacity}
    this._motionFrame = -1;
    this._motionGlobal = false;
    this._motionTargets = [];
    this._trackAllUntil = 0;
    this._ioMargin = 0;
    this._roRefs = new Map();
    this.stats.domEpochs = 0;

    // ResizeObserver: hosts (own size) + their parents + <html>/<body>/
    // container (anything that can move a host without resizing it).
    this._ro = new ResizeObserver((entries) => {
      for (const e of entries) {
        const slab = this._byElement.get(e.target);
        if (slab) slab._rectDirty = true;
      }
      this._epoch({ geom: true });
    });
    this._roAdd(document.documentElement);
    if (document.body) this._roAdd(document.body);
    if (this.container) this._roAdd(this.container);

    this._makeIO(64);

    // MutationObserver: DOM inserts/removals, class/style/attribute toggles,
    // text changes → layout epoch. Our own style writes are dropped with
    // takeRecords() in _measureDirty (they happen in the same rAF).
    this._mo = new MutationObserver((recs) => this._onMutations(recs));
    this._mo.observe(document.documentElement, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["class", "style", "hidden", "open", "src", "srcset", "width", "height", "dir", "lang", "colspan", "rows", "cols", "size"],
    });

    // Late fonts / images / stylesheets.
    const onLoad = (e) => {
      const t = e.target;
      if (t && t.nodeType === 1 && /^(IMG|VIDEO|IFRAME|LINK|OBJECT|EMBED|PICTURE|SOURCE|svg|image)$/.test(t.nodeName))
        this._epoch({ geom: true, style: t.nodeName === "LINK" });
    };
    document.addEventListener("load", onLoad, { capture: true, signal: this._trackAC.signal });
    if (document.fonts) {
      document.fonts.addEventListener?.("loadingdone", () => this._epoch({ geom: true }), sig);
      document.fonts.ready?.then(() => !this._destroyed && this._epoch({ geom: true }));
    }

    // CSS motion (capture: hosts, ancestors and anything that pushes layout).
    const onMotion = () => this._scanMotion();
    for (const t of ["transitionrun", "transitionstart", "animationstart", "animationiteration"])
      document.addEventListener(t, onMotion, { capture: true, signal: this._trackAC.signal });
    const onEnd = () => { this._epoch({ geom: true }); };
    for (const t of ["transitionend", "transitioncancel", "animationend", "animationcancel"])
      document.addEventListener(t, onEnd, { capture: true, signal: this._trackAC.signal });

    // Any scroll (window or nested scroller, capture phase) requests a frame;
    // an inner scroller also dirties the slabs it clips.
    this._onScroll = (e) => {
      const list = e.target && e.target !== document ? this._scrollerSlabs.get(e.target) : null;
      if (list) for (const s of list) s._rectDirty = true;
      this._dirty();
    };
    document.addEventListener("scroll", this._onScroll, { passive: true, capture: true, signal: this._trackAC.signal });
    // F5: pseudo-class flips (:hover/:focus/:active/:target) can move layout
    // with no mutation; the next frame re-reads every visible rect (no kick:
    // the same as before when nothing else runs).
    const stale = () => { this._rectStale = true; };
    for (const t of ["pointerover", "pointerout", "pointerdown", "pointerup", "focusin", "focusout", "hashchange"])
      (t === "hashchange" ? window : document).addEventListener(t, stale, { passive: true, capture: true, signal: this._trackAC.signal });
    this._measureScroll = { x: NaN, y: NaN };

    // prefers-reduced-motion: non-bouncy easing, critically damped springs,
    // no deform.
    this._reducedMotion = false;
    if (typeof matchMedia === "function") {
      const mq = matchMedia("(prefers-reduced-motion: reduce)");
      this._reducedMotion = mq.matches;
      mq.addEventListener?.("change", () => (this._reducedMotion = mq.matches), sig);
    }
  },

  // Reduced motion: G4 engine.reducedMotion (option-aware) else our media query.
  _rm() {
    return typeof this.reducedMotion === "boolean" ? this.reducedMotion : this._reducedMotion;
  },

  _roAdd(el) {
    if (!el) return;
    const n = this._roRefs.get(el) || 0;
    if (!n) this._ro.observe(el);
    this._roRefs.set(el, n + 1);
  },
  _roDel(el) {
    if (!el) return;
    const n = (this._roRefs.get(el) || 0) - 1;
    if (n <= 0) {
      this._roRefs.delete(el);
      this._ro.unobserve(el);
    } else this._roRefs.set(el, n);
  },

  // (Re)create the IntersectionObserver with rootMargin ≥ the largest shadow
  // reach (M8: no shadow pop-in at the viewport edge).
  _makeIO(margin) {
    if (margin === this._ioMargin && this._io) return;
    this._io?.disconnect();
    this._ioMargin = margin;
    this._io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const slab = this._byElement.get(e.target);
          if (slab) {
            slab._ioVisible = e.isIntersecting;
            slab._rectDirty = true;
          }
        }
        this._kick?.("io");
      },
      { root: null, rootMargin: `${margin}px`, threshold: 0 },
    );
    for (const s of this.slabs || []) this._io.observe(s.host);
  },

  _isInternal(t) {
    if (!t || t.nodeType !== 1) return false;
    if (t.hasAttribute?.("data-lg-internal")) return true;
    if (t.nodeName === "CANVAS" && (this._layers || []).some((L) => L.canvas === t)) return true;
    return typeof t.className === "string" && t.className.startsWith("lg-engine");
  },

  _onMutations(recs) {
    let geom = false, style = false, order = false;
    for (const r of recs) {
      const t = r.target.nodeType === 1 ? r.target : r.target.parentElement;
      if (this._isInternal(t)) continue;
      if (r.type === "childList") {
        let real = false;
        for (const n of [...r.addedNodes, ...r.removedNodes]) if (!this._isInternal(n)) real = true;
        if (!real) continue;
        geom = style = order = true;
      } else if (r.type === "attributes") geom = style = true;
      else geom = true;
    }
    if (geom) this._epoch({ geom, style, order });
  },

  // Layout epoch: mark everything dirty, request one frame (coalesced).
  _epoch(f = {}) {
    if (this._destroyed) return;
    const ep = this._ep;
    if (f.style) ep.style = true;
    if (f.order) ep.order = true;
    if (f.geom !== false) for (const s of this.slabs) s._rectDirty = true;
    if (!ep.pending) {
      ep.pending = true;
      this.stats.domEpochs++;
      this.stats.layoutEpochs++;
    }
    this._kick?.("layout");
  },

  // Public: force a re-measure + re-detect next frame.
  relayout() {
    this._epoch({ geom: true, style: true, order: true });
    this._dirty();
  },

  // Public: re-measure every visible slab each frame for ms / until a
  // promise / Animation settles (WAAPI or JS motion the engine can't see).
  track(what = 500) {
    const now = performance.now();
    if (typeof what === "number") this._trackAllUntil = Math.max(this._trackAllUntil, now + what);
    else if (what && what.nodeType === 1) this._byElement.get(what)?.track(500);
    else {
      const p = what && (what.finished || (typeof what.then === "function" ? what : null));
      if (p) {
        this._trackAllN = (this._trackAllN || 0) + 1;
        const done = () => { this._trackAllN--; this._dirty(); };
        Promise.resolve(p).then(done, done);
      }
    }
    this._dirty();
    return this;
  },

  // Register running CSS transitions / animations (also WAAPI ones that
  // happen to be running when an event fires).
  _scanMotion() {
    if (this._destroyed || !document.getAnimations) return;
    let any = false;
    for (const a of document.getAnimations()) {
      if (this._motion.has(a) || !(a.playState === "running" || a.pending)) continue;
      const info = this._classifyAnim(a);
      if (!info) continue;
      this._motion.set(a, info);
      any = true;
    }
    if (any) {
      this._motionFrame = -1;
      for (const s of this.slabs) s._rectDirty = true;
      this._kick?.("motion");
    }
  },

  _classifyAnim(a) {
    const target = a.effect && a.effect.target;
    if (!target || this._isInternal(target)) return null;
    let props;
    if (a.transitionProperty) props = [a.transitionProperty];
    else {
      props = [];
      try {
        for (const kf of a.effect.getKeyframes())
          for (const k of Object.keys(kf))
            if (!["offset", "computedOffset", "easing", "composite"].includes(k))
              props.push(k.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase()));
      } catch {}
      if (!props.length) props = ["all"];
    }
    let global = false, subtree = false, opacity = false;
    for (const p of props) {
      if (PAINT_ONLY_PROPS.test(p)) continue;
      if (SUBTREE_PROPS.test(p)) {
        subtree = true;
        if (p === "opacity") opacity = true;
      } else global = true;
    }
    if (global) return { target, global: true, opacity };
    if (!subtree) return null;
    if (!this.slabs.some((s) => target === s.host || target.contains(s.host))) return null;
    return { target, global: false, opacity };
  },

  // Per frame (memoised): prune finished animations → is slab affected?
  _motionAffects(slab, now) {
    if (this._motionFrame !== now) {
      this._motionFrame = now;
      let global = now < this._trackAllUntil || (this._trackAllN || 0) > 0;
      const targets = [];
      for (const [a, info] of this._motion) {
        if (!(a.playState === "running" || a.pending)) {
          this._motion.delete(a);
          continue;
        }
        if (info.global) global = true;
        else targets.push(info);
      }
      this._motionGlobal = global;
      this._motionTargets = targets;
    }
    let hit = this._motionGlobal;
    for (const info of this._motionTargets) {
      if (info.target === slab.host || info.target.contains(slab.host)) {
        hit = true;
        if (info.opacity) slab._opacityLive = true;
      }
    }
    return hit;
  },

  _trackSlab(slab) {
    this._byElement.set(slab.host, slab);
    this._ro.observe(slab.host);
    this._roAdd(slab.host.parentElement);
    slab._roParent = slab.host.parentElement;
    this._io.observe(slab.host);
    this._epoch({ geom: true, style: true, order: true });
  },

  _untrackSlab(slab) {
    if (!slab.host) return;
    this._ro.unobserve(slab.host);
    this._roDel(slab._roParent);
    this._io.unobserve(slab.host);
    if (this._byElement.get(slab.host) === slab) this._byElement.delete(slab.host);
    for (const s of this.slabs) if (s.parentSlab === slab) s.parentSlab = null;
    this._epoch({ geom: false, style: true, order: true });
  },

  // Read-only re-detect pass (style/childList epochs): sticky/fixed, clip
  // ancestors, opacity, visibility, parent, radius:auto, rotation, DOM order,
  // IO margin. Computed style is cached per element for the pass.
  _redetect() {
    const cache = new Map();
    const info = (el) => {
      let c = cache.get(el);
      if (!c) {
        const cs = getComputedStyle(el);
        c = {
          pos: cs.position,
          clips: cs.overflowX !== "visible" || cs.overflowY !== "visible" || /paint|strict|content/.test(cs.contain || ""),
          scroll: /auto|scroll/.test(cs.overflowX + cs.overflowY),
          op: parseFloat(cs.opacity),
        };
        cache.set(el, c);
      }
      return c;
    };
    const docEl = document.documentElement, body = document.body;
    this._scrollerSlabs.clear();
    let maxReach = 64;
    for (const s of this.slabs) {
      const h = s.host;
      if (!h.isConnected) continue;
      const hcs = getComputedStyle(h);
      const hi = info(h);
      s._hidden = hcs.visibility !== "visible";
      let vpSpace = hi.pos === "fixed" || hi.pos === "sticky";
      let mode = hi.pos === "fixed" ? "fixed" : hi.pos === "absolute" ? "absolute" : "normal";
      let op = hi.op;
      let inContainer = true;
      const clipEls = [];
      let parent = null;
      for (let el = h.parentElement; el && el !== docEl; el = el.parentElement) {
        if (!parent && s._parentAuto) {
          const ps = this._byElement.get(el);
          if (ps && ps !== s && this.slabs.includes(ps)) parent = ps;
        }
        if (el === this.container) inContainer = false;
        if (el === body) continue;
        const c = info(el);
        if (c.pos === "fixed" || c.pos === "sticky") vpSpace = true;
        if (inContainer) op *= c.op;
        if (mode === "fixed") continue;
        if (mode === "absolute") {
          if (c.pos === "static") continue;
          if (c.clips) clipEls.push(el);
          mode = c.pos === "fixed" ? "fixed" : c.pos === "absolute" ? "absolute" : "normal";
          continue;
        }
        if (c.clips) clipEls.push(el);
        if (c.pos === "absolute") mode = "absolute";
        else if (c.pos === "fixed") mode = "fixed";
      }
      s._viewportSpace = vpSpace;
      s._clipEls = clipEls;
      for (const el of clipEls) {
        if (!info(el).scroll) continue;
        let l = this._scrollerSlabs.get(el);
        if (!l) this._scrollerSlabs.set(el, (l = []));
        l.push(s);
      }
      s._domOpacity = Number.isFinite(op) ? op : 1;
      s.opacity = s._domOpacity * s._fade;
      if (s._parentAuto) s.parentSlab = parent;
      // radius:"auto" → the host's computed border radii (px or %).
      if (s._radiusAuto) {
        const w = h.offsetWidth || 1, hh = h.offsetHeight || 1;
        const px = (v, ref) => (String(v).trim().endsWith("%") ? (parseFloat(v) / 100) * ref : parseFloat(v) || 0);
        const r = ["borderTopLeftRadius", "borderTopRightRadius", "borderBottomRightRadius", "borderBottomLeftRadius"].map(
          (k) => Math.min(px(hcs[k], Math.min(w, hh)), Math.min(w, hh) / 2),
        );
        if (!s._autoRadii || r.some((v, i) => Math.abs(v - s._autoRadii[i]) > 0.01)) {
          s._autoRadii = r;
          s._rebuildBase();
          s._refreshState();
        }
      }
      // F5: 2D rotation of the host (transform matrix + the `rotate` property)
      // → s.angle (deg) + matrix scale; skew stays AABB (see header).
      const m = /^matrix\(([^)]+)\)/.exec(hcs.transform || "");
      const v = m ? m[1].split(",").map(Number) : [1, 0, 0, 1];
      const rp = /^(?:z\s+|0 0 1\s+)?(-?[\d.e+-]+)(deg|rad|turn)$/.exec((hcs.rotate || "none").trim());
      const ra = rp ? parseFloat(rp[1]) * (rp[2] === "rad" ? 180 / Math.PI : rp[2] === "turn" ? 360 : 1) : 0;
      const skew = Math.abs(v[0] * v[2] + v[1] * v[3]) > 1e-3 * (Math.abs(v[0] * v[3]) + 1e-6);
      const ang = (Math.atan2(v[1], v[0]) * 180) / Math.PI + ra;
      const prevA = s.angle;
      if (!skew && Math.abs(ang) > 1e-3) {
        s.angle = ang;
        s._rotS = [Math.hypot(v[0], v[1]), Math.hypot(v[2], v[3])];
        s.quad = null;
      } else {
        s.angle = 0;
        s.quad = null;
        s._rotS = null;
        s._rotW = s._rotH = 0;
        if (skew && !s._warnedRot) {
          s._warnedRot = true;
          console.warn("LiquidGlass: skewed host — glass uses its axis-aligned bounding box.", h);
        }
      }
      if (s.angle !== prevA) s._rectDirty = s._rotDirty = true;
      const g = s.geom;
      if (g) maxReach = Math.max(maxReach, (s.base.shadowSpread || 0) * Math.min(g.w, g.h) * 0.5 + 8);
    }
    // IO margin bucket (64/128/256/512/1024).
    let b = 64;
    while (b < maxReach && b < 1024) b *= 2;
    if (b !== this._ioMargin) this._makeIO(b);
  },

  // DOM order back-to-front (explicit z first); slabs array sorted in place.
  _sortOrder() {
    const arr = this.slabs;
    arr.sort((a, b) => {
      if (a.z !== b.z) return a.z - b.z;
      if (a.host === b.host) return 0;
      const p = a.host.compareDocumentPosition(b.host);
      if (p & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
      if (p & Node.DOCUMENT_POSITION_PRECEDING) return 1;
      return a.order - b.order;
    });
    for (let i = 0; i < arr.length; i++) arr[i].order = i;
    this._orderSeq = arr.length;
  },

  // Contract: batched per-frame measure (H3). Window scroll once, then host
  // gBCR + clip-ancestor rects of every slab that may be on screen, with no
  // DOM writes in between. Visibility is decided here (geometric). Requests a
  // redraw only when geometry, clip, visibility or the scroll changed.
  // → number of host reads.
  _measureDirty() {
    this._mo?.takeRecords(); // drop records of our own tick() style writes
    const sx = window.scrollX || window.pageXOffset || 0;
    const sy = window.scrollY || window.pageYOffset || 0;
    const vw = window.innerWidth, vh = window.innerHeight;
    const py = this._visPadY || 0; // G5: band covers the viewport ± margin
    const ms = this._measureScroll;
    let changed = ms.x !== sx || ms.y !== sy;
    ms.x = sx;
    ms.y = sy;
    // Where the fixed overlay canvas really is, read every frame with the hosts.
    // iOS rubber-band overscroll shifts the rects of ALL fixed boxes, canvas
    // included; assuming it stayed at 0,0 moved the glass twice as far as the
    // header it sits behind.
    if (this._bandMode) {
      for (const L of this._layers) {
        if (L.space !== "viewport") continue;
        const r = L.canvas.getBoundingClientRect();
        const v = L._vp;
        if (!v || v.x !== r.left || v.y !== r.top) {
          L._vp = { x: r.left, y: r.top };
          changed = true;
        }
      }
    }
    const ep = this._ep;
    if (ep.style) {
      ep.style = false;
      this._redetect();
      changed = true;
    }
    if (ep.order) {
      ep.order = false;
      this._sortOrder();
      changed = true;
    }
    const pendingEpoch = ep.pending;
    ep.pending = false;
    // F5 (audit L5): rect cache. A clean, undriven, non-sticky/fixed host's
    // doc-space geom cannot change without a layout epoch (RO/MO/load/fonts),
    // CSS motion (tick → _rectDirty), an inner-scroller scroll (dirties its
    // slabs), a pseudo-class flip (_rectStale, below) or a "beforeframe"
    // driver (bfActive) — so a window scroll needs no read for it. Any frame
    // with an unregistered running animation (WAAPI) reads everything.
    const readAll = this._rectStale || this._bfActiveFrame || this._unknownMotion() || this._rectCacheOff === true;
    this._rectStale = false;
    const cf = (this._clipFrame = (this._clipFrame || 0) + 1);
    const cc = this._clipCache || (this._clipCache = new WeakMap());
    const clipRect = (el) => {
      let c = cc.get(el);
      if (!c) cc.set(el, (c = [0, 0, 0, 0, 0]));
      if (c[4] !== cf) {
        const r = el.getBoundingClientRect();
        c[0] = r.left + el.clientLeft + sx;
        c[1] = r.top + el.clientTop + sy;
        c[2] = c[0] + (el.clientWidth || r.width);
        c[3] = c[1] + (el.clientHeight || r.height);
        c[4] = cf;
      }
      return c;
    };
    let n = 0;
    const slabs = this.slabs;
    for (let si = 0; si < slabs.length; si++) {
      const slab = slabs[si];
      if (slab._disposed) continue;
      const g0 = slab.geom;
      const cached = !readAll && !slab._rectDirty && !slab._drive && !slab._viewportSpace && !slab._opacityLive && !!g0 && g0.w === g0.w;
      if (cached) {
        // no read: cached doc geom + cached clip; visibility recomputed below
        if (!slab._visible && !slab._ioVisible) {
          const m = (slab.current.shadowSpread || 0) * Math.min(g0.w, g0.h) * 0.5 + 2;
          if (!(g0.x - sx < vw + m && g0.x + g0.w - sx > -m && g0.y - sy < vh + m + py && g0.y + g0.h - sy > -m - py)) continue;
        }
      } else {
        let need = slab._rectDirty || slab._visible || slab._ioVisible || !!slab._drive;
        if (!need && g0 && !slab._viewportSpace && !slab._clipEls.length) {
          // cached doc-space geom vs the viewport at this scroll (no DOM read)
          const m = (slab.current.shadowSpread || 0) * Math.min(g0.w, g0.h) * 0.5 + 2;
          need = g0.x - sx < vw + m && g0.x + g0.w - sx > -m && g0.y - sy < vh + m + py && g0.y + g0.h - sy > -m - py; // G5: py
        }
        if (!need) continue;
        if (slab._measure(sx, sy)) changed = true;
        n++;
      }
      if (slab._opacityLive) {
        slab._opacityLive = false;
        let op = 1;
        for (let el = slab.host; el && el !== this.container && el !== document.documentElement; el = el.parentElement)
          op *= parseFloat(getComputedStyle(el).opacity);
        if (Number.isFinite(op) && op !== slab._domOpacity) {
          slab._domOpacity = op;
          changed = true;
        }
      }
      const op = slab._domOpacity * slab._fade;
      if (op !== slab.opacity) {
        slab.opacity = op;
        changed = true;
      }
      // clip = ∩ overflow-ancestor padding boxes (doc space); cached slabs
      // keep theirs (an ancestor scroll/resize dirties the slab)
      if (!cached) {
        let has = false, x0 = 0, y0 = 0, x1 = 0, y1 = 0;
        const ce = slab._clipEls;
        for (let k = 0; k < ce.length; k++) {
          const el = ce[k];
          if (!el.isConnected) continue;
          const c = clipRect(el);
          if (has) (x0 = Math.max(x0, c[0])), (y0 = Math.max(y0, c[1])), (x1 = Math.min(x1, c[2])), (y1 = Math.min(y1, c[3]));
          else (has = true), (x0 = c[0]), (y0 = c[1]), (x1 = c[2]), (y1 = c[3]);
        }
        const pc = slab.clip;
        if (!has) {
          if (pc) (changed = true), (slab.clip = null);
        } else if (!pc) {
          changed = true;
          slab.clip = { x0, y0, x1, y1 };
        } else if (pc.x0 !== x0 || pc.y0 !== y0 || pc.x1 !== x1 || pc.y1 !== y1) {
          changed = true;
          (pc.x0 = x0), (pc.y0 = y0), (pc.x1 = x1), (pc.y1 = y1);
        }
      }
      const clip = slab.clip;
      // geometric visibility (viewport expanded by the shadow reach, ∩ clip)
      const g = slab.geom;
      let vis = !!g && g.w >= 1 && g.h >= 1 && !slab._hidden && op > 0.002;
      if (vis) {
        const m = (slab.current.shadowSpread || 0) * Math.min(g.w, g.h) * 0.5 + 2;
        vis = g.x - sx < vw + m && g.x + g.w - sx > -m && g.y - sy < vh + m + py && g.y + g.h - sy > -m - py; // G5: py
        if (vis && clip) vis = g.x < clip.x1 && g.x + g.w > clip.x0 && g.y < clip.y1 && g.y + g.h > clip.y0;
      }
      if (vis !== slab._visible) {
        slab._visible = vis;
        changed = true;
      }
    }
    this.stats.measureCount += n;
    if (changed) this.needsRedraw = true;
    if (pendingEpoch && this._hasListeners?.("layout")) this._emit("layout", { epoch: this.stats.domEpochs });
    return n;
  },

  // F5: a running animation that no event registered (WAAPI element.animate)
  // and that may move layout → true (the frame reads every visible rect).
  _unknownMotion() {
    if (!document.getAnimations) return false;
    const ign = this._animIgnore || (this._animIgnore = new WeakSet());
    const list = document.getAnimations();
    let found = false;
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (this._motion.has(a) || ign.has(a) || !(a.playState === "running" || a.pending)) continue;
      const info = this._classifyAnim(a);
      if (!info) { ign.add(a); continue; }
      this._motion.set(a, info); // tracked from now on (tick → _rectDirty)
      this._motionFrame = -1;
      found = true;
    }
    return found;
  },

  _destroyTracking() {
    this._trackAC?.abort();
    this._ro?.disconnect();
    this._io?.disconnect();
    this._mo?.disconnect();
    this._motion?.clear();
  },
};
// ==== [/REGION:SLAB] ====


// ==== [REGION:BACKGROUND] ====
const BG_PROG_PX = 6e6; // F3: progressive mip build, px per frame (~6 ms GPU)
// Owner: G2. Background sources → Gaussian mip-pyramid texture, mapping to
// layer space. See CONTRACT §3 and the WGSL_BG header (σ per level).
//
// Exposed to the renderer (G1):
//   this._bg          {texture, view (ALL mips), mipLevels, width, height,
//                      version, …}  (contract; identity changes on realloc)
//   this._bgView      getter → _bg.view            (null until loaded)
//   this._bgMipCount  getter → _bg.mipLevels       (1 = no pyramid)
//   this._bgSampler   getter → linear/linear/linear-mip sampler whose address
//                      mode matches _bgMapping()[4] (mirror-repeat or repeat).
//                      Identity changes only when the wrap mode changes.
//   this._bgMapping(layer) → Float32Array(8):
//      [0..1] origin (layer CSS px) [2..3] size (CSS px)
//      [4] wrap 0 clamp / 1 mirror / 2 repeat   [5] attachment factor
//      (0 fixed … 1 scroll)  [6] 1 if [5] > 0  [7] level-0 texels per CSS px
// Options (constructor via _initBackground(bg, opts), setBackground(src, opts),
// setBackgroundOptions(opts)):
//   fit | backgroundFit:  "cover" (default) | "contain" | "stretch" |
//                         "repeat" (natural size, tiled) | "width" (legacy
//                         backgroundScroll: full width, top-aligned)
//   attachment | backgroundAttachment: "fixed" (default) | "scroll" |
//                         "parallax" + parallax:0..1 | "parallax(0.3)" | 0..1
//   repeat | backgroundRepeat: "mirror" (default; no smear past the image,
//                         M9) | "clamp" | "repeat"
//   position | backgroundPosition: [x,y] 0..1 | "center" | "top" | "50% 0%"
//   dynamic: true → canvas re-uploaded every frame
//   quality: "mobile"|"balanced"|"high" (else stats.tier, else detected)
//   maxSize: px cap on the level-0 long edge
// Legacy backgroundScroll:true = {fit:"width", attachment:"scroll"}.

// Per-tier budgets (plan-responsive §B5): level-0 long edge, level-0 texels,
// pyramid levels (8 levels → σ up to ~128 texels, enough for 60 px frost).
const BG_TIERS = {
  mobile: { maxDim: 2048, maxTexels: 2048 * 2048, maxLevels: 8 },
  balanced: { maxDim: 4096, maxTexels: 4096 * 2048, maxLevels: 10 },
  high: { maxDim: 4096, maxTexels: 4096 * 4096, maxLevels: 11 },
};
const BG_FITS = new Set(["cover", "contain", "stretch", "repeat", "width"]);
const BG_WRAP = { clamp: 0, mirror: 1, repeat: 2 };
const BG_ADDR = ["clamp-to-edge", "mirror-repeat", "repeat"];

function bgClamp01(v) {
  return Math.min(1, Math.max(0, +v || 0));
}
function bgParsePos(p) {
  if (p == null) return null;
  if (Array.isArray(p)) return [bgClamp01(p[0]), bgClamp01(p[1] ?? p[0])];
  if (typeof p === "object") return [bgClamp01(p.x ?? 0.5), bgClamp01(p.y ?? 0.5)];
  if (typeof p !== "string") return null;
  const K = { left: 0, top: 0, center: 0.5, right: 1, bottom: 1 };
  const parts = p.trim().split(/\s+/);
  let x = 0.5, y = 0.5;
  const val = (s) => (s in K ? K[s] : s.endsWith("%") ? parseFloat(s) / 100 : NaN);
  if (parts.length === 1) {
    const s = parts[0];
    if (s === "top" || s === "bottom") y = K[s];
    else if (Number.isFinite(val(s))) x = val(s);
  } else {
    let a = val(parts[0]), b = val(parts[1]);
    if (parts[0] === "top" || parts[0] === "bottom" || parts[1] === "left" || parts[1] === "right") [a, b] = [b, a];
    if (Number.isFinite(a)) x = a;
    if (Number.isFinite(b)) y = b;
  }
  return [bgClamp01(x), bgClamp01(y)];
}
// Merge user background options into `base` (unknown values warn, are ignored).
function bgOptions(o, base) {
  const out = { ...base };
  if (!o || typeof o !== "object") return out;
  const fit = o.backgroundFit ?? o.fit;
  if (fit !== undefined) {
    if (BG_FITS.has(fit)) out.fit = fit;
    else console.warn("LiquidGlass: unknown background fit", fit);
  }
  const att = o.backgroundAttachment ?? o.attachment;
  const par = o.parallax;
  let m;
  if (typeof att === "number") out.attach = bgClamp01(att);
  else if (att === "fixed") out.attach = 0;
  else if (att === "scroll") out.attach = 1;
  else if (att === "parallax") out.attach = typeof par === "number" ? bgClamp01(par) : 0.5;
  else if (typeof att === "string" && (m = /^parallax\(\s*([\d.]+)\s*\)$/.exec(att))) out.attach = bgClamp01(m[1]);
  else if (att && typeof att === "object" && "parallax" in att) out.attach = bgClamp01(att.parallax);
  else if (att !== undefined) console.warn("LiquidGlass: unknown background attachment", att);
  if (att === undefined && typeof par === "number") out.attach = bgClamp01(par);
  const rep = o.backgroundRepeat ?? o.repeat;
  if (rep !== undefined) {
    if (rep === null || rep in BG_WRAP) out.repeat = rep;
    else console.warn("LiquidGlass: unknown background repeat", rep);
  }
  const pos = o.backgroundPosition ?? o.position;
  if (pos !== undefined) out.position = bgParsePos(pos);
  if (o.dynamic !== undefined) out.dynamic = !!o.dynamic;
  if (o.quality !== undefined) out.quality = o.quality;
  const ms = o.backgroundMaxSize ?? o.maxSize;
  if (typeof ms === "number" && ms > 0) out.maxSize = ms;
  return out;
}
// Cross-origin http(s) URLs need crossOrigin="anonymous"; file:/data:/blob:/
// same-origin must not get it (M2: forced crossOrigin broke file://).
function bgNeedsCors(url) {
  try {
    const u = new URL(url, location.href);
    return /^https?:$/.test(u.protocol) && u.origin !== location.origin;
  } catch {
    return false;
  }
}

const BackgroundImpl = {
  _initBackground(background, opts) {
    this._bg = null;
    this.bgReady = false;
    this.bgDynamic = false;
    this.bgSource = null;
    this.bgAspect = 1;
    this._bgDirty = true;
    this._bgToken = 0; // load token: stale async loads compare and no-op
    this._bgCleanup = null;
    this._bgMap = new Float32Array(8);
    this._pendingBg = background;
    this._bgLive = null; // {kind, src, dynamic} of the current request
    this._bgNat = { w: 1, h: 1 }; // natural source size (CSS px for fit:repeat)
    this._bgInvalid = false;
    this._bgFrameNew = false;
    this._bgVfc = false;
    this._bgVfcLast = -1e9;
    this._bgVideoT = -1;
    this._bgStage = null; // GPU staging texture (over-budget dynamic sources)
    this._bgG = null; // per-device pipelines / samplers
    this._bgResizeBusy = false;
    const legacy = !!(opts?.backgroundScroll ?? this._bgScroll);
    this._bgOpts = bgOptions(opts, {
      fit: legacy ? "width" : "cover",
      attach: legacy ? 1 : 0,
      repeat: null,
      position: null,
      dynamic: false,
      quality: null,
      maxSize: 0,
    });
    const s = this.stats;
    if (s) Object.assign(s, { bgUploads: 0, bgMipBuilds: 0, bgMipCpuMs: 0, bgMipGpuMs: null, bgBytes: 0, bgTexSize: null, bgMipLevels: 0, bgTier: null });
  },

  // ---- getters for the renderer ----
  // With content layers active (addContent) these return the composite
  // (background + page media) instead of the plain background pyramid.
  get _bgView() {
    const c = this._cmpActive;
    return c ? c.view : this._bg ? this._bg.view : null;
  },
  get _bgMipCount() {
    const c = this._cmpActive;
    // F3: while a progressive build runs, sample level 0 only (in-shader blur).
    return c ? c.mipLevels : this._bg ? (this._bg.prog ? 1 : this._bg.mipLevels) : 1;
  },
  get _bgTexW() {
    const c = this._cmpActive || this._bg;
    return c ? c.width : 1;
  },
  get _bgTexH() {
    const c = this._cmpActive || this._bg;
    return c ? c.height : 1;
  },
  get _bgSampler() {
    if (!this.device) return null;
    return this._bgSamplerFor(this._cmpActive ? 0 : this._bgWrapMode());
  },
  _bgSamplerFor(mode) {
    const g = this._bgGpu();
    return (g.samplers[mode] ||= this.device.createSampler({
      magFilter: "linear",
      minFilter: "linear",
      mipmapFilter: "linear",
      addressModeU: BG_ADDR[mode],
      addressModeV: BG_ADDR[mode],
    }));
  },

  _bgWrapMode() {
    const o = this._bgOpts;
    const r = o.repeat ?? (o.fit === "repeat" ? "repeat" : "mirror");
    return BG_WRAP[r] ?? 1;
  },

  _bgTier() {
    const q = this._bgOpts.quality || this.quality || this.stats?.tier;
    if (BG_TIERS[q]) return q;
    if (this._bgTierDetected) return this._bgTierDetected;
    let coarse = false;
    try {
      coarse = matchMedia("(pointer: coarse)").matches;
    } catch {}
    const minScreen = Math.min(screen.width || 9999, screen.height || 9999);
    return (this._bgTierDetected = (coarse && minScreen <= 820) || IS_MOBILE ? "mobile" : "balanced");
  },

  // Level-0 size for a w×h source under the tier/device budget.
  _bgTargetSize(w, h) {
    const t = BG_TIERS[this._bgTier()];
    const lim = this.device.limits.maxTextureDimension2D;
    const maxDim = Math.min(lim, this._bgOpts.maxSize || t.maxDim);
    const s = Math.min(1, maxDim / w, maxDim / h, Math.sqrt(t.maxTexels / (w * h)));
    if (s >= 1) return [w, h];
    return [Math.max(1, Math.floor(w * s)), Math.max(1, Math.floor(h * s))];
  },
  _bgLevels(w, h) {
    const full = Math.floor(Math.log2(Math.max(w, h))) + 1;
    return Math.max(1, Math.min(full, BG_TIERS[this._bgTier()].maxLevels));
  },

  // Per-device GPU objects (rebuilt after device loss).
  _bgGpu() {
    const device = this.device;
    let g = this._bgG;
    if (g && g.device === device) return g;
    const module = device.createShaderModule({ code: WGSL_BG });
    const F = GPUShaderStage.FRAGMENT;
    const bgl = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: F, texture: { sampleType: "float" } },
        { binding: 1, visibility: F | GPUShaderStage.VERTEX, buffer: { type: "uniform" } }, // content quads read it in cnt_vs
        { binding: 2, visibility: F, sampler: { type: "filtering" } },
      ],
    });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [bgl] });
    const mk = (entryPoint) =>
      device.createRenderPipeline({
        layout,
        vertex: { module, entryPoint: "bg_vs" },
        fragment: { module, entryPoint, targets: [{ format: "rgba8unorm" }] },
        primitive: { topology: "triangle-list" },
      });
    g = this._bgG = {
      device,
      bgl,
      pipeH: mk("bg_down_h"),
      pipeV: mk("bg_down_v"),
      pipeR: mk("bg_resample"),
      uni: device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
      uniData: new ArrayBuffer(16),
      clampSamp: device.createSampler({ magFilter: "linear", minFilter: "linear" }),
      samplers: [],
      ts: null,
    };
    if (device.features.has("timestamp-query")) {
      g.ts = {
        qs: device.createQuerySet({ type: "timestamp", count: 64 }),
        res: device.createBuffer({ size: 512, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }),
        read: device.createBuffer({ size: 512, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }),
        busy: false,
      };
    }
    return g;
  },
  _bgBind(view) {
    const g = this._bgG;
    return this.device.createBindGroup({
      layout: g.bgl,
      entries: [
        { binding: 0, resource: view },
        { binding: 1, resource: { buffer: g.uni } },
        { binding: 2, resource: g.clampSamp },
      ],
    });
  },

  // (Re)allocate the pyramid texture when size / levels / device change.
  _bgAlloc(w, h, levels) {
    const device = this.device;
    const old = this._bg;
    if (old && old.device === device && old.width === w && old.height === h && old.mipLevels === levels) return old;
    const bg = (this._bg = this._bgNewTex(w, h, levels));
    bg.version = old ? old.version : 0;
    if (old) this._bgFreeTemp(old), old.texture.destroy();
    return bg;
  },
  // A pyramid texture object (same shape as _bg) — also used for content
  // textures and the content composite.
  _bgNewTex(w, h, levels) {
    const device = this.device;
    const texture = device.createTexture({
      size: [w, h],
      format: "rgba8unorm",
      mipLevelCount: levels,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    const levelViews = [];
    for (let k = 0; k < levels; k++) levelViews.push(texture.createView({ baseMipLevel: k, mipLevelCount: 1 }));
    return {
      texture,
      view: texture.createView(),
      mipLevels: levels,
      width: w,
      height: h,
      version: 0,
      device,
      levelViews,
      temp: null,
      tempViews: null,
      bindH: null,
      bindV: null,
      wrap: -1,
    };
  },
  _bgFreeTemp(bg) {
    bg.temp?.destroy();
    bg.temp = bg.tempViews = bg.bindH = bg.bindV = null;
  },
  _bgFreeStage() {
    this._bgStage?.texture.destroy();
    this._bgStage = null;
  },
  _bgStaging(w, h) {
    let st = this._bgStage;
    if (st && st.device === this.device && st.w === w && st.h === h) return st;
    this._bgFreeStage();
    const texture = this.device.createTexture({
      size: [w, h],
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    this._bgGpu();
    return (this._bgStage = { texture, w, h, device: this.device, bind: this._bgBind(texture.createView()) });
  },

  // One submit: optional resample (stage → level 0), then the separable
  // pyramid (H: level k-1 → temp, V: temp → level k).
  _bgEncode(bg, stage, wrapOverride, allocOnly) {
    const device = this.device;
    const g = this._bgGpu();
    let wrap = this._bgWrapMode();
    const L = bg.mipLevels;
    const t0 = performance.now();
    if (wrapOverride !== undefined) wrap = wrapOverride;
    if (L > 1 && !bg.temp) {
      bg.temp = device.createTexture({
        size: [Math.max(1, bg.width >> 1), bg.height],
        format: "rgba8unorm",
        mipLevelCount: L - 1,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
      });
      bg.tempViews = [];
      bg.bindH = [];
      bg.bindV = [];
      for (let k = 0; k < L - 1; k++) {
        const tv = bg.temp.createView({ baseMipLevel: k, mipLevelCount: 1 });
        bg.tempViews.push(tv);
        bg.bindH.push(this._bgBind(bg.levelViews[k]));
        bg.bindV.push(this._bgBind(tv));
      }
    }
    if (allocOnly) return; // F3: _bgPasses
    if (!stage && L <= 1) {
      bg.wrap = wrap;
      return;
    }
    const u = g.uniData;
    new Uint32Array(u, 0, 2).set([wrap, 0]);
    new Float32Array(u, 8, 2).set([bg.width, bg.height]);
    device.queue.writeBuffer(g.uni, 0, u);
    const enc = device.createCommandEncoder();
    let qi = 0;
    const pass = (pipe, bind, view) => {
      const desc = { colorAttachments: [{ view, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }] };
      if (g.ts) desc.timestampWrites = { querySet: g.ts.qs, beginningOfPassWriteIndex: 2 * qi, endOfPassWriteIndex: 2 * qi + 1 };
      qi++;
      const p = enc.beginRenderPass(desc);
      p.setPipeline(pipe);
      p.setBindGroup(0, bind);
      p.draw(3);
      p.end();
    };
    if (stage) pass(g.pipeR, stage.bind, bg.levelViews[0]);
    for (let k = 1; k < L; k++) {
      pass(g.pipeH, bg.bindH[k - 1], bg.tempViews[k - 1]);
      pass(g.pipeV, bg.bindV[k - 1], bg.levelViews[k]);
    }
    const ts = g.ts && !g.ts.busy && qi > 0 ? g.ts : null;
    if (ts) {
      enc.resolveQuerySet(ts.qs, 0, qi * 2, ts.res, 0);
      enc.copyBufferToBuffer(ts.res, 0, ts.read, 0, qi * 16);
    }
    device.queue.submit([enc.finish()]);
    bg.wrap = wrap;
    this.stats.bgMipBuilds = (this.stats.bgMipBuilds || 0) + 1;
    this.stats.bgMipCpuMs = performance.now() - t0;
    if (ts) {
      ts.busy = true;
      const n = qi;
      ts.read.mapAsync(GPUMapMode.READ).then(
        () => {
          const v = new BigInt64Array(ts.read.getMappedRange(0, n * 16));
          let sum = 0;
          for (let i = 0; i < n; i++) sum += Number(v[2 * i + 1] - v[2 * i]);
          ts.read.unmap();
          ts.busy = false;
          if (sum >= 0 && sum < 1e10) this.stats.bgMipGpuMs = sum / 1e6;
        },
        () => (ts.busy = false),
      );
    }
  },

  _bgBytes() {
    const bg = this._bg;
    if (!bg) return 0;
    let b = 0;
    for (let k = 0; k < bg.mipLevels; k++) b += Math.max(1, bg.width >> k) * Math.max(1, bg.height >> k) * 4;
    if (bg.temp)
      for (let k = 0; k < bg.mipLevels - 1; k++) b += Math.max(1, bg.width >> (k + 1)) * Math.max(1, bg.height >> k) * 4;
    if (this._bgStage) b += this._bgStage.w * this._bgStage.h * 4;
    return b;
  },

  setBackground(src, opts) {
    if (opts) this._bgSetOpts(opts);
    if (src === undefined && opts) return; // options-only call
    this._fbRev = (this._fbRev | 0) + 1; // repaint the CSS fallback's 2D twin
    if (this._fbActive) this._kick("fallback-bg");
    // New request: invalidate any in-flight load and drop its listeners.
    const token = ++this._bgToken;
    if (this._bgCleanup) {
      this._bgCleanup();
      this._bgCleanup = null;
    }
    if (!this._gpuReady) {
      this._pendingBg = src;
      return;
    }
    const ac = new AbortController();
    this._bgCleanup = () => ac.abort();
    const sig = { signal: ac.signal };
    const live = () => token === this._bgToken && !this._destroyed;
    const dyn = !!this._bgOpts.dynamic;

    if (typeof src === "string") {
      this._bgLive = { kind: "url", src, dynamic: false };
      this._bgLoadUrl(src, live, ac);
    } else if (typeof Blob !== "undefined" && src instanceof Blob) {
      this._bgLive = { kind: "blob", src, dynamic: false };
      createImageBitmap(src).then(
        (bmp) => (live() ? this._bgUpload(bmp, bmp.width, bmp.height, false, { src, owned: true, live }) : bmp.close()),
        (e) => live() && this._bgError("load", e),
      );
    } else if (src instanceof HTMLVideoElement) {
      // Live source: upload on each NEW frame (requestVideoFrameCallback), so a
      // paused video costs nothing (L7). The previous background stays until
      // the first frame is available.
      this._bgLive = { kind: "video", src, dynamic: true };
      this._bgFrameNew = false;
      this._bgVideoT = -1;
      this._bgVfcLast = -1e9;
      this._bgVfc = typeof src.requestVideoFrameCallback === "function";
      if (this._bgVfc) {
        let id = 0;
        const onFrame = () => {
          if (!live()) return;
          this._bgFrameNew = true;
          this._bgVfcLast = performance.now();
          this._kick("bg-video");
          id = src.requestVideoFrameCallback(onFrame);
        };
        id = src.requestVideoFrameCallback(onFrame);
        ac.signal.addEventListener("abort", () => src.cancelVideoFrameCallback?.(id));
      }
      const first = () => {
        if (live() && src.readyState >= 2) {
          this._bgFrameNew = true;
          this._kick("bg-video");
        }
      };
      src.addEventListener("loadeddata", first, sig);
      src.addEventListener("seeked", first, sig);
      src.addEventListener("play", () => live() && this._kick("bg-video"), sig);
      first();
    } else if (
      src instanceof HTMLCanvasElement ||
      (typeof OffscreenCanvas !== "undefined" && src instanceof OffscreenCanvas) ||
      (typeof ImageBitmap !== "undefined" && src instanceof ImageBitmap)
    ) {
      this._bgLive = { kind: "canvas", src, dynamic: dyn && !(src instanceof ImageBitmap) };
      this._bgUpload(src, src.width, src.height, this._bgLive.dynamic, { live });
    } else if (src instanceof HTMLImageElement) {
      this._bgLive = { kind: "image", src, dynamic: false };
      const go = () => live() && this._bgUpload(src, src.naturalWidth, src.naturalHeight, false, { live });
      if (src.complete && src.naturalWidth) go();
      else {
        src.addEventListener("load", go, sig);
        src.addEventListener(
          "error",
          () => live() && this._bgError("load", new Error("background <img> failed to load")),
          sig,
        );
      }
    } else if (src != null) {
      this._bgError("source", new Error("unsupported background source"));
    }
  },

  // URL: fetch → blob → createImageBitmap (off-thread decode, never tainted).
  // If fetch fails (file://, cross-origin without CORS) fall back to <img>; a
  // tainted result then fails the upload with an explanatory error (M2).
  _bgLoadUrl(url, live, ac) {
    const short = url.length > 120 ? url.slice(0, 117) + "…" : url;
    const viaImg = () => {
      const img = new Image();
      img.decoding = "async";
      if (bgNeedsCors(url)) img.crossOrigin = "anonymous";
      img.addEventListener("load", () => live() && this._bgUpload(img, img.naturalWidth, img.naturalHeight, false, { src: url, live }), { signal: ac.signal });
      img.addEventListener(
        "error",
        () => live() && this._bgError("load", new Error(`failed to load background "${short}"`)),
        { signal: ac.signal },
      );
      img.src = url;
    };
    let p;
    try {
      p = fetch(url, { signal: ac.signal, credentials: "same-origin" });
    } catch {
      viaImg();
      return;
    }
    p.then((r) => {
      if (!r.ok) {
        const e = new Error(`failed to load background "${short}" (HTTP ${r.status})`);
        e.http = true;
        throw e;
      }
      return r.blob();
    })
      .then((b) => createImageBitmap(b))
      .then((bmp) => {
        if (!live()) return bmp.close();
        this._bgUpload(bmp, bmp.width, bmp.height, false, { src: url, owned: true, live });
      })
      .catch((e) => {
        if (!live() || e?.name === "AbortError") return;
        if (e?.http) this._bgError("load", e);
        else viaImg();
      });
  },

  // Upload `source` (w×h) into the pyramid's level 0 (resized to the tier
  // budget), then build the mips. meta: {src (bookkeeping source, default
  // `source`), owned (close the ImageBitmap after), live()}. On success the
  // source becomes the current background. → true if uploaded synchronously.
  _bgUpload(source, w, h, dynamic, meta = {}) {
    const done = () => meta.owned && source.close?.();
    if (!w || !h || !this.device || this._destroyed) return done(), false;
    const device = this.device;
    const lim = device.limits.maxTextureDimension2D;
    const [tw, th] = this._bgTargetSize(w, h);
    const resize = tw !== w || th !== h;
    if (resize && (!dynamic || w > lim || h > lim)) {
      // Static (or too big to stage): let the browser resample once, async.
      // Latest request wins: a newer resize supersedes this one (audit-1). A
      // dynamic source's per-frame refresh is skipped while one is in flight.
      if (dynamic && this._bgResizeBusy) return done(), false;
      const seq = (this._bgResizeSeq = (this._bgResizeSeq || 0) + 1);
      this._bgResizeBusy = true;
      const live = meta.live || (() => !this._destroyed);
      const latest = () => seq === this._bgResizeSeq && live();
      createImageBitmap(source, { resizeWidth: tw, resizeHeight: th, resizeQuality: "high" }).then(
        (bmp) => {
          if (seq === this._bgResizeSeq) this._bgResizeBusy = false;
          done();
          if (!latest()) return bmp.close();
          this._bgUploadSized(bmp, tw, th, w, h, dynamic, meta.src ?? source, null);
          bmp.close();
        },
        (e) => {
          if (seq === this._bgResizeSeq) this._bgResizeBusy = false;
          done();
          if (latest()) this._bgUploadError(e);
        },
      );
      return false;
    }
    const ok = this._bgUploadSized(source, tw, th, w, h, dynamic, meta.src ?? source, resize);
    done();
    return ok;
  },

  _bgUploadSized(source, tw, th, w, h, dynamic, logical, viaStage) {
    const device = this.device;
    try {
      const bg = this._bgAlloc(tw, th, this._bgLevels(tw, th));
      let stage = null;
      if (viaStage) {
        stage = this._bgStaging(w, h);
        device.queue.copyExternalImageToTexture({ source, flipY: false }, { texture: stage.texture, premultipliedAlpha: true }, [w, h]);
      } else {
        device.queue.copyExternalImageToTexture({ source, flipY: false }, { texture: bg.texture, mipLevel: 0, premultipliedAlpha: true }, [tw, th]);
      }
      bg.prog = null;
      // F3: large static backgrounds build the pyramid over several frames
      // (scissored strips, ~BG_PROG_PX px per frame) instead of one long
      // GPU frame; _bgUpdate drives it and stops once done (no idle rAF).
      if (!dynamic && this._bgProgressive !== false && (viaStage ? w * h : 0) + tw * th * 0.8 > BG_PROG_PX) {
        bg.prog = { ops: this._bgPasses(bg, stage), i: 0, y: 0, wrap: this._bgWrapMode() };
        bg.version++;
        if (!this._bgProgStep(bg)) bg.prog = null; // first slice now (level 0 ready)
        else this._kick("bg-mips");
      } else {
      this._bgEncode(bg, stage);
      bg.version++;
      }
      if (!dynamic && !bg.prog) {
        // Static: the scratch textures are only needed for rebuilds.
        this._bgFreeTemp(bg);
        this._bgFreeStage();
      }
    } catch (e) {
      // e.g. tainted cross-origin source. Keep the previous background and
      // stop re-uploading a broken live source.
      if (this._bgLive && this._bgLive.src === logical) this._bgLive.dynamic = false;
      this.bgDynamic = false;
      this._bgUploadError(e);
      return false;
    }
    const s = this.stats;
    s.bgUploads = (s.bgUploads || 0) + 1;
    s.bgTexSize = [tw, th];
    s.bgMipLevels = this._bg.mipLevels;
    s.bgBytes = this._bgBytes();
    s.bgTier = this._bgTier();
    this.bgSource = logical;
    this.bgDynamic = !!dynamic;
    this.bgAspect = w / h;
    this._bgNat = { w, h };
    this.bgReady = true;
    this._bgDirty = true;
    this._dirty();
    return true;
  },

  _bgUploadError(e) {
    if (e?.name === "SecurityError") {
      const fileHint = typeof location !== "undefined" && location.protocol === "file:";
      e = new Error(
        fileHint
          ? "background is tainted: pages opened from file:// cannot upload images to WebGPU. Serve the page over http(s) or pass a canvas."
          : "cross-origin background without CORS headers (Access-Control-Allow-Origin) cannot be uploaded to WebGPU.",
        { cause: e },
      );
    }
    this._bgError("upload", e);
  },

  _bgError(type, error) {
    console.error(`LiquidGlass: background ${type} error —`, error);
    this._emit("error", { type: "background", message: String(error?.message || error), error });
  },

  // Public: re-upload the current source (a mutated canvas / image).
  invalidateBackground() {
    this._bgInvalid = true;
    this._fbRev = (this._fbRev | 0) + 1;
    this._kick("bg-invalidate");
  },
  refreshBackground() {
    this.invalidateBackground();
  },
  // Public: change fit / attachment / repeat / position without re-uploading.
  setBackgroundOptions(opts) {
    this._bgSetOpts(opts);
  },
  _bgSetOpts(opts) {
    this._bgOpts = bgOptions(opts, this._bgOpts);
    if (this._bgLive?.kind === "canvas" && !(this._bgLive.src instanceof ImageBitmap)) this._bgLive.dynamic = !!this._bgOpts.dynamic;
    this._bgDirty = true;
    this._dirty();
  },

  // F3: ordered pass list for a pyramid build: [pipe, bind, view, w, h].
  _bgPasses(bg, stage) {
    const g = this._bgGpu();
    this._bgEncode(bg, null, undefined, true); // allocate temp + binds only
    const ops = [];
    if (stage) ops.push([g.pipeR, stage.bind, bg.levelViews[0], bg.width, bg.height]);
    for (let k = 1; k < bg.mipLevels; k++) {
      ops.push([g.pipeH, bg.bindH[k - 1], bg.tempViews[k - 1], Math.max(1, bg.width >> k), Math.max(1, bg.height >> (k - 1))]);
      ops.push([g.pipeV, bg.bindV[k - 1], bg.levelViews[k], Math.max(1, bg.width >> k), Math.max(1, bg.height >> k)]);
    }
    return ops;
  },

  // F3: one frame's slice of a progressive build. → true while unfinished.
  _bgProgStep(bg) {
    const P = bg.prog, device = this.device, g = this._bgGpu();
    const u = g.uniData;
    new Uint32Array(u, 0, 2).set([P.wrap, 0]);
    new Float32Array(u, 8, 2).set([bg.width, bg.height]);
    device.queue.writeBuffer(g.uni, 0, u);
    const enc = device.createCommandEncoder();
    let budget = BG_PROG_PX;
    while (P.i < P.ops.length && budget > 0) {
      const [pipe, bind, view, w, h] = P.ops[P.i];
      // the resample (stage → level 0) is a cheap bilinear copy: run it whole so
      // level 0 is complete before the first frame samples it.
      const rows = pipe === g.pipeR ? h : Math.max(1, Math.min(h - P.y, Math.floor(budget / w)));
      const p = enc.beginRenderPass({ colorAttachments: [{ view, loadOp: P.y === 0 ? "clear" : "load", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }] });
      p.setPipeline(pipe);
      p.setBindGroup(0, bind);
      p.setScissorRect(0, P.y, w, rows);
      p.draw(3);
      p.end();
      budget -= rows * w;
      P.y += rows;
      if (P.y >= h) { P.i++; P.y = 0; }
    }
    device.queue.submit([enc.finish()]);
    if (P.i < P.ops.length) return true;
    bg.prog = null;
    bg.wrap = P.wrap;
    bg.version++;
    this.stats.bgMipBuilds = (this.stats.bgMipBuilds || 0) + 1;
    this._bgFreeTemp(bg);
    this._bgFreeStage();
    this._bgDirty = true;
    return false;
  },

  // Contract: per-frame background work. → animating (needs another frame).
  _bgUpdate(now) {
    if (!this.device || this._destroyed || !this._gpuReady) return false;
    const bg = this._bg;
    if (bg && bg.prog) {
      let more = false;
      try {
        more = bg.device === this.device && this._bgProgStep(bg);
      } catch (e) {
        bg.prog = null;
        this._reportError("background", e);
      }
      if (!more) bg.prog = null;
      this.needsRedraw = true;
      return more;
    }
    // Wrap mode changed → rebuild the pyramid edges from level 0 (no upload).
    if (bg && bg.device === this.device && bg.mipLevels > 1 && bg.wrap !== this._bgWrapMode()) {
      try {
        this._bgEncode(bg, null);
        if (!this.bgDynamic) this._bgFreeTemp(bg);
        this._bgDirty = true;
        this.needsRedraw = true;
      } catch (e) {
        this._reportError("background", e);
      }
    }
    const L = this._bgLive;
    let animating = false;
    if (L?.kind === "video") {
      const v = L.src;
      const ready = v.readyState >= 2 && v.videoWidth;
      if (ready && (this._bgFrameNew || this._bgInvalid)) {
        this._bgFrameNew = this._bgInvalid = false;
        this._bgVideoT = v.currentTime;
        this._bgUpload(v, v.videoWidth, v.videoHeight, true);
      } else if (ready && !v.paused && !v.ended && now - this._bgVfcLast > 250) {
        // No rVFC (or it stalled): poll currentTime while playing.
        if (v.currentTime !== this._bgVideoT) {
          this._bgVideoT = v.currentTime;
          this._bgUpload(v, v.videoWidth, v.videoHeight, true);
        }
        animating = true;
      }
    } else if (L && (this._bgInvalid || L.dynamic)) {
      this._bgInvalid = false;
      const s = L.src;
      if (L.kind === "url" || L.kind === "blob") {
        // static decoded sources: nothing to refresh
      } else if (L.kind === "image") {
        if (s.naturalWidth) this._bgUpload(s, s.naturalWidth, s.naturalHeight, false);
      } else if (s.width && s.height) {
        this._bgUpload(s, s.width, s.height, L.dynamic);
      }
      animating = !!L.dynamic;
    } else this._bgInvalid = false;
    return animating || this._cmpAnimating?.(now) === true;
  },

  // Contract: bg placement in `layer` space → Float32Array(8) (reused).
  // All positions derive from layer.originCss (document space, refreshed by
  // the renderer in the same frame as the slab measure) and the scroll read
  // in this same task, so the background under a slab and outside it move
  // together exactly (scroll: bg origin = docOrigin - originCss).
  _bgMapping(layer) {
    if (this._cmpActive) return this._cmpMapping(layer);
    return this._bgMapRaw(layer, this._bgMap);
  },
  _bgMapRaw(layer, m) {
    const o = this._bgOpts;
    const f = o.attach;
    const de = document.documentElement;
    const wsx = window.scrollX || window.pageXOffset || 0;
    const wsy = window.scrollY || window.pageYOffset || 0;
    const ct = this.container;
    let cx, cy, cw, ch, sx, sy, sh;
    if (!ct || ct === document.body || ct === de) {
      cx = 0;
      cy = 0;
      cw = de.clientWidth;
      ch = de.clientHeight;
      sx = wsx;
      sy = wsy;
      sh = f > 0 ? Math.max(de.scrollHeight, ch) : ch;
    } else {
      // Scroll container (L19): its client box + its own scroll offset.
      const r = ct.getBoundingClientRect();
      cx = r.left + ct.clientLeft;
      cy = r.top + ct.clientTop;
      cw = ct.clientWidth;
      ch = ct.clientHeight;
      sx = ct.scrollLeft;
      sy = ct.scrollTop;
      sh = f > 0 ? Math.max(ct.scrollHeight, ch) : ch;
    }
    if (!(cw > 0)) cw = layer.sizeCss.w || 1;
    if (!(ch > 0)) ch = sh = layer.sizeCss.h || 1;
    // Positioning box (viewport space): f = 0 → client box, f = 1 → the whole
    // scrollable area pinned to the content, in between = parallax.
    const bw = cw;
    const bh = ch + f * (sh - ch);
    const lx = layer.originCss.x - wsx; // layer origin, viewport space
    const ly = layer.originCss.y - wsy;
    const bx = cx - f * sx - lx;
    const by = cy - f * sy - ly;
    const A = this.bgAspect || 1;
    let w, h;
    switch (o.fit) {
      case "stretch":
        w = bw;
        h = bh;
        break;
      case "width":
        w = bw;
        h = bw / A;
        break;
      case "contain":
        if (bw / bh > A) (h = bh), (w = bh * A);
        else (w = bw), (h = bw / A);
        break;
      case "repeat":
        w = this._bgNat.w;
        h = this._bgNat.h;
        break;
      default: // cover
        if (bw / bh > A) (w = bw), (h = bw / A);
        else (h = bh), (w = bh * A);
    }
    const tile = o.fit === "repeat";
    const px = o.position ? o.position[0] : tile ? 0 : 0.5;
    const py = o.position ? o.position[1] : tile || o.fit === "width" ? 0 : 0.5;
    m[0] = bx + (bw - w) * px;
    m[1] = by + (bh - h) * py;
    m[2] = w;
    m[3] = h;
    m[4] = this._bgWrapMode();
    m[5] = f;
    m[6] = f > 0 ? 1 : 0;
    m[7] = this._bg ? this._bg.width / w : 1;
    return m;
  },

  _destroyBackground() {
    this._cmpDestroy();
    this._bgToken++;
    if (this._bgCleanup) this._bgCleanup();
    this._bgCleanup = null;
    if (this._bg) {
      this._bgFreeTemp(this._bg);
      this._bg.texture.destroy();
    }
    this._bgFreeStage();
    this._bg = null;
    this._bgLive = null;
    this.bgReady = false;
    this.bgDynamic = false;
    this.bgSource = null;
  },
};
// ---- Content layers: glass refracts page media (img / video / canvas) ----
// engine.addContent(el, {fit, radius, refresh}) / removeContent(el) /
// refreshContent(el). Design (cheapest correct): ONE composite texture in the
// viewport band, rebuilt only in frames where content or the region changed
// (motion, a new video frame, scroll past a 128 px step, bg change), then the
// normal Gaussian pyramid. The glass binds it in place of the bg pyramid via
// _bgView / _bgMapping (identity switch → the renderer rebinds), so frost,
// refraction and LOD need no shader change and cost per glass pixel is
// unchanged. Sampling N content textures directly in the glass shader would
// need N bindings (no bindless) and per-content LOD per glass pixel.
// Rects are read in _contentFrame() at the start of _render() — after
// _measureDirty(), with the same scroll — in one read-only batch.
const CMP_STEP = 128; // region snap (CSS px): scroll inside a step → no rebuild
const CMP_BUDGET = { mobile: 1.2e6, balanced: 3e6, high: 4e6 }; // texels

function cmpRadius(v, w, h) {
  const t = String(v || "0").trim().split(/\s+/)[0];
  if (t.endsWith("%")) return (parseFloat(t) / 100) * Math.min(w, h);
  return parseFloat(t) || 0;
}

const ContentImpl = {
  _cmpInit() {
    if (this._contents) return;
    this._contents = new Map(); // el → record
    this._cmpActive = null; // composite tex object while content is visible
    this._cmpMap = new Float32Array(8);
    this._cmpRaw = new Float32Array(8);
    this._cmpSig = [];
    this._cmpTex = null;
    this._cmpR = { x: 0, y: 0, w: 1, h: 1, s: 1 };
    this._cmpAnims = new Map(); // animating ancestor → expiry ms
    const ac = (this._cmpAC = new AbortController());
    const opt = { capture: true, passive: true, signal: ac.signal };
    const hit = (t) => {
      if (!(t instanceof Element)) return false;
      for (const el of this._contents.keys()) if (t === el || t.contains(el)) return true;
      return false;
    };
    const start = (e) => {
      if (!hit(e.target)) return;
      this._cmpAnims.set(e.target, performance.now() + 4000);
      this._kick("content");
    };
    const end = (e) => {
      if (this._cmpAnims.delete(e.target)) this._kick("content");
    };
    for (const t of ["transitionrun", "transitionstart", "animationstart"]) document.addEventListener(t, start, opt);
    for (const t of ["transitionend", "transitioncancel", "animationend", "animationcancel"]) document.addEventListener(t, end, opt);
    this._cmpMO = new MutationObserver(() => {
      this.needsRedraw = true;
      this._kick("content");
    });
    this._cmpRO = new ResizeObserver(() => this._kick("content"));
    this._cmpIO = new IntersectionObserver((ents) => {
      for (const e of ents) {
        const c = this._contents.get(e.target);
        if (c) c.ioVisible = e.isIntersecting;
      }
      this.needsRedraw = true;
      this._kick("content");
    });
    if (this.stats) Object.assign(this.stats, { contents: 0, contentUploads: 0, contentComposites: 0, contentCpuMs: 0, contentBytes: 0 });
  },

  // CSS transitions / animations on a content element or an ancestor keep
  // frames coming (carousel slides). → animating.
  _cmpAnimating(now) {
    const a = this._cmpAnims;
    if (!a || !a.size) return false;
    for (const [k, t] of a) if (t < now) a.delete(k);
    if (a.size) this.needsRedraw = true;
    return a.size > 0;
  },

  addContent(el, opts = {}) {
    if (!(el instanceof Element)) throw new TypeError("addContent: element expected");
    this._cmpInit();
    const old = this._contents.get(el);
    if (old) {
      Object.assign(old.opts, opts);
      old.needUpload = true;
      this._dirty();
      return old.handle;
    }
    const kind = el instanceof HTMLVideoElement ? "video" : el instanceof HTMLCanvasElement ? "canvas" : el instanceof HTMLImageElement ? "img" : null;
    if (!kind) throw new TypeError("addContent: <img>, <video> or <canvas> expected");
    const ac = new AbortController();
    const c = {
      el, kind, opts: { ...opts }, ac, tex: null, texVer: 0, needUpload: true, frameNew: true,
      ioVisible: true, visible: false, rect: null, clip: null, clipEls: [], buf: null, bind: null, bindTex: null,
      style: null, vfc: 0, busy: false,
    };
    // overflow-clipping ancestors (carousel viewport, scrollers)
    for (let p = el.parentElement; p && p !== document.documentElement; p = p.parentElement) {
      const cs = getComputedStyle(p);
      if (cs.overflowX !== "visible" || cs.overflowY !== "visible" || cs.overflow === "clip") c.clipEls.push(p);
      this._cmpMO.observe(p, { attributes: true, attributeFilter: ["style", "class"] });
      if (p === this.container) break;
    }
    this._cmpMO.observe(el, { attributes: true, attributeFilter: ["style", "class", "src"] });
    this._cmpRO.observe(el);
    this._cmpIO.observe(el);
    const sig = { signal: ac.signal };
    const kickUp = () => {
      c.needUpload = true;
      this._kick("content");
    };
    if (kind === "img") el.addEventListener("load", kickUp, sig);
    if (kind === "video") {
      const onFrame = () => {
        if (!this._contents.has(el)) return;
        c.frameNew = true;
        if (c.ioVisible) this._kick("content-video"); // off-screen → no frames, no uploads
        c.vfc = el.requestVideoFrameCallback(onFrame);
      };
      if (typeof el.requestVideoFrameCallback === "function") {
        c.vfc = el.requestVideoFrameCallback(onFrame);
        ac.signal.addEventListener("abort", () => el.cancelVideoFrameCallback?.(c.vfc));
      } else c.poll = true;
      for (const t of ["loadeddata", "seeked"]) el.addEventListener(t, () => ((c.frameNew = true), this._kick("content")), sig);
      el.addEventListener("play", () => this._kick("content"), sig);
    }
    // The engine now paints this media under the glass (canvas is below page
    // content), so the DOM copy is made transparent unless {hide:false}.
    if (opts.hide !== false) {
      c.savedOpacity = el.style.opacity;
      el.style.opacity = "0";
    }
    c.handle = { element: el, refresh: () => this.refreshContent(el), remove: () => this.removeContent(el) };
    this._contents.set(el, c);
    this.stats.contents = this._contents.size;
    this._dirty();
    return c.handle;
  },

  removeContent(el) {
    const c = this._contents?.get(el);
    if (!c) return;
    c.ac.abort();
    if (c.savedOpacity !== undefined) el.style.opacity = c.savedOpacity;
    this._cmpIO.unobserve(el);
    this._cmpRO.unobserve(el);
    c.tex?.texture.destroy();
    if (c.tex) this._bgFreeTemp(c.tex);
    c.buf?.destroy();
    this._contents.delete(el);
    this.stats.contents = this._contents.size;
    // MO targets are shared; re-observe the remaining ancestors once per
    // microtask (bulk removal stays O(n) instead of O(n^2)).
    if (!this._cmpMORebuild) {
      this._cmpMORebuild = true;
      queueMicrotask(() => {
        this._cmpMORebuild = false;
        if (!this._cmpMO || this._destroyed) return;
        this._cmpMO.disconnect();
        const seen = new Set();
        for (const r of this._contents.values()) {
          this._cmpMO.observe(r.el, { attributes: true, attributeFilter: ["style", "class", "src"] });
          for (let p = r.el.parentElement; p && p !== document.documentElement; p = p.parentElement) {
            if (seen.has(p)) break;
            seen.add(p);
            this._cmpMO.observe(p, { attributes: true, attributeFilter: ["style", "class"] });
            if (p === this.container) break;
          }
        }
      });
    }
    this._cmpSig.length = 0;
    this._bgDirty = true;
    this._dirty();
  },

  // Re-upload a mutated canvas (or a changed image).
  refreshContent(el) {
    const c = this._contents?.get(el);
    if (!c) return;
    c.needUpload = true;
    this._kick("content");
  },

  // Upload a content element into its own (mipped) texture.
  _cmpUpload(c) {
    const el = c.el;
    const w = c.kind === "video" ? el.videoWidth : c.kind === "img" ? el.naturalWidth : el.width;
    const h = c.kind === "video" ? el.videoHeight : c.kind === "img" ? el.naturalHeight : el.height;
    if (!w || !h || (c.kind === "video" && el.readyState < 2)) return false;
    const lim = Math.min(this.device.limits.maxTextureDimension2D, c.kind === "video" ? 8192 : BG_TIERS[this._bgTier()].maxDim);
    const sc = Math.min(1, lim / w, lim / h);
    const tw = Math.max(1, Math.floor(w * sc)), th = Math.max(1, Math.floor(h * sc));
    c.natW = w;
    c.natH = h;
    if (sc < 1) {
      // static oversize source: browser resample (async, latest wins)
      if (c.busy) return false;
      c.busy = true;
      createImageBitmap(el, { resizeWidth: tw, resizeHeight: th, resizeQuality: "high" }).then(
        (b) => {
          c.busy = false;
          if (this._contents.get(el) === c && !this._destroyed) this._cmpCopy(c, b, tw, th);
          b.close();
          this._dirty();
        },
        (e) => ((c.busy = false), this._bgUploadError(e)),
      );
      return false;
    }
    return this._cmpCopy(c, el, tw, th);
  },
  _cmpCopy(c, src, w, h) {
    try {
      const levels = Math.min(Math.floor(Math.log2(Math.max(w, h))) + 1, c.kind === "video" ? 4 : 10);
      if (!c.tex || c.tex.width !== w || c.tex.height !== h || c.tex.device !== this.device) {
        if (c.tex) this._bgFreeTemp(c.tex), c.tex.texture.destroy();
        c.tex = this._bgNewTex(w, h, levels);
      }
      this.device.queue.copyExternalImageToTexture({ source: src, flipY: false }, { texture: c.tex.texture, mipLevel: 0, premultipliedAlpha: true }, [w, h]);
      this._bgEncode(c.tex, null, 0);
      if (c.kind !== "video") this._bgFreeTemp(c.tex);
      c.texVer++;
      this.stats.contentUploads++;
      return true;
    } catch (e) {
      c.failed = true;
      this._bgUploadError(e);
      return false;
    }
  },

  _cmpGpu() {
    const g = this._bgGpu();
    if (g.cmpBg) return g;
    const dev = this.device;
    const layout = dev.createPipelineLayout({ bindGroupLayouts: [g.bgl] });
    const m1 = dev.createShaderModule({ code: WGSL_CONTENT });
    const m2 = dev.createShaderModule({ code: WGSL_CONTENT_QUAD });
    g.cmpBg = dev.createRenderPipeline({
      layout,
      vertex: { module: m1, entryPoint: "cmp_vs" },
      fragment: { module: m1, entryPoint: "cmp_bg", targets: [{ format: "rgba8unorm" }] },
    });
    const blend = { color: { srcFactor: "one", dstFactor: "one-minus-src-alpha" }, alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha" } };
    g.cmpQuad = dev.createRenderPipeline({
      layout,
      vertex: { module: m2, entryPoint: "cnt_vs" },
      fragment: { module: m2, entryPoint: "cnt_fs", targets: [{ format: "rgba8unorm", blend }] },
    });
    g.mipSamp = dev.createSampler({ magFilter: "linear", minFilter: "linear", mipmapFilter: "linear" });
    g.cmpUni = dev.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    return g;
  },

  // Per frame (called at the top of _render). Reads content rects, uploads new
  // video frames / refreshed sources of VISIBLE content, rebuilds the
  // composite only if something it shows changed.
  _contentFrame() {
    const cs = this._contents;
    if (!cs || !cs.size || !this._gpuReady || !this._bg || !this.bgReady) {
      if (this._cmpActive) {
        this._cmpActive = null;
        this._bgDirty = this.needsRedraw = true;
      }
      return;
    }
    const t0 = performance.now();
    const ms = this._measureScroll;
    const sx = ms && Number.isFinite(ms.x) ? ms.x : window.scrollX || 0;
    const sy = ms && Number.isFinite(ms.y) ? ms.y : window.scrollY || 0;
    const de = document.documentElement;
    const vw = de.clientWidth || window.innerWidth, vh = de.clientHeight || window.innerHeight;
    const pad = (this._visPadY || 0) + CMP_STEP;
    // Region: viewport ± band margin, snapped so pure scroll inside a step
    // leaves the composite (and the band canvas) untouched.
    const ry = Math.floor((sy - pad) / CMP_STEP) * CMP_STEP;
    const rx = Math.floor(sx / CMP_STEP) * CMP_STEP;
    const rw = vw + CMP_STEP, rh = vh + 2 * pad + CMP_STEP;
    const tier = this._bgTier();
    const s = Math.min(1, Math.sqrt((CMP_BUDGET[tier] || 3e6) / (rw * rh)));
    // ---- one read-only batch: content + clip-ancestor rects ----
    const clipCache = new Map();
    const clipOf = (p) => {
      let r = clipCache.get(p);
      if (!r) {
        const b = p.getBoundingClientRect();
        const x0 = b.left + p.clientLeft + sx, y0 = b.top + p.clientTop + sy;
        r = { x0, y0, x1: x0 + (p.clientWidth || b.width), y1: y0 + (p.clientHeight || b.height) };
        clipCache.set(p, r);
      }
      return r;
    };
    let any = false;
    for (const c of cs.values()) {
      const el = c.el;
      const b = el.getBoundingClientRect();
      const st = getComputedStyle(el);
      c.rect = { x: b.left + sx, y: b.top + sy, w: b.width, h: b.height };
      let clip = { x0: -1e7, y0: -1e7, x1: 1e7, y1: 1e7 };
      for (const p of c.clipEls) {
        if (!p.isConnected) continue;
        const r = clipOf(p);
        clip = { x0: Math.max(clip.x0, r.x0), y0: Math.max(clip.y0, r.y0), x1: Math.min(clip.x1, r.x1), y1: Math.min(clip.y1, r.y1) };
      }
      c.clip = clip;
      c.radii = c.opts.radius != null
        ? [0, 0, 0, 0].map((_, i) => (Array.isArray(c.opts.radius) ? c.opts.radius[i] ?? c.opts.radius[0] : c.opts.radius))
        : [st.borderTopLeftRadius, st.borderTopRightRadius, st.borderBottomRightRadius, st.borderBottomLeftRadius].map((v) => cmpRadius(v, b.width, b.height));
      c.fit = c.opts.fit || st.objectFit || "fill";
      c.pos = bgParsePos(c.opts.position || st.objectPosition) || [0.5, 0.5];
      const r = c.rect;
      c.visible =
        r.w >= 1 && r.h >= 1 && st.visibility !== "hidden" &&
        r.x < Math.min(rx + rw, clip.x1) && r.x + r.w > Math.max(rx, clip.x0) &&
        r.y < Math.min(ry + rh, clip.y1) && r.y + r.h > Math.max(ry, clip.y0);
      if (!c.visible || c.failed) continue;
      // uploads only for visible content (paused video: no frames → none)
      let pollNew = false;
      if (c.kind === "video" && c.poll && !c.el.paused && c.el.currentTime !== c.lastT) pollNew = true;
      if (c.needUpload || (c.kind === "video" && (c.frameNew || pollNew))) {
        if (this._cmpUpload(c)) {
          c.needUpload = c.frameNew = false;
          c.lastT = c.el.currentTime;
        }
      }
      if (c.tex) any = true;
    }
    if (!any) {
      if (this._cmpActive) {
        this._cmpActive = null;
        this._bgDirty = this.needsRedraw = true;
      }
      return;
    }
    // ---- signature: rebuild only on change ----
    const R = this._cmpR;
    R.x = rx; R.y = ry; R.w = rw; R.h = rh; R.s = s;
    const raw = this._bgMapRaw({ originCss: { x: rx, y: ry }, sizeCss: { w: rw, h: rh }, canvas: null }, this._cmpRaw);
    const sig = [rx, ry, rw, rh, s, this._bg.version, this._bg.texture, ...raw];
    for (const c of cs.values()) {
      if (!c.visible || !c.tex) continue;
      sig.push(c.tex.texture, c.texVer, c.rect.x, c.rect.y, c.rect.w, c.rect.h, c.clip.x0, c.clip.y0, c.clip.x1, c.clip.y1, ...c.radii, c.fit, c.pos[0], c.pos[1]);
    }
    const old = this._cmpSig;
    let same = this._cmpActive && old.length === sig.length;
    if (same) for (let i = 0; i < sig.length; i++) if (old[i] !== sig[i]) { same = false; break; }
    if (same) return;
    this._cmpSig = sig;
    try {
      this._cmpBuild(R, raw);
    } catch (e) {
      this._reportError("background", e);
      this._cmpActive = null;
      return;
    }
    this._bgDirty = this.needsRedraw = true;
    this.stats.contentComposites++;
    this.stats.contentCpuMs = performance.now() - t0;
  },

  _cmpBuild(R, raw) {
    const dev = this.device;
    const g = this._cmpGpu();
    const W = Math.max(1, Math.ceil(R.w * R.s)), H = Math.max(1, Math.ceil(R.h * R.s));
    const levels = Math.min(Math.floor(Math.log2(Math.max(W, H))) + 1, BG_TIERS[this._bgTier()].maxLevels);
    let t = this._cmpTex;
    if (!t || t.width !== W || t.height !== H || t.mipLevels !== levels || t.device !== dev) {
      if (t) this._bgFreeTemp(t), t.texture.destroy();
      t = this._cmpTex = this._bgNewTex(W, H, levels);
    }
    // bg pass uniforms: bg mapping in region CSS px, LOD for the resolution drop
    const bgTexelsPerCss = raw[7];
    const u = new Float32Array([raw[0], raw[1], raw[2], raw[3], R.s, Math.max(0, Math.log2(bgTexelsPerCss / R.s)), 0, 0]);
    dev.queue.writeBuffer(g.cmpUni, 0, u);
    if (!this._cmpBgBind || this._cmpBgBindTex !== this._bg.view || this._cmpBgBindMode !== this._bgWrapMode()) {
      this._cmpBgBind = dev.createBindGroup({
        layout: g.bgl,
        entries: [
          { binding: 0, resource: this._bg.view },
          { binding: 1, resource: { buffer: g.cmpUni } },
          { binding: 2, resource: this._bgSamplerFor(this._bgWrapMode()) },
        ],
      });
      this._cmpBgBindTex = this._bg.view;
      this._cmpBgBindMode = this._bgWrapMode();
    }
    const enc = dev.createCommandEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: t.levelViews[0], loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 1 }, storeOp: "store" }],
    });
    pass.setPipeline(g.cmpBg);
    pass.setBindGroup(0, this._cmpBgBind);
    pass.draw(3);
    pass.setPipeline(g.cmpQuad);
    // document order = paint order of the media
    const list = [...this._contents.values()].filter((c) => c.visible && c.tex);
    list.sort((a, b) => (a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
    for (const c of list) {
      const r = c.rect;
      let iw = r.w, ih = r.h;
      const nw = c.natW, nh = c.natH;
      if (c.fit === "contain" || c.fit === "cover" || c.fit === "scale-down" || c.fit === "none") {
        let k = c.fit === "none" ? 1 : c.fit === "cover" ? Math.max(r.w / nw, r.h / nh) : Math.min(r.w / nw, r.h / nh);
        if (c.fit === "scale-down") k = Math.min(1, k);
        iw = nw * k;
        ih = nh * k;
      }
      const ix = r.x + (r.w - iw) * c.pos[0], iy = r.y + (r.h - ih) * c.pos[1];
      const f = new Float32Array([
        r.x - R.x, r.y - R.y, r.w, r.h,
        ...c.radii,
        Math.max(c.clip.x0, r.x) - R.x, Math.max(c.clip.y0, r.y) - R.y, Math.min(c.clip.x1, r.x + r.w) - R.x, Math.min(c.clip.y1, r.y + r.h) - R.y,
        ix - R.x, iy - R.y, iw, ih,
        R.w, R.h, R.s, 0,
      ]);
      if (!c.buf || c.buf.__dev !== dev) {
        c.buf = dev.createBuffer({ size: 80, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        c.buf.__dev = dev;
        c.bind = null;
      }
      dev.queue.writeBuffer(c.buf, 0, f);
      if (!c.bind || c.bindTex !== c.tex.texture) {
        c.bind = dev.createBindGroup({
          layout: g.bgl,
          entries: [
            { binding: 0, resource: c.tex.view },
            { binding: 1, resource: { buffer: c.buf } },
            { binding: 2, resource: g.mipSamp },
          ],
        });
        c.bindTex = c.tex.texture;
      }
      pass.setBindGroup(0, c.bind);
      pass.draw(6);
      c.drawnRect = { ...r }; // rect actually composited (drift tests)
    }
    pass.end();
    dev.queue.submit([enc.finish()]);
    this._bgEncode(t, null, 0); // composite pyramid (clamp edges)
    this._cmpActive = t;
    let bytes = 0;
    for (let k = 0; k < t.mipLevels; k++) bytes += Math.max(1, W >> k) * Math.max(1, H >> k) * 4 * 1.5; // + temp
    for (const c of this._contents.values()) if (c.tex) bytes += c.tex.width * c.tex.height * 4 * 1.33;
    this.stats.contentBytes = Math.round(bytes);
  },

  // Composite placement in `layer` space (same contract as _bgMapping).
  _cmpMapping(layer) {
    const m = this._cmpMap;
    const R = this._cmpR;
    m[0] = R.x - layer.originCss.x;
    m[1] = R.y - layer.originCss.y;
    m[2] = R.w;
    m[3] = R.h;
    m[4] = 0;
    m[5] = this._bgOpts.attach;
    m[6] = m[5] > 0 ? 1 : 0;
    m[7] = this._cmpActive.width / R.w;
    return m;
  },

  _cmpDestroy() {
    if (!this._contents) return;
    for (const el of [...this._contents.keys()]) this.removeContent(el);
    this._cmpAC?.abort();
    this._cmpMO?.disconnect();
    this._cmpRO?.disconnect();
    this._cmpIO?.disconnect();
    if (this._cmpTex) this._bgFreeTemp(this._cmpTex), this._cmpTex.texture.destroy();
    this._cmpTex = this._cmpActive = null;
  },
};
Object.assign(BackgroundImpl, ContentImpl);
// ==== [/REGION:BACKGROUND] ====

// ==== [REGION:RENDERER] ====
// Owner: G1. Pipelines, buffers, instance packing, the draw (plan §2.2).
// One render pass per layer: an opaque background blit when layer.bg, then ONE
// instanced draw (6 verts × n) of every visible slab with premultiplied "over"
// blending, in slab-list order (= z-order; G3 sorts). The instance buffer
// grows ×2 on demand (no slab cap in the draw path). See CONTRACT §1, §5, §6.
// G5 hook points: _layerTarget(layer) picks the render target, _drawLayer()
// encodes one layer, _packVisible(layer) filters slabs for a layer.

// Globals uniform (WGSL_GLASS `Globals`): 20 floats = 80 B.
const GLOBALS_FLOATS = 20;
// Shader tiers (WGSL override TIER).
const TIER_ID = { mobile: 0, balanced: 1, high: 2 };
// Neutral value per Inst float slot, used when a param is NaN/Inf (M5).
const INST_SAFE = new Float32Array([
  0, 0, 1, 1, // rect (never used: a bad rect drops the slab)
  0, 0, 0, 0, // radii
  0, 1, 0, 0, // optics: refract, curve, frost, dispersion
  0, 0, 1, 0, // light: border, specular, saturation, lift
  1, 1, 1, 0, // tint
  0, 0, 1, 1, // shadow: dark, spread, thick, opacity
  -NO_CLIP, -NO_CLIP, NO_CLIP, NO_CLIP, // clip
  0, 0, 0, -1, // morph
  -1, -1, -45, 8, // edge
  0, 0, 0, 0, // adapt
]);

// Pack one slab into the Inst layout (CONTRACT §1). Reads only contract fields.
// layerOrigin = {x, y}: layer origin in the same space as slab.geom.
// → false if the rect is unusable (non-finite or < 1 px); other non-finite
// values are replaced by neutral defaults so NaN never reaches the GPU.
function packInstance(f32, i, slab, layerOrigin, parentIndex = -1) {
  const o = i * INST_FLOATS;
  const g = slab.geom;
  const p = slab.current;
  const sc = slab.scale ?? 1;
  // F5: rotated host → un-rotated size (slab._rotW/_rotH from _measure), the
  // AABB centre is the rotated box's centre; geom stays the AABB (culling).
  const rot = slab._rotW > 0 ? slab.angle : 0;
  const w = (rot ? slab._rotW : g.w) * sc;
  const h = (rot ? slab._rotH : g.h) * sc;
  // rect (scaled about the geom centre)
  f32[o + 0] = g.x + g.w * 0.5 - layerOrigin.x;
  f32[o + 1] = g.y + g.h * 0.5 - layerOrigin.y;
  f32[o + 2] = w;
  f32[o + 3] = h;
  // radii (per corner; < 0 → legacy corner × short half-edge)
  const legacyR = (p.corner ?? 0) * Math.min(w, h) * 0.5;
  f32[o + 4] = p.radiusTL >= 0 ? p.radiusTL * sc : legacyR;
  f32[o + 5] = p.radiusTR >= 0 ? p.radiusTR * sc : legacyR;
  f32[o + 6] = p.radiusBR >= 0 ? p.radiusBR * sc : legacyR;
  f32[o + 7] = p.radiusBL >= 0 ? p.radiusBL * sc : legacyR;
  // optics
  f32[o + 8] = p.refract;
  f32[o + 9] = p.curve;
  f32[o + 10] = p.frost >= 0 ? p.frost : p.blur * FROST_PER_BLUR;
  f32[o + 11] = p.dispersion;
  // light
  f32[o + 12] = p.border;
  f32[o + 13] = p.specular;
  f32[o + 14] = p.saturation;
  f32[o + 15] = p.tint;
  // tint
  f32[o + 16] = p.tintR;
  f32[o + 17] = p.tintG;
  f32[o + 18] = p.tintB;
  f32[o + 19] = p.tintAmount;
  // shadow
  f32[o + 20] = p.shadowDark;
  f32[o + 21] = p.shadowSpread;
  f32[o + 22] = p.shadowThick;
  f32[o + 23] = p.opacity * (slab.opacity ?? 1);
  // clip
  const c = slab.clip;
  f32[o + 24] = c ? c.x0 - layerOrigin.x : -NO_CLIP;
  f32[o + 25] = c ? c.y0 - layerOrigin.y : -NO_CLIP;
  f32[o + 26] = c ? c.x1 - layerOrigin.x : NO_CLIP;
  f32[o + 27] = c ? c.y1 - layerOrigin.y : NO_CLIP;
  // morph (dirX/dirY = motion direction; the leading edge is +dir)
  const d = slab.deform;
  f32[o + 28] = d ? d.amt : 0;
  f32[o + 29] = d ? d.dx : 0;
  f32[o + 30] = d ? d.dy : 0;
  f32[o + 31] = parentIndex;
  // edge (< 0 → legacy derive from border)
  f32[o + 32] = p.borderWidth;
  f32[o + 33] = p.borderBrightness;
  f32[o + 34] = p.specularAngle;
  f32[o + 35] = p.specularPower;
  // adapt (BGAWARE)
  f32[o + 36] = p.adaptive;
  const lg = slab._lg; // BGAWARE: damped backdrop luminance + fade-in
  f32[o + 37] = lg ? lg.x : 0.5;
  f32[o + 38] = lg ? lg.b : 0;
  f32[o + 39] = rot ? (rot * Math.PI) / 180 : 0;
  // M5: sanitize.
  for (let k = 0; k < 4; k++) if (!Number.isFinite(f32[o + k])) return false;
  if (!(w >= 1 && h >= 1)) return false;
  for (let k = 4; k < INST_FLOATS; k++)
    if (!Number.isFinite(f32[o + k])) f32[o + k] = INST_SAFE[k];
  return true;
}

// Content-lens defaults (setContentLens): rim band (x short half-edge), inward
// bend (slope at the rim = falloff x bend; < 1 = no fold), falloff exponent,
// centre zoom per refract, fringe amount / width (CSS px), outline darkness /
// width (CSS px).
const CONTENT_LENS = { band: 0.55, bend: 0.475, falloff: 2, zoom: 0.02, fringe: 0.5, fringeWidth: 1.2, outline: 0.55, outlineWidth: 1.1, barShrink: 0, counterZoom: 0, lensModel: 0, lensOpaque: 1, anchorDx: 0, parentBody: 1, restDim: 0, fringeSoft: 0, seeThrough: 0 };

const RendererImpl = {
  _initRenderer() {
    this._instCap = MAX_SLABS; // initial capacity only; grows ×2
    this._inst = new Float32Array(this._instCap * INST_FLOATS);
    this._gF = new Float32Array(GLOBALS_FLOATS);
    this._drawn = null; // {origin:{x,y}, count, slabs, inst} of the last submit
    this._drawnCount = 0;
    this._drawnMap = new Float32Array(8).fill(NaN);
    this._drawnOutlines = false;
    this._drawnTier = -1;
    this._visibleList = [];
    this._instIndex = new Map(); // slab → instance index in the current draw
  },

  // (Re)create every GPU object (also after a device re-init).
  _initPipeline() {
    const device = this.device;
    const module = device.createShaderModule({ code: WGSL_GLASS });
    this._glassModule = module;
    const V = GPUShaderStage.VERTEX;
    const F = GPUShaderStage.FRAGMENT;
    this._bgl = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: V | F, buffer: { type: "uniform" } },
        { binding: 1, visibility: F, sampler: { type: "filtering" } },
        { binding: 2, visibility: F, texture: { sampleType: "float" } },
        { binding: 3, visibility: V | F, buffer: { type: "read-only-storage" } },
        { binding: 4, visibility: F, texture: { sampleType: "float" } },
        { binding: 5, visibility: F, buffer: { type: "read-only-storage" } },
      ],
    });
    this._scGpuInit();
    this._pipeLayout = device.createPipelineLayout({ bindGroupLayouts: [this._bgl] });
    this.bgPipeline = device.createRenderPipeline({
      layout: this._pipeLayout,
      vertex: { module, entryPoint: "vs_bg" },
      fragment: { module, entryPoint: "fs_bg", targets: [{ format: this.format }] },
      primitive: { topology: "triangle-list" },
    });
    this._glassPipes = [null, null, null];
    this.pipeline = this._glassPipeline(this._shaderTier());

    this.globalBuffer = device.createBuffer({
      size: GLOBALS_FLOATS * 4,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.storageBuffer = device.createBuffer({
      size: this._instCap * INST_FLOATS * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this.sampler = device.createSampler({
      magFilter: "linear",
      minFilter: "linear",
      mipmapFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
    });
    this.bindGroup = null;
    this._bindTex = null;
    this._bindView = null;
    this._bindStorage = null;
    this._drawnTier = -1;
  },

  // Glass pipeline for a tier (compiled lazily, cached).
  _glassPipeline(tier) {
    let p = this._glassPipes[tier];
    if (p) return p;
    const module = this._glassModule;
    const over = { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" };
    p = this.device.createRenderPipeline({
      layout: this._pipeLayout,
      vertex: { module, entryPoint: "vs_glass" },
      fragment: {
        module,
        entryPoint: "fs_glass",
        constants: { TIER: tier },
        targets: [{ format: this.format, blend: { color: over, alpha: over } }],
      },
      primitive: { topology: "triangle-list" },
    });
    return (this._glassPipes[tier] = p);
  },

  // Shader tier: VIEWPORT's this._tier (G4) → stats.tier → "auto"
  // (mobile UA → mobile, otherwise high).
  _shaderTier() {
    const t = this._tier || this.stats?.tier;
    if (typeof t === "string" && Object.hasOwn(TIER_ID, t)) return TIER_ID[t];
    return IS_MOBILE ? TIER_ID.mobile : TIER_ID.high;
  },

  _ensureInstCapacity(n) {
    if (n <= this._instCap) return;
    let cap = this._instCap;
    while (cap < n) cap *= 2;
    this._instCap = cap;
    this._inst = new Float32Array(cap * INST_FLOATS);
    if (this.device) {
      this.storageBuffer?.destroy(); // queued work keeps it alive until done
      this.storageBuffer = this.device.createBuffer({
        size: cap * INST_FLOATS * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
    }
  },

  // (Re)build the bind group when the bg texture/view or the instance buffer
  // changes identity.
  _ensureBindGroup() {
    const bg = this._bg;
    const view = this._bgView || bg?.view; // G2: full mip-chain view
    if (!bg || !view) return false;
    const sc = this._sc;
    if (
      this.bindGroup &&
      this._bindTex === bg.texture &&
      this._bindView === view &&
      this._bindStorage === this.storageBuffer &&
      this._bindSc === sc.gen
    )
      return true;
    this.bindGroup = this.device.createBindGroup({
      layout: this._bgl,
      entries: [
        { binding: 0, resource: { buffer: this.globalBuffer } },
        { binding: 1, resource: this.sampler },
        { binding: 2, resource: view },
        { binding: 3, resource: { buffer: this.storageBuffer } },
        { binding: 4, resource: sc.view },
        { binding: 5, resource: { buffer: sc.buf } },
      ],
    });
    this._bindTex = bg.texture;
    this._bindView = view;
    this._bindStorage = this.storageBuffer;
    this._bindSc = sc.gen;
    return true;
  },

  // Contract: draw if anything changed → drew:boolean.
  _render() {
    this._contentFrame?.(); // G2: content layers (page media → composite)
    const outlines = !!(this.debug && this.debug.outlines);
    if (outlines !== this._drawnOutlines) {
      this.needsRedraw = true;
      this._bgDirty = true;
    }
    if (this._shaderTier() !== this._drawnTier) this.needsRedraw = true;
    if (!this.needsRedraw || !this.bgReady) return false;
    this.needsRedraw = false;
    return this._draw();
  },

  // Visible slabs of `layer`, in slab-list (z) order, packed into this._inst.
  // Geometry = exactly the rects measured this frame (no caching/smoothing).
  // → instance count; this._visibleList[0..n) = the drawn slabs.
  _packVisible(layer, origin) {
    const visible = this._visibleList;
    visible.length = 0;
    const idx = this._instIndex;
    idx.clear();
    for (const s of this.slabs) {
      const g = s.geom;
      if (!s._visible || !g) continue;
      const sc = s.scale ?? 1;
      if (!(g.w * sc >= 1 && g.h * sc >= 1) || !Number.isFinite(g.x + g.y)) continue;
      // G5: skip slabs that belong to another layer here.
      idx.set(s, visible.length);
      visible.push(s);
    }
    const n = visible.length;
    this._ensureInstCapacity(n);
    const inst = this._inst;
    for (let i = 0; i < n; i++) {
      const s = visible[i];
      const pi = s.parentSlab ? idx.get(s.parentSlab) ?? -1 : -1;
      if (!packInstance(inst, i, s, origin, pi)) inst[i * INST_FLOATS + 23] = 0; // invisible
    }
    return n;
  },

  // Device-px area the glass quads cover (stats.pixelsShaded, plan-responsive §C).
  _quadArea(n, cw, ch, sx, sy) {
    const f = this._inst;
    let area = 0;
    for (let i = 0; i < n; i++) {
      const o = i * INST_FLOATS;
      const hx = Math.max(f[o + 2] * 0.5, 0.5);
      const hy = Math.max(f[o + 3] * 0.5, 0.5);
      const reach = f[o + 20] > 0 ? Math.min(Math.max(f[o + 21], 0), 10) * Math.min(hx, hy) : 0;
      const amt = Math.min(Math.max(f[o + 28], -0.8), 4);
      const a = Math.max(1 + amt, 0.2);
      const k = Math.max(a * (1 + 0.25 * Math.min(Math.max(amt, 0), 1)), 1 / a);
      const ex = (hx + reach) * k + 3.5;
      const ey = (hy + reach) * k + 3.5;
      const x0 = Math.max(f[o] - ex, f[o + 24], 0);
      const x1 = Math.min(f[o] + ex, f[o + 26], cw);
      const y0 = Math.max(f[o + 1] - ey, f[o + 25], 0);
      const y1 = Math.min(f[o + 1] + ey, f[o + 27], ch);
      if (x1 > x0 && y1 > y0) area += (x1 - x0) * (y1 - y0) * sx * sy;
    }
    return Math.round(area);
  },

  // Render target of a layer (G5 takes this over).
  _layerTarget(layer) {
    return layer.ctx.getCurrentTexture().createView();
  },

  // Encode one layer: bg blit (opaque layers) + instances [first, first+count).
  _drawLayer(encoder, layer, view, first, count, tier) {
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view,
          clearValue: layer.bg ? { r: 0, g: 0, b: 0, a: 1 } : { r: 0, g: 0, b: 0, a: 0 },
          loadOp: "clear",
          storeOp: "store",
        },
      ],
    });
    pass.setBindGroup(0, this.bindGroup);
    if (layer.bg) {
      pass.setPipeline(this.bgPipeline);
      pass.draw(3);
    }
    if (count > 0) {
      pass.setPipeline(this._glassPipeline(tier));
      pass.draw(6, count, 0, first);
    }
    pass.end();
  },

  // G5: per-layer globals buffer + bind group (layers differ in size/origin/map).
  _layerBind(L) {
    const dev = this.device;
    if (!L._gbuf || L._gdev !== dev) {
      L._gbuf = dev.createBuffer({ size: GLOBALS_FLOATS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      L._gdev = dev;
      L._bind = null;
    }
    const view = this._bgView || this._bg.view;
    const sc = this._sc;
    if (!L._bind || L._bTex !== this._bg.texture || L._bView !== view || L._bSto !== this.storageBuffer || L._bSc !== sc.gen) {
      L._bind = dev.createBindGroup({
        layout: this._bgl,
        entries: [
          { binding: 0, resource: { buffer: L._gbuf } },
          { binding: 1, resource: this.sampler },
          { binding: 2, resource: view },
          { binding: 3, resource: { buffer: this.storageBuffer } },
          { binding: 4, resource: sc.view },
          { binding: 5, resource: { buffer: sc.buf } },
        ],
      });
      L._bTex = this._bg.texture;
      L._bView = view;
      L._bSto = this.storageBuffer;
      L._bSc = sc.gen;
    }
    return L._bind;
  },

  // The GPU pass (name kept for the harness). → submitted:boolean.
  // G5: multi-layer. Slabs are split per layer (_slabLayer), packed into one
  // contiguous instance range per layer, and a layer is re-encoded only when
  // its instances, bg mapping, size, tier/outlines or the bg content changed.
  _draw() {
    if (this._destroyed || !this._gpuReady) return false;
    if (!this._ensureBindGroup()) return false;
    const device = this.device;
    const layers = this._layers;
    const ms = this._measureScroll;
    const sx = ms && Number.isFinite(ms.x) ? ms.x : window.scrollX || window.pageXOffset || 0;
    const sy = ms && Number.isFinite(ms.y) ? ms.y : window.scrollY || window.pageYOffset || 0;
    // Layer origins in document space (same space + same scroll as slab.geom).
    for (const L of layers) {
      if (this._bandMode) {
        if (L.space === "viewport") {
          const v = L._vp || { x: 0, y: 0 };
          L.originCss.x = v.x + sx;
          L.originCss.y = v.y + sy;
        } // doc layers: set by _layoutLayers
      } else {
        const r = L.canvas.getBoundingClientRect();
        L.originCss.x = r.left + sx;
        L.originCss.y = r.top + sy;
      }
      L._list = L._list || [];
      L._list.length = 0;
    }
    // Split visible slabs by layer (slab-list order = z-order within a layer).
    for (const s of this.slabs) {
      const g = s.geom;
      if (!s._visible || !g) continue;
      const sc = s.scale ?? 1;
      if (!(g.w * sc >= 1 && g.h * sc >= 1) || !Number.isFinite(g.x + g.y)) continue;
      const L = this._slabLayer(s);
      if (L.kind === "bg") continue;
      if (L.space === "doc") {
        // cull to the band (+ shadow reach)
        const m = (s.current.shadowSpread || 0) * Math.min(g.w, g.h) * 0.5 + 4;
        if (g.y - m > L.originCss.y + L.sizeCss.h || g.y + g.h * sc + m < L.originCss.y) continue;
      }
      L._list.push(s);
    }
    let total = 0;
    for (const L of layers) total += L._list.length;
    this._ensureInstCapacity(total);
    const inst = this._inst;
    const visible = this._visibleList;
    visible.length = 0;
    const idx = this._instIndex;
    idx.clear();
    for (const L of layers) {
      L._first = visible.length;
      for (const s of L._list) {
        idx.set(s, visible.length);
        visible.push(s);
      }
      L._count = L._list.length;
    }
    if (this._bandMode) this._syncUnderlays(sx, sy); // G5: backdrop:"dom" + overlay z
    for (const L of layers) {
      const dom = this._bandMode ? L._dom : null;
      for (let i = L._first; i < L._first + L._count; i++) {
        const s = visible[i];
        let pi = s.parentSlab ? idx.get(s.parentSlab) ?? -1 : -1;
        if (pi >= 0 && (pi < L._first || pi >= L._first + L._count)) pi = -1; // parent in another layer
        const op = s.opacity;
        if (dom && dom.has(s)) s.opacity = (op ?? 1) * (this._domRefraction && !s.parentSlab ? DOM_LENS_ALPHA : DOM_GLASS_ALPHA);
        if (!packInstance(inst, i, s, L.originCss, pi)) inst[i * INST_FLOATS + 23] = 0;
        s.opacity = op;
      }
    }
    this.stats.slabsVisible = total;
    const scSig = this._scPack(visible, total, idx); // slab content (setSlabContent)

    const bg = this._bg;
    const outlines = !!(this.debug && this.debug.outlines);
    const tier = this._shaderTier();
    const force = this._bgDirty || outlines !== this._drawnOutlines || tier !== this._drawnTier;
    const g = this._gF;
    let encoder = null;
    let drew = false, bgDrew = false, pixels = 0;
    try {
      for (const L of layers) {
        const n = L._count;
        const map = this._bgMapping(L);
        const W = L.canvas.width, H = L.canvas.height;
        const last = L._last;
        let dirty = force || !last || last.n !== n || last.W !== W || last.H !== H || last.sc !== scSig;
        if (!dirty) for (let k = 0; k < 8; k++) if (map[k] !== last.map[k]) { dirty = true; break; }
        if (!dirty && n > 0) {
          const a = inst, b = last.inst, o = L._first * INST_FLOATS, len = n * INST_FLOATS;
          for (let k = 0; k < len; k++) if (a[o + k] !== b[k]) { dirty = true; break; }
        }
        if (!dirty) continue;
        if (!L.bg && n === 0 && last && last.n === 0 && last.W === W && last.H === H) {
          continue; // stays transparent
        }
        const cw = L.sizeCss.w || W / this.dpr;
        const ch = L.sizeCss.h || H / this.dpr;
        g[0] = W;
        g[1] = H;
        g[2] = W / cw;
        g[3] = H / ch;
        g[4] = map[0];
        g[5] = map[1];
        g[6] = map[2];
        g[7] = map[3];
        g[8] = this._bgTexW ?? bg.width; // G2: composite dims when content is active
        g[9] = this._bgTexH ?? bg.height;
        g[10] = cw;
        g[11] = ch;
        g[12] = Math.max(1, this._bgMipCount || bg.mipLevels || 1);
        g[13] = map[4];
        g[14] = Math.max(g[2], g[3]);
        g[15] = n;
        g[16] = outlines ? 1 : 0;
        g[17] = g[18] = g[19] = 0;
        const bind = this._layerBind(L);
        device.queue.writeBuffer(L._gbuf, 0, g);
        if (!encoder) {
          if (total > 0) device.queue.writeBuffer(this.storageBuffer, 0, inst, 0, total * INST_FLOATS);
          if (total > 0) device.queue.writeBuffer(this._sc.buf, 0, this._sc.f32, 0, total * 28);
          encoder = device.createCommandEncoder();
        }
        this.bindGroup = bind;
        this._drawLayer(encoder, L, this._layerTarget(L), L._first, n, tier);
        const keep = last && last.inst.length >= n * INST_FLOATS ? last.inst : new Float32Array(Math.max(n, 4) * INST_FLOATS);
        keep.set(inst.subarray(L._first * INST_FLOATS, (L._first + n) * INST_FLOATS));
        L._last = { n, W, H, map: Float32Array.from(map), inst: keep, sc: scSig };
        drew = true;
        if (L.bg) {
          bgDrew = true;
          pixels += W * H;
        }
        if (n > 0) {
          const save = this._inst;
          // _quadArea reads from index 0: view this layer's range.
          this._inst = inst.subarray(L._first * INST_FLOATS);
          pixels += this._quadArea(n, cw, ch, g[2], g[3]);
          this._inst = save;
        }
      }
      if (encoder) device.queue.submit([encoder.finish()]);
    } catch (e) {
      this._reportError("draw", e);
      for (const L of layers) L._last = null;
      return false;
    }

    // Viewport rects of everything on screen (drawn now or still valid from an
    // earlier submit: doc-space layers move with the page).
    let vr = this._vpRects;
    if (!vr || vr.length < total * INST_FLOATS) vr = this._vpRects = new Float32Array(Math.max(total, 4) * INST_FLOATS * 2);
    for (const L of layers) {
      const ox = L.originCss.x - sx, oy = L.originCss.y - sy;
      for (let i = L._first; i < L._first + L._count; i++) {
        const o = i * INST_FLOATS;
        vr[o] = inst[o] + ox;
        vr[o + 1] = inst[o + 1] + oy;
        const ra = inst[o + 39]; // F5: rotated → report the AABB
        if (ra) {
          const c = Math.abs(Math.cos(ra)), s = Math.abs(Math.sin(ra));
          vr[o + 2] = c * inst[o + 2] + s * inst[o + 3];
          vr[o + 3] = s * inst[o + 2] + c * inst[o + 3];
        } else {
          vr[o + 2] = inst[o + 2];
          vr[o + 3] = inst[o + 3];
        }
      }
    }
    this._drawn = { origin: { x: 0, y: 0 }, count: total, slabs: visible.slice(0, total), inst: vr };    this._rectsUpdated = true;
    this.stats.instancesDrawn = total;
    if (!drew) return false;
    this._drawnCount = total;
    this._drawnOutlines = outlines;
    this._drawnTier = tier;
    this._bgDirty = false;
    this.stats.draws++;
    if (bgDrew) this.stats.bgDraws++;
    this.stats.shaderTier = ["mobile", "balanced", "high"][tier];
    this.stats.pixelsShaded = pixels;
    return true;
  },

  // ---- Slab content (setSlabContent) ---------------------------------------
  // A page-painted 2D canvas that belongs to a slab's SURFACE (a tab bar's
  // labels and rim), so the slab itself or a child glass (the tab pill) can
  // bend it with the real shader: same refract / curve / dispersion offsets
  // as the backdrop, weighted by the `contentMix` param (0 = off, no cost).
  // The canvas covers the anchor slab's rect grown by `pad` CSS px, at any
  // resolution (draw it at devicePixelRatio for crisp text). Its placement is
  // the anchor's packed instance rect, so it follows the host exactly (G3:
  // same measurement, same frame). All canvases share ONE atlas texture
  // (binding 4), re-uploaded only when a canvas is (re)registered or refreshed.
  _scGpuInit() {
    const old = this._sc;
    const dev = this.device;
    const sc = (this._sc = {
      recs: old ? old.recs : new Map(), // slab → {canvas, pad, x, y, w, h}
      dirty: true, ver: old ? old.ver + 1 : 1, gen: (old ? old.gen : 0) + 1,
      tex: null, view: null, tw: 0, th: 0, buf: null, cap: 0, f32: null,
    });
    sc.tex = dev.createTexture({ size: [1, 1], format: "rgba8unorm", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    sc.view = sc.tex.createView();
    this._scEnsureCap(Math.max(this._instCap || 16, 16));
  },
  _scEnsureCap(n) {
    const sc = this._sc;
    if (sc.buf && n <= sc.cap) return;
    let cap = Math.max(sc.cap || 16, 16);
    while (cap < n) cap *= 2;
    sc.buf?.destroy();
    sc.buf = this.device.createBuffer({ size: cap * 112, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    sc.f32 = new Float32Array(cap * 28);
    sc.cap = cap;
    sc.gen++;
  },
  // Pack the content atlas (stacked canvases, 2 px gutters) and upload.
  _scUpload() {
    const sc = this._sc;
    sc.dirty = false;
    for (const s of sc.recs.keys()) if (!this.slabs.includes(s)) sc.recs.delete(s);
    let W = 1, H = 0;
    for (const r of sc.recs.values()) {
      r.w = r.canvas.width | 0;
      r.h = r.canvas.height | 0;
      r.x = 0;
      r.y = H;
      if (r.w > 0 && r.h > 0) (W = Math.max(W, r.w)), (H += r.h + 2);
    }
    H = Math.max(1, H);
    const lim = this.device.limits.maxTextureDimension2D;
    if (W > lim || H > lim) {
      console.warn("LiquidGlass: slab content atlas exceeds the GPU texture limit; content ignored");
      sc.recs.clear();
      return;
    }
    if (W > sc.tw || H > sc.th || (sc.tw > 1 && W * H * 4 < sc.tw * sc.th)) {
      sc.tex.destroy();
      sc.tex = this.device.createTexture({
        size: [W, H], format: "rgba8unorm",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
      });
      sc.view = sc.tex.createView();
      sc.tw = W;
      sc.th = H;
      sc.gen++;
    }
    for (const r of sc.recs.values()) {
      if (!(r.w > 0 && r.h > 0)) continue;
      try {
        this.device.queue.copyExternalImageToTexture({ source: r.canvas }, { texture: sc.tex, origin: [r.x, r.y], premultipliedAlpha: true }, [r.w, r.h]);
      } catch (e) {
        r.w = r.h = 0;
        this._reportError?.("slab-content", e);
      }
    }
    sc.ver++;
    this.stats.slabContentUploads = (this.stats.slabContentUploads | 0) + 1;
  },
  // Fill the per-instance content buffer → signature (redraw when it changes).
  _scPack(visible, total, idx) {
    const sc = this._sc;
    this._scEnsureCap(total);
    if (sc.dirty && sc.recs.size) this._scUpload();
    else if (sc.dirty) (sc.dirty = false), sc.ver++;
    const f = sc.f32;
    f.fill(0, 0, total * 28);
    // parentBody holds at rest too (the pill's body must not jump when the
    // lens fades or before its content is first painted)
    let bsig = "";
    for (let i = 0; i < total; i++) {
      const L = visible[i]._contentLens;
      if (L && ((L.parentBody ?? 1) < 1 || L.restDim > 0)) {
        f[i * 28 + 20] = L.parentBody ?? 1; f[i * 28 + 21] = 1; f[i * 28 + 23] = L.restDim || 0;
        bsig += `|b${i}:${f[i * 28 + 20]}:${f[i * 28 + 23]}`;
      }
      // seeThrough (slot 6 .x): the pill lets the live page (its own DOM
      // underlay) through; the parent bar is cut out under it (slot 6 .y on
      // the parent) so its straight edge never shows through the pill
      if (L && L.seeThrough > 0) {
        const pi = visible[i].parentSlab ? idx.get(visible[i].parentSlab) : undefined;
        f[i * 28 + 24] = Math.min(1, L.seeThrough);
        if (pi !== undefined && pi < total) f[pi * 28 + 25] = 1;
        bsig += `|s${i}:${f[i * 28 + 24]}:${pi}`;
      }
    }
    if (!sc.recs.size) return sc.ver + bsig;
    let sig = sc.ver + "|" + sc.gen + bsig;
    for (let i = 0; i < total; i++) {
      const s = visible[i];
      const o = i * 28;
      f[o + 1] = -1;
      const k = s.current.contentMix;
      if (!(k > 0)) continue;
      const a = sc.recs.has(s) ? s : s.parentSlab && sc.recs.has(s.parentSlab) ? s.parentSlab : null;
      const r = a && sc.recs.get(a);
      const ai = a ? idx.get(a) : undefined;
      if (!r || !(r.w > 0) || ai === undefined || this._slabLayer(a) !== this._slabLayer(s)) continue;
      f[o] = Math.min(1, k);
      f[o + 1] = ai;
      f[o + 2] = r.pad;
      f[o + 3] = (s._contentLens && s._contentLens.anchorDx) || 0;
      f[o + 4] = r.x / sc.tw;
      f[o + 5] = r.y / sc.th;
      f[o + 6] = (r.x + r.w) / sc.tw;
      f[o + 7] = (r.y + r.h) / sc.th;
      const L = s._contentLens || CONTENT_LENS;
      f[o + 8] = L.band; f[o + 9] = L.bend; f[o + 10] = L.falloff; f[o + 11] = L.zoom;
      f[o + 12] = L.fringe; f[o + 13] = L.fringeWidth; f[o + 14] = L.outline; f[o + 15] = L.outlineWidth;
      f[o + 16] = L.barShrink; f[o + 17] = L.counterZoom; f[o + 18] = L.lensModel || 0; f[o + 19] = L.lensOpaque ?? 1; f[o + 22] = L.fringeSoft || 0;
      sig += `|${i}:${f[o]}:${ai}:${L.v || 0}`;
    }
    return sig;
  },

  // Public: engine.setContentLens(slabOrHost, {band, bend, falloff, zoom,
  // fringe, fringeWidth, outline, outlineWidth}) tunes how THIS slab bends
  // slab content (defaults CONTENT_LENS; null resets). Live, no reload.
  setContentLens(target, opts) {
    const s = target instanceof Element ? this.slabs.find((x) => x.host === target) : target;
    if (!s) return false;
    if (!opts) delete s._contentLens;
    else {
      const L = { ...CONTENT_LENS, ...(s._contentLens || {}) };
      for (const k of Object.keys(CONTENT_LENS)) if (Number.isFinite(+opts[k])) L[k] = +opts[k];
      L.v = (s._contentLens?.v || 0) + 1;
      s._contentLens = L;
    }
    this._dirty();
    return true;
  },

  // Public: engine.setSlabContent(slabOrHost, canvas | null, {pad}) registers
  // (or removes) the content canvas of a slab. Call refreshSlabContent(slab)
  // after repainting it. → true when the renderer can use it.
  setSlabContent(target, canvas, opts = {}) {
    const s = target instanceof Element ? this.slabs.find((x) => x.host === target) : target;
    if (!s || !this._sc) return false;
    if (!canvas) {
      if (this._sc.recs.delete(s)) (this._sc.dirty = true), this._dirty();
      return true;
    }
    if (!(canvas instanceof HTMLCanvasElement) && !(typeof OffscreenCanvas !== "undefined" && canvas instanceof OffscreenCanvas)) {
      throw new TypeError("setSlabContent: canvas expected");
    }
    this._sc.recs.set(s, { canvas, pad: Math.max(0, +opts.pad || 0), x: 0, y: 0, w: 0, h: 0 });
    this._sc.dirty = true;
    this._dirty();
    return true;
  },
  refreshSlabContent(target) {
    if (!this._sc) return;
    const s = target instanceof Element ? this.slabs.find((x) => x.host === target) : target;
    if (s && !this._sc.recs.has(s)) return;
    this._sc.dirty = true;
    this._dirty();
  },
};
// ==== [/REGION:RENDERER] ====


// ==== [REGION:LAYERS] ====
// Owner: G5. Canvases + their placement (plan §2.4). See CONTRACT §4.
//
// Band mode (container === body, scrollSync !== "fixed"): Chrome scrolls page
// content on the compositor thread, but canvases are redrawn on the main
// thread, so a position:fixed canvas lags the page by 1–3 frames of scroll on
// every presented frame. The fix: glass lives in a DOCUMENT-space "scroll
// band" canvas that the compositor scrolls together with the hosts.
//   _layers[0] "bg"      opaque background only (no glass). Scroll-attached
//                        bg (attach ≥ 0.5) → inside the band (moves with the
//                        page, redraws only on band re-centre); fixed /
//                        weak parallax → position:fixed (exact for fixed).
//   _layers[1] "band"    transparent glass for document-flow slabs. Height =
//                        viewport + 2·M (M = max(256, vh/2)), translateY(T)
//                        in a 0-overflow wrapper (overflow:clip, height =
//                        document height) so it never extends the page.
//                        Re-centred around the viewport when the scroll
//                        nears its edge (or every scroll frame when the glass
//                        redraws anyway, i.e. fixed attachment).
//   _layers[2] "overlay" transparent, position:fixed: slabs with a fixed
//                        ancestor, and sticky slabs while pinned (detected
//                        per scroll frame: doc-space y moving with scroll).
// Glass layers draw only slab quads (no full-screen bg blit), and a layer is
// re-encoded only when its packed instances / bg mapping changed, so a pure
// scroll with a scroll-attached bg costs 0 GPU passes between re-centres.
// Legacy mode (other containers / scrollSync:"fixed"): one canvas drawing
// background + glass together, as before.

const BAND_MIN_MARGIN = 256; // CSS px of band above and below the viewport
const DOM_GLASS_ALPHA = 0.45; // engine glass opacity over a backdrop:"dom" underlay
const DOM_LENS_ALPHA = 0.2; // ...over a refracting one: keep the rim, don't veil the lens

// ---- DOM refraction (engine option domRefraction) ---------------------------
// The shader cannot sample live page content, so for backdrop:"dom" slabs the
// browser does the bending: an SVG displacement filter in the underlay's
// backdrop-filter, following refractOf() + the dispersion split in WGSL_GLASS:
//   offset toward centre = refract * shortHalf * proximity^curve
//   red / blue offset    = offset * (1 +/- 0.28 * dispersion)
// Only Chromium runs SVG filters in backdrop-filter; elsewhere the plain blur
// stays. The map is a canvas encoding (R, G) = offset direction and strength.
const LENS_REBUILD_MS = 120; // a resizing slab stretches its old map until it settles
const canLens = () => !!navigator.userAgentData?.brands?.some((b) => b.brand === "Chromium");

function lensMap(W, H, radius, curve) {
  // drawn at device resolution (smooth steps when the browser stretches it)
  const k = Math.min(3, Math.max(1, window.devicePixelRatio || 1));
  const w = Math.max(1, Math.round(W * k)), h = Math.max(1, Math.round(H * k));
  radius *= k;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  const image = ctx.createImageData(w, h);
  const short = Math.min(w, h) / 2;
  const r = Math.max(0, Math.min(radius, short));
  for (let y = 0, i = 0; y < h; y++) {
    for (let x = 0; x < w; x++, i += 4) {
      const px = x + 0.5 - w / 2, py = y + 0.5 - h / 2;
      const qx = Math.abs(px) - w / 2 + r, qy = Math.abs(py) - h / 2 + r;
      // rounded-box signed distance and outward normal
      let sd, nx = 0, ny = 0;
      if (qx > 0 && qy > 0) {
        const d = Math.hypot(qx, qy);
        sd = d - r;
        nx = qx / d;
        ny = qy / d;
      } else {
        sd = Math.max(qx, qy) - r;
        if (qx > qy) nx = 1;
        else ny = 1;
      }
      const prox = 1 - Math.max(0, Math.min(1, -sd / short));
      const bend = Math.pow(prox, curve);
      image.data[i] = Math.round(127.5 - Math.sign(px) * nx * bend * 127.5);
      image.data[i + 1] = Math.round(127.5 - Math.sign(py) * ny * bend * 127.5);
      image.data[i + 2] = 128;
      image.data[i + 3] = 255;
    }
  }
  ctx.putImageData(image, 0, 0);
  return canvas.toDataURL();
}

let lensSeq = 0;
class DomLens {
  constructor() {
    const ns = "http://www.w3.org/2000/svg";
    this.id = `lg-lens-${++lensSeq}`;
    this.svg = document.createElementNS(ns, "svg");
    this.svg.setAttribute("aria-hidden", "true");
    this.svg.setAttribute("data-lg-internal", "");
    this.svg.style.cssText = "position:absolute;width:0;height:0;pointer-events:none";
    const channel = (name, keep) =>
      `<feDisplacementMap data-c="${name}" in="SourceGraphic" in2="map" scale="0" xChannelSelector="R" yChannelSelector="G"/>` +
      `<feColorMatrix type="matrix" values="${keep}" result="${name}"/>`;
    this.svg.innerHTML =
      `<filter id="${this.id}" x="0" y="0" filterUnits="userSpaceOnUse" primitiveUnits="userSpaceOnUse" color-interpolation-filters="sRGB">` +
      `<feImage x="0" y="0" preserveAspectRatio="none" result="map"/>` +
      channel("r", "1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 1 0") +
      channel("g", "0 0 0 0 0 0 1 0 0 0 0 0 0 0 0 0 0 0 1 0") +
      channel("b", "0 0 0 0 0 0 0 0 0 0 0 0 1 0 0 0 0 0 1 0") +
      `<feBlend in="r" in2="g" mode="screen"/><feBlend in2="b" mode="screen"/>` +
      // feDisplacementMap samples nearest-neighbour: bent text comes out
      // stair-stepped. A sub-pixel blur after it smooths the steps.
      `<feGaussianBlur stdDeviation="0.6"/></filter>`;
    document.body.appendChild(this.svg);
    this.filter = this.svg.querySelector("filter");
    this.image = this.svg.querySelector("feImage");
    this.maps = {};
    for (const el of this.svg.querySelectorAll("[data-c]")) this.maps[el.dataset.c] = el;
    this.key = "";
    this.timer = 0;
  }

  // Cheap per-frame update; the map itself is only redrawn when needed.
  update(w, h, radius, p) {
    const W = Math.max(1, Math.round(w)), H = Math.max(1, Math.round(h));
    const curve = Math.max(0.05, p.curve || 1);
    const max = Math.max(0, p.refract || 0) * (Math.min(W, H) / 2);
    const split = 0.28 * Math.max(0, p.dispersion || 0);
    // Touching any filter attribute makes the browser re-run the filter, and
    // the underlay key changes every frame while a band-mode slab scrolls.
    const attrs = [W, H, max, split].join();
    if (attrs !== this.attrs) {
      this.attrs = attrs;
      for (const el of [this.filter, this.image]) {
        el.setAttribute("width", W);
        el.setAttribute("height", H);
      }
      this.maps.r.setAttribute("scale", 2 * max * (1 + split));
      this.maps.g.setAttribute("scale", 2 * max);
      this.maps.b.setAttribute("scale", 2 * max * (1 - split));
    }
    const key = [W, H, Math.round(radius), curve.toFixed(1), window.devicePixelRatio || 1].join();
    if (key === this.key) return;
    const build = () => this.image.setAttribute("href", lensMap(W, H, radius, curve));
    clearTimeout(this.timer);
    if (!this.key) build();
    else this.timer = setTimeout(build, LENS_REBUILD_MS);
    this.key = key;
  }

  destroy() {
    clearTimeout(this.timer);
    this.svg.remove();
  }
}

const LayersImpl = {
  _initLayers({ container, zIndex, scrollSync, overlayZ }) {
    this._zIndex = zIndex;
    this._overlayZ = Number.isFinite(overlayZ) ? overlayZ : NaN;
    const body = container === document.body;
    this._bandMode = body && scrollSync !== "fixed";
    const mkCanvas = (name) => {
      const c = document.createElement("canvas");
      c.className = "lg-engine-canvas lg-engine-" + name;
      c.setAttribute("data-lg-internal", "");
      c.style.pointerEvents = "none";
      c.style.zIndex = String(zIndex);
      return c;
    };
    const mkLayer = (name, canvas, kind, bg, space) => ({
      name, canvas, ctx: null, kind, bg, space,
      originCss: { x: 0, y: 0 }, sizeCss: { w: 0, h: 0 }, scale: 1, z: zIndex,
    });
    if (!this._bandMode) {
      const canvas = mkCanvas("main");
      Object.assign(canvas.style, {
        position: body ? "fixed" : "absolute",
        inset: "0",
        width: "100%",
        height: "100%",
      });
      if (!body && getComputedStyle(container).position === "static") container.style.position = "relative";
      container.insertBefore(canvas, container.firstChild);
      this._layers = [mkLayer("main", canvas, "glass", true, "viewport")];
    } else {
      // Wrapper: clips the band to the document height (no extra scroll).
      const wrap = document.createElement("div");
      wrap.className = "lg-engine-band";
      wrap.setAttribute("data-lg-internal", "");
      wrap.setAttribute("aria-hidden", "true");
      Object.assign(wrap.style, {
        position: "absolute", left: "0", top: "0", width: "100%", height: "0px",
        overflow: "clip", pointerEvents: "none", zIndex: String(zIndex), margin: "0", padding: "0",
      });
      const bgC = mkCanvas("bg");
      const bandC = mkCanvas("band");
      const ovC = mkCanvas("overlay");
      for (const c of [bandC]) this._styleBandCanvas(c);
      Object.assign(ovC.style, { position: "fixed", inset: "0", width: "100%", height: "100%" });
      wrap.appendChild(bandC);
      // DOM order = paint order at equal z: bg, band, overlay.
      container.insertBefore(ovC, container.firstChild);
      container.insertBefore(wrap, ovC);
      this._bandWrap = wrap;
      this._bandT = 0; // band top (CSS px, wrapper space)
      this._bandOff = { x: 0, y: 0 }; // wrapper origin in document space
      this._bandH = 0;
      this._bandM = BAND_MIN_MARGIN;
      this._docH = 0;
      this._docEp = -1;
      this._bgInBand = null; // decided in _layoutLayers
      this._layers = [
        mkLayer("bg", bgC, "bg", true, "viewport"),
        mkLayer("band", bandC, "glass", false, "doc"),
        mkLayer("overlay", ovC, "glass", false, "viewport"),
      ];
      this._placeBg(true);
    }
    this.canvas = this._layers[0].canvas;
    this.ctx = null;
    this.cssW = 0;
    this.cssH = 0;
    this._layoutDirty = true;
    this._visPadY = 0;
    this.capabilities = {
      renderer: true,
      drive: true,
      overlay: this._bandMode,
      scrollBand: this._bandMode,
      maxSlabs: Infinity,
      params: Object.keys(PARAM_SPEC),
      content: true, // G2: addContent / removeContent
      bgAware: true, // B1: adaptive glass ("tone" event, data-lg-tone, --lg-bg-lum)
      slabContent: true, // setSlabContent / refreshSlabContent + param contentMix
    };
  },

  _styleBandCanvas(c) {
    Object.assign(c.style, {
      position: "absolute", left: "0", top: "0", width: "100%", height: "0px",
      transform: "translate3d(0,0,0)", willChange: "transform",
    });
  },

  // Move the bg canvas between the band (scroll attachment) and a fixed
  // viewport canvas (fixed / parallax < 0.5).
  _placeBg(force) {
    const L = this._layers[0];
    const inBand = ((this._bgOpts && this._bgOpts.attach) || 0) >= 0.5;
    if (!force && inBand === this._bgInBand) return false;
    this._bgInBand = inBand;
    const c = L.canvas;
    c.removeAttribute("style");
    c.style.pointerEvents = "none";
    c.style.zIndex = String(this._zIndex);
    if (inBand) {
      this._styleBandCanvas(c);
      this._bandWrap.insertBefore(c, this._bandWrap.firstChild);
      L.space = "doc";
    } else {
      Object.assign(c.style, { position: "fixed", inset: "0", width: "100%", height: "100%" });
      this.container.insertBefore(c, this._bandWrap);
      L.space = "viewport";
      if (this._lvhCanvas) {
        c.style.height = "100lvh";
        c.style.bottom = "auto";
      }
    }
    this._layoutDirty = true;
    this._bgDirty = true;
    return true;
  },

  // Called once the device exists: get + configure the WebGPU contexts.
  _configureLayers() {
    for (const L of this._layers) {
      const ctx = L.canvas.getContext("webgpu");
      if (!ctx) throw new Error("canvas.getContext('webgpu') returned null");
      ctx.configure({ device: this.device, format: this.format, alphaMode: L.bg ? "opaque" : "premultiplied" });
      L.ctx = ctx;
      L._last = null; // force a repaint of every layer
    }
    this.ctx = this._layers[0].ctx;
  },

  // Layer a slab is drawn in (band mode). Fixed ancestor → overlay; sticky →
  // overlay while pinned (its doc-space y follows the scroll), band otherwise.
  _slabLayer(s) {
    const Ls = this._layers;
    if (!this._bandMode) return Ls[0];
    if (!s._viewportSpace) return Ls[1];
    const ep = this.stats.domEpochs | 0;
    if (s._g5Ep !== ep) {
      s._g5Ep = ep;
      let fixed = false, z = NaN;
      for (let el = s.host; el && el.nodeType === 1 && el !== document.body; el = el.parentElement) {
        const cs = getComputedStyle(el);
        const zi = parseInt(cs.zIndex, 10);
        if (cs.position !== "static" && Number.isFinite(zi)) z = zi; // outermost positioned z wins
        if (cs.position === "fixed") fixed = true;
      }
      s._g5Fixed = fixed;
      s._g5Z = z;
      s._g5Radius = getComputedStyle(s.host).borderRadius;
    }
    if (s._g5Fixed) return Ls[2];
    const g = s.geom;
    const sy = this._measureScroll.y;
    if (g && Number.isFinite(g.y) && Number.isFinite(sy)) {
      if (s._g5Sy !== undefined && Math.abs(sy - s._g5Sy) > 0.5) {
        const ds = sy - s._g5Sy, dy = g.y - s._g5Y;
        s._g5Pinned = Math.abs(dy - ds) < Math.abs(dy);
      }
      if (s._g5Sy === undefined || Math.abs(sy - s._g5Sy) > 0.5 || g.y !== s._g5Y) {
        s._g5Sy = sy;
        s._g5Y = g.y;
      }
    }
    return s._g5Pinned ? Ls[2] : Ls[1];
  },

  // Overlay stacking + backdrop:"dom" underlays (band mode). The overlay canvas
  // sits just under the lowest overlay host stack (host z − 1, ≥ zIndex + 1,
  // or engine option overlayZ), so page content scrolls UNDER it and the host
  // text stays on top. backdrop:"dom" slabs get a position:fixed
  // backdrop-filter div (same z, before the canvas) that blurs the live page
  // on the compositor (exact while scrolling); their engine glass is drawn at
  // DOM_GLASS_ALPHA so rim/specular/tint sit over the real blurred content.
  // → Set of dom-backdrop slabs drawn in the overlay this frame.
  _syncOverlay(L, sx, sy) {
    // overlay z (see above)
    let zMin = Infinity;
    for (const s of L._list) if (Number.isFinite(s._g5Z)) zMin = Math.min(zMin, s._g5Z);
    const base = (this._zIndex | 0) + 1;
    let z = this._overlayZ;
    if (!Number.isFinite(z)) z = L._list.length ? (Number.isFinite(zMin) ? Math.max(base, zMin - 1) : Math.max(base, 999)) : this._ovZ ?? base;
    if (z !== this._ovZ) {
      this._ovZ = z;
      L.canvas.style.zIndex = String(z);
      L.z = z;
    }
  },

  // backdrop:"dom" underlays for every glass layer (band mode). Overlay slabs:
  // position:fixed div just under the overlay canvas. In-flow (band) slabs:
  // position:absolute div inside the band wrapper (document space, scrolls on
  // the compositor), between the bg canvas and the band canvas, so it blurs
  // the page content + background painted before the engine wrapper.
  // Sets L._dom = Set of dom-backdrop slabs of that layer.
  _syncUnderlays(sx, sy) {
    const U = this._underlays || (this._underlays = new Map());
    const keep = new Set();
    const ep = this.stats.domEpochs | 0;
    for (const L of this._layers) {
      if (L.kind !== "glass") continue;
      const dom = L._dom || (L._dom = new Set());
      dom.clear();
      if (L.name === "overlay") this._syncOverlay(L, sx, sy);
      const fixed = L.space === "viewport";
      // fixed underlays shift with the overlay canvas during iOS overscroll
      const vp = (fixed && L._vp) || { x: 0, y: 0 };
      const z = fixed ? this._ovZ ?? (this._zIndex | 0) + 1 : this._zIndex | 0;
      for (const s of L._list) {
        // F3: engine option fixedBackdrop:"dom" → position:fixed hosts without
        // an explicit backdrop get the compositor-exact DOM backdrop.
        if (s.backdrop !== "dom" && !(this._fixedBackdrop === "dom" && s._g5Fixed && !s._bdExplicit)) continue;
        dom.add(s);
        keep.add(s);
        if (s._g5REp !== ep || s._g5Radius === undefined) {
          s._g5REp = ep;
          s._g5Radius = getComputedStyle(s.host).borderRadius;
        }
        let d = U.get(s);
        if (d && d._fixed !== fixed) {
          d._lens?.destroy();
          d.remove();
          d = null;
        }
        if (!d) {
          d = document.createElement("div");
          d.className = "lg-engine-underlay";
          d.setAttribute("data-lg-internal", "");
          d.setAttribute("aria-hidden", "true");
          d.style.cssText = `position:${fixed ? "fixed" : "absolute"};left:0;top:0;pointer-events:none;margin:0;padding:0;box-sizing:border-box;`;
          L.canvas.before(d);
          d._k = "";
          d._fixed = fixed;
          U.set(s, d);
        }
        const g = s.geom, sc = s.scale ?? 1;
        const w = g.w * sc, h = g.h * sc;
        let x = g.x + g.w * 0.5 - w * 0.5, y = g.y + g.h * 0.5 - h * 0.5;
        if (fixed) (x -= sx + vp.x), (y -= sy + vp.y);
        else (x -= this._bandOff.x), (y -= this._bandOff.y);
        const p = s.current;
        const fr = p.frost >= 0 ? p.frost : (p.blur || 0) * FROST_PER_BLUR;
        const blur = Math.max(2, Math.min(40, fr > 0 ? fr : 12));
        const sat = Number.isFinite(p.saturation) && p.saturation > 0 ? p.saturation : 1.4;
        // Refract only the outermost glass: a nested slab would bend the bend.
        // (a seeThrough pill is the exception: the bar's underlay has a hole
        // under it, so the pill bends the page itself instead of bending the bend)
        const lens = this._domRefraction && p.refract > 0 && (!s.parentSlab || !!(s._contentLens && s._contentLens.seeThrough > 0));
        // seeThrough child (tabs pill): hole in this underlay under the pill,
        // which shows the page through its own underlay instead (no bar edge)
        let hole = "";
        for (const c of this.slabs) {
          if (c.parentSlab !== s || !(c._contentLens && c._contentLens.seeThrough > 0) || !c.geom || !((c.opacity ?? 1) > 0)) continue;
          const cg = c.geom, cs = c.scale ?? 1, cw = cg.w * cs, ch = cg.h * cs;
          let cx = cg.x + cg.w * 0.5 - cw * 0.5, cy = cg.y + cg.h * 0.5 - ch * 0.5;
          if (fixed) (cx -= sx + vp.x), (cy -= sy + vp.y);
          else (cx -= this._bandOff.x), (cy -= this._bandOff.y);
          const rr = Math.min(cw, ch) / 2, r2 = (n) => Math.round(n * 100) / 100;
          const hx = cx - x, hy = cy - y;
          hole += `M${r2(hx + rr)} ${r2(hy)}H${r2(hx + cw - rr)}A${r2(rr)} ${r2(rr)} 0 0 1 ${r2(hx + cw - rr)} ${r2(hy + ch)}H${r2(hx + rr)}A${r2(rr)} ${r2(rr)} 0 0 1 ${r2(hx + rr)} ${r2(hy)}Z`;
        }
        const k = [x.toFixed(2), y.toFixed(2), w.toFixed(2), h.toFixed(2), blur.toFixed(1), sat, s._g5Radius, z, s.opacity, lens && [p.refract, p.curve, p.dispersion, fr].join(), hole].join();
        if (k === d._k) continue;
        d._k = k;
        let bf = `blur(${blur}px) saturate(${sat})`;
        if (lens) {
          d._lens || (d._lens = new DomLens());
          d._lens.update(w, h, parseFloat(s._g5Radius) || 0, p);
          // a lens wants to stay clear: honour low frost instead of the 2px floor
          bf = `url(#${d._lens.id}) blur(${Math.max(0, Math.min(40, fr))}px) saturate(${sat})`;
        } else if (d._lens) {
          d._lens.destroy();
          d._lens = null;
        }
        Object.assign(d.style, {
          transform: `translate(${x}px,${y}px)`,
          width: w + "px",
          height: h + "px",
          borderRadius: s._g5Radius || "0px",
          zIndex: String(z),
          opacity: String(Math.min(1, Math.max(0, s.opacity ?? 1))),
          backdropFilter: bf,
          webkitBackdropFilter: bf,
        });
        if (hole || d._hole) {
          const mi = hole ? `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' width='${w}' height='${h}'><path fill-rule='evenodd' d='M0 0H${w}V${h}H0Z${hole}'/></svg>`)}")` : "";
          Object.assign(d.style, { maskImage: mi, webkitMaskImage: mi, maskSize: "100% 100%", webkitMaskSize: "100% 100%", maskRepeat: "no-repeat", webkitMaskRepeat: "no-repeat" });
          d._hole = hole;
        }
      }
    }
    for (const [s, d] of U) {
      if (!keep.has(s)) {
        d._lens?.destroy();
        d.remove();
        U.delete(s);
      }
    }
  },

  // Contract: apply pending sizing + band placement. Runs every frame after
  // _measureDirty; cheap (no DOM access) unless something changed.
  _layoutLayers() {
    if (!this._bandMode) return this._layoutLegacy();
    this._placeBg(false);
    const de = document.documentElement;
    const ms = this._measureScroll;
    const sy = Number.isFinite(ms.y) ? ms.y : window.scrollY || 0;
    let realloc = false;
    let recenter = false;
    const domEp = this.stats.domEpochs | 0;
    if (this._layoutDirty) {
      this._layoutDirty = false;
      const ov = this._layers[2];
      const r = ov.canvas.getBoundingClientRect();
      const vw = de.clientWidth || r.width || window.innerWidth;
      const vh = Math.max(r.height, window.innerHeight) || 1;
      this._bandM = Math.max(BAND_MIN_MARGIN, Math.round(vh * 0.5));
      this._bandH = Math.round(vh + 2 * this._bandM);
      this._visPadY = this._bandM * 1.5 + 2; // _measureDirty visibility pad
      for (const L of this._layers) {
        let w, h;
        if (L.space === "doc") {
          w = vw;
          h = this._bandH;
          L.canvas.style.height = h + "px";
        } else {
          const rr = L === ov ? r : L.canvas.getBoundingClientRect();
          w = rr.width || vw;
          h = rr.height || vh;
          L._vp = { x: rr.left, y: rr.top }; // viewport; renderer adds the scroll
        }
        const s = this.dpr * L.scale;
        const bw = Math.max(1, Math.round(w * s));
        const bh = Math.max(1, Math.round(h * s));
        if (L.canvas.width !== bw || L.canvas.height !== bh) {
          L.canvas.width = bw;
          L.canvas.height = bh;
          realloc = true;
          L._last = null;
        }
        L.sizeCss.w = w;
        L.sizeCss.h = h;
      }
      recenter = true;
      this._docEp = -1;
    }
    // Re-centre the band around the viewport. The target is clamped to the
    // document first, so at the very top/bottom the band does not "move" every
    // frame (G5 fix: the unclamped compare re-centred + redrew every frame).
    const M = this._bandM, H = this._bandH, vh = H - 2 * M;
    const wrap = this._bandWrap;
    if (recenter || this._docEp !== domEp) {
      // Document height without the band (wrapper collapsed while reading).
      wrap.style.height = "0px";
      const dh = Math.max(de.scrollHeight, de.clientHeight);
      wrap.style.height = dh + "px";
      const wr = wrap.getBoundingClientRect();
      const offY = wr.top + sy, offX = wr.left + (window.scrollX || 0);
      if (dh !== this._docH || offY !== this._bandOff.y || offX !== this._bandOff.x) recenter = true;
      this._docH = dh;
      this._docEp = domEp;
      this._bandOff.x = offX;
      this._bandOff.y = offY;
    }
    const drawsOnScroll = !this._bgInBand; // fixed attachment: glass redraws every scroll frame anyway
    const thresh = drawsOnScroll ? Math.max(8, M * 0.1) : M * 0.3;
    let t = Math.round(sy - M - this._bandOff.y);
    t = Math.max(0, Math.min(t, Math.max(0, this._docH - H)));
    const T = this._bandT + this._bandOff.y; // current band top, doc space
    const uncovered = sy < T || sy + vh > T + H;
    let moved = false;
    if (t !== this._bandT && (recenter || uncovered || Math.abs(t - this._bandT) > thresh)) {
      this._bandT = t;
      const tf = `translate3d(0,${t}px,0)`;
      for (const L of this._layers) if (L.space === "doc") L.canvas.style.transform = tf;
      this.stats.bandMoves = (this.stats.bandMoves || 0) + 1;
      moved = true;
    }
    for (const L of this._layers) {
      if (L.space !== "doc") continue;
      L.originCss.x = this._bandOff.x;
      L.originCss.y = this._bandOff.y + this._bandT;
    }
    this.stats.bandTop = this._bandOff.y + this._bandT;
    const ov = this._layers[2];
    this.cssW = ov.sizeCss.w;
    this.cssH = ov.sizeCss.h;
    this.stats.layers = this._layers.length;
    if (realloc) {
      this.stats.canvasReallocs++;
      this._bgDirty = true;
      this.needsRedraw = true;
    }
    if (recenter || moved) this.needsRedraw = true;
    return realloc;
  },

  _layoutLegacy() {
    if (!this._layoutDirty) return false;
    this._layoutDirty = false;
    let realloc = false;
    for (const L of this._layers) {
      const rect = L.canvas.getBoundingClientRect();
      const s = this.dpr * L.scale;
      const w = Math.max(1, Math.round(rect.width * s));
      const h = Math.max(1, Math.round(rect.height * s));
      if (L.canvas.width !== w || L.canvas.height !== h) {
        L.canvas.width = w;
        L.canvas.height = h;
        realloc = true;
        L._last = null;
      }
      L.sizeCss.w = rect.width;
      L.sizeCss.h = rect.height;
      L.originCss.x = rect.left;
      L.originCss.y = rect.top;
    }
    this.cssW = this._layers[0].sizeCss.w;
    this.cssH = this._layers[0].sizeCss.h;
    if (realloc) {
      this.stats.canvasReallocs++;
      this._bgDirty = true;
      this.needsRedraw = true;
    }
    return realloc;
  },

  _destroyLayers() {
    for (const L of this._layers || []) {
      try {
        L.ctx?.unconfigure?.();
      } catch {}
      L._gbuf?.destroy?.();
      L.canvas.remove();
    }
    this._bandWrap?.remove();
    for (const d of this._underlays?.values() || []) {
      d._lens?.destroy();
      d.remove();
    }
    this._underlays?.clear();
  },
};
// ==== [/REGION:LAYERS] ====


// ==== [REGION:SCHEDULER] ====
// Owner: G4. Device init, ON-DEMAND rAF loop, per-frame orchestration, kick
// sources, device loss + recovery, FPS guard / adaptive resolution, stats,
// events. See CONTRACT §5, §6.
//
// On-demand loop: nothing runs while idle (0 rAF callbacks). `_kick(reason)`
// arms ONE rAF (deduped); `_tick` runs `_frame()` and re-arms only while it
// returns true (params/springs animating, CSS transform tracking, dynamic
// background) or after a throwing frame (≤ 3 retries). Anything that changes
// what is on screen must call `_kick()` (or `_dirty()` = needsRedraw + kick).
// Kick sources owned here + VIEWPORT: scroll (document, capture, passive),
// window resize, visualViewport resize/scroll, DPR matchMedia, orientation,
// container ResizeObserver, visibilitychange, device ready/restored,
// engine.debug changes, reduced-motion changes. SLAB (G3) adds RO/IO/
// mutation/transition kicks; BACKGROUND kicks on upload via _dirty().
// Drift: scroll events are dispatched before rAF callbacks, so a scroll kicks
// the rAF of the SAME frame, and _frame measures (_measureDirty reads scroll +
// host rects) and draws inside that one callback — glass is never drawn with
// rects older than the scroll offset it is presented with.

const SchedulerImpl = {
  _initScheduler() {
    this._gpuReady = false;
    this._destroyed = false;
    this._raf = 0;
    this._loopAlways = false; // on-demand (G4). true = legacy continuous loop
    this._lastTickTs = 0;
    this._rearmed = false; // previous tick re-armed → this tick is continuous
    this._frameErrors = 0; // consecutive throwing frames
    this._dtEst = 1 / 60; // EMA of continuous frame intervals (s)
    this.needsRedraw = true;
    this.dpr = 1;
    this.supported = typeof navigator !== "undefined" && !!navigator.gpu;
    this.mode = "pending"; // "pending" | "webgpu" | "fallback"

    // FPS guard + adaptive resolution state (drawn frames only, M10).
    this._perf = {
      gpuMs: 0, gpuPending: false, lastDrawTs: 0,
      n: 0, sum: 0, cost: 0, winStart: 0, lastWarn: -1e9,
      over: 0, underSince: 0, lastStep: 0,
    };
    this._errLast = Object.create(null);

    this.stats = {
      ticks: 0,
      draws: 0,
      bgDraws: 0,
      instancesDrawn: 0,
      slabsTotal: 0,
      slabsVisible: 0,
      lastCpuMs: 0,
      gpuMs: null,
      gpuDoneMs: 0, // EMA of submit → onSubmittedWorkDone (GPU cost proxy)
      frameCostMs: 0, // lastCpuMs + gpuDoneMs (drives FPS guard / renderScale)
      fps: 0, // drawn-frame rate during continuous animation
      renderScale: 1,
      dpr: 1,
      effectiveDpr: 1,
      tier: "auto",
      layers: 1,
      canvasReallocs: 0,
      layoutEpochs: 0,
      viewportEpochs: 0,
      measureCount: 0,
      gpuErrors: 0,
      deviceLosses: 0,
      deviceRestores: 0,
      rafs: 0, // engine rAF callbacks actually run (idle → no growth)
      kicks: 0, // rAFs requested
      backend: "pending",
      adapter: null,
    };

    this._listeners = new Map();
    this.ready = new Promise((r) => (this._resolveReady = r));
    this.firstFrame = new Promise((r) => (this._resolveFirstFrame = r));
    this._firstFrameDone = false;

    this._tick = this._tick.bind(this);
    this._resize = this._resize.bind(this);
    const sig = { signal: (this._schedAC = new AbortController()).signal };
    window.addEventListener("resize", this._resize, sig);
    document.addEventListener("scroll", () => this._kick("scroll"), {
      passive: true,
      capture: true,
      ...sig,
    });
    document.addEventListener(
      "visibilitychange",
      () => {
        if (document.visibilityState !== "visible") return;
        this._lastTickTs = 0;
        this._rearmed = false;
        this._bgDirty = true;
        this._dirty();
      },
      sig,
    );

    this._initViewport();
    this._initFallback();
  },

  // engine.debug: toggling a flag (engine.debug.outlines = true) or assigning
  // a new object (engine.debug = {...}) requests a redraw (CONTRACT §6).
  _initDebug(init) {
    const mk = (src) =>
      new Proxy(
        { outlines: false, ...(src || {}) },
        {
          set: (t, k, v) => {
            t[k] = v;
            this._dirty();
            return true;
          },
        },
      );
    let dbg = mk(init);
    Object.defineProperty(this, "debug", {
      configurable: true,
      enumerable: true,
      get: () => dbg,
      set: (v) => {
        dbg = mk(v);
        this._dirty();
      },
    });
  },

  // ---- events ----
  on(evt, fn) {
    let set = this._listeners.get(evt);
    if (!set) this._listeners.set(evt, (set = new Set()));
    set.add(fn);
    return this;
  },
  off(evt, fn) {
    this._listeners.get(evt)?.delete(fn);
    return this;
  },
  _hasListeners(evt) {
    const set = this._listeners.get(evt);
    return !!(set && set.size);
  },
  _emit(evt, data) {
    const set = this._listeners.get(evt);
    if (!set || !set.size) return;
    for (const fn of [...set]) {
      try {
        fn(data);
      } catch (e) {
        console.error(`LiquidGlass: "${evt}" listener threw:`, e);
      }
    }
  },
  // Emit "error" always; console.error at most every 2 s per type.
  _reportError(type, error) {
    const now = performance.now();
    if (!(now - (this._errLast[type] || -1e9) < 2000)) {
      this._errLast[type] = now;
      console.error(`LiquidGlass: ${type} failed:`, error);
    }
    this._emit("error", { type, message: String(error?.message || error), error });
  },

  // Backend decided: "webgpu" | "css-fallback" | "none".
  _setBackend(backend) {
    this.stats.backend = backend;
    this.mode = backend === "webgpu" ? "webgpu" : "fallback";
    if (backend !== "webgpu") this.supported = false;
    this._resolveReady(this);
    this._emit("ready", this);
    if (backend !== "webgpu" && !this._firstFrameDone) {
      this._firstFrameDone = true;
      this._resolveFirstFrame(this);
    }
  },
  _noGpu(reason) {
    this._fallbackApply(reason);
    this._setBackend(this._fallbackMode === "css" ? "css-fallback" : "none");
  },

  // ---- device ----
  async _init() {
    if (!this.supported) {
      console.error("LiquidGlass: WebGPU not supported in this browser — using the CSS fallback.");
      this._noGpu("no-webgpu");
      return;
    }
    const r = await this._initDevice();
    if (r === "destroyed") return;
    if (r !== "ok") {
      if (r === "no-adapter") console.error("LiquidGlass: no WebGPU adapter available.");
      this._noGpu(r);
      return;
    }
    if (this._pendingBg !== undefined) {
      const b = this._pendingBg;
      this._pendingBg = undefined;
      this.setBackground(b);
    }
    this._setBackend("webgpu");
    this._kick("ready");
  },

  // Adapter + device + layers + pipelines. Re-callable (device recovery).
  // → "ok" | "destroyed" | "no-adapter" | "init-failed".
  async _initDevice() {
    let adapter, device;
    try {
      // powerPreference is ignored on Windows (crbug.com/369219127) and warns.
      const powerPreference = IS_WINDOWS ? undefined : "high-performance";
      adapter = await navigator.gpu.requestAdapter({ powerPreference });
      if (adapter && !this._destroyed) device = await adapter.requestDevice();
    } catch (e) {
      if (this._destroyed) return "destroyed";
      console.error("LiquidGlass: WebGPU device init failed:", e);
      this._emit("error", { type: "init", message: String(e?.message || e), error: e });
      return "init-failed";
    }
    if (this._destroyed) {
      device?.destroy?.();
      return "destroyed";
    }
    if (!device) return "no-adapter";
    this.adapter = adapter;
    this.device = device;
    device.lost.then((info) => this._onDeviceLost(device, info));
    this._onUncaptured = (e) => {
      this.stats.gpuErrors++;
      const msg = e.error?.message || String(e.error);
      this._emit("error", { type: "gpu", message: msg, error: e.error });
    };
    device.addEventListener("uncapturederror", this._onUncaptured);
    try {
      const info = adapter.info || (await adapter.requestAdapterInfo?.());
      if (info) {
        const first = !this.stats.adapter;
        this.stats.adapter = {
          vendor: info.vendor || "",
          architecture: info.architecture || "",
          device: info.device || "",
          description: info.description || "",
        };
        if (first)
          console.info(`LiquidGlass: WebGPU on ${info.vendor || "?"} / ${info.architecture || info.device || "?"}`);
        this._tierFromAdapter(this.stats.adapter); // before _initPipeline (G1 reads _tier)
      }
    } catch {}
    if (this._destroyed) return "destroyed";
    try {
      this.format = navigator.gpu.getPreferredCanvasFormat();
      this._configureLayers();
      this._initPipeline();
    } catch (e) {
      console.error("LiquidGlass: WebGPU pipeline setup failed:", e);
      this._emit("error", { type: "init", message: String(e?.message || e), error: e });
      this.device = null;
      device.destroy();
      return "init-failed";
    }
    this._gpuReady = true;
    this._bgDirty = true;
    this.needsRedraw = true;
    this._vpInvalidate("device");
    return "ok";
  },

  // Device loss (M6): re-init unless reason === "destroyed" (engine.destroy()
  // returns early because this.device is already null). A "destroyed" loss
  // from the test hook _debugLoseDevice() is treated as a real loss.
  _onDeviceLost(device, info) {
    if (this._destroyed || device !== this.device) return;
    const simulated = this._simLoss === device;
    this._simLoss = null;
    const recover = info?.reason !== "destroyed" || simulated;
    console.warn("LiquidGlass: WebGPU device lost:", info?.reason, info?.message);
    this.stats.deviceLosses++;
    this._gpuReady = false;
    this.device = null;
    // The bg texture died with the device. G2 may provide _bgOnDeviceLost().
    if (typeof this._bgOnDeviceLost === "function") this._bgOnDeviceLost();
    else this._bg = null;
    this._emit("error", { type: "device-lost", message: String(info?.message || info?.reason), error: info });
    this.stats.backend = this._fallbackMode === "css" ? "css-fallback" : "none";
    this._fallbackApply(recover ? "device-lost" : "device-destroyed");
    if (recover) this._recoverDevice();
  },

  async _recoverDevice() {
    if (this._recovering) return;
    this._recovering = true;
    try {
      for (const delay of [0, 250, 1000]) {
        if (delay) await new Promise((r) => setTimeout(r, delay));
        if (this._destroyed) return;
        const r = await this._initDevice();
        if (r === "destroyed") return;
        if (r !== "ok") continue;
        const pend = this._pendingBg;
        this._pendingBg = undefined;
        if (pend !== undefined) this.setBackground(pend);
        else if (typeof this._bgOnDeviceRestored === "function") this._bgOnDeviceRestored();
        else if (this.bgSource != null) this.setBackground(this.bgSource);
        this.stats.backend = "webgpu";
        this.mode = "webgpu";
        this.stats.deviceRestores++;
        this._emit("restored", this);
        this._dirty();
        return;
      }
      console.error("LiquidGlass: WebGPU device recovery failed — staying on the CSS fallback.");
      this._emit("error", { type: "device-lost", message: "recovery failed", error: null });
      this._fallbackApply("recovery-failed");
    } finally {
      this._recovering = false;
    }
  },

  // Test hook (plan §2.6): simulate a recoverable device loss.
  _debugLoseDevice() {
    const d = this.device;
    if (!d) return false;
    this._simLoss = d;
    this._gpuReady = false;
    d.destroy();
    return true;
  },

  // ---- loop ----
  // CONTRACT: request one frame. Deduped (one rAF pending at most), no-op after
  // destroy. Cheap: call it from any event that may change the picture.
  _kick(reason) {
    if (this._raf || this._destroyed) return;
    this.stats.kicks++;
    this._raf = requestAnimationFrame(this._tick);
  },

  // rAF callback. try/finally: a throwing frame never kills the loop (H2).
  _tick() {
    this._raf = 0;
    if (this._destroyed) return;
    this.stats.rafs++;
    const now = performance.now();
    // dt (s): continuous frames use the real interval (≤ 0.1, contract); the
    // first frame after idle / a hidden tab / a gap > 250 ms uses the frame
    // interval estimate, so springs never jump.
    const gap = this._lastTickTs ? now - this._lastTickTs : Infinity;
    let dt;
    if (this._rearmed && gap <= 250) {
      dt = Math.min(Math.max(gap / 1000, 0), 0.1);
      this._dtEst = this._dtEst * 0.9 + dt * 0.1;
    } else dt = this._dtEst;
    this._continuing = this._rearmed && gap <= 250;
    this._lastTickTs = now;
    let again = false;
    try {
      if (this._gpuReady) again = this._frame(now, dt) === true;
      else if (this._fbActive) again = this._fallbackFrame(now) === true;
      this._frameErrors = 0;
    } catch (e) {
      this._reportError("frame", e);
      again = ++this._frameErrors <= 3;
    } finally {
      this._rearmed = !this._destroyed && (this._loopAlways || again);
      if (this._rearmed) this._kick("tick");
    }
  },

  // Contract: one frame of work → animating.
  _frame(now, dt) {
    const t0 = performance.now();
    this.stats.ticks++;
    this.stats.slabsTotal = this.slabs.length;
    // G5: "beforeframe" (dt) — component drivers move hosts inside the engine
    // frame (no 1-frame lag). A listener returning true keeps the loop alive.
    let bfActive = false;
    const bf = this._listeners.get("beforeframe");
    this._bfActiveFrame = false;
    if (bf && bf.size) {
      for (const fn of [...bf]) {
        try {
          if (fn(dt, now) === true) bfActive = true;
        } catch (e) {
          console.error('LiquidGlass: "beforeframe" listener threw:', e);
        }
      }
      // host style writes made just now must reach tracking before measuring
      const recs = this._mo?.takeRecords?.();
      if (recs && recs.length) this._onMutations(recs);
      this._bfActiveFrame = bfActive; // F5: drivers moving hosts → read all rects
    }
    if (this._vpDirty) this._viewportUpdate(); // reads only
    let animating = this._bgUpdate(now) === true || bfActive;
    for (const slab of this.slabs) {
      if (slab.tick(dt, now)) {
        this.needsRedraw = true;
        animating = true;
      }
    }
    this._measureDirty();
    this._layoutLayers(); // realloc (if size changed) + draw in the SAME frame
    this._rectsUpdated = false;
    const drew = this._render();
    if (this._bgAwareFrame(now, dt) === true) animating = true; // B1: backdrop sampling + tone
    this.stats.lastCpuMs = performance.now() - t0;
    // G5: band layers move with the page without a GPU pass; still tell
    // "frame" listeners the presented rects changed.
    if (!drew && this._rectsUpdated && this._firstFrameDone && this._hasListeners("frame")) {
      this._emit("frame", { now, dt, cpuMs: this.stats.lastCpuMs, instances: this.stats.instancesDrawn, rects: this.getInstanceRects(), submitted: false });
    }
    if (this._fbActive) {
      if (drew) this._fallbackClear(); // pending/outage styling off with the 1st GPU frame
      else this._fbSyncHosts();
    }
    if (drew) {
      if (!this._firstFrameDone) {
        this._firstFrameDone = true;
        this._resolveFirstFrame(this);
      }
      if (this._hasListeners("frame")) {
        this._emit("frame", {
          now,
          dt,
          cpuMs: this.stats.lastCpuMs,
          instances: this.stats.instancesDrawn,
          rects: this.getInstanceRects(),
        });
      }
      this._perfFrame(now, this.stats.lastCpuMs);
    }
    return animating;
  },

  // FPS guard + adaptive render scale (M10). Counts DRAWN frames only; the
  // interval is used only between consecutive continuous frames (idle gaps,
  // tab resume, one-off redraws ignored). Cost = CPU ms + GPU submit→done
  // latency (onSubmittedWorkDone, one sample in flight).
  _perfFrame(now, cpuMs) {
    const P = this._perf;
    const dev = this.device;
    if (!P.gpuPending && dev) {
      P.gpuPending = true;
      const t = performance.now();
      dev.queue.onSubmittedWorkDone().then(
        () => {
          P.gpuPending = false;
          if (dev !== this.device) return;
          const ms = performance.now() - t;
          // Skip the first sample (pipeline compile) and outliers (> 250 ms).
          if (!P.gpuSeen) return void (P.gpuSeen = true);
          if (ms > 250) return;
          P.gpuMs = P.gpuMs ? P.gpuMs * 0.8 + ms * 0.2 : ms;
          this.stats.gpuDoneMs = +P.gpuMs.toFixed(3);
        },
        () => (P.gpuPending = false),
      );
    }
    const cost = cpuMs + P.gpuMs;
    this.stats.frameCostMs = +cost.toFixed(3);
    const idleGap = P.lastDrawTs ? now - P.lastDrawTs : 0;
    if (this._continuing && idleGap <= 250) {
      if (!P.n) P.winStart = now;
      P.n++;
      P.sum += idleGap;
      P.cost += cost;
      if (P.sum >= 2000 && P.n >= 30) {
        const avg = P.sum / P.n;
        this.stats.fps = +(1000 / avg).toFixed(1);
        const avgCost = P.cost / P.n;
        if (this._fpsWarnMs && avg > this._fpsWarnMs && avgCost > this._fpsWarnMs * 0.5 && now - P.lastWarn > 10000) {
          console.warn(
            `LiquidGlass: ${avg.toFixed(1)} ms/frame avg (~${(1000 / avg).toFixed(0)} fps), engine cost ${avgCost.toFixed(1)} ms. ` +
              `Try { pixelRatio: 1 } or fewer visible slabs.`,
          );
          P.lastWarn = now;
        }
        P.n = P.sum = P.cost = 0;
      }
    }
    // Adaptive resolution with hysteresis: 30 consecutive over-budget drawn
    // frames → one step down; 2 s under half budget (or resuming after > 2 s
    // idle) → one step up. ≥ 1 s between steps.
    if (this._adaptiveRes) {
      const B = this._frameBudgetMs;
      if (idleGap > 2000 && this._rsIndex > 0) this._stepRenderScale(-1, now);
      else if (cost > B) {
        P.underSince = 0;
        if (++P.over >= 30 && now - P.lastStep > 1000) this._stepRenderScale(+1, now);
      } else {
        P.over = 0;
        if (cost < B * 0.5) {
          if (!P.underSince) P.underSince = now;
          else if (now - P.underSince > 2000 && this._rsIndex > 0 && now - P.lastStep > 1000)
            this._stepRenderScale(-1, now);
        } else P.underSince = 0;
      }
    }
    P.lastDrawTs = now;
  },

  _stepRenderScale(dir, now) {
    const P = this._perf;
    const i = Math.max(0, Math.min(RENDER_SCALES.length - 1, this._rsIndex + dir));
    P.over = 0;
    P.underSince = 0;
    P.lastStep = now;
    if (i === this._rsIndex) return;
    this._rsIndex = i;
    this._setRenderScale(RENDER_SCALES[i]);
  },

  // ---- resize (event handler; no DOM writes here → no flash, L8/L48) ----
  _resize() {
    if (this._destroyed) return;
    this._vpInvalidate("resize");
  },

  _destroyScheduler() {
    this._destroyed = true;
    if (this._raf) cancelAnimationFrame(this._raf);
    this._raf = 0;
    this._schedAC?.abort();
    this._destroyViewport();
    this._destroyFallback();
    this._destroyBgAware();
    this._gpuReady = false;
    const device = this.device;
    this.device = null;
    if (this._onUncaptured) device?.removeEventListener?.("uncapturederror", this._onUncaptured);
    device?.destroy?.();
  },
};
// ==== [/REGION:SCHEDULER] ====

// ==== [REGION:VIEWPORT] ====
// Owner: G4. Viewport manager (plan-responsive §B1): tier, effectiveDpr,
// adaptive renderScale, DPR matchMedia, orientation, visualViewport, lvh
// canvas sizing (mobile URL bar), engine.viewport. Events only mark
// _vpDirty + kick; _viewportUpdate() runs at the start of the next frame
// (reads only), then LAYERS reallocates only on a real size change and the
// renderer draws in the same frame (no blank frame).
//   engine.dpr = effectiveDpr × renderScale = backing-store device px per
//   CSS px (what the renderer + LAYERS use).
//   effectiveDpr = min(rawDpr, tierCap | maxPixelRatio,
//                      sqrt(pixelBudget / layerCssArea), maxTexDim / maxSide)
//   (an explicit pixelRatio option wins, legacy).

// Tier table: DPR cap + per-layer pixel budget (device px).
const VIEWPORT_TIERS = {
  mobile: { cap: 1.5, budget: 1.2e6 },
  balanced: { cap: 2.0, budget: 4.0e6 },
  high: { cap: 2.0, budget: 8.3e6 },
};
const RENDER_SCALES = [1, 0.85, 0.7, 0.5];

const mqMatch = (q) => {
  try {
    return !!window.matchMedia?.(q).matches;
  } catch {
    return false;
  }
};

const ViewportImpl = {
  _initViewport() {
    const opt = String(this._tierOpt || "auto").toLowerCase();
    this._tierAuto = !(opt in VIEWPORT_TIERS);
    this._tier = this._tierAuto ? this._detectTier() : opt;
    this._renderScale = 1;
    this._rsIndex = 0;
    this._vpDirty = true;
    this.stats.tier = this._tier;
    this.viewport = {
      layoutW: 0, layoutH: 0, lvh: 0, visual: null, dpr: 1,
      effectiveDpr: 1, renderScale: 1, orientation: "", tier: this._tier,
    };
    const sig = { signal: (this._vpAC = new AbortController()).signal };
    const vv = window.visualViewport;
    if (vv) {
      vv.addEventListener("resize", () => this._vpInvalidate("visual-viewport"), sig);
      vv.addEventListener("scroll", () => this._kick("visual-viewport-scroll"), sig);
    }
    if (screen.orientation?.addEventListener)
      screen.orientation.addEventListener("change", () => this._vpInvalidate("orientation"), sig);
    else window.addEventListener("orientationchange", () => this._vpInvalidate("orientation"), sig);
    this._onDprChange = () => {
      this._armDprQuery();
      this._vpInvalidate("dpr");
    };
    this._armDprQuery();
    // Reduced motion (G3 reads engine.reducedMotion) / transparency (info).
    const rmOpt = this._reducedMotionOpt;
    const upd = () => {
      this.reducedMotion = rmOpt === true || (rmOpt !== false && mqMatch("(prefers-reduced-motion: reduce)"));
      this.reducedTransparency = mqMatch("(prefers-reduced-transparency: reduce)");
    };
    upd();
    for (const q of ["(prefers-reduced-motion: reduce)", "(prefers-reduced-transparency: reduce)"]) {
      try {
        window.matchMedia?.(q).addEventListener("change", () => (upd(), this._dirty()), sig);
      } catch {}
    }
    // Non-body containers can resize without a window resize.
    if (this.container && this.container !== document.body && typeof ResizeObserver !== "undefined") {
      this._vpRO = new ResizeObserver(() => this._vpInvalidate("container"));
      this._vpRO.observe(this.container);
    }
  },

  // Called once the layer canvases exist: a11y + URL-bar-proof sizing.
  _decorateLayers() {
    for (const L of this._layers || []) {
      L.canvas.setAttribute("aria-hidden", "true");
      // Mobile URL bar (L49): a fixed canvas 100lvh tall does not resize
      // (clear + realloc) when the bar shows/hides mid-scroll.
      if (this.container === document.body && L.canvas.style.position === "fixed" && this._useLvh()) {
        L.canvas.style.height = "100lvh";
        L.canvas.style.bottom = "auto";
        this._lvhCanvas = true;
      }
    }
  },
  _useLvh() {
    let ok = false;
    try {
      ok = CSS.supports("height", "100lvh");
    } catch {}
    return ok && (this._tier === "mobile" || mqMatch("(pointer: coarse)"));
  },

  _detectTier() {
    const sMin = Math.min(screen?.width || innerWidth, screen?.height || innerHeight);
    const touch = navigator.maxTouchPoints > 0 || "ontouchstart" in window;
    const coarse =
      mqMatch("(pointer: coarse)") || (touch && (mqMatch("(hover: none)") || !mqMatch("(any-pointer: fine)")));
    return (coarse || IS_MOBILE) && sMin <= 820 ? "mobile" : "balanced";
  },
  // Promote balanced → high on a desktop-class GPU (auto tier only).
  _tierFromAdapter(info) {
    if (!this._tierAuto || this._tier !== "balanced") return;
    const s = `${info.vendor} ${info.architecture} ${info.description}`.toLowerCase();
    if (/nvidia|amd|ati|radeon|apple/.test(s) && !/intel|mali|adreno|powervr|swiftshader|llvmpipe|basic render/.test(s)) {
      this._tier = this.stats.tier = this.viewport.tier = "high";
      this._vpDirty = true;
    }
  },

  _armDprQuery() {
    this._dprMq?.removeEventListener("change", this._onDprChange);
    this._dprMq = null;
    if (!window.matchMedia || this._destroyed) return;
    const mq = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    mq.addEventListener("change", this._onDprChange);
    this._dprMq = mq;
  },

  _vpInvalidate(reason) {
    this._vpDirty = true;
    this._kick(reason);
  },

  _setRenderScale(s) {
    if (s === this._renderScale) return;
    this._renderScale = s;
    this._vpInvalidate("render-scale");
  },

  // Recompute dpr/tier/viewport (DOM READS only), then flag layout + redraw.
  _viewportUpdate() {
    this._vpDirty = false;
    const raw = window.devicePixelRatio || 1;
    const L = this._layers && this._layers[this._bandMode ? 2 : 0]; // G5: viewport-sized layer
    let w = 0,
      h = 0;
    if (L) {
      const r = L.canvas.getBoundingClientRect();
      w = r.width;
      h = r.height;
    }
    if (!(w > 0 && h > 0)) {
      w = window.innerWidth || 1;
      h = window.innerHeight || 1;
    }
    const T = VIEWPORT_TIERS[this._tier] || VIEWPORT_TIERS.balanced;
    let eff;
    if (this.dprUser > 0) eff = this.dprUser;
    else {
      const cap = this.maxDpr > 0 ? this.maxDpr : T.cap;
      const budget = this._pixelBudget ?? T.budget;
      const byBudget = budget > 0 && isFinite(budget) ? Math.max(0.5, Math.sqrt(budget / (w * h))) : Infinity;
      eff = Math.min(raw, cap, byBudget);
    }
    const maxDim = this.device?.limits?.maxTextureDimension2D || 8192;
    eff = +Math.min(eff, maxDim / Math.max(w, h)).toFixed(4);
    this.dpr = eff * this._renderScale;
    const vv = window.visualViewport;
    const V = this.viewport;
    V.layoutW = document.documentElement.clientWidth;
    V.layoutH = window.innerHeight;
    V.lvh = this._lvhCanvas ? h : Math.max(window.innerHeight, vv ? vv.height : 0);
    V.visual = vv
      ? { width: vv.width, height: vv.height, scale: vv.scale, offsetLeft: vv.offsetLeft, offsetTop: vv.offsetTop }
      : null;
    V.dpr = raw;
    V.effectiveDpr = eff;
    V.renderScale = this._renderScale;
    V.orientation = screen.orientation?.type || (innerWidth >= innerHeight ? "landscape" : "portrait");
    V.tier = this._tier;
    const S = this.stats;
    S.dpr = raw;
    S.effectiveDpr = eff;
    S.renderScale = this._renderScale;
    S.tier = this._tier;
    S.viewportEpochs++;
    S.layoutEpochs++;
    this._layoutDirty = true; // LAYERS compares sizes; reallocs only on change
    for (const s of this.slabs) s._rectDirty = true;
    this._bgDirty = true;
    this.needsRedraw = true;
  },

  _destroyViewport() {
    this._vpAC?.abort();
    this._dprMq?.removeEventListener("change", this._onDprChange);
    this._dprMq = null;
    this._vpRO?.disconnect();
  },
};
// ==== [/REGION:VIEWPORT] ====

// ==== [REGION:FALLBACK] ====
// Owner: G4. CSS backdrop-filter glass when WebGPU is absent, still pending,
// failed, or lost (plan §2.6, L3/L28). Hosts get class `lg-fallback` +
// `data-lg-fallback="<reason>"` and per-host CSS vars (radius from the slab's
// params, blur from frost, tint); the background is painted by a Canvas2D
// twin of the main canvas using _bgMapping (same fit logic). All fallback
// styles are layout-neutral (no border → no host shift → no drift).
// Option fallback:"none" disables styling (mode still reports "fallback").

const FALLBACK_STYLE_ID = "lg-fallback-style";
const FALLBACK_CSS = `
.lg-fallback{background:var(--lg-fb-bg,rgb(255 255 255/.14))!important;
-webkit-backdrop-filter:blur(var(--lg-fb-blur,16px)) saturate(1.6);backdrop-filter:blur(var(--lg-fb-blur,16px)) saturate(1.6);
box-shadow:inset 0 0 0 1px rgb(255 255 255/.28),inset 0 1px 0 rgb(255 255 255/.35),0 6px 24px rgb(0 0 0/.18)}
.lg-fallback[data-lg-fb-r]{border-radius:var(--lg-fb-radius)}
@supports not ((backdrop-filter:blur(1px)) or (-webkit-backdrop-filter:blur(1px))){.lg-fallback{background:rgb(255 255 255/.32)!important}}
`;
const FB_VARS = ["--lg-fb-bg", "--lg-fb-blur", "--lg-fb-radius"];

const FallbackImpl = {
  _initFallback() {
    this._fbActive = false;
    this._fbReason = null;
    this._fbHosts = new Map(); // host → applied key
    this._fbCanvas = null;
    this._fbCtx = null;
    this._fbKey = "";
    this._fbImg = null;
    this._fbImgSrc = null;
  },

  // reason: "pending" | "no-webgpu" | "no-adapter" | "init-failed" |
  //         "device-lost" | "device-destroyed" | "recovery-failed"
  _fallbackApply(reason) {
    if (this._destroyed) return;
    this._fbReason = reason;
    if (reason !== "pending") this.mode = "fallback";
    if (this._fallbackMode !== "css") return;
    if (!document.getElementById(FALLBACK_STYLE_ID)) {
      const st = document.createElement("style");
      st.id = FALLBACK_STYLE_ID;
      st.textContent = FALLBACK_CSS;
      document.head.appendChild(st);
    }
    this._fbActive = true;
    this._fbKey = "";
    this._fbHosts.clear(); // force re-apply (reason attribute)
    this._kick("fallback");
  },

  _fallbackClear() {
    if (!this._fbActive) return;
    this._fbActive = false;
    this._fbReason = null;
    for (const host of this._fbHosts.keys()) this._fbUnstyle(host);
    this._fbHosts.clear();
    if (this._fbCanvas) this._fbCanvas.style.display = "none";
  },

  // Frame while the GPU path is not live. → animating (video background).
  _fallbackFrame(now) {
    if (!this._fbActive) return false;
    if (this._vpDirty) this._viewportUpdate();
    this._layoutLayers();
    this._fbSyncHosts();
    if (this._fbReason === "pending") return false;
    return this._fbPaintBg(now);
  },

  _fbUnstyle(host) {
    host.classList.remove("lg-fallback");
    host.removeAttribute("data-lg-fallback");
    host.removeAttribute("data-lg-fb-r");
    for (const v of FB_VARS) host.style.removeProperty(v);
  },

  // Style current hosts, unstyle detached ones (reads first, then writes).
  _fbSyncHosts() {
    if (!this._fbActive) return;
    const reason = this._fbReason;
    const want = new Map();
    for (const s of this.slabs) {
      const h = s.host;
      const p = s.current;
      const w = h.offsetWidth || 0,
        hh = h.offsetHeight || 0;
      const legacy = (p.corner || 0) * Math.min(w, hh) * 0.5;
      const r = [p.radiusTL, p.radiusTR, p.radiusBR, p.radiusBL].map((v) => (v >= 0 ? v : legacy));
      const sigma = p.frost >= 0 ? p.frost : (p.blur || 0) * FROST_PER_BLUR;
      const blur = Math.round(Math.max(8, Math.min(40, 3 * sigma + 10)));
      const bg =
        p.tintAmount > 0
          ? `rgb(${Math.round(p.tintR * 255)} ${Math.round(p.tintG * 255)} ${Math.round(p.tintB * 255)} / ${(0.1 + 0.45 * p.tintAmount).toFixed(3)})`
          : `rgb(255 255 255 / ${Math.min(0.35, 0.08 + (p.tint || 0)).toFixed(3)})`;
      const rad = r.map((v) => v.toFixed(1) + "px").join(" ");
      want.set(h, { key: `${reason}|${rad}|${blur}|${bg}`, rad, blur, bg, sized: w > 0 && hh > 0 });
    }
    for (const h of [...this._fbHosts.keys()])
      if (!want.has(h)) {
        this._fbUnstyle(h);
        this._fbHosts.delete(h);
      }
    for (const [h, v] of want) {
      if (this._fbHosts.get(h) === v.key) continue;
      h.classList.add("lg-fallback");
      h.setAttribute("data-lg-fallback", reason);
      h.style.setProperty("--lg-fb-bg", v.bg);
      h.style.setProperty("--lg-fb-blur", v.blur + "px");
      if (v.sized) {
        h.style.setProperty("--lg-fb-radius", v.rad);
        h.setAttribute("data-lg-fb-r", "");
      }
      this._fbHosts.set(h, v.key);
    }
  },

  // Drawable background: the live source, else the pending setBackground arg.
  _fbSource() {
    let el = this.bgSource;
    if (!el) {
      const p = this._pendingBg;
      if (typeof p === "string") {
        if (this._fbImgSrc !== p) {
          this._fbImgSrc = p;
          const img = new Image(); // no crossOrigin: 2D drawImage needs none
          img.onload = () => this._fbImg === img && this._kick("fallback-bg");
          img.src = p;
          this._fbImg = img;
        }
        el = this._fbImg;
      } else el = p;
    }
    if (!el) return null;
    if (el instanceof HTMLVideoElement)
      return el.readyState >= 2
        ? { el, w: el.videoWidth, h: el.videoHeight, ver: el.currentTime, dynamic: !el.paused }
        : null;
    if (el instanceof HTMLImageElement)
      return el.complete && el.naturalWidth ? { el, w: el.naturalWidth, h: el.naturalHeight, ver: el.src } : null;
    if (el.width > 0 && el.height > 0) return { el, w: el.width, h: el.height, ver: `${el.width}x${el.height}` };
    return null;
  },

  _fbPaintBg() {
    const L = this._layers && this._layers[0];
    if (!L) return false;
    let c = this._fbCanvas;
    if (!c) {
      c = document.createElement("canvas");
      c.className = "lg-engine-canvas lg-fallback-canvas";
      c.setAttribute("aria-hidden", "true");
      c.style.cssText = L.canvas.style.cssText;
      L.canvas.after(c);
      this._fbCanvas = c;
      this._fbCtx = c.getContext("2d");
    }
    c.style.display = "";
    if (L.space === "doc") {
      // G5: band-mode bg canvas moves with the band; keep the 2D twin on it.
      c.style.transform = L.canvas.style.transform;
      c.style.height = L.canvas.style.height;
    }
    const w = L.sizeCss.w || innerWidth,
      h = L.sizeCss.h || innerHeight;
    const s = Math.min(this.dpr || 1, 2);
    const bw = Math.max(1, Math.round(w * s)),
      bh = Math.max(1, Math.round(h * s));
    let resized = false;
    if (c.width !== bw || c.height !== bh) {
      c.width = bw;
      c.height = bh;
      resized = true;
    }
    const ctx = this._fbCtx;
    if (!ctx) return false;
    const src = this._fbSource();
    if (!src) {
      if (resized || this._fbKey !== "none") {
        ctx.fillStyle = "#000";
        ctx.fillRect(0, 0, bw, bh);
        this._fbKey = "none";
      }
      return false;
    }
    // _bgMapping needs an aspect even when the GPU never uploaded (G2 field).
    if (!this._bg) this.bgAspect = src.w / src.h;
    let m = null;
    try {
      m = this._bgMapping(L);
    } catch {}
    if (!m || !(m[2] > 0) || !(m[3] > 0)) m = [0, 0, w, h];
    const key = [bw, bh, m[0], m[1], m[2], m[3], src.ver, this._fbRev | 0].join();
    if (key === this._fbKey && !src.dynamic) return false;
    this._fbKey = key;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, bw, bh);
    ctx.setTransform(s, 0, 0, s, 0, 0);
    try {
      ctx.drawImage(src.el, m[0], m[1], m[2], m[3]);
    } catch (e) {
      this._reportError("fallback-background", e);
    }
    return !!src.dynamic;
  },

  _destroyFallback() {
    for (const h of this._fbHosts?.keys() || []) this._fbUnstyle(h);
    this._fbHosts?.clear();
    this._fbActive = false;
    this._fbCanvas?.remove();
    this._fbCanvas = null;
  },
};
// VIEWPORT methods are installed through the FALLBACK mixin entry (keeps
// installMixins untouched; collisions are still reported per name).
for (const name of Object.keys(Object.getOwnPropertyDescriptors(ViewportImpl))) {
  if (name in FallbackImpl) console.error(`LiquidGlass: "${name}" defined in both FALLBACK and VIEWPORT`);
  Object.defineProperty(FallbackImpl, name, Object.getOwnPropertyDescriptor(ViewportImpl, name));
}
// ==== [/REGION:FALLBACK] ====

// ==== [REGION:BGAWARE] ====
// Owner: B1. Background-aware glass (plan §6). Used when a slab has
// `adaptive` > 0 (PARAM_SPEC, 0..1).
//
// Backdrop stats: a tiny compute pass samples a 4x4 grid under every adaptive
// slab from the SAME texture + mapping the renderer uses (_bgView/_bgMapping,
// so addContent() layers count: the composite pyramid is sampled), at the mip
// level whose texel ~ rect/4. It writes {r,g,b,lum} + {minLum,maxLum,chroma}
// per slab into a storage buffer, copied to a ring of 3 MAP_READ staging
// buffers and read with mapAsync (never awaited in the frame path). It only
// runs when a slab moved/resized, the bg mapping or bg/content pixels changed,
// throttled to BGA_MIN_MS; idle = no work, no rAF.
//
// Per slab (slab._lg): raw target luminance T (from the readback), a critically
// damped luminance x, tone "light"|"dark" with hysteresis + debounce and a
// blend factor (fades the effect in). Outputs:
//   host --lg-bg-lum (0..1, damped), host data-lg-tone="light|dark" (= how
//   bright the backdrop is: "light" -> use dark text), slab.backdrop stats,
//   engine "tone" event on every flip, Inst.adapt = (adaptive, x, blend, 0)
//   used by colorOps (WGSL_GLASS) to shift lift/tint/border toward light or
//   dark glass. adaptive = 0 -> shader and DOM are untouched (zero drift).
// CSS fallback / no WebGPU: no-op (hosts keep their default look); the
// capability flag is capabilities.bgAware.

const BGA_MIN_MS = 80; // min gap between backdrop samples
const BGA_MAX = 256; // adaptive slabs sampled per pass
const BGA_OMEGA = 12; // critical damping rate (1/s): ~0.4 s to settle
const BGA_TO_LIGHT = 0.58; // hysteresis band on the raw mean luminance
const BGA_TO_DARK = 0.46;
const BGA_DEBOUNCE = 90; // ms a candidate tone must persist

const WGSL_BGA = `
struct BP {
  map  : vec4<f32>, // bg origin xy, size xy (layer CSS px)
  info : vec4<f32>, // texels w, h, mip count, repeat (0 clamp 1 mirror 2 repeat)
};
@group(0) @binding(0) var<uniform> P : BP;
@group(0) @binding(1) var smp : sampler;
@group(0) @binding(2) var tex : texture_2d<f32>;
@group(0) @binding(3) var<storage, read> rects : array<vec4<f32>>;
@group(0) @binding(4) var<storage, read_write> outp : array<vec4<f32>>;
var<workgroup> acc : array<vec4<f32>, 16>;
const LUMA = vec3<f32>(0.2126, 0.7152, 0.0722);
@compute @workgroup_size(16)
fn main(@builtin(workgroup_id) wg : vec3<u32>, @builtin(local_invocation_index) li : u32) {
  let r = rects[wg.x];
  let g = vec2<f32>(f32(li & 3u), f32(li >> 2u));
  let pc = r.xy + ((g + 0.5) / 4.0 - 0.5) * r.zw * 0.9;
  var uv = (pc - P.map.xy) / max(P.map.zw, vec2<f32>(1e-3));
  if (P.info.w > 1.5) { uv = fract(uv); }
  else if (P.info.w > 0.5) { uv = 1.0 - abs(uv - 2.0 * floor(uv * 0.5) - 1.0); }
  let texPer = max(P.info.x / max(P.map.z, 1e-3), P.info.y / max(P.map.w, 1e-3));
  let lod = clamp(log2(max(max(r.z, r.w) * 0.25 * texPer, 1.0)), 0.0, max(P.info.z - 1.0, 0.0));
  let c = textureSampleLevel(tex, smp, uv, lod).rgb;
  acc[li] = vec4<f32>(c, dot(c, LUMA));
  workgroupBarrier();
  if (li == 0u) {
    var s = vec4<f32>(0.0);
    var lo = 1e3;
    var hi = -1e3;
    for (var i = 0u; i < 16u; i++) {
      s += acc[i];
      lo = min(lo, acc[i].w);
      hi = max(hi, acc[i].w);
    }
    s = s / 16.0;
    outp[wg.x * 2u] = s;
    outp[wg.x * 2u + 1u] = vec4<f32>(lo, hi, max(s.x, max(s.y, s.z)) - min(s.x, min(s.y, s.z)), 0.0);
  }
}
`;

const BgAwareImpl = {
  // Called from _frame() after _render(). Returns true while a transition
  // is still animating (keeps the on-demand loop alive).
  _bgAwareFrame(now, dt) {
    let st = this._bga;
    // any adaptive slab? (cheap scan; nothing else runs when none)
    let list = null;
    for (const s of this.slabs) {
      if (s.current.adaptive > 0 && s._visible && s.geom) (list || (list = [])).push(s);
    }
    if (!st) {
      if (!list) return false;
      st = this._bga = {
        device: null, pipe: null, bgl: null, samp: null, ubuf: null, rbuf: null, obuf: null,
        ring: [], busy: 0, sig: "", pending: false, last: -1e9, timer: 0, styled: new Set(),
        u: new Float32Array(8), rects: new Float32Array(BGA_MAX * 4), gen: 0, bindKey: null, bind: null,
      };
    }
    let animating = false;
    // release slabs that stopped being adaptive / were detached
    if (st.styled.size) {
      for (const s of st.styled) {
        if (!(s.current.adaptive > 0) || !this.slabs.includes(s)) {
          st.styled.delete(s);
          this._bgaClear(s);
          this.needsRedraw = true;
        }
      }
    }
    if (!list) return false;
    if (this._gpuReady && this.device && this.stats.backend === "webgpu") {
      if (this.stats.draws > 0 && this.bgReady && this._bgView) {
        st.tries = 0;
        this._bgaMaybeSample(st, list, now);
      } else if (!this.bgReady) {
        // Background pending: no polling. The upload path calls _dirty(),
        // whose frame re-enters here (idle = 0 rAF / 0 timers meanwhile).
        st.pending = true;
      } else if ((st.tries = (st.tries | 0) + 1) <= 6) {
        this._bgaRetry(st, 100 << st.tries); // bg ready but not drawn yet: bounded backoff
      }
    }
    // advance damped states
    const d = Math.min(Math.max(dt || 0, 0), 0.1); // dt is seconds
    for (const s of list) {
      const L = s._lg;
      if (!L) continue;
      if (this._bgaStep(s, L, d, now)) animating = true;
    }
    if (animating) this.needsRedraw = true;
    return animating;
  },

  _bgaClear(s) {
    const L = s._lg;
    s._lg = null;
    s.backdrop = null;
    if (L && s.host) {
      s.host.style.removeProperty("--lg-bg-lum");
      s.host.removeAttribute("data-lg-tone");
    }
  },

  // Critically damped luminance + blend; tone hysteresis (on the raw target).
  _bgaStep(s, L, d, now) {
    const w = BGA_OMEGA;
    const e = Math.exp(-w * d);
    const dx = L.x - L.T;
    const t1 = L.v + w * dx;
    L.x = L.T + (dx + t1 * d) * e;
    L.v = (L.v - w * t1 * d) * e;
    const db = L.b - 1;
    const u1 = L.bv + w * db;
    L.b = 1 + (db + u1 * d) * e;
    L.bv = (L.bv - w * u1 * d) * e;
    const moving = Math.abs(L.x - L.T) > 0.002 || Math.abs(L.v) > 0.01 || Math.abs(L.b - 1) > 0.002 || Math.abs(L.bv) > 0.01;
    if (!moving) (L.x = L.T), (L.v = 0), (L.b = 1), (L.bv = 0);
    // hysteresis + debounce on the raw mean luminance
    const want = L.tone === "light" ? (L.T < BGA_TO_DARK ? "dark" : "light") : L.tone === "dark" ? (L.T > BGA_TO_LIGHT ? "light" : "dark") : L.T > 0.5 ? "light" : "dark";
    if (want !== L.tone) {
      if (L.cand !== want) (L.cand = want), (L.candT = now);
      if (now - L.candT >= BGA_DEBOUNCE || !L.tone) this._bgaSetTone(s, L, want);
    } else L.cand = null;
    const q = Math.round(L.x * 1000) / 1000;
    if (q !== L.lumOut) {
      L.lumOut = q;
      s.host.style.setProperty("--lg-bg-lum", String(q));
    }
    // a pending debounce must still get a frame to fire
    return moving || !!L.cand;
  },

  _bgaSetTone(s, L, tone) {
    const first = !L.tone;
    L.tone = tone;
    L.cand = null;
    s.host.setAttribute("data-lg-tone", tone);
    if (s.backdrop) s.backdrop.tone = tone;
    this._emit("tone", { slab: s, host: s.host, tone, lum: L.T, first, backdrop: s.backdrop });
  },

  _bgaMaybeSample(st, list, now) {
    const L0 = this._layers[0];
    const map = this._bgMapping(L0);
    const sx = window.scrollX || 0, sy = window.scrollY || 0;
    let sig = `${this.stats.bgMipBuilds}|${this.stats.contentComposites | 0}|${this.stats.contentUploads | 0}|${this._bg ? this._bg.version : 0}|${L0.originCss.x}|${L0.originCss.y}|${map[0].toFixed(1)}|${map[1].toFixed(1)}|${map[2].toFixed(1)}|${map[3].toFixed(1)}|${sx}|${sy}`;
    const n = Math.min(list.length, BGA_MAX);
    for (let i = 0; i < n; i++) {
      const s = list[i], g = s.geom, c = s.scale ?? 1;
      sig += `|${g.x | 0},${g.y | 0},${(g.w * c) | 0},${(g.h * c) | 0}`;
    }
    if (sig === st.sig && !st.pending) return;
    if (st.busy >= 3) return void (st.pending = true); // reads in flight: retried on completion
    const wait = BGA_MIN_MS - (now - st.last);
    if (wait > 0) return void this._bgaRetry(st, wait + 2);
    if (!this._bgaEnsure(st)) return;
    const view = this._bgView;
    const t0 = performance.now();
    const dev = this.device;
    const R = st.rects;
    for (let i = 0; i < n; i++) {
      const s = list[i], g = s.geom, c = s.scale ?? 1;
      R[i * 4] = g.x + g.w * 0.5 - L0.originCss.x;
      R[i * 4 + 1] = g.y + g.h * 0.5 - L0.originCss.y;
      R[i * 4 + 2] = g.w * c;
      R[i * 4 + 3] = g.h * c;
    }
    const u = st.u;
    u[0] = map[0]; u[1] = map[1]; u[2] = map[2]; u[3] = map[3];
    u[4] = this._bgTexW; u[5] = this._bgTexH; u[6] = Math.max(1, this._bgMipCount); u[7] = map[4];
    dev.queue.writeBuffer(st.ubuf, 0, u);
    dev.queue.writeBuffer(st.rbuf, 0, R, 0, n * 4);
    if (st.bindKey !== view) {
      st.bindKey = view;
      st.bind = dev.createBindGroup({
        layout: st.bgl,
        entries: [
          { binding: 0, resource: { buffer: st.ubuf } },
          { binding: 1, resource: st.samp },
          { binding: 2, resource: view },
          { binding: 3, resource: { buffer: st.rbuf } },
          { binding: 4, resource: { buffer: st.obuf } },
        ],
      });
    }
    const slot = st.ring.find((r) => !r.busy);
    if (!slot) return void (st.pending = true); // all slots mapping (stale gen): retried on completion
    slot.busy = true;
    st.busy++;
    const enc = dev.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(st.pipe);
    pass.setBindGroup(0, st.bind);
    pass.dispatchWorkgroups(n);
    pass.end();
    enc.copyBufferToBuffer(st.obuf, 0, slot.buf, 0, n * 32);
    dev.queue.submit([enc.finish()]);
    st.sig = sig;
    st.pending = false;
    st.last = now;
    const slabs = list.slice(0, n);
    const gen = st.gen;
    this.stats.bgAwareRuns = (this.stats.bgAwareRuns | 0) + 1;
    this.stats.bgAwareCpuMs = performance.now() - t0;
    // Generation-tagged: after a device change _bgaEnsure resets busy and the
    // ring, so a stale read (resolve or rejection) must not touch the counter.
    const free = () => {
      if (gen !== st.gen) return;
      slot.busy = false;
      st.busy = Math.max(0, st.busy - 1);
    };
    slot.buf.mapAsync(GPUMapMode.READ, 0, n * 32).then(
      () => {
        if (gen !== st.gen || this._destroyed) return free();
        if (slot.buf.mapState !== "mapped") return free();
        const a = new Float32Array(slot.buf.getMappedRange(0, n * 32).slice(0));
        slot.buf.unmap();
        free();
        this._bgaApply(st, slabs, a);
        if (st.pending) this._kick("bgaware");
      },
      free,
    );
  },

  // One timer (no rAF while waiting) that re-kicks a frame to retry sampling.
  _bgaRetry(st, ms) {
    st.pending = true;
    if (st.timer) return;
    st.timer = setTimeout(() => {
      st.timer = 0;
      this._kick("bgaware");
    }, ms);
  },

  _bgaApply(st, slabs, a) {
    const t = performance.now();
    let any = false;
    for (let i = 0; i < slabs.length; i++) {
      const s = slabs[i];
      if (!this.slabs.includes(s) || !(s.current.adaptive > 0)) continue;
      const o = i * 8;
      const lum = a[o + 3];
      if (!Number.isFinite(lum)) continue;
      let L = s._lg;
      if (!L) {
        L = s._lg = { T: lum, x: lum, v: 0, b: 0, bv: 0, tone: null, cand: null, candT: 0, lumOut: -1 };
        st.styled.add(s);
      }
      L.T = lum;
      s.backdrop = {
        lum, r: a[o], g: a[o + 1], b: a[o + 2], minLum: a[o + 4], maxLum: a[o + 5], chroma: a[o + 6],
        tone: L.tone, time: t,
      };
      any = true;
    }
    if (any) this._kick("bgaware"); // starts the damping/transition frames
  },

  _bgaEnsure(st) {
    const dev = this.device;
    if (st.device === dev && st.pipe) return true;
    try {
      st.gen++;
      st.device = dev;
      const mod = dev.createShaderModule({ code: WGSL_BGA });
      st.bgl = dev.createBindGroupLayout({
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
          { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        ],
      });
      st.pipe = dev.createComputePipeline({
        layout: dev.createPipelineLayout({ bindGroupLayouts: [st.bgl] }),
        compute: { module: mod, entryPoint: "main" },
      });
      st.samp = dev.createSampler({ magFilter: "linear", minFilter: "linear", mipmapFilter: "linear" });
      st.ubuf = dev.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      st.rbuf = dev.createBuffer({ size: BGA_MAX * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      st.obuf = dev.createBuffer({ size: BGA_MAX * 32, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
      st.ring = [0, 1, 2].map(() => ({
        busy: false,
        buf: dev.createBuffer({ size: BGA_MAX * 32, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }),
      }));
      st.busy = 0;
      st.bindKey = st.bind = null;
      st.sig = "";
      return true;
    } catch (e) {
      st.pipe = null;
      this._reportError("bgaware", e);
      st.last = performance.now() + 5000; // back off
      return false;
    }
  },

  _destroyBgAware() {
    const st = this._bga;
    if (!st) return;
    st.gen++;
    if (st.timer) clearTimeout(st.timer);
    for (const s of st.styled) this._bgaClear(s);
    st.styled.clear();
    this._bga = null; // GPU buffers die with the device
  },
};
// ==== [/REGION:BGAWARE] ====

// ==== [REGION:API] ====
// Owner: G3 (attach/detach/update/group bodies) + G4 (constructor option
// parsing). Public facade, mixin install, globals.

class LiquidGlass {
  constructor(opts = {}) {
    const {
      container = document.body,
      background,
      zIndex = 0,
      pixelRatio, // override device DPR; pass 1 for max speed on Retina
      maxPixelRatio, // DPR cap; default = tier cap (mobile 1.5, else 2)
      pixelBudget, // device px per layer; default = tier budget; Infinity = off
      tier, // "auto" | "mobile" | "balanced" | "high" (alias: quality)
      quality,
      fpsWarn = 24, // warn if drawn frames avg slower than 1000/fpsWarn ms (0 = off)
      frameBudget = 12, // ms engine cost per frame before renderScale steps down
      adaptiveResolution, // default true
      adaptive, // F3: DEPRECATED alias of adaptiveResolution (clashes with the per-slab `adaptive` param); warns once
      fallback = "css", // "css" | "none": CSS glass when WebGPU is unavailable
      reducedMotion = "auto", // "auto" | true | false
      backgroundScroll = false, // bg fills width at its aspect + pans with scroll
      debug,
    } = opts;
    this.container = container;
    this.slabs = [];
    this._byElement = new WeakMap();
    this._groups = new Set();
    this.dprUser = pixelRatio;
    this.maxDpr = maxPixelRatio;
    this._pixelBudget = pixelBudget;
    this._tierOpt = tier || quality || "auto";
    this._bgScroll = backgroundScroll;
    // F5: touch/pen press hold before `active` (ms); 0 = instant press
    this._touchPressMs = Number.isFinite(+opts.touchPressDelay) && +opts.touchPressDelay >= 0 ? +opts.touchPressDelay : 100;
    this._fpsWarnMs = fpsWarn > 0 ? 1000 / fpsWarn : 0;
    this._frameBudgetMs = frameBudget;
    if (adaptiveResolution === undefined && typeof adaptive === "boolean" && !LiquidGlass._warnedAdaptiveAlias) {
      LiquidGlass._warnedAdaptiveAlias = true; // F3: warn once per page
      console.warn("[glass] engine option `adaptive` is deprecated; use `adaptiveResolution` (per-slab `adaptive` is background-aware glass).");
    }
    this._adaptiveRes = adaptiveResolution ?? (typeof adaptive === "boolean" ? adaptive : true);
    this._fallbackMode = fallback === "none" ? "none" : "css";
    this._fixedBackdrop = opts.fixedBackdrop === "dom" ? "dom" : "bg"; // F3: default backdrop for position:fixed hosts
    this._domRefraction = opts.domRefraction === true && canLens(); // bend live DOM behind backdrop:"dom" slabs
    this._bgProgressive = opts.progressiveMips === true; // F3 option; F4: default off (one-shot build measured faster, T2)
    this._reducedMotionOpt = reducedMotion;
    this._initDebug(debug);

    this._initScheduler(); // + _initViewport, _initFallback
    this._initBackground(background, opts);
    this._initRenderer();
    this._initLayers({ container, zIndex, scrollSync: opts.scrollSync, overlayZ: opts.overlayZ }); // G5: scrollSync "auto"|"fixed"
    this._decorateLayers(); // aria-hidden + lvh sizing (VIEWPORT)
    this._initTracking();
    if (this.supported) this._fallbackApply("pending"); // CSS glass until the 1st GPU frame

    this._resize();
    this._kick("init");
    this._init();
  }

  attach(element, options = {}) {
    // Attaching an already-attached host returns its slab (options merged).
    const existing = this._byElement.get(element);
    if (existing && this.slabs.includes(existing)) {
      if (Object.keys(options).length) existing.update(options);
      return existing;
    }
    // Unlimited attached slabs (M3); the renderer culls to the visible set.
    // Soft cap: engine.maxSlabs (default 4096) refuses with a warning.
    const cap = this.maxSlabs || 4096;
    if (this.slabs.length >= cap) {
      console.warn(`LiquidGlass: maxSlabs (${cap}) reached; attach refused.`);
      return null;
    }
    if (!element || element.nodeType !== 1) {
      console.warn("LiquidGlass: attach() needs an Element.", element);
      return null;
    }
    const slab = new Slab(element, options, this);
    this.slabs.push(slab);
    this._trackSlab(slab);
    this._dirty();
    return slab;
  }

  detach(slab) {
    if (!slab) return;
    const had = this.slabs.includes(slab);
    this.slabs = this.slabs.filter((s) => s !== slab);
    if (had) {
      this._untrackSlab(slab);
      slab._dispose();
    }
    this._dirty();
  }

  update(slab, opts) {
    slab.update(opts);
    this._dirty();
  }

  button({
    text = "",
    parent = document.body,
    onClick,
    shape = "pill",
    className = "",
    ...opts
  } = {}) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = text;
    if (className) btn.className = className;
    if (onClick) btn.addEventListener("click", onClick);
    parent.appendChild(btn);
    const slab = this.attach(btn, { shape, ...opts });
    return { element: btn, slab };
  }

  // content: Node | string | array of those (text is inserted as textContent,
  // safe). html: TRUSTED markup only (innerHTML; never pass user input).
  card({
    content = null,
    html = "",
    parent = document.body,
    shape = "card",
    className = "",
    ...opts
  } = {}) {
    const el = document.createElement("div");
    el.tabIndex = 0;
    if (className) el.className = className;
    if (content != null) {
      const parts = Array.isArray(content) ? content : [content];
      for (const p of parts) el.append(p instanceof Node ? p : String(p));
    } else if (html) el.innerHTML = html; // trusted markup only
    parent.appendChild(el);
    const slab = this.attach(el, { shape, ...opts });
    return { element: el, slab };
  }

  // Arrow-key focus navigation. Returns { elements, destroy() }.
  group(elements, { axis = "horizontal", loop = true } = {}) {
    const ac = new AbortController();
    const added = []; // tabindex we set (removed again on destroy)
    elements.forEach((el, i) => {
      if (!el.hasAttribute("tabindex")) {
        el.tabIndex = 0;
        added.push(el);
      }
      el.addEventListener(
        "keydown",
        (e) => {
          const fwd = axis === "horizontal" ? "ArrowRight" : "ArrowDown";
          const bwd = axis === "horizontal" ? "ArrowLeft" : "ArrowUp";
          const dir = e.key === fwd ? 1 : e.key === bwd ? -1 : 0;
          const edge = e.key === "Home" ? 0 : e.key === "End" ? elements.length - 1 : -1;
          if (!dir && edge < 0) return;
          e.preventDefault();
          if (edge >= 0) return elements[edge].focus();
          let next = i + dir;
          if (loop) next = (next + elements.length) % elements.length;
          else next = Math.max(0, Math.min(elements.length - 1, next));
          elements[next].focus();
        },
        { signal: ac.signal },
      );
    });
    const handle = {
      elements,
      destroy: () => {
        ac.abort();
        for (const el of added) el.removeAttribute("tabindex");
        this._groups.delete(handle);
      },
    };
    this._groups.add(handle);
    return handle;
  }

  // Last rendered instance rects in viewport CSS px (CONTRACT §6).
  getInstanceRects() {
    const d = this._drawn;
    if (!d) return [];
    const out = [];
    for (let i = 0; i < d.count; i++) {
      const o = i * INST_FLOATS;
      const w = d.inst[o + 2];
      const h = d.inst[o + 3];
      const left = d.inst[o + 0] - w / 2 + d.origin.x;
      const top = d.inst[o + 1] - h / 2 + d.origin.y;
      const slab = d.slabs[i];
      out.push({
        host: slab.host,
        slab,
        x: left,
        y: top,
        left,
        top,
        right: left + w,
        bottom: top + h,
        width: w,
        height: h,
      });
    }
    return out;
  }

  destroy() {
    if (this._destroyed) return;
    this._destroyed = true; // first: async background/device callbacks bail
    for (const s of [...this.slabs]) this.detach(s);
    for (const g of [...this._groups]) g.destroy();
    this._destroyTracking();
    this._destroyBackground();
    this._destroyScheduler(); // cancels rAF, destroys the device
    this._destroyLayers();
    this._drawn = null;
  }

  _dirty() {
    this.needsRedraw = true;
    this._kick("dirty");
  }
}

// Install region mixins on the prototype; report name collisions loudly.
function installMixins(cls, mixins) {
  const P = cls.prototype;
  const owner = Object.create(null);
  for (const name of Object.getOwnPropertyNames(P)) owner[name] = "API";
  for (const [label, m] of mixins) {
    const desc = Object.getOwnPropertyDescriptors(m);
    for (const name of Object.keys(desc)) {
      if (owner[name])
        console.error(`LiquidGlass: "${name}" defined in both ${owner[name]} and ${label}`);
      owner[name] = label;
      desc[name].enumerable = false;
    }
    Object.defineProperties(P, desc);
  }
}
installMixins(LiquidGlass, [
  ["SLAB", SlabTrackingImpl],
  ["BACKGROUND", BackgroundImpl],
  ["RENDERER", RendererImpl],
  ["LAYERS", LayersImpl],
  ["SCHEDULER", SchedulerImpl],
  ["FALLBACK", FallbackImpl],
  ["BGAWARE", BgAwareImpl],
]);

// Contract constants for components / testers.
LiquidGlass.INST_FLOATS = INST_FLOATS;
LiquidGlass.INST = INST;
LiquidGlass.MAX_SLABS = MAX_SLABS;
LiquidGlass.PARAM_SPEC = PARAM_SPEC;
LiquidGlass.SHAPE_DEFAULTS = SHAPE_DEFAULTS;
LiquidGlass.parseColor = parseColor;

const SHAPES = Object.keys(SHAPE_DEFAULTS);
// All visual params (the legacy 10 first, in their original order).
const PARAMS = [
  ...Object.keys(DEFAULT_PARAMS),
  ...PARAM_KEYS.filter((k) => !(k in DEFAULT_PARAMS)),
];

// Expose globally so a classic <script src="glass-engine.js"></script> works.
if (typeof window !== "undefined") {
  window.LiquidGlass = LiquidGlass;
  window.LiquidGlassShapes = SHAPES;
  window.LiquidGlassParams = PARAMS;
}
// ==== [/REGION:API] ====
})();
