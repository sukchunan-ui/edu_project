// 위성·항공 사진을 지형 청크에 입히는 스트리밍 모듈.
// 청크마다 기본 해상도(멀리) → 고해상도(가까이) 순으로 타일을 받아 하나의 캔버스 텍스처로 합친다.
// 사진은 브라우저가 출처 서버에서 직접 받는다(저장소에는 사진이 없다).
import * as THREE from './lib/three.module.min.js';

export const PROVIDERS = {
  eox: {
    label: '위성 · Sentinel-2 (10m, 키 불필요)',
    baseZ: 13, nearZ: 14, nearRadius: 9000, maxNear: 10,
    url: (z, x, y) => `https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2025_3857/default/g/${z}/${y}/${x}.jpg`,
    credit: 'EOxCloudless 2025 (<a href="https://cloudless.eox.at" target="_blank" rel="noopener">cloudless.eox.at</a>) · Contains modified Copernicus Sentinel data 2025 · CC BY-NC-SA 4.0 (비상업·개인 사용)',
  },
  vworld: {
    label: '실사 · 브이월드 항공사진 (키 필요)',
    baseZ: 14, nearZ: 16, nearRadius: 3500, maxNear: 5,
    needsKey: true,
    url: (z, x, y, key) => `https://api.vworld.kr/req/wmts/1.0.0/${key}/Satellite/${z}/${y}/${x}.jpeg`,
    credit: '브이월드(국토교통부) · 국토지리정보원 영상 · 공공누리 제1유형(출처표시)',
  },
};

// 사진을 애니메이션풍으로: 채도를 올리고 색을 단계로 끊는다
function toonMat(tex) {
  const m = new THREE.MeshBasicMaterial({ map: tex, vertexColors: true, fog: true });
  m.onBeforeCompile = (sh) => {
    sh.fragmentShader = sh.fragmentShader.replace('#include <map_fragment>', `#include <map_fragment>
      { vec3 c = diffuseColor.rgb; float l = dot(c, vec3(.299,.587,.114));
        c = mix(vec3(l), c, 1.8); c = pow(max(c, vec3(0.)), vec3(.72)); c = c * .95 + .02;
        c = mix(c, floor(c * 6. + .5) / 6., .45); diffuseColor.rgb = c; }`);
  };
  return m;
}

export function createImagery({ chunks, px0, py0, tile = 256, step, chunkCells, getFocus }) {
  let prov = null, key = '';
  const queue = []; let active = 0, gen = 0;
  const MAXC = 6;
  const imgCache = new Map();

  const loadImg = (url) => new Promise((res) => {
    const im = new Image(); im.crossOrigin = 'anonymous';
    im.onload = () => res(im); im.onerror = () => res(null); im.src = url;
  });

  async function makeTexture(c, Z) {
    const scale = 2 ** (Z - 12);
    const minX = (px0 + c.px[0]) * scale, maxX = (px0 + c.px[1]) * scale;
    const minY = (py0 + c.py[0]) * scale, maxY = (py0 + c.py[1]) * scale;
    const w = Math.ceil(maxX - minX), h = Math.ceil(maxY - minY);
    const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
    const g = cv.getContext('2d');
    const tx0 = Math.floor(minX / tile), tx1 = Math.floor((maxX - 1e-6) / tile);
    const ty0 = Math.floor(minY / tile), ty1 = Math.floor((maxY - 1e-6) / tile);
    const jobs = []; let ok = 0;
    for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) {
      jobs.push(loadImg(prov.url(Z, tx, ty, key)).then((im) => { if (im) { g.drawImage(im, tx * tile - minX, ty * tile - minY); ok++; } }));
    }
    await Promise.all(jobs);
    if (!ok) return null;
    const t = new THREE.CanvasTexture(cv);
    t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 4; t.generateMipmaps = true;
    t.minFilter = THREE.LinearMipmapLinearFilter; t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
    return t;
  }

  function apply(c, tex) {
    const old = c.mesh.material;
    if (tex) {
      c.mesh.material = toonMat(tex);
      c.mesh.geometry.setAttribute('color', c.shadeAttr);
    } else {
      c.mesh.material = c.baseMat; c.mesh.geometry.setAttribute('color', c.palAttr);
    }
    if (old !== c.baseMat) { old.map && old.map.dispose(); old.dispose(); }
  }

  async function run(job) {
    const { c, kind, g0 } = job;
    const Z = kind === 'near' ? prov.nearZ : prov.baseZ;
    const tex = await makeTexture(c, Z);
    c.loading = false;
    if (g0 !== gen) { tex && tex.dispose(); return; }
    if (!tex) { c.retryAt = performance.now() + 20000; return; }
    if (kind === 'near') { c.nearTex = tex; c.hasNear = true; }
    else { c.baseTex = tex; }
    // 가까운 사진이 있으면 그것을, 없으면 기본 사진을 쓴다
    if (c.nearTex) { if (c.baseTex) { /* 기본 텍스처는 near가 해제될 때 쓰려고 보관 */ } apply(c, c.nearTex); }
    else apply(c, c.baseTex);
  }

  function pump() {
    while (active < MAXC && queue.length) {
      const f = getFocus();
      queue.sort((a, b) => a.c.dist - b.c.dist);
      const job = queue.shift();
      if (job.g0 !== gen) { job.c.loading = false; continue; }
      active++;
      run(job).catch(() => { job.c.loading = false; }).finally(() => { active--; pump(); });
    }
  }

  function releaseNear(c) {
    if (!c.nearTex) return;
    c.nearTex.dispose(); c.nearTex = null; c.hasNear = false;
    // 렌더에 쓰던 near 머티리얼을 base 텍스처로 교체
    const old = c.mesh.material;
    c.mesh.material = toonMat(c.baseTex);
    if (old !== c.baseMat) { old.dispose(); }
  }

  return {
    get provider() { return prov; },
    set(p, k) {
      gen++; queue.length = 0; prov = p; key = k || '';
      for (const c of chunks) {
        c.loading = false; c.retryAt = 0;
        if (c.nearTex) { c.nearTex.dispose(); c.nearTex = null; c.hasNear = false; }
        if (c.baseTex) { c.baseTex.dispose(); c.baseTex = null; }
        apply(c, null);
      }
    },
    // 드론 주변 청크 중 기본 사진이 올라온 비율 (시작 전에 기다리는 용도)
    readiness() {
      const f = getFocus(); let need = 0, have = 0;
      for (const c of chunks) { if (!c.hasLand || Math.hypot(f.x - c.cx, f.z - c.cz) > 12000) continue; need++; if (c.baseTex) have++; }
      return need ? have / need : 1;
    },
    update() {
      if (!prov) return;
      const f = getFocus(); const now = performance.now();
      let nearCount = 0;
      for (const c of chunks) { c.dist = Math.hypot(f.x - c.cx, f.z - c.cz); if (c.hasNear) nearCount++; }
      for (const c of chunks) {
        if (!c.hasLand) continue;
        if (c.hasNear && c.dist > prov.nearRadius * 1.5) { releaseNear(c); nearCount--; }
        if (c.loading || now < c.retryAt) continue;
        if (!c.baseTex) { c.loading = true; queue.push({ c, kind: 'base', g0: gen }); }
        else if (!c.hasNear && c.dist < prov.nearRadius && nearCount < prov.maxNear) {
          c.loading = true; nearCount++; queue.push({ c, kind: 'near', g0: gen });
        }
      }
      pump();
    },
  };
}
