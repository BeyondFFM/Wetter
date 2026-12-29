// Erzeugt die Liste der H3-Zellen, die Deutschland abdecken (public/data/cells.json).
import { readFileSync, writeFileSync } from 'node:fs';
import { polygonToCells } from 'h3-js';

const RES = Number(process.argv[2] ?? 5);
const gj = JSON.parse(readFileSync('public/data/states.geojson', 'utf8'));
const set = new Set();
for (const f of gj.features) {
  const polys = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
  for (const poly of polys) for (const c of polygonToCells(poly, RES, true)) set.add(c);
}
const cells = [...set].sort();
writeFileSync('public/data/cells.json', JSON.stringify({ res: RES, cells }));
console.log(`H3 res ${RES}: ${cells.length} Zellen`);
