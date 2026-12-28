#!/usr/bin/env python3
"""강화도 범위의 OSM 도로·건물·숲·물을 Overpass에서 한 번 내려받아 간소화한 JSON으로 저장한다.
데이터: © OpenStreetMap contributors, ODbL (https://www.openstreetmap.org/copyright)
사용: python3 drone/tools/fetch_osm.py
"""
import json, math, os, sys, time, urllib.parse, urllib.request

BBOX = (37.50, 126.20, 37.80, 126.72)  # s,w,n,e  (fetch_terrain.py와 동일)
URLS = ["https://overpass.private.coffee/api/interpreter", "https://overpass.kumi.systems/api/interpreter", "https://overpass-api.de/api/interpreter"]
OUT = os.path.join(os.path.dirname(__file__), "..", "data")
Z = 12
Q = {
 "roads": 'way["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential)$"]',
 "buildings": 'way["building"]',
 "forest": 'way["landuse"="forest"];way["natural"="wood"]',
 "water": 'way["natural"="water"];way["waterway"~"^(river|canal)$"]',
}

def post(data):
    for i in range(6):
        for url in URLS:
            try:
                req = urllib.request.Request(url, urllib.parse.urlencode({"data": data}).encode(),
                                             {"User-Agent": "edu-project-ganghwa-drone/0.1"})
                return json.load(urllib.request.urlopen(req, timeout=240))["elements"]
            except Exception as e:
                print("retry", i, url.split("/")[2], e, file=sys.stderr)
        time.sleep(15 * (i + 1))
    raise SystemExit("overpass failed")

def run(sel, nx=4, ny=3):
    """bbox를 격자로 나눠 요청한다 (한 번에 크게 요청하면 공개 서버가 504를 낸다)."""
    s0, w0, n0, e0 = BBOX
    seen = {}
    for i in range(nx):
        for j in range(ny):
            b = (s0 + (n0 - s0) * j / ny, w0 + (e0 - w0) * i / nx,
                 s0 + (n0 - s0) * (j + 1) / ny, w0 + (e0 - w0) * (i + 1) / nx)
            parts = "".join(f"{q}({','.join(f'{v:.5f}' for v in b)});" for q in sel.split(";") if q)
            for e in post(f"[out:json][timeout:120];({parts});out geom;"):
                seen[(e["type"], e["id"])] = e
            time.sleep(2)
    return list(seen.values())

N = 2 ** Z * 256
x0, y0 = 3483 * 256, 1582 * 256            # 지형 격자의 북서쪽 모서리(픽셀)
mpp = 156543.03392 * math.cos(math.radians(37.65)) / 2 ** Z   # fetch_terrain.py의 meters_per_px와 동일

def xy(lat, lon):                            # → 월드 미터 (x 동, z 남)
    px = (lon + 180) / 360 * N
    py = (1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * N
    return [round((px - x0) * mpp), round((py - y0) * mpp)]

out = {}
for k, sel in Q.items():
    els = run(sel)
    items = []
    for e in els:
        if "geometry" not in e: continue
        pts = [xy(g["lat"], g["lon"]) for g in e["geometry"]]
        t = e.get("tags", {})
        it = {"p": [c for p in pts for c in p]}
        if k == "roads": it["c"] = t["highway"]
        if k == "buildings":
            try: it["h"] = float(t.get("height", "").replace("m", "")) if t.get("height") else None
            except ValueError: it["h"] = None
            if it["h"] is None and t.get("building:levels"):
                try: it["h"] = float(t["building:levels"]) * 3.2
                except ValueError: pass
        if k == "water": it["w"] = 1 if t.get("waterway") else 0
        items.append(it)
    out[k] = items
    print(k, len(items), file=sys.stderr)
json.dump(out, open(os.path.join(OUT, "osm.json"), "w"), separators=(",", ":"))
print(os.path.getsize(os.path.join(OUT, "osm.json")) // 1024, "KB")
