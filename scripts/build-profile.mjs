#!/usr/bin/env node
// Builds the profile: SVG panels in profile/generated/ and README.md, from
// profile.config.json plus live GitHub, npm and blog data. Standard library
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
  well: "#0c0d0f",
  line: "#26282c",
  faint: "#1c1d20",
  text1: "#f2f3f4",
  text2: "#a1a5ac",
  text3: "#80858d",
  accent: "#47b990",
  accentInk: "#06231a",
};

const CODE = {
  k: "#a5b4fc", // keyword
  f: "#f2f3f4", // function
  s: "#7cebcb", // string / highlight
  c: "#80858d", // comment / prompt
  p: "#a1a5ac", // punctuation / plain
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

// Colored runs on one line, laid out with measured widths.
function runs(x, y, parts, { size = 12, colors = CODE } = {}) {
  let cx = x;
  let out = "";
  for (const [kind, str] of parts) {
    out += text(cx, y, str, { font: "mono", size, fill: colors[kind] ?? T.text1 });
    cx += measure("mono", str, size);
  }
  return out;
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
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(
    title
  )}"><title>${esc(title)}</title><style>${faces}text{font-kerning:normal;white-space:pre}${css}</style>${body}</svg>`;
}

// Panel chrome: a rounded frame with a title bar. Returns the bar's markup.
function frame(x, y, w, h, label, right) {
  return [
    rect(x + 0.5, y + 0.5, w - 1, h - 1, { fill: T.panel, stroke: T.line, rx: 12 }),
    text(x + 18, y + 27, label, { font: "mono", size: 13, fill: T.text1 }),
    right ? text(x + w - 18, y + 27, right, { font: "mono", size: 12, fill: T.text3, anchor: "end" }) : "",
    hline(x + 1, x + w - 1, y + 43),
  ].join("");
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

async function latestPosts(feed, count) {
  const res = await fetch(feed, { headers: { "User-Agent": USER } });
  if (!res.ok) throw new Error(`${res.status} for ${feed}`);
  const xml = await res.text();
  const tag = (block, name) =>
    (block.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`)) ?? [])[1]
      ?.replace(/<!\[CDATA\[|\]\]>/g, "")
      .replace(/&amp;/g, "&")
      .trim();
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, count).map(([, item]) => ({
    title: tag(item, "title"),
    url: tag(item, "link"),
    date: new Date(tag(item, "pubDate")).toISOString().slice(0, 10),
  }));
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
  const stars = [];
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
  for (let i = 0; i < 68; i++) {
    const x = Math.floor(random() * width);
    const y = Math.floor(random() * 33);
    const cross = i % 10 === 0;
    const star = cross ? "M-1 0h3v1h-3zM0 -1h1v3h-1z" : "M0 0h1v1h-1z";
    stars.push(`<path transform="translate(${x} ${y})" opacity="${cross ? 1 : 0.45}" d="${star}"/>`);
  }
  sky.push(`<g class="stars" fill="#c4ffe2">${stars.join("")}</g>`);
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

function headerAlt(data) {
  const { name, intro, stats } = config.profile;
  return [name, intro, ...stats.map(s => `${fill(s.value, data)} ${s.label}`)].join(" · ");
}

function header(data, small = false) {
  const p = config.profile;
  const w = small ? 420 : W;
  const landscapeH = small ? 172 : 204;
  const h = landscapeH + (small ? 84 : 88);
  const plotWidth = small ? 360 : 540;
  const plotHeight = (plotWidth / 180) * 68;
  const left = small ? 20 : 32;
  const nameSize = small ? 41 : 58;
  const body = [
    `<defs><clipPath id="frame">${rect(0, 0, w, h, { rx: 14 })}</clipPath>
      <linearGradient id="shade"><stop stop-color="#0c1117"/><stop offset="1" stop-color="#0c1117" stop-opacity="0"/></linearGradient></defs>`,
    '<g clip-path="url(#frame)">',
    rect(0, 0, w, h, { fill: "#0c1117" }),
    `<svg x="${w - plotWidth}" y="${landscapeH - plotHeight}" width="${plotWidth}" height="${plotHeight}" viewBox="0 0 180 68" shape-rendering="crispEdges">${nightSky()}</svg>`,
    rect(w - plotWidth - 1, 0, small ? 250 : 220, landscapeH, { fill: "url(#shade)" }),
    small ? '<linearGradient id="fade" x2="0" y2="1"><stop stop-color="#0c1117"/><stop offset="1" stop-color="#0c1117" stop-opacity="0"/></linearGradient><rect y="35" width="420" height="38" fill="url(#fade)"/>' : "",
    `<g transform="translate(${left} ${small ? 20 : 34})" fill="none" stroke="#70e7b5" stroke-width="1.8">
      <circle cx="3" cy="3" r="2.4"/><circle cx="3" cy="15" r="2.4"/><circle cx="14" cy="3" r="2.4"/>
      <path d="M3 5v8m11-8q0 5-5.5 5T3 13"/></g>`,
    text(left + 26, small ? 34 : 48, `@${USER}`, { font: "mono", size: 14, fill: "#70e7b5" }),
    text(left - 2, small ? 84 : 116, p.name, { font: "hand", size: nameSize }),
    ...wrap(p.intro, "sans", small ? 16 : 18, small ? 165 : 390).map((line, i) =>
      text(left, (small ? 115 : 156) + i * 22, line, { font: "sans", size: small ? 16 : 18, fill: "#c6d1d7" })),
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
  .stars{animation:twinkle 5s ease-in-out infinite alternate}
  @keyframes twinkle{from{opacity:0.55}to{opacity:1}}
}`;
  return svgDoc(w, h, body, { title: headerAlt(data), css });
}

/* Banners for the project cards: 404 x 208. */

const BW = 404;
const BH = 208;

function bannerGlow(x, y, palette, field, cell = 6) {
  return dither({ x0: x, y0: y, cols: Math.ceil(BW / cell), rows: Math.ceil(BH / cell), cell, palette, field });
}

function banner(b, x, y) {
  const clip = id("b");
  let inner = "";

  if (b.type === "image") {
    inner = `<image href="${dataUri(b.src)}" x="${x}" y="${y}" width="${BW}" height="${BH}" preserveAspectRatio="xMidYMin slice"/>`;
  }

  if (b.type === "code") {
    inner = [
      rect(x, y, BW, BH, { fill: T.well }),
      bannerGlow(x, y, b.glow, (u, v) => (1 - Math.hypot((u - 1) * 1.1, v - 1.15) / 1.05) ** 1.6),
      tile(x + 20, y + 20, 40, dataUri(b.logo), { rx: 10, inset: 0.9 }),
      text(x + 72, y + 45, b.label ?? "", { font: "mono", size: 12.5, fill: T.text2 }),
      rect(x + 20, y + 80, BW - 40, 106, { fill: "rgba(8,9,10,0.82)", stroke: T.line, rx: 8 }),
      ...b.lines.map((parts, i) => runs(x + 34, y + 106 + i * 21, parts, { size: 11.5 })),
    ].join("");
  }

  if (b.type === "icon") {
    const size = 108;
    inner = [
      rect(x, y, BW, BH, { fill: T.well }),
      bannerGlow(x, y, b.glow, (u, v) => (1 - Math.hypot((u - 0.5) * 1.6, v - 0.42) / 0.75) ** 1.3),
      tile(x + (BW - size) / 2, y + 30, size, dataUri(b.src), { rx: 26, fill: "#ececec" }),
      text(x + BW / 2, y + 172, b.caption, { font: "mono", size: 12, fill: T.text2, anchor: "middle" }),
    ].join("");
  }

  if (b.type === "terminal") {
    inner = [
      rect(x, y, BW, BH, { fill: T.well }),
      bannerGlow(x, y, b.glow, (u, v) => (v - (0.52 + 0.16 * Math.sin(TAU * u * 1.5 + 1) + 0.07 * Math.sin(TAU * u * 5))) * 2.4),
      rect(x + 22, y + 22, 286, 132, { fill: "rgba(8,9,10,0.9)", stroke: T.line, rx: 8 }),
      ...[0, 1, 2].map((i) => `<circle cx="${x + 38 + i * 13}" cy="${y + 37}" r="4" fill="#33363b"/>`),
      hline(x + 23, x + 307, y + 51.5, T.faint),
      ...b.lines.map((parts, i) => runs(x + 36, y + 76 + i * 21, parts, { size: 12, colors: { ...CODE, s: "#f0a14a", p: T.text1 } })),
    ].join("");
  }

  return `<clipPath id="${clip}">${rect(x, y, BW, BH, { rx: 8 })}</clipPath><g clip-path="url(#${clip})">${inner}</g>${rect(
    x + 0.5,
    y + 0.5,
    BW - 1,
    BH - 1,
    { rx: 8, stroke: "rgba(255,255,255,0.07)" }
  )}`;
}

const CW = 430;
// Top bar 44, banner, title, three description lines, meta row, CTA row.
const CARD_DESC_Y = 5 + 44 + 8 + BH + 74;
const CARD_META_Y = CARD_DESC_Y + 3 * 21 + 8;
const CARD_CTA_Y = CARD_META_Y + 64;
const CARD_H = CARD_CTA_Y + 56 + 5;

function card(f, data) {
  const repo = f.repo ? data.repos[f.repo] : null;
  const x = 5;
  const y = 5;
  const w = CW - 10;
  const descY = CARD_DESC_Y;
  const desc = wrap(f.description, "sans", 14.5, w - 34, 3);
  const metaY = CARD_META_Y;
  const ctaY = CARD_CTA_Y;
  const cellW = w / 3;

  const ctaLabel = f.cta.toUpperCase();
  const btnW = measure("mono", ctaLabel, 11.5, 1) + 44;
  const btnX = x + w - 14 - btnW;

  const body = [
    frame(x, y, w, CARD_H - 10, f.name, f.kind.toUpperCase()),
    banner(f.banner, x + 8, y + 52),
    text(x + 18, y + 52 + BH + 46, f.name, { font: "sansMd", size: 26, fill: T.text1 }),
    ...desc.map((line, i) => text(x + 18, descY + i * 21, line, { font: "sans", size: 14.5, fill: T.text2 })),
    hline(x + 1, x + w - 1, metaY + 0.5),
    ...f.meta.map((m, i) =>
      [
        i ? vline(x + i * cellW + 0.5, metaY + 1, ctaY) : "",
        text(x + i * cellW + 16, metaY + 24, m.label, { font: "mono", size: 10, fill: T.text3, spacing: 0.8, upper: true }),
        (() => {
          const value = fill(m.value, data, repo);
          const size = fit(value, "mono", 14, cellW - 30);
          return text(x + i * cellW + 16, metaY + 46, value, { font: "mono", size, fill: T.text1 });
        })(),
      ].join("")
    ),
    hline(x + 1, x + w - 1, ctaY + 0.5),
    text(x + 18, ctaY + 32, f.host, { font: "mono", size: 12, fill: T.text3 }),
    rect(btnX, ctaY + 11, btnW, 32, { fill: T.accent, rx: 7 }),
    text(btnX + 16, ctaY + 31, ctaLabel, { font: "mono", size: 11.5, fill: T.accentInk, spacing: 1 }),
    arrow(btnX + btnW - 24, ctaY + 22.5, 8, T.accentInk),
  ].join("");

  return svgDoc(CW, CARD_H, body, { title: `${f.name}: ${f.description}` });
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
    "### Open source",
    ...featured,
    `<details>\n<summary>${summary || "All merged pull requests"}</summary>`,
    entries.join("\n"),
    `[All ${data.merged} merged pull requests](https://github.com/search?q=${encodeURIComponent(PUBLIC_PRS)}&type=pullrequests) across ${Object.keys(data.counts).length} public repositories outside my account.`,
    "</details>",
  ].join("\n\n");
}

function community() {
  let y = 44;
  const rows = [];
  for (const c of config.community) {
    const detail = wrap(c.detail, "sans", 13.5, W - 100, 2);
    const h = 30 + 22 + detail.length * 19;
    rows.push(
      y > 44 ? hline(1, W - 1, y + 0.5, T.faint) : "",
      tile(28, y + 18, 38, dataUri(c.logo), { fill: c.tile, rx: 10, inset: c.inset ?? 1, slice: !c.inset }),
      text(82, y + 34, c.title, { font: "sansMd", size: 15, fill: T.text1 }),
      ...detail.map((line, i) => text(82, y + 55 + i * 19, line, { font: "sans", size: 13.5, fill: T.text2 }))
    );
    y += h;
  }
  const H = y + 10;
  const body = [frame(0, 0, W, H, "community", "events · ambassador programs"), ...rows].join("");
  return svgDoc(W, H, body, {
    title: `Community: ${config.community.map((c) => `${c.title}. ${c.detail}`).join(" ")}`,
  });
}

function writing(posts) {
  const wcfg = config.writing;
  const host = wcfg.url.replace(/^https?:\/\//, "");
  const rows = [
    { title: wcfg.pinned.title, right: wcfg.pinned.detail, pinned: true },
    ...posts.map((p) => ({ title: p.title, right: p.date })),
  ];
  let y = 44;
  const out = [];
  for (const r of rows) {
    out.push(
      y > 44 ? hline(1, W - 1, y + 0.5, T.faint) : "",
      r.pinned ? rect(28, y + 17, 52, 18, { rx: 4, fill: "rgba(71,185,144,0.14)" }) : "",
      r.pinned ? text(54, y + 30, "course", { font: "mono", size: 10, fill: T.accent, anchor: "middle", spacing: 0.8, upper: true }) : "",
      text(r.pinned ? 92 : 28, y + 31, r.title, { font: r.pinned ? "sansMd" : "sans", size: 15, fill: T.text1 }),
      text(W - 28, y + 31, r.right, { font: "mono", size: 12, fill: T.text3, anchor: "end" })
    );
    y += 50;
  }
  const H = y + 2;
  const body = [frame(0, 0, W, H, "writing", host), ...out].join("");
  return svgDoc(W, H, body, { title: `Writing: ${rows.map((r) => r.title).join("; ")}` });
}

// One linked row. GitHub renders each image as a single link, so the
// directory is a grid of these rather than one picture full of dead text.
// Small screens keep the two columns, with a larger title beside the icon
// and room for a two-line summary underneath.
function chip({ title, line, icon, tileFill = "#ffffff", inset = 1, slice = true }, small) {
  const w = small ? 210 : 430;
  const h = small ? 116 : 86;
  const x = small ? 14 : 16;
  const titleX = small ? 56 : 70;
  const summary = wrap(line, "sans", small ? 15 : 13, small ? w - 28 : w - 92, small ? 2 : 1);
  const body = [
    rect(4.5, 4.5, w - 9, h - 9, { fill: T.panel, stroke: T.line, rx: 12 }),
    tile(x, small ? 16 : 22, small ? 34 : 42, dataUri(icon), { rx: small ? 8 : 10, fill: tileFill, inset, slice }),
    text(titleX, small ? 39 : 40, title, { font: "sansMd", size: fit(title, "sansMd", 17, w - titleX - (small ? 14 : 36)) }),
    ...summary.map((part, i) => text(small ? x : titleX, small ? 74 + i * 20 : 62, part, {
      size: small ? 15 : 13, fill: small ? "#c2c7cd" : T.text2,
    })),
    small ? "" : arrow(w - 28, 28, 8, T.accent),
  ].join("");
  return svgDoc(w, h, body, { title: `${title}. ${line}` });
}

function labelChip(label, small) {
  const w = small ? 210 : 430;
  const h = small ? 50 : 44;
  const body = [
    rect(4.5, 4.5, w - 9, h - 9, { fill: T.panel, stroke: T.line, rx: 12 }),
    text(18, h / 2 + 5, label, { font: "mono", size: small ? 16 : 14, spacing: 0.4 }),
    arrow(w - 28, h / 2 - 4, 8, T.accent),
  ].join("");
  return svgDoc(w, h, body, { title: label });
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
    return { language: r.language, stars: r.stargazers_count, pushed: r.pushed_at };
  });
}
const posts = await cached("posts", () => latestPosts(config.writing.feed, config.writing.count));

const data = {
  counts,
  merged: Object.values(counts).reduce((a, b) => a + b, 0),
  npm,
  npmTotal: Object.values(npm).reduce((a, b) => a + b, 0),
  repos,
};
console.log(`  ${data.merged} merged PRs, ${data.npmTotal} npm downloads, ${posts.length} posts`);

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
const directory = [
  { href: `${p.siteUrl}/projects`, alt: "Projects", label: "projects" },
  { href: `${p.siteUrl}/devrel`, alt: "Developer communities", label: "community" },
];
const rows = Math.max(config.featured.length, config.community.length);
for (let i = 0; i < rows; i++) {
  const f = config.featured[i];
  const c = config.community[i];
  if (f) {
    const line = fill(f.line || f.description, data);
    directory.push({
      href: f.url, alt: `${f.name}. ${line}`,
      title: f.name, line, icon: f.icon, tileFill: f.iconTile,
    });
  }
  if (c) {
    directory.push({
      href: c.url, alt: `${c.title}. ${c.line}`,
      title: c.title.replace(/^Host, /, ""), compact: c.compact, line: c.line,
      icon: c.logo, tileFill: c.tile, inset: c.inset, slice: !c.inset,
    });
  }
}
directory.forEach((item, i) => {
  item.file = `dir-${i + 1}`;
  write(`${item.file}.svg`, item.label ? labelChip(item.label) : chip(item));
  const mobile = { ...item, title: item.compact || item.title };
  write(`${item.file}-mobile.svg`, item.label ? labelChip(item.label, true) : chip(mobile, true));
});

writeFileSync(CACHE, `${JSON.stringify(cache, null, 2)}\n`);

/* ── README ───────────────────────────────────────────────────────────── */

const asset = name => `./profile/generated/${name}.svg?v=${files[`${name}.svg`]}`;
const picture = (name, width, alt) =>
  `<picture><source media="(max-width: 1011px)" srcset="${asset(name + "-mobile")}">` +
  `<img src="${asset(name)}" width="${width}" alt="${esc(alt)}"></picture>`;
const a = (href, inner) => `<a href="${esc(href)}">${inner}</a>`;

const dirRows = [];
for (let i = 0; i < directory.length; i += 2) {
  dirRows.push(directory.slice(i, i + 2).map(item => a(item.href, picture(item.file, "50%", item.alt))).join(""));
}

const readme = `<!-- Generated by scripts/build-profile.mjs from profile.config.json. Edit those, not this file. -->

${a(p.siteUrl, picture("header", "100%", headerAlt(data)))}

${openSource(data)}

${dirRows.join("<br>")}

<p align="center">${config.links.map(l => a(l.url, esc(l.label))).join(" &nbsp;·&nbsp; ")}</p>
`;

writeFileSync(at("README.md"), readme);
console.log("Wrote README.md");
