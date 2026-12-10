// glass-components.js: component layer on top of glass-engine.js (window.LiquidGlass).
//
//   const glass = new LiquidGlass({ background, backgroundScroll: true });
//   const ui = LiquidGlassUI(glass, { accent: "#0a84ff" });
//   ui.mount();                       // scans [data-glass], keeps watching (MutationObserver)
//   const tabs = ui.tabs(el, opts);   // or programmatic factories
//
// Every factory returns a controller:
//   { el, type, surfaces, slabs, set(...), get(), on(evt, fn) -> off, relayout(), destroy() }
// and fires DOM CustomEvents "lg:<evt>" (bubbling) next to controller events.
//
// Components (plan §3): button, badge, card, toggle, slider, tabs/segmented,
// navbar/tabbar, sheet/modal, popover/menu, field/search, glass (generic panel).
//
// FEATURE DETECTION: the engine is being rewritten in parallel, so everything
// newer than the original API is optional:
//   - slab.setState / animateTo / setGeometry / track, engine.on("layout"),
//     engine.getInstanceRects, engine.capabilities, maxSlabs, LiquidGlassParams
//     (frost, tintColor/tintAmount, radius ...), overlay layers.
// Missing pieces fall back to attach/update/detach plus our own DOM motion
// (translate/width/height/scale properties, never `transform`, which the
// legacy engine owns) and a `kick` that asks the engine to re-measure.
// When the engine has fewer slabs than the page wants, surfaces beyond the
// budget (or overlay surfaces without an overlay layer) render as CSS glass
// (backdrop-filter) instead of being silently evicted.
(function () {
  "use strict";
  if (typeof window === "undefined") return;

  // ---------------------------------------------------------------- env ----
  const mq = (q) =>
    window.matchMedia ? window.matchMedia(q) : { matches: false, addEventListener() {}, removeEventListener() {} };
  const REDUCED = mq("(prefers-reduced-motion: reduce)");
  const CAN_HOVER = mq("(hover: hover) and (pointer: fine)");
  // Declarative breakpoints for data-glass-sm / -md / -lg (plan-responsive §B4).
  const BREAKPOINTS = {
    sm: "(max-width: 639.98px)",
    md: "(min-width: 640px) and (max-width: 1023.98px)",
    lg: "(min-width: 1024px)",
  };
  const BOUNCY = "cubic-bezier(0.34, 1.56, 0.64, 1)";
  const CALM = "cubic-bezier(0.2, 0.8, 0.2, 1)";

  // ----------------------------------------------------------- materials ----
  // New-engine params (frost px, saturation, specular, tintColor/Amount) and
  // legacy params (blur, tint, refract, curve, dispersion, border, shadow) side
  // by side. Surface.engineOpts() drops whichever the engine doesn't speak.
  const MATERIALS = {
    regular: {
      frost: 1.8, blur: 0.18, refract: 1.75, curve: 6, dispersion: 1.28, border: 0.32, tint: 0.07,
      saturation: 1.5, specular: 0.4, shadow: { dark: 0.22, spread: 0.6, thick: 3.5 },
    },
    clear: {
      frost: 0.22, blur: 0.02, refract: 2.75, curve: 5, dispersion: 2.24, border: 0.36, tint: 0.02,
      saturation: 1.15, specular: 0.55, shadow: { dark: 0.14, spread: 0.5, thick: 4 },
    },
    thin: {
      frost: 0.9, blur: 0.09, refract: 1.38, curve: 7, dispersion: 0.96, border: 0.26, tint: 0.05,
      saturation: 1.35, specular: 0.3, shadow: { dark: 0.12, spread: 0.4, thick: 4.5 },
    },
    thick: {
      frost: 3.9, blur: 0.39, refract: 1.25, curve: 8, dispersion: 0.96, border: 0.34, tint: 0.12,
      saturation: 1.8, specular: 0.35, shadow: { dark: 0.3, spread: 0.8, thick: 3 },
    },
    prominent: {
      frost: 1.5, blur: 0.15, refract: 2, curve: 6, dispersion: 1.28, border: 0.4, tint: 0.04,
      saturation: 1.6, specular: 0.5, tintAmount: 0.38, shadow: { dark: 0.26, spread: 0.6, thick: 3.5 },
    },
  };
  // Keys the legacy engine reads (everything else is ignored by it).
  const LEGACY_KEYS = ["corner", "refract", "curve", "blur", "dispersion", "border", "tint", "shadow"];

  // -------------------------------------------------------------- utils ----
  const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
  const isObj = (o) => o && typeof o === "object" && !Array.isArray(o);
  function merge(...objs) {
    const out = {};
    for (const o of objs) {
      if (!o) continue;
      for (const k of Object.keys(o)) {
        const v = o[k];
        if (v === undefined) continue;
        out[k] = isObj(v) && isObj(out[k]) ? { ...out[k], ...v } : isObj(v) ? { ...v } : v;
      }
    }
    return out;
  }
  // "material:thin; frost:12; shadow.dark:0.3; tintColor:#f00" -> object
  function parseKV(str) {
    const o = {};
    if (!str) return o;
    for (const part of String(str).split(";")) {
      const i = part.indexOf(":");
      if (i < 0) continue;
      const k = part.slice(0, i).trim(), raw = part.slice(i + 1).trim();
      if (!k) continue;
      let v = raw === "" ? undefined : isFinite(+raw) ? +raw : raw === "true" ? true : raw === "false" ? false : raw === "null" ? null : raw;
      if (k.includes(".")) {
        const [a, b] = k.split(".");
        (o[a] = isObj(o[a]) ? o[a] : {})[b] = v;
      } else o[k] = v;
    }
    return o;
  }
  function docOrder(a, b) {
    if (a === b) return 0;
    return a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
  }
  function hasFixedAncestor(el) {
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      const p = getComputedStyle(n).position;
      if (p === "fixed" || p === "sticky") return true;
    }
    return false;
  }
  function cssRadiusPx(el, w, h) {
    const r = getComputedStyle(el).borderTopLeftRadius || "0";
    const v = parseFloat(r) || 0;
    if (r.endsWith("%")) return (v / 100) * Math.min(w, h);
    return v;
  }
  function uid(p) {
    uid.n = (uid.n || 0) + 1;
    return `${p}-${uid.n}`;
  }
  const r2 = (x) => Math.round(x * 100) / 100;

  // ------------------------------------------------------------- motion ----
  // One shared rAF loop for DOM-driven geometry; it stops when every mover has
  // settled (zero idle work). Springs are dt-based (critically damped-ish).
  // If the engine emits "beforeframe" (before it measures/renders), springs
  // step INSIDE the engine's frame: DOM writes and glass land in the same
  // frame (zero lag). Otherwise our own rAF (runs after the engine's: <= 1
  // frame lag, documented in G6.md).
  const Loop = (() => {
    const active = new Set();
    let raf = 0, last = 0, hooked = null, hookSeen = false;
    function frame(now) {
      raf = 0;
      if (!active.size) { last = 0; return; }
      const dt = Math.min(0.05, last ? (now - last) / 1000 : 1 / 60);
      last = now;
      for (const m of [...active]) {
        if (!m._step(dt)) {
          active.delete(m);
          m._settled();
        }
      }
      if (active.size) schedule();
      else last = 0;
    }
    function schedule() {
      // a destroyed engine never fires beforeframe again: fall back to rAF
      if (hooked && hooked._destroyed) { hooked = null; hookSeen = false; }
      if (hookSeen && hooked) {
        try { (hooked.kick ? hooked.kick() : hooked._kick && hooked._kick("lg-ui")); } catch (e) {}
      }
      // own rAF as a backstop: if the engine does not run a frame (device
      // still starting, a freshly created engine after Glass off -> on), the
      // springs still step; beforeframe cancels it when the engine does run
      if (!raf) raf = requestAnimationFrame(frame);
    }
    return {
      // The loop is module-level (the script loads once per page), so a new
      // engine (Glass view off -> on) must replace the old one: keeping the
      // destroyed engine meant schedule() kicked a dead engine and no mover
      // stepped again (no lens, no slide motion until a hard reload).
      hook(engine) {
        if (hooked === engine || typeof engine.on !== "function") return;
        hooked = engine;
        hookSeen = false;
        try {
          engine.on("beforeframe", (d) => {
            if (hooked !== engine) return;
            hookSeen = true;
            if (raf) { cancelAnimationFrame(raf); raf = 0; }
            frame((d && d.now) || performance.now());
          });
        } catch (e) {}
      },
      get synced() { return hookSeen; },
      wake(m) {
        active.add(m);
        schedule();
      },
      has: (m) => active.has(m),
      get size() { return active.size; },
    };
  })();

  // Props: x, y (translate), w, h (size), s (scale), o (opacity). Writes the
  // individual CSS properties (translate/scale) so it composes with any
  // engine-owned `transform`.
  class Mover {
    constructor(el, surface) {
      this.el = el;
      this.surface = surface || null;
      this.p = {};
      this.onStep = null;
      this.onSettle = null;
    }
    get(n, d = 0) { return this.p[n] ? this.p[n].x : d; }
    target(n, d = 0) { return this.p[n] ? this.p[n].t : d; }
    moving() { return Loop.has(this); }
    set(vals) {
      for (const [n, x] of Object.entries(vals)) {
        const q = this.p[n] || (this.p[n] = { x, t: x, v: 0 });
        q.x = q.t = x;
        q.v = 0;
      }
      if (["x", "y", "w", "h"].some((n) => n in vals)) this._engineGo(true);
      this._write();
      this.onStep && this.onStep(this);
      this.surface && this.surface.kick(true);
    }
    // Engine-driven (G3 animateTo/setGeometry): the engine springs the glass
    // AND writes the host translate/scale in the same tick (zero drift). Our
    // own springs still run for look params / dependent DOM (fill) but never
    // write host geometry.
    _eslab() {
      const sf = this.surface;
      return sf && sf.mode === "engine" && sf.slab && sf.ui._canDrive(sf.slab) ? sf.slab : null;
    }
    _rect(useTargets) {
      const g = (n, d) => (this.p[n] ? (useTargets ? this.p[n].t : this.p[n].x) : d);
      const el = this.el, op = el.offsetParent || el.parentElement;
      const pr = op.getBoundingClientRect();
      const w0 = g("w", el.offsetWidth), h0 = g("h", el.offsetHeight);
      const k = this.liquidScale ? this.liquidScale(useTargets) : 1;
      const x = pr.left + op.clientLeft + el.offsetLeft + g("x", 0), y = pr.top + op.clientTop + el.offsetTop + g("y", 0);
      let w = w0 * k, h = h0 * k;
      // liquidRound (tabs refractContent): while ACTIVE the pill becomes a
      // short bubble (width = round x height) centred on the pill's centre
      if (this.liquidRound && this.p.a) {
        const a = clamp(useTargets ? this.p.a.t : this.p.a.x, 0, 1);
        w += (h * this.liquidRound - w) * a;
      }
      // liquidGrowY: extra vertical growth while ACTIVE (bubble taller than bar)
      if (this.liquidGrowY && this.liquidGrowY !== 1 && this.p.a) {
        const a = clamp(useTargets ? this.p.a.t : this.p.a.x, 0, 1);
        h *= 1 + (this.liquidGrowY - 1) * a;
      }
      let rx = x + (w0 - w) / 2;
      // liquidEndOverhang (fraction of bar height): at the first / last tab the
      // lensed bubble moves outward until it passes the bar end by this much, so
      // the bar's own end sits inside the lens. Ramps in over the last 35% of a
      // pill width, scales with the lens amount (resting pill does not move).
      let oh = 0;
      if (this.liquidEndOverhang > 0 && this.p.a) {
        const a = clamp(useTargets ? this.p.a.t : this.p.a.x, 0, 1);
        const tabs = op.querySelectorAll('[role="tab"]');
        if (a > 0 && tabs.length) {
          const full = this.liquidEndOverhang * op.clientHeight;
          const first = tabs[0], last = tabs[tabs.length - 1], px = el.offsetLeft + g("x", 0);
          const near = (d) => { const t = clamp(1 - d / (0.35 * w0 || 1), 0, 1); return t * t * (3 - 2 * t); };
          const grow = (w - w0) / 2; // how far each side already extends past the pill
          const dl = Math.max(0, first.offsetLeft - grow + full);
          const dr = Math.max(0, op.clientWidth - (last.offsetLeft + last.offsetWidth) - grow + full);
          rx += (near(last.offsetLeft + last.offsetWidth - (px + w0)) * dr - near(px - first.offsetLeft) * dl) * a;
          oh = full * a;
        }
      }
      // liquidClampX (0..1): keep the bubble's sides inside the bar (shift,
      // don't shrink) so at the bar ends its rim does not sit outside the bent
      // bar edge as a second outline
      if (this.liquidClampX > 0) {
        const L = pr.left + op.clientLeft - oh, R = pr.left + op.clientLeft + op.clientWidth + oh;
        const sh = w >= R - L ? (L + R) / 2 - (rx + w / 2) : rx < L ? L - rx : rx + w > R ? R - (rx + w) : 0;
        rx += sh * Math.min(1, this.liquidClampX);
      }
      return { x: rx, y: y + (h0 - h) / 2, w, h };
    }
    _engineGo(instant, spring) {
      const sl = this._eslab();
      if (!sl) return false;
      try {
        if (!this._driving) { this.el.style.translate = ""; this.el.style.scale = ""; }
        // Base layout box stays fixed while driven; the engine scales it.
        if (!this._driving && (this.p.w || this.p.h)) { if (this.p.w) this.el.style.width = `${r2(this.p.w.t)}px`; if (this.p.h) this.el.style.height = `${r2(this.p.h.t)}px`; }
        const r = this._rect(true);
        if (instant) sl.setGeometry(r);
        else sl.animateTo(r, { spring: { stiffness: (spring && spring.stiffness) || 420, damping: this.surface.jiggle ? (spring && spring.damping) || 0.82 : Math.max(1, (spring && spring.damping) || 1) }, deform: REDUCED.matches || !this.surface.jiggle ? 0 : 1 });
        this._driving = true;
        return true;
      } catch (e) {
        console.warn("LiquidGlassUI: engine drive failed, using DOM motion", e);
        this.surface.ui._driveBroken = true;
        return false;
      }
    }
    to(vals, spring = {}) {
      this._lastSpring = spring;
      for (const [n, t] of Object.entries(vals)) {
        const q = this.p[n] || (this.p[n] = { x: t, t, v: 0 });
        q.t = t;
        q.k = spring.stiffness || 420;
        // jiggle:true (toggle/slider thumbs, tab indicators) may overshoot;
        // everything else is critically damped (no wobble).
        q.z = this.surface && this.surface.jiggle ? spring.damping || 0.82 : Math.max(1, spring.damping || 1);
        if (REDUCED.matches) { q.x = t; q.v = 0; }
      }
      const geo = ["x", "y", "w", "h"].some((n) => n in vals) || ("a" in vals && this.liquidScale);
      if (geo) this._engineGo(false, "a" in vals && !["x", "y", "w", "h"].some((n) => n in vals) ? { stiffness: 520, damping: 0.7 } : spring);
      this.surface && this.surface.kick(true);
      Loop.wake(this);
    }
    _step(dt) {
      let moving = false;
      for (const [n, q] of Object.entries(this.p)) {
        if (q.x === q.t && !q.v) continue;
        const k = q.k || 420, c = 2 * Math.sqrt(k) * (q.z || 0.82);
        const steps = Math.max(1, Math.ceil(dt * 240)), h = dt / steps;
        for (let i = 0; i < steps; i++) {
          const a = -k * (q.x - q.t) - c * q.v;
          q.v += a * h;
          q.x += q.v * h;
        }
        // the liquid REST<->ACTIVE amount releases monotonically: once it
        // reaches REST it stays there. An underdamped release used to dip
        // below 0 and spring back above it, so the lens, labels mask, colour
        // shift and bubble size switched back on for ~200 ms at the end of
        // every move (the settle flicker / jitter)
        if (n === "a" && q.t <= 0 && q.x <= q.t) { q.x = q.t; q.v = 0; }
        const small = n === "s" || n === "o" || n === "a";
        if (Math.abs(q.x - q.t) < (small ? 0.0008 : 0.04) && Math.abs(q.v) < (small ? 0.02 : 2)) {
          q.x = q.t;
          q.v = 0;
        } else moving = true;
      }
      this._write();
      this.onStep && this.onStep(this);
      this.surface && this.surface.kick();
      return moving;
    }
    _settled() {
      this.surface && this.surface.kick(true);
      this.onSettle && this.onSettle(this);
    }
    _write() {
      if (this._driving) {
        if (this._eslab()) return; // engine owns translate/scale/size
        // Lost engine mode (css/off): hand geometry back to the DOM.
        this._driving = false;
        this.el.style.translate = "";
        this.el.style.scale = "";
      }
      const s = this.el.style, p = this.p;
      if (p.x || p.y) s.translate = `${r2(p.x ? p.x.x : 0)}px ${r2(p.y ? p.y.x : 0)}px`;
      if (p.w) s.width = `${r2(Math.max(0, p.w.x))}px`;
      if (p.h) s.height = `${r2(Math.max(0, p.h.x))}px`;
      if (p.s) s.scale = String(Math.round(p.s.x * 10000) / 10000);
      if (p.o) s.opacity = String(clamp(Math.round(p.o.x * 1000) / 1000, 0, 1));
    }
  }

  // ------------------------------------------------------------- liquid ----
  // REST <-> ACTIVE look on one spring (`a` 0..1) + velocity squash/stretch.
  // Every step: geometry (translate/width/height, non-uniform `scale`) is
  // written to the host and the interpolated params are pushed with
  // slab.update in the same step, so glass, hit-target and look never split.
  const LIQUID_REST = { frost: 2, blur: 0.25, tint: 0.2, refract: 0.9, dispersion: 0.3, border: 0.45, saturation: 1.3, shadow: { dark: 0.22, spread: 0.45, thick: 3.5 } };
  const LIQUID_ACTIVE = { frost: 0, blur: 0, tint: 0.0, refract: 2.8, dispersion: 1.8, border: 0.6, saturation: 1.1, shadow: { dark: 0.34, spread: 0.8, thick: 2.5 } };
  function lerpParams(a, b, t) {
    const o = {};
    for (const k of Object.keys(a)) {
      if (isObj(a[k])) o[k] = lerpParams(a[k], b[k] || a[k], t);
      else o[k] = Math.round((a[k] + ((b[k] ?? a[k]) - a[k]) * t) * 1000) / 1000;
    }
    return o;
  }
  function makeLiquid(mv, surface, opts = {}) {
    let S = opts.scale || 1.32;
    const axis = opts.axis || "x";
    let rest = merge(LIQUID_REST, opts.rest), act = merge(LIQUID_ACTIVE, opts.active);
    let kOn = opts.growStiffness || 520, kOff = opts.releaseStiffness || 300;
    let lastA = -1;
    if (!mv.p.a) mv.p.a = { x: 0, t: 0, v: 0 };
    const user = mv.onStep;
    mv.liquidScale = (useTargets) => 1 + (S - 1) * clamp(useTargets ? mv.target("a") : mv.get("a"), 0, 1.2);
    mv.onStep = (m) => {
      const a = clamp(m.get("a"), 0, 1.2);
      const q = m.p[axis];
      const v = q ? q.v || 0 : 0;
      const st = REDUCED.matches || !surface.jiggle ? 0 : clamp(Math.abs(v) / 2400, 0, 0.22);
      const base = 1 + (S - 1) * a;
      const along = Math.round(base * (1 + st) * 1000) / 1000, across = Math.round(base * (1 - 0.45 * st) * 1000) / 1000;
      if (!m._driving) m.el.style.scale = axis === "x" ? `${along} ${across}` : `${across} ${along}`;
      // (also land exactly on REST, so no residue such as contentMix 0.009)
      if ((Math.abs(a - lastA) > 0.01 || (a < 0.001 && lastA !== 0)) && surface.mode === "engine" && surface.slab) {
        lastA = a < 0.001 ? 0 : a;
        try { surface.ui.engine.update(surface.slab, lerpParams(rest, act, clamp(lastA, 0, 1))); } catch (e) {}
      }
      if (user) user(m);
    };
    surface.liquid = true;
    // Always a pill: corner = 1 x CURRENT short half-edge (radius sentinel
    // -1), so stretch / growth / wobble never leave a stale px radius.
    surface.pill = true;
    if (surface.slab) try { surface.ui.engine.update(surface.slab, { radius: null, radii: null, corner: 1 }); } catch (e) {}
    surface.jiggle = opts.jiggle !== false;
    surface.params = merge(surface.params, rest);
    return {
      activate(on) {
        mv.to({ a: on ? 1 : 0 }, REDUCED.matches ? { stiffness: 900, damping: 1 } : { stiffness: on ? kOn : kOff, damping: on ? 0.75 : 0.5 });
      },
      // live re-tune (tabs refractContent tuning): scale, rest/active params,
      // spring stiffness; re-applied on the next step
      set(o = {}) {
        if (o.scale > 0) S = o.scale;
        if (o.rest) rest = merge(rest, o.rest);
        if (o.active) act = merge(act, o.active);
        if (o.growStiffness > 0) kOn = o.growStiffness;
        if (o.releaseStiffness > 0) kOff = o.releaseStiffness;
        lastA = -1;
        if (mv.onStep) mv.onStep(mv);
      },
    };
  }

  // ---------------------------------------------------- tab content lens ----
  // tabs({refractContent:true}): the bar's rim and tab labels are painted into
  // a canvas at devicePixelRatio (page font, size, colour, letter-spacing,
  // read from the DOM at paint time) and registered as the bar slab's content
  // (engine.setSlabContent). The sliding pill's `contentMix` rises with its
  // liquid ACTIVE state, so the engine's own shader bends that copy with the
  // pill's refract / curve / dispersion. The DOM labels stay (a11y, layout,
  // crisp text at rest); only inside the pill's span are they cross-faded to
  // 1 - contentMix (a mask on the bar host, removed at rest), so the visible
  // text is always DOM + glass copy = one label, never two. Needs an engine
  // with capabilities.slabContent and both surfaces in engine mode; otherwise
  // nothing changes.
  const CONTENT_PAD = 18;
  // Live-tunable look of the refractContent pill (tabs.tune / o.tune). Lens
  // keys go to engine.setContentLens; the rest are liquid ACTIVE params,
  // geometry and timing; rim / overhang are canvas paint alphas.
  const TAB_TUNE = {
    band: 0.7, bend: 0.47, falloff: 2, zoom: 0.02, // rim band, bend, falloff, centre zoom
    fringe: 0.8, fringeWidth: 1.6, outline: 0.55, outlineWidth: 1.1, // rim look
    refract: 1.6, dispersion: 1.4, tint: 0.07, specular: 0.8, // glass
    shadowDark: 0.22, shadowSpread: 0.7, shadowThick: 3, // drop shadow
    scale: 1.7, round: 1.55, hold: 420, grow: 520, release: 300, // shape, timing
    rim: 0.45, overhang: 1, // bar outline alpha, page band alpha (canvas)
    growY: 1, barShrink: 0, counterZoom: 0, // experiments (1 / 0 / 0 = off)
    rimWidth: 1, rimShadow: 0, rimShadowBlur: 10, rimShadowY: 3, // bar rim + halo in the content copy
    frost: -1, tintAmount: -1, // pill body (-1 = engine default), e.g. milky in light themes
    zoomAnchor: 0, // 0..1: magnify (zoom) about the pill centre (0) .. the selected tab's centre (1)
    clampX: 0, // 0..1: keep the lensed bubble's sides inside the bar (no second outline at the ends)
    endOverhang: 0, // fraction of bar height the lensed bubble passes the bar ends at the first / last tab (0 = off)
    restDim: 0, // 0..1: darken the pill body at rest (fades out as the lens comes on)
    fringeSoft: 0, // 0..1: soften the content colour split (wider, blurred, less saturated)
    seeThrough: 0, // 0..1: lensed/resting pill lets the live page through (DOM backdrop); the bar is cut out under it
    parentBody: 1, // 0..1: how much of the bar's body (frost, tint) the lensed pill re-applies; 0 = pill body is its own
    lensOpaque: 1, // pill opaque while lensed (hides the DOM underlay's unbent edge); 0 = old see-through
    lensModel: 0, // content lens profile: 0 power falloff, 1 spherical-cap sag, 2 exponential ramp (A/B)
    expK: 5, // lensModel 2: steepness k of (exp(k t) - 1) / (exp(k) - 1)
    colorShift: 1, // label colours blend with the pill's overlap while it moves (0 = hard swap)
  }; // CSS px around the bar: rim + anti-aliasing room
  function tabContent(c, el, bar, indicator, liq, tabsOf, o, T, activeOf) {
    const engine = bar.ui.engine;
    if (!engine || !engine.capabilities || !engine.capabilities.slabContent || typeof engine.setSlabContent !== "function") return;
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    let pad = CONTENT_PAD, slabPad = 0;
    let slab = null, on = false, raf = 0, queued = 0, masked = false;
    // colour shift: per-tab selected weight (0 neutral .. 1 selected) from the
    // pill's overlap with each tab; DOM tabs get an inline blended colour
    // while moving and the content canvas repaints with it. At rest every
    // weight is 0/1 and the inline colours are cleared (exact CSS colours).
    let selW = null, shiftOn = false, cSel = null, cNeu = null;
    const rimOpt = o.contentRim;

    function paint() {
      queued = 0;
      on = false;
      if (bar.mode !== "engine" || indicator.mode !== "engine" || !bar.slab || !indicator.slab || !el.isConnected) {
        if (slab) try { engine.setSlabContent(slab, null); } catch (e) {}
        slab = null;
        return;
      }
      const br = el.getBoundingClientRect();
      if (!(br.width > 0 && br.height > 0)) return;
      // widen the pad when the bubble may overhang the bar ends
      const dpr = window.devicePixelRatio || 1, P = T.endOverhang > 0 ? Math.max(CONTENT_PAD, Math.ceil(T.endOverhang * br.height) + 8) : CONTENT_PAD;
      pad = P;
      const cw = Math.max(1, Math.round((br.width + 2 * P) * dpr)), ch = Math.max(1, Math.round((br.height + 2 * P) * dpr));
      if (canvas.width !== cw || canvas.height !== ch) (canvas.width = cw), (canvas.height = ch);
      // exact CSS → canvas map (the engine stretches the canvas over rect + pad)
      ctx.setTransform(cw / (br.width + 2 * P), 0, 0, ch / (br.height + 2 * P), 0, 0);
      ctx.clearRect(0, 0, br.width + 2 * P, br.height + 2 * P);
      ctx.translate(P, P);
      const bcs = getComputedStyle(el);
      // the page around the bar (opaque): where the bubble bulges past the bar
      // it shows the page there, and the bar's edge between the two
      const pageBg = (() => {
        for (const n of [document.body, document.documentElement]) {
          const v = n && getComputedStyle(n).backgroundColor;
          if (v && !/^(transparent|rgba\(0, 0, 0, 0\))$/.test(v)) return v;
        }
        return null;
      })();
      const rr = Math.min(br.height / 2, br.width / 2, parseFloat(bcs.borderTopLeftRadius) || br.height / 2);
      if (pageBg && o.contentBackdrop !== false) {
        ctx.save();
        ctx.fillStyle = typeof o.contentBackdrop === "string" ? o.contentBackdrop : pageBg;
        ctx.globalAlpha = T.overhang;
        ctx.beginPath();
        ctx.rect(-P, -P, br.width + 2 * P, br.height + 2 * P);
        if (ctx.roundRect) ctx.roundRect(0, 0, br.width, br.height, rr);
        else ctx.rect(0, 0, br.width, br.height);
        ctx.fill("evenodd");
        ctx.restore();
      }
      // the bar's rim: what the lens pulls inward when it bulges over the edge
      if (rimOpt !== false) {
        const r = Math.min(br.height / 2, br.width / 2, parseFloat(bcs.borderTopLeftRadius) || br.height / 2);
        ctx.save();
        ctx.strokeStyle = typeof rimOpt === "string" ? rimOpt : bcs.color;
        if (typeof rimOpt !== "string") ctx.globalAlpha = T.rim;
        const lw = T.rimWidth > 0 ? T.rimWidth : 1;
        ctx.lineWidth = lw;
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(lw / 2, lw / 2, br.width - lw, br.height - lw, Math.max(0, r - lw / 2));
        else ctx.rect(0.5, 0.5, br.width - 1, br.height - 1);
        ctx.stroke();
        ctx.restore();
      }
      // rimShadow: a soft dark halo just outside the bar in the content copy,
      // so the lens has the bar's shadow to bend near the rim (light themes,
      // where a white bar on white has nothing else to refract). 0 = off.
      if (T.rimShadow > 0) {
        const r = Math.min(br.height / 2, br.width / 2, parseFloat(bcs.borderTopLeftRadius) || br.height / 2), F = 10000;
        ctx.save();
        ctx.beginPath();
        ctx.rect(-P, -P, br.width + 2 * P, br.height + 2 * P);
        if (ctx.roundRect) ctx.roundRect(0, 0, br.width, br.height, r); else ctx.rect(0, 0, br.width, br.height);
        ctx.clip("evenodd");
        ctx.shadowColor = `rgba(0,0,0,${Math.min(1, T.rimShadow)})`;
        ctx.shadowBlur = T.rimShadowBlur * dpr;
        ctx.shadowOffsetX = F * dpr;
        ctx.shadowOffsetY = (T.rimShadowY || 0) * dpr;
        ctx.fillStyle = "#000";
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(-F, 0, br.width, br.height, r); else ctx.rect(-F, 0, br.width, br.height);
        ctx.fill();
        ctx.restore();
      }
      // TEST ONLY (lens scoring harness): window.LG_CONTENT_SCENE(ctx, w, h)
      // paints a synthetic scene (shapes drawn in code) instead of the labels
      if (typeof window.LG_CONTENT_SCENE === "function") {
        try { window.LG_CONTENT_SCENE(ctx, br.width, br.height, selW || tabsOf().map((x) => (x.getAttribute("aria-selected") === "true" ? 1 : 0))); } catch (e) { console.warn(e); }
        return finish();
      }
      // debug: {contentDebug:true} or window.LG_CONTENT_DEBUG paints a test
      // pattern (grid, rings, thick coloured bars, a word) to verify the bend
      if (o.contentDebug || window.LG_CONTENT_DEBUG) {
        ctx.lineWidth = 1;
        ctx.strokeStyle = bcs.color;
        for (let x = 0; x <= br.width; x += 8) { ctx.beginPath(); ctx.moveTo(x, -P); ctx.lineTo(x, br.height + P); ctx.stroke(); }
        for (let y = -P; y <= br.height + P; y += 8) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(br.width, y); ctx.stroke(); }
        ctx.lineWidth = 4;
        ctx.strokeStyle = "#e33"; ctx.beginPath(); ctx.moveTo(0, br.height / 2); ctx.lineTo(br.width, br.height / 2); ctx.stroke();
        ctx.strokeStyle = "#33e";
        for (let x = 20; x < br.width; x += 40) { ctx.beginPath(); ctx.moveTo(x, -P); ctx.lineTo(x, br.height + P); ctx.stroke(); }
        return finish();
      }
      const lsOk = "letterSpacing" in ctx;
      for (const t of tabsOf()) {
        const tw = document.createTreeWalker(t, NodeFilter.SHOW_TEXT);
        for (let n = tw.nextNode(); n; n = tw.nextNode()) {
          const host = n.parentElement;
          if (!host || !n.data.trim()) continue;
          const cs = getComputedStyle(host);
          if (cs.visibility === "hidden" || cs.display === "none") continue;
          const range = document.createRange();
          range.selectNodeContents(n);
          const rects = range.getClientRects();
          if (!rects.length) continue;
          const r = rects[0];
          let text = n.data.replace(/\s+/g, " ").trim();
          if (cs.textTransform === "uppercase") text = text.toUpperCase();
          else if (cs.textTransform === "lowercase") text = text.toLowerCase();
          ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
          ctx.fillStyle = cs.color;
          ctx.globalAlpha = +cs.opacity || 1;
          ctx.textBaseline = "alphabetic";
          const ls = parseFloat(cs.letterSpacing) || 0;
          const m = ctx.measureText(text);
          const asc = m.fontBoundingBoxAscent ?? m.actualBoundingBoxAscent;
          const x = r.left - br.left, y = r.top - br.top + asc;
          if (lsOk || !ls) {
            if (lsOk) ctx.letterSpacing = ls + "px";
            ctx.fillText(text, x, y);
          } else {
            let cx = x;
            for (const ch1 of text) {
              ctx.fillText(ch1, cx, y);
              cx += ctx.measureText(ch1).width + ls;
            }
          }
          ctx.globalAlpha = 1;
          if (lsOk) ctx.letterSpacing = "0px";
        }
      }
      finish();
    }
    function finish() {
      try {
        if (bar.slab !== slab || pad !== slabPad) {
          if (slab) engine.setSlabContent(slab, null);
          slab = bar.slab;
          on = engine.setSlabContent(slab, canvas, { pad }) !== false;
          slabPad = pad;
        } else {
          engine.refreshSlabContent(slab);
          on = true;
        }
      } catch (e) {
        on = false;
      }
      if (!on) slab = null;
    }
    const repaint = () => { if (!queued) queued = requestAnimationFrame(paint); };

    const WEBKIT = /AppleWebKit/.test(navigator.userAgent) && !/Chrome\/|Chromium\//.test(navigator.userAgent);

    // DOM labels inside the pill's span: opacity 1 - contentMix (the engine's
    // own, eased value), so DOM + glass copy always sum to one label.
    function unmask() {
      if (!masked) return;
      masked = false;
      el.style.maskImage = el.style.webkitMaskImage = el.style.clipPath = el.style.webkitClipPath = "";
    }
    const rgbOf = (c) => (c.match(/[\d.]+/g) || [0, 0, 0, 1]).map(Number);
    function shiftColors(busy) {
      const tabs = tabsOf();
      if (!busy || !(T.colorShift > 0)) {
        if (shiftOn) {
          shiftOn = false;
          selW = null;
          for (const x of tabs) x.style.color = "";
          repaint();
        }
        return;
      }
      if (!shiftOn) {
        // the CSS colours at the moment the move starts (selection already flipped)
        const sel = tabs.find((x) => x.getAttribute("aria-selected") === "true"), neu = tabs.find((x) => x !== sel);
        if (!sel || !neu) return;
        cSel = rgbOf(getComputedStyle(sel).color);
        cNeu = rgbOf(getComputedStyle(neu).color);
        shiftOn = true;
      }
      // the pill's own (unscaled) footprint from the mover, in offset px: the
      // same progress value that drives the glass, and = the tab at rest
      const mv = indicator.mover, bl = mv.get("x"), bw = mv.get("w");
      const w = tabs.map((x) => {
        const ov = Math.max(0, Math.min(bl + bw, x.offsetLeft + x.offsetWidth) - Math.max(bl, x.offsetLeft));
        const f = Math.min(1, ov / Math.max(1, Math.min(bw, x.offsetWidth)));
        const sm = f * f * (3 - 2 * f);
        const sel = x.getAttribute("aria-selected") === "true" ? 1 : 0;
        return Math.round((sel + (sm - sel) * T.colorShift) * 200) / 200;
      });
      if (selW && w.every((v, i) => v === selW[i])) return;
      selW = w;
      tabs.forEach((x, i) => {
        const m = cNeu.map((v, j) => (j < 3 ? Math.round(v + (cSel[j] - v) * w[i]) : v + ((cSel[j] ?? 1) - v) * w[i]));
        x.style.color = `rgb(${m[0]} ${m[1]} ${m[2]}${m.length > 3 ? " / " + m[3] : ""})`;
      });
      if (!queued) paint();
    }
    // zoomAnchor: the lens magnifies about the selected tab's centre (as the
    // reference does mid-slide), passed as an x offset from the pill centre
    let lastDx = null;
    // lensModel 2 carries its k in the falloff slot
    const lensOpts = () => (T.lensModel === 2 ? { ...T, falloff: T.expK } : T);
    function anchor() {
      if (!indicator.slab || typeof engine.setContentLens !== "function") return;
      let dx = 0;
      if (T.zoomAnchor > 0 && indicator.mover && indicator.mover._rect) {
        const g = indicator.mover._rect(false), sel = tabsOf().find((x) => x.getAttribute("aria-selected") === "true");
        if (sel) { const r = sel.getBoundingClientRect(); dx = (r.left + r.width / 2 - (g.x + g.w / 2)) * T.zoomAnchor; }
      }
      dx = Math.round(dx * 10) / 10;
      if (dx === lastDx) return;
      lastDx = dx;
      try { engine.setContentLens(indicator.slab, { ...lensOpts(), anchorDx: dx }); } catch (e) {}
    }
    function track() {
      raf = 0;
      const s = indicator.slab;
      const k = on && s && s.current ? Math.min(1, Math.max(0, s.current.contentMix || 0)) : 0;
      const busy = (indicator.mover && indicator.mover.moving && indicator.mover.moving()) || (indicator.mover && indicator.mover.get("a") > 0.001);
      shiftColors(busy || pinned);
      anchor();
      if (k < 0.002) {
        unmask();
        if (busy) raf = requestAnimationFrame(track);
        return;
      }
      const a = el.getBoundingClientRect(), b = indicator.el.getBoundingClientRect();
      // follow the glass, not the host box: the engine's velocity stretch
      // (slab.deform, same formula as WGSL geoOf) widens it, more at the lead
      let L = b.left - a.left, R = b.right - a.left;
      const d = s.deform;
      if (d && d.amt && Math.abs(d.dx) > 1e-3) {
        const hw = (R - L) / 2, cx = L + hw, st = Math.max(1 + d.amt, 0.2);
        const lead = hw * st * (1 + 0.25 * Math.min(Math.max(d.amt, 0), 1)), trail = hw * st;
        if (d.dx > 0) (L = cx - trail), (R = cx + lead);
        else (L = cx - lead), (R = cx + trail);
      }
      const v = Math.round((1 - Math.min(1, k * 10)) * 1000) / 1000; // = shader coverage kA
      // the glass is a stadium, so the mask is too (a straight band cut the
      // DOM labels in a visible box beside the curved rim): SVG alpha mask,
      // 1 outside the glass, v inside; generous 8 px margin so focus rings
      // outside the bar are not clipped
      const gr = indicator.mover && indicator.mover._rect ? indicator.mover._rect(false) : null;
      const gy = gr ? gr.y - a.top : b.top - a.top, gh = gr ? gr.h : b.height;
      const MW = a.width + 16, MH = a.height + 16, sx = L + 8, sy = gy + 8, sw = Math.max(0, R - L), rr = Math.min(sw, gh) / 2;
      const r2 = (n) => Math.round(n * 100) / 100;
      // WebKit (every iOS browser) decodes each new mask image asynchronously,
      // and a mask that is not ready hides the whole bar: while the pill moved,
      // all labels vanished. clip-path is applied at once, so cut the pill
      // shape out with that instead (no partial opacity: cut once mostly lensed).
      if (WEBKIT) {
        const x = sx - 8, y = sy - 8, W = a.width, H = a.height;
        const cut = `M${r2(x + rr)} ${r2(y)}H${r2(x + sw - rr)}A${r2(rr)} ${r2(rr)} 0 0 1 ${r2(x + sw - rr)} ${r2(y + gh)}H${r2(x + rr)}A${r2(rr)} ${r2(rr)} 0 0 1 ${r2(x + rr)} ${r2(y)}Z`;
        const clip = v < 0.5 ? `path(evenodd, "M-8 -8H${r2(W + 8)}V${r2(H + 8)}H-8Z${cut}")` : "";
        el.style.clipPath = el.style.webkitClipPath = clip;
        masked = true;
        raf = requestAnimationFrame(track);
        return;
      }
      const stad = `M${r2(sx + rr)} ${r2(sy)}H${r2(sx + sw - rr)}A${r2(rr)} ${r2(rr)} 0 0 1 ${r2(sx + sw - rr)} ${r2(sy + gh)}H${r2(sx + rr)}A${r2(rr)} ${r2(rr)} 0 0 1 ${r2(sx + rr)} ${r2(sy)}Z`;
      const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='${r2(MW)}' height='${r2(MH)}'><path fill-rule='evenodd' d='M0 0H${r2(MW)}V${r2(MH)}H0Z${stad}'/><path fill-opacity='${v}' d='${stad}'/></svg>`;
      const g = `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
      Object.assign(el.style, { maskImage: g, webkitMaskImage: g, maskSize: "calc(100% + 16px) calc(100% + 16px)", webkitMaskSize: "calc(100% + 16px) calc(100% + 16px)", maskPosition: "-8px -8px", webkitMaskPosition: "-8px -8px", maskRepeat: "no-repeat", webkitMaskRepeat: "no-repeat", maskClip: "no-clip", webkitMaskClip: "no-clip" });
      masked = true;
      raf = requestAnimationFrame(track);
    }
    const kick = () => { if (!raf) raf = requestAnimationFrame(track); };
    const act = liq.activate;
    const lens = () => {
      if (indicator.slab && typeof engine.setContentLens === "function") try { engine.setContentLens(indicator.slab, lensOpts()); } catch (e) {}
    };
    liq.activate = (v) => {
      if (v && (!on || bar.slab !== slab)) paint();
      if (v) lens();
      act(v);
      kick();
    };
    const mv = indicator.mover;
    if (mv) {
      const user = mv.onStep;
      mv.onStep = (m) => { if (user) user(m); kick(); };
    }

    // label text / selection / classes (the pill's own per-frame writes and
    // our mask are ignored)
    const mo = new MutationObserver((recs) => {
      for (const r of recs) if (r.type === "childList" || (r.target !== indicator.el && r.target !== el)) return repaint();
    });
    mo.observe(el, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["aria-selected", "class", "hidden", "disabled"] });
    const ro = new ResizeObserver(repaint);
    ro.observe(el);
    for (const t of tabsOf()) ro.observe(t);
    const dark = matchMedia("(prefers-color-scheme: dark)");
    dark.addEventListener("change", repaint);
    window.addEventListener("resize", repaint);
    if (document.fonts) {
      document.fonts.addEventListener("loadingdone", repaint);
      document.fonts.ready.then(repaint);
    }
    repaint();
    // live tuning: tabs.tune({...}) merges, re-applies and repaints;
    // tabs.tuneValues() → current values; tabs.pin(true) holds the bubble
    // mid-travel between the selected tab and its neighbour (inspection).
    let pinned = false;
    // opts.instant (test harness): a pinned bubble lands at once (no springs),
    // so a frame can be rendered and read back synchronously
    c.tune = (v = {}, opts = {}) => {
      for (const k of Object.keys(TAB_TUNE)) if (Number.isFinite(+v[k])) T[k] = +v[k];
      mv.liquidRound = T.round;
      mv.liquidGrowY = T.growY;
      mv.liquidClampX = T.clampX;
      mv.liquidEndOverhang = T.endOverhang;
      liq.set({ scale: T.scale, active: activeOf(), growStiffness: T.grow, releaseStiffness: T.release });
      lens();
      lastDx = null;
      anchor();
      paint();
      if (pinned) c.pin(true, c._pin, opts.instant);
      return { ...T };
    };
    c.tuneValues = () => ({ ...T });
    c.glassRect = () => mv._rect(false); // bubble box in viewport px (test harness)
    c.pin = (onPin, frac = 0.5, instant = false) => {
      c._pin = onPin ? frac : null; // relayout re-pins instead of snapping to the tab
      const tabs = tabsOf(), cur = tabs.find((x) => x.getAttribute("aria-selected") === "true") || tabs[0];
      pinned = !!onPin;
      if (pinned) {
        const nb = tabs[tabs.indexOf(cur) + 1] || tabs[tabs.indexOf(cur) - 1] || cur;
        const x = cur.offsetLeft + (nb.offsetLeft - cur.offsetLeft) * frac, w = cur.offsetWidth + (nb.offsetWidth - cur.offsetWidth) * frac;
        paint();
        lens();
        if (instant) {
          mv.set({ a: 1, x, w });
          shiftColors(true);
          lastDx = null;
          anchor();
          paint();
        } else {
          act(true);
          mv.to({ x, w }, { stiffness: 300, damping: 1 });
        }
      } else {
        act(false);
        mv.to({ x: cur.offsetLeft, w: cur.offsetWidth }, { stiffness: 360, damping: 0.55 });
      }
      kick();
    };
    c._cleanup.push(() => {
      mo.disconnect();
      ro.disconnect();
      dark.removeEventListener("change", repaint);
      window.removeEventListener("resize", repaint);
      if (document.fonts) document.fonts.removeEventListener("loadingdone", repaint);
      cancelAnimationFrame(queued);
      cancelAnimationFrame(raf);
      unmask();
      if (slab) try { engine.setSlabContent(slab, null); } catch (e) {}
    });
  }

  // ----------------------------------------------------------------- css ----
  const CSS = `
.lg-ui-host{-webkit-tap-highlight-color:transparent}
.lg-ui-host:focus{outline:none}
.lg-ui-host:focus-visible,.lg-ui-focus:focus-visible{outline:2px solid rgb(255 255 255/.9);outline-offset:3px}
.lg-css{background:rgb(255 255 255/var(--lg-css-tint,.12))!important;-webkit-backdrop-filter:blur(var(--lg-css-blur,14px)) saturate(var(--lg-css-sat,1.6));backdrop-filter:blur(var(--lg-css-blur,14px)) saturate(var(--lg-css-sat,1.6));box-shadow:inset 0 0 0 1px rgb(255 255 255/.3),inset 0 1px 1px rgb(255 255 255/.35),0 8px 28px rgb(0 10 30/.18)}
.lg-css[data-lg-material=clear]{--lg-css-blur:2px;--lg-css-tint:.04}
.lg-css[data-lg-material=thin]{--lg-css-blur:8px;--lg-css-tint:.08}
.lg-css[data-lg-material=thick]{--lg-css-blur:28px;--lg-css-tint:.18}
.lg-css[data-lg-material=prominent]{background:color-mix(in srgb,var(--lg-accent,#0a84ff) 55%,transparent)!important}
.lg-css.lg-tinted{background:color-mix(in srgb,var(--lg-tint,#fff) 55%,transparent)!important}
.lg-css[data-lg-disabled]{opacity:.5}
html[data-lg-notint] .lg-variant-prominent:not(.lg-css)::before,html[data-lg-notint] .lg-tinted:not(.lg-css)::before{content:"";position:absolute;inset:0;border-radius:inherit;background:var(--lg-tint,var(--lg-accent,#0a84ff));opacity:.5;z-index:-1;pointer-events:none}
.lg-variant-prominent,.lg-tinted{isolation:isolate}
[data-lg-disabled]{cursor:not-allowed}
.lg-toggle{position:relative;display:inline-block;flex:none;width:64px;height:28px;border-radius:999px;padding:0;margin:0;border:0;background:transparent;color:inherit;cursor:pointer;vertical-align:middle;touch-action:pan-y;font:inherit}
.lg-toggle::after{content:"";position:absolute;inset:-8px -4px}
.lg-toggle-input{position:absolute;inset:-8px -4px;width:calc(100% + 8px);height:calc(100% + 16px);margin:0;opacity:0;cursor:pointer;z-index:3}
.lg-toggle-fill{position:absolute;left:0;top:0;bottom:0;width:0;border-radius:inherit;background:var(--lg-accent,#30d158);opacity:0;pointer-events:none}
.lg-toggle-thumb{position:absolute;left:2px;top:2px;width:38px;height:24px;border-radius:999px;pointer-events:none;z-index:2;transform-origin:center}
.lg-slider{position:relative;display:block;height:44px;min-width:120px;touch-action:pan-y}
.lg-slider-track{position:absolute;left:0;right:0;top:17px;height:10px;border-radius:999px;pointer-events:none}
.lg-slider-fill{position:absolute;left:0;top:0;height:10px;width:0;border-radius:999px;pointer-events:none}
html[data-lg-notint] .lg-slider-fill::before{content:"";position:absolute;inset:0;border-radius:inherit;background:var(--lg-accent,#0a84ff);opacity:.65}
.lg-slider-thumb{position:absolute;left:0;top:-7px;width:36px;height:24px;border-radius:999px;pointer-events:none;z-index:2;transform-origin:center}
.lg-slider-input{-webkit-appearance:none;appearance:none;position:absolute;inset:0;width:100%;height:100%;margin:0;padding:0;background:transparent;opacity:0;cursor:pointer;z-index:3;touch-action:pan-y}
.lg-slider-input::-webkit-slider-runnable-track{height:100%;background:transparent;border:0}
.lg-slider-input::-webkit-slider-thumb{-webkit-appearance:none;width:36px;height:44px;border:0;background:transparent}
.lg-slider-input::-moz-range-thumb{width:36px;height:44px;border:0;background:transparent}
.lg-slider-input:focus-visible{opacity:0}
.lg-slider:has(.lg-slider-input:focus-visible) .lg-slider-thumb{outline:2px solid rgb(255 255 255/.9);outline-offset:3px}
.lg-tabs{position:relative;display:inline-flex;align-items:stretch;padding:4px;gap:2px;border-radius:999px;touch-action:pan-y}
.lg-tabs>[role=tab]{position:relative;z-index:2;min-height:36px;min-width:44px;border:0;background:transparent;color:inherit;font:inherit;cursor:pointer;border-radius:999px;-webkit-tap-highlight-color:transparent}
.lg-tabs>[role=tab]:focus{outline:none}
.lg-tabs>[role=tab]:focus-visible{outline:2px solid rgb(255 255 255/.9);outline-offset:-2px}
.lg-tabs-indicator{position:absolute;left:0;top:0;width:0;height:0;border-radius:999px;pointer-events:none;z-index:1}
.lg-scrim{position:fixed;inset:0;z-index:990;background:rgb(0 12 32/.38);-webkit-backdrop-filter:blur(4px);backdrop-filter:blur(4px);opacity:0;transition:opacity .28s ease;display:none}
.lg-scrim.is-open{opacity:1}
.lg-sheet{position:fixed;z-index:1001;display:none;box-sizing:border-box;overflow:hidden;transform-origin:center}
.lg-sheet.is-open{display:block}
.lg-sheet[data-lg-layout=modal]{inset:0;margin:auto;width:min(560px,calc(100vw - 32px));height:fit-content;max-height:min(86vh,760px);border-radius:28px}
.lg-sheet[data-lg-layout=side]{top:calc(84px + env(safe-area-inset-top));right:16px;bottom:16px;width:min(380px,calc(100vw - 32px));border-radius:28px}
.lg-sheet[data-lg-layout=side] .lg-sheet-body{height:100%;max-height:none}
.lg-sheet[data-lg-layout=bottom]{left:0;right:0;bottom:0;border-radius:28px 28px 0 0;padding-bottom:env(safe-area-inset-bottom)}
.lg-sheet-body{overflow:auto;max-height:inherit;overscroll-behavior:contain}
.lg-sheet[data-lg-layout=bottom] .lg-sheet-body{height:100%;max-height:none}
.lg-sheet-handle{display:none;touch-action:none;cursor:grab;padding:10px 0 6px}
.lg-sheet-handle::before{content:"";display:block;width:40px;height:5px;margin:0 auto;border-radius:3px;background:rgb(255 255 255/.55)}
.lg-sheet[data-lg-layout=bottom] .lg-sheet-handle{display:block}
.lg-sheet-content{transition:opacity .2s ease}
.lg-popover{position:fixed;z-index:1002;display:none;box-sizing:border-box}
.lg-popover.is-open{display:block}
.lg-popover[data-lg-attach=doc]{position:absolute}
.lg-field{transition:none}
html.lg-debug .lg-ui-host{outline:1px solid #00ff00!important;outline-offset:-1px!important}
@media (prefers-reduced-motion:reduce){.lg-scrim,.lg-sheet-content{transition:none}}
`;
  function injectCss() {
    if (document.getElementById("lg-ui")) return;
    const st = document.createElement("style");
    st.id = "lg-ui";
    st.textContent = CSS;
    (document.head || document.documentElement).appendChild(st);
  }

  // =============================================================== Surface ==
  // One glass surface on one host. Owns the engine/css/off mode switch, named
  // states (engine setState or emulated via update), responsive overrides,
  // and the "kick" that keeps the engine measuring while we move the host.
  class Surface {
    constructor(ui, el, spec = {}) {
      this.ui = ui;
      this.el = el;
      this.ctrl = spec.ctrl || null;
      this.kind = spec.kind || "glass";
      this.material = spec.material || "regular";
      this.params = merge(spec.params);
      this.states = spec.states || {}; // name -> params (may include scale)
      this.stateOn = {};
      this.hover = spec.hover;
      this.active = spec.active;
      this.focus = spec.focus;
      this.radii = spec.radii || null;
      this.interactive = spec.interactive !== false;
      this.priority = spec.priority || 0;
      // depthPx: refraction depth in CSS px (refract = depth / short half-edge),
      // so big cards don't get a 200 px rim offset.
      this.depthPx = spec.depthPx || 0;
      this.cssOnly = !!spec.cssOnly;
      this.overlayFallback = spec.overlayFallback || "css"; // what to do without an overlay layer
      this.responsive = spec.responsive || readResponsive(el);
      this.mode = "off";
      this.slab = null;
      this.visible = false;
      this.size = { w: 0, h: 0 };
      this._lastKick = 0;
      this._corner = null;
      this.mover = null;
      this.parent = null;
      this.overlay = !!spec.overlay;
      this._overlaySpec = !!spec.overlay;
      el.classList.add("lg-ui-host");
      if (spec.tint) {
        el.style.setProperty("--lg-tint", spec.tint);
        el.classList.add("lg-tinted");
      }
      const cs = getComputedStyle(el);
      if (cs.position === "static") el.style.position = "relative";
      // Engines force inline z-index:1 when none is set inline (L23); pin the
      // author's stylesheet z-index inline so fixed navbars/sheets keep it.
      if (cs.zIndex !== "auto" && !el.style.zIndex) el.style.zIndex = cs.zIndex;
      this.refreshTopology();
      if (!spec.priority && this.parent) this.priority = this.parent.priority;
      ui._addSurface(this);
    }

    // Parent glass (nearest ancestor surface) and overlay membership.
    refreshTopology() {
      let p = null;
      for (let n = this.el.parentElement; n; n = n.parentElement) {
        const s = this.ui._surfByEl.get(n);
        if (s) { p = s; break; }
      }
      this.parent = p;
      // Glass over live DOM media (gallery): an ancestor opts in with
      // data-glass-backdrop="dom" -> overlay layer + DOM backdrop (or CSS
      // glass when the engine has no overlay layer).
      const domBd = this.el.closest && this.el.closest('[data-glass-backdrop="dom"]');
      this.overlay = this._overlaySpec || !!(p && p.overlay) || hasFixedAncestor(this.el) || !!domBd;
      if (domBd && !hasFixedAncestor(this.el)) {
        this.overlayFallback = "css";
        // Until the engine can refract DOM content (capabilities.content /
        // addContent), CSS backdrop-filter glass over live media is exact.
        const cp = this.ui.engine.capabilities;
        if (!(cp && cp.content)) this.cssOnly = true;
      }
      else if (this.overlay && p && p.overlay) this.overlayFallback = p.overlayFallback;
    }

    // ---- params ----
    baseParams() {
      let mat = this.material;
      let over = null;
      if (this.responsive) {
        for (const bp of ["sm", "md", "lg"]) {
          const o = this.responsive[bp];
          if (o && this.ui._bp[bp]) {
            if (o.material) mat = o.material;
            over = merge(over, o);
          }
        }
      }
      const p = merge(MATERIALS[mat] || MATERIALS.regular, this.params, over);
      delete p.material;
      p._material = mat;
      return p;
    }

    // Base + active named states. Used for legacy engines (no setState).
    _mergedStates(base) {
      let p = base;
      for (const name of this.ui.statePriority) {
        if (this.stateOn[name] && this.states[name]) p = merge(p, this.states[name]);
      }
      return p;
    }

    engineOpts() {
      const ui = this.ui, caps = ui.caps;
      const base = this.baseParams();
      const mat = base._material;
      delete base._material;
      const legacyStates = !caps.setState;
      const p = legacyStates ? this._mergedStates(base) : base;
      const o = { ...p };
      delete o.scale;
      o.shape = "custom";
      if (!legacyStates || caps.setState === null) {
        const st = {};
        for (const [k, v] of Object.entries(this.states)) st[k] = { ...v };
        if (Object.keys(st).length) o.states = st;
      }
      if (this.accent && !o.tintColor && mat === "prominent") o.tintColor = this.accent;
      if (o.tintColor === undefined && mat === "prominent") o.tintColor = ui.accent;
      // Interaction states. No hover on touch-only devices (no sticky hover).
      const disabled = !!this.stateOn.disabled;
      if (this.hover && CAN_HOVER.matches && !disabled) o.hover = this.hover;
      if (this.active && !disabled) o.active = this.active;
      if (this.focus) o.focus = this.focus;
      if (disabled && legacyStates) {
        o.hover = { scale: 1 };
        o.active = { scale: 1 };
      }
      if (!this.interactive) o.interactive = false;
      // Corners: CSS radius ("auto") for new engines; legacy `corner` fraction.
      if (this.pill) { o.corner = 1; }
      else if (this.radii) o.radii = this.radii;
      else if (caps.radius) {
        const w = this.size.w || this.el.offsetWidth, h = this.size.h || this.el.offsetHeight;
        o.radius = Math.min(cssRadiusPx(this.el, w, h), Math.min(w, h) / 2);
      }
      if (!this.pill) o.corner = this._legacyCorner();
      const rd = this._depthRefract();
      if (rd !== null) o.refract = rd;
      if (this.overlay) {
        o.layer = "overlay";
        o.backdrop = "dom";
      }
      if (this.parent && this.parent.slab && caps.nested) o.parent = this.parent.slab;
      // blur AND frost: frost >= 0 wins in the new renderer, the legacy
      // shader only reads blur, so each renderer uses what it understands.
      // ?blur= / options.blurScale: global frost multiplier (0..1).
      const bs = this.ui.blurScale;
      if (bs !== 1) {
        if (typeof o.blur === "number") o.blur = Math.round(o.blur * bs * 1000) / 1000;
        if (typeof o.frost === "number" && o.frost >= 0) o.frost = Math.round(o.frost * bs * 1000) / 1000;
      }
      o.transition = { duration: 240, easing: REDUCED.matches || !this.jiggle ? CALM : BOUNCY, rate: this.liquid ? 1 : 0.2 };
      return o;
    }

    _depthRefract() {
      if (!this.depthPx || this.params.refract !== undefined) return null; // explicit refract wins
      const w = this.size.w || this.el.offsetWidth, h = this.size.h || this.el.offsetHeight;
      if (!w || !h) return null;
      return clamp(this.depthPx / (Math.min(w, h) / 2), 0.05, 5);
    }

    // Size-dependent params: corner (legacy fraction or clamped px radius)
    // and depth-derived refract. Pushed only when they actually change.
    _syncSize() {
      if (this.pill) return;
      const w = this.size.w, h = this.size.h;
      const o = {};
      const c = this._legacyCorner();
      const r = Math.min(cssRadiusPx(this.el, w, h), Math.min(w, h) / 2);
      const key = this.ui.caps.radius ? r : c;
      if (!this.radii && (this._corner === null || Math.abs(key - this._corner) >= 0.01)) {
        this._corner = key;
        o.corner = c;
        if (this.ui.caps.radius) o.radius = r;
      }
      const rd = this._depthRefract();
      if (rd !== null && (this._refractSent === undefined || Math.abs(rd - this._refractSent) > 0.005)) {
        this._refractSent = rd;
        o.refract = rd;
      }
      if (!Object.keys(o).length) return;
      try { this.ui.engine.update(this.slab, o); } catch (err) {}
    }

    _legacyCorner() {
      const w = this.size.w || this.el.offsetWidth, h = this.size.h || this.el.offsetHeight;
      if (!w || !h) return 0.5;
      const r = cssRadiusPx(this.el, w, h);
      return clamp(r / (Math.min(w, h) / 2), 0, 1);
    }

    // Re-push params (responsive change, material change, state change).
    refresh() {
      if (this.mode === "engine" && this.slab) {
        const o = this.engineOpts();
        delete o.parent;
        delete o.layer;
        delete o.states;
        try { this.ui.engine.update(this.slab, o); } catch (e) { console.warn("LiquidGlassUI: update failed", e); }
      } else if (this.mode === "css") this._cssApply();
    }

    update(params) {
      this.params = merge(this.params, params);
      if (params && params.material) this.material = params.material;
      this.refresh();
    }

    setState(name, on) {
      on = !!on;
      if (!!this.stateOn[name] === on) return;
      this.stateOn[name] = on;
      if (name === "disabled") this.el.toggleAttribute("data-lg-disabled", on);
      this.el.toggleAttribute(`data-lg-${name}`, on);
      if (this.mode === "engine" && this.slab) {
        if (this.ui.caps.setState) {
          try { this.slab.setState(name, on); } catch (e) { console.warn("LiquidGlassUI: setState failed", e); }
        } else this.refresh();
      } else if (this.mode === "css") this._cssApply();
      // Legacy engines can't animate a state's scale: drive the CSS `scale`
      // property ourselves (the legacy engine writes `transform`, not `scale`).
      if (!this.ui.caps.setState) this._driveStateScale();
    }

    _driveStateScale() {
      let s = 1;
      for (const name of this.ui.statePriority) {
        const st = this.states[name];
        if (this.stateOn[name] && st && st.scale !== undefined) s = st.scale;
      }
      if (s === 1 && !this.mover) return;
      if (!this.mover) this.mover = new Mover(this.el, this);
      this.mover.to({ s }, { stiffness: 520, damping: 0.7 });
    }

    // Short scale pulse (badge value change).
    pulse(peak = 1.15) {
      if (!this.mover) this.mover = new Mover(this.el, this);
      this.mover.set({ s: peak });
      this.mover.to({ s: 1 }, { stiffness: 300, damping: 0.45 });
    }

    // Ask the engine to re-measure this host: we just moved it ourselves.
    kick(force) {
      const s = this.slab;
      if (!s || this.mode !== "engine") return;
      const eng = this.ui.engine;
      try {
        // Engine-coalesced re-measure (<= 1 epoch per frame): call every step.
        if (typeof s.track !== "function" && typeof eng.relayout === "function") { eng.relayout(); return; }
        const now = performance.now();
        if (!force && now - this._lastKick < 110) return;
        this._lastKick = now;
        if (typeof s.track === "function") s.track(450);
        // Legacy: update({}) re-reads the host rect for ~300 ms (public API).
        else eng.update(s, {});
      } catch (e) {}
    }

    // ---- mode switching ----
    _setMode(m) {
      if (m === this.mode) return;
      const prev = this.mode;
      if (prev === "engine") this._detach();
      if (prev === "css") this._cssOff();
      this.mode = m;
      if (m === "engine") {
        if (!this._attach()) {
          this.mode = "css";
          this._cssOn();
        }
      } else if (m === "css") this._cssOn();
      this.el.dataset.lgMode = this.mode;
      if (this.ctrl && prev !== m) this.ctrl._modeChanged && this.ctrl._modeChanged(this);
    }

    _attach() {
      const s = this.el.style;
      this._saved = {
        background: s.background, transition: s.transition, transform: s.transform,
        zIndex: s.zIndex, position: s.position, transformOrigin: s.transformOrigin,
      };
      try {
        const opts = this.engineOpts();
        this.slab = this.ui.engine.attach(this.el, opts);
      } catch (e) {
        console.warn("LiquidGlassUI: attach failed", e);
        this.slab = null;
        return false;
      }
      if (!this.slab) return false;
      this.ui._probe(this.slab);
      if (this.ui.caps.setState) {
        for (const [k, on] of Object.entries(this.stateOn)) if (on) try { this.slab.setState(k, true); } catch (e) {}
      }
      // Legacy engine overwrites inline transition; keep our own motion off it.
      return true;
    }

    _detach() {
      const slab = this.slab;
      if (slab && slab.driven && typeof slab.release === "function") try { slab.release(); } catch (e) {}
      this.slab = null;
      if (slab) try { this.ui.engine.detach(slab); } catch (e) {}
      if (this._saved && !this.ui.caps.restoresStyles) {
        const s = this.el.style;
        for (const [k, v] of Object.entries(this._saved)) s[k] = v || "";
      }
      this._saved = null;
    }

    _cssOn() {
      this.el.classList.add("lg-css");
      this._cssApply();
    }
    _cssApply() {
      const p = this.baseParams();
      this.el.dataset.lgMaterial = p._material;
    }
    _cssOff() {
      this.el.classList.remove("lg-css");
      delete this.el.dataset.lgMaterial;
    }

    destroy() {
      this._setMode("off");
      this.el.classList.remove("lg-ui-host", "lg-css");
      delete this.el.dataset.lgMode;
      this.ui._removeSurface(this);
    }
  }

  function readResponsive(el) {
    let out = null;
    for (const bp of ["sm", "md", "lg"]) {
      const v = el.getAttribute(`data-glass-${bp}`);
      if (v) (out = out || {})[bp] = parseKV(v);
    }
    return out;
  }
  function dataParams(el) {
    const p = parseKV(el.getAttribute("data-glass-params"));
    return p;
  }

  // ============================================================ Controller ==
  class Controller {
    constructor(ui, el, type) {
      this.ui = ui;
      this.el = el;
      this.type = type;
      this.surfaces = [];
      this._ev = {};
      this._cleanup = [];
      ui._ctrls.set(el, this);
      el.setAttribute("data-glass-mounted", type);
    }
    get slabs() { return this.surfaces.map((s) => s.slab).filter(Boolean); }
    surface(el, spec) {
      const s = new Surface(this.ui, el, { priority: +(this.el.dataset.glassPriority || 0), ...spec, ctrl: this });
      this.surfaces.push(s);
      return s;
    }
    listen(t, type, fn, opts) {
      t.addEventListener(type, fn, opts);
      this._cleanup.push(() => t.removeEventListener(type, fn, opts));
    }
    on(evt, fn) {
      (this._ev[evt] = this._ev[evt] || []).push(fn);
      return () => this.off(evt, fn);
    }
    off(evt, fn) {
      const a = this._ev[evt];
      if (a) this._ev[evt] = a.filter((f) => f !== fn);
    }
    emit(evt, detail) {
      for (const f of this._ev[evt] || []) try { f(detail, this); } catch (e) { console.error(e); }
      this.el.dispatchEvent(new CustomEvent(`lg:${evt}`, { detail, bubbles: true }));
    }
    set() {}
    get() {}
    relayout() {}
    _resized() {}
    destroy() {
      for (const f of this._cleanup.splice(0)) try { f(); } catch (e) {}
      for (const s of this.surfaces.splice(0)) s.destroy();
      this.ui._ctrls.delete(this.el);
      this.el.removeAttribute("data-glass-mounted");
      this._destroyed = true;
    }
  }

  // ============================================================== factory ==
  function LiquidGlassUI(engine, options = {}) {
    if (!engine) throw new Error("LiquidGlassUI(engine): engine required");
    if (engine.__lgui) return engine.__lgui;
    injectCss();

    const ui = {
      version: "0.6.0",
      engine,
      accent: options.accent || "#0a84ff",
      materials: MATERIALS,
      statePriority: ["focus", "hover", "open", "selected", "checked", "pressed", "dragging", "disabled"],
      drive: options.drive || "auto", // auto | dom | engine (tabs indicator)
      blurScale: typeof options.blurScale === "number" ? clamp(options.blurScale, 0, 1) : 1,
      _ctrls: new Map(),
      _surfaces: new Set(),
      _surfByEl: new Map(),
      _ev: {},
      _bp: {},
    };
    engine.__lgui = ui;
    Loop.hook(engine);

    // ---------------------------------------------------------- caps ----
    const P = new Set(window.LiquidGlassParams || []);
    const ec = engine.capabilities || (engine.constructor && engine.constructor.capabilities) || {};
    const engineMax =
      typeof ec.maxSlabs === "number" ? ec.maxSlabs :
      typeof engine.maxSlabs === "number" ? engine.maxSlabs :
      typeof engine._maxSlabs === "number" ? engine._maxSlabs :
      engine.options && typeof engine.options.maxSlabs === "number" ? engine.options.maxSlabs :
      // Soft-cap engines (G1+) refuse past engine.maxSlabs (default 4096).
      typeof engine.attach === "function" && /maxSlabs/.test(String(engine.attach)) ? 4096 :
      typeof window.LiquidGlass === "function" && typeof window.LiquidGlass.MAX_SLABS === "number" ? window.LiquidGlass.MAX_SLABS : 16;
    const maxSlabs = typeof options.budget === "number" ? Math.min(options.budget, engineMax) : engineMax;
    const overlay =
      ec.overlay !== undefined ? !!ec.overlay :
      typeof engine._ensureOverlay === "function" ||
      (Array.isArray(engine._layers) && engine._layers.some((l) => l && /overlay/i.test(l.name || "")));
    // G0 stores every new param but the legacy shader renders only the legacy
    // ten; the instanced renderer (G1) lifts the 16-slab cap at the same time,
    // so "renders new params" = explicit capability flag, else cap > 16.
    const newRenderer = ec.renderer ? ec.renderer !== "legacy" : engineMax > 16;
    const LG = window.LiquidGlass || {};
    ui.caps = {
      webgpu: !!navigator.gpu,
      params: P,
      newRenderer,
      frost: ec.frost !== undefined ? !!ec.frost : newRenderer && P.has("frost"),
      tint: ec.tint !== undefined ? !!ec.tint : newRenderer && (P.has("tintAmount") || P.has("tintColor")),
      radius: ec.radius !== undefined ? !!ec.radius : newRenderer && (P.has("radiusTL") || P.has("radius")),
      maxSlabs,
      engineMaxSlabs: engineMax,
      nested: ec.nested !== undefined ? !!ec.nested : engineMax > 16,
      overlay: options.overlay !== undefined ? !!options.overlay : overlay,
      restoresStyles: ec.restoresStyles !== undefined ? !!ec.restoresStyles : typeof LG.INST_FLOATS === "number",
      // Per-slab methods: resolved from the first attached slab (null = unknown).
      setState: null, animateTo: null, setGeometry: null, track: null,
      layoutEvent: typeof engine.on === "function",
      instanceRects: typeof engine.getInstanceRects === "function",
      stats: !!engine.stats,
    };
    if (!ui.caps.tint) document.documentElement.setAttribute("data-lg-notint", "");
    else document.documentElement.removeAttribute("data-lg-notint");
    // Engine drive: explicit capability, or a working animateTo/setGeometry/
    // release trio (runtime probe; any throw disables it).
    ui._canDrive = (slab) => {
      if (ui.drive === "dom" || ui._driveBroken) return false;
      if (ui.drive === "engine") return typeof slab.animateTo === "function";
      if (ec.drive === false) return false;
      return typeof slab.animateTo === "function" && typeof slab.setGeometry === "function" && typeof slab.release === "function";
    };
    ui._probe = (slab) => {
      if (ui.caps.setState !== null || !slab) return;
      ui.caps.setState = typeof slab.setState === "function";
      ui.caps.animateTo = typeof slab.animateTo === "function";
      ui.caps.setGeometry = typeof slab.setGeometry === "function";
      ui.caps.track = typeof slab.track === "function";
    };
    ui._engineFailed = !ui.caps.webgpu;
    ui.forceCss = !!options.forceCss;

    // ---------------------------------------------------- breakpoints ----
    const bpMqs = {};
    for (const [k, q] of Object.entries(BREAKPOINTS)) {
      bpMqs[k] = mq(q);
      ui._bp[k] = bpMqs[k].matches;
    }
    const onBp = () => {
      let changed = false;
      for (const k of Object.keys(bpMqs)) {
        if (ui._bp[k] !== bpMqs[k].matches) changed = true;
        ui._bp[k] = bpMqs[k].matches;
      }
      if (!changed) return;
      for (const s of ui._surfaces) if (s.responsive) s.refresh();
      ui._scheduleLayout();
    };
    for (const m of Object.values(bpMqs)) m.addEventListener && m.addEventListener("change", onBp);
    const onHoverMq = () => { for (const s of ui._surfaces) if (s.hover) s.refresh(); };
    CAN_HOVER.addEventListener && CAN_HOVER.addEventListener("change", onHoverMq);

    // ---------------------------------------------------- registry ----
    ui._addSurface = (s) => {
      ui._surfaces.add(s);
      ui._surfByEl.set(s.el, s);
      ui._ro.observe(s.el, { box: "border-box" });
    };
    ui._removeSurface = (s) => {
      ui._surfaces.delete(s);
      if (ui._surfByEl.get(s.el) === s) ui._surfByEl.delete(s.el);
      ui._ro.unobserve(s.el);
      ui._scheduleAlloc();
    };

    // Visibility + size tracking (one RO for every host). Zero-size hosts are
    // never attached (legacy engines produce NaN for them).
    ui._ro = new ResizeObserver((entries) => {
      let alloc = false;
      const ctrls = new Set();
      for (const e of entries) {
        const s = ui._surfByEl.get(e.target);
        if (!s) continue;
        const bb = e.borderBoxSize && e.borderBoxSize[0];
        const w = bb ? bb.inlineSize : e.target.offsetWidth;
        const h = bb ? bb.blockSize : e.target.offsetHeight;
        const vis = w >= 1 && h >= 1;
        if (vis !== s.visible) alloc = true;
        s.visible = vis;
        s.size = { w, h };
        // Corner radius (legacy fraction or clamped px) depends on size.
        if (vis && s.mode === "engine" && s.slab) s._syncSize();
        if (s.ctrl) ctrls.add(s.ctrl);
      }
      for (const c of ctrls) if (!c._destroyed) c._resized();
      if (alloc) ui._scheduleAlloc();
    });

    // ---------------------------------------------------- allocation ----
    // Decide engine vs css per surface within the engine's slab budget.
    let allocQueued = false;
    ui._scheduleAlloc = () => {
      if (allocQueued) return;
      allocQueued = true;
      queueMicrotask(() => {
        allocQueued = false;
        ui._allocate();
      });
    };
    ui._allocate = () => {
      const caps = ui.caps;
      const engineOk = !ui._engineFailed && !ui.forceCss;
      const want = [];
      for (const s of ui._surfaces) {
        if (!s.visible || !s.el.isConnected) { s._setMode("off"); continue; }
        const overlayCss = s.overlay && !caps.overlay && s.overlayFallback === "css";
        if (!engineOk || s.cssOnly || overlayCss) { s._setMode("css"); continue; }
        want.push(s);
      }
      want.sort((a, b) => b.priority - a.priority || docOrder(a.el, b.el));
      let ours = 0;
      for (const s of ui._surfaces) if (s.mode === "engine") ours++;
      const total = Array.isArray(engine.slabs) ? engine.slabs.length : ours;
      const foreign = Math.max(0, total - ours);
      const avail = Math.max(0, caps.maxSlabs - foreign);
      const chosen = new Set(want.slice(0, avail));
      for (const s of want) if (!chosen.has(s) && s.mode === "engine") s._setMode("css");
      const toAttach = want.filter((s) => chosen.has(s) && s.mode !== "engine").sort((a, b) => docOrder(a.el, b.el));
      // Legacy engines draw the FIRST attached slab on top of overlaps, so
      // attach children before parents there; new engines sort by DOM order.
      if (!caps.nested) toAttach.reverse();
      for (const s of toAttach) s._setMode("engine");
      for (const s of want) if (!chosen.has(s)) s._setMode("css");
      const over = want.length - chosen.size;
      if (over > 0 && !ui._warnedBudget) {
        ui._warnedBudget = true;
        console.info(`LiquidGlassUI: ${want.length} glass surfaces, engine budget ${avail}; ${over} render as CSS glass.`);
      }
      ui.emit("allocate", ui.stats());
    };

    // ---------------------------------------------------- layout ----
    let layoutQueued = 0;
    ui._scheduleLayout = () => {
      if (layoutQueued) return;
      layoutQueued = requestAnimationFrame(() => {
        layoutQueued = 0;
        ui.relayout();
      });
    };
    ui.relayout = () => {
      for (const c of ui._ctrls.values()) if (!c._destroyed) c.relayout();
    };
    const onWinResize = () => ui._scheduleLayout();
    window.addEventListener("resize", onWinResize, { passive: true });
    window.visualViewport && window.visualViewport.addEventListener("resize", onWinResize, { passive: true });
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => ui._scheduleLayout());
    let offLayout = null;
    if (typeof engine.on === "function") {
      try {
        const r = engine.on("layout", () => ui._scheduleLayout());
        offLayout = typeof r === "function" ? r : () => engine.off && engine.off("layout");
      } catch (e) {}
    }

    // ---------------------------------------------------- events ----
    ui.on = (evt, fn) => {
      (ui._ev[evt] = ui._ev[evt] || []).push(fn);
      return () => (ui._ev[evt] = ui._ev[evt].filter((f) => f !== fn));
    };
    ui.emit = (evt, d) => { for (const f of ui._ev[evt] || []) try { f(d); } catch (e) { console.error(e); } };

    // ---------------------------------------------------- engine health ----
    // No WebGPU / adapter failure: every surface becomes CSS glass (the
    // legacy engine leaves hosts transparent with nothing behind them).
    if (!ui.caps.webgpu) ui._engineFailed = true;
    else {
      const readyP = engine.ready && typeof engine.ready.then === "function" ? engine.ready : null;
      if (readyP) readyP.then(() => {
        const b = engine.stats && engine.stats.backend;
        if (b === "none") { ui._engineFailed = true; ui._allocate(); }
      }, () => { ui._engineFailed = true; ui._allocate(); });
      setTimeout(() => {
        const st = engine.stats;
        const ok = readyP ? true : engine.ready === true || !!engine.device;
        if (st && st.backend === "css-fallback") return; // engine styles hosts itself
        if (!ok && !engine.device) {
          ui._engineFailed = true;
          ui._allocate();
        }
      }, 4000);
    }

    // ---------------------------------------------------- helpers ----
    ui.get = (el) => ui._ctrls.get(typeof el === "string" ? document.querySelector(el) : el) || null;

    // Rect the engine last drew for a slab, in viewport CSS px (or null).
    ui.instanceRect = (slab) => {
      if (!slab) return null;
      if (typeof engine.getInstanceRects === "function") {
        try {
          const rs = engine.getInstanceRects();
          const list = Array.isArray(rs) ? rs : rs && typeof rs.get === "function" ? [...rs.values()] : [];
          if (rs && typeof rs.get === "function" && rs.get(slab)) return normRect(rs.get(slab));
          const r = list.find((r) => r && (r.slab === slab || r.host === slab.host || r.el === slab.host || r.element === slab.host));
          if (r) return normRect(r);
        } catch (e) {}
      }
      if (slab._lastRect) return normRect(slab._lastRect);
      return null;
    };
    function normRect(r) {
      const rr = r.rect || r;
      const x = rr.x !== undefined ? rr.x : rr.left, y = rr.y !== undefined ? rr.y : rr.top;
      const w = rr.w !== undefined ? rr.w : rr.width, h = rr.h !== undefined ? rr.h : rr.height;
      return { x, y, w, h };
    }
    // Drift of every engine-mode surface: |instance rect - host gBCR| (px).
    ui.alignment = () => {
      const out = [];
      for (const s of ui._surfaces) {
        if (s.mode !== "engine" || !s.slab) continue;
        const r = ui.instanceRect(s.slab);
        const b = s.el.getBoundingClientRect();
        if (!r) { out.push({ kind: s.kind, id: s.el.id || null, drift: null }); continue; }
        const d = Math.max(Math.abs(r.x - b.left), Math.abs(r.y - b.top), Math.abs(r.x + r.w - b.right), Math.abs(r.y + r.h - b.bottom));
        out.push({ kind: s.kind, id: s.el.id || null, drift: +d.toFixed(2), inView: b.bottom > 0 && b.top < innerHeight });
      }
      return out;
    };
    ui.stats = () => {
      const m = { engine: 0, css: 0, off: 0 };
      for (const s of ui._surfaces) m[s.mode]++;
      return {
        controllers: ui._ctrls.size, surfaces: ui._surfaces.size, ...m,
        budget: ui.caps.maxSlabs, engineSlabs: Array.isArray(engine.slabs) ? engine.slabs.length : null,
        moving: Loop.size,
        motionSync: Loop.synced ? "engine-beforeframe" : "own-raf",
      };
    };
    ui.surfaces = () => [...ui._surfaces];
    ui.Mover = Mover;
    ui.parseKV = parseKV;

    // Move a mounted subtree to a new container (e.g. tabs between the top
    // navbar and the bottom tab bar) and re-detect parent/overlay membership.
    ui.move = (el, container, before = null) => {
      container.insertBefore(el, before);
      const affected = [];
      for (const s of ui._surfaces) if (s.el === el || el.contains(s.el)) affected.push(s);
      affected.sort((a, b) => docOrder(a.el, b.el));
      for (const s of affected) {
        const wasOverlay = s.overlay, wasParent = s.parent;
        s.refreshTopology();
        if (s.mode === "engine" && (wasOverlay !== s.overlay || wasParent !== s.parent)) s._setMode("off");
      }
      ui._scheduleAlloc();
      ui._scheduleLayout();
      const c = ui._ctrls.get(el);
      if (c) requestAnimationFrame(() => c.relayout());
    };

    // =================================================== components ====
    const factories = {};

    // ---------------------------------------------------------- glass ----
    factories.glass = (el, o = {}) => {
      const c = new Controller(ui, el, "glass");
      const dp = dataParams(el);
      let radii = o.radii || null;
      if (typeof dp.radii === "string") radii = dp.radii.trim().split(/[\s,]+/).map(Number);
      delete dp.radii;
      c.surface(el, {
        kind: "glass",
        radii,
        material: o.material || el.dataset.material || "regular",
        params: merge({ refract: 1.0, curve: 7 }, o.params, dp),
        overlay: o.overlay || el.hasAttribute("data-overlay"),
        overlayFallback: "engine",
        priority: +(el.dataset.glassPriority || 0),
      });
      return c;
    };

    // --------------------------------------------------------- button ----
    factories.button = (el, o = {}) => {
      const c = new Controller(ui, el, "button");
      const variant = o.variant || el.dataset.variant || "regular";
      const material = o.material || el.dataset.material || (variant === "prominent" ? "prominent" : "regular");
      if (variant === "prominent" || material === "prominent") el.classList.add("lg-variant-prominent");
      const tint = o.tint || el.dataset.tint;
      if (tint) el.style.setProperty("--lg-accent", tint);
      const s = c.surface(el, {
        kind: "button",
        material,
        params: merge({ refract: 2.3, curve: 5.5, dispersion: 1.3 }, tint ? { tintColor: tint } : null, o.params, dataParams(el)),
        hover: { scale: 1.04, border: 0.5 },
        active: { scale: 0.96, border: 0.3 },
        states: { disabled: { tint: 0.02, border: 0.14, refract: 0.8, opacity: 0.55 } },
        priority: +(el.dataset.glassPriority || 0),
        overlayFallback: "engine",
      });
      const syncDisabled = () => s.setState("disabled", el.disabled || el.getAttribute("aria-disabled") === "true");
      syncDisabled();
      c._attr = syncDisabled;
      c.set = (v) => {
        if (v && v.disabled !== undefined) {
          el.disabled = !!v.disabled;
          syncDisabled();
        }
      };
      return c;
    };

    // ---------------------------------------------------------- badge ----
    factories.badge = (el, o = {}) => {
      const c = new Controller(ui, el, "badge");
      const tint = o.tint || el.dataset.tint;
      const s = c.surface(el, {
        kind: "badge",
        material: o.material || el.dataset.material || "thin",
        params: merge(
          { refract: 0.6, curve: 6, dispersion: 0.3, tint: 0.1, border: 0.3, shadow: { dark: 0, spread: 0.01, thick: 1 }, specular: 0.2 },
          tint ? { tintColor: tint, tintAmount: 0.6 } : null,
          o.params, dataParams(el),
        ),
        tint,
        interactive: false,
        priority: +(el.dataset.glassPriority || 0),
        overlayFallback: "engine",
      });
      if (o.live || el.hasAttribute("data-live")) el.setAttribute("aria-live", "polite");
      c.get = () => el.textContent;
      c.set = (v) => {
        const t = String(v);
        if (el.textContent === t) return;
        el.textContent = t;
        s.pulse(1.18);
        c.emit("change", { value: t });
      };
      return c;
    };

    // ----------------------------------------------------------- card ----
    factories.card = (el, o = {}) => {
      const c = new Controller(ui, el, "card");
      const interactive = o.interactive !== undefined ? o.interactive : el.hasAttribute("data-interactive");
      if (interactive && !el.hasAttribute("tabindex")) el.tabIndex = 0;
      c.surface(el, {
        kind: "card",
        material: o.material || el.dataset.material || "regular",
        params: merge({ curve: 8, dispersion: 1.4 }, o.params, dataParams(el)),
        depthPx: 34,
        hover: interactive ? { scale: 1.015, border: 0.44, shadow: { dark: 0.32, spread: 0.9 } } : undefined,
        focus: interactive ? { border: 0.5 } : undefined,
        priority: +(el.dataset.glassPriority || 0),
        overlayFallback: "engine",
      });
      return c;
    };

    // ---------------------------------------------------------- field ----
    factories.field = (el, o = {}) => {
      const c = new Controller(ui, el, "field");
      el.classList.add("lg-field");
      c.surface(el, {
        kind: "field",
        material: o.material || el.dataset.material || "thin",
        params: merge({ refract: 0.9, curve: 7, dispersion: 0.4 }, o.params, dataParams(el)),
        hover: { border: 0.4 },
        focus: { border: 0.62, tint: 0.11 },
        priority: +(el.dataset.glassPriority || 0),
        overlayFallback: "engine",
      });
      return c;
    };

    // --------------------------------------------------------- toggle ----
    // Track (host, pill) + thumb (child surface, driven). Checked: track tint
    // to accent (engine tintColor, or a DOM fill on legacy engines that sits
    // only left of the thumb so it never covers the thumb's glass).
    factories.toggle = (el, o = {}) => {
      let host = el, input = null;
      if (el.tagName === "INPUT") {
        input = el;
        host = document.createElement("span");
        host.className = el.className;
        el.className = "";
        el.parentNode.insertBefore(host, el);
        host.appendChild(el);
        input.classList.add("lg-toggle-input");
        input.setAttribute("role", "switch");
      } else {
        if (!el.hasAttribute("role")) el.setAttribute("role", "switch");
        if (el.tagName === "BUTTON" && !el.hasAttribute("type")) el.type = "button";
      }
      host.classList.add("lg-toggle");
      const c = new Controller(ui, el, "toggle");
      c.host = host;
      const accent = o.accent || el.dataset.accent || "#30d158";
      host.style.setProperty("--lg-accent", accent);
      const fill = document.createElement("span");
      fill.className = "lg-toggle-fill";
      fill.setAttribute("aria-hidden", "true");
      const thumbEl = document.createElement("span");
      thumbEl.className = "lg-toggle-thumb";
      thumbEl.setAttribute("aria-hidden", "true");
      host.insertBefore(fill, host.firstChild);
      host.appendChild(thumbEl);
      c._cleanup.push(() => { fill.remove(); thumbEl.remove(); });

      const track = c.surface(host, {
        kind: "toggle-track",
        material: o.material || el.dataset.material || "regular",
        params: merge({ refract: 1.2, curve: 6, tintColor: accent, tintAmount: 0 }, dataParams(el)),
        states: { checked: { tintAmount: 0.6, border: 0.4 }, disabled: { tint: 0.02, border: 0.12, opacity: 0.55 } },
        hover: { border: 0.46 },
        overlayFallback: "engine",
      });
      const thumb = c.surface(thumbEl, {
        kind: "toggle-thumb",
        material: "thin",
        params: { curve: 5 },
        interactive: false,
        overlayFallback: "engine",
      });
      const mv = new Mover(thumbEl, thumb);
      thumb.mover = mv;
      // o.thumbRest / o.thumbActive: the thumb's REST and lens (ACTIVE) look
      const liq = makeLiquid(mv, thumb, { scale: 1.3, rest: o.thumbRest, active: o.thumbActive });
      const maxX = () => Math.max(0, (track.size.w || host.offsetWidth) - (thumb.size.w || thumbEl.offsetWidth) - 4);
      const liqStep = mv.onStep;
      mv.onStep = (mm) => {
        if (liqStep) liqStep(mm);
        const x = mv.get("x");
        const m = maxX() || 1;
        fill.style.width = `${r2(x + 12)}px`;
        fill.style.opacity = String(r2(clamp(x / m, 0, 1) * 0.8));
      };
      let checked = input ? input.checked : el.getAttribute("aria-checked") === "true";
      const disabled = () => (input ? input.disabled : el.disabled || el.getAttribute("aria-disabled") === "true");
      function apply(animate) {
        if (input) input.checked = checked;
        (input || el).setAttribute("aria-checked", String(checked));
        track.setState("checked", checked);
        const x = checked ? maxX() : 0;
        if (animate) mv.to({ x }, { stiffness: 420, damping: REDUCED.matches ? 1 : 0.55 });
        else mv.set({ x });
      }
      function setChecked(v, animate = true, fire = true) {
        v = !!v;
        if (v === checked) { apply(animate); return; }
        checked = v;
        apply(animate);
        if (fire) {
          c.emit("change", { checked });
          if (!input) el.dispatchEvent(new Event("change", { bubbles: true }));
        }
      }
      apply(false);
      track.setState("disabled", disabled());

      // Pointer: press = lens, drag = thumb follows, release = snap.
      let drag = null, suppressClick = false;
      c.listen(host, "pointerdown", (e) => {
        if (disabled() || (e.button !== undefined && e.button !== 0)) return;
        drag = { id: e.pointerId, x0: e.clientX, y0: e.clientY, tx: mv.get("x"), moved: false };
        try { host.setPointerCapture(e.pointerId); } catch (err) {}
        liq.activate(true);
      });
      c.listen(host, "pointermove", (e) => {
        if (!drag || e.pointerId !== drag.id) return;
        const dx = e.clientX - drag.x0;
        if (!drag.moved && Math.abs(dx) < 4) {
          // Mostly vertical on touch = a scroll; release the press.
          if (Math.abs(e.clientY - drag.y0) > 10) end(e, true);
          return;
        }
        drag.moved = true;
        mv.to({ x: clamp(drag.tx + dx, 0, maxX()) }, { stiffness: 900, damping: 0.6 });
      });
      function end(e, cancel) {
        if (!drag) return;
        const d = drag;
        drag = null;
        try { host.releasePointerCapture(d.id); } catch (err) {}
        setTimeout(() => liq.activate(false), d.moved ? 0 : 160);
        if (d.moved && !cancel) {
          suppressClick = true;
          setTimeout(() => (suppressClick = false), 0);
          setChecked(mv.get("x") > maxX() / 2);
        } else if (cancel) apply(true);
      }
      c.listen(host, "pointerup", (e) => end(e, false));
      c.listen(host, "pointercancel", (e) => end(e, true));
      c.listen(host, "lostpointercapture", (e) => drag && end(e, false));
      const onClick = (e) => {
        if (input) return;
        if (suppressClick) { e.preventDefault(); return; }
        if (disabled()) return;
        // o.lensOnSwitch: keyboard / click switches also show the lens while
        // the thumb slides (pointer presses already do)
        if (o.lensOnSwitch && !drag) { liq.activate(true); setTimeout(() => liq.activate(false), 220); }
        setChecked(!checked);
      };
      c.listen(el, "click", onClick);
      if (input) c.listen(input, "change", () => { if (!suppressClick) setChecked(input.checked, true, true); else apply(true); });
      c.get = () => checked;
      c.set = (v) => setChecked(typeof v === "object" ? v.checked : v, true, false);
      c.toggle = () => setChecked(!checked);
      c._attr = () => track.setState("disabled", disabled());
      c._resized = () => { if (!mv.moving()) apply(false); };
      c.relayout = () => { if (!mv.moving()) apply(false); };
      return c;
    };

    // --------------------------------------------------------- slider ----
    // Native <input type=range> stays on top (opacity 0) for semantics/input.
    // Thumb geometry = cached track width x value (no layout reads per event).
    factories.slider = (input, o = {}) => {
      if (input.tagName !== "INPUT") throw new Error("slider: expects <input type=range>");
      if (input.type !== "range") input.type = "range";
      const wrap = document.createElement("div");
      wrap.className = "lg-slider " + (input.dataset.wrapClass || "");
      input.parentNode.insertBefore(wrap, input);
      const trackEl = document.createElement("div");
      trackEl.className = "lg-slider-track";
      const fillEl = document.createElement("div");
      fillEl.className = "lg-slider-fill";
      const thumbEl = document.createElement("div");
      thumbEl.className = "lg-slider-thumb";
      trackEl.append(fillEl, thumbEl);
      wrap.append(trackEl, input);
      input.classList.add("lg-slider-input");
      const c = new Controller(ui, input, "slider");
      c.wrap = wrap;
      const accent = o.accent || input.dataset.accent || ui.accent;
      wrap.style.setProperty("--lg-accent", accent);
      c._cleanup.push(() => {
        wrap.parentNode && wrap.parentNode.insertBefore(input, wrap);
        wrap.remove();
        input.classList.remove("lg-slider-input");
      });
      const track = c.surface(trackEl, {
        kind: "slider-track",
        material: o.material || input.dataset.material || "regular",
        params: { refract: 0.8, curve: 6, dispersion: 0.4, tint: 0.06, shadow: { dark: 0.12, spread: 0.3, thick: 4 } },
        interactive: false,
        overlayFallback: "engine",
      });
      const fill = c.surface(fillEl, {
        kind: "slider-fill",
        material: "thin",
        params: { refract: 0.6, curve: 6, tint: 0.1, tintColor: accent, tintAmount: 0.6, shadow: { dark: 0, spread: 0.01, thick: 1 } },
        interactive: false,
        overlayFallback: "engine",
      });
      const thumb = c.surface(thumbEl, {
        kind: "slider-thumb",
        material: "thin",
        params: { curve: 5 },
        interactive: false,
        overlayFallback: "engine",
      });
      const mv = new Mover(thumbEl, thumb);
      thumb.mover = mv;
      // Y is fixed by CSS (glued to the track line); only X moves.
      const liq = makeLiquid(mv, thumb, { scale: 1.38 });
      let W = 0; // cached track width (dropped on layout)
      const TW = 36;
      const frac = () => {
        const min = +input.min || 0, max = input.max === "" ? 100 : +input.max;
        return max > min ? clamp((+input.value - min) / (max - min), 0, 1) : 0;
      };
      const trackW = () => (W || (W = track.size.w || trackEl.offsetWidth));
      // Fill follows the (spring) thumb, so fill end and lens never separate.
      const userStep = mv.onStep;
      mv.onStep = (m) => { fillEl.style.width = `${r2(m.get("x") + 8)}px`; if (userStep) userStep(m); };
      function place(animate) {
        const x = frac() * Math.max(0, trackW() - TW);
        if (animate) mv.to({ x }, { stiffness: 700, damping: REDUCED.matches ? 1 : 0.55 });
        else mv.set({ x });
      }
      place();
      // Sync on input: write before the engine's next frame (no lag).
      c.listen(input, "input", () => {
        place(true);
        c.emit("input", { value: +input.value });
      });
      c.listen(input, "change", () => c.emit("change", { value: +input.value }));
      let dragId = null;
      c.listen(input, "pointerdown", (e) => {
        if (input.disabled) return;
        dragId = e.pointerId;
        liq.activate(true);
      });
      const endDrag = (e) => {
        if (dragId === null || (e && e.pointerId !== dragId)) return;
        dragId = null;
        liq.activate(false);
      };
      c.listen(input, "pointerup", endDrag);
      c.listen(input, "pointercancel", endDrag);
      c.listen(window, "pointerup", endDrag);
      c.listen(input, "blur", () => endDrag());
      c.get = () => +input.value;
      c.set = (v) => {
        input.value = String(typeof v === "object" ? v.value : v);
        place();
      };
      c._resized = () => { W = 0; if (!mv.moving()) place(); };
      c.relayout = () => { W = 0; if (!mv.moving()) place(); };
      return c;
    };

    // ----------------------------------------------------------- tabs ----
    // Bar (host) + indicator (driven child surface). Tabs themselves are plain
    // DOM. Selection is a named state (`selected`), not focus.
    factories.tabs = (el, o = {}) => {
      const c = new Controller(ui, el, "tabs");
      el.classList.add("lg-tabs");
      if (!el.hasAttribute("role")) el.setAttribute("role", "tablist");
      const vertical = (o.orientation || el.getAttribute("aria-orientation")) === "vertical";
      const ind = document.createElement("span");
      ind.className = "lg-tabs-indicator";
      ind.setAttribute("aria-hidden", "true");
      el.insertBefore(ind, el.firstChild);
      c._cleanup.push(() => ind.remove());
      const tabsOf = () => [...el.children].filter((n) => n.getAttribute && n.getAttribute("role") === "tab");
      for (const t of tabsOf()) if (t.tagName === "BUTTON" && !t.hasAttribute("type")) t.type = "button";

      const bar = c.surface(el, {
        kind: "tabs-bar",
        material: o.material || el.dataset.material || "regular",
        params: merge({ refract: 1.1, curve: 6.5, dispersion: 0.6 }, dataParams(el)),
        priority: +(el.dataset.glassPriority || 0),
        overlayFallback: "engine",
      });
      const indicator = c.surface(ind, {
        kind: "tabs-indicator",
        material: o.indicatorMaterial || "clear",
        params: { curve: 5 },
        interactive: false,
        overlayFallback: "engine",
      });
      const mv = new Mover(ind, indicator);
      indicator.mover = mv;
      const rc = !!o.refractContent;
      // refractContent look: TAB_TUNE defaults < o.tune < legacy content* options
      const T = rc ? { ...TAB_TUNE, ...(o.tune || {}) } : null;
      if (rc) for (const [k, v] of [["scale", o.contentScale], ["round", o.contentRound], ["hold", o.contentHold], ["refract", o.contentRefract], ["dispersion", o.contentDispersion]]) if (v !== undefined) T[k] = v;
      const activeOf = () => ({ contentMix: 1, dispersion: T.dispersion, refract: T.refract, tint: T.tint, ...(T.frost >= 0 ? { frost: T.frost } : {}), ...(T.tintAmount >= 0 ? { tintAmount: T.tintAmount } : {}), specular: T.specular, specularAngle: -90, shadow: { dark: T.shadowDark, spread: T.shadowSpread, thick: T.shadowThick } });
      const liq = makeLiquid(mv, indicator, {
        // content lens: the pill bulges past the bar's outline (iOS 26 style)
        scale: rc ? T.scale : 1.18,
        rest: { tint: 0.16, frost: 6, blur: 0.8, ...(rc ? { contentMix: 0, specular: 0.55, specularAngle: -45 } : null) },
        active: rc ? activeOf() : undefined,
        growStiffness: rc ? T.grow : undefined,
        releaseStiffness: rc ? T.release : undefined,
      });
      c.barSurface = bar;
      if (rc) (mv.liquidRound = T.round), (mv.liquidGrowY = T.growY), (mv.liquidClampX = T.clampX), (mv.liquidEndOverhang = T.endOverhang), tabContent(c, el, bar, indicator, liq, tabsOf, o, T, activeOf);
      let selected = null;
      let engineDrive = null; // decided at first move

      const rectOf = (t) => ({ x: t.offsetLeft, y: t.offsetTop, w: t.offsetWidth, h: t.offsetHeight });
      function useEngineDrive() {
        if (engineDrive !== null) return engineDrive;
        return (engineDrive = false); // unified: Mover routes through animateTo
        // eslint-disable-next-line no-unreachable
        if (ui.drive === "dom" || !indicator.slab) return false;
        engineDrive = typeof indicator.slab.animateTo === "function" && (ui.drive === "engine" || (ui.drive === "auto" && !!(engine.capabilities && engine.capabilities.drive)));
        return engineDrive;
      }
      function moveTo(t, animate) {
        if (!t) return;
        const r = rectOf(t);
        if (indicator.mode === "engine" && useEngineDrive()) {
          try {
            if (animate && !REDUCED.matches) indicator.slab.animateTo({ rectOf: t }, { stiffness: 380, damping: 0.8 });
            else if (typeof indicator.slab.setGeometry === "function") indicator.slab.setGeometry({ rectOf: t });
            else indicator.slab.animateTo({ rectOf: t }, { stiffness: 2000, damping: 1 });
            verify(t);
            return;
          } catch (e) {
            console.warn("LiquidGlassUI: engine-driven tabs failed, using DOM motion", e);
            engineDrive = false;
          }
        }
        const v = { x: r.x, y: r.y, w: r.w, h: r.h };
        // Mid-animation layout changes retarget the spring; at rest we snap.
        if (animate) {
          // Travel = brief ACTIVE pulse + wobbly arrival.
          liq.activate(true);
          clearTimeout(c._relT);
          c._relT = setTimeout(() => { if (!scrub) liq.activate(false); }, rc ? T.hold : 180);
          mv.to(v, { stiffness: 360, damping: REDUCED.matches ? 1 : 0.55 });
        }
        else if (mv.moving()) mv.to(v, { stiffness: 600, damping: 1 });
        else mv.set(v);
      }
      // Engine-driven path sanity check: fall back to DOM motion if the
      // indicator does not end up on the tab.
      let verifyT = 0;
      function verify(t) {
        clearTimeout(verifyT);
        verifyT = setTimeout(() => {
          if (!t.isConnected || !ind.isConnected) return;
          const a = ind.getBoundingClientRect(), b = t.getBoundingClientRect();
          if (Math.abs(a.left - b.left) > 2 || Math.abs(a.width - b.width) > 2) {
            console.warn("LiquidGlassUI: slab.animateTo({rectOf}) did not land on the tab; switching to DOM motion.");
            engineDrive = false;
            moveTo(t, false);
          }
        }, 1200);
      }
      c._cleanup.push(() => clearTimeout(verifyT));

      function select(value, { animate = true, focus = false, fire = true } = {}) {
        const tabs = tabsOf();
        let t = typeof value === "number" ? tabs[value] : tabs.find((x) => (x.dataset.value || x.textContent.trim()) === value);
        if (!t && value && value.nodeType === 1) t = value;
        if (!t || t.disabled) return;
        const changed = t !== selected;
        selected = t;
        for (const x of tabs) {
          const on = x === t;
          x.setAttribute("aria-selected", String(on));
          x.tabIndex = on ? 0 : -1;
          x.classList.toggle("is-selected", on);
          const pid = x.getAttribute("aria-controls");
          if (pid && o.panels !== false) {
            const p = document.getElementById(pid);
            if (p) p.hidden = !on;
          }
        }
        if (focus) t.focus({ preventScroll: true });
        moveTo(t, animate && indicator.visible);
        if (changed && fire) c.emit("change", { value: t.dataset.value || t.textContent.trim(), index: tabs.indexOf(t), tab: t });
      }
      c.select = select;
      c.get = () => (selected ? selected.dataset.value || selected.textContent.trim() : null);
      c.set = (v) => select(v && v.value !== undefined ? v.value : v, { fire: false });

      // Click / keyboard (roving tabindex, arrows, Home/End).
      c.listen(el, "click", (e) => {
        if (scrub && scrub.moved) return;
        const t = e.target.closest && e.target.closest("[role=tab]");
        if (t && el.contains(t)) select(t, { animate: true });
      });
      c.listen(el, "keydown", (e) => {
        const tabs = tabsOf().filter((t) => !t.disabled);
        const i = tabs.indexOf(document.activeElement);
        if (i < 0) return;
        const next = vertical ? "ArrowDown" : "ArrowRight", prev = vertical ? "ArrowUp" : "ArrowLeft";
        let j = -1;
        if (e.key === next) j = (i + 1) % tabs.length;
        else if (e.key === prev) j = (i - 1 + tabs.length) % tabs.length;
        else if (e.key === "Home") j = 0;
        else if (e.key === "End") j = tabs.length - 1;
        if (j < 0) return;
        e.preventDefault();
        select(tabs[j], { animate: true, focus: true });
      });

      // Pointer-drag the indicator to scrub between tabs.
      let scrub = null;
      c.listen(el, "pointerdown", (e) => {
        const t = e.target.closest && e.target.closest("[role=tab]");
        if (!t || t !== selected || (e.button !== undefined && e.button !== 0)) return;
        if (useEngineDrive()) return; // engine owns indicator geometry
        if (vertical) return; // scrubbing is horizontal only
        scrub = { id: e.pointerId, x0: e.clientX, y0: e.clientY, sx: mv.get("x"), moved: false };
      });
      c.listen(el, "pointermove", (e) => {
        if (!scrub || e.pointerId !== scrub.id) return;
        const dx = e.clientX - scrub.x0;
        if (!scrub.moved) {
          if (Math.abs(e.clientY - scrub.y0) > 10 && Math.abs(dx) < 6) { scrub = null; return; }
          if (Math.abs(dx) < 6) return;
          scrub.moved = true;
          try { el.setPointerCapture(e.pointerId); } catch (err) {}
          liq.activate(true);
        }
        // Clamp the CENTRE so the lensed bubble (round x height wide, centred
        // on the pill) can reach both bar ends whatever the origin tab's width.
        // Clamping the pill box let only a narrow origin (Home) reach the ends.
        const w = mv.get("w"), bw = mv.liquidRound ? Math.min(w, mv.get("h") * mv.liquidRound) : w;
        const minX = 4 - (w - bw) / 2, maxX = el.clientWidth - 4 - (w + bw) / 2;
        mv.to({ x: clamp(scrub.sx + dx, minX, Math.max(minX, maxX)) }, { stiffness: 900, damping: 0.6 });
      });
      const endScrub = (e) => {
        if (!scrub || (e && e.pointerId !== scrub.id)) return;
        const s = scrub;
        liq.activate(false);
        if (s.moved) {
          const cx = mv.get("x") + mv.get("w") / 2;
          let best = null, bd = 1e9;
          for (const t of tabsOf()) {
            const d = Math.abs(t.offsetLeft + t.offsetWidth / 2 - cx);
            if (d < bd && !t.disabled) { bd = d; best = t; }
          }
          setTimeout(() => (scrub = null), 0);
          select(best, { animate: true });
        } else scrub = null;
      };
      c.listen(el, "pointerup", endScrub);
      c.listen(el, "pointercancel", endScrub);

      // Initial selection.
      const tabs = tabsOf();
      const initial = tabs.find((t) => t.getAttribute("aria-selected") === "true") || tabs.find((t) => t.dataset.value === el.dataset.value) || tabs[0];
      select(initial, { animate: false, fire: false });
      c._resized = () => { if (c._pin != null && c.pin) return c.pin(true, c._pin); if (!scrub && selected) moveTo(selected, false); };
      c.relayout = () => { if (c._pin != null && c.pin) return c.pin(true, c._pin); if (!scrub && selected) moveTo(selected, false); };
      c._modeChanged = (s) => { if (s === indicator) { engineDrive = null; if (selected) moveTo(selected, false); } };
      return c;
    };
    factories.segmented = factories.tabs;

    // --------------------------------------------------------- navbar ----
    factories.navbar = (el, o = {}) => {
      const c = new Controller(ui, el, "navbar");
      c.surface(el, {
        kind: "navbar",
        material: o.material || el.dataset.material || "regular",
        params: merge({ refract: 1.4, curve: 6.5, dispersion: 1.4, shadow: { dark: 0.2, spread: 0.5, thick: 3.5 } }, dataParams(el)),
        overlay: true,
        overlayFallback: "engine", // refraction matters more than DOM frosting
        priority: 100,
      });
      if (!el.hasAttribute("role") && el.tagName !== "NAV") el.setAttribute("role", "navigation");
      // Optional compact-on-scroll (instant class toggle: no CSS size
      // transition, so the engine never chases an animating host).
      if (o.collapse || el.hasAttribute("data-collapse")) {
        let lastY = scrollY;
        c.listen(window, "scroll", () => {
          const y = scrollY;
          if (Math.abs(y - lastY) < 24) return;
          el.classList.toggle("is-compact", y > lastY && y > 120);
          lastY = y;
        }, { passive: true });
      }
      return c;
    };
    factories.tabbar = factories.navbar;

    // ---------------------------------------------------------- sheet ----
    // Bottom sheet (< 640 px, top-only radii, detents = fractions of the
    // visual viewport height) or centred modal (>= 640 px). Not a top-layer
    // <dialog>: the overlay glass canvas must be able to sit above the scrim.
    const sheetMq = mq(BREAKPOINTS.sm);
    factories.sheet = (el, o = {}) => {
      const c = new Controller(ui, el, "sheet");
      el.classList.add("lg-sheet");
      if (!el.hasAttribute("role")) el.setAttribute("role", "dialog");
      const modal = o.modal !== undefined ? o.modal : el.dataset.modal !== "false";
      if (modal) el.setAttribute("aria-modal", "true");
      if (!el.id) el.id = uid("lg-sheet");
      const detents = (o.detents || (el.dataset.detents || "0.5,0.92").split(",").map(Number))
        .filter((d) => d > 0 && d <= 1).sort((a, b) => a - b);
      // Structure: handle + content wrapper (moves the author's children).
      const handle = document.createElement("div");
      handle.className = "lg-sheet-handle";
      handle.setAttribute("aria-hidden", "true");
      const content = document.createElement("div");
      content.className = "lg-sheet-content lg-sheet-body";
      while (el.firstChild) content.appendChild(el.firstChild);
      el.append(handle, content);
      let scrim = null;
      if (modal) {
        scrim = document.createElement("div");
        scrim.className = "lg-scrim";
        scrim.setAttribute("aria-hidden", "true");
        document.body.appendChild(scrim);
        c._cleanup.push(() => scrim.remove());
      }
      const s = c.surface(el, {
        kind: "sheet",
        material: o.material || el.dataset.material || "thick",
        params: merge({ curve: 9, dispersion: 0.5, shadow: { dark: 0.35, spread: 0.5, thick: 3 } }, dataParams(el)),
        depthPx: 26,
        overlay: true,
        overlayFallback: "css",
        priority: 90,
      });
      const mv = new Mover(el, s);
      s.mover = mv;
      let open = false, trigger = null, layout = null, detent = detents[detents.length - 1];
      const vvh = () => (window.visualViewport ? window.visualViewport.height : innerHeight);
      const place = o.place || el.dataset.place || "center";
      function applyLayout() {
        layout = sheetMq.matches ? "bottom" : place === "side" ? "side" : "modal";
        el.dataset.lgLayout = layout;
        s.radii = layout === "bottom" ? [28, 28, 0, 0] : null;
        if (layout === "bottom") el.style.height = `${Math.round(vvh() * detents[detents.length - 1])}px`;
        else el.style.height = "";
      }
      const sheetH = () => el.offsetHeight || vvh() * detents[detents.length - 1];
      const yFor = (d) => Math.max(0, sheetH() - vvh() * d);
      const inertSet = [];
      function setInert(on) {
        if (!modal) return;
        if (on) {
          for (const n of document.body.children) {
            if (n === el || n === scrim || n.tagName === "SCRIPT" || n.tagName === "CANVAS" || n.inert) continue;
            if (n.contains(el)) continue;
            n.inert = true;
            inertSet.push(n);
          }
        } else for (const n of inertSet.splice(0)) n.inert = false;
      }
      function show(src) {
        if (open) return;
        open = true;
        trigger = src || document.activeElement;
        applyLayout();
        el.classList.add("is-open");
        if (scrim) {
          scrim.style.display = "block";
          requestAnimationFrame(() => scrim.classList.add("is-open"));
        }
        setInert(true);
        content.style.opacity = "0";
        if (layout === "bottom") {
          mv.set({ x: 0, y: sheetH() + 24, s: 1 });
          const od = +(o.openDetent || el.dataset.openDetent || 0);
          detent = od && detents.includes(od) ? od : detents.find((d) => d >= 0.5) || detents[detents.length - 1];
          mv.to({ y: yFor(detent) }, { stiffness: 340, damping: 0.86 });
        } else {
          // Liquid emergence from the trigger's rect.
          const b = el.getBoundingClientRect();
          let x = 0, y = 40, sc = 0.6;
          if (trigger && trigger.getBoundingClientRect && trigger.isConnected) {
            const t = trigger.getBoundingClientRect();
            x = t.left + t.width / 2 - (b.left + b.width / 2);
            y = t.top + t.height / 2 - (b.top + b.height / 2);
            sc = clamp(Math.max(t.width / b.width, t.height / b.height), 0.15, 0.9);
          }
          mv.set({ x, y, s: sc });
          mv.to({ x: 0, y: 0, s: 1 }, { stiffness: 300, damping: 0.8 });
        }
        requestAnimationFrame(() => (content.style.opacity = "1"));
        const f = content.querySelector("[autofocus],button,[href],input,select,textarea,[tabindex]:not([tabindex='-1'])");
        setTimeout(() => (f || el).focus({ preventScroll: true }), 30);
        if (!el.hasAttribute("tabindex")) el.tabIndex = -1;
        c.emit("open", {});
      }
      function hide() {
        if (!open) return;
        open = false;
        content.style.opacity = "0";
        if (scrim) scrim.classList.remove("is-open");
        if (layout === "bottom") mv.to({ y: sheetH() + 24 }, { stiffness: 380, damping: 1 });
        else {
          let x = 0, y = 40, sc = 0.6;
          const b = el.getBoundingClientRect();
          if (trigger && trigger.isConnected && trigger.getBoundingClientRect) {
            const t = trigger.getBoundingClientRect();
            x = t.left + t.width / 2 - (b.left + b.width / 2 - mv.get("x"));
            y = t.top + t.height / 2 - (b.top + b.height / 2 - mv.get("y"));
            sc = clamp(Math.max(t.width / b.width, t.height / b.height), 0.15, 0.9);
          }
          mv.to({ x, y, s: sc }, { stiffness: 420, damping: 1 });
        }
        setInert(false);
        const tr = trigger;
        mv.onSettle = () => {
          mv.onSettle = null;
          if (open) return;
          el.classList.remove("is-open"); // display:none -> RO -> glass detached
          if (scrim) scrim.style.display = "none";
          mv.set({ x: 0, y: 0, s: 1 });
        };
        if (tr && tr.focus && tr.isConnected) tr.focus({ preventScroll: true });
        c.emit("close", {});
      }
      c.open = show;
      c.close = hide;
      c.toggle = (src) => (open ? hide() : show(src));
      c.get = () => open;
      c.set = (v) => (v ? show() : hide());
      c.isOpen = () => open;
      if (scrim) c.listen(scrim, "click", hide);
      c.listen(el, "click", (e) => { if (e.target.closest && e.target.closest("[data-glass-close]")) hide(); });
      c.listen(document, "keydown", (e) => {
        if (!open) return;
        if (e.key === "Escape") { e.preventDefault(); hide(); return; }
        if (e.key === "Tab" && modal) {
          const f = [...el.querySelectorAll("button,[href],input,select,textarea,[tabindex]:not([tabindex='-1'])")].filter((n) => !n.disabled && n.offsetParent !== null);
          if (!f.length) return;
          const first = f[0], last = f[f.length - 1];
          if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
          else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
        }
      });
      // Drag handle -> detents with velocity projection.
      let drag = null;
      const dragStart = (e) => {
        if (layout !== "bottom" || !open) return;
        drag = { id: e.pointerId, y0: e.clientY, sy: mv.get("y"), t: performance.now(), lastY: e.clientY, v: 0 };
        try { e.currentTarget.setPointerCapture(e.pointerId); } catch (err) {}
      };
      const dragMove = (e) => {
        if (!drag || e.pointerId !== drag.id) return;
        const now = performance.now();
        const dt = Math.max(1, now - drag.t);
        drag.v = 0.7 * drag.v + 0.3 * (((e.clientY - drag.lastY) / dt) * 1000);
        drag.t = now;
        drag.lastY = e.clientY;
        const y = drag.sy + (e.clientY - drag.y0);
        mv.set({ y: y < 0 ? y * 0.3 : y }); // rubber-band above the top detent
      };
      const dragEnd = (e) => {
        if (!drag || (e && e.pointerId !== drag.id)) return;
        const proj = mv.get("y") + drag.v * 0.18;
        drag = null;
        let best = null, bd = 1e9;
        for (const d of detents) {
          const dd = Math.abs(yFor(d) - proj);
          if (dd < bd) { bd = dd; best = d; }
        }
        if (proj > yFor(detents[0]) + vvh() * detents[0] * 0.45) { hide(); return; }
        detent = best;
        mv.to({ y: yFor(best) }, { stiffness: 380, damping: 0.85 });
      };
      for (const t of [handle]) {
        c.listen(t, "pointerdown", dragStart);
        c.listen(t, "pointermove", dragMove);
        c.listen(t, "pointerup", dragEnd);
        c.listen(t, "pointercancel", dragEnd);
      }
      c.setDetent = (d) => { if (open && layout === "bottom") { detent = d; mv.to({ y: yFor(d) }); } };
      c.relayout = () => {
        if (!open) return;
        const prev = layout;
        applyLayout();
        if (layout === "bottom") mv[mv.moving() ? "to" : "set"]({ x: 0, y: yFor(detent), s: 1 });
        else if (prev !== layout) mv.set({ x: 0, y: 0, s: 1 });
        s.refresh();
      };
      const onMq = () => c.relayout();
      sheetMq.addEventListener && sheetMq.addEventListener("change", onMq);
      c._cleanup.push(() => sheetMq.removeEventListener && sheetMq.removeEventListener("change", onMq));
      applyLayout();
      return c;
    };
    factories.modal = factories.sheet;

    // -------------------------------------------------------- popover ----
    factories.popover = (el, o = {}) => {
      const c = new Controller(ui, el, "popover");
      el.classList.add("lg-popover");
      if (!el.id) el.id = uid("lg-pop");
      const s = c.surface(el, {
        kind: "popover",
        material: o.material || el.dataset.material || "regular",
        params: merge({ curve: 8, shadow: { dark: 0.3, spread: 0.5, thick: 3 } }, dataParams(el)),
        depthPx: 22,
        overlay: true,
        overlayFallback: "css",
        priority: 80,
      });
      const mv = new Mover(el, s);
      s.mover = mv;
      let open = false, anchor = null;
      function position() {
        if (!anchor) return;
        const fixed = hasFixedAncestor(anchor);
        el.dataset.lgAttach = fixed ? "fixed" : "doc";
        const a = anchor.getBoundingClientRect();
        const w = el.offsetWidth, h = el.offsetHeight;
        const gap = 10;
        let left = clamp(a.right - w, 8, innerWidth - w - 8);
        let top = a.bottom + gap;
        if (top + h > innerHeight - 8 && a.top - gap - h > 8) top = a.top - gap - h;
        if (!fixed) { left += scrollX; top += scrollY; }
        el.style.left = `${Math.round(left)}px`;
        el.style.top = `${Math.round(top)}px`;
      }
      function show(src) {
        if (open) return;
        open = true;
        anchor = src || anchor || document.querySelector(`[data-glass-target="#${el.id}"]`);
        el.classList.add("is-open");
        position();
        if (anchor) anchor.setAttribute("aria-expanded", "true");
        // Emerge from the anchor.
        const b = el.getBoundingClientRect();
        let x = 0, y = -10;
        if (anchor) {
          const a = anchor.getBoundingClientRect();
          x = a.left + a.width / 2 - (b.left + b.width / 2);
          y = a.top + a.height / 2 - (b.top + b.height / 2);
        }
        mv.set({ x: x * 0.6, y: y * 0.6, s: 0.4 });
        mv.to({ x: 0, y: 0, s: 1 }, { stiffness: 420, damping: 0.78 });
        const f = el.querySelector("button,[href],input,[tabindex]:not([tabindex='-1'])");
        setTimeout(() => f && f.focus({ preventScroll: true }), 30);
        c.emit("open", {});
      }
      function hide(returnFocus = true) {
        if (!open) return;
        open = false;
        if (anchor) anchor.setAttribute("aria-expanded", "false");
        mv.to({ s: 0.4, y: -8 }, { stiffness: 520, damping: 1 });
        mv.onSettle = () => {
          mv.onSettle = null;
          if (open) return;
          el.classList.remove("is-open");
          mv.set({ x: 0, y: 0, s: 1 });
        };
        if (returnFocus && anchor && el.contains(document.activeElement)) anchor.focus({ preventScroll: true });
        c.emit("close", {});
      }
      c.open = show;
      c.close = hide;
      c.toggle = (src) => (open ? hide() : show(src));
      c.get = () => open;
      c.set = (v) => (v ? show() : hide());
      c.listen(document, "pointerdown", (e) => {
        if (!open) return;
        if (el.contains(e.target) || (anchor && anchor.contains(e.target))) return;
        hide(false);
      }, true);
      c.listen(document, "keydown", (e) => { if (open && e.key === "Escape") { e.preventDefault(); hide(); } });
      c.listen(el, "click", (e) => { if (e.target.closest && e.target.closest("[data-glass-close],[role=menuitem]")) hide(); });
      c.relayout = () => { if (open) position(); };
      return c;
    };
    factories.menu = factories.popover;
    factories.tooltip = factories.popover;
    factories.search = factories.field;
    factories.switch = factories.toggle;
    factories.range = factories.slider;

    // Public factories: ui.button(el, opts) etc.
    for (const [name, f] of Object.entries(factories)) {
      ui[name] = (el, opts) => {
        el = typeof el === "string" ? document.querySelector(el) : el;
        if (!el) throw new Error(`LiquidGlassUI.${name}: element not found`);
        const existing = ui._ctrls.get(el);
        if (existing) return existing;
        const c = f(el, opts || {});
        ui._scheduleAlloc();
        return c;
      };
    }
    ui.types = Object.keys(factories);

    // ---------------------------------------------------- declarative ----
    // Triggers: <button data-glass-target="#sheet"> opens/toggles a sheet or popover.
    const onTriggerClick = (e) => {
      const t = e.target.closest && e.target.closest("[data-glass-target]");
      if (!t) return;
      const c = ui.get(t.getAttribute("data-glass-target"));
      if (c && typeof c.toggle === "function") {
        e.preventDefault();
        c.toggle(t);
      }
    };
    document.addEventListener("click", onTriggerClick);

    let mo = null;
    ui.mount = (root = document, { observe = true } = {}) => {
      const scope = root === document ? document.documentElement : root;
      const els = [];
      if (scope.matches && scope.matches("[data-glass]")) els.push(scope);
      els.push(...scope.querySelectorAll("[data-glass]"));
      const out = [];
      for (const el of els) {
        if (ui._ctrls.has(el)) continue;
        const type = el.getAttribute("data-glass") || "glass";
        const f = factories[type];
        if (!f) { console.warn(`LiquidGlassUI: unknown data-glass="${type}"`); continue; }
        try { out.push(ui[type](el)); } catch (e) { console.error("LiquidGlassUI: mount failed for", el, e); }
      }
      if (observe && !mo) {
        mo = new MutationObserver((recs) => {
          const added = [];
          let removed = false;
          for (const r of recs) {
            if (r.type === "attributes") {
              const c = ui._ctrls.get(r.target);
              if (c && c._attr) c._attr();
              continue;
            }
            for (const n of r.addedNodes) if (n.nodeType === 1) added.push(n);
            if (r.removedNodes.length) removed = true;
          }
          if (removed) {
            for (const [el, c] of [...ui._ctrls]) {
              const host = c.wrap || c.host || el;
              if (!el.isConnected && !host.isConnected) c.destroy();
            }
            ui._scheduleAlloc();
          }
          for (const n of added) if (n.isConnected && (n.matches("[data-glass]") || n.querySelector("[data-glass]"))) ui.mount(n, { observe: false });
        });
        mo.observe(document.documentElement, {
          childList: true, subtree: true, attributes: true,
          attributeFilter: ["disabled", "aria-disabled"],
        });
      }
      ui._scheduleAlloc();
      return out;
    };
    ui.unmount = (root = document) => {
      for (const [el, c] of [...ui._ctrls]) if (root === document || root.contains(el)) c.destroy();
    };
    ui.destroy = () => {
      ui.unmount(document);
      mo && mo.disconnect();
      mo = null;
      ui._ro.disconnect();
      window.removeEventListener("resize", onWinResize);
      window.visualViewport && window.visualViewport.removeEventListener("resize", onWinResize);
      document.removeEventListener("click", onTriggerClick);
      for (const m of Object.values(bpMqs)) m.removeEventListener && m.removeEventListener("change", onBp);
      CAN_HOVER.removeEventListener && CAN_HOVER.removeEventListener("change", onHoverMq);
      offLayout && offLayout();
      delete engine.__lgui;
    };
    return ui;
  }

  LiquidGlassUI.materials = MATERIALS;
  LiquidGlassUI.breakpoints = BREAKPOINTS;
  LiquidGlassUI.parseKV = parseKV;
  LiquidGlassUI.LEGACY_KEYS = LEGACY_KEYS;
  window.LiquidGlassUI = LiquidGlassUI;
})();
