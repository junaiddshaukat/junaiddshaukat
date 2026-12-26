#!/usr/bin/env node
// Builds the profile: SVG panels in profile/generated/ and README.md, from
// profile.config.json plus live GitHub and npm data. Standard library
// only. .github/workflows/refresh.yml runs it once a day.
//
//   GITHUB_TOKEN=$(gh auth token) node scripts/build-profile.mjs

import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const at = (p) => path.join(ROOT, p);
const config = JSON.parse(readFileSync(at("profile.config.json"), "utf8"));
const USER = config.user;
const OUT = at("profile/generated");
const CACHE = at("profile/cache.json");

/* ── Theme ────────────────────────────────────────────────────────────── */

// The dark tokens from junaidshaukat.com, so the profile and the site match.
const T = {
  panel: "#111214",
  line: "#26282c",
  text1: "#f2f3f4",
  text2: "#a1a5ac",
  accent: "#47b990",
};

/* ── Fonts ────────────────────────────────────────────────────────────── */

// SVGs in a README load as images and cannot fetch fonts, so each panel embeds
// the latin woff2 it uses. The .ttf copies are only read for glyph widths, so
// text can be wrapped and fitted exactly.
const FONTS = {
  mono: { family: "GeistMono", file: "geist-mono" },
  sans: { family: "InstrumentSans", file: "instrument-sans" },
  sansMd: { family: "InstrumentSansMd", file: "instrument-sans-500" },
  hand: { family: "GochiHand", file: "gochi-hand" },
};

function parseTtf(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const u16 = (o) => dv.getUint16(o);
  const i16 = (o) => dv.getInt16(o);
  const tables = {};
  for (let i = 0; i < u16(4); i++) {
    const rec = 12 + 16 * i;
    const tag = String.fromCharCode(...buf.subarray(rec, rec + 4));
    tables[tag] = dv.getUint32(rec + 8);
  }
  const upm = u16(tables.head + 18);
  const nMetrics = u16(tables.hhea + 34);
  const advances = [];
  for (let i = 0; i < nMetrics; i++) advances.push(u16(tables.hmtx + 4 * i));

  // cmap format 4 (Windows Unicode BMP) is enough for latin text.
  const cmap = tables.cmap;
  let sub = null;
  for (let i = 0; i < u16(cmap + 2); i++) {
    const rec = cmap + 4 + 8 * i;
    const off = cmap + dv.getUint32(rec + 4);
    if (u16(rec) === 3 && u16(rec + 2) === 1 && u16(off) === 4) sub = off;
  }
  const segX2 = u16(sub + 6);
  const ends = sub + 14;
  const starts = ends + segX2 + 2;
  const deltas = starts + segX2;
  const ranges = deltas + segX2;

  const glyph = (code) => {
    for (let s = 0; s < segX2; s += 2) {
      if (u16(ends + s) < code) continue;
      const start = u16(starts + s);
      if (start > code) return 0;
      const delta = i16(deltas + s);
      const ro = u16(ranges + s);
      if (ro === 0) return (code + delta) & 0xffff;
      const g = u16(ranges + s + ro + 2 * (code - start));
      return g === 0 ? 0 : (g + delta) & 0xffff;
    }
    return 0;
  };

  const cache = new Map();
  return (code) => {
    if (!cache.has(code)) {
      const g = glyph(code);
      if (g === 0 && code > 32) console.warn(`  missing glyph U+${code.toString(16)}`);
      cache.set(code, advances[Math.min(g, nMetrics - 1)] / upm);
    }
    return cache.get(code);
  };
}

for (const f of Object.values(FONTS)) {
  f.advance = parseTtf(readFileSync(at(`fonts/${f.file}.ttf`)));
  f.b64 = readFileSync(at(`fonts/${f.file}.woff2`)).toString("base64");
}

const measure = (font, str, size, spacing = 0) =>
  [...String(str)].reduce((w, ch) => w + FONTS[font].advance(ch.codePointAt(0)) * size + spacing, 0);

// The largest size, down to `min`, at which a single line fits.
function fit(str, font, size, maxWidth, min = 10) {
  while (size > min && measure(font, str, size) > maxWidth) size -= 0.5;
  return size;
}

function wrap(str, font, size, maxWidth, maxLines = Infinity) {
  const lines = [];
  let line = "";
  for (const word of String(str).split(/\s+/)) {
    const next = line ? `${line} ${word}` : word;
    if (line && measure(font, next, size) > maxWidth) {
      lines.push(line);
      line = word;
    } else line = next;
  }
  if (line) lines.push(line);
  if (lines.length <= maxLines) return lines;

  const kept = lines.slice(0, maxLines);
  let last = kept[maxLines - 1];
  while (last && measure(font, `${last}…`, size) > maxWidth) last = last.replace(/\s*\S+$/, "");
  kept[maxLines - 1] = `${last}…`;
  return kept;
}

/* ── SVG building blocks ──────────────────────────────────────────────── */

const esc = (s) =>
  String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const n = (v) => +v.toFixed(2);

// Each panel records which fonts it used, so it embeds only those.
let used = new Set();
let uid = 0;
const id = (p) => `${p}${++uid}`;

function text(x, y, str, { font = "sans", size = 14, fill = T.text1, anchor, spacing = 0, upper } = {}) {
  used.add(font);
  const s = upper ? String(str).toUpperCase() : str;
  return `<text xml:space="preserve" x="${n(x)}" y="${n(y)}" font-family="${FONTS[font].family}" font-size="${size}" fill="${fill}"${
    anchor ? ` text-anchor="${anchor}"` : ""
  }${spacing ? ` letter-spacing="${spacing}"` : ""}>${esc(s)}</text>`;
}

const rect = (x, y, w, h, { fill = "none", stroke, rx = 0, sw = 1 } = {}) =>
  `<rect x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}"${rx ? ` rx="${rx}"` : ""} fill="${fill}"${
    stroke ? ` stroke="${stroke}" stroke-width="${sw}"` : ""
  }/>`;
const hline = (x1, x2, y, color = T.line) => `<path d="M${n(x1)} ${n(y)}H${n(x2)}" stroke="${color}"/>`;
const vline = (x, y1, y2, color = T.line) => `<path d="M${n(x)} ${n(y1)}V${n(y2)}" stroke="${color}"/>`;

// A small north-east arrow, drawn rather than typed: the latin font subsets
// don't include arrow glyphs.
const arrow = (x, y, size, color) =>
  `<path d="M${n(x)} ${n(y + size)}L${n(x + size)} ${n(y)}M${n(x + size * 0.3)} ${n(y)}H${n(x + size)}V${n(
    y + size * 0.7
  )}" fill="none" stroke="${color}" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>`;

function dataUri(file) {
  const buf = Buffer.isBuffer(file) ? file : readFileSync(at(file));
  const ext = Buffer.isBuffer(file) ? "png" : path.extname(file).slice(1).toLowerCase();
  const mime = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", svg: "image/svg+xml" }[ext];
  return `data:${mime};base64,${buf.toString("base64")}`;
}

// An image clipped to a rounded rectangle. `inset` shrinks a logo that has
// no background of its own inside its tile.
function tile(x, y, size, href, { fill = "#ffffff", rx = 8, inset = 1, slice = true } = {}) {
  const clip = id("t");
  const pad = (size * (1 - inset)) / 2;
  return `<clipPath id="${clip}">${rect(x, y, size, size, { rx })}</clipPath>${rect(x, y, size, size, {
    rx,
    fill,
  })}<image href="${href}" x="${n(x + pad)}" y="${n(y + pad)}" width="${n(size - 2 * pad)}" height="${n(
    size - 2 * pad
  )}" preserveAspectRatio="xMidYMid ${slice ? "slice" : "meet"}" clip-path="url(#${clip})"/>${rect(x, y, size, size, {
    rx,
    stroke: "rgba(255,255,255,0.08)",
  })}`;
}

function svgDoc(w, h, body, { title, css = "" }) {
  const faces = [...used]
    .map((k) => `@font-face{font-family:${FONTS[k].family};src:url(data:font/woff2;base64,${FONTS[k].b64}) format("woff2")}`)
    .join("");
  used = new Set();
  uid = 0;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(
    title
  )}"><title>${esc(title)}</title><style>${faces}text{font-kerning:normal;white-space:pre}${css}</style>${body}</svg>`;
}

/* ── Ordered dithering ────────────────────────────────────────────────── */

const BAYER = [
  [0, 32, 8, 40, 2, 34, 10, 42], [48, 16, 56, 24, 50, 18, 58, 26],
  [12, 44, 4, 36, 14, 46, 6, 38], [60, 28, 52, 20, 62, 30, 54, 22],
  [3, 35, 11, 43, 1, 33, 9, 41], [51, 19, 59, 27, 49, 17, 57, 25],
  [15, 47, 7, 39, 13, 45, 5, 37], [63, 31, 55, 23, 61, 29, 53, 21],
];

// Quantises field(u, v) in [0, 1] onto the palette with an 8x8 Bayer matrix,
// merging same-colored cells in a row into one rectangle.
function dither({ x0 = 0, y0 = 0, cols, rows, cell, palette, field }) {
  const levels = palette.length;
  const paths = palette.map(() => []);
  for (let r = 0; r < rows; r++) {
    let runLevel = 0;
    let runStart = 0;
    for (let c = 0; c <= cols; c++) {
      let lv = 0;
      if (c < cols) {
        const v = Math.min(1, Math.max(0, field(c / cols, r / rows)));
        const q = v * levels;
        const base = Math.floor(q);
        lv = Math.min(levels, base + (q - base > (BAYER[r % 8][c % 8] + 0.5) / 64 ? 1 : 0));
      }
      if (lv !== runLevel) {
        if (runLevel > 0) {
          const w = (c - runStart) * cell;
          paths[runLevel - 1].push(`M${x0 + runStart * cell} ${y0 + r * cell}h${w}v${cell}h-${w}z`);
        }
        runLevel = lv;
        runStart = c;
      }
    }
  }
  return paths.map((d, i) => (d.length ? `<path fill="${palette[i]}" d="${d.join("")}"/>` : "")).join("");
}

const gauss = (d, w) => Math.exp(-((d / w) ** 2));

/* ── Data ─────────────────────────────────────────────────────────────── */

const cache = existsSync(CACHE) ? JSON.parse(readFileSync(CACHE, "utf8")) : {};

async function getJson(url, headers = {}) {
  const res = await fetch(url, { headers: { "User-Agent": USER, Accept: "application/json", ...headers } });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`);
  return res.json();
}

function github(pathname) {
  const token = process.env.GITHUB_TOKEN;
  return getJson(`https://api.github.com${pathname}`, {
    Accept: "application/vnd.github+json",
    ...(token && { Authorization: `Bearer ${token}` }),
  });
}

// A failed lookup falls back to the last good value instead of breaking the build.
async function cached(key, fn) {
  if (process.argv.includes("--offline")) {
    if (!(key in cache)) throw new Error(`No cached value for ${key}`);
    return cache[key];
  }
  try {
    const value = await fn();
    cache[key] = value;
    return value;
  } catch (err) {
    if (key in cache) {
      console.warn(`  ${key}: ${err.message}; using cached value`);
      return cache[key];
    }
    throw err;
  }
}

const PUBLIC_PRS = `is:public is:pr is:merged author:${USER} -user:${USER}`;

/** Merged PRs into repositories the user does not own, counted per repo. */
async function mergedPullRequests() {
  const q = encodeURIComponent(PUBLIC_PRS);
  const counts = {};
  const seen = new Set();
  for (let page = 1; page <= 10; page++) {
    const { total_count, items, incomplete_results } = await github(`/search/issues?q=${q}&per_page=100&page=${page}`);
    if (incomplete_results) throw new Error("incomplete GitHub search");
    for (const item of items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      const repo = item.repository_url.split("/repos/")[1];
      counts[repo] = (counts[repo] ?? 0) + 1;
    }
    if (seen.size === total_count) return counts;
    if (items.length < 100) break;
  }
  throw new Error("GitHub returned only part of the PR history");
}

const DAY = 86_400_000;
const isoDate = (ms) => new Date(ms).toISOString().slice(0, 10);

/** All-time npm downloads. The API caps a range at 18 months, so walk it in chunks. */
async function npmDownloads(pkg) {
  const meta = await getJson(`https://registry.npmjs.org/${pkg.replace("/", "%2F")}`);
  const end = Date.now() - DAY;
  let total = 0;
  for (let from = Date.parse(meta.time.created); from <= end; from += 500 * DAY) {
    const to = Math.min(from + 499 * DAY, end);
    const { downloads } = await getJson(`https://api.npmjs.org/downloads/point/${isoDate(from)}:${isoDate(to)}/${pkg}`);
    if (typeof downloads !== "number") throw new Error(`no download count for ${pkg}`);
    total += downloads;
  }
  return total;
}

/* ── Formatting ───────────────────────────────────────────────────────── */

const compact = (v) => (v < 1000 ? String(v) : `${(v / 1000).toFixed(1).replace(/\.0$/, "")}k`);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const shortDate = (iso) => {
  const d = new Date(iso);
  return `${MONTHS[d.getUTCMonth()]} ${String(d.getUTCDate()).padStart(2, "0")}`;
};

// "{merged}", "{npm:pkg}", "{stars}"… filled from live data.
function fill(template, data, repo) {
  return String(template).replace(/\{([\w:@/.-]+)\}/g, (_, key) => {
    if (key.startsWith("npm:")) return compact(data.npm[key.slice(4)]);
    if (key === "repoCount") return String(Object.keys(data.counts).length);
    if (key === "merged") return String(data.merged);
    if (key === "npmTotal") return compact(data.npmTotal);
    if (key === "language") return repo?.language ?? "";
    if (key === "forks") return String(repo.forks);
    if (key === "stars") return String(repo?.stars ?? "");
    if (key === "updated") return repo?.pushed ? shortDate(repo.pushed) : "";
    throw new Error(`unknown placeholder {${key}}`);
  });
}

/* ── Panels ───────────────────────────────────────────────────────────── */

const W = 860;

// A pixel landscape on the right of the signature. All layers share a grid,
// including the stars and cabin. A fixed seed keeps the daily builds stable.
function nightSky() {
  let seed = 907;
  const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  const sky = [];
  const width = 180;
  const height = 68;
  const water = 56;
  const pixel = (x, y, w, h, fill) => rect(x, y, w, h, { fill });

  sky.push('<g class="aurora">', dither({
    cols: width, rows: water, cell: 1,
    palette: ["#0e1e24", "#102e34", "#134343", "#155654", "#16705f", "#289878", "#4fc79d", "#88e8bc"],
    field: (u, v) => {
      const wave = 0.52 + 0.19 * Math.sin(u * 10 + 0.5) + 0.065 * Math.cos(u * 21);
      const ray = 0.7 + 0.13 * Math.sin(u * 110 + v * 4) + 0.07 * Math.sin(u * 217 + v * 8);
      const curtain = gauss(v - wave, v < wave ? 0.37 : 0.09) * ray;
      return (0.46 * v + 0.94 * curtain) * Math.min(1, u * 1.9);
    },
  }), "</g>");
  sky.push(`<path fill="#ffefbd" transform="translate(119 8)" d="M4 0h4v1H6v2H5v4h1v2h2v1h4V9h1V8h1v3h-1v2h-2v1H4v-1H2v-2H1V9H0V4h1V2h2V1h1z"/>`);

  // Stepped ridges with a narrow rim of reflected light.
  function ridge(heights, fill, rim) {
    const step = width / (heights.length - 1);
    let d = "M0 68";
    for (let x = 0; x < width; x++) {
      const i = Math.floor(x / step);
      const y = heights[i] + (heights[i + 1] - heights[i]) * (x / step - i);
      d += `V${Math.round(y + random() * 1.3)}h1`;
    }
    sky.push(`<path fill="${rim}" d="${d}V68Z"/><path transform="translate(0 1)" fill="${fill}" d="${d}V68Z"/>`);
  }
  ridge([46, 40, 30, 41, 35, 21, 32, 41, 31, 39, 31, 26, 34], "#19464a", "#409281");
  ridge([47, 43, 34, 45, 40, 31, 38, 35, 46, 43, 33, 38, 30], "#103039", "#236061");
  ridge([39, 47, 43, 37, 46, 43, 47, 51, 49, 44, 48, 43, 38], "#0a2129", "#154149");
  sky.push(pixel(0, water, width, height - water, "#144044"));
  sky.push('<g class="ripples">');
  for (let i = 0; i < 95; i++) {
    const x = 50 + Math.floor(random() * 104);
    const fill = Math.abs(x - 124) < 5 ? "#a6cca6" : i % 2 ? "#29736a" : "#0e2d37";
    sky.push(pixel(x, water + Math.floor(random() * 12), 1 + Math.floor(random() * 6), 1, fill));
  }

  sky.push("</g>");
  const ink = "#07141c";
  function pine(x, y, h) {
    const scale = h / 24;
    return `<path fill="${ink}" transform="translate(${x} ${y}) scale(${n(scale)})" d="M0 0v-4h-5v-1h1v-2h1v-2h-1v-1h1v-2h1v-2h-1v-1h1v-2h1v-3h1v-4h1v4h1v3h1v2h1v1H3v2h1v2h1v1H4v2h1v2h1v1H1v4Z"/>`;
  }
  sky.push(`<path fill="${ink}" d="M0 45h36v5h15v2h18v3h8v1h12v1h7v2h-6v2h-8v1h-8v3H64v3H0zM180 45h-22v5h-8v6h-5v3h-9v2h6v2h9v2h5v3h24z"/>`);
  for (let x = 10; x <= 178; x += 3) {
    if (x <= 66 || x > 149) {
      const base = x < 67 ? 46 + Math.floor(x / 6) : 58 - Math.floor((x - 149) / 3);
      sky.push(pine(x, base, 6 + Math.floor(random() * 12)));
    }
  }
  sky.push(pine(52, 55, 26), pine(63, 56, 19), pine(156, 60, 27), pine(168, 55, 38), pine(175, 56, 23));
  sky.push(`<path fill="${ink}" d="M68 56v-9h-2v-1h2v-2h2v-2h2v-2h11v2h2v2h2v2h2v1h-2v9zM80 38h2v4h-2z"/>`,
    `<path fill="#216260" d="M66 46h2v-2h2v-2h2v-2h1v2h-1v2h-2v2h-2v1h-2zM73 40h10v2h2v2h2v2H77v-2h-2v-2h-2z"/>`,
    '<path class="smoke" fill="#a0dcbd" opacity=".4" d="M80 36h2v1h-2zM82 33h2v2h-2zM80 30h2v2h-2z"/>',
    pixel(71, 48, 3, 5, "#ffca81"), pixel(78, 48, 2, 3, "#f69855"), pixel(81, 48, 2, 3, "#ffda8a"),
    pixel(77, 59, 4, 1, "#d9985e"), pixel(80, 60, 4, 1, "#9a704c"), pixel(76, 63, 5, 1, "#df9869"));
  return sky.join("");
}

// One point per public merge. Shuffle the sky once per layout, then take
// the first N cells. Existing points stay in place as new PRs are merged.
function mergeStars(count, small, landscapeH) {
  if (!count) return "";
  const cell = small ? 2 : 3;
  const points = [];
  const focus = small ? [389, 48] : [634, 36];
  const moon = small ? [312, landscapeH - 106] : [698, 45];
  const limit = small ? 416 : 854;
  for (let y = 6; y <= (small ? landscapeH - 80 : 78); y += cell) {
    for (let x = small ? 286 : 620; x < limit; x += cell) {
      // Reserve space for the lettering, the arrow, the moon and the ridgeline.
      if (small && y < 46 && x < 400) continue;
      if (small && x > 385 && y > landscapeH - 100) continue;
      if (!small && ((x > 805 && y > 46) || (x < 630 && y < 38))) continue;
      if (Math.hypot(x - moon[0], y - moon[1]) < (small ? 19 : 28)) continue;
      if (Math.hypot(x - focus[0], y - focus[1]) < (small ? 12 : 18)) continue;
      points.push([x, y]);
    }
  }
  let seed = 4242;
  for (let i = points.length - 1; i > 0; i--) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const j = Math.floor((seed / 2 ** 32) * (i + 1));
    [points[i], points[j]] = [points[j], points[i]];
  }
  points.unshift(focus);
  if (count > points.length) throw new Error("Too many merged PRs for the star grid");
  const dots = points.slice(0, count).map(([x, y], i) => {
    const large = i % 13 === 0;
    const size = (small ? 1 : 1.55) * (i === 0 ? 2 : large ? 1.1 : 0.8 + (i % 4) / 6);
    const shape = large ? "M-0.5-2.5h1v2h2v1h-2v2h-1v-2h-2v-1h2z" : "M-.5-.5h1v1h-1z";
    const fill = i === 0 ? "#ffdc8b" : large ? "#fff4d8" : "#b5ffe7";
    return `<path class="star" transform="translate(${x} ${y}) scale(${n(size)})" fill="${fill}" d="${shape}"/>`;
  });
  const ink = "#ffe0a3";
  const arc = small
    ? "M363 24q21 -8 24 13m-6 -5 6 6 3 -8"
    : "M575 41q16 -26 34 -16q10 5 1 10q-8 4 -6 -5q2 -13 20 -3m-7 1 8 -1 -3 -7";
  return [
    '<g class="sky">', ...dots, "</g>",
    text(small ? 209 : 398, small ? 32 : 46, "one star per merged PR", { font: "hand", size: small ? 15 : 17, fill: ink }),
    `<path fill="none" stroke="${ink}" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" d="${arc}"/>`,
  ].join("");
}

function headerAlt(data) {
  const { name, intro, stats } = config.profile;
  return [name, intro.replaceAll("\n", " "), "One star per merged PR", ...stats.map(s => `${fill(s.value, data)} ${s.label}`)].join(" · ");
}

function header(data, small = false) {
  const p = config.profile;
  const w = small ? 420 : W;
  const landscapeH = small ? 194 : 204;
  const h = landscapeH + (small ? 84 : 88);
  const plotWidth = small ? 360 : 540;
  const plotHeight = (plotWidth / 180) * 68;
  const left = small ? 20 : 32;
  const nameSize = small ? 41 : 58;
  const introSize = small ? 16 : 18;
  const intro = p.intro.split("\n").flatMap(line => wrap(line, "sans", introSize, small ? 260 : 390));
  const body = [
    `<defs><clipPath id="frame">${rect(0, 0, w, h, { rx: 14 })}</clipPath>
      <linearGradient id="shade"><stop stop-color="#0c1117"/><stop offset="1" stop-color="#0c1117" stop-opacity="0"/></linearGradient></defs>`,
    '<g clip-path="url(#frame)">',
    rect(0, 0, w, h, { fill: "#0c1117" }),
    `<svg x="${w - plotWidth}" y="${landscapeH - plotHeight}" width="${plotWidth}" height="${plotHeight}" viewBox="0 0 180 68" shape-rendering="crispEdges">${nightSky()}</svg>`,
    rect(w - plotWidth - 1, 0, small ? 276 : 220, landscapeH, { fill: "url(#shade)" }),
    small ? `<linearGradient id="fade" x2="0" y2="1"><stop stop-color="#0c1117"/><stop offset="1" stop-color="#0c1117" stop-opacity="0"/></linearGradient><rect y="${landscapeH - plotHeight - 1}" width="420" height="38" fill="url(#fade)"/>` : "",
    small ? '<radialGradient id="veil"><stop stop-color="#0c1117" stop-opacity=".75"/><stop offset="1" stop-color="#0c1117" stop-opacity="0"/></radialGradient><ellipse cx="220" cy="115" rx="86" ry="38" fill="url(#veil)"/>' : "",
    mergeStars(data.merged, small, landscapeH),
    `<g transform="translate(${left} ${small ? 20 : 34})" fill="none" stroke="#70e7b5" stroke-width="1.8">
      <circle cx="3" cy="3" r="2.4"/><circle cx="3" cy="15" r="2.4"/><circle cx="14" cy="3" r="2.4"/>
      <path d="M3 5v8m11-8q0 5-5.5 5T3 13"/></g>`,
    text(left + 26, small ? 34 : 48, `@${USER}`, { font: "mono", size: 14, fill: "#70e7b5" }),
    text(left - 2, small ? 79 : 106, p.name, { font: "hand", size: nameSize }),
    ...intro.map((line, i) =>
      text(left, (small ? 108 : 142) + i * (small ? 22 : 25), line, { font: "sans", size: introSize, fill: "#dae3e8" })),
    rect(0, landscapeH, w, h - landscapeH, { fill: T.panel }),
    hline(0, w, landscapeH + 0.5),
    ...p.stats.map((s, i) => {
      const col = w / p.stats.length;
      const x = col * (i + 0.5);
      return [
        i ? vline(Math.round(col * i) + 0.5, landscapeH + 17, h - 17) : "",
        text(x, landscapeH + 39, fill(s.value, data), { font: "mono", size: small ? 24 : 27, anchor: "middle", fill: i ? T.text1 : "#70e7b5" }),
        text(x, landscapeH + 64, s.label, { font: "sansMd", size: small ? 14 : 15, fill: "#bbc1c9", anchor: "middle" }),
      ].join("");
    }),
    "</g>",
    rect(0.5, 0.5, w - 1, h - 1, { stroke: T.line, rx: 14 }),
  ].join("");
  const css = `
@media (prefers-reduced-motion:no-preference) {
  .aurora{animation:glow 9s ease-in-out infinite alternate}
  .ripples{animation:ripple 4s steps(3) infinite alternate}
  .smoke{animation:rise 5s steps(6) infinite}
  @keyframes glow{from{opacity:.78}to{opacity:1}}
  @keyframes ripple{to{transform:translateX(3px)}}
  @keyframes rise{0%{opacity:0}30%{opacity:.42}100%{opacity:0;transform:translate(3px,-6px)}}
  .star{animation:twinkle 4s ease-in-out infinite alternate}
  .star:nth-child(3n){animation-delay:-3s;animation-duration:3s}
  .star:nth-child(3n+2){animation-delay:-5s;animation-duration:5s}
  .star:first-child{animation:none}
  @keyframes twinkle{from{opacity:.36}to{opacity:1}}
}`;
  return svgDoc(w, h, body, { title: headerAlt(data), css });
}

// Each count opens the exact public search behind it. Individual links in
// the notes point to the most useful changes to read.
function openSource(data) {
  const { highlights, projects } = config.openSource;
  const countFor = (repos) => repos.reduce((sum, r) => sum + (data.counts[r] ?? 0), 0);
  function pulls(repos) {
    const count = countFor(repos);
    const query = [PUBLIC_PRS, ...repos.map(repo => `repo:${repo}`)].join(" ");
    return `[${count}&nbsp;PR${count === 1 ? "" : "s"}](https://github.com/search?q=${encodeURIComponent(query)}&type=pullrequests)`;
  }
  const featured = highlights.map(({ name, logo, label, url, repos, note }) => {
    const meta = [label && `[${label}](${url})`, repos && pulls(repos)].filter(Boolean);
    const target = repos ? `https://github.com/${repos[0]}` : url;
    const icon = `<a href="${esc(target)}"><img src="./profile/assets/logos/${logo}" width="20" height="20" align="absmiddle" alt="${esc(name)}"></a>`;
    return `${icon} &nbsp;**${name}** · ${meta.join(" · ")}<br>${note}`;
  });

  const listed = new Set([...highlights, ...projects].flatMap(p => p.repos ?? []));
  const others = Object.keys(data.counts).filter(repo => !listed.has(repo)).sort();
  const more = [...projects, ...others.map(repo => ({ name: repo, repos: [repo] }))]
    .filter(p => countFor(p.repos));
  const names = more.slice(0, 2).map(p => p.name);
  if (more.length > 2) names.push(`${more.length - 2} more`);
  const summary = new Intl.ListFormat("en-GB").format(names);
  const entries = more.map(p => `- **${p.name}** · ${pulls(p.repos)}${p.note ? `<br>${p.note}` : ""}`);

  return [
    "### Open source contributions",
    ...featured,
    `<details>\n<summary>${summary || "All merged pull requests"}</summary>`,
    entries.join("\n"),
    `[All ${data.merged} merged pull requests](https://github.com/search?q=${encodeURIComponent(PUBLIC_PRS)}&type=pullrequests) across ${Object.keys(data.counts).length} public repositories outside my account.`,
    "</details>",
  ].join("\n\n");
}

// Each community logo is its own link, with a solid background in both themes.
function communityIcon(org) {
  const body = tile(3, 4, 26, dataUri(`profile/assets/logos/${org.logo}`), {
    rx: 6, fill: org.tile, inset: org.inset, slice: !org.inset,
  });
  return svgDoc(32, 34, body, { title: org.name });
}

// One linked row. GitHub renders each image as a single link, so the
// directory is a grid of these rather than one picture full of dead text.
// Small screens keep the two columns, with a larger title beside the icon
// and room for a two-line summary underneath.
function chip({ title, line, meta, icon, tileFill = "#ffffff" }, small) {
  const w = small ? 210 : 430;
  const h = small ? 116 : 86;
  const x = small ? 14 : 16;
  const titleX = small ? 56 : 70;
  const metaWidth = !small && meta ? measure("mono", meta, 11.5) + 18 : 0;
  const summary = wrap(line, "sans", small ? 15 : 13, small ? w - 28 : w - 92, small ? 2 : 1);
  const body = [
    rect(4.5, 4.5, w - 9, h - 9, { fill: T.panel, stroke: T.line, rx: 12 }),
    tile(x, small ? 16 : 22, small ? 34 : 42, dataUri(icon), { rx: small ? 8 : 10, fill: tileFill }),
    text(titleX, small ? 39 : 40, title, { font: "sansMd", size: fit(title, "sansMd", 17, w - titleX - (small ? 14 : 46) - metaWidth) }),
    ...summary.map((part, i) => text(small ? x : titleX, small ? 74 + i * 20 : 62, part, {
      size: small ? 15 : 13, fill: small ? "#c2c7cd" : T.text2,
    })),
    !small && meta ? text(w - 41, 39, meta, { font: "mono", size: 11.5, fill: "#99c9ba", anchor: "end" }) : "",
    small ? "" : arrow(w - 28, 30, 8, T.accent),
  ].join("");
  return svgDoc(w, h, body, { title: `${title}. ${line}` });
}

/* ── Build ────────────────────────────────────────────────────────────── */

console.log(process.argv.includes("--offline") ? "Using cached data…" : "Fetching data…");
const counts = await cached("counts", mergedPullRequests);
const npm = {};
for (const pkg of config.npmPackages) npm[pkg] = await cached(`npm:${pkg}`, () => npmDownloads(pkg));
const repos = {};
for (const f of config.featured.filter((f) => f.repo)) {
  repos[f.repo] = await cached(`repo:${f.repo}`, async () => {
    const r = await github(`/repos/${f.repo}`);
    return { language: r.language, stars: r.stargazers_count, forks: r.forks_count, pushed: r.pushed_at };
  });
}

const data = {
  counts,
  merged: Object.values(counts).reduce((a, b) => a + b, 0),
  npm,
  npmTotal: Object.values(npm).reduce((a, b) => a + b, 0),
};
console.log(`  ${data.merged} merged PRs, ${data.npmTotal} npm downloads`);

console.log("Rendering…");
mkdirSync(OUT, { recursive: true });
for (const f of readdirSync(OUT)) rmSync(path.join(OUT, f));

const files = {};
const write = (name, svg) => {
  writeFileSync(path.join(OUT, name), svg);
  files[name] = createHash("sha1").update(svg).digest("hex").slice(0, 10);
  console.log(`  ${name.padEnd(16)} ${(svg.length / 1024).toFixed(0)} KB`);
};

write("header.svg", header(data));
write("header-mobile.svg", header(data, true));

const p = config.profile;
const directory = config.featured.map((project, i) => {
  const file = `project-${i + 1}`;
  const interpolate = value => fill(value, data, repos[project.repo]);
  const line = interpolate(project.line);
  const meta = project.meta && interpolate(project.meta);
  const item = { title: project.name, line, meta, icon: project.icon, tileFill: project.iconTile };
  write(`${file}.svg`, chip(item));
  write(`${file}-mobile.svg`, chip({
    ...item, title: project.compact || item.title, line: interpolate(project.compactLine || project.line),
  }, true));
  return { file, href: project.url, alt: [project.name, meta, line].filter(Boolean).join(" · ") };
});

const iconFile = org => `logo-${path.parse(org.logo).name}`;
for (const org of [...config.community.ambassadors, ...config.community.events]) {
  write(`${iconFile(org)}.svg`, communityIcon(org));
}

writeFileSync(CACHE, `${JSON.stringify(cache, null, 2)}\n`);

/* ── README ───────────────────────────────────────────────────────────── */

const asset = name => `./profile/generated/${name}.svg?v=${files[`${name}.svg`]}`;
const picture = (name, width, alt) =>
  `<picture><source media="(max-width: 1011px)" srcset="${asset(name + "-mobile")}">` +
  `<img src="${asset(name)}" width="${width}" alt="${esc(alt)}"></picture>`;
const a = (href, inner) => `<a href="${esc(href)}">${inner}</a>`;

function communityLinks(orgs) {
  return orgs.map(org => {
    const name = esc(org.name);
    const src = asset(iconFile(org));
    return a(org.url, `<img src="${src}" width="32" height="34" align="absmiddle" alt="${name}" title="${name}">`);
  }).join("");
}

const dirRows = [];
for (let i = 0; i < directory.length; i += 2) {
  dirRows.push(directory.slice(i, i + 2).map(item => a(item.href, picture(item.file, "50%", item.alt))).join(""));
}

const readme = `<!-- Generated by scripts/build-profile.mjs from profile.config.json. Edit those, not this file. -->

${a(p.siteUrl, picture("header", "100%", headerAlt(data)))}

${openSource(data)}

### My projects

${dirRows.join("<br>")}

<details>
<summary>Fine-tuning, agents and SQL demos</summary>

${config.explore.map(note => `- ${note}`).join("\n")}

</details>

<p align="center">Ambassador&nbsp;for&nbsp;${communityLinks(config.community.ambassadors)}<br>Events&nbsp;with&nbsp;${communityLinks(config.community.events)}</p>

<p align="center">${config.links.map(l => a(l.url, esc(l.label))).join(" &nbsp;· ")}</p>
`;

writeFileSync(at("README.md"), readme);
console.log("Wrote README.md");
