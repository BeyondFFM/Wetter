import * as maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import { AmbientLight, DirectionalLight, LightingEffect } from '@deck.gl/core';
import { MapLibreOverlay } from '@deck.gl/maplibre';
import { H3HexagonLayer } from '@deck.gl/geo-layers';
import { GeoJsonLayer, ScatterplotLayer, TextLayer } from '@deck.gl/layers';
import { latLngToCell } from 'h3-js';
import { contours } from 'd3-contour';
import { aggregate, availableMonths, hourlyProfile, loadDataset, type Agg, type Dataset } from './data';
import { CITIES } from './cities';

type RGB = [number, number, number];
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const nf = (v: number, d = 0) => v.toLocaleString('de-DE', { minimumFractionDigits: d, maximumFractionDigits: d });
const MONTHS = ['Jan', 'Feb', 'Mär', 'Apr', 'Mai', 'Jun', 'Jul', 'Aug', 'Sep', 'Okt', 'Nov', 'Dez'];
const METRICS = [
  { label: 'Regen/Std Nacht÷Tag', title: 'Regen je Stunde: Nacht ÷ Tag' },
  { label: 'Nachtanteil %', title: 'Anteil der Regenmenge, der nachts fällt' },
  { label: 'Regenstunden', title: 'Anteil Regenstunden: Nacht ÷ Tag' },
  { label: 'Gesamtmenge mm', title: 'Gesamtregenmenge' },
];

// ---------- Farben ----------
// Divergent um den Median: wenig Regen = warmes Sand/Orange, Mitte = hell, viel Regen = dunkles Blau
const LOW: RGB = [208, 142, 66], CENTER: RGB = [238, 242, 247], HIGH: RGB = [12, 38, 128];
const DAY: RGB = [226, 160, 62], NIGHT: RGB = [62, 40, 176]; // Nacht/Tag: Mitte hell, Nacht = dunkles Violett
const mix = (a: RGB, b: RGB, t: number): RGB => a.map((x, i) => Math.round(x + (b[i] - x) * t)) as RGB;
const div = (v: number) => (v < 0 ? mix(CENTER, DAY, Math.min(1, -v)) : mix(CENTER, NIGHT, Math.min(1, v)));
const seq = (mm: number, r: { min: number; mid: number; max: number }) =>
  mm < r.mid ? mix(CENTER, LOW, Math.min(1, (r.mid - mm) / (r.mid - r.min || 1))) : mix(CENTER, HIGH, Math.min(1, (mm - r.mid) / (r.max - r.mid || 1)));
const css = (c: RGB) => `rgb(${c.join(',')})`;

// ---------- Zustand ----------
const state = { metric: 0, year: 0, month: 0, sel: -1, extruded: false, relief: false };
let ds: Dataset, agg: Agg, avail: number[] = [];
const fullYear = () => avail.length === 12;
const spanLabel = () => (avail.length === 1 ? MONTHS[avail[0] - 1] : `${MONTHS[avail[0] - 1]}–${MONTHS[avail.at(-1)! - 1]}`);
const perLabel = () => (state.month ? 'im ' + MONTHS[state.month - 1] : fullYear() ? 'pro Jahr' : 'im Zeitraum ' + spanLabel());
let range = { min: 0, mid: 0.5, max: 1 };

const hash = new URLSearchParams(location.hash.slice(1));
state.metric = Number(hash.get('m') ?? 0); state.year = Number(hash.get('y') ?? 0); state.month = Number(hash.get('mo') ?? 0);
state.relief = hash.get('r') === '1';

const value = (i: number) => (state.metric === 3 ? agg.total[i] : state.metric === 2 ? agg.lrWet[i] : agg.lrRate[i]);
const fillColor = (i: number): [number, number, number, number] => {
  const c = state.metric === 3 ? seq(agg.total[i], range) : div(Math.max(-1, Math.min(1, value(i))));
  return [...c, 225];
};
const display = (i: number) => {
  if (state.metric === 3) return `${nf(agg.total[i])} mm`;
  if (state.metric === 1) return `${nf((100 * agg.night[i]) / (agg.total[i] || 1), 1)} %`;
  return `×${nf(2 ** value(i), 2)}`;
};
const nearestCity = (i: number) => CITIES.reduce((b, c) => {
  const d = Math.hypot((c[1] - ds.lon[i]) * 0.63, c[2] - ds.lat[i]);
  return d < b[1] ? ([c[0], d] as [string, number]) : b;
}, ['', 1e9] as [string, number])[0];
const periodText = () => `${state.month ? MONTHS[state.month - 1] : 'Jahr'}${state.year ? ' ' + state.year : ''}`;

// ---------- Relief (Isobänder, „Papercut“) ----------
// Die Hexagon-Werte werden auf ein feines Raster geglättet und in Stufen geschnitten (d3-contour).
// Jede Stufe ist ein Polygon „Wert ≥ Schwelle“; gestapelt (und im 3D-Modus extrudiert) ergibt das Papierlagen.
const REL = { gx: 300, l0: 5.6, l1: 15.3, a0: 47.1, a1: 55.2, sigma2: 0.014, cutoff2: 0.04, layerM: 5500 };
const KX = Math.cos((51 * Math.PI) / 180);
const REL_GY = Math.round((REL.gx * (REL.a1 - REL.a0)) / ((REL.l1 - REL.l0) * KX));
interface Band { type: 'Feature'; geometry: { type: 'MultiPolygon'; coordinates: number[][][][] }; properties: { v: number; k: number } }
interface ReliefCache { inside: Uint8Array; off: Uint32Array; idx: Int32Array; w: Float32Array }
let reliefCache: ReliefCache | null = null;
let reliefBands: Band[] = [];
let reliefLevels = 1;

/** Einmalig: welche Rasterpunkte liegen in Deutschland, und welche Zellen tragen mit welchem Gewicht zu ihnen bei. */
function buildReliefCache(): ReliefCache {
  const { gx, l0, l1, a0, a1 } = REL, gy = REL_GY, n = gx * gy;
  const inCells = new Set(ds.cells);
  const BX = 0.35, BY = 0.2, bins = new Map<number, number[]>();
  const key = (x: number, y: number) => x * 1000 + y;
  ds.cells.forEach((_, i) => {
    const k = key(Math.floor(ds.lon[i] / BX), Math.floor(ds.lat[i] / BY));
    const b = bins.get(k);
    if (b) b.push(i); else bins.set(k, [i]);
  });
  const inside = new Uint8Array(n), off = new Uint32Array(n + 1), idx: number[] = [], w: number[] = [];
  for (let y = 0; y < gy; y++) {
    const la = a1 - ((y + 0.5) / gy) * (a1 - a0);
    for (let x = 0; x < gx; x++) {
      const p = y * gx + x, lo = l0 + ((x + 0.5) / gx) * (l1 - l0);
      off[p] = idx.length;
      if (!inCells.has(latLngToCell(la, lo, ds.meta.res))) continue;
      inside[p] = 1;
      const bx = Math.floor(lo / BX), by = Math.floor(la / BY);
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
        for (const i of bins.get(key(bx + dx, by + dy)) ?? []) {
          const d2 = ((ds.lon[i] - lo) * KX) ** 2 + (ds.lat[i] - la) ** 2;
          if (d2 < REL.cutoff2) { idx.push(i); w.push(Math.exp(-d2 / REL.sigma2)); }
        }
      }
    }
  }
  off[n] = idx.length;
  return { inside, off, idx: Int32Array.from(idx), w: Float32Array.from(w) };
}

function reliefThresholds(): number[] {
  if (state.metric === 3) {
    const s = [...agg.total].sort((a, b) => a - b);
    const lo = s[Math.floor(s.length * 0.02)], hi = s[Math.floor(s.length * 0.99)];
    return Array.from({ length: 14 }, (_, k) => lo + ((hi - lo) * k) / 13);
  }
  return Array.from({ length: 15 }, (_, k) => -0.7 + k * 0.1);
}

function buildRelief() {
  const c = (reliefCache ??= buildReliefCache());
  const { gx, l0, l1, a0, a1 } = REL, gy = REL_GY, n = gx * gy;
  const th = reliefThresholds(), get = (i: number) => (state.metric === 3 ? agg.total[i] : value(i));
  const vals = new Float64Array(ds.cells.length);
  for (let i = 0; i < vals.length; i++) vals[i] = get(i);
  const lo = th[0] + 1e-6, hi = th[th.length - 1] + 1;
  const f = new Float64Array(n);
  for (let p = 0; p < n; p++) {
    if (!c.inside[p]) { f[p] = -1e9; continue; }
    let s = 0, ws = 0;
    for (let k = c.off[p]; k < c.off[p + 1]; k++) { s += c.w[k] * vals[c.idx[k]]; ws += c.w[k]; }
    f[p] = Math.min(hi, Math.max(lo, ws ? s / ws : lo));
  }
  const px = ([x, y]: number[]) => [l0 + (x / gx) * (l1 - l0), a1 - (y / gy) * (a1 - a0)];
  reliefLevels = th.length;
  reliefBands = contours().size([gx, gy]).thresholds(th)(f as unknown as number[]).map((m, k) => ({
    type: 'Feature', properties: { v: m.value, k },
    geometry: { type: 'MultiPolygon', coordinates: m.coordinates.map((poly) => poly.map((ring) => ring.map(px))) },
  }));
}

// Geglättete Werte streuen weniger als Einzelzellen: Relief nutzt die volle Farbskala schon bei ×1,5 statt ×2.
const REL_SPAN = 0.55, REL_FACTOR = 2 ** REL_SPAN;
const reliefColor = (v: number): RGB => (state.metric === 3 ? seq(v, range) : div(Math.max(-1, Math.min(1, (v + 0.05) / REL_SPAN))));

// ---------- Karte ----------
maplibregl.setWorkerUrl(workerUrl);
const wide = window.innerWidth > 980;
const coarse = window.matchMedia('(pointer: coarse)').matches;
const map = new maplibregl.Map({
  container: 'map',
  style: 'https://basemaps.cartocdn.com/gl/dark-matter-nolabels-gl-style/style.json',
  ...(wide ? { center: [10.45, 51.1], zoom: 5.5 } : { bounds: [[5.6, 47.0], [15.4, 55.3]], fitBoundsOptions: { padding: 6 } }),
  minZoom: wide ? 4.5 : 4, maxZoom: 10,
  attributionControl: { compact: true },
  // Touch: ein Finger scrollt die Seite, zwei Finger bewegen die Karte
  cooperativeGestures: coarse,
  locale: { 'CooperativeGesturesHandler.MobileHelpText': 'Mit zwei Fingern die Karte bewegen', 'CooperativeGesturesHandler.WindowsHelpText': 'Strg + Scrollen zum Zoomen', 'CooperativeGesturesHandler.MacHelpText': '⌘ + Scrollen zum Zoomen' },
});
if (wide) map.setPadding({ right: 300, top: 0, left: 350, bottom: 0 });
const overlay = new MapLibreOverlay({ interleaved: false, layers: [] });
map.addControl(overlay as unknown as maplibregl.IControl);

function layers() {
  const idx = [...ds.cells.keys()];
  const key = [state.metric, state.year, state.month, state.extruded];
  const norm = (i: number) => (agg.total[i] - range.min) / (range.max - range.min || 1);
  return [
    new H3HexagonLayer<number>({
      id: 'hex', data: idx, getHexagon: (i) => ds.cells[i], visible: !state.relief, pickable: true, autoHighlight: true, highlightColor: [255, 255, 255, 70],
      filled: true, extruded: state.extruded, stroked: false, coverage: 0.96,
      getFillColor: fillColor, getElevation: (i) => 2000 + norm(i) * 45000, elevationScale: 1,
      material: { ambient: 0.6, diffuse: 0.6, shininess: 20 },
      transitions: { getFillColor: 450, getElevation: 450 },
      updateTriggers: { getFillColor: key, getElevation: key },
      onHover: (info) => hover(info.index, info.x, info.y),
      onClick: (info) => { if (info.index >= 0) { select(info.index, false); hover(info.index, info.x, info.y); } },
    }),
    ...(state.relief ? [new GeoJsonLayer<Band['properties']>({
      id: 'relief', data: reliefBands as never, pickable: false, filled: true, stroked: !state.extruded, extruded: state.extruded, wireframe: false,
      getFillColor: (f) => [...reliefColor((f as unknown as Band).properties.v), 255],
      getElevation: (f) => ((f as unknown as Band).properties.k + 1) * REL.layerM,
      getLineColor: [255, 255, 255, 50], lineWidthMinPixels: 0.8,
      material: { ambient: 0.6, diffuse: 0.7, shininess: 10, specularColor: [90, 90, 110] },
      updateTriggers: { getFillColor: key, getElevation: key },
    })] : []),
    new GeoJsonLayer({ id: 'states', data: import.meta.env.BASE_URL + 'data/states.geojson', filled: false, stroked: true, getLineColor: [255, 255, 255, 55], lineWidthMinPixels: 1, pickable: false }),
    new ScatterplotLayer({ id: 'city-dots', data: CITIES.filter((c) => c[3]), getPosition: (c: (typeof CITIES)[0]) => [c[1], c[2]], getFillColor: [16, 20, 32, 255], stroked: true, getLineColor: [255, 255, 255, 255], lineWidthMinPixels: 1.2, radiusMinPixels: 3, radiusMaxPixels: 3.5, parameters: { depthCompare: 'always' } }),
    new TextLayer({
      id: 'city-labels', data: CITIES.filter((c) => c[3]), getPosition: (c: (typeof CITIES)[0]) => [c[1], c[2]], getText: (c: (typeof CITIES)[0]) => c[0],
      getSize: 12, getColor: [16, 20, 32, 255], getTextAnchor: 'start', getAlignmentBaseline: 'center', getPixelOffset: [8, 0],
      characterSet: 'auto', fontFamily: 'Inter, system-ui, -apple-system, sans-serif', fontWeight: 500, fontSettings: { sdf: true }, outlineWidth: 3, outlineColor: [255, 255, 255, 235], parameters: { depthCompare: 'always' },
    }),
    // Relief: Auswahl als Ring über dem Papier (Hex-Umriss läge unter den Lagen)
    ...(state.relief && state.sel >= 0 ? [new ScatterplotLayer({
      id: 'sel-ring', data: [state.sel], getPosition: (i: number) => [ds.lon[i], ds.lat[i], state.extruded ? (reliefLevels + 1) * REL.layerM : 0],
      filled: false, stroked: true, getLineColor: [255, 255, 255, 255], lineWidthMinPixels: 2.5, radiusMinPixels: 9, radiusMaxPixels: 14, parameters: { depthCompare: 'always' },
      updateTriggers: { getPosition: [state.extruded, reliefLevels] },
    })] : []),
    ...(!state.relief && state.sel >= 0 ? [new H3HexagonLayer<number>({
      id: 'sel', data: [state.sel], getHexagon: (i) => ds.cells[i], filled: false, stroked: true, extruded: false, getLineColor: [255, 255, 255, 255], lineWidthMinPixels: 2.5, coverage: 0.96,
    })] : []),
  ];
}
// Relief: Hauptlicht schräg von links vorn, damit Lagenkanten Schatten- und Lichtseite bekommen
const reliefLight = new LightingEffect({
  ambient: new AmbientLight({ color: [255, 255, 255], intensity: 0.55 }),
  key: new DirectionalLight({ color: [255, 250, 240], intensity: 2.1, direction: [-1.5, -3, -1.2] }),
  fill: new DirectionalLight({ color: [150, 160, 255], intensity: 0.5, direction: [2, 1, -0.6] }),
});
const redraw = () => overlay.setProps({ layers: layers(), effects: state.relief ? [reliefLight] : [] });
// Schmale Bildschirme: in der Schrägansicht etwas herauszoomen, sonst wird Deutschland seitlich angeschnitten
let fitZoom = 0;
map.once('load', () => { fitZoom = map.getZoom(); });
const applyPitch = () => map.easeTo({
  pitch: state.extruded ? (state.relief ? 62 : 52) : 0, bearing: state.extruded ? (state.relief ? -16 : -12) : 0, duration: 800,
  ...(wide || !fitZoom ? {} : { zoom: fitZoom - (state.extruded ? 0.25 : 0), center: [10.45, 51.1] }),
});

// ---------- Tooltip ----------
const tip = $('tip');
function hover(i: number, x: number, y: number) {
  if (i < 0 || i === undefined) { tip.style.opacity = '0'; return; }
  const nShare = agg.night[i] / (agg.total[i] || 1);
  const r = $('map').getBoundingClientRect(), tw = Math.min(260, window.innerWidth - 16);
  tip.style.opacity = '1';
  tip.style.maxWidth = `${tw}px`;
  tip.style.left = `${Math.max(8, Math.min(r.left + x + 16, window.innerWidth - tw - 8))}px`;
  tip.style.top = `${Math.max(8, Math.min(r.top + y + 16, window.innerHeight - 130))}px`;
  tip.innerHTML = `<b>Raum ${nearestCity(i)}</b><br>${state.metric === 3 ? '' : `${METRICS[state.metric].label.split(' ')[0]}: <b>${display(i)}</b><br>`}Gesamt <b>${nf(agg.total[i])} mm</b>` +
    `<br><span class="m">nachts ${nf(agg.night[i])} mm (${nf(nShare * 100)} %) · tags ${nf(agg.day[i])} mm</span>`;
}

// ---------- Seitenleiste ----------
function updatePanels() {
  const n = ds.cells.length;
  const sum = (a: Float32Array) => a.reduce((s, v) => s + v, 0);
  const avgTotal = sum(agg.total) / n, avgN = sum(agg.night) / n, avgD = sum(agg.day) / n;
  const pooled = Math.log2((avgN / agg.hN + 1e-9) / (avgD / agg.hD + 1e-9));
  const share = (100 * avgN) / (avgN + avgD || 1);
  const kpi = state.metric === 3 ? `${nf(avgTotal)} mm` : state.metric === 1 ? `${nf(share, 1)} %` : `×${nf(2 ** pooled, 2)}`;
  $('kpi').innerHTML = `${kpi}<span> Deutschland Ø</span>`;
  const over = (agg.lrRate.reduce((s, v) => s + (v > 0 ? 1 : 0), 0) / n) * 100;
  $('kpi-note').innerHTML = `Gesamtregen Ø <b>${nf(avgTotal)} mm</b> ${perLabel()}${state.year ? ' ' + state.year : ''}<br>${nf(over)} % der Fläche: nachts mehr Regen je Stunde`;

  const order = [...ds.cells.keys()].sort((a, b) => value(b) - value(a));
  const seen = new Set<string>(), top: number[] = [];
  for (const i of order) { const c = nearestCity(i); if (!seen.has(c)) { seen.add(c); top.push(i); if (top.length === 5) break; } }
  $('rank-title').textContent = state.metric === 3 ? 'Top 5 nasseste Räume' : 'Top 5 Nacht-Hotspots';
  $('rank').innerHTML = top.map((i) => `<li data-i="${i}"><span>Raum ${nearestCity(i)}</span><em>${display(i)}</em></li>`).join('');

  // Legende
  $('legend-title').textContent = METRICS[state.metric].title + (state.metric === 3 ? ` (${state.month ? 'pro Monat' : fullYear() ? 'pro Jahr' : 'Zeitraum ' + spanLabel()})` : '');
  const bar = $('legend-bar'), ticks = $('legend-ticks');
  if (state.metric === 3) {
    bar.style.background = `linear-gradient(90deg,${css(LOW)},${css(CENTER)} 50%,${css(HIGH)})`;
    ticks.innerHTML = [`${nf(range.min)} mm`, `Median ${nf(range.mid)} mm`, `${nf(range.max)} mm`].map((t) => `<span>${t}</span>`).join('');
  } else {
    bar.style.background = `linear-gradient(90deg,${css(DAY)},${css(CENTER)} 50%,${css(NIGHT)})`;
    const s = (r: number) => `${nf((100 * r * agg.hN) / (r * agg.hN + agg.hD))} %`;
    const f = state.relief ? REL_FACTOR : 2, fl = `×${nf(f, 1)}`;
    ticks.innerHTML = (state.metric === 1 ? [s(1 / f), s(1) + ' (zeitproportional)', s(f)] : [`Tag ${fl}`, 'gleich', `Nacht ${fl}`]).map((t) => `<span>${t}</span>`).join('');
  }
  updateSelection();
}

function updateSelection() {
  const i = state.sel;
  if (i < 0) { $('selection').textContent = 'Zelle auf der Karte anklicken oder Ort suchen.'; spark(-1); return; }
  const nShare = agg.night[i] / (agg.total[i] || 1);
  $('selection').innerHTML = `<b>Raum ${nearestCity(i)}</b> · ${periodText()}<br>Gesamt <b>${nf(agg.total[i])} mm</b> · nachts ${nf(agg.night[i])} mm (${nf(nShare * 100)} %)<br>Nacht ÷ Tag je Stunde: <b>×${nf(2 ** agg.lrRate[i], 2)}</b>`;
  spark(i);
}

function meanProfile() {
  const sum = new Array(24).fill(0), n = ds.cells.length;
  for (let c = 0; c < n; c++) hourlyProfile(ds, c, state.month).forEach((v, h) => (sum[h] += v / n));
  return sum as number[];
}

function spark(i: number) {
  const p = i < 0 ? meanProfile() : hourlyProfile(ds, i, state.month), max = Math.max(...p, 1e-6) * 1.15, avg = p.reduce((a, b) => a + b, 0) / 24;
  const W = 240, X = (h: number) => 8 + (h * (W - 16)) / 23, Y = (v: number) => 62 - (v / max) * 54;
  const { nightStart: ns, nightEnd: ne } = ds.meta;
  const band = (a: number, b: number) => `<rect x="${X(a) - 4}" y="4" width="${X(b) - X(a) + 8}" height="58" fill="rgba(139,123,255,.14)" rx="3"/>`;
  const pts = p.map((v, h) => `${X(h)},${Y(v)}`).join(' ');
  $('spark').innerHTML = band(0, ne) + band(ns, 23) +
    `<line x1="8" x2="${W - 8}" y1="${Y(avg)}" y2="${Y(avg)}" stroke="rgba(255,255,255,.25)" stroke-dasharray="3 3"/>` +
    `<polygon points="${X(0)},62 ${pts} ${X(23)},62" fill="rgba(122,104,255,.18)"/>` +
    `<polyline points="${pts}" fill="none" stroke="#8b7bff" stroke-width="2" stroke-linejoin="round"/>` +
    [0, 6, 12, 18, 23].map((h) => `<text x="${X(h)}" y="78" font-size="9" text-anchor="middle" fill="#8590a8">${h}</text>`).join('');
  $('spark-note').textContent = `${i < 0 ? 'Deutschland Ø. ' : ''}Ø mm je Stunde (lokale Zeit), ${state.month ? MONTHS[state.month - 1] : 'alle Monate'}, über alle Jahre. Nacht ${ns}–${ne} Uhr schattiert; gestrichelt = Tagesmittel.`;
}

function select(i: number, fly: boolean) {
  state.sel = i; redraw(); updateSelection();
  if (fly) map.flyTo({ center: [ds.lon[i], ds.lat[i]], zoom: Math.max(map.getZoom(), 7), duration: 900 });
  syncHash();
}

// ---------- Steuerung ----------
function recompute() {
  agg = aggregate(ds, { year: state.year, month: state.month });
  const sorted = [...agg.total].sort((a, b) => a - b);
  range = { min: sorted[0], mid: sorted[sorted.length >> 1], max: sorted.at(-1)! };
  if (state.relief) buildRelief();
  updatePanels(); redraw(); syncHash();
}
function syncHash() {
  const p = new URLSearchParams({ m: String(state.metric), y: String(state.year), mo: String(state.month) });
  if (state.sel >= 0) p.set('c', ds.cells[state.sel]);
  if (state.relief) p.set('r', '1');
  history.replaceState(null, '', '#' + p);
}
function seg(el: HTMLElement, labels: string[], current: number, on: (i: number) => void) {
  el.innerHTML = labels.map((l, i) => `<button data-i="${i}" class="${i === current ? 'on' : ''}">${l}</button>`).join('');
  el.onclick = (e) => {
    const i = (e.target as HTMLElement).dataset.i;
    if (i === undefined) return;
    [...el.children].forEach((b, k) => b.classList.toggle('on', k === Number(i)));
    on(Number(i));
  };
}

async function init() {
  ds = await loadDataset();
  const { years } = ds.meta;
  avail = availableMonths(ds.meta);
  if (state.month && !avail.includes(state.month)) state.month = 0;
  const yrLabel = years.length > 1 ? `Ø ${years[0]}–${years.at(-1)}` : `${years[0]}`;
  if (!years.includes(state.year)) state.year = 0;
  $('subtitle').textContent = `Wo regnet es nachts stärker als tagsüber? · ${yrLabel}${fullYear() ? '' : ' (' + spanLabel() + ')'}`;
  $('source').innerHTML = ds.meta.synthetic
    ? `<span class="badge demo">Demo-Daten</span>${ds.meta.source}. Echte Daten: <code>pipeline/build_radolan.py</code> (DWD RADOLAN).`
    : `<span class="badge">Daten</span>${ds.meta.source}. Nacht = ${ds.meta.nightStart}–${ds.meta.nightEnd} Uhr lokale Zeit.`;

  seg($('metric'), METRICS.map((m) => m.label), state.metric, (i) => { state.metric = i; recompute(); });
  seg($('months'), ['Alle', ...MONTHS], state.month, (i) => { state.month = i; recompute(); });
  [...$('months').children].forEach((b, k) => { if (k > 0 && !avail.includes(k)) (b as HTMLButtonElement).disabled = true; });
  $<HTMLSelectElement>('year').innerHTML = `<option value="0">${yrLabel.replace('Ø ', '')}</option>` + (years.length > 1 ? [...years].reverse().map((y) => `<option value="${y}">${y}</option>`).join('') : '');
  $<HTMLSelectElement>('year').value = String(state.year);
  $<HTMLSelectElement>('year').onchange = (e) => { state.year = Number((e.target as HTMLSelectElement).value); recompute(); };

  const b3 = $('toggle3d');
  b3.onclick = () => {
    state.extruded = !state.extruded; b3.setAttribute('aria-pressed', String(state.extruded));
    applyPitch(); redraw();
  };
  // Relief: Papier-Polygone sind nicht pickbar -> Zelle über die Mausposition auf der Karte bestimmen
  const cellIndex = new Map(ds.cells.map((c, i) => [c, i] as const));
  const cellAt = (e: maplibregl.MapMouseEvent) => cellIndex.get(latLngToCell(e.lngLat.lat, e.lngLat.lng, ds.meta.res)) ?? -1;
  map.on('mousemove', (e) => { if (state.relief) hover(cellAt(e), e.point.x, e.point.y); });
  map.on('mouseout', () => { if (state.relief) tip.style.opacity = '0'; });
  map.on('click', (e) => { if (!state.relief) return; const i = cellAt(e); if (i >= 0) { select(i, false); hover(i, e.point.x, e.point.y); } });
  map.on('movestart', () => { tip.style.opacity = '0'; });
  const bR = $('toggleRelief');
  bR.setAttribute('aria-pressed', String(state.relief));
  bR.onclick = () => {
    state.relief = !state.relief; bR.setAttribute('aria-pressed', String(state.relief));
    tip.style.opacity = '0';
    if (state.relief) { buildRelief(); if (!state.extruded) b3.click(); else applyPitch(); } else if (state.extruded) applyPitch();
    updatePanels(); redraw(); syncHash();
  };
  $('rank').onclick = (e) => { const li = (e.target as HTMLElement).closest('li'); if (li) select(Number(li.dataset.i), true); };

  $('cities').innerHTML = CITIES.map((c) => `<option value="${c[0]}">`).join('');
  const search = $<HTMLInputElement>('search');
  search.onchange = () => {
    const q = search.value.trim().toLowerCase();
    const c = CITIES.find((x) => x[0].toLowerCase() === q) ?? CITIES.find((x) => x[0].toLowerCase().startsWith(q));
    if (!c || !q) return;
    const id = latLngToCell(c[2], c[1], ds.meta.res), i = ds.cells.indexOf(id);
    if (i >= 0) select(i, true);
  };

  const c0 = hash.get('c');
  if (c0 && ds.cells.includes(c0)) state.sel = ds.cells.indexOf(c0);
  recompute();
  if (state.relief && !state.extruded) b3.click();
}
init();
