#!/usr/bin/env python3
"""강화도 범위의 Overture Maps 도로·건물·물·숲을 받아 간소화한 data/osm.json 으로 저장한다.
Overture는 S3에 공개된 GeoParquet 이라 Overpass 서버 없이 범위만 읽을 수 있다.
도로·물은 OpenStreetMap 기반, 건물은 OSM·Microsoft·Google 등 여러 출처(feature별 sources 필드).
출처 표기: © OpenStreetMap contributors (ODbL), Overture Maps Foundation
의존성: pip install pyarrow fsspec aiohttp requests shapely
"""
import json, math, os, re, sys
from concurrent.futures import ThreadPoolExecutor
import fsspec, pyarrow.parquet as pq, pyarrow.compute as pc, requests
from shapely import wkb

REL = "2026-12-16.0"
BUCKET = "https://overturemaps-us-west-2.s3.amazonaws.com"
S, W, N, E = 37.50, 126.20, 37.80, 126.72
OUT = os.path.join(os.path.dirname(__file__), "..", "data", "osm.json")
Z = 12; NPX = 2 ** Z * 256
X0, Y0 = 3483 * 256, 1582 * 256
MPP = 156543.03392 * math.cos(math.radians(37.65)) / 2 ** Z
fs = fsspec.filesystem("https")

def xy(lon, lat):
    px = (lon + 180) / 360 * NPX
    py = (1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * NPX
    return [round((px - X0) * MPP), round((py - Y0) * MPP)]

def keys(prefix):
    r = requests.get(f"{BUCKET}/?list-type=2&prefix={prefix}", timeout=60); r.raise_for_status()
    return re.findall(r"<Key>([^<]+)</Key>", r.text)

def rows(key, columns):
    """bbox가 범위와 겹치는 행만 읽는다 (행 그룹 통계로 먼저 거른다)."""
    f = fs.open(f"{BUCKET}/{key}", block_size=4 * 2 ** 20)
    pf = pq.ParquetFile(f)
    names = pf.schema_arrow.names
    md = pf.metadata
    # bbox.xmin/xmax/ymin/ymax 열의 통계로 행 그룹 선택
    cols = {md.row_group(0).column(i).path_in_schema: i for i in range(md.num_columns)}
    sel = []
    for g in range(md.num_row_groups):
        rg = md.row_group(g)
        try:
            xmin, xmax = rg.column(cols["bbox.xmin"]).statistics, rg.column(cols["bbox.xmax"]).statistics
            ymin, ymax = rg.column(cols["bbox.ymin"]).statistics, rg.column(cols["bbox.ymax"]).statistics
            if xmax.min > E or xmin.max < W or ymax.min > N or ymin.max < S:   # 이 그룹의 모든 행이 범위 밖
                continue
        except Exception:
            pass
        sel.append(g)
    out = []
    for g in sel:
        t = pf.read_row_group(g, columns=columns)
        b = t.column("bbox")
        m = pc.and_(pc.and_(pc.less_equal(pc.struct_field(b, "xmin"), E), pc.greater_equal(pc.struct_field(b, "xmax"), W)),
                    pc.and_(pc.less_equal(pc.struct_field(b, "ymin"), N), pc.greater_equal(pc.struct_field(b, "ymax"), S)))
        t = t.filter(m)
        if t.num_rows: out.append(t)
    f.close()
    return out

def collect(theme, typ, columns):
    ks = [k for k in keys(f"release/{REL}/theme={theme}/type={typ}/") if k.endswith(".parquet")]
    print(theme, typ, len(ks), "files", file=sys.stderr)
    res = []
    with ThreadPoolExecutor(8) as ex:
        for ts in ex.map(lambda k: rows(k, columns), ks): res += ts
    return res

def lines(geom):
    if geom.geom_type == "LineString": return [geom]
    if geom.geom_type == "MultiLineString": return list(geom.geoms)
    return []
def polys(geom):
    if geom.geom_type == "Polygon": return [geom]
    if geom.geom_type == "MultiPolygon": return list(geom.geoms)
    return []
from shapely.geometry import LineString, Polygon
def flat(coords, tol=0, closed=False, min_area=0):
    pts = [xy(lon, lat) for lon, lat in coords]
    if tol:
        g = Polygon(pts) if closed else LineString(pts)
        if closed and (not g.is_valid or g.area < min_area): return None
        g2 = g.simplify(tol)
        if closed and (g2.is_empty or g2.geom_type != "Polygon" or len(g2.exterior.coords) < 4): g2 = g
        pts = [list(c) for c in (g2.exterior.coords if closed else g2.coords)]
    return [round(c) for pt in pts for c in pt]

out = {"roads": [], "buildings": [], "forest": [], "water": []}
ROAD = {"motorway", "trunk", "primary", "secondary", "tertiary", "unclassified", "residential"}
for t in collect("transportation", "segment", ["bbox", "geometry", "subtype", "class"]):
    for g, c, st in zip(t["geometry"].to_pylist(), t["class"].to_pylist(), t["subtype"].to_pylist()):
        if st != "road" or c not in ROAD: continue
        for ln in lines(wkb.loads(g)): out["roads"].append({"c": c, "p": flat(ln.coords, 2)})
for t in collect("buildings", "building", ["bbox", "geometry", "height", "num_floors"]):
    for g, h, fl in zip(t["geometry"].to_pylist(), t["height"].to_pylist(), t["num_floors"].to_pylist()):
        for pg in polys(wkb.loads(g)):
            pp = flat(pg.exterior.coords, 1.2, True, 20)          # 20m² 미만 제외, 1.2m 단순화
            if pp: out["buildings"].append({"p": pp, "h": round(h, 1) if h else (round(fl * 3.2, 1) if fl else None)})
for t in collect("base", "water", ["bbox", "geometry", "class", "subtype"]):
    for g, c, st in zip(t["geometry"].to_pylist(), t["class"].to_pylist(), t["subtype"].to_pylist()):
        if st == "ocean" or c in ("ocean", "sea", "bay"): continue      # 바다는 별도로 그린다
        geom = wkb.loads(g)
        for ln in lines(geom): out["water"].append({"w": 1, "p": flat(ln.coords)})
        for pg in polys(geom): out["water"].append({"w": 0, "p": flat(pg.exterior.coords)})
try:
    for t in collect("base", "land_cover", ["bbox", "geometry", "subtype"]):
        for g, st in zip(t["geometry"].to_pylist(), t["subtype"].to_pylist()):
            if st != "forest": continue
            for pg in polys(wkb.loads(g)): out["forest"].append({"p": flat(pg.exterior.coords, 20)})
except Exception as e:
    print("land_cover skipped:", e, file=sys.stderr)
for k, v in out.items(): print(k, len(v), file=sys.stderr)
json.dump(out, open(OUT, "w"), separators=(",", ":"))
print(os.path.getsize(OUT) // 1024, "KB")
