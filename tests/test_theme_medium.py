"""Regression tests for the third "medium" (warm brown) UI theme.

Two things are being protected here.

1. Wiring. Medium is a *dark-variant* theme: light (linen) text on mid-dark
   brown surfaces. It therefore inherits dark's unqualified `:root` CSS and only
   adds an `html.theme-medium` layer, so the wiring is spread across a stylesheet
   plus every place that used to assume theme was binary. These tests assert each
   site actually knows about medium, because a missed site degrades silently to
   dark rather than erroring.

2. Legibility, by arithmetic. The whole reason the palette sits at L~29% instead
   of the sketched L~42% is WCAG: on a bright background the legal range for
   `--dim` (240+ usages: timestamps, badges, icons, secondary labels) collapses
   into `--fg`. That reasoning is invisible in a hex literal, so the ratios are
   recomputed here from the shipped CSS. If someone lightens `--bg-main` "to make
   it pop", these tests fail with the actual numbers.

   Every threshold asserted here is a *real* WCAG requirement, not a preference:
   >= 4.5 is AA for body text, >= 7.0 is the optional AAA tier, and >= 3.0 is
   AA-large for the larger/bolder status accents. Nothing is tuned to merely
   "pass what we happen to ship" — and where a threshold could not be met
   universally, the test documents which requirement it traded against which
   (see test_body_text_is_aa_everywhere_and_triple_a_on_reading_surfaces).
"""

import math
import os
import re
import sys
import unittest

_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, _ROOT)

STYLES = os.path.join(_ROOT, "unpacked", "styles")
JS = os.path.join(_ROOT, "unpacked", "js")

THEME_MEDIUM_CSS = os.path.join(STYLES, "theme-medium.css")
INDEX_TEMPLATE = os.path.join(_ROOT, "unpacked", "index.template.html")


def read(*parts):
    with open(os.path.join(*parts), "r", encoding="utf-8") as f:
        return f.read()


# --------------------------------------------------------------------------
# WCAG 2.x relative luminance / contrast ratio, implemented independently of any
# app code (so a bug in the app's maths cannot make these tests agree with it).
# --------------------------------------------------------------------------
def _lin(v):
    v = v / 255.0
    return v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4


def _js_round(x):
    """JS Math.round: halves go AWAY FROM ZERO (up for positives).

    Python's built-in round() is banker's rounding, so a naive port differs by
    1/255 on some channels — enough to make the shipped --primary-text and the
    re-derived one disagree. main_2.js / ui_layout.js use Math.round, so this
    test must too."""
    return int(math.floor(x + 0.5))


def rel_luminance(hexval):
    h = hexval.lstrip("#")
    r, g, b = (int(h[i:i + 2], 16) for i in (0, 2, 4))
    return 0.2126 * _lin(r) + 0.7152 * _lin(g) + 0.0722 * _lin(b)


def contrast(hex_a, hex_b):
    la, lb = rel_luminance(hex_a), rel_luminance(hex_b)
    hi, lo = max(la, lb), min(la, lb)
    return (hi + 0.05) / (lo + 0.05)


def parse_tokens(css_text):
    """Every `--name: #rrggbb;` declaration in the file -> {name: lowercase hex}."""
    return {
        name: value.lower()
        for name, value in re.findall(r"(--[a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})\b", css_text)
    }


class TestContrastImplementation(unittest.TestCase):
    """Sanity-check the test's own WCAG code against published numbers."""

    def test_known_ratios(self):
        self.assertAlmostEqual(contrast("#000000", "#ffffff"), 21.0, places=2)
        # Plan section 2, bug #3: white glyph on the coral send button.
        self.assertAlmostEqual(contrast("#ffffff", "#ff7a50"), 2.58, places=1)
        # Plan section 2, bug #2: --primary as text on light's #f7f7f9.
        self.assertAlmostEqual(contrast("#ff7a50", "#f7f7f9"), 2.41, places=1)


class TestMediumThemeCss(unittest.TestCase):
    def setUp(self):
        self.css = read(STYLES, "theme-medium.css")
        self.tokens = parse_tokens(self.css)

    def test_token_block_exists_and_is_dark_variant(self):
        self.assertIn("html.theme-medium", self.css)
        # Medium must declare itself dark, matching base.css's :root default.
        self.assertRegex(self.css, r"color-scheme:\s*dark")

    def test_required_tokens_defined(self):
        # Hex-valued tokens.
        for name in ("--bg-canvas", "--bg-sidebar", "--bg-secondary", "--bg-main",
                     "--bg-panel", "--bg-dock", "--bg-card", "--bg-input",
                     "--fg", "--dim", "--primary", "--primary-2",
                     "--primary-text", "--on-accent"):
            self.assertIn(name, self.tokens, "%s must be defined in theme-medium.css" % name)
        # rgba-valued tokens (not captured by the hex parser).
        for name in ("--bg-hover", "--border", "--border-highlight"):
            self.assertRegex(
                self.css, r"%s\s*:\s*rgba\(" % re.escape(name),
                "%s must be defined as an rgba() lift/border in theme-medium.css" % name)

    def test_uses_cream_tinted_overlays_not_pure_white(self):
        # The 118 rgba(255,255,255,a) overlays elsewhere are deliberately left
        # alone (they mean "lift"). But medium's OWN hover/border tokens are
        # cream-tinted so hairlines sit in the brown family.
        for name in ("--bg-hover", "--border", "--border-highlight"):
            m = re.search(r"%s\s*:\s*rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)" % re.escape(name), self.css)
            self.assertIsNotNone(m)
            r, g, b = (int(x) for x in m.groups())
            self.assertGreater(r, b,
                "%s should be warm (r>b), got rgb(%d,%d,%d)" % (name, r, g, b))

    def test_body_text_is_aa_everywhere_and_triple_a_on_reading_surfaces(self):
        # Two thresholds, deliberately split, because they cannot both be
        # universal: --bg-card is the one RAISED surface, and pushing it dark
        # enough for 7:1 body contrast drags it back onto --bg-main and erases
        # the elevation that tells you a card is a card. Measured (fg/dim on
        # card, and card-vs-main separation):
        #     #5E5347  6.55 / 4.44   1.14:1
        #     #5C5147  6.75 / 4.57   1.10:1   <- shipped
        #     #584E43  7.11 / 4.82   1.05:1   (AAA, but the card vanishes)
        # WCAG requires 4.5:1 for body text; 7:1 is the optional AAA tier. So:
        # AA on every surface unconditionally, AAA on every surface except the
        # raised card. Long-form reading happens on --bg-main, which is AAA.
        bg = {k: v for k, v in self.tokens.items()
              if k.startswith("--bg-") and k != "--bg-win-title"}
        self.assertGreaterEqual(len(bg), 6)
        fg = self.tokens["--fg"]
        for name, surface in sorted(bg.items()):
            ratio = contrast(fg, surface)
            self.assertGreaterEqual(
                ratio, 4.5,
                "--fg %s on %s %s is %.2f:1, below the 4.5:1 AA body threshold"
                % (fg, name, surface, ratio))
        # The field itself — where prose and message text actually render —
        # must clear AAA. Raised surfaces cannot all also be AAA without being
        # pushed back down onto the field, so the AAA bar is set here only.
        self.assertGreaterEqual(
            contrast(fg, self.tokens["--bg-main"]), 7.0,
            "long-form reading happens on --bg-main; it must stay AAA")

    def test_dim_text_is_aa_on_every_surface(self):
        bg = {k: v for k, v in self.tokens.items()
              if k.startswith("--bg-") and k != "--bg-win-title"}
        dim = self.tokens["--dim"]
        for name, surface in sorted(bg.items()):
            ratio = contrast(dim, surface)
            self.assertGreaterEqual(
                ratio, 4.5,
                "--dim %s on %s %s is %.2f:1. This is the failure mode the palette "
                "was designed around: --dim carries timestamps, badges and icons. "
                "Lightening a surface without lifting --dim breaks AA here."
                % (dim, name, surface, ratio))

    def test_bg_card_is_lighter_than_bg_main(self):
        # --bg-card is a *raised* surface. It was defined only in dark's :root
        # (bug #1) so it never had a light/medium value; medium must ship one
        # that still separates from the field instead of matching it.
        self.assertNotEqual(self.tokens["--bg-card"], self.tokens["--bg-main"])
        ratio = contrast(self.tokens["--bg-card"], self.tokens["--bg-main"])
        self.assertGreaterEqual(ratio, 1.05)
        self.assertGreater(
            rel_luminance(self.tokens["--bg-card"]),
            rel_luminance(self.tokens["--bg-main"]),
            "--bg-card should read as raised, not recessed")

    def test_surface_ramp_direction_matches_dark(self):
        # The important property is DIRECTION, not uniform spacing. Dark's own
        # ramp is not evenly separated: --bg-dock, --bg-sidebar and
        # --bg-secondary all EQUAL --bg-main (#0e0e10), and only #window /
        # --bg-canvas sit below it. Copying that structure is what makes medium
        # read as the same app at a different brightness. An even 1.15:1-per-
        # tier rule would wrongly flag those deliberate equalities and, worse,
        # would not catch an inverted tier (a card darker than the field).
        main = self.tokens["--bg-main"]
        # Must sit BELOW the field, exactly as #000 / #0a0a0b do in dark.
        for name in ("--bg-canvas",):
            self.assertLess(rel_luminance(self.tokens[name]), rel_luminance(main),
                            "%s should be darker than --bg-main" % name)
        # Intentionally equal to the field (dark: dock/sidebar/secondary).
        for name in ("--bg-dock",):
            self.assertEqual(self.tokens[name], main,
                             "%s should match --bg-main, as it does in dark"
                             % name)
        # Must sit ABOVE the field. Getting one of these wrong inverts the
        # hierarchy: cards sink instead of float.
        for name in ("--bg-panel", "--bg-card", "--bg-input"):
            self.assertGreater(rel_luminance(self.tokens[name]), rel_luminance(main),
                               "%s must be LIGHTER than --bg-main; dark raises "
                               "this surface (#151517 / #181a22 / #1a1a1d)"
                               % name)
        # And the raised tiers must stay mutually distinguishable, since a card
        # on a panel is a real nesting in this app.
        self.assertGreater(
            contrast(self.tokens["--bg-card"], self.tokens["--bg-panel"]), 1.05)

    def test_status_colors_clear_aa_large_on_every_surface(self):
        bg = {k: v for k, v in self.tokens.items()
              if k.startswith("--bg-") and k != "--bg-win-title"}
        status = ["--secondary", "--tertiary", "--success", "--info",
                  "--warning", "--danger", "--highlight"]
        for token in status:
            self.assertIn(token, self.tokens)
            worst, worst_on = 99.0, None
            for name, surface in bg.items():
                r = contrast(self.tokens[token], surface)
                if r < worst:
                    worst, worst_on = r, name
            self.assertGreaterEqual(
                worst, 3.0,
                "%s %s drops to %.2f:1 on %s (AA-large floor is 3:1)"
                % (token, self.tokens[token], worst, worst_on))

    def test_accent_as_text_clears_aa_on_bg_main(self):
        self.assertGreaterEqual(
            contrast(self.tokens["--primary-text"], self.tokens["--bg-main"]), 4.5,
            "--primary-text is the accent in its text role; raw coral is 3.30:1 "
            "on brown, which is exactly why the token exists")

    def test_no_light_theme_rules_in_medium_stylesheet(self):
        # The v1 plan's 280-rule html.theme-light sweep was deleted on purpose.
        # If it comes back, medium is no longer a pure additive layer.
        # Comments are stripped first: the rationale block mentions the sweep
        # by name, which is documentation, not a rule.
        code = re.sub(r"/\*.*?\*/", "", self.css, flags=re.DOTALL)
        self.assertIsNone(re.search(r"html\.theme-light", code),
                          "theme-medium.css must not contain theme-light rules")

    def test_every_selector_is_theme_medium_scoped(self):
        # THE most dangerous bug class in this file. A rule whose selector list
        # wraps across lines can lose the html.theme-medium prefix on the tail
        # entries; that selector then applies in DARK AND LIGHT too, silently
        # restyling them. Every comma-separated part of every selector here must
        # carry the class. (This caught a real leak in the input-selector list,
        # where var(--bg-input) was escaping unscoped into dark mode.)
        code = re.sub(r"/\*.*?\*/", "", self.css, flags=re.DOTALL)
        leaks = []
        for sel, _body in re.findall(r"([^{}]+)\{([^{}]*)\}", code):
            sel = sel.strip()
            if sel.startswith("@"):        # @supports wrapper, not a selector
                continue
            for part in sel.split(","):
                part = part.strip()
                if part and "theme-medium" not in part:
                    leaks.append(part)
        self.assertEqual(
            [], leaks,
            "selectors missing the html.theme-medium prefix (they would leak "
            "into dark/light): " + " | ".join(leaks))

    def test_does_not_redefine_accent_aliases(self):
        # modern-theme.css:41-43 aliases --accent/--accent-2/--accent-rgb and
        # the legacy status names onto the primary/status tokens. Redefining an
        # alias here would fork the accent.
        for alias in ("--accent", "--accent-2", "--accent-rgb"):
            self.assertIsNone(
                re.search(r"^\s*%s\s*:" % re.escape(alias), self.css, re.MULTILINE),
                "%s must stay a var() alias from modern-theme.css" % alias)

    def test_hover_partner_lightens_rather_than_darkens(self):
        # Dark uses shadeHex(hex, 0.82) — a *darkened* hover. On a mid-dark
        # brown that is invisible, so --primary-2 must be lighter than the fill.
        self.assertGreater(
            rel_luminance(self.tokens["--primary-2"]),
            rel_luminance(self.tokens["--primary"]),
            "--primary-2 must LIGHTEN on medium; a darkened hover disappears")


class TestMediumThemeWiring(unittest.TestCase):
    def test_stylesheet_linked_after_modern_theme(self):
        html = read(INDEX_TEMPLATE)
        self.assertIn('id="style-medium"', html)
        self.assertIn('href="./styles/theme-medium.css"', html)
        modern = html.index('id="modern-theme"')
        medium = html.index('id="style-medium"')
        mobile = html.index('id="mobile-overrides"')
        self.assertGreater(medium, modern,
                           "theme-medium.css must load after modern-theme.css")
        self.assertLess(medium, mobile,
                        "theme-medium.css must load before mobile-overrides.css")

    def test_settings_select_offers_medium(self):
        html = read(INDEX_TEMPLATE)
        self.assertIn('<option value="medium">Medium</option>', html)
        # Cycle order in the select should match THEMES.
        sel = html[html.index('id="settings-ui-theme"'):]
        order = re.findall(r'<option value="(\w+)"', sel[:400])
        self.assertEqual(order[:3], ["dark", "medium", "light"])

    def test_constants_declares_theme_tables(self):
        src = read(JS, "constants.js")
        self.assertIn("const THEMES = ['dark', 'medium', 'light'];", src)
        self.assertIn("medium: ['theme-medium']", src)
        self.assertIn("medium: 'dark'", src)  # THEME_COLOR_SCHEME
        self.assertIn("window.THEMES = THEMES;", src)
        self.assertIn("window.THEME_CLASSES = THEME_CLASSES;", src)
        # ESM export, or importers cannot reach it.
        export = src[src.rindex("export {"):]
        for name in ("THEMES", "THEME_CLASSES", "THEME_COLOR_SCHEME",
                     "normalizeTheme", "nextTheme"):
            self.assertIn(name, export)

    def test_every_former_binary_site_mentions_medium(self):
        for parts, needle in (
            ((JS, "main_2.js"), "theme-medium"),
            ((JS, "modules", "ui_layout.js"), "theme-medium"),
            ((JS, "ui_chat.js"), "medium"),
            ((JS, "monaco.js"), "theme-medium"),
            ((JS, "modules", "chat_render.js"), "theme-medium"),
            ((JS, "modules", "viewer_host.js"), "themeSnapshot.classes"),
            ([_ROOT, "jsutils", "viewers", "model3d_viewer.js"], "theme-medium"),
        ):
            self.assertIn(needle, read(*parts),
                          "%s must handle the medium theme" % "/".join(parts[-2:]))

    def test_prepaint_normalises_before_setting_color_scheme(self):
        # FOUC-critical and dependency-free: it must clamp the value itself and
        # must never assign 'medium' to color-scheme (not a valid value).
        src = read(JS, "main_2.js")
        self.assertIn("theme !== 'medium'", src)
        self.assertRegex(src, r"colorScheme\s*=\s*theme === 'light' \? 'light' : 'dark'")
        self.assertNotIn("root.style.colorScheme = theme;", src)
        # add-only toggling could strand a stale theme class.
        self.assertIn("classList.toggle('theme-light'", src)
        self.assertIn("classList.toggle('theme-medium'", src)

    def test_apply_theme_toggles_both_classes_and_derives_accent(self):
        src = read(JS, "modules", "ui_layout.js")
        self.assertIn("classList.toggle('theme-light'", src)
        self.assertIn("classList.toggle('theme-medium'", src)
        self.assertIn("themeAccentHover(hex, theme)", src)
        self.assertIn("themeAccentText(hex, theme)", src)
        self.assertIn("themeOnAccentInk(hex, theme)", src)
        # Non-medium must clear the inline overrides so dark/light read CSS.
        self.assertIn("removeProperty('--primary-text')", src)
        # Title must advertise the NEXT theme in a 3-cycle.
        self.assertIn("Switch to Medium Theme", src)
        self.assertIn("Switch to Light Theme", src)
        self.assertIn("Switch to Dark Theme", src)

    def test_dark_and_light_accent_behaviour_unchanged(self):
        # The pre-existing 0.82 darkening hover must survive for dark/light.
        src = read(JS, "modules", "ui_layout.js")
        self.assertIn("shadeHex(hex, 0.82)", src)
        prepaint = read(JS, "main_2.js")
        self.assertIn("Math.round(r * 0.82)", prepaint)

    def test_theme_cycle_is_three_state_and_wraps(self):
        src = read(JS, "ui_chat.js")
        self.assertNotIn("curTheme === 'light' ? 'dark' : 'light'", src)
        self.assertIn("% ORDER.length", src)

    def test_mermaid_theme_single_source(self):
        src = read(JS, "modules", "chat_render.js")
        self.assertRegex(src, r"if \(cls\.contains\('theme-medium'\)\) return 'neutral';")
        # The observer must not re-derive the theme with its own ternary, or the
        # three states can drift and the SVG cache key goes stale.
        observer = src[src.index("_mermaidThemeObserver"):]
        self.assertIn("getMermaidTheme()", observer)
        self.assertIsNone(re.search(r"contains\('theme-light'\) \? 'default' : 'dark'", observer))

    def test_monaco_palette_is_three_way(self):
        src = read(JS, "monaco.js")
        self.assertIn("cls.contains('theme-medium')", src)
        self.assertEqual(src.count("isLight ?"), 0,
                         "the isLight ternaries must all route through pal.*")
        # Theme name is a contract with the editor constructors.
        self.assertIn("setTheme('agent2-dark')", src)
        self.assertRegex(src, r"base:\s*pal\.base")

    def test_viewer_bridge_forwards_classes_and_new_surfaces(self):
        src = read(JS, "modules", "viewer_host.js")
        self.assertIn("classes: themeClassString(theme)", src)
        for var in ("--bg-canvas", "--bg-card", "--primary-text", "--on-accent"):
            self.assertIn("'%s'" % var, src, "%s must cross the iframe bridge" % var)
        # medium is dark-variant: never forward the raw name to color-scheme.
        self.assertIn("${themeColorScheme(themeSnapshot.theme || 'dark')}", src)
        self.assertIn("${themeSnapshot.classes || ''}", src)

    def test_medium_uses_mermaid_neutral_not_pale_default(self):
        # 'default' is mermaid's light theme — it would be blown out on brown.
        src = read(JS, "modules", "chat_render.js")
        self.assertIn("'neutral'", src)


class TestIframeSrcdocStaysIntact(unittest.TestCase):
    """buildBootstrapSrcdoc() returns one giant template literal, and the
    iframe-side applyTheme() lives INSIDE it as text. Anything written there is
    source code twice over: a backtick in a comment terminates the literal
    early, and a backslash is consumed by the outer literal, so a regex like
    /\\s+/ silently becomes /s+/ in the shipped iframe. Both parse fine in the
    parent file, so nothing else catches them. This walks the literal and
    asserts what actually reaches the viewer."""

    def _emitted_srcdoc(self):
        src = read(JS, "modules", "viewer_host.js")
        marker = "return `<!DOCTYPE html>"
        self.assertIn(marker, src)
        i = src.index(marker) + len(marker)
        out, depth = [], 0
        while i < len(src):
            c = src[i]
            if c == "\\":                 # escaped char inside the literal
                i += 2
                continue
            if src.startswith("${", i):   # interpolation: keep its text too,
                depth += 1                # so tests can assert on ${...} itself
                out.append("${")
                i += 2
                continue
            if c == "}" and depth > 0:
                depth -= 1
                out.append("}")
                i += 1
                continue
            if c == "`" and depth == 0:
                # Return both views: `decoded` is what the iframe actually
                # receives, `raw` is the source span before escape processing.
                # The escape assertions have to run against raw, because a
                # single \s in the source has already collapsed to plain "s" by
                # the time it reaches decoded — checking decoded is how this
                # bug hides.
                return "".join(out), src[src.index(marker) + len(marker):i]
            out.append(c)
            i += 1
        self.fail("srcdoc template literal never closes — a stray backtick")

    def test_template_closes_and_carries_the_medium_code(self):
        tpl, _ = self._emitted_srcdoc()
        self.assertGreater(len(tpl), 4000, "srcdoc looks truncated")
        self.assertIn('class="${themeSnapshot.classes || \'\'}"', tpl)
        self.assertIn("theme-medium", tpl)
        self.assertIn("function applyTheme", tpl)
        # The iframe-side class toggle must be driven by the whitelist, not the
        # old light-only boolean.
        body = tpl[tpl.index("function applyTheme"):]
        self.assertIn("split(' ')", body)

    def test_no_unescaped_backticks_or_mangled_escapes_in_srcdoc(self):
        tpl, raw = self._emitted_srcdoc()
        self.assertNotIn("`", tpl,
                         "a backtick inside the srcdoc body would close the "
                         "template literal and break every viewer iframe")
        # Checked against the RAW source span, not the decoded text: a lone \s
        # in the source has already collapsed to "s" once decoded, which is
        # exactly how this bug hides. In the raw span, correct escaping looks
        # like \\n / \\s (doubled); a single backslash before a regex metaclass
        # means the outer literal ate it.
        # A backslash that is NOT itself escaped, immediately followed by a
        # character-class escape. `/` is excluded on purpose: the literal ends
        # with <\/script><\/body><\/html>, and escaping that slash is required
        # so the srcdoc string cannot terminate the host document early.
        offenders = [(m.start(), m.group(0))
                     for m in re.finditer(r"(?<!\\)\\[sdwWbBdD]", raw)]
        self.assertEqual(
            [], offenders,
            "single-backslash character-class escapes in the srcdoc source at "
            "offsets %s — the outer template literal consumes one level, so "
            "these reach the iframe mangled. Double them or avoid the regex."
            % [o[0] for o in offenders])
        # Sanity: the legitimate doubled escapes are still present, so the check
        # above is not passing merely because nothing in here is escaped at all.
        # Both are written as raw strings: the file literally contains two
        # backslashes, and a non-raw literal would have to quadruple them.
        self.assertIn(r"\\n", raw)                      # the \\n newlines
        self.assertIn(r"<\/script>", raw)               # slash escaped so the
        # srcdoc string cannot close the HOST document early.


class TestThemeMediumHelpersMath(unittest.TestCase):
    """The JS lift must produce what the CSS ships, and must never blow out an
    already-light accent (plan section 4.5 / risk #1)."""

    T_START, T_MAX, T_STEP, MIN_RATIO = 0.30, 0.62, 0.08, 4.5

    def _blend(self, hexval, bg, min_ratio, t_start, t_max):
        # Faithful port of blendToContrast() in main_2.js / ui_layout.js,
        # including JS Math.round (see _js_round) and the `t <= tMax + 1e-9`
        # loop bound. Divergence here is a real bug, not a test nit: the CSS
        # fallback token has to equal what the JS computes at runtime.
        if contrast(hexval, bg) >= min_ratio:
            return hexval
        r, g, b = (int(hexval.lstrip("#")[i:i + 2], 16) for i in (0, 2, 4))
        best = None
        t = t_start
        while t <= t_max + 1e-9:
            out = "#" + "".join(
                "%02x" % max(0, min(255, _js_round(c + (255 - c) * t))) for c in (r, g, b))
            if contrast(out, bg) >= min_ratio:
                return out
            best = out
            t += self.T_STEP
        return best or hexval

    def _js_blend_text(self, hexval, bg):
        return self._blend(hexval, bg, self.MIN_RATIO, self.T_START, self.T_MAX)

    def test_default_coral_matches_shipped_css_token(self):
        css = parse_tokens(read(STYLES, "theme-medium.css"))
        # The CSS fallback token must be exactly what the JS derives, so the
        # pre-paint pass and applyTheme() cannot visibly disagree.
        self.assertEqual(self._js_blend_text("#ff7a50", css["--bg-main"]),
                         css["--primary-text"])

    def test_lift_never_blows_out_a_light_accent(self):
        # Guard: an accent that already clears AA passes through untouched.
        bg = parse_tokens(read(STYLES, "theme-medium.css"))["--bg-main"]
        for already_light in ("#f8fafc", "#e2e8f0", "#fde68a"):
            self.assertEqual(self._js_blend_text(already_light, bg), already_light,
                             "%s already passes AA and must not be lifted"
                             % already_light)

    def test_every_accent_preset_lifts_to_aa_or_better(self):
        bg = parse_tokens(read(STYLES, "theme-medium.css"))["--bg-main"]
        src = read(JS, "constants.js")
        presets = re.findall(r"hex:\s*'(#[0-9a-fA-F]{6})'", src)
        self.assertGreaterEqual(len(presets), 7, "ACCENT_PRESETS not parsed")
        for hexval in presets:
            lifted = self._js_blend_text(hexval, bg)
            self.assertGreaterEqual(
                contrast(lifted, bg), 4.5,
                "accent %s lifts to %s = %.2f:1 on --bg-main; needs 4.5:1"
                % (hexval, lifted, contrast(lifted, bg)))

    def test_on_accent_ink_beats_the_alternative(self):
        css = parse_tokens(read(STYLES, "theme-medium.css"))
        on_accent = css["--on-accent"]
        # The ink must beat plain white on the default accent's fill, which is
        # the 2.58:1 bug this token exists to fix.
        self.assertGreater(contrast(on_accent, "#ff7a50"),
                           contrast("#ffffff", "#ff7a50"))
        self.assertGreaterEqual(contrast(on_accent, "#ff7a50"), 4.5)


class TestNoStrayBinaryThemeBranches(unittest.TestCase):
    # `theme === 'light'` is only legitimate where a value is being normalised
    # or a class/scheme name is being produced. Everywhere else it means a
    # third theme silently degrades to dark.
    # Paths are relative to unpacked/js (what os.walk below yields).
    ALLOWED = {
        "main_2.js",                             # pre-paint normaliser
        os.path.join("modules", "ui_layout.js"),  # class toggle
        os.path.join("modules", "viewer_host.js"),  # iframe fallback shims
    }

    def test_binary_light_comparisons_are_confined(self):
        offenders = []
        for dirpath, _dirnames, filenames in os.walk(JS):
            for fn in filenames:
                if not fn.endswith(".js"):
                    continue
                full = os.path.join(dirpath, fn)
                rel = os.path.relpath(full, JS)
                for lineno, line in enumerate(read(dirpath, fn).splitlines(), 1):
                    if line.lstrip().startswith("//"):
                        continue
                    if re.search(r"theme\s*===\s*'light'", line):
                        offenders.append((rel, lineno, line.strip()))
        unexpected = [o for o in offenders if o[0] not in self.ALLOWED]
        self.assertEqual(
            unexpected, [],
            "binary dark/light comparisons outside the normalisers:\n"
            + "\n".join("%s:%d  %s" % o for o in unexpected))

    def test_no_hardcoded_medium_hex_outside_the_stylesheet(self):
        # Surfaces must come from tokens; the two documented literal copies are
        # monaco.js (Monaco cannot read CSS variables) and the accent-contrast
        # baseline in main_2.js / ui_layout.js.
        literals = ("554b41", "3f3830", "463f38", "4a423a", "4e453d", "504740",
                    "5c5147", "f4efea", "cfc6bc")
        # monaco.js cannot read CSS variables (Monaco wants literal colours);
        # main_2.js needs a bg-main literal pre-paint; ui_layout.js holds the
        # MEDIUM_BG_MAIN constant the accent lift is measured against.
        whitelisted = {
            "monaco.js",
            "main_2.js",
            os.path.join("modules", "ui_layout.js"),
        }
        hits = []
        for dirpath, _dirnames, filenames in os.walk(JS):
            for fn in filenames:
                if not fn.endswith(".js"):
                    continue
                rel = os.path.relpath(os.path.join(dirpath, fn), JS)
                if rel in whitelisted:
                    continue
                body = read(dirpath, fn).lower()
                for lit in literals:
                    if lit in body:
                        hits.append("%s: #%s" % (rel, lit))
        self.assertEqual(hits, [],
                         "medium palette hex literals duplicated in JS: " + ", ".join(hits))


class TestUndefinedTokenFallbacks(unittest.TestCase):
    """The settings dialog painted BLACK in medium while its header and inputs
    were correctly brown — and no color literal was involved.

    settings-modal.css paints #settings-modal and #settings-modal-content with
    `var(--bg, #18181b)`. `--bg` is not a token: nothing in any stylesheet or in
    JS ever declares it, so the var() always fell back to a hard-coded near-
    black. Light mode hid the bug because `html.theme-light` restyles those two
    elements explicitly (settings-modal.css:332,348). Medium is a purely
    additive `html.theme-medium` layer, so nothing outranked the fallback and
    the whole modal body stayed #18181b.

    Two properties are worth locking down:
      1. medium defines --bg, so the fallback can no longer fire;
      2. no var() in any stylesheet leans on a hex fallback for a token that
         nothing declares. That is invisible in the dark theme (the literal is
         close enough to dark's real value to pass unnoticed) and only surfaces
         in a theme whose palette is far from it.
    """

    def setUp(self):
        self.css = read(STYLES, "theme-medium.css")
        self.tokens = parse_tokens(self.css)
        self.styles = {
            fn: read(STYLES, fn)
            for fn in sorted(os.listdir(STYLES)) if fn.endswith(".css")
        }
        # parse_tokens() keeps only hex values, so an alias like
        # `--bg: var(--bg-main)` is invisible to it. Capture every declaration
        # value (hex, var(), rgba(), ...) from the medium block to resolve them.
        self.values = {
            name: value.strip()
            for name, value in re.findall(
                r"(--[a-z0-9-]+)\s*:\s*([^;{}]+)",
                re.sub(r"/\*.*?\*/", "", self.css, flags=re.DOTALL))
        }

    def resolve(self, name, tokens=None):
        """Follow `--x: var(--y)` alias chains down to a hex literal."""
        tokens = tokens if tokens is not None else self.values
        seen = set()
        value = tokens.get(name)
        while value is not None:
            m = re.match(r"^var\(\s*(--[a-z0-9-]+)\s*\)$", value.strip())
            if not m or name in seen:
                break
            seen.add(name)
            name = m.group(1)
            value = tokens.get(name)
        # parse_tokens() lower-cases; match it so aliases compare equal.
        return value.lower() if value is not None else None

    def test_medium_defines_the_bg_token_the_settings_modal_reads(self):
        # The exact regression: #settings-modal / #settings-modal-content.
        # parse_tokens() is hex-only, so it cannot see a var() alias -- use
        # self.values, which is why --bg is asserted there rather than here.
        self.assertIn(
            "--bg", self.values,
            "settings-modal.css:32,167 paint var(--bg, #18181b); if medium does "
            "not define --bg the dialog falls back to near-black")
        self.assertEqual(
            self.resolve("--bg"), self.tokens["--bg-main"],
            "--bg should alias the field tier --bg-main (see the comment in "
            "theme-medium.css for the dark-mode ordering it mirrors)")

    def test_settings_modal_surface_ramp_keeps_dark_ordering(self):
        # In dark the dialog reads nav #0e0e10 < modal/pane #18181b < header
        # #181a22. Medium must keep that order or the pane stops reading as the
        # ground behind a raised header.
        nav = self.tokens["--bg-sidebar"]
        pane = self.resolve("--bg")
        header = self.tokens["--bg-card"]
        self.assertLess(rel_luminance(nav), rel_luminance(pane),
                        "settings nav should sit under the content pane")
        self.assertLess(rel_luminance(pane), rel_luminance(header),
                        "settings header should float above the content pane")

    def test_dialog_text_clears_aa_on_the_pane(self):
        # --dim on the resolved pane background, since the pane used to be
        # #18181b — a colour no token owns and no contrast test could see.
        pane = self.resolve("--bg")
        self.assertGreaterEqual(contrast(self.tokens["--fg"], pane), 4.5)
        self.assertGreaterEqual(contrast(self.tokens["--dim"], pane), 4.5,
                                "subtext on the settings pane must stay AA")

    def test_no_var_hex_fallback_references_an_undeclared_token(self):
        """Every `var(--token, #rrggbb)` must name a token someone declares.

        A fallback on an undeclared token is a silent hard-coded colour: it wins
        in every theme, which is exactly how the settings dialog stayed black.
        """
        declared = set()
        for css in self.styles.values():
            declared |= set(re.findall(r"(--[a-z0-9-]+)\s*:", css))
            declared |= set(re.findall(r"setProperty\(\s*['\"](--[a-z0-9-]+)", css))
        offenders = []
        for fn, css in self.styles.items():
            code = re.sub(r"/\*.*?\*/", "", css, flags=re.DOTALL)
            for lineno, line in enumerate(code.splitlines(), 1):
                for token in re.findall(
                        r"var\(\s*(--[a-z0-9-]+)\s*,\s*#[0-9a-fA-F]{6}\s*\)", line):
                    if token not in declared:
                        offenders.append("%s:%d var(%s, #…) is never declared"
                                         % (fn, lineno, token))
        self.assertEqual(
            offenders, [],
            "hex fallbacks on undeclared tokens paint a literal in all three "
            "themes:\n" + "\n".join(offenders))


if __name__ == "__main__":
    unittest.main()
