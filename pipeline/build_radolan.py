#!/usr/bin/env python3
"""Baut die App-Daten aus dem DWD-RADOLAN-Archiv (RW, stündliche Niederschlagssummen, 1 km).

Quelle: https://opendata.dwd.de/climate_environment/CDC/grids_germany/hourly/radolan/historical/bin/
Je Monat ein tar.gz (~40–250 MB). Neuere Jahre: Tages-Archive mit RW-Dateien alle 10 Minuten
(jede = Summe der letzten 60 min); ältere: nur hh:50-Dateien. Wir nutzen überall nur hh:50 UTC,
also 24 disjunkte Stundensummen pro Tag, und rechnen auf lokale Zeit (Europe/Berlin) um.

Ausgabe (Format siehe README): meta.json, ym.bin, hourly.bin
  python pipeline/build_radolan.py --start 2023-01 --end 2023-12
"""
import argparse, io, json, math, re, sys, tarfile, time, urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import h3
import numpy as np

ROOT = Path(__file__).resolve().parent.parent
CACHE = Path(__file__).resolve().parent / "cache"
DOWNLOADS = Path(__file__).resolve().parent / "downloads"
BASE_URL = "https://opendata.dwd.de/climate_environment/CDC/grids_germany/hourly/radolan/historical/bin"
BERLIN = ZoneInfo("Europe/Berlin")
NIGHT_START, NIGHT_END = 20, 6  # lokale Zeit
WET_MM = 0.1                    # ab dieser Stundensumme gilt eine Stunde als "Regenstunde"

# ---- RADOLAN-Gitter (Polarstereographisch, 900x900, 1 km) ----
R, LAT0, LON0 = 6370.040, math.radians(60.0), math.radians(10.0)
LL_LAT, LL_LON = 46.9526, 3.5889  # Mittelpunkt der Zelle unten links
N = 900


def fwd(lat, lon):
    lat, lon = math.radians(lat), math.radians(lon)
    m = (1 + math.sin(LAT0)) / (1 + math.sin(lat))
    return R * m * math.cos(lat) * math.sin(lon - LON0), -R * m * math.cos(lat) * math.cos(lon - LON0)


def inv(x, y):
    lon = np.arctan2(x, -y) + LON0
    r2 = x * x + y * y
    k = (R * (1 + math.sin(LAT0))) ** 2
    lat = np.arcsin((k - r2) / (k + r2))
    return np.degrees(lat), np.degrees(lon)


def pixel_cell_map(cells, res):
    """Index der H3-Zelle je Pixel (Zeile 0 = Süden), -1 = außerhalb Deutschlands."""
    f = CACHE / f"pixmap_res{res}_{len(cells)}_{N}.npy"
    if f.exists():
        return np.load(f)
    x0, y0 = fwd(LL_LAT, LL_LON)
    xs, ys = x0 + np.arange(N), y0 + np.arange(N)
    X, Y = np.meshgrid(xs, ys)
    lat, lon = inv(X, Y)
    idx = {c: i for i, c in enumerate(cells)}
    out = np.full(N * N, -1, dtype=np.int32)
    for k, (a, o) in enumerate(zip(lat.ravel(), lon.ravel())):
        out[k] = idx.get(h3.latlng_to_cell(float(a), float(o), res), -1)
    CACHE.mkdir(exist_ok=True)
    np.save(f, out)
    return out


def read_rw(raw: bytes):
    """Liest eine RW-Datei -> mm-Array (N*N, Zeile 0 = Süden), NaN = ungültig."""
    end = raw.index(b"\x03")
    head = raw[:end].decode("ascii", "ignore")
    prec = 10.0 ** -int(re.search(r"PR\s*E-(\d+)", head).group(1))
    data = np.frombuffer(raw[end + 1:], dtype="<u2")
    if data.size != N * N:
        raise ValueError(f"unerwartete Größe {data.size}")
    val = (data & 0x0FFF).astype(np.float32)
    bad = ((data & 0x2000) != 0) | (val >= 2490)
    mm = np.where(data & 0x4000, 0.0, val * prec).astype(np.float32)
    mm[bad] = np.nan
    return mm


def download(year, month):
    name = f"RW{year}{month:02d}.tar.gz"
    DOWNLOADS.mkdir(exist_ok=True)
    dest = DOWNLOADS / name
    if dest.exists():
        return dest
    url = f"{BASE_URL}/{year}/{name}"
    for attempt in range(3):
        try:
            tmp = dest.with_suffix(".part")
            with urllib.request.urlopen(url, timeout=120) as r, open(tmp, "wb") as f:
                while chunk := r.read(1 << 20):
                    f.write(chunk)
            tmp.rename(dest)
            return dest
        except Exception as e:  # noqa: BLE001
            print(f"  Download-Fehler ({e}), Versuch {attempt + 1}/3", file=sys.stderr)
            time.sleep(5)
    raise RuntimeError(f"Download fehlgeschlagen: {url}")


RW_NAME = re.compile(r"raa01-rw_10000-(\d{10})-dwd---bin$")


def iter_rw(tar_path):
    """Liefert (UTC-Zeit, Bytes) aller Stundenwerte hh:50. Ältere Archive enthalten die RW-Dateien direkt,
    neuere verschachtelte Tages-Archive (dort alle 10 min) – beides wird unterstützt."""
    def pick(name, raw_fn):
        mt = RW_NAME.search(name)
        if mt and mt.group(1).endswith("50"):
            ts = datetime.strptime(mt.group(1), "%y%m%d%H%M").replace(tzinfo=timezone.utc)
            yield ts, raw_fn()
    with tarfile.open(tar_path, "r:*") as outer:
        for m in outer:
            if not m.isfile():
                continue
            if m.name.endswith(".tar.gz") or m.name.endswith(".tar"):
                with tarfile.open(fileobj=io.BytesIO(outer.extractfile(m).read()), mode="r:*") as inner:
                    for im in inner:
                        if im.isfile():
                            yield from pick(im.name, lambda im=im: inner.extractfile(im).read())
            else:
                yield from pick(m.name, lambda m=m: outer.extractfile(m).read())


def process_month(year, month, pixmap, n_cells, keep):
    out = CACHE / f"{year}{month:02d}.npz"
    if out.exists():
        return
    tar_path = download(year, month)
    has = pixmap >= 0
    pix = pixmap[has]
    counts = np.bincount(pix, minlength=n_cells).astype(np.float64)
    mm_n = np.zeros(n_cells); mm_d = np.zeros(n_cells); wet_n = np.zeros(n_cells); wet_d = np.zeros(n_cells)
    hourly = np.zeros((n_cells, 24)); obs = np.zeros(24); h_n = h_d = 0
    stats = {"files": 0, "skipped": 0}
    for ts, raw in iter_rw(tar_path):
        try:
            mm = read_rw(raw)
        except Exception as e:  # noqa: BLE001
            stats["skipped"] += 1
            print(f"  übersprungen {ts}: {e}", file=sys.stderr)
            continue
        # Datei bei hh:50 = Summe von (hh-1):50 bis hh:50 -> überwiegend Stunde hh; ts-30min trifft diese Stunde
        local = (ts - timedelta(minutes=30)).astimezone(BERLIN)
        if (local.year, local.month) != (year, month):
            continue  # Randstunde gehört (lokal) zum Nachbarmonat
        v = mm[has]
        ok = ~np.isnan(v)
        s = np.bincount(pix[ok], weights=v[ok], minlength=n_cells)
        c = np.bincount(pix[ok], minlength=n_cells)
        cell_mm = np.where(c > 0, s / np.maximum(c, 1), 0.0)
        night = local.hour >= NIGHT_START or local.hour < NIGHT_END
        wet = (cell_mm >= WET_MM).astype(np.float64)
        if night:
            mm_n += cell_mm; wet_n += wet; h_n += 1
        else:
            mm_d += cell_mm; wet_d += wet; h_d += 1
        hourly[:, local.hour] += cell_mm; obs[local.hour] += 1
        stats["files"] += 1
    CACHE.mkdir(exist_ok=True)
    np.savez_compressed(out, mm_n=mm_n, mm_d=mm_d, wet_n=wet_n, wet_d=wet_d, hourly=hourly, obs=obs, h_n=h_n, h_d=h_d, counts=counts)
    print(f"  {year}-{month:02d}: {stats['files']} Stunden, {stats['skipped']} übersprungen, {int((counts > 0).sum())} Zellen")
    if not keep:
        tar_path.unlink()


def build(start, end, out_dir):
    cells_file = json.loads((ROOT / "public/data/cells.json").read_text())
    cells, res = cells_file["cells"], cells_file["res"]
    n = len(cells)
    months = []
    y, m = start
    while (y, m) <= end:
        months.append((y, m)); m += 1
        if m == 13: y, m = y + 1, 1
    pixmap = pixel_cell_map(cells, res)
    for y, m in months:
        print(f"{y}-{m:02d} …"); process_month(y, m, pixmap, n, args.keep)

    years = sorted({y for y, _ in months})
    ny = len(years)
    ym = np.zeros((n, ny, 12, 4), dtype=np.uint16)
    hourly = np.zeros((n, 12, 24)); hours_n = [0] * (ny * 12); hours_d = [0] * (ny * 12); slot_obs = np.zeros((12, 24))
    for y, m in months:
        z = np.load(CACHE / f"{y}{m:02d}.npz"); yi = years.index(y)
        ym[:, yi, m - 1, 0] = np.round(z["mm_n"] * 10); ym[:, yi, m - 1, 1] = np.round(z["mm_d"] * 10)
        ym[:, yi, m - 1, 2] = z["wet_n"]; ym[:, yi, m - 1, 3] = z["wet_d"]
        hours_n[yi * 12 + m - 1] = int(z["h_n"]); hours_d[yi * 12 + m - 1] = int(z["h_d"])
        hourly[:, m - 1, :] += z["hourly"]; slot_obs[m - 1] += z["obs"]
    hourly_days = [int(round(slot_obs[m].mean())) for m in range(12)]
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "ym.bin").write_bytes(ym.tobytes())
    (out_dir / "hourly.bin").write_bytes(np.clip(np.round(hourly * 100), 0, 65535).astype("<u2").tobytes())
    meta = {
        "synthetic": False, "res": res, "years": years, "nightStart": NIGHT_START, "nightEnd": NIGHT_END,
        "hoursNight": hours_n, "hoursDay": hours_d, "hourlyDays": hourly_days,
        "source": f"DWD RADOLAN RW (1 km, stündlich), {months[0][0]}-{months[0][1]:02d} bis {months[-1][0]}-{months[-1][1]:02d}",
        "units": {"ym": "0.1 mm; Regenstunden in h", "hourly": "0.01 mm (Summe über alle Tage)"},
    }
    (out_dir / "meta.json").write_text(json.dumps(meta))
    print(f"fertig -> {out_dir}")


def ym_arg(s):
    y, m = s.split("-")
    return int(y), int(m)


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--start", type=ym_arg, required=True, help="YYYY-MM")
    ap.add_argument("--end", type=ym_arg, required=True, help="YYYY-MM")
    ap.add_argument("--out", type=Path, default=ROOT / "public/data")
    ap.add_argument("--keep", action="store_true", help="heruntergeladene Monats-Archive behalten")
    args = ap.parse_args()
    build(args.start, args.end, args.out)
