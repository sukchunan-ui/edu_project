import * as THREE from './lib/three.module.min.js';
import { PROVIDERS, createImagery } from './imagery.js';
import { loadOSM, fetchOSM, clearOSM, buildLandcover, buildRoads, buildBuildings } from './osm.js';

const $ = (id) => document.getElementById(id);
const IS_TOUCH = matchMedia('(pointer:coarse)').matches;
const EXAG = 1.5;          // 세로 과장 (30m 격자는 평평해 보이기 쉬움)
const SEA_Y = 0;
const TIDE = 1.5;          // 1.5m 이하는 바다로 취급 (30m 격자의 갯벌 노이즈로 해안이 계단처럼 보이는 것을 막음)
const CHUNK = 64;          // 청크당 셀 수
const STRIDE = IS_TOUCH ? 3 : 2;   // 30m × STRIDE 간격으로 샘플링

// ---------- 지형 데이터 ----------
async function loadTerrain() {
  const meta = await (await fetch('data/terrain/meta.json')).json();
  const nx = meta.x1 - meta.x0 + 1, ny = meta.y1 - meta.y0 + 1, T = meta.tile;
  const W = nx * T, H = ny * T;
  const h = new Float32Array(W * H);
  const jobs = [];
  let done = 0;
  for (let i = 0; i < nx; i++) for (let j = 0; j < ny; j++) {
    jobs.push((async () => {
      const blob = await (await fetch(`data/terrain/${meta.z}_${meta.x0 + i}_${meta.y0 + j}.png`)).blob();
      const bmp = await createImageBitmap(blob, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
      const c = document.createElement('canvas'); c.width = c.height = T;
      const g = c.getContext('2d', { willReadFrequently: true });
      g.drawImage(bmp, 0, 0);
      const d = g.getImageData(0, 0, T, T).data;
      for (let y = 0; y < T; y++) for (let x = 0; x < T; x++) {
        const k = (y * T + x) * 4;
        h[(j * T + y) * W + i * T + x] = d[k] * 256 + d[k + 1] + d[k + 2] / 256 - 32768 - TIDE;
      }
      $('bar').style.width = (++done / (nx * ny) * 100) + '%';
    })());
  }
  await Promise.all(jobs);
  return { meta, W, H, h, mpp: meta.meters_per_px };
}

// 월드: x 동쪽, z 남쪽, y 위 (미터). 원점 = 데이터 북서쪽 모서리
function makeWorld(t) {
  const { W, H, h, mpp, meta } = t;
  const px0 = meta.x0 * meta.tile, py0 = meta.y0 * meta.tile;
  const N = 2 ** meta.z * meta.tile;
  const ground = (x, z) => {            // 쌍선형 보간, 해수면 아래는 0
    let fx = x / mpp, fz = z / mpp;
    fx = Math.min(Math.max(fx, 0), W - 1.001); fz = Math.min(Math.max(fz, 0), H - 1.001);
    const ix = fx | 0, iz = fz | 0, ax = fx - ix, az = fz - iz;
    const a = h[iz * W + ix], b = h[iz * W + ix + 1], c = h[(iz + 1) * W + ix], d = h[(iz + 1) * W + ix + 1];
    const v = (a * (1 - ax) + b * ax) * (1 - az) + (c * (1 - ax) + d * ax) * az;
    return Math.max(v, SEA_Y) * EXAG;
  };
  const toLonLat = (x, z) => {
    const px = px0 + x / mpp, py = py0 + z / mpp;
    const lon = px / N * 360 - 180;
    const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * py / N))) * 180 / Math.PI;
    return { lat, lon };
  };
  const fromLonLat = (lat, lon) => {
    const px = (lon + 180) / 360 * N, py = (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2 * N;
    return { x: (px - px0) * mpp, z: (py - py0) * mpp };
  };
  return { ground, toLonLat, fromLonLat, sizeX: W * mpp, sizeZ: H * mpp };
}

// ---------- 지형 메시 (색은 정점에 굽는다: 모바일에서 가장 저렴) ----------
const SUN = new THREE.Vector3(-0.78, 0.38, -0.50).normalize();   // 낮은 태양: 긴 그림자, 노을빛
const WARM = [1.18, 1.0, 0.8], COOL = [0.52, 0.6, 0.78];
function palette(e, slope, shade, lc) {
  // e: 실제 고도(m). 반환 [r,g,b] 0..1
  let c;
  if (e <= 0) { const t = Math.min(-e / 40, 1); c = [0.06 - 0.03 * t, 0.30 - 0.14 * t, 0.42 - 0.17 * t]; }
  else if (e < 3) c = [0.86, 0.80, 0.62];                         // 갯벌·모래
  else if (e < 45) c = mix([0.62, 0.78, 0.45], [0.42, 0.66, 0.38], (e - 3) / 42);     // 논·평야
  else if (e < 220) c = mix([0.30, 0.55, 0.34], [0.22, 0.42, 0.30], (e - 45) / 175);  // 숲
  else c = mix([0.40, 0.46, 0.36], [0.74, 0.72, 0.66], Math.min((e - 220) / 240, 1)); // 암반
  if (e > 0 && lc === 2) c = [0.16, 0.46, 0.62];
  else if (e > 3 && lc === 1) c = mix(c, [0.16, 0.36, 0.22], 0.8);
  if (e > 0 && slope > 0.35 && lc !== 2) c = mix(c, [0.52, 0.47, 0.40], Math.min((slope - 0.35) * 1.6, 0.7));
  c = sat(c, 1.35); const k = band(shade);   // 애니메이션풍: 채도를 올리고 빛/그늘을 3단계로 끊는다
  return [c[0] * (COOL[0] + (WARM[0] - COOL[0]) * k), c[1] * (COOL[1] + (WARM[1] - COOL[1]) * k), c[2] * (COOL[2] + (WARM[2] - COOL[2]) * k)];
}
const ss = (a, b, x) => { const t = Math.min(Math.max((x - a) / (b - a), 0), 1); return t * t * (3 - 2 * t); };
const band = (shade) => { const t = Math.min(shade * 1.25, 1); return (ss(0.2, 0.3, t) + ss(0.55, 0.66, t)) / 2; };   // 3단계 셀 셰이딩
const sat = (c, k) => { const l = c[0] * .3 + c[1] * .59 + c[2] * .11; return [l + (c[0] - l) * k, l + (c[1] - l) * k, l + (c[2] - l) * k]; };
function mix(a, b, t) { t = Math.min(Math.max(t, 0), 1); return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]; }

function buildTerrain(t, scene, landcover) {
  const { W, H, h, mpp } = t;
  const step = STRIDE, cell = mpp * step;
  const cols = Math.floor((W - 1) / step), rows = Math.floor((H - 1) / step);
  const hs = (ix, iz) => h[Math.min(iz * step, H - 1) * W + Math.min(ix * step, W - 1)];
  const grp = new THREE.Group(), chunkList = [];
  const V = CHUNK + 1;
  const idx = new Uint16Array(CHUNK * CHUNK * 6);
  let q = 0;
  for (let z = 0; z < CHUNK; z++) for (let x = 0; x < CHUNK; x++) {
    const a = z * V + x, b = a + 1, c = a + V, d = c + 1;
    idx.set([a, c, b, b, c, d], q); q += 6;
  }
  const mat = new THREE.MeshBasicMaterial({ vertexColors: true, fog: true });
  for (let cz = 0; cz * CHUNK < rows; cz++) for (let cx = 0; cx * CHUNK < cols; cx++) {
    const pos = new Float32Array(V * V * 3), col = new Float32Array(V * V * 3), shd = new Float32Array(V * V * 3), uv = new Float32Array(V * V * 2);
    const pxMin = cx * CHUNK * step, pxMax = (cx + 1) * CHUNK * step, pyMin = cz * CHUNK * step, pyMax = (cz + 1) * CHUNK * step;
    let hasLand = false;
    let minY = 1e9, maxY = -1e9;
    for (let z = 0; z < V; z++) for (let x = 0; x < V; x++) {
      const gx = Math.min(cx * CHUNK + x, cols), gz = Math.min(cz * CHUNK + z, rows);
      const e = hs(gx, gz);
      const hl = hs(Math.max(gx - 1, 0), gz), hr = hs(Math.min(gx + 1, cols), gz);
      const hu = hs(gx, Math.max(gz - 1, 0)), hd = hs(gx, Math.min(gz + 1, rows));
      const nx = (hl - hr) * EXAG, nz = (hu - hd) * EXAG, ny = 2 * cell;
      const l = Math.hypot(nx, ny, nz);
      const shade = Math.max((nx * SUN.x + ny * SUN.y + nz * SUN.z) / l, 0);
      const slope = Math.hypot(nx, nz) / ny;
      const rgb = palette(e, slope, shade, landcover ? landcover[Math.min(gz * step, H - 1) * W + Math.min(gx * step, W - 1)] : 0);
      const y = e <= 0 ? -20 + Math.max(e, -60) * 0.25 : e * EXAG;   // 해저는 해수면(0)에서 20m 이상 아래: 깊이 버퍼 z-파이팅 방지
      const k = (z * V + x) * 3;
      pos[k] = gx * cell; pos[k + 1] = y; pos[k + 2] = gz * cell;
      col[k] = rgb[0]; col[k + 1] = rgb[1]; col[k + 2] = rgb[2];
      const kk = band(shade), sh = 1.7; shd[k] = sh * (COOL[0] + (WARM[0] - COOL[0]) * kk); shd[k + 1] = sh * (COOL[1] + (WARM[1] - COOL[1]) * kk); shd[k + 2] = sh * (COOL[2] + (WARM[2] - COOL[2]) * kk);
      const u = (z * V + x) * 2; uv[u] = (gx * step - pxMin) / (pxMax - pxMin); uv[u + 1] = 1 - (gz * step - pyMin) / (pyMax - pyMin);
      if (e > 0) hasLand = true;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    const palAttr = new THREE.BufferAttribute(col, 3), shadeAttr = new THREE.BufferAttribute(shd, 3);
    g.setAttribute('color', palAttr); g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.boundingBox = new THREE.Box3(new THREE.Vector3(cx * CHUNK * cell, minY, cz * CHUNK * cell),
      new THREE.Vector3((cx * CHUNK + CHUNK) * cell, maxY, (cz * CHUNK + CHUNK) * cell));
    g.boundingSphere = new THREE.Sphere(); g.boundingBox.getBoundingSphere(g.boundingSphere);
    const mesh = new THREE.Mesh(g, mat); grp.add(mesh);
    chunkList.push({ mesh, baseMat: mat, palAttr, shadeAttr, px: [pxMin, pxMax], py: [pyMin, pyMax], hasLand,
      cx: (pxMin + pxMax) / 2 * mpp, cz: (pyMin + pyMax) / 2 * mpp, dist: 1e9, loading: false, retryAt: 0 });
  }
  scene.add(grp);
  return { chunks: chunkList, step };
}

// ---------- 바다·하늘 ----------
const FOG = new THREE.Color(0xf0d6bd);
function buildSeaSky(world, scene) {
  const sea = new THREE.Mesh(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2),
    new THREE.ShaderMaterial({
      transparent: true, depthWrite: false,
      uniforms: { uT: { value: 0 }, uFog: { value: FOG }, uNear: { value: 3000 }, uFar: { value: 38000 } },
      vertexShader: `varying vec3 vW; void main(){ vec4 w = modelMatrix*vec4(position,1.); vW = w.xyz; gl_Position = projectionMatrix*viewMatrix*w; }`,
      fragmentShader: `uniform float uT; uniform vec3 uFog; uniform float uNear, uFar; varying vec3 vW;
        void main(){
          float w = .6*sin(vW.x*.012+uT*.9+sin(vW.z*.004)*2.)*sin(vW.z*.015-uT*.7+sin(vW.x*.005)*2.) + .5*sin((vW.x*.7+vW.z)*.0061+uT*.5) + .35*sin((vW.x-vW.z*.6)*.0173-uT*.8);
          vec3 c = mix(vec3(.07,.32,.42), vec3(.30,.60,.66), .5+.25*w);
          c += vec3(1.,.62,.35)*pow(max(w,0.),4.)*.07;
          c += pow(max(w,0.),3.)*.025;
          float d = distance(vW, cameraPosition);
          c = mix(c, uFog, smoothstep(uNear, uFar, d));
          gl_FragColor = vec4(c, .86);
        }`
    }));
  sea.scale.set(400000, 1, 400000); sea.position.set(world.sizeX / 2, SEA_Y, world.sizeZ / 2);
  scene.add(sea);
  const sky = new THREE.Mesh(new THREE.SphereGeometry(150000, 24, 12),
    new THREE.ShaderMaterial({
      side: THREE.BackSide, depthWrite: false, fog: false,
      uniforms: { uSun: { value: SUN.clone() } },
      vertexShader: `varying vec3 vD; void main(){ vD = normalize(position); gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.); }`,
      fragmentShader: `uniform vec3 uSun; varying vec3 vD;
        void main(){
          float t = clamp(vD.y*1.6, 0., 1.);
          vec3 c = mix(vec3(.99,.84,.68), vec3(.30,.50,.80), pow(t,.55));
          c = mix(c, vec3(1.,.66,.42), pow(max(dot(vD,normalize(uSun)),0.),5.)*.7);
          c += vec3(1.,.95,.85)*pow(max(dot(vD,normalize(uSun)),0.),400.);
          gl_FragColor = vec4(c,1.);
        }`
    }));
  sky.renderOrder = -1; scene.add(sky);
  return { sea, sky };
}

// ---------- 구름 (로우폴리, 천천히 흐름) ----------
function buildClouds(world) {
  const mat = new THREE.MeshLambertMaterial({ color: 0xfff3e6, flatShading: true, emissive: 0xffc9a0, emissiveIntensity: .35 });
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const N = IS_TOUCH ? 22 : 46, puffs = [];
  for (let i = 0; i < N; i++) {
    const n = 4 + Math.floor(rnd() * 4), w = 500 + rnd() * 700;
    const cx = rnd() * world.sizeX * 1.6 - world.sizeX * .3, cy = 1300 + rnd() * 900, cz = rnd() * world.sizeZ * 1.6 - world.sizeZ * .3;
    for (let j = 0; j < n; j++) { const r = w * (.28 + rnd() * .3); puffs.push([cx + (j - n / 2) * w * .32, cy + rnd() * w * .1, cz + (rnd() - .5) * w * .3, r]); }
  }
  const im = new THREE.InstancedMesh(new THREE.IcosahedronGeometry(1, 1), mat, puffs.length), m = new THREE.Matrix4();
  puffs.forEach((p, i) => { m.compose(new THREE.Vector3(p[0], p[1], p[2]), new THREE.Quaternion(), new THREE.Vector3(p[3], p[3] * .55, p[3] * .8)); im.setMatrixAt(i, m); });
  im.frustumCulled = false;
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  return { g: im, update(dt) { if (!calm) im.position.x = (im.position.x + dt * 18) % 40000; } };
}

// ---------- 드론 ----------
function buildDrone() {
  // 접이식 쿼드콥터(맵 위에서 보이는 크기로 키움). 기수는 -z 방향.
  const g = new THREE.Group(), body = new THREE.Group(); g.add(body);
  const shell = new THREE.MeshStandardMaterial({ color: 0xe9edf2, roughness: .38, metalness: .15 });
  const dark = new THREE.MeshStandardMaterial({ color: 0x23272f, roughness: .5, metalness: .3 });
  const grey = new THREE.MeshStandardMaterial({ color: 0x8b929c, roughness: .45, metalness: .4 });
  const lens = new THREE.MeshStandardMaterial({ color: 0x0b1220, roughness: .1, metalness: .8 });
  const M = (geo, mat, x = 0, y = 0, z = 0) => { const m = new THREE.Mesh(geo, mat); m.position.set(x, y, z); body.add(m); return m; };
  // 동체: 아래 몸통 + 둥근 윗덮개 + 배터리 뒷부분
  M(new THREE.BoxGeometry(.46, .17, .86), shell, 0, 0, .02);
  const top = M(new THREE.CapsuleGeometry(.17, .46, 6, 14), shell, 0, .1, .0); top.rotation.x = Math.PI / 2; top.scale.set(1.15, 1, .75);
  M(new THREE.BoxGeometry(.3, .1, .22), dark, 0, .02, .46);
  M(new THREE.BoxGeometry(.2, .035, .5), dark, 0, .17, .02);          // 상판 벤트
  // 짐벌 카메라 (코 아래)
  const gimbal = new THREE.Group(); gimbal.position.set(0, -.08, -.46); body.add(gimbal);
  const gh = new THREE.Mesh(new THREE.SphereGeometry(.12, 20, 14), dark); gimbal.add(gh);
  const gl = new THREE.Mesh(new THREE.CylinderGeometry(.065, .075, .1, 18), lens); gl.rotation.x = Math.PI / 2; gl.position.z = -.1; gimbal.add(gl);
  const glass = new THREE.Mesh(new THREE.CircleGeometry(.05, 18), new THREE.MeshBasicMaterial({ color: 0x5aa6ff })); glass.position.z = -.152; glass.rotation.y = Math.PI; gimbal.add(glass);
  // 착륙 다리
  for (const x of [-.18, .18]) { const l = M(new THREE.BoxGeometry(.04, .14, .05), grey, x, -.1, .34); l.rotation.z = x > 0 ? -.25 : .25; }
  // 암 + 모터 + 프로펠러
  const rotors = [], lights = [];
  const spec = [[-1, -1, 0xff3b3b], [1, -1, 0xff3b3b], [-1, 1, 0x3bff8a], [1, 1, 0x3bff8a]];   // x, z(앞=-1), 항법등
  for (const [sx, sz, col] of spec) {
    const ax = sx * .62, az = sz * (sz < 0 ? .5 : .46);
    const len = Math.hypot(ax, az), arm = M(new THREE.BoxGeometry(len, .07, .1), shell, ax / 2, .0, az / 2);
    arm.rotation.y = -Math.atan2(az, ax);
    M(new THREE.CylinderGeometry(.095, .1, .14, 16), dark, ax, .05, az);
    M(new THREE.CylinderGeometry(.04, .04, .08, 10), grey, ax, .15, az);
    const prop = new THREE.Group(); prop.position.set(ax, .2, az); body.add(prop);
    const bm = new THREE.MeshStandardMaterial({ color: 0x1a1d24, roughness: .6 });
    for (let i = 0; i < 2; i++) { const bl = new THREE.Mesh(new THREE.BoxGeometry(.7, .012, .07), bm); bl.rotation.y = i * Math.PI; bl.position.x = 0; prop.add(bl); }
    const disc = new THREE.Mesh(new THREE.CircleGeometry(.36, 28), new THREE.MeshBasicMaterial({ color: 0xdfe8f5, transparent: true, opacity: .2, side: THREE.DoubleSide, depthWrite: false }));
    disc.rotation.x = -Math.PI / 2; disc.position.y = .005; prop.add(disc);
    rotors.push(prop);
    const led = new THREE.Mesh(new THREE.SphereGeometry(.035, 8, 6), new THREE.MeshBasicMaterial({ color: col })); led.position.set(ax * 1.08, .0, az * 1.08); body.add(led); lights.push(led);
  }
  g.scale.setScalar(5.5);
  return { g, body, rotors, gimbal, blink(t) { const on = (t % 1.2) < .5; lights.forEach((l) => { l.visible = on || l.material.color.g > .8; }); } };
}

// ---------- 입력 ----------
const keys = new Set();
addEventListener('keydown', (e) => { keys.add(e.code); if (['Space', 'ArrowUp', 'ArrowDown'].includes(e.code)) e.preventDefault(); });
addEventListener('keyup', (e) => keys.delete(e.code));
const stick = { L: { x: 0, y: 0 }, R: { x: 0, y: 0 } };
let boostTouch = false;
function bindStick(el, out) {
  const knob = el.querySelector('i'); let id = null, cx = 0, cy = 0; const R = 46;
  const set = (e) => {
    let dx = e.clientX - cx, dy = e.clientY - cy; const l = Math.hypot(dx, dy); if (l > R) { dx *= R / l; dy *= R / l; }
    out.x = dx / R; out.y = -dy / R; knob.style.transform = `translate(${dx}px,${dy}px)`;
  };
  el.addEventListener('pointerdown', (e) => { id = e.pointerId; el.setPointerCapture(id); const r = el.getBoundingClientRect(); cx = r.left + r.width / 2; cy = r.top + r.height / 2; set(e); });
  el.addEventListener('pointermove', (e) => { if (e.pointerId === id) set(e); });
  const end = (e) => { if (e.pointerId !== id) return; id = null; out.x = out.y = 0; knob.style.transform = ''; };
  el.addEventListener('pointerup', end); el.addEventListener('pointercancel', end);
}
bindStick($('stickL'), stick.L); bindStick($('stickR'), stick.R);
$('boost').addEventListener('pointerdown', () => boostTouch = true);
$('boost').addEventListener('pointerup', () => boostTouch = false);
$('boost').addEventListener('pointercancel', () => boostTouch = false);
let camYaw = 0, camPitch = 0.22;
let dragId = null, lx = 0, ly = 0;
const cv = $('gl');
cv.addEventListener('pointerdown', (e) => { dragId = e.pointerId; lx = e.clientX; ly = e.clientY; });
addEventListener('pointermove', (e) => { if (e.pointerId !== dragId) return; camYaw -= (e.clientX - lx) * 0.005; camPitch = Math.min(Math.max(camPitch + (e.clientY - ly) * 0.004, -0.3), 1.2); lx = e.clientX; ly = e.clientY; });
addEventListener('pointerup', (e) => { if (e.pointerId === dragId) dragId = null; });

// ---------- 지형에서 봉우리 찾기 ----------
function findPeaks(t, n) {
  const { W, H, h, mpp } = t, cand = [];
  for (let y = 8; y < H - 8; y += 4) for (let x = 8; x < W - 8; x += 4) { const e = h[y * W + x]; if (e > 100) cand.push([e, x, y]); }
  cand.sort((a, b) => b[0] - a[0]);
  const out = [];
  for (const [e, x, y] of cand) {
    if (out.every((p) => Math.hypot(p.px - x, p.py - y) * mpp > 4000)) out.push({ px: x, py: y, x: x * mpp, z: y * mpp, e });
    if (out.length >= n) break;
  }
  return out;
}

// ---------- 계기판 (인공수평의 + 속도·고도) ----------
function drawPFD(g, S, vsp, gnd) {
  const R = 180, c = R; g.clearRect(0, 0, 2 * R, 2 * R);
  g.save(); g.beginPath(); g.arc(c, c, R - 4, 0, Math.PI * 2); g.clip();
  g.translate(c, c); g.rotate(S.bank * 1.4);
  const off = (-S.pitchV * 2.2) * R * 1.2;
  g.fillStyle = '#4f8fe0'; g.fillRect(-R * 2, -R * 2 + off, R * 4, R * 2);
  g.fillStyle = '#6a5a3a'; g.fillRect(-R * 2, off, R * 4, R * 2);
  g.strokeStyle = '#fff'; g.lineWidth = 3; g.beginPath(); g.moveTo(-R, off); g.lineTo(R, off); g.stroke();
  g.lineWidth = 2; g.font = '600 18px sans-serif'; g.fillStyle = '#fff'; g.textAlign = 'center';
  for (const d of [-20, -10, 10, 20]) { const y = off + d * 4.2; g.beginPath(); g.moveTo(-34, y); g.lineTo(34, y); g.stroke(); }
  g.restore();
  g.fillStyle = 'rgba(8,12,26,.55)'; g.beginPath(); g.arc(c, c, R - 4, 0, 7); g.arc(c, c, R - 40, 0, 7, true); g.fill();
  g.strokeStyle = '#7cf5d0'; g.lineWidth = 5; g.beginPath(); g.moveTo(c - 70, c); g.lineTo(c - 22, c); g.lineTo(c - 22, c + 12); g.moveTo(c + 70, c); g.lineTo(c + 22, c); g.lineTo(c + 22, c + 12); g.stroke();
  g.fillStyle = '#7cf5d0'; g.beginPath(); g.arc(c, c, 5, 0, 7); g.fill();
  g.fillStyle = '#fff'; g.font = '700 26px sans-serif'; g.textAlign = 'center';
  g.fillText(Math.round(vsp) + ' m/s', c, c + 112);
  g.font = '600 18px sans-serif'; g.fillStyle = '#9aa4c7'; g.fillText('V/S', c, c + 136);
}

// ---------- 나침반 테이프 ----------
function drawTape(g, hd) {
  const w = 720, h = 84, ppd = 6;                    // 1도당 6px
  g.clearRect(0, 0, w, h); g.textAlign = 'center';
  for (let d = Math.floor(hd - 62); d <= Math.ceil(hd + 62); d++) {
    const x = w / 2 + (d - hd) * ppd, a = ((d % 360) + 360) % 360;
    if (a % 5) continue;
    const major = a % 45 === 0, mid = a % 15 === 0;
    g.strokeStyle = major ? '#10263f' : 'rgba(16,38,63,.5)'; g.lineWidth = major ? 3 : 2;
    g.beginPath(); g.moveTo(x, h - 8); g.lineTo(x, h - (major ? 34 : mid ? 26 : 18)); g.stroke();
    if (major) { g.fillStyle = a % 90 === 0 ? '#f26b7a' : '#10263f'; g.font = '800 26px sans-serif'; g.fillText(['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][a / 45], x, 30); }
    else if (a % 15 === 0) { g.fillStyle = 'rgba(16,38,63,.55)'; g.font = '600 18px sans-serif'; g.fillText(String(a), x, 34); }
  }
  g.fillStyle = '#ffb454'; g.beginPath(); g.moveTo(w / 2 - 9, 0); g.lineTo(w / 2 + 9, 0); g.lineTo(w / 2, 14); g.fill();
  const e = g.createLinearGradient(0, 0, w, 0); e.addColorStop(0, 'rgba(246,236,218,1)'); e.addColorStop(.18, 'rgba(246,236,218,0)'); e.addColorStop(.82, 'rgba(246,236,218,0)'); e.addColorStop(1, 'rgba(246,236,218,1)');
  g.globalCompositeOperation = 'source-over'; g.fillStyle = e; g.fillRect(0, 0, w, h);
}

// ---------- 메인 ----------
(async function main() {
  const renderer = new THREE.WebGLRenderer({ canvas: cv, antialias: !IS_TOUCH, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(devicePixelRatio, IS_TOUCH ? 1.5 : 2));
  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(FOG, 3000, 38000);
  const camera = new THREE.PerspectiveCamera(62, 1, 8, 160000);
  const resize = () => { renderer.setSize(innerWidth, innerHeight, false); camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix(); };
  addEventListener('resize', resize); resize();

  const terrain = await loadTerrain();
  $('loadmsg').textContent = '지형 메시 만드는 중…';
  await new Promise((r) => setTimeout(r, 30));
  const world = makeWorld(terrain);
  const osm = await loadOSM('data/osm.json');
  const lc = osm ? buildLandcover(osm, terrain.W, terrain.H, terrain.mpp) : null;
  const tb = buildTerrain(terrain, scene, lc);
  const { sea, sky } = buildSeaSky(world, scene);
  // OSM 데이터가 없으면 시작 화면에서 이 브라우저로 직접 내려받을 수 있다
  const ob = $('osmbtn'), om = $('osmmsg');
  if (osm) { ob.classList.add('hidden'); om.textContent = '적용됨'; }
  ob.addEventListener('click', async () => {
    ob.disabled = true;
    try {
      await fetchOSM({ bbox: [37.50, 126.20, 37.80, 126.72], px0: terrain.meta.x0 * 256, py0: terrain.meta.y0 * 256, mpp: terrain.mpp },
        (f) => { om.textContent = `내려받는 중… ${Math.round(f * 100)}%`; });
      om.textContent = '완료, 새로고침합니다'; location.reload();
    } catch (e) { om.textContent = e.message; ob.disabled = false; }
  });
  const placesRaw = await (await fetch('data/places.json')).json().catch(() => ({ places: [] }));
  const places = placesRaw.places.map((p) => { const w = world.fromLonLat(p.lat, p.lon); return { ...p, x: w.x, z: w.z, y: world.ground(w.x, w.z) }; });
  const roads = osm ? buildRoads(osm, world.ground, scene) : null;
  const bldg = osm ? buildBuildings(osm, world.ground, scene) : null;
  window.__osm = { roads: !!roads, buildings: bldg ? bldg.count : 0 };
  const clouds = buildClouds(world); scene.add(clouds.g);
  const drone = buildDrone(); scene.add(drone.g);
  scene.add(new THREE.HemisphereLight(0xffe6cf, 0x56688a, 1.6));
  const sunL = new THREE.DirectionalLight(0xffcf9a, 3.2); sunL.position.copy(SUN).multiplyScalar(100); scene.add(sunL);

  // 시작 위치: 데이터에서 가장 높은 곳(= 마니산 일대)의 동쪽 2.5km 상공, 서쪽을 바라봄
  let best = 0, bi = 0;
  for (let i = 0; i < terrain.h.length; i += 3) if (terrain.h[i] > best) { best = terrain.h[i]; bi = i; }
  const peakX = (bi % terrain.W) * terrain.mpp, peakZ = Math.floor(bi / terrain.W) * terrain.mpp;
  const S = { x: peakX + 2500, z: peakZ + 600, y: 0, yaw: Math.PI / 2, v: 0, vy: 0, bank: 0, pitchV: 0 };
  S.y = world.ground(S.x, S.z) + 350;
  const camPos = new THREE.Vector3(); let camInit = false;

  // ---- 사진 레이어 (기본: 위성 Sentinel-2) ----
  const imagery = createImagery({ chunks: tb.chunks, px0: terrain.meta.x0 * 256, py0: terrain.meta.y0 * 256, step: tb.step,
    chunkCells: CHUNK, getFocus: () => ({ x: S.x, z: S.z }) });
  const sel = $('imgsrc'), keyIn = $('vkey');
  sel.innerHTML = '<option value="none">사진 없음 (색칠 지형)</option>' + Object.entries(PROVIDERS).map(([k, p]) => `<option value="${k}">${p.label}</option>`).join('');
  const qs = new URLSearchParams(location.search);
  if (qs.get('vkey')) localStorage.setItem('vworldKey', qs.get('vkey'));
  sel.value = qs.get('img') || localStorage.getItem('imgsrc') || 'eox';
  keyIn.value = localStorage.getItem('vworldKey') || '';
  const applyImg = () => {
    localStorage.setItem('imgsrc', sel.value);
    const p = PROVIDERS[sel.value] || null;
    $('keyrow').classList.toggle('hidden', !(p && p.needsKey));
    if (p && p.needsKey) { localStorage.setItem('vworldKey', keyIn.value.trim()); if (!keyIn.value.trim()) { imagery.set(null); $('credimg').innerHTML = ''; return; } }
    imagery.set(p, keyIn.value.trim());
    $('credimg').innerHTML = p ? `<b>사진</b> · ${p.credit}` : '';

  };
  const seg = $('seg'), SEGL = { none: '색칠', eox: '위성', vworld: '실사' };
  for (const o of sel.options) {
    const b = document.createElement('button'); b.type = 'button'; b.setAttribute('role', 'radio'); b.tabIndex = o.value === sel.value ? 0 : -1; b.textContent = SEGL[o.value] || o.textContent; b.dataset.v = o.value;
    b.addEventListener('click', () => { sel.value = o.value; sel.dispatchEvent(new Event('change')); }); seg.appendChild(b);
  }
  const syncSeg = () => seg.querySelectorAll('button').forEach((b) => { const on = b.dataset.v === sel.value; b.setAttribute('aria-checked', String(on)); b.tabIndex = on ? 0 : -1; });
  sel.addEventListener('change', () => { syncSeg(); applyImg(); }); keyIn.addEventListener('change', applyImg);
  syncSeg();
  seg.addEventListener('keydown', (e) => {
    if (!['ArrowLeft', 'ArrowRight'].includes(e.code)) return;
    const bs = [...seg.querySelectorAll('button')], i = bs.findIndex((b) => b.dataset.v === sel.value), n = bs[(i + (e.code === 'ArrowRight' ? 1 : bs.length - 1)) % bs.length];
    n.click(); n.focus(); e.preventDefault();
  });
  applyImg();
  let imgT = 0;

  // 데모 투어: 데이터에서 찾은 높은 봉우리를 순회 (실제 명소 좌표는 확정 후 교체 예정)
  const peaks = findPeaks(terrain, 6);
  peaks.sort((a, b) => Math.hypot(a.x - S.x, a.z - S.z) - Math.hypot(b.x - S.x, b.z - S.z));
  const ringMat = new THREE.MeshBasicMaterial({ color: 0x7cf5d0, transparent: true, opacity: .9, fog: false, side: THREE.DoubleSide });
  const ringNext = new THREE.MeshBasicMaterial({ color: 0xff8fb1, transparent: true, opacity: .95, fog: false, side: THREE.DoubleSide });
  const rings = peaks.map((p) => {
    const m = new THREE.Mesh(new THREE.TorusGeometry(110, 7, 8, 40), ringMat);
    m.position.set(p.x, world.ground(p.x, p.z) + 160, p.z); scene.add(m); return m;
  });
  let wp = 0, tour = false, mode = 0;
  const MODES = ['추적', '1인칭', '궤도', '나선'];
  let toastT = 0;
  const toast = (t) => { const e = $('toast'); e.textContent = t; e.classList.add('show'); clearTimeout(toastT); toastT = setTimeout(() => e.classList.remove('show'), 1600); };
  const setMode = (m) => { mode = m % MODES.length; $('cam').querySelector('span').textContent = MODES[mode]; if (running) toast('시점 · ' + MODES[mode]);
    $('pfd').classList.toggle('hidden', mode !== 1 || !running); drone.g.visible = mode !== 1; };
  const setTour = (on) => { tour = on; $('tour').querySelector('span').textContent = on ? '멈춤' : '투어'; $('tour').classList.toggle('on', on); if (running) toast(on ? '자동 투어를 시작합니다' : '직접 조종합니다'); $('hud-wp').classList.toggle('hidden', !on || !running);
    rings.forEach((r, i) => r.visible = true); };
  $('cam').addEventListener('click', () => setMode(mode + 1));
  $('tour').addEventListener('click', () => setTour(!tour));
  addEventListener('keydown', (e) => { if (e.code === 'KeyV') setMode(mode + 1); if (e.code === 'KeyT') setTour(!tour); if (['KeyW','KeyA','KeyS','KeyD'].includes(e.code) && tour) setTour(false); });
  const pfd = $('pfd').getContext('2d'), tapeG = $('tape').getContext('2d');

  if (PROVIDERS[sel.value]) {                       // 사진이 얼룩져 보이지 않도록 가까운 청크가 준비될 때까지 잠깐 기다린다
    $('loadmsg').textContent = '지표 사진 불러오는 중';
    const t0 = performance.now();
    while (performance.now() - t0 < 15000) {
      imagery.update();
      const f = imagery.readiness(); $('bar').style.width = Math.round(f * 100) + '%';
      if (f >= 0.9) break;
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  $('loading').classList.add('hidden'); $('start').classList.remove('hidden'); $('go').focus({ preventScroll: true });
  let running = false;
  $('go').addEventListener('click', () => { $('start').classList.add('hidden'); $('hud').classList.remove('hidden'); running = true; setMode(mode); });
  const openCred = () => { $('credits').classList.remove('hidden'); $('closecred').focus(); };
  const closeCred = () => { $('credits').classList.add('hidden'); $('about').focus(); };
  $('about').addEventListener('click', openCred); $('closecred').addEventListener('click', closeCred);
  addEventListener('keydown', (e) => { if (e.code === 'Escape' && !$('credits').classList.contains('hidden')) closeCred(); });

  const el = (id) => $(id).querySelector('b'), elU = (id) => $(id).querySelector('em');
  const CARD = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  let last = performance.now(), hudT = 0, time = 0;
  const fwd = new THREE.Vector3(), tmp = new THREE.Vector3();

  let tourDist = 0, tourBrg = 0, vsp = 0;
  // ---- 장소 이름표와 미니맵 ----
  const tagsEl = $('tags'), tagPool = [];
  const tagFor = (i) => { if (!tagPool[i]) { const d = document.createElement('div'); d.className = 'tag'; d.innerHTML = '<i></i><b></b><em></em>'; tagsEl.appendChild(d); tagPool[i] = d; } return tagPool[i]; };
  const KIND_ICON = { 산: '▲', 절: '卍', 유적: '◆', 해변: '≈', 마을: '■', 섬: '●', 전망: '☼', 계곡: '∿', 포구: '⚓', 갯벌: '≈', 숲: '♣' };
  const v3 = new THREE.Vector3(), MINI_W = 224, MINI_H = Math.round(224 * terrain.H / terrain.W);
  const base = document.createElement('canvas'); base.width = MINI_W; base.height = MINI_H;
  { const g = base.getContext('2d'), im = g.createImageData(MINI_W, MINI_H);
    for (let y = 0; y < MINI_H; y++) for (let x = 0; x < MINI_W; x++) {
      const e = terrain.h[Math.floor(y / MINI_H * terrain.H) * terrain.W + Math.floor(x / MINI_W * terrain.W)] , k = (y * MINI_W + x) * 4;
      const c = e <= 0 ? [58, 118, 140] : e < 40 ? [196, 220, 160] : e < 200 ? [120, 168, 110] : [176, 160, 120];
      const lit = e > 0 ? 1 - Math.min(e / 900, .35) : 1; im.data.set([c[0] * lit, c[1] * lit, c[2] * lit, 255], k);
    } g.putImageData(im, 0, 0); }
  const miniG = $('mini').getContext('2d');
  function drawMini() {
    const cw = $('mini').width, ch = $('mini').height, sx = cw / world.sizeX, sz = ch / world.sizeZ;
    miniG.clearRect(0, 0, cw, ch); miniG.drawImage(base, 0, 0, cw, ch);
    miniG.fillStyle = 'rgba(16,38,63,.75)'; miniG.font = '600 11px sans-serif'; miniG.textAlign = 'left';
    for (const p of places) { miniG.beginPath(); miniG.arc(p.x * sx, p.z * sz, 2.6, 0, 7); miniG.fill(); }
    const px = S.x * sx, pz = S.z * sz;
    miniG.save(); miniG.translate(px, pz); miniG.rotate(-S.yaw);       // 위쪽 = 북쪽, 드론 방향 표시
    miniG.fillStyle = 'rgba(255,180,84,.35)'; miniG.beginPath(); miniG.moveTo(0, 0); miniG.arc(0, 0, 36, -Math.PI / 2 - .55, -Math.PI / 2 + .55); miniG.fill();
    miniG.fillStyle = '#f26b7a'; miniG.strokeStyle = '#fff'; miniG.lineWidth = 2; miniG.beginPath(); miniG.moveTo(0, -8); miniG.lineTo(6, 7); miniG.lineTo(0, 3); miniG.lineTo(-6, 7); miniG.closePath(); miniG.stroke(); miniG.fill();
    miniG.restore();
  }
  const DIR8 = ['북', '북동', '동', '남동', '남', '남서', '서', '북서'];
  function nearestPlace() {
    let best = null, bd = 1e9;
    for (const p of places) { const d = Math.hypot(p.x - S.x, p.z - S.z); if (d < bd) { bd = d; best = p; } }
    return { p: best, d: bd };
  }
  function updateTags() {
    const W2 = innerWidth, H2 = innerHeight, shown = [];
    const cand = places.map((p) => ({ p, d: Math.hypot(p.x - S.x, p.z - S.z, (p.y - S.y) * .3) })).filter((c) => c.d < 20000).sort((a, b) => a.d - b.d);
    let n = 0;
    for (const c of cand) {
      if (n >= 9) break;
      v3.set(c.p.x, c.p.y + 40, c.p.z).project(camera);
      if (v3.z > 1 || Math.abs(v3.x) > 1.05 || v3.y < -1 || v3.y > 0.92) continue;
      const x = (v3.x * .5 + .5) * W2, y = (-v3.y * .5 + .5) * H2;
      if (shown.some((o) => Math.abs(o[0] - x) < 130 && Math.abs(o[1] - y) < 34)) continue;
      shown.push([x, y]);
      const t = tagFor(n++); t.style.display = ''; t.style.transform = `translate(${x}px,${y}px)`;
      t.children[0].textContent = KIND_ICON[c.p.kind] || '●'; t.children[1].textContent = c.p.name;
      t.children[2].textContent = c.d < 1500 ? '' : (c.d / 1000).toFixed(1) + 'km';
      t.style.opacity = String(Math.max(.55, Math.min(1, 1.6 - c.d / 14000)));
    }
    for (let i = n; i < tagPool.length; i++) tagPool[i].style.display = 'none';
  }
  const gndNow = () => world.ground(S.x, S.z);
  function tick(now) {
    requestAnimationFrame(tick);
    const dt = Math.min((now - last) / 1000, 0.05); last = now; time += dt;
    const k = (c) => keys.has(c) ? 1 : 0;
    let thr = k('KeyW') - k('KeyS'), turn = k('KeyA') - k('KeyD'), climb = k('Space') - k('KeyC') + k('KeyR') - k('KeyF');
    if (keys.has('ArrowLeft')) camYaw += dt * 1.5; if (keys.has('ArrowRight')) camYaw -= dt * 1.5;
    if (keys.has('ArrowUp')) camPitch = Math.max(camPitch - dt, -0.3); if (keys.has('ArrowDown')) camPitch = Math.min(camPitch + dt, 1.2);
    thr += stick.L.y; turn -= stick.L.x; climb += stick.R.y;
    thr = Math.max(-1, Math.min(1, thr)); turn = Math.max(-1, Math.min(1, turn)); climb = Math.max(-1, Math.min(1, climb));
    const boost = keys.has('ShiftLeft') || keys.has('ShiftRight') || boostTouch;
    if (!running) { thr = 0.25; turn = 0.05; climb = 0; }
    if (tour && running) {
      let T = peaks[wp], dx = T.x - S.x, dz = T.z - S.z, dist = Math.hypot(dx, dz);
      if (dist < 350) { wp = (wp + 1) % peaks.length; T = peaks[wp]; dx = T.x - S.x; dz = T.z - S.z; dist = Math.hypot(dx, dz); }
      let diff = Math.atan2(-dx, -dz) - S.yaw; diff = Math.atan2(Math.sin(diff), Math.cos(diff));
      turn = Math.max(-1, Math.min(1, diff * 1.6)); thr = Math.abs(diff) > 1.2 ? 0.35 : 0.85;
      const ahead = world.ground(S.x - Math.sin(S.yaw) * 1500, S.z - Math.cos(S.yaw) * 1500);
      const tAlt = Math.max(gndNow() + 180, ahead + 200, world.ground(T.x, T.z) + 220);
      climb = Math.max(-1, Math.min(1, (tAlt - S.y) / 90));
      tourDist = dist; tourBrg = diff;
    }

    const vmax = boost ? 320 : 95;               // m/s (게임 속도: 일부러 실제 드론보다 빠름)
    S.v += (thr * vmax - S.v) * Math.min(dt * 1.6, 1);
    S.vy += (climb * 70 - S.vy) * Math.min(dt * 3, 1);
    const yawRate = turn * 1.1;
    S.yaw += yawRate * dt;
    S.x += -Math.sin(S.yaw) * S.v * dt; S.z += -Math.cos(S.yaw) * S.v * dt;
    S.y += S.vy * dt; vsp += (S.vy - vsp) * Math.min(dt * 5, 1);
    S.x = Math.min(Math.max(S.x, 0), world.sizeX); S.z = Math.min(Math.max(S.z, 0), world.sizeZ);
    const gnd = world.ground(S.x, S.z);
    S.y = Math.min(Math.max(S.y, gnd + 12), 2500);
    S.bank += (yawRate * 0.55 - S.bank) * Math.min(dt * 4, 1);
    S.pitchV += (-thr * 0.22 - S.pitchV) * Math.min(dt * 4, 1);

    drone.g.position.set(S.x, S.y, S.z);
    drone.g.rotation.set(S.pitchV, S.yaw, S.bank, 'YXZ');
    for (const r of drone.rotors) r.rotation.y += dt * 70;
    clouds.update(dt, S.x, S.z);
    drone.blink(time); drone.gimbal.rotation.x = -S.pitchV * .8 - .05;

    // 카메라: 모드별 연출
    if (mode === 2) camYaw += dt * 0.45;                         // 궤도: 천천히 회전
    if (mode === 3) { camYaw += dt * 0.35; camPitch = 0.45 + 0.3 * Math.sin(time * 0.35); }  // 나선: 회전하며 위아래
    if (mode === 1) {
      camPos.set(S.x - Math.sin(S.yaw) * 2, S.y + 1.5, S.z - Math.cos(S.yaw) * 2); camInit = true;
      camera.position.copy(camPos); camera.rotation.set(S.pitchV * 0.6 - camPitch * 0.4 + 0.2, S.yaw + camYaw, -S.bank * 0.9, 'YXZ');
    } else {
      const ca = S.yaw + camYaw, base = mode >= 2 ? 150 : 62, dist = base + (mode === 3 ? 60 * Math.sin(time * 0.35) + 40 : 0) + (boost ? 20 : 0);
      const hgt = Math.sin(camPitch) * dist, hor = Math.cos(camPitch) * dist;
      tmp.set(S.x + Math.sin(ca) * hor, S.y + hgt + 6, S.z + Math.cos(ca) * hor);
      const cg = world.ground(tmp.x, tmp.z) + 8; if (tmp.y < cg) tmp.y = cg;
      if (!camInit) { camPos.copy(tmp); camInit = true; } else camPos.lerp(tmp, Math.min(dt * 6, 1));
      camera.position.copy(camPos); camera.lookAt(S.x, S.y + 4, S.z);
    }
    rings.forEach((r, i) => { r.material = i === wp && tour ? ringNext : ringMat; r.lookAt(camera.position); });

    imgT += dt; if (imgT > 0.4) { imgT = 0; imagery.update(); if (bldg) bldg.update(S.x, S.z, IS_TOUCH ? 5000 : 9000); for (const ch of tb.chunks) ch.mesh.visible = Math.hypot(ch.cx - S.x, ch.cz - S.z) < 32000; }
    sea.material.uniforms.uT.value = time;
    sky.position.copy(camera.position); sea.position.x = camera.position.x; sea.position.z = camera.position.z;
    renderer.render(scene, camera);
    if (running) updateTags();

    hudT += dt;
    if (running && mode === 1) drawPFD(pfd, S, vsp, gnd);
    if (running && hudT > 0.12) {
      hudT = 0;
      const hd = (((-S.yaw * 180 / Math.PI) % 360) + 360) % 360;
      const ll = world.toLonLat(S.x, S.z);
      el('hud-alt').textContent = Math.round((S.y - gnd) / EXAG > 0 ? (S.y - gnd) : 0);
      el('hud-spd').textContent = Math.round(Math.abs(S.v) * 3.6);
      drawTape(tapeG, hd);
      el('hud-hdg').textContent = CARD[Math.round(hd / 45) % 8]; elU('hud-hdg').textContent = Math.round(hd) + '°';
      if (tour) { const km = tourDist / 1000, rel = Math.round(tourBrg * 180 / Math.PI);
        el('hud-wp').textContent = `${wp + 1}/${peaks.length} · ${km.toFixed(1)}km`; elU('hud-wp').textContent = Math.abs(rel) < 10 ? '정면' : (rel > 0 ? '좌 ' : '우 ') + Math.abs(rel) + '°'; }
      const np = nearestPlace();
      if (np.p) { const ang = (Math.atan2(S.x - np.p.x, -(S.z - np.p.z)) * 180 / Math.PI + 360) % 360;
        el('hud-pos').textContent = np.d < 600 ? `${np.p.name} 상공` : `${np.p.name}에서 ${DIR8[Math.round(ang / 45) % 8]}쪽 ${np.d < 1000 ? Math.round(np.d) + 'm' : (np.d / 1000).toFixed(1) + 'km'}`; }
      elU('hud-pos').textContent = `${ll.lat.toFixed(4)}°N ${ll.lon.toFixed(4)}°E`;
      drawMini();
    }
  }
  requestAnimationFrame(tick);
  window.__perf = () => ({ calls: renderer.info.render.calls, tris: renderer.info.render.triangles, tex: renderer.info.memory.textures });
  window.__game = { S, renderer, scene, camera, stop() { renderer.setAnimationLoop(null); } };
})();
