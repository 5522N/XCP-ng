// p1-style-audit.mjs: DEV ONLY. P1's shared piece of ui-test.mjs's Task 7 style audit (lines 1378-1420, as last changed at 142db0a):
// the in-page STYLE_AUDIT script and the rule names, used by p1-style.spec.mjs (the mock-up's views) and p1-served.spec.mjs (the
// two pages served without a session). Verbatim from ui-test.mjs: the check strings depend on them.
// STYLE_AUDIT installs window.__style in the page: small functions that return lists of offenders as short strings
// (never DOM objects: evaluate returns by value). Verbatim from ui-test.mjs.
export const STYLE_AUDIT = String.raw`(() => {
	const shown = (e) => { const r = e.getBoundingClientRect(), cs = getComputedStyle(e); return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && !e.closest(".sr-only"); };
	const desc = (e) => (e.tagName.toLowerCase() + (e.id ? "#" + e.id : "") + (typeof e.className === "string" && e.className.trim() ? "." + e.className.trim().split(/\s+/).join(".") : "")).slice(0, 60);
	const ownText = (e) => [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
	const els = () => [...document.querySelectorAll("body *")].filter((e) => !(e.closest("svg") && e.tagName.toLowerCase() !== "svg"));
	// Colours: computed values come as rgb()/rgba() or, after color-mix(), as color(srgb r g b / a) with 0..1 channels, or
	// (a color-mix in oklab, the status text colours) as oklab(). Any syntax the two patterns miss is painted on a 1x1 canvas
	// and read back as sRGB, so no colour is ever skipped (fix wave: an unparsed colour used to drop out of the audit).
	const px = document.createElement("canvas"); px.width = px.height = 1; const pc = px.getContext("2d", { willReadFrequently: true });
	const parse = (s) => { let m = s.match(/^rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)$/); if (m) return [+m[1], +m[2], +m[3], m[4] === undefined ? 1 : +m[4]];
		m = s.match(/^color\(srgb ([\d.e-]+) ([\d.e-]+) ([\d.e-]+)(?: \/ ([\d.]+))?\)$/); if (m) return [m[1] * 255, m[2] * 255, m[3] * 255, m[4] === undefined ? 1 : +m[4]];
		if (!s || !CSS.supports("color", s)) return null;
		pc.clearRect(0, 0, 1, 1); pc.fillStyle = s; pc.fillRect(0, 0, 1, 1); const d = pc.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
	const over = (top, base) => { const a = top[3]; return [top[0] * a + base[0] * (1 - a), top[1] * a + base[1] * (1 - a), top[2] * a + base[2] * (1 - a), 1]; };
	const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
	const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
	// The background behind an element: its own and its ancestors' background colours, composited from the root down.
	const bgOf = (e) => { const chain = []; for (let n = e; n; n = n.parentElement) chain.unshift(n); let c = [255, 255, 255, 1];
		for (const n of chain) { const b = parse(getComputedStyle(n).backgroundColor); if (b && b[3] > 0) c = over(b, c); } return c; };
	const opacity = (e) => { let o = 1; for (let n = e; n; n = n.parentElement) o *= Number(getComputedStyle(n).opacity); return o; };
	// The accent as a computed background would read: --accent normalised to #rrggbb by a canvas, then written as rgb().
	const accentRgb = (() => { const v = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim(); const cv = document.createElement("canvas").getContext("2d"); cv.fillStyle = v; const h = cv.fillStyle; return "rgb(" + [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)).join(", ") + ")"; })();
	window.__style = {
		shadows: () => els().filter((e) => getComputedStyle(e).boxShadow !== "none").map(desc),
		weights: () => els().filter((e) => ownText(e) && shown(e) && Number(getComputedStyle(e).fontWeight) > 500).map((e) => desc(e) + " " + getComputedStyle(e).fontWeight),
		mono: () => [...document.querySelectorAll("th, button, .label")].filter((e) => shown(e) && !/^"?JetBrains Mono/.test(getComputedStyle(e).fontFamily)).map((e) => desc(e) + " " + getComputedStyle(e).fontFamily.slice(0, 20)),
		// R3: buttons and button-like controls only (selection, emphasis marks and the highlighted series are allowed).
		accent: () => [...document.querySelectorAll("button, a.btn, .btn, [role=button], [role=tab], .seg-opt, summary, input[type=submit], input[type=button]")].filter((e) => shown(e) && getComputedStyle(e).backgroundColor === accentRgb).map(desc),
		tabular: () => [...document.querySelectorAll(".fleet-table td, .table td, .num, td.n, .value, .v, .countdown, .updated, .meta-row dd, .mini .kv span, .stat .value")].filter((e) => shown(e) && !/tabular-nums/.test(getComputedStyle(e).fontVariantNumeric)).map(desc),
		contrast: () => els().filter((e) => ownText(e) && shown(e) && !e.closest("button[disabled], input[disabled], .btn[disabled], [aria-disabled=true]")).map((e) => {
			const cs = getComputedStyle(e), fg = parse(cs.color); if (!fg) return desc(e) + " unparsed colour " + cs.color; const bg = bgOf(e); const f = over([fg[0], fg[1], fg[2], fg[3] * opacity(e)], bg); const r = ratio(f, bg);
			return r < 4.5 ? desc(e) + " '" + [...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join("").trim().slice(0, 24) + "' " + r.toFixed(2) : null; }).filter(Boolean),
		// Coloured status words (owner's request 2026-12-12): how many shown text elements compute to each status text colour
		// (--success-text …, resolved by a probe in this theme), and the resolved colours themselves. The contrast audit above
		// covers these same elements; this proves they are there to be covered.
		coloured: () => { const out = {}; for (const k of ["success", "warning", "error", "info"]) {
			const p = document.createElement("span"); p.style.color = "var(--" + k + "-text)"; document.body.append(p); const want = getComputedStyle(p).color;
			p.style.color = "var(--" + k + ")"; const raw = getComputedStyle(p).color; p.remove();
			out[k] = { n: els().filter((e) => ownText(e) && shown(e) && getComputedStyle(e).color === want).length, text: parse(want)?.slice(0, 3).map(Math.round).join(","), raw: parse(raw)?.slice(0, 3).map(Math.round).join(",") }; }
			return out; },
	};
	return true;
})()`;
export const STYLE_RULES = ["shadows", "weights", "mono", "accent", "tabular", "contrast"];
