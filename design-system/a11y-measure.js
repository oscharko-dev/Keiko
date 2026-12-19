/* ============================================================
   a11y-measure.js — live WCAG contrast measurement.
   No hand-typed ratios anywhere: every number on the audit page is
   computed in-browser by rasterising the actual token colour to sRGB
   and applying the WCAG 2.x relative-luminance formula.

   Modes are measured by toggling data-theme / data-hc on the ROOT
   element itself (saving + restoring the originals), then reading a
   probe in the live tree. This matters: CSS substitutes var() at the
   element where a custom property is DECLARED. Component tokens like
   --tag-text: var(--accent-on-tint) are declared at :root, so they are
   only re-resolved when the override lands on :root — a detached nested
   <div data-theme="light"> would NOT re-substitute them and would read
   stale dark-base values. Toggling the real root fixes that. All reads
   are synchronous, so the page never repaints mid-measure (no flicker).
   ============================================================ */
(function () {
  "use strict";

  var canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  var ctx = canvas.getContext("2d", { willReadFrequently: true });

  // Resolve ANY CSS colour string (oklch, oklab, color-mix, rgb…) to [r,g,b,a 0–255].
  function toRGBA(str) {
    ctx.clearRect(0, 0, 1, 1);
    // Unsupported canvas colours leave fillStyle unchanged. Distinguish that
    // from a real black token so the audit never silently measures a fallback.
    ctx.fillStyle = "#000";
    ctx.fillStyle = str;
    if (ctx.fillStyle === "#000000") {
      ctx.fillStyle = "#fff";
      ctx.fillStyle = str;
      if (ctx.fillStyle === "#ffffff") return null;
    }
    ctx.fillRect(0, 0, 1, 1);
    var d = ctx.getImageData(0, 0, 1, 1).data;
    return [d[0], d[1], d[2], d[3] / 255];
  }

  function over(fg, base) {
    var a = fg[3];
    return [
      Math.round(fg[0] * a + base[0] * (1 - a)),
      Math.round(fg[1] * a + base[1] * (1 - a)),
      Math.round(fg[2] * a + base[2] * (1 - a)),
      1,
    ];
  }
  function lin(c) {
    c /= 255;
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }
  function lum(rgb) {
    return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
  }
  function ratio(fg, bg) {
    if (fg === null || bg === null) return NaN;
    var a = lum(fg),
      b = lum(bg),
      hi = Math.max(a, b),
      lo = Math.min(a, b);
    return (hi + 0.05) / (lo + 0.05);
  }

  var root = document.documentElement;
  var probe = null;

  // KEIKO-0404: `var(--nonexistent)` in a color property is treated as `unset` at
  // computed-value time (CSS Custom Properties §7.4), which INHERITS from the parent. We
  // exploit that: the probe sits inside a parent carrying an unresolved-sentinel colour
  // that no legitimate design token would produce. When getComputedStyle(probe).color
  // equals the sentinel AND the expression itself doesn't literally name that triple,
  // the resolution failed and resolveLive() returns null instead of a fabricated RGBA
  // that would let measure() emit a fake pass/fail verdict. See KEIKO-0404 disposition.
  var UNRESOLVED_SENTINEL = "rgb(1, 2, 3)";
  function isUnresolvedColor(computedColor, expr) {
    // Someone could legitimately author `rgb(1, 2, 3)` (or `rgb(1,2,3)`) as an actual
    // colour. That's still distinguishable from an unresolved var() because in that case
    // the expression itself carries the triple. Normalize whitespace before checking.
    var stripped = String(expr).replace(/\s+/gu, "");
    return computedColor === UNRESOLVED_SENTINEL && stripped.indexOf("rgb(1,2,3)") === -1;
  }

  function getProbe() {
    if (probe) return probe;
    var probeParent = document.createElement("span");
    probeParent.setAttribute("aria-hidden", "true");
    probeParent.style.cssText =
      "position:fixed;left:-9999px;top:0;width:0;height:0;pointer-events:none;color:" +
      UNRESOLVED_SENTINEL;
    probe = document.createElement("span");
    // Even the reduced-motion duration of 0.001ms can leave WebKit reading
    // the previous colour during this synchronous batch, including for a
    // missing token. Neither the sentinel nor the probe may interpolate.
    for (const node of [probeParent, probe]) {
      node.style.setProperty("transition-property", "none", "important");
      node.style.setProperty("animation-name", "none", "important");
    }
    probeParent.appendChild(probe);
    document.body.appendChild(probeParent);
    return probe;
  }

  var MODES = ["dark", "light", "darkHC", "lightHC"];
  function setMode(m) {
    if (m === "light" || m === "lightHC") root.setAttribute("data-theme", "light");
    else root.setAttribute("data-theme", "dark");
    // The user's Auto preference still applies outside this synchronous read.
    // An OS preference for more contrast must not mask failures in normal modes.
    root.setAttribute("data-hc", m === "darkHC" || m === "lightHC" ? "more" : "audit-normal");
  }
  function snapshot() {
    return [root.getAttribute("data-theme"), root.getAttribute("data-hc")];
  }
  function restore(s) {
    if (s[0] === null) root.removeAttribute("data-theme");
    else root.setAttribute("data-theme", s[0]);
    if (s[1] === null) root.removeAttribute("data-hc");
    else root.setAttribute("data-hc", s[1]);
  }

  // Resolve a CSS colour expression to RGBA in whatever mode is currently set on root.
  // Returns null when the expression cannot be resolved (e.g. `var(--undefined-token)`),
  // so callers can fail closed rather than emit a fabricated verdict from a sentinel-
  // inherited value. See isUnresolvedColor above.
  function resolveLive(expr) {
    var p = getProbe();
    p.style.setProperty("color", "");
    p.style.setProperty("color", expr);
    var computed = getComputedStyle(p).color;
    if (isUnresolvedColor(computed, expr)) return null;
    return toRGBA(computed);
  }
  // Public single-mode resolve (sets the mode on root, reads, restores).
  function resolve(expr, modeKey) {
    var s = snapshot();
    try {
      setMode(modeKey);
      return resolveLive(expr);
    } finally {
      restore(s);
    }
  }

  // Composite translucent inputs over the selected base. An unresolved
  // expression invalidates the verdict even if the other palettes passed.
  function measureMode(check, out, mode, read) {
    var fg = read(check.fg);
    var background = read(check.bg);
    var base = read(check.base || "var(--card)");
    if (fg === null || background === null || base === null) {
      out.unresolved = true;
      out.ratios[mode] = NaN;
      return;
    }
    var bg = background[3] < 1 ? over(background, base) : background;
    var ink = fg[3] < 1 ? over(fg, bg) : fg;
    out.ratios[mode] = ratio(ink, bg);
    out.min = Math.min(out.min, out.ratios[mode]);
  }

  function measureBatch(checks) {
    var saved = snapshot();
    var results = checks.map(function () {
      return { ratios: {}, min: Infinity, unresolved: false };
    });
    try {
      MODES.forEach(function (mode) {
        setMode(mode);
        var colors = new Map();
        function read(expr) {
          if (!colors.has(expr)) colors.set(expr, resolveLive(expr));
          return colors.get(expr);
        }
        checks.forEach(function (check, index) {
          measureMode(check, results[index], mode, read);
        });
      });
    } finally {
      restore(saved);
    }
    results.forEach(function (out, index) {
      var minimum = checks[index].min;
      if (out.unresolved) out.min = NaN;
      out.pass = out.min >= minimum;
      out.aaa = out.min >= (minimum >= 4.5 ? 7 : 4.5);
    });
    return results;
  }

  function measure(check) {
    return measureBatch([check])[0];
  }

  window.KeikoA11y = {
    toRGBA: toRGBA,
    ratio: ratio,
    resolve: resolve,
    measure: measure,
    measureBatch: measureBatch,
    MODES: MODES,
    // Exposed for the KEIKO-0404 regression pin (design-system pages have no test harness
    // co-located; the pure sentinel comparator is testable without a real browser or jsdom).
    _isUnresolvedColor: isUnresolvedColor,
  };
})();
