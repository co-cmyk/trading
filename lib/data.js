// Loads the pre-aggregated data produced by the Colab notebook (or scripts/export_app_data.py).
// meta.json      - dictionaries, coverage, methodology
// cells.bin.gz   - columnar binary: one row per route x direction x day x hour
// routes/r<i>.json.gz - per-route detail: histograms, stop profile, sampled source records
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');
const TYPED = { Float32: Float32Array, Uint16: Uint16Array, Uint8: Uint8Array };

let META = null;
let CELLS = null;
const ROUTE_CACHE = new Map();

export function getMeta() {
  if (META) return META;
  const m = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'meta.json'), 'utf8'));
  m.routeByName = new Map(m.routes.map((r) => [r.name.toUpperCase(), r]));
  m.dayByDate = new Map(m.days.map((d) => [d.date, d]));
  m.dayByIndex = new Map(m.days.map((d) => [d.i, d]));
  m.firstDate = m.days[0].date;
  m.lastDate = m.days[m.days.length - 1].date;
  META = m;
  return m;
}

export function getCells() {
  if (CELLS) return CELLS;
  const m = getMeta();
  const raw = zlib.gunzipSync(fs.readFileSync(path.join(DATA_DIR, m.cells.file)));
  const ab = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
  const c = { n: m.cells.n };
  for (const col of m.cells.columns) c[col.name] = new TYPED[col.type](ab, col.offset, col.length);
  // rows are sorted by rd (route-direction id): build [start, end) ranges
  const nrd = m.rd.length;
  c.rdStart = new Int32Array(nrd).fill(-1);
  c.rdEnd = new Int32Array(nrd).fill(-1);
  for (let i = 0; i < c.n; i++) {
    const rd = c.rd[i];
    if (c.rdStart[rd] < 0) c.rdStart[rd] = i;
    c.rdEnd[rd] = i + 1;
  }
  CELLS = c;
  return c;
}

export function getRouteDetail(routeIndex) {
  if (ROUTE_CACHE.has(routeIndex)) return ROUTE_CACHE.get(routeIndex);
  const m = getMeta();
  const r = m.routes[routeIndex];
  const p = path.join(DATA_DIR, r.file);
  if (!fs.existsSync(p)) return null;
  const d = JSON.parse(zlib.gunzipSync(fs.readFileSync(p)).toString('utf8'));
  if (ROUTE_CACHE.size > 40) ROUTE_CACHE.delete(ROUTE_CACHE.keys().next().value);
  ROUTE_CACHE.set(routeIndex, d);
  return d;
}

// Small public summary for the browser (no binary data)
export function publicMeta() {
  const m = getMeta();
  return {
    title: m.title,
    generated: m.generated,
    source: m.source,
    measure: m.measure,
    periods: m.periods,
    days: m.days,
    months: m.months,
    status_total: m.status_total,
    routes: m.routes.map((r) => ({ name: r.name, borough: r.borough, type: r.type, n_valid: r.n_valid, dirs: r.dirs })),
    routes_without_valid_records: m.routes_without_valid_records,
    defaults: m.defaults,
    firstDate: m.firstDate,
    lastDate: m.lastDate,
  };
}
