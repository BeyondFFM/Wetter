import { cellToLatLng } from 'h3-js';

export interface Meta {
  synthetic: boolean; source: string; res: number; years: number[];
  nightStart: number; nightEnd: number;
  hoursNight: number[]; hoursDay: number[]; hourlyDays: number[];
}
export interface Dataset { meta: Meta; cells: string[]; lat: Float32Array; lon: Float32Array; ym: Uint16Array; hourly: Uint16Array }
export interface Filter { year: number; month: number } // 0 = alle

export async function loadDataset(): Promise<Dataset> {
  const base = import.meta.env.BASE_URL + 'data/';
  const [meta, cellsFile, ym, hourly] = await Promise.all([
    fetch(base + 'meta.json').then((r) => r.json() as Promise<Meta>),
    fetch(base + 'cells.json').then((r) => r.json() as Promise<{ cells: string[] }>),
    fetch(base + 'ym.bin').then((r) => r.arrayBuffer()),
    fetch(base + 'hourly.bin').then((r) => r.arrayBuffer()),
  ]);
  const cells = cellsFile.cells;
  const lat = new Float32Array(cells.length), lon = new Float32Array(cells.length);
  cells.forEach((id, i) => { const [a, o] = cellToLatLng(id); lat[i] = a; lon[i] = o; });
  return { meta, cells, lat, lon, ym: new Uint16Array(ym), hourly: new Uint16Array(hourly) };
}

export interface Agg {
  total: Float32Array;   // mm pro Jahr (Monat = alle) bzw. pro Monat
  night: Float32Array;   // mm, gleiche Normierung
  day: Float32Array;
  lrRate: Float32Array;  // log2((mm/h Nacht) / (mm/h Tag))
  lrWet: Float32Array;   // log2(Regenstunden-Anteil Nacht / Tag)
  hN: number; hD: number; // Nacht-/Tagstunden im Auswahlzeitraum
  nYears: number;
}

const L2 = Math.log2;
const lr = (a: number, b: number) => (a <= 0 && b <= 0 ? 0 : Math.max(-4, Math.min(4, L2((a + 1e-4) / (b + 1e-4)))));

export function aggregate(ds: Dataset, f: Filter): Agg {
  const nC = ds.cells.length, nY = ds.meta.years.length;
  const ys = f.year ? [ds.meta.years.indexOf(f.year)] : [...Array(nY).keys()];
  const ms = f.month ? [f.month - 1] : [...Array(12).keys()];
  let hN = 0, hD = 0;
  for (const y of ys) for (const m of ms) { hN += ds.meta.hoursNight[y * 12 + m]; hD += ds.meta.hoursDay[y * 12 + m]; }
  const total = new Float32Array(nC), night = new Float32Array(nC), day = new Float32Array(nC);
  const lrRate = new Float32Array(nC), lrWet = new Float32Array(nC);
  for (let c = 0; c < nC; c++) {
    let mN = 0, mD = 0, wN = 0, wD = 0;
    for (const y of ys) for (const m of ms) {
      const o = ((c * nY + y) * 12 + m) * 4;
      mN += ds.ym[o]; mD += ds.ym[o + 1]; wN += ds.ym[o + 2]; wD += ds.ym[o + 3];
    }
    night[c] = mN / 10 / ys.length; day[c] = mD / 10 / ys.length; total[c] = night[c] + day[c];
    if (hN > 0 && hD > 0) { lrRate[c] = lr(mN / hN, mD / hD); lrWet[c] = lr(wN / hN, wD / hD); }
  }
  return { total, night, day, lrRate, lrWet, hN, hD, nYears: ys.length };
}

/** Mittlerer Niederschlag je Stunde (mm/h) für Stunde 0–23 (lokale Zeit), gemittelt über alle Jahre. */
export function hourlyProfile(ds: Dataset, cell: number, month: number): number[] {
  const ms = month ? [month - 1] : [...Array(12).keys()];
  const days = ms.reduce((a, m) => a + ds.meta.hourlyDays[m], 0);
  if (days === 0) return new Array(24).fill(0);
  return Array.from({ length: 24 }, (_, h) => ms.reduce((a, m) => a + ds.hourly[(cell * 12 + m) * 24 + h], 0) / 100 / days);
}

/** Monate (1–12), für die Daten vorliegen. */
export function availableMonths(meta: Meta): number[] {
  return [...Array(12).keys()].filter((m) => meta.years.some((_, y) => meta.hoursNight[y * 12 + m] > 0)).map((m) => m + 1);
}
