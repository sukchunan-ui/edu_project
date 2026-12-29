// OSM(도로·건물·숲·물) 레이어. data/osm.json 이 있을 때만 쓰인다. (fetch_osm.py 가 생성)
// 데이터: © OpenStreetMap contributors, ODbL
import * as THREE from './lib/three.module.min.js';

// 1) 저장소에 있는 data/osm.json, 없으면 2) 이 브라우저(IndexedDB)에 저장해 둔 것
export async function loadOSM(url) {
  try { const r = await fetch(url); if (r.ok) return await r.json(); } catch { /* 없음 */ }
  return idbGet();
}
const idb = () => new Promise((res, rej) => { const q = indexedDB.open('ganghwa-drone', 1); q.onupgradeneeded = () => q.result.createObjectStore('kv'); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
async function idbGet() { try { const d = await idb(); return await new Promise((res) => { const r = d.transaction('kv').objectStore('kv').get('osm'); r.onsuccess = () => res(r.result || null); r.onerror = () => res(null); }); } catch { return null; } }
async function idbSet(v) { const d = await idb(); return new Promise((res, rej) => { const t = d.transaction('kv', 'readwrite'); t.objectStore('kv').put(v, 'osm'); t.oncomplete = res; t.onerror = () => rej(t.error); }); }
export async function clearOSM() { const d = await idb(); d.transaction('kv', 'readwrite').objectStore('kv').delete('osm'); }

const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];
const QUERIES = {
  roads: ['way["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential)$"]'],
  buildings: ['way["building"]'],
  forest: ['way["landuse"="forest"]', 'way["natural"="wood"]'],
  water: ['way["natural"="water"]', 'way["waterway"~"^(river|canal)$"]'],
};
// 브라우저에서 직접 Overpass 에 요청해 월드 좌표(미터)로 바꾼 뒤 IndexedDB 에 저장한다. (tools/fetch_osm.py 와 같은 결과)
export async function fetchOSM({ bbox, px0, py0, mpp, z = 12 }, onProgress = () => {}) {
  const N = 2 ** z * 256, [s0, w0, n0, e0] = bbox;
  const xy = (lat, lon) => {
    const px = (lon + 180) / 360 * N, py = (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2 * N;
    return [Math.round((px - px0) * mpp), Math.round((py - py0) * mpp)];
  };
  const NX = 4, NY = 3, total = NX * NY * Object.keys(QUERIES).length; let done = 0;
  const out = {};
  for (const [k, sels] of Object.entries(QUERIES)) {
    const seen = new Map();
    for (let i = 0; i < NX; i++) for (let j = 0; j < NY; j++) {
      const b = [s0 + (n0 - s0) * j / NY, w0 + (e0 - w0) * i / NX, s0 + (n0 - s0) * (j + 1) / NY, w0 + (e0 - w0) * (i + 1) / NX].map((v) => v.toFixed(5)).join(',');
      const data = `[out:json][timeout:120];(${sels.map((q) => `${q}(${b});`).join('')});out geom;`;
      let els = null;
      for (let t = 0; t < 4 && !els; t++) {
        for (const u of OVERPASS) {
          try { const r = await fetch(u, { method: 'POST', body: new URLSearchParams({ data }) }); if (r.ok) { els = (await r.json()).elements; break; } } catch { /* 다음 서버 */ }
        }
        if (!els) await new Promise((r) => setTimeout(r, 4000 * (t + 1)));
      }
      if (!els) throw new Error('Overpass 서버가 응답하지 않습니다. 잠시 뒤 다시 시도해 주세요.');
      for (const e of els) seen.set(e.type + e.id, e);
      onProgress(++done / total);
    }
    out[k] = [...seen.values()].filter((e) => e.geometry).map((e) => {
      const t = e.tags || {}, it = { p: e.geometry.flatMap((g) => xy(g.lat, g.lon)) };
      if (k === 'roads') it.c = t.highway;
      if (k === 'buildings') { const h = parseFloat(t.height); it.h = h > 0 ? h : (parseFloat(t['building:levels']) > 0 ? parseFloat(t['building:levels']) * 3.2 : null); }
      if (k === 'water') it.w = t.waterway ? 1 : 0;
      return it;
    });
  }
  await idbSet(out);
  return out;
}

// 숲·물을 격자(지형과 같은 해상도)로 래스터화: 0 없음, 1 숲, 2 물
export function buildLandcover(osm, W, H, mpp) {
  const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
  const g = cv.getContext('2d', { willReadFrequently: true });
  g.fillStyle = '#000'; g.fillRect(0, 0, W, H);
  const poly = (p, color, line) => {
    g.beginPath();
    for (let i = 0; i < p.length; i += 2) { const x = p[i] / mpp, y = p[i + 1] / mpp; i ? g.lineTo(x, y) : g.moveTo(x, y); }
    if (line) { g.strokeStyle = color; g.lineWidth = line; g.stroke(); } else { g.closePath(); g.fillStyle = color; g.fill(); }
  };
  g.imageSmoothingEnabled = false;
  for (const f of osm.forest || []) poly(f.p, '#ff0000');
  for (const w of osm.water || []) { if (w.w) poly(w.p, '#0000ff', 2); else poly(w.p, '#0000ff'); }
  const d = g.getImageData(0, 0, W, H).data, out = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) out[i] = d[i * 4 + 2] > 127 ? 2 : d[i * 4] > 127 ? 1 : 0;
  return out;
}

const ROAD_W = { motorway: 22, trunk: 20, primary: 17, secondary: 14, tertiary: 11, unclassified: 8, residential: 8 };
export function buildRoads(osm, ground, scene) {
  const pos = [], idx = [];
  let n = 0;
  for (const r of osm.roads || []) {
    const w = (ROAD_W[r.c] || 6) / 2, p = r.p;
    // 60m 간격으로 보간해서 지형을 따라가게 한다
    const pts = [];
    for (let i = 0; i < p.length; i += 2) {
      if (i) {
        const dx = p[i] - p[i - 2], dz = p[i + 1] - p[i - 1], len = Math.hypot(dx, dz), k = Math.max(1, Math.ceil(len / 60));
        for (let s = 1; s <= k; s++) pts.push([p[i - 2] + dx * s / k, p[i - 1] + dz * s / k]);
      } else pts.push([p[0], p[1]]);
    }
    if (pts.length < 2) continue;
    const base = n;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[Math.max(i - 1, 0)], b = pts[Math.min(i + 1, pts.length - 1)];
      let tx = b[0] - a[0], tz = b[1] - a[1]; const l = Math.hypot(tx, tz) || 1; tx /= l; tz /= l;
      const [x, z] = pts[i], y = ground(x, z) + 3.5;
      pos.push(x - tz * w, y, z + tx * w, x + tz * w, y, z - tx * w); n += 2;
      if (i) { const q = base + (i - 1) * 2; idx.push(q, q + 2, q + 1, q + 1, q + 2, q + 3); }
    }
  }
  if (!n) return null;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setIndex(idx);
  const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color: 0xf4efe2, fog: true, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
  scene.add(m); return m;
}

// 건물: 3km 격자 셀로 묶어서 멀리 있는 셀은 끈다. 지붕 색은 건물마다 다르게 해 덩어리처럼 뭉개져 보이지 않게 한다.
const ROOFS = [0xe9d8c4, 0xc8604f, 0x5f89ab, 0x8f9ba7, 0xd8a443, 0xb5c6a0, 0xf0e6dc].map((c) => new THREE.Color(c));
export function buildBuildings(osm, ground, scene, cell = 3000) {
  const cells = new Map(), HX = 1.6;     // 지형 세로 과장(1.5)에 맞춰 건물도 키운다
  const wall = new THREE.Color(0xf4ece0), tmpW = new THREE.Color();
  for (const b of osm.buildings || []) {
    const p = b.p; if (p.length < 8) continue;
    const m = p.length / 2 - 1;
    let cx = 0, cz = 0, gmin = 1e9;
    for (let i = 0; i < m; i++) { cx += p[i * 2]; cz += p[i * 2 + 1]; gmin = Math.min(gmin, ground(p[i * 2], p[i * 2 + 1])); }
    cx /= m; cz /= m;
    const key = Math.floor(cx / cell) + ',' + Math.floor(cz / cell);
    let c = cells.get(key); if (!c) { c = { pos: [], col: [], idx: [], n: 0, cx: (Math.floor(cx / cell) + .5) * cell, cz: (Math.floor(cz / cell) + .5) * cell }; cells.set(key, c); }
    const hgt = (b.h && b.h > 2 ? Math.min(b.h, 60) : 6) * HX;
    const y0 = gmin - 2, y1 = gmin + hgt;
    const roof = ROOFS[(Math.abs(Math.round(cx * 7 + cz * 13)) >> 2) % ROOFS.length];
    tmpW.copy(wall).lerp(roof, .18);
    const ring = []; for (let i = 0; i < m; i++) ring.push(new THREE.Vector2(p[i * 2] - cx, p[i * 2 + 1] - cz));
    let tris; try { tris = THREE.ShapeUtils.triangulateShape(ring.slice(), []); } catch { continue; }
    const base = c.n;
    for (const v of ring) { c.pos.push(v.x + cx, y1, v.y + cz); c.col.push(roof.r, roof.g, roof.b); c.n++; }
    for (const t of tris) c.idx.push(base + t[0], base + t[2], base + t[1]);
    for (let i = 0; i < m; i++) {
      const j = (i + 1) % m, a = ring[i], d = ring[j];
      const sh = Math.abs(d.x - a.x) > Math.abs(d.y - a.y) ? 1 : .78;       // 면마다 밝기를 달리해 입체감
      const q = c.n;
      c.pos.push(a.x + cx, y1, a.y + cz, d.x + cx, y1, d.y + cz, d.x + cx, y0, d.y + cz, a.x + cx, y0, a.y + cz);
      for (let k = 0; k < 4; k++) c.col.push(tmpW.r * sh, tmpW.g * sh, tmpW.b * sh);
      c.idx.push(q, q + 1, q + 2, q, q + 2, q + 3); c.n += 4;
    }
  }
  const mat = new THREE.MeshBasicMaterial({ vertexColors: true, fog: true, side: THREE.DoubleSide });
  const meshes = [];
  for (const c of cells.values()) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(c.pos, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(c.col, 3));
    g.setIndex(c.n > 65535 ? new THREE.Uint32BufferAttribute(c.idx, 1) : new THREE.Uint16BufferAttribute(c.idx, 1));
    const mm = new THREE.Mesh(g, mat); mm.userData = { cx: c.cx, cz: c.cz }; scene.add(mm); meshes.push(mm);
  }
  return { meshes, count: (osm.buildings || []).length, update(fx, fz, R = 9000) { for (const m of meshes) m.visible = Math.hypot(m.userData.cx - fx, m.userData.cz - fz) < R; } };
}
