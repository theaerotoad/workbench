/* Accent color and UI theme — applied before first paint so the UI never
   flashes with a stale accent or the wrong theme. Reads the persisted
   AppConfig, and the full applyTheme() in modules/ui_layout.js re-runs this
   whenever the accent or theme changes.

   main_2.js is a dependency-free IIFE by design (it must not wait on module
   load order), so the theme table and the accent maths below are deliberate
   hand-inlined duplicates of js/constants.js (THEMES / THEME_CLASSES /
   THEME_COLOR_SCHEME / normalizeTheme) and ui_layout.js (blendToContrast /
   themeAccentFill / themeAccentText / themeAccentHover). Keep every copy in
   sync; tests/test_theme_medium.py asserts both sites know about "medium". */
(function () {
    var saved = null;
    // getItem throws too — not on quota, but in private-mode / blocked-storage
    // contexts — and this runs before any other error boundary exists.
    try { saved = localStorage.getItem('app_config_json'); } catch (e) { saved = null; }
    var c = {};
    try { c = saved ? JSON.parse(saved) : {}; } catch (e) { c = {}; }
    var hex = c['accent-color'] || '#ff7a50';
    var m = hex.match(/^#?([0-9a-f]{3}|[0-9a-f]{6})$/i);
    if (!m) hex = '#ff7a50';
    var h = m[1].toUpperCase();
    if (h.length === 3) h = h[0]+h[0]+h[1]+h[1]+h[2]+h[2];
    var r = parseInt(h.slice(0,2),16), g = parseInt(h.slice(2,4),16), b = parseInt(h.slice(4,6),16);
    var root = document.documentElement;

    /* --- theme: normalise, then set color-scheme and both theme classes ---
       'medium' is a DARK-variant theme (linen ink on warm brown), so it gets
       color-scheme: dark and inherits dark's unqualified :root CSS. The raw
       setting must never be assigned to colorScheme: 'medium' is not a valid
       value there, and the previous add-only class toggle could leave a stale
       theme-light behind. */
    var theme = c['ui-theme'] || 'dark';
    if (theme !== 'dark' && theme !== 'medium' && theme !== 'light') theme = 'dark';
    root.style.colorScheme = theme === 'light' ? 'light' : 'dark';
    root.classList.toggle('theme-light', theme === 'light');
    root.classList.toggle('theme-medium', theme === 'medium');

    /* --- accent: derive the accent tokens for this theme --- */
    var pad = function (n) { return Math.max(0, Math.min(255, n)).toString(16).padStart(2, '0'); };
    var lumChannel = function (v) {
        v /= 255;
        return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    };
    var luminance = function (rr, gg, bb) {
        return 0.2126 * lumChannel(rr) + 0.7152 * lumChannel(gg) + 0.0722 * lumChannel(bb);
    };
    // WCAG contrast between an rgb triple and an #rrggbb background.
    var contrastTo = function (rr, gg, bb, bgHex) {
        var l1 = luminance(rr, gg, bb);
        var l2 = luminance(
            parseInt(bgHex.slice(1, 3), 16),
            parseInt(bgHex.slice(3, 5), 16),
            parseInt(bgHex.slice(5, 7), 16)
        );
        var hi = Math.max(l1, l2), lo = Math.min(l1, l2);
        return (hi + 0.05) / (lo + 0.05);
    };
    var rgbToHex = function (rr, gg, bb) { return '#' + pad(rr) + pad(gg) + pad(bb); };
    // Blend toward white until minRatio is met, or t exceeds tMax. Blending
    // rather than multiplying channels (a shadeHex factor) preserves hue AND
    // saturation, so every accent preset lifts the same way instead of a blue
    // racing toward cyan. The step/limit args are load-bearing: the shipped
    // theme-medium.css --primary-text value is exactly what this computes for
    // the default coral, so the pre-paint and applyTheme paths cannot disagree.
    var blendToContrast = function (rr, gg, bb, bgHex, minRatio, tStart, tMax) {
        if (contrastTo(rr, gg, bb, bgHex) >= minRatio) return [rr, gg, bb];
        var res = null;
        for (var t = tStart; t <= tMax + 1e-9; t += 0.08) {
            var cr = Math.round(rr + (255 - rr) * t);
            var cg = Math.round(gg + (255 - gg) * t);
            var cb = Math.round(bb + (255 - bb) * t);
            if (contrastTo(cr, cg, cb, bgHex) >= minRatio) return [cr, cg, cb];
            res = [cr, cg, cb];
        }
        return res || [rr, gg, bb];
    };
    // Ink to place ON TOP of a filled accent button. White on the accent would
    // fall to ~1.8:1, so offer the same two inks theme-medium.css uses and
    // keep whichever reads better against this particular accent.
    var pickOnAccent = function (rr, gg, bb) {
        return contrastTo(rr, gg, bb, '#2e2822') > contrastTo(rr, gg, bb, '#ffffff')
            ? '#2e2822' : '#ffffff';
    };

    // Dark and light keep byte-identical behaviour: raw accent, its rgb
    // triplet, and a 0.82 *darkened* hover partner.
    var dr = Math.round(r * 0.82), dg = Math.round(g * 0.82), db = Math.round(b * 0.82);
    var primary2Hex = '#' + pad(dr) + pad(dg) + pad(db);
    if (theme === 'medium') {
        // `--primary` is a FILL, so it keeps the raw accent: accent-as-text
        // sites are redirected to --primary-text and accent-fill ink to
        // --on-accent. --primary-rgb must also stay raw, since it is used
        // overwhelmingly for tint fills and glows. Only the text tone and the
        // hover partner are derived — and the hover partner must LIGHTEN, since
        // a darkened one is invisible on a mid-dark brown ground.
        primary2Hex = rgbToHex(
            Math.round(r + (255 - r) * 0.18),
            Math.round(g + (255 - g) * 0.18),
            Math.round(b + (255 - b) * 0.18)
        );
        var txt = blendToContrast(r, g, b, '#554b41', 4.5, 0.30, 0.62);
        root.style.setProperty('--primary-text', rgbToHex(txt[0], txt[1], txt[2]));
        root.style.setProperty('--on-accent', pickOnAccent(r, g, b));
    }
    root.style.setProperty('--primary', '#'+h);
    root.style.setProperty('--primary-rgb', r+', '+g+', '+b);
    root.style.setProperty('--primary-2', primary2Hex);
})();