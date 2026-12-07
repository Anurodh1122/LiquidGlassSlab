// backgrounds.js: seeded procedural backgrounds for the liquid-glass demo pages.
//
//   LGBackgrounds.paint(canvas, { kind, seed, cssW, cssH, maxTex, bandH })
//     -> { canvas, kind, seed, scale, width, height, ms }
//
// The canvas covers a page of cssW x cssH CSS px. Every painter draws in CSS px
// (ctx is pre-scaled), so a fish or a grid cell is the same CSS size at any
// texture resolution. The texture is capped at `maxTex` px on the long side
// (default 4096). Everything is deterministic for a given (kind, seed, cssW,
// cssH): there is no Math.random and no time input.
//
// kinds:
//   coral    underwater reef: water depth gradient, god rays, caustics, rock
//            ledges with branching / fan / brain / table / tube corals,
//            anemones, seaweed, fish schools with scale hatching, bubbles,
//            marine snow, a sand floor with ripple lines.
//   grid     1px/2px line grid at 24/96 CSS px, labelled every 192 px.
//   stripes  vertical + diagonal high-contrast stripes in alternating colours.
//   checker  black/white checkerboard + concentric-ring targets.
//   text     repeated large and small type ("LIQUID GLASS 0123").
//   mixed    page bands (bandH tall) cycling through all of the above.
(function () {
  "use strict";

  // ---------- seeded PRNG ----------
  function mulberry32(a) {
    a = a >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function hashSeed(seed, salt) {
    let h = 2166136261 ^ (seed | 0);
    const s = String(salt);
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
    return h >>> 0;
  }
  function makeRng(seed, salt) {
    const r = mulberry32(hashSeed(seed, salt));
    const rng = () => r();
    rng.range = (a, b) => a + (b - a) * r();
    rng.int = (a, b) => Math.floor(a + (b - a + 1) * r());
    rng.pick = (arr) => arr[Math.floor(r() * arr.length)];
    rng.chance = (p) => r() < p;
    return rng;
  }

  const TAU = Math.PI * 2;
  const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
  const lerp = (a, b, t) => a + (b - a) * t;

  function hsl(h, s, l, a = 1) {
    return `hsla(${h.toFixed(1)},${s.toFixed(1)}%,${l.toFixed(1)}%,${a})`;
  }

  // =====================================================================
  // CORAL REEF
  // =====================================================================

  // Caustics tile: Worley F2-F1 thin bright web, wrapped so it tiles.
  let _causticCache = null;
  function causticTile(seed) {
    if (_causticCache && _causticCache.seed === seed) return _causticCache.canvas;
    const N = 256;
    const c = document.createElement("canvas");
    c.width = c.height = N;
    const ctx = c.getContext("2d");
    const img = ctx.createImageData(N, N);
    const rng = makeRng(seed, "caustic");
    const P = [];
    for (let i = 0; i < 28; i++) P.push([rng() * N, rng() * N]);
    // 3x3 wrapped copies so distances tile seamlessly.
    const Q = [];
    for (const [x, y] of P)
      for (let ox = -1; ox <= 1; ox++)
        for (let oy = -1; oy <= 1; oy++) Q.push([x + ox * N, y + oy * N]);
    for (let y = 0; y < N; y++) {
      for (let x = 0; x < N; x++) {
        let f1 = 1e9, f2 = 1e9;
        for (let i = 0; i < Q.length; i++) {
          const dx = Q[i][0] - x, dy = Q[i][1] - y;
          const d = dx * dx + dy * dy;
          if (d < f1) { f2 = f1; f1 = d; } else if (d < f2) f2 = d;
        }
        const e = Math.sqrt(f2) - Math.sqrt(f1); // distance to cell edge (px)
        const v = Math.pow(clamp(1 - e / 6, 0, 1), 2.2);
        const o = (y * N + x) * 4;
        img.data[o] = 200 + 55 * v;
        img.data[o + 1] = 245;
        img.data[o + 2] = 255;
        img.data[o + 3] = Math.round(255 * v);
      }
    }
    ctx.putImageData(img, 0, 0);
    _causticCache = { seed, canvas: c };
    return c;
  }

  function drawWater(ctx, x0, y0, w, h, rng, pageH) {
    // Depth gradient keyed to absolute page position (so bands in "mixed" mode
    // still darken with depth).
    const g = ctx.createLinearGradient(0, 0, 0, pageH);
    g.addColorStop(0.0, "#7fe9f2");
    g.addColorStop(0.05, "#2ec4dc");
    g.addColorStop(0.22, "#0f93c4");
    g.addColorStop(0.5, "#0a66a8");
    g.addColorStop(0.78, "#08467f");
    g.addColorStop(0.93, "#0b4f78");
    g.addColorStop(1.0, "#1a6c86");
    ctx.fillStyle = g;
    ctx.fillRect(x0, y0, w, h);

    // Large soft colour pools (teal/violet) so the water is not flat.
    const pools = Math.ceil((w * h) / 300000) + 2;
    for (let i = 0; i < pools; i++) {
      const x = x0 + rng() * w, y = y0 + rng() * h, r = rng.range(180, 520);
      const rg = ctx.createRadialGradient(x, y, 0, x, y, r);
      const hue = rng.pick([175, 190, 205, 250, 280]);
      rg.addColorStop(0, hsl(hue, 70, 55, rng.range(0.1, 0.22)));
      rg.addColorStop(1, hsl(hue, 70, 55, 0));
      ctx.fillStyle = rg;
      ctx.fillRect(x - r, y - r, r * 2, r * 2);
    }
  }

  function drawGodRays(ctx, x0, y0, w, h, rng, pageH) {
    // Fan of light shafts from above the band; they fade with page depth.
    const depthFade = clamp(1 - y0 / (pageH * 0.75), 0.15, 1);
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    const n = Math.max(5, Math.round(w / 140));
    for (let i = 0; i < n; i++) {
      const cx = x0 + rng() * w;
      const topW = rng.range(10, 50), botW = rng.range(90, 260);
      const len = Math.min(h, rng.range(600, 1600));
      const sx = rng.range(-0.35, 0.35) * len;
      const g = ctx.createLinearGradient(0, y0, 0, y0 + len);
      const a = rng.range(0.05, 0.12) * depthFade;
      g.addColorStop(0, `rgba(220,255,255,${a})`);
      g.addColorStop(1, "rgba(220,255,255,0)");
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.moveTo(cx - topW, y0);
      ctx.lineTo(cx + topW, y0);
      ctx.lineTo(cx + sx + botW, y0 + len);
      ctx.lineTo(cx + sx - botW, y0 + len);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }

  function drawCaustics(ctx, x0, y0, w, h, seed, pageH, alphaTop, alphaBot) {
    const tile = causticTile(seed);
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    for (const [sc, rot, a0] of [[1.35, 0.0, 1.0], [0.85, 0.6, 0.6]]) {
      const pat = ctx.createPattern(tile, "repeat");
      const m = new DOMMatrix().rotateSelf((rot * 180) / Math.PI).scaleSelf(sc, sc);
      pat.setTransform(m);
      // Horizontal strips with depth-dependent alpha.
      const step = 120;
      for (let y = y0; y < y0 + h; y += step) {
        const t = clamp(y / pageH, 0, 1);
        ctx.globalAlpha = lerp(alphaTop, alphaBot, Math.pow(t, 0.7)) * a0;
        ctx.fillStyle = pat;
        ctx.fillRect(x0, y, w, Math.min(step, y0 + h - y));
      }
    }
    ctx.restore();
  }

  // Irregular noisy blob polygon.
  function blobPath(ctx, cx, cy, rx, ry, rng, jag = 0.18, pts = 28) {
    ctx.beginPath();
    const ph = rng() * TAU, f1 = rng.int(2, 4), f2 = rng.int(5, 9);
    for (let i = 0; i <= pts; i++) {
      const a = (i / pts) * TAU;
      const n = 1 + jag * (0.6 * Math.sin(a * f1 + ph) + 0.4 * Math.sin(a * f2 + ph * 2)) + rng.range(-jag, jag) * 0.35;
      const x = cx + Math.cos(a) * rx * n, y = cy + Math.sin(a) * ry * n;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.closePath();
  }

  function drawRockLedge(ctx, x, y, w, h, rng) {
    // Body.
    blobPath(ctx, x + w / 2, y + h / 2, w / 2, h / 2, rng, 0.14, 40);
    const g = ctx.createLinearGradient(0, y, 0, y + h);
    g.addColorStop(0, "#5a4a6e");
    g.addColorStop(0.5, "#3a2f52");
    g.addColorStop(1, "#1f1a36");
    ctx.fillStyle = g;
    ctx.fill();
    ctx.save();
    ctx.clip();
    // Speckles + crusty encrusting algae (fine detail).
    const n = Math.round((w * h) / 70);
    for (let i = 0; i < n; i++) {
      const px = x + rng() * w, py = y + rng() * h;
      ctx.fillStyle = rng.chance(0.5)
        ? hsl(rng.pick([330, 20, 280, 45]), 60, rng.range(45, 70), rng.range(0.25, 0.7))
        : `rgba(0,0,0,${rng.range(0.15, 0.4)})`;
      const r = rng.range(0.6, 2.4);
      ctx.fillRect(px, py, r, r);
    }
    // Cracks.
    ctx.strokeStyle = "rgba(10,5,20,0.55)";
    ctx.lineWidth = 1;
    for (let i = 0; i < Math.round(w / 30); i++) {
      let px = x + rng() * w, py = y + rng() * h, a = rng() * TAU;
      ctx.beginPath();
      ctx.moveTo(px, py);
      for (let k = 0; k < 8; k++) {
        a += rng.range(-0.7, 0.7);
        px += Math.cos(a) * 7; py += Math.sin(a) * 7;
        ctx.lineTo(px, py);
      }
      ctx.stroke();
    }
    // Top rim highlight.
    const hg = ctx.createLinearGradient(0, y, 0, y + h * 0.35);
    hg.addColorStop(0, "rgba(170,240,255,0.28)");
    hg.addColorStop(1, "rgba(170,240,255,0)");
    ctx.fillStyle = hg;
    ctx.fillRect(x, y, w, h * 0.35);
    ctx.restore();
  }

  const CORAL_HUES = [330, 345, 15, 28, 45, 280, 300, 190, 120];

  // Staghorn: recursive tapered branches with bright polyp tips.
  function staghorn(ctx, x, y, ang, len, wid, depth, hue, rng) {
    const x2 = x + Math.cos(ang) * len, y2 = y + Math.sin(ang) * len;
    ctx.strokeStyle = hsl(hue, 75, 38 + (6 - depth) * 6);
    ctx.lineWidth = wid;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.quadraticCurveTo(x + Math.cos(ang + 0.3) * len * 0.5, y + Math.sin(ang + 0.3) * len * 0.5, x2, y2);
    ctx.stroke();
    // Polyp dots along the branch (high-frequency detail).
    ctx.fillStyle = hsl(hue, 90, 80, 0.85);
    for (let k = 1; k < 4; k++) {
      const t = k / 4;
      ctx.fillRect(lerp(x, x2, t) + rng.range(-wid, wid) * 0.4, lerp(y, y2, t), 1.2, 1.2);
    }
    if (depth <= 0 || len < 4) {
      ctx.fillStyle = hsl(hue, 95, 82);
      ctx.beginPath();
      ctx.arc(x2, y2, Math.max(1.4, wid * 0.7), 0, TAU);
      ctx.fill();
      return;
    }
    const kids = rng.chance(0.3) ? 3 : 2;
    for (let i = 0; i < kids; i++) {
      const da = (i - (kids - 1) / 2) * rng.range(0.35, 0.7) + rng.range(-0.15, 0.15);
      staghorn(ctx, x2, y2, ang + da, len * rng.range(0.66, 0.82), wid * 0.72, depth - 1, hue, rng);
    }
  }

  // Gorgonian sea fan: many thin lines fanning out, plus cross-mesh.
  function seaFan(ctx, x, y, size, hue, rng) {
    const tips = [];
    function br(px, py, a, len, w, d) {
      const x2 = px + Math.cos(a) * len, y2 = py + Math.sin(a) * len;
      ctx.lineWidth = w;
      ctx.beginPath();
      ctx.moveTo(px, py);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      if (d <= 0) { tips.push([x2, y2]); return; }
      br(x2, y2, a - rng.range(0.12, 0.35), len * rng.range(0.74, 0.88), w * 0.78, d - 1);
      br(x2, y2, a + rng.range(0.12, 0.35), len * rng.range(0.74, 0.88), w * 0.78, d - 1);
    }
    ctx.strokeStyle = hsl(hue, 70, 45, 0.95);
    ctx.lineCap = "round";
    br(x, y, -Math.PI / 2 + rng.range(-0.15, 0.15), size * 0.26, Math.max(1.6, size * 0.03), 7);
    // Mesh between neighbouring tips: very fine lines.
    tips.sort((a, b) => Math.atan2(a[1] - y, a[0] - x) - Math.atan2(b[1] - y, b[0] - x));
    ctx.strokeStyle = hsl(hue, 70, 60, 0.5);
    ctx.lineWidth = 0.6;
    ctx.beginPath();
    for (let i = 1; i < tips.length; i++) {
      ctx.moveTo(tips[i - 1][0], tips[i - 1][1]);
      ctx.lineTo(tips[i][0], tips[i][1]);
    }
    ctx.stroke();
    ctx.fillStyle = hsl(hue, 90, 78);
    for (const [tx, ty] of tips) ctx.fillRect(tx - 0.8, ty - 0.8, 1.6, 1.6);
  }

  // Brain coral: dome with maze grooves (random-walk curves clipped to the dome).
  function brainCoral(ctx, cx, cy, rx, ry, hue, rng) {
    ctx.save();
    ctx.beginPath();
    ctx.ellipse(cx, cy, rx, ry, 0, Math.PI, 0);
    ctx.lineTo(cx + rx, cy + ry * 0.12);
    ctx.lineTo(cx - rx, cy + ry * 0.12);
    ctx.closePath();
    const g = ctx.createRadialGradient(cx - rx * 0.3, cy - ry * 0.7, rx * 0.1, cx, cy, rx * 1.1);
    g.addColorStop(0, hsl(hue, 70, 72));
    g.addColorStop(0.6, hsl(hue, 65, 50));
    g.addColorStop(1, hsl(hue, 60, 28));
    ctx.fillStyle = g;
    ctx.fill();
    ctx.clip();
    const walks = Math.round((rx * ry) / 55);
    ctx.lineCap = "round";
    for (let i = 0; i < walks; i++) {
      let px = cx + rng.range(-rx, rx), py = cy - rng() * ry, a = rng() * TAU;
      const turn = rng.range(-0.25, 0.25);
      ctx.beginPath();
      ctx.moveTo(px, py);
      for (let k = 0; k < 18; k++) {
        a += turn + Math.sin(k * 0.9) * 0.35;
        px += Math.cos(a) * 3; py += Math.sin(a) * 3;
        ctx.lineTo(px, py);
      }
      ctx.strokeStyle = hsl(hue, 60, 22, 0.75);
      ctx.lineWidth = 1.6;
      ctx.stroke();
      ctx.strokeStyle = hsl(hue, 80, 82, 0.35);
      ctx.lineWidth = 0.6;
      ctx.stroke();
    }
    ctx.restore();
  }

  function tableCoral(ctx, cx, cy, w, hue, rng) {
    for (let i = 0; i < 3; i++) {
      const yy = cy - i * 10, ww = w * (1 - i * 0.22);
      ctx.fillStyle = hsl(hue, 55, 34 + i * 10);
      ctx.beginPath();
      ctx.ellipse(cx + rng.range(-6, 6), yy, ww / 2, 7, 0, 0, TAU);
      ctx.fill();
      ctx.strokeStyle = hsl(hue, 80, 80, 0.6);
      ctx.lineWidth = 0.7;
      ctx.stroke();
      // radial ridges
      ctx.strokeStyle = hsl(hue, 50, 22, 0.5);
      ctx.beginPath();
      for (let k = 0; k < 14; k++) {
        const a = (k / 14) * TAU;
        ctx.moveTo(cx, yy);
        ctx.lineTo(cx + Math.cos(a) * ww * 0.48, yy + Math.sin(a) * 6.5);
      }
      ctx.stroke();
    }
    ctx.fillStyle = hsl(hue, 40, 25);
    ctx.fillRect(cx - 4, cy, 8, 22);
  }

  function tubeSponges(ctx, x, y, n, hue, rng) {
    for (let i = 0; i < n; i++) {
      const tx = x + i * rng.range(9, 15), th = rng.range(30, 80), tw = rng.range(8, 13);
      const g = ctx.createLinearGradient(tx, 0, tx + tw, 0);
      g.addColorStop(0, hsl(hue, 70, 30));
      g.addColorStop(0.5, hsl(hue, 80, 55));
      g.addColorStop(1, hsl(hue, 70, 28));
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.roundRect(tx, y - th, tw, th, [tw / 2, tw / 2, 2, 2]);
      ctx.fill();
      ctx.fillStyle = hsl(hue, 60, 12);
      ctx.beginPath();
      ctx.ellipse(tx + tw / 2, y - th + 2, tw * 0.38, 2.2, 0, 0, TAU);
      ctx.fill();
      // pores
      ctx.fillStyle = hsl(hue, 70, 20, 0.6);
      for (let k = 0; k < th / 5; k++) ctx.fillRect(tx + rng.range(2, tw - 3), y - th + 6 + k * 5, 1.2, 1.2);
    }
  }

  function anemone(ctx, cx, cy, r, hue, rng) {
    const n = Math.round(r * 2.2);
    ctx.lineCap = "round";
    for (let i = 0; i < n; i++) {
      const a = -Math.PI + (i / (n - 1)) * Math.PI + rng.range(-0.08, 0.08);
      const len = r * rng.range(0.7, 1.15);
      const bend = rng.range(-0.5, 0.5);
      const ex = cx + Math.cos(a) * len, ey = cy + Math.sin(a) * len;
      ctx.strokeStyle = hsl(hue, 80, rng.range(55, 70), 0.9);
      ctx.lineWidth = rng.range(1.6, 2.8);
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.quadraticCurveTo(cx + Math.cos(a + bend) * len * 0.6, cy + Math.sin(a + bend) * len * 0.6, ex, ey);
      ctx.stroke();
      ctx.fillStyle = hsl(hue, 95, 88);
      ctx.beginPath();
      ctx.arc(ex, ey, 1.6, 0, TAU);
      ctx.fill();
    }
  }

  function seaweed(ctx, x, y, hgt, rng) {
    const blades = rng.int(3, 7);
    for (let b = 0; b < blades; b++) {
      const hue = rng.pick([95, 110, 130, 75, 150]);
      const H = hgt * rng.range(0.6, 1);
      const ph = rng() * TAU, amp = rng.range(8, 22), bx = x + rng.range(-12, 12);
      const wdt = rng.range(4, 9);
      ctx.beginPath();
      const pts = 24;
      for (let i = 0; i <= pts; i++) {
        const t = i / pts;
        ctx.lineTo(bx + Math.sin(t * 5 + ph) * amp * t - (wdt * (1 - t)) / 2, y - t * H);
      }
      for (let i = pts; i >= 0; i--) {
        const t = i / pts;
        ctx.lineTo(bx + Math.sin(t * 5 + ph) * amp * t + (wdt * (1 - t)) / 2 + 1, y - t * H);
      }
      ctx.closePath();
      ctx.fillStyle = hsl(hue, 60, rng.range(28, 42), 0.95);
      ctx.fill();
      // midrib
      ctx.strokeStyle = hsl(hue, 70, 62, 0.6);
      ctx.lineWidth = 0.7;
      ctx.beginPath();
      for (let i = 0; i <= pts; i++) {
        const t = i / pts;
        ctx.lineTo(bx + Math.sin(t * 5 + ph) * amp * t, y - t * H);
      }
      ctx.stroke();
    }
  }

  const FISH = [
    { body: [52, 100, 55], stripe: null, fin: [45, 100, 50] }, // yellow tang
    { body: [215, 90, 45], stripe: [55, 100, 55], fin: [230, 80, 25] }, // blue tang
    { body: [22, 100, 55], stripe: [0, 0, 98], fin: [22, 100, 40] }, // clownfish
    { body: [280, 60, 55], stripe: [50, 100, 60], fin: [290, 60, 40] }, // royal gramma-ish
    { body: [175, 70, 55], stripe: [200, 80, 30], fin: [175, 70, 35] },
    { body: [0, 0, 92], stripe: [0, 0, 10], fin: [50, 90, 55] }, // angelfish
  ];

  function fish(ctx, x, y, size, dir, kind, rng) {
    const p = FISH[kind];
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(dir, 1);
    const L = size, Hh = size * (kind === 5 ? 0.7 : 0.42);
    // tail
    ctx.fillStyle = hsl(...p.fin);
    ctx.beginPath();
    ctx.moveTo(-L * 0.42, 0);
    ctx.lineTo(-L * 0.72, -Hh * 0.55);
    ctx.lineTo(-L * 0.64, 0);
    ctx.lineTo(-L * 0.72, Hh * 0.55);
    ctx.closePath();
    ctx.fill();
    // dorsal fin
    ctx.beginPath();
    ctx.moveTo(-L * 0.2, -Hh * 0.4);
    ctx.quadraticCurveTo(0, -Hh * 1.05, L * 0.15, -Hh * 0.42);
    ctx.fill();
    // body
    const g = ctx.createLinearGradient(0, -Hh / 2, 0, Hh / 2);
    g.addColorStop(0, hsl(p.body[0], p.body[1], Math.min(92, p.body[2] + 15)));
    g.addColorStop(1, hsl(p.body[0], p.body[1], p.body[2] - 15));
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.ellipse(0, 0, L * 0.48, Hh / 2, 0, 0, TAU);
    ctx.fill();
    ctx.save();
    ctx.clip();
    // scale hatching: fine crossed arcs.
    ctx.strokeStyle = "rgba(0,0,0,0.22)";
    ctx.lineWidth = 0.5;
    const sc = Math.max(2.2, size * 0.07);
    ctx.beginPath();
    for (let sx = -L * 0.5; sx < L * 0.5; sx += sc) {
      for (let sy = -Hh / 2; sy < Hh / 2; sy += sc) {
        const ox = ((Math.round(sy / sc) & 1) * sc) / 2;
        ctx.moveTo(sx + ox + sc / 2, sy);
        ctx.arc(sx + ox, sy, sc / 2, 0, Math.PI * 0.9);
      }
    }
    ctx.stroke();
    if (p.stripe) {
      ctx.fillStyle = hsl(...p.stripe);
      const ns = kind === 2 ? 3 : kind === 5 ? 5 : 2;
      for (let i = 0; i < ns; i++) {
        const sx = -L * 0.3 + (i * L * 0.6) / Math.max(1, ns - 1);
        ctx.fillRect(sx - L * 0.035, -Hh, L * 0.07, Hh * 2);
      }
    }
    ctx.restore();
    // eye
    ctx.fillStyle = "#fff";
    ctx.beginPath();
    ctx.arc(L * 0.3, -Hh * 0.1, Math.max(1.2, size * 0.065), 0, TAU);
    ctx.fill();
    ctx.fillStyle = "#000";
    ctx.beginPath();
    ctx.arc(L * 0.31, -Hh * 0.1, Math.max(0.7, size * 0.035), 0, TAU);
    ctx.fill();
    ctx.restore();
  }

  function fishSchool(ctx, x, y, w, rng) {
    // Small silver fish along a sinuous path.
    const n = rng.int(14, 34), dir = rng.chance(0.5) ? 1 : -1;
    const ph = rng() * TAU;
    for (let i = 0; i < n; i++) {
      const t = rng();
      const fx = x + t * w, fy = y + Math.sin(t * 6 + ph) * 30 + rng.range(-24, 24);
      const s = rng.range(9, 15);
      ctx.save();
      ctx.translate(fx, fy);
      ctx.scale(dir, 1);
      const g = ctx.createLinearGradient(0, -s * 0.2, 0, s * 0.2);
      g.addColorStop(0, "#e9fbff");
      g.addColorStop(1, "#6e9fb8");
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.ellipse(0, 0, s / 2, s * 0.17, 0, 0, TAU);
      ctx.moveTo(-s * 0.45, 0);
      ctx.lineTo(-s * 0.7, -s * 0.16);
      ctx.lineTo(-s * 0.7, s * 0.16);
      ctx.fill();
      ctx.fillStyle = "#123";
      ctx.fillRect(s * 0.28, -s * 0.05, 1.2, 1.2);
      ctx.strokeStyle = "rgba(20,60,90,0.6)";
      ctx.lineWidth = 0.5;
      ctx.beginPath();
      ctx.moveTo(-s * 0.4, 0);
      ctx.lineTo(s * 0.4, 0);
      ctx.stroke();
      ctx.restore();
    }
  }

  function bubbles(ctx, x, y, hgt, rng) {
    const n = rng.int(8, 22);
    for (let i = 0; i < n; i++) {
      const by = y - (i / n) * hgt + rng.range(-10, 10);
      const bx = x + Math.sin(i * 0.9 + rng()) * 10;
      const r = rng.range(2, 9) * (1 - (0.4 * i) / n);
      ctx.strokeStyle = "rgba(220,250,255,0.75)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(bx, by, r, 0, TAU);
      ctx.stroke();
      ctx.fillStyle = "rgba(220,250,255,0.12)";
      ctx.fill();
      ctx.fillStyle = "rgba(255,255,255,0.9)";
      ctx.beginPath();
      ctx.arc(bx - r * 0.35, by - r * 0.35, Math.max(0.7, r * 0.22), 0, TAU);
      ctx.fill();
    }
  }

  function marineSnow(ctx, x0, y0, w, h, rng) {
    const n = Math.round((w * h) / 380);
    for (let i = 0; i < n; i++) {
      ctx.fillStyle = `rgba(230,250,255,${rng.range(0.15, 0.7)})`;
      const s = rng.range(0.6, 1.8);
      ctx.fillRect(x0 + rng() * w, y0 + rng() * h, s, s);
    }
  }

  function sandFloor(ctx, x0, y0, w, h, rng) {
    const g = ctx.createLinearGradient(0, y0, 0, y0 + h);
    g.addColorStop(0, "#c9b27c");
    g.addColorStop(0.4, "#e2cf98");
    g.addColorStop(1, "#b89a62");
    // Wavy top edge.
    ctx.beginPath();
    ctx.moveTo(x0, y0 + h);
    for (let x = x0; x <= x0 + w; x += 10) ctx.lineTo(x, y0 + Math.sin(x * 0.01) * 18 + Math.sin(x * 0.037) * 6);
    ctx.lineTo(x0 + w, y0 + h);
    ctx.closePath();
    ctx.fillStyle = g;
    ctx.fill();
    ctx.save();
    ctx.clip();
    // Ripple lines: fine repeated wavy lines (great for showing refraction).
    for (let yy = y0 - 10; yy < y0 + h; yy += 7) {
      ctx.beginPath();
      const ph = yy * 0.13;
      for (let x = x0; x <= x0 + w; x += 4) ctx.lineTo(x, yy + Math.sin(x * 0.045 + ph) * 3.2 + Math.sin(x * 0.011 + ph) * 5);
      ctx.strokeStyle = "rgba(120,90,40,0.45)";
      ctx.lineWidth = 1.4;
      ctx.stroke();
      ctx.translate(0, 1.6);
      ctx.strokeStyle = "rgba(255,248,220,0.45)";
      ctx.lineWidth = 0.8;
      ctx.stroke();
      ctx.translate(0, -1.6);
    }
    // Grain.
    const n = Math.round((w * h) / 18);
    for (let i = 0; i < n; i++) {
      ctx.fillStyle = rng.chance(0.5) ? `rgba(90,60,20,${rng.range(0.1, 0.4)})` : `rgba(255,255,240,${rng.range(0.1, 0.5)})`;
      ctx.fillRect(x0 + rng() * w, y0 + rng() * h, 1, 1);
    }
    ctx.restore();
    // Starfish + shells.
    const items = Math.round(w / 160);
    for (let i = 0; i < items; i++) {
      const sx = x0 + rng() * w, sy = y0 + rng.range(0.3, 0.85) * h;
      if (rng.chance(0.5)) {
        ctx.fillStyle = hsl(rng.pick([10, 25, 330]), 80, 55);
        ctx.beginPath();
        const r = rng.range(10, 18), rot = rng() * TAU;
        for (let k = 0; k < 10; k++) {
          const a = rot + (k / 10) * TAU, rr = k % 2 ? r * 0.42 : r;
          ctx.lineTo(sx + Math.cos(a) * rr, sy + Math.sin(a) * rr);
        }
        ctx.closePath();
        ctx.fill();
        ctx.fillStyle = "rgba(255,240,220,0.8)";
        for (let k = 0; k < 12; k++) ctx.fillRect(sx + rng.range(-r, r) * 0.5, sy + rng.range(-r, r) * 0.5, 1, 1);
      } else {
        ctx.fillStyle = "#f3e6d0";
        ctx.beginPath();
        ctx.ellipse(sx, sy, 9, 7, rng() * TAU, 0, TAU);
        ctx.fill();
        ctx.strokeStyle = "rgba(150,110,70,0.7)";
        ctx.lineWidth = 0.7;
        ctx.beginPath();
        for (let k = 0; k < 7; k++) {
          ctx.moveTo(sx, sy + 6);
          ctx.lineTo(sx - 8 + k * 2.6, sy - 5);
        }
        ctx.stroke();
      }
    }
  }

  // One reef "cluster": a rock ledge with corals on top.
  function reefCluster(ctx, x, y, w, rng) {
    const h = rng.range(60, 120);
    drawRockLedge(ctx, x, y, w, h, rng);
    const top = y + h * 0.18;
    // Back row: fans + seaweed (behind other corals).
    const nFan = Math.max(1, Math.round(w / 220));
    for (let i = 0; i < nFan; i++) seaFan(ctx, x + rng.range(0.1, 0.9) * w, top, rng.range(110, 220), rng.pick([0, 15, 280, 300, 40]), rng);
    const nWeed = Math.max(1, Math.round(w / 260));
    for (let i = 0; i < nWeed; i++) seaweed(ctx, x + rng() * w, top + 6, rng.range(90, 220), rng);
    // Mid row.
    const nItems = Math.max(3, Math.round(w / 55));
    for (let i = 0; i < nItems; i++) {
      const cx = x + rng.range(0.04, 0.96) * w;
      const hue = rng.pick(CORAL_HUES);
      const k = rng();
      if (k < 0.34) {
        const trunks = rng.int(2, 4);
        for (let t = 0; t < trunks; t++)
          staghorn(ctx, cx + rng.range(-10, 10), top + 4, -Math.PI / 2 + rng.range(-0.6, 0.6), rng.range(16, 30), rng.range(4, 7), rng.int(4, 6), hue, rng);
      } else if (k < 0.52) brainCoral(ctx, cx, top + 6, rng.range(26, 54), rng.range(20, 38), rng.pick([45, 90, 20, 330]), rng);
      else if (k < 0.64) tableCoral(ctx, cx, top - rng.range(10, 30), rng.range(60, 110), rng.pick([160, 40, 300]), rng);
      else if (k < 0.78) tubeSponges(ctx, cx, top + 6, rng.int(2, 5), rng.pick([270, 20, 50, 300]), rng);
      else if (k < 0.9) anemone(ctx, cx, top + 6, rng.range(18, 32), rng.pick([320, 50, 180, 0]), rng);
      else bubbles(ctx, cx, top, rng.range(80, 220), rng);
    }
  }

  function paintCoral(ctx, x0, y0, w, h, seed, pageH, salt) {
    const rng = makeRng(seed, "coral" + salt);
    ctx.save();
    ctx.beginPath();
    ctx.rect(x0, y0, w, h);
    ctx.clip();
    drawWater(ctx, x0, y0, w, h, rng, pageH);
    drawGodRays(ctx, x0, y0, w, h, rng, pageH);
    // Far silhouettes (depth haze).
    const far = Math.round((w * h) / 160000) + 2;
    for (let i = 0; i < far; i++) {
      blobPath(ctx, x0 + rng() * w, y0 + rng() * h, rng.range(80, 260), rng.range(30, 90), rng, 0.25);
      ctx.fillStyle = `rgba(6,40,80,${rng.range(0.18, 0.35)})`;
      ctx.fill();
    }
    drawCaustics(ctx, x0, y0, w, h, seed, pageH, 0.3, 0.07);
    marineSnow(ctx, x0, y0, w, h, rng);
    // Reef clusters every ~330 px, alternating sides, sometimes full width.
    const sandH = y0 + h >= pageH - 1 ? Math.min(260, h * 0.25) : 0;
    let y = y0 + rng.range(60, 200);
    let side = rng.chance(0.5) ? 0 : 1;
    while (y < y0 + h - sandH - 40) {
      const full = rng.chance(0.25) || w < 520;
      const cw = full ? w * rng.range(0.7, 1.05) : w * rng.range(0.38, 0.6);
      const cx = full ? x0 + rng.range(-0.05, 0.3) * w * 0.4 : side ? x0 + w - cw + rng.range(-20, 40) : x0 + rng.range(-40, 20);
      reefCluster(ctx, cx, y, cw, rng);
      // Fish between clusters.
      const fy = y + rng.range(-160, -40);
      if (rng.chance(0.7)) fishSchool(ctx, x0 + rng() * w * 0.6, fy, rng.range(160, 380), rng);
      const nf = rng.int(2, 5);
      for (let i = 0; i < nf; i++)
        fish(ctx, x0 + rng() * w, y + rng.range(-180, 40), rng.range(22, 56), rng.chance(0.5) ? 1 : -1, rng.int(0, FISH.length - 1), rng);
      if (rng.chance(0.6)) bubbles(ctx, x0 + rng() * w, y + rng.range(-40, 80), rng.range(120, 300), rng);
      y += rng.range(260, 420);
      side ^= 1;
    }
    if (sandH) {
      sandFloor(ctx, x0, y0 + h - sandH, w, sandH, rng);
      for (let i = 0; i < Math.round(w / 200); i++) seaweed(ctx, x0 + rng() * w, y0 + h - sandH * 0.4, rng.range(80, 200), rng);
      for (let i = 0; i < Math.round(w / 260); i++) anemone(ctx, x0 + rng() * w, y0 + h - sandH * 0.3, rng.range(14, 26), rng.pick([320, 50, 0]), rng);
    }
    // Soft depth vignette at the side edges.
    const vg = ctx.createLinearGradient(x0, 0, x0 + w, 0);
    vg.addColorStop(0, "rgba(2,20,45,0.35)");
    vg.addColorStop(0.12, "rgba(2,20,45,0)");
    vg.addColorStop(0.88, "rgba(2,20,45,0)");
    vg.addColorStop(1, "rgba(2,20,45,0.35)");
    ctx.fillStyle = vg;
    ctx.fillRect(x0, y0, w, h);
    ctx.restore();
  }

  // =====================================================================
  // TEST PATTERNS
  // =====================================================================
  // `px` = CSS px per texel (1/scale). Hairlines are widened to >= 1 texel so
  // they survive downscaled textures.
  function paintGrid(ctx, x0, y0, w, h, px) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(x0, y0, w, h);
    ctx.clip();
    ctx.fillStyle = "#0d1b2a";
    ctx.fillRect(x0, y0, w, h);
    const line = (step, lw, color) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = Math.max(lw, px);
      ctx.beginPath();
      for (let x = Math.ceil(x0 / step) * step; x <= x0 + w; x += step) { ctx.moveTo(x + 0.5, y0); ctx.lineTo(x + 0.5, y0 + h); }
      for (let y = Math.ceil(y0 / step) * step; y <= y0 + h; y += step) { ctx.moveTo(x0, y + 0.5); ctx.lineTo(x0 + w, y + 0.5); }
      ctx.stroke();
    };
    line(24, 1, "rgba(120,200,255,0.55)");
    line(96, 2, "rgba(255,210,90,0.95)");
    ctx.fillStyle = "#ffffff";
    ctx.font = "600 11px ui-monospace, Consolas, monospace";
    ctx.textBaseline = "top";
    for (let y = Math.ceil(y0 / 192) * 192; y < y0 + h; y += 192) {
      for (let x = Math.ceil(x0 / 192) * 192; x < x0 + w; x += 192) {
        ctx.fillStyle = "rgba(255,80,120,0.95)";
        ctx.fillRect(x - 2, y - 2, 5, 5);
        ctx.fillStyle = "#fff";
        ctx.fillText(`${x},${y}`, x + 5, y + 5);
      }
    }
    ctx.restore();
  }

  function paintStripes(ctx, x0, y0, w, h, px) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(x0, y0, w, h);
    ctx.clip();
    const cols = ["#ff2d55", "#ffffff", "#0a84ff", "#111111", "#ffd60a", "#30d158"];
    // Vertical stripes, 12px.
    for (let x = Math.floor(x0 / 12) * 12, i = 0; x < x0 + w; x += 12, i++) {
      ctx.fillStyle = cols[((x / 12) | 0) % cols.length];
      ctx.fillRect(x, y0, 12, h);
    }
    // Diagonal stripes in the upper half of every 240px block.
    for (let by = Math.floor(y0 / 240) * 240; by < y0 + h; by += 240) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(x0, by, w, 120);
      ctx.clip();
      for (let d = -h - 240; d < w + 240; d += 16) {
        ctx.fillStyle = (d / 16) & 1 ? "#000000" : "#ffffff";
        ctx.beginPath();
        ctx.moveTo(x0 + d, by);
        ctx.lineTo(x0 + d + 8, by);
        ctx.lineTo(x0 + d + 8 + 120, by + 120);
        ctx.lineTo(x0 + d + 120, by + 120);
        ctx.fill();
      }
      ctx.restore();
      // thin hairlines band
      ctx.fillStyle = "#fff";
      for (let x = Math.floor(x0 / 4) * 4; x < x0 + w; x += 4) ctx.fillRect(x, by + 120, Math.max(1, px), 18);
    }
    ctx.restore();
  }

  function paintChecker(ctx, x0, y0, w, h) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(x0, y0, w, h);
    ctx.clip();
    const s = 32;
    for (let y = Math.floor(y0 / s) * s; y < y0 + h; y += s)
      for (let x = Math.floor(x0 / s) * s; x < x0 + w; x += s) {
        ctx.fillStyle = ((x / s + y / s) & 1) ? "#000" : "#fff";
        ctx.fillRect(x, y, s, s);
      }
    // Concentric-ring targets every 480px.
    for (let cy = Math.floor(y0 / 480) * 480 + 240; cy < y0 + h + 240; cy += 480)
      for (let cx = 240; cx < x0 + w + 240; cx += 480) {
        for (let r = 150, i = 0; r > 0; r -= 10, i++) {
          ctx.fillStyle = i & 1 ? "#ff2d55" : "#0a0a0a";
          if (i % 4 === 3) ctx.fillStyle = "#ffd60a";
          ctx.beginPath();
          ctx.arc(cx, cy, r, 0, TAU);
          ctx.fill();
        }
        ctx.fillStyle = "#fff";
        ctx.fillRect(cx - 160, cy - 0.5, 320, 1);
        ctx.fillRect(cx - 0.5, cy - 160, 1, 320);
      }
    ctx.restore();
  }

  function paintText(ctx, x0, y0, w, h) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(x0, y0, w, h);
    ctx.clip();
    ctx.fillStyle = "#f4efe6";
    ctx.fillRect(x0, y0, w, h);
    ctx.textBaseline = "top";
    let row = Math.floor(y0 / 30);
    for (let y = Math.floor(y0 / 30) * 30 - 30; y < y0 + h; row++) {
      const big = row % 5 === 0;
      const size = big ? 64 : row % 5 === 2 ? 22 : 13;
      ctx.font = `${big ? 800 : 500} ${size}px ui-sans-serif, system-ui, "Segoe UI", sans-serif`;
      ctx.fillStyle = big ? ["#e0115f", "#0a4bd6", "#111"][row % 3] : "#1b1b1b";
      const text = "LIQUID GLASS 0123 · ";
      const tw = ctx.measureText(text).width;
      const off = (row * 37) % tw;
      for (let x = -off; x < x0 + w; x += tw) ctx.fillText(text, x, y);
      y += size * 1.25;
    }
    ctx.restore();
  }

  const KINDS = ["coral", "grid", "stripes", "checker", "text", "mixed"];

  function paint(canvas, o = {}) {
    const t0 = performance.now();
    const kind = KINDS.includes(o.kind) ? o.kind : "coral";
    const seed = (o.seed | 0) || 1;
    const cssW = Math.max(1, Math.round(o.cssW || window.innerWidth));
    const cssH = Math.max(1, Math.round(o.cssH || window.innerHeight));
    const maxTex = Math.min(4096, o.maxTex || 4096);
    // Never upsample past 1:1; cap the long side.
    const scale = Math.min(1, maxTex / Math.max(cssW, cssH));
    canvas = canvas || document.createElement("canvas");
    const W = Math.max(1, Math.round(cssW * scale)), H = Math.max(1, Math.round(cssH * scale));
    if (canvas.width !== W) canvas.width = W;
    if (canvas.height !== H) canvas.height = H;
    const ctx = canvas.getContext("2d");
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    const px = 1 / scale;

    const one = (k, y0, h, salt) => {
      if (k === "coral") paintCoral(ctx, 0, y0, cssW, h, seed, cssH, salt);
      else if (k === "grid") paintGrid(ctx, 0, y0, cssW, h, px);
      else if (k === "stripes") paintStripes(ctx, 0, y0, cssW, h, px);
      else if (k === "checker") paintChecker(ctx, 0, y0, cssW, h);
      else if (k === "text") paintText(ctx, 0, y0, cssW, h);
    };
    if (kind === "mixed") {
      const band = Math.max(300, Math.round(o.bandH || 900));
      const order = ["coral", "grid", "stripes", "checker", "text"];
      for (let y = 0, i = 0; y < cssH; y += band, i++) one(order[i % order.length], y, Math.min(band, cssH - y), i);
    } else one(kind, 0, cssH, 0);

    return { canvas, kind, seed, scale, width: W, height: H, ms: +(performance.now() - t0).toFixed(1) };
  }

  window.LGBackgrounds = { paint, KINDS, makeRng };
})();
