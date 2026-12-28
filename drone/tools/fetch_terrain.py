#!/usr/bin/env python3
"""강화도 범위의 AWS Terrain Tiles(Terrarium) 줌 12 타일을 내려받는다.
출처: https://registry.opendata.aws/terrain-tiles  (SRTM/GMTED2010 등, USGS 크레딧 필요)
사용: python3 drone/tools/fetch_terrain.py
"""
import json, math, os, sys, urllib.request

Z = 12
BBOX = dict(s=37.50, w=126.20, n=37.80, e=126.72)  # 강화도·석모도·교동도·볼음도 포함
URL = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"
OUT = os.path.join(os.path.dirname(__file__), "..", "data", "terrain")

def tile(lat, lon, z):
    n = 2 ** z
    x = (lon + 180) / 360 * n
    y = (1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n
    return int(x), int(y)

x0, y1 = tile(BBOX["s"], BBOX["w"], Z)
x1, y0 = tile(BBOX["n"], BBOX["e"], Z)
os.makedirs(OUT, exist_ok=True)
for x in range(x0, x1 + 1):
    for y in range(y0, y1 + 1):
        p = os.path.join(OUT, f"{Z}_{x}_{y}.png")
        if os.path.exists(p):
            continue
        urllib.request.urlretrieve(URL.format(z=Z, x=x, y=y), p)
        print("got", p, file=sys.stderr)

lat_c = (BBOX["s"] + BBOX["n"]) / 2
meta = dict(z=Z, x0=x0, x1=x1, y0=y0, y1=y1, tile=256,
            meters_per_px=156543.03392 * math.cos(math.radians(lat_c)) / 2 ** Z,
            encoding="terrarium: m = R*256 + G + B/256 - 32768")
json.dump(meta, open(os.path.join(OUT, "meta.json"), "w"), indent=1)
print(meta)
