# Nachtregen

Interaktive Karte: **Wo in Deutschland regnet es nachts mehr als tagsüber?**
MapLibre GL + deck.gl (H3-Hexagone, Res 5 ≈ 1.560 Zellen), Vite + TypeScript, Datenbasis DWD RADOLAN.

## Starten

```
npm install
npm run dev        # http://127.0.0.1:5173
npm run build      # Produktions-Build nach dist/
```

Die App lädt `public/data/{meta.json,cells.json,ym.bin,hourly.bin}`. Mitgeliefert sind **synthetische Demo-Daten**
(`meta.synthetic = true`, in der UI als „Demo-Daten“ markiert).

## Echte Daten (DWD RADOLAN)

```
python3 -m venv pipeline/.venv && pipeline/.venv/bin/pip install -r pipeline/requirements.txt
npm run data:real -- --start 2015-01 --end 2024-12      # überschreibt public/data
```

- Quelle: `opendata.dwd.de/.../grids_germany/hourly/radolan/historical/bin/` (verfügbar bis Ende des Vorjahres).
- Ca. 250 MB pro Monat (10 Jahre ≈ 30 GB Download), ca. 6 s Rechenzeit pro Monat. Das Archiv wird je Monat nach der
  Verarbeitung gelöscht (`--keep` behält es); Zwischenergebnisse liegen in `pipeline/cache/` – Abbruch und Neustart sind sicher.
- Zeitraum klein halten zum Testen: `--start 2024-07 --end 2024-07 --out /tmp/test`.
- Nacht = 20–6 Uhr lokale Zeit (Europe/Berlin), Regenstunde = Zellmittel ≥ 0,1 mm.
- Geprüft: Juli 2024 ergibt Deutschland-Ø 88 mm (DWD: 88 l/m²), Allgäu ≈ 170 mm vs. Brandenburg ≈ 90 mm.

## Datenformat

| Datei | Inhalt |
|---|---|
| `cells.json` | H3-Zellen (`npm run data:cells [res]`, aus `states.geojson`) |
| `meta.json` | Jahre, Nachtdefinition, Stundenzahlen je Jahr/Monat, Herkunft |
| `ym.bin` | `Uint16[Zelle][Jahr][Monat][4]` = mm Nacht, mm Tag (je 0,1 mm), Regenstunden Nacht, Tag |
| `hourly.bin` | `Uint16[Zelle][Monat][24]` = Summe mm je Stunde über alle Jahre (0,01 mm) |

## Metriken

1. Regen je Stunde Nacht ÷ Tag (fair gegenüber den 10 Nacht- vs. 14 Tagstunden)
2. Nachtanteil der Menge in % (neutral = Nachtstunden-Anteil, ≈ 42 %)
3. Anteil Regenstunden Nacht ÷ Tag
4. Gesamtmenge in mm (pro Jahr bzw. pro Monat)

Filter: Jahr, Monat. Suche: ca. 50 Städte (keine PLZ). 3D-Modus: Höhe = Gesamtmenge.
Relief-Modus („Papercut“): Zellwerte werden auf ein Raster geglättet und per `d3-contour` in Höhenstufen geschnitten; im 3D-Modus entstehen echte Papierlagen. Farbskala dort ×1,5 statt ×2 (geglättete Werte streuen weniger), die Legende passt sich an. URL-Parameter `r=1`.
