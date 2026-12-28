import * as THREE from './lib/three.module.min.js';

const $ = (id) => document.getElementById(id);
const IS_TOUCH = matchMedia('(pointer:coarse)').matches;
const EXAG = 1.5;          // 세로 과장 (30m 격자는 평평해 보이기 쉬움)
const SEA_Y = 0;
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
        h[(j * T + y) * W + i * T + x] = d[k] * 256 + d[k + 1] + d[k + 2] / 256 - 32768;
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
  return { ground, toLonLat, sizeX: W * mpp, sizeZ: H * mpp };
}

// ---------- 지형 메시 (색은 정점에 굽는다: 모바일에서 가장 저렴) ----------
const SUN = new THREE.Vector3(-0.55, 0.62, -0.45).normalize();
function palette(e, slope, shade) {
  // e: 실제 고도(m). 반환 [r,g,b] 0..1
  let c;
  if (e <= 0) { const t = Math.min(-e / 40, 1); c = [0.06 - 0.03 * t, 0.30 - 0.14 * t, 0.42 - 0.17 * t]; }
  else if (e < 3) c = [0.86, 0.80, 0.62];                         // 갯벌·모래
  else if (e < 45) c = mix([0.62, 0.78, 0.45], [0.42, 0.66, 0.38], (e - 3) / 42);     // 논·평야
  else if (e < 220) c = mix([0.30, 0.55, 0.34], [0.22, 0.42, 0.30], (e - 45) / 175);  // 숲
  else c = mix([0.40, 0.46, 0.36], [0.74, 0.72, 0.66], Math.min((e - 220) / 240, 1)); // 암반
  if (e > 0 && slope > 0.35) c = mix(c, [0.52, 0.47, 0.40], Math.min((slope - 0.35) * 1.6, 0.7));
  const s = 0.38 + 0.82 * shade;
  return [c[0] * s, c[1] * s, c[2] * s];
}
function mix(a, b, t) { t = Math.min(Math.max(t, 0), 1); return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]; }

function buildTerrain(t, scene) {
  const { W, H, h, mpp } = t;
  const step = STRIDE, cell = mpp * step;
  const cols = Math.floor((W - 1) / step), rows = Math.floor((H - 1) / step);
  const hs = (ix, iz) => h[Math.min(iz * step, H - 1) * W + Math.min(ix * step, W - 1)];
  const grp = new THREE.Group();
  const V = CHUNK + 1;
  const idx = new Uint16Array(CHUNK * CHUNK * 6);
  let q = 0;
  for (let z = 0; z < CHUNK; z++) for (let x = 0; x < CHUNK; x++) {
    const a = z * V + x, b = a + 1, c = a + V, d = c + 1;
    idx.set([a, c, b, b, c, d], q); q += 6;
  }
  const mat = new THREE.MeshBasicMaterial({ vertexColors: true, fog: true });
  for (let cz = 0; cz * CHUNK < rows; cz++) for (let cx = 0; cx * CHUNK < cols; cx++) {
    const pos = new Float32Array(V * V * 3), col = new Float32Array(V * V * 3);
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
      const rgb = palette(e, slope, shade);
      const y = (e <= 0 ? Math.max(e, -60) * 0.5 : e) * EXAG;
      const k = (z * V + x) * 3;
      pos[k] = gx * cell; pos[k + 1] = y; pos[k + 2] = gz * cell;
      col[k] = rgb[0]; col[k + 1] = rgb[1]; col[k + 2] = rgb[2];
      if (y < minY) minY = y; if (y > maxY) maxY = y;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.boundingBox = new THREE.Box3(new THREE.Vector3(cx * CHUNK * cell, minY, cz * CHUNK * cell),
      new THREE.Vector3((cx * CHUNK + CHUNK) * cell, maxY, (cz * CHUNK + CHUNK) * cell));
    g.boundingSphere = new THREE.Sphere(); g.boundingBox.getBoundingSphere(g.boundingSphere);
    grp.add(new THREE.Mesh(g, mat));
  }
  scene.add(grp);
}

// ---------- 바다·하늘 ----------
const FOG = new THREE.Color(0xbfd8e8);
function buildSeaSky(world, scene) {
  const sea = new THREE.Mesh(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2),
    new THREE.ShaderMaterial({
      transparent: true, depthWrite: false,
      uniforms: { uT: { value: 0 }, uFog: { value: FOG }, uNear: { value: 3000 }, uFar: { value: 38000 } },
      vertexShader: `varying vec3 vW; void main(){ vec4 w = modelMatrix*vec4(position,1.); vW = w.xyz; gl_Position = projectionMatrix*viewMatrix*w; }`,
      fragmentShader: `uniform float uT; uniform vec3 uFog; uniform float uNear, uFar; varying vec3 vW;
        void main(){
          float w = sin(vW.x*.012+uT*.9)*sin(vW.z*.015-uT*.7) + sin((vW.x+vW.z)*.006+uT*.5);
          vec3 c = mix(vec3(.09,.38,.52), vec3(.20,.58,.70), .5+.25*w);
          c += pow(max(w,0.),3.)*.06;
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
          vec3 c = mix(vec3(.75,.85,.93), vec3(.20,.42,.80), pow(t,.6));
          c = mix(c, vec3(1.,.78,.70), pow(max(dot(vD,normalize(uSun)),0.),6.)*.55);
          c += vec3(1.,.95,.85)*pow(max(dot(vD,normalize(uSun)),0.),400.);
          gl_FragColor = vec4(c,1.);
        }`
    }));
  sky.renderOrder = -1; scene.add(sky);
  return { sea, sky };
}

// ---------- 드론 ----------
function buildDrone() {
  const g = new THREE.Group();
  const body = new THREE.MeshBasicMaterial({ color: 0xf4f6ff });
  const dark = new THREE.MeshBasicMaterial({ color: 0x20253a });
  const glow = new THREE.MeshBasicMaterial({ color: 0x7cf5d0 });
  g.add(new THREE.Mesh(new THREE.BoxGeometry(2.4, 0.8, 3.4), body));
  const nose = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.5, 0.5), glow); nose.position.set(0, 0, -1.8); g.add(nose);
  const rotors = [];
  for (const [x, z] of [[-2.2, -2.2], [2.2, -2.2], [-2.2, 2.2], [2.2, 2.2]]) {
    const arm = new THREE.Mesh(new THREE.BoxGeometry(Math.abs(x) * 1.1, .18, .3), dark);
    arm.position.set(x / 2, 0, z / 2); arm.rotation.y = Math.atan2(-z, x) * 0 + Math.atan2(z, x) * -1; g.add(arm);
    const r = new THREE.Mesh(new THREE.CylinderGeometry(1.3, 1.3, .08, 16),
      new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: .35 }));
    r.position.set(x, .35, z); g.add(r); rotors.push(r);
  }
  g.scale.setScalar(2.2);
  return { g, rotors };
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

// ---------- 메인 ----------
(async function main() {
  const renderer = new THREE.WebGLRenderer({ canvas: cv, antialias: !IS_TOUCH, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(devicePixelRatio, IS_TOUCH ? 1.5 : 2));
  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(FOG, 3000, 38000);
  const camera = new THREE.PerspectiveCamera(62, 1, 2, 180000);
  const resize = () => { renderer.setSize(innerWidth, innerHeight, false); camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix(); };
  addEventListener('resize', resize); resize();

  const terrain = await loadTerrain();
  $('loadmsg').textContent = '지형 메시 만드는 중…';
  await new Promise((r) => setTimeout(r, 30));
  const world = makeWorld(terrain);
  buildTerrain(terrain, scene);
  const { sea, sky } = buildSeaSky(world, scene);
  const drone = buildDrone(); scene.add(drone.g);

  // 시작 위치: 데이터에서 가장 높은 곳(= 마니산 일대)의 동쪽 2.5km 상공, 서쪽을 바라봄
  let best = 0, bi = 0;
  for (let i = 0; i < terrain.h.length; i += 3) if (terrain.h[i] > best) { best = terrain.h[i]; bi = i; }
  const peakX = (bi % terrain.W) * terrain.mpp, peakZ = Math.floor(bi / terrain.W) * terrain.mpp;
  const S = { x: peakX + 2500, z: peakZ + 600, y: 0, yaw: Math.PI / 2, v: 0, vy: 0, bank: 0, pitchV: 0 };
  S.y = world.ground(S.x, S.z) + 350;
  const camPos = new THREE.Vector3(); let camInit = false;

  $('loading').classList.add('hidden'); $('start').classList.remove('hidden');
  let running = false;
  $('go').addEventListener('click', () => { $('start').classList.add('hidden'); $('hud').classList.remove('hidden'); running = true; });
  $('about').addEventListener('click', () => $('credits').classList.remove('hidden'));
  $('closecred').addEventListener('click', () => $('credits').classList.add('hidden'));

  const el = (id) => $(id).querySelector('b'), elU = (id) => $(id).querySelector('em');
  const CARD = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  let last = performance.now(), hudT = 0, time = 0;
  const fwd = new THREE.Vector3(), tmp = new THREE.Vector3();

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

    const vmax = boost ? 320 : 95;               // m/s (게임 속도: 일부러 실제 드론보다 빠름)
    S.v += (thr * vmax - S.v) * Math.min(dt * 1.6, 1);
    S.vy += (climb * 70 - S.vy) * Math.min(dt * 3, 1);
    const yawRate = turn * 1.1;
    S.yaw += yawRate * dt;
    S.x += -Math.sin(S.yaw) * S.v * dt; S.z += -Math.cos(S.yaw) * S.v * dt;
    S.y += S.vy * dt;
    S.x = Math.min(Math.max(S.x, 0), world.sizeX); S.z = Math.min(Math.max(S.z, 0), world.sizeZ);
    const gnd = world.ground(S.x, S.z);
    S.y = Math.min(Math.max(S.y, gnd + 12), 2500);
    S.bank += (yawRate * 0.55 - S.bank) * Math.min(dt * 4, 1);
    S.pitchV += (-thr * 0.22 - S.pitchV) * Math.min(dt * 4, 1);

    drone.g.position.set(S.x, S.y, S.z);
    drone.g.rotation.set(S.pitchV, S.yaw, S.bank, 'YXZ');
    for (const r of drone.rotors) r.rotation.y += dt * 60;

    // 추적 카메라
    const ca = S.yaw + camYaw, dist = 62 + (boost ? 20 : 0), hgt = Math.sin(camPitch) * dist, hor = Math.cos(camPitch) * dist;
    tmp.set(S.x + Math.sin(ca) * hor, S.y + hgt + 6, S.z + Math.cos(ca) * hor);
    const cg = world.ground(tmp.x, tmp.z) + 8; if (tmp.y < cg) tmp.y = cg;
    if (!camInit) { camPos.copy(tmp); camInit = true; } else camPos.lerp(tmp, Math.min(dt * 6, 1));
    camera.position.copy(camPos); camera.lookAt(S.x, S.y + 4, S.z);

    sea.material.uniforms.uT.value = time;
    sky.position.copy(camera.position); sea.position.x = camera.position.x; sea.position.z = camera.position.z;
    renderer.render(scene, camera);

    hudT += dt;
    if (running && hudT > 0.12) {
      hudT = 0;
      const hd = (((-S.yaw * 180 / Math.PI) % 360) + 360) % 360;
      const ll = world.toLonLat(S.x, S.z);
      el('hud-alt').textContent = Math.round((S.y - gnd) / EXAG > 0 ? (S.y - gnd) : 0);
      el('hud-spd').textContent = Math.round(Math.abs(S.v) * 3.6);
      el('hud-hdg').textContent = CARD[Math.round(hd / 45) % 8]; elU('hud-hdg').textContent = Math.round(hd) + '°';
      el('hud-pos').textContent = `${ll.lat.toFixed(4)}°N  ${ll.lon.toFixed(4)}°E`;
    }
  }
  requestAnimationFrame(tick);
  window.__game = { S, renderer, scene, camera, stop() { renderer.setAnimationLoop(null); } };
})();
