// Erzeugt SYNTHETISCHE Demo-Daten im selben Format wie pipeline/build_radolan.py.
// Nur zum Entwickeln/Testen der UI. Die Werte sind NICHT real (meta.synthetic = true).
import { readFileSync, writeFileSync } from 'node:fs';
import { cellToLatLng } from 'h3-js';

const { res, cells } = JSON.parse(readFileSync('public/data/cells.json', 'utf8'));
const YEARS = Array.from({ length: 10 }, (_, i) => 2015 + i);
const NIGHT_START = 20, NIGHT_END = 6; // lokale Zeit, 10 Nachtstunden, 14 Tagstunden
const NH = 10, DH = 14;

const rng = (seed) => () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const C = Math.cos((51.2 * Math.PI) / 180);
const g = (lo, la, cx, cy, s) => Math.exp(-(((lo - cx) * C) ** 2 + (la - cy) ** 2) / (2 * s * s));

// log2(Regen/h Nacht ÷ Tag)
function logRatio(lo, la, m, y) {
  const sm = m >= 5 && m <= 7, wi = m === 11 || m <= 1, ph = (m + 1) * 0.5 + y * 0.37;
  const v = 0.55 * g(lo, la, 8.9, 50.4, 1.1) + 0.5 * g(lo, la, 11.9, 48.1, 0.8) * (sm ? 1.3 : 0.7)
    - 0.5 * g(lo, la, 13.3, 52.6, 1.2) - 0.45 * g(lo, la, 7.9, 53.4, 0.9) * (wi ? 0.3 : 1)
    + 0.3 * Math.sin(lo * 1.3 + ph) * Math.cos(la * 1.7 - ph * 0.6) + 0.28 * g(lo, la, 9.8, 51.6, 0.9);
  return Math.max(-1, Math.min(1, v));
}
function annualMM(lo, la) {
  return 640 + 720 * g(lo, la, 10.6, 47.6, 0.7) + 380 * g(lo, la, 10.6, 51.8, 0.5) + 330 * g(lo, la, 8.2, 48.0, 0.5)
    + 260 * g(lo, la, 8.0, 51.2, 0.8) + 120 * g(lo, la, 13.0, 50.5, 0.5) - 170 * g(lo, la, 13.3, 52.6, 1.2) - 110 * g(lo, la, 11.5, 51.9, 0.8);
}
const dim = (y, m) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();

const nC = cells.length, nY = YEARS.length;
const ym = new Uint16Array(nC * nY * 12 * 4);
const hourly = new Uint16Array(nC * 12 * 24);
const hoursNight = [], hoursDay = [], hourlyDays = new Array(12).fill(0);
for (let yi = 0; yi < nY; yi++) for (let m = 0; m < 12; m++) {
  const d = dim(YEARS[yi], m); hoursNight.push(NH * d); hoursDay.push(DH * d); hourlyDays[m] += d;
}

cells.forEach((id, c) => {
  const [la, lo] = cellToLatLng(id);
  const rand = rng(c * 7919 + 13);
  const annual = annualMM(lo, la) * (0.94 + 0.12 * rand());
  const monthSum = new Array(12).fill(0);
  for (let yi = 0; yi < nY; yi++) {
    const y = YEARS[yi], yf = 1 + 0.13 * Math.sin(y * 1.7) + 0.06 * (rand() - 0.5);
    for (let m = 0; m < 12; m++) {
      const d = dim(y, m), hN = NH * d, hD = DH * d;
      const total = (annual / 12) * (1 + 0.35 * Math.cos(((m - 6) / 12) * 2 * Math.PI)) * yf * (0.75 + 0.5 * rand()) * (d / 30.4);
      const ratio = 2 ** (logRatio(lo, la, m, y) + 0.12 * (rand() - 0.5));
      const rD = total / (hD + hN * ratio), rN = rD * ratio;
      const wetD = Math.min(0.5, 0.06 + rD * 0.35), wetN = Math.min(0.5, wetD * ratio ** 0.7);
      const o = ((c * nY + yi) * 12 + m) * 4;
      ym[o] = Math.round(rN * hN * 10); ym[o + 1] = Math.round(rD * hD * 10);
      ym[o + 2] = Math.round(wetN * hN); ym[o + 3] = Math.round(wetD * hD);
      monthSum[m] += total / d; // mm pro Tag, summiert über Jahre
    }
  }
  for (let m = 0; m < 12; m++) {
    const perDay = monthSum[m] / nY, ratio = 2 ** logRatio(lo, la, m, 2020);
    const w = Array.from({ length: 24 }, (_, h) => {
      const night = h >= NIGHT_START || h < NIGHT_END;
      const peak = m >= 4 && m <= 8 ? 0.3 : 0.1;
      return (1 + peak * Math.sin(((h - 10) / 24) * 2 * Math.PI)) * (night ? ratio : 1);
    });
    const sw = w.reduce((a, b) => a + b, 0);
    for (let h = 0; h < 24; h++) hourly[(c * 12 + m) * 24 + h] = Math.round((perDay * w[h] / sw) * hourlyDays[m] * 100);
  }
});

const meta = {
  synthetic: true, source: 'Synthetische Demo-Daten (nicht real)', res, years: YEARS,
  nightStart: NIGHT_START, nightEnd: NIGHT_END, hoursNight, hoursDay, hourlyDays,
  units: { ym: '0.1 mm; Regenstunden in h', hourly: '0.01 mm (Summe über alle Tage)' },
};
writeFileSync('public/data/meta.json', JSON.stringify(meta));
writeFileSync('public/data/ym.bin', Buffer.from(ym.buffer));
writeFileSync('public/data/hourly.bin', Buffer.from(hourly.buffer));
console.log(`Demo-Daten: ${nC} Zellen, ${YEARS[0]}–${YEARS.at(-1)}, ym ${ym.byteLength} B, hourly ${hourly.byteLength} B`);
