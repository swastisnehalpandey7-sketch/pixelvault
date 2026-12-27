/**
 * Generates a local, optimized `.glb` bust for every character in
 * src/components/characterProfiles.ts -> public/models/characters/<slug>.glb
 *
 * No external CC-BY high-detail model of these copyrighted game characters
 * is downloadable without a Sketchfab OAuth token (and generic low-poly
 * humanoid downloads look worse than a sculpt), so each character is built
 * as a museum-style sculpted bust in Three.js: lathe-turned torso/armor,
 * vertex-sculpted head with face features, tube-strand hair, layered
 * clothing/gear silhouettes, and the character's signature weapon/artifact,
 * all in PBR MeshStandard/Physical materials. The viewer auto-normalises
 * every file to the same height/centre/floor, so dropping a real downloaded
 * `.glb` over a generated one (same filename) upgrades that character with
 * no code change.
 *
 * Run:  npm run models:generate
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { characters } from '../src/components/characterProfiles.ts';

// GLTFExporter uses the browser FileReader to finish binary .glb blobs;
// Node has Blob but no FileReader, so shim the one method it calls.
globalThis.FileReader = class {
  readAsArrayBuffer(blob) {
    blob.arrayBuffer().then((buf) => { this.result = buf; this.onloadend?.(); });
  }
};

const outDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'models', 'characters');
await mkdir(outDir, { recursive: true });

const V = (x, y, z) => new THREE.Vector3(x, y, z);
const UP = V(0, 1, 0);

/* Deterministic per-character random (strand placement, grain). */
function hashSeed(s) { let h = 2166136261; for (const ch of s) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; }
function mulberry32(seed) {
  let a = seed;
  return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/** Scale a #rrggbb colour by a factor (for derived darker/lighter shades). */
function shade(hex, f) {
  const n = parseInt(hex.slice(1), 16);
  const r = Math.min(255, Math.round(((n >> 16) & 255) * f));
  const g = Math.min(255, Math.round(((n >> 8) & 255) * f));
  const b = Math.min(255, Math.round((n & 255) * f));
  return `#${((r << 16) | (g << 8) | b).toString(16).padStart(6, '0')}`;
}

/* ------------------------------- materials ------------------------------ */
const matCache = new Map();
function mat(color, { rough = 0.7, metal = 0.05, clearcoat = 0, flat = false, emissive = null, emissiveIntensity = 1, opacity = 1 } = {}) {
  const key = `${color}|${rough}|${metal}|${clearcoat}|${flat}|${emissive}|${opacity}`;
  if (!matCache.has(key)) {
    const physical = clearcoat > 0;
    const base = {
      color, roughness: rough, metalness: metal, flatShading: flat,
      ...(emissive ? { emissive, emissiveIntensity } : {}),
      ...(opacity < 1 ? { transparent: true, opacity } : {})
    };
    matCache.set(key, physical
      ? new THREE.MeshPhysicalMaterial({ ...base, clearcoat, clearcoatRoughness: 0.35 })
      : new THREE.MeshStandardMaterial(base));
  }
  return matCache.get(key);
}
const steel = (rough = 0.38) => mat('#b9c2c9', { rough, metal: 0.85 });
const darkSteel = () => mat('#3a3e45', { rough: 0.45, metal: 0.8 });
const gunmetal = () => mat('#26282d', { rough: 0.42, metal: 0.75 });
const brass = () => mat('#b08a3e', { rough: 0.35, metal: 0.9 });
const wood = () => mat('#6e4f30', { rough: 0.78 });
const leather = (c = '#5d4226') => mat(c, { rough: 0.62, clearcoat: 0.25 });
const glow = (c, i = 1.8) => mat(c, { rough: 0.35, emissive: c, emissiveIntensity: i });
const skinMat = (c) => mat(c, { rough: 0.55, clearcoat: 0.18 });
const clothMat = (c) => mat(c, { rough: 0.92 });

/* ------------------------------ primitives ------------------------------ */
const sphere = (r, w = 32, h = 24) => new THREE.SphereGeometry(r, w, h);
function add(parent, geo, material, pos = [0, 0, 0], rot = [0, 0, 0], scale = [1, 1, 1]) {
  const m = new THREE.Mesh(geo, material);
  m.position.set(...pos); m.rotation.set(...rot); m.scale.set(...scale);
  parent.add(m);
  return m;
}
const box = (w, h, d) => new THREE.BoxGeometry(w, h, d);
const cyl = (rt, rb, h, s = 24) => new THREE.CylinderGeometry(rt, rb, h, s);

/** Lathe-turned profile (points are [radius, y]) — torsos, hats, stands. */
function lathe(parent, pts, material, { segments = 48, pos = [0, 0, 0], rot = [0, 0, 0], scale = [1, 1, 1], grain = 0 } = {}) {
  const geo = new THREE.LatheGeometry(pts.map(([r, y]) => new THREE.Vector2(r, y)), segments);
  if (grain > 0) roughen(geo, grain);
  return add(parent, geo, material, pos, rot, scale);
}

/** Subtle deterministic surface grain displaced along vertex normals. */
function roughen(geo, amp = 0.003, freq = 26, seed = 7) {
  geo.computeVertexNormals();
  const posA = geo.attributes.position, norA = geo.attributes.normal;
  for (let i = 0; i < posA.count; i++) {
    const x = posA.getX(i), y = posA.getY(i), z = posA.getZ(i);
    const n = Math.sin(x * freq + seed) * Math.sin(y * freq * 1.31 + seed * 2) * Math.sin(z * freq * 0.73);
    posA.setXYZ(i, x + norA.getX(i) * n * amp, y + norA.getY(i) * n * amp, z + norA.getZ(i) * n * amp);
  }
  geo.computeVertexNormals();
  return geo;
}

/** Straight tapered tube between two points (limbs, handles, barrels). */
function tube(parent, a, b, r1, material, { r2 = null, flat = 1 } = {}) {
  const dir = V(0, 0, 0).subVectors(b, a);
  const len = dir.length();
  const m = new THREE.Mesh(new THREE.CylinderGeometry(r2 ?? r1, r1, len, 14), material);
  m.position.copy(a).addScaledVector(dir, 0.5);
  m.quaternion.setFromUnitVectors(UP, dir.clone().normalize());
  if (flat !== 1) m.scale.set(1, 1, flat);
  parent.add(m);
  return m;
}

/** Smooth tube along a curve (hair strands, bow limbs, straps, hoses). */
function tubeCurve(parent, pts, r, material, { segments = 20, flat = 1 } = {}) {
  const curve = new THREE.CatmullRomCurve3(pts);
  const m = new THREE.Mesh(new THREE.TubeGeometry(curve, segments, r, 8), material);
  if (flat !== 1) m.scale.set(1, 1, flat);
  parent.add(m);
  return m;
}

/** Beveled extruded plate (chest armor, buckles, blade blanks). */
function plate(parent, w, h, depth, material, pos, rot = [0, 0, 0], taper = 0.82) {
  const s = new THREE.Shape();
  const tw = (w * taper) / 2, bw = w / 2;
  s.moveTo(-bw, -h / 2); s.lineTo(bw, -h / 2); s.lineTo(tw, h / 2); s.lineTo(-tw, h / 2); s.closePath();
  const geo = new THREE.ExtrudeGeometry(s, { depth, bevelEnabled: true, bevelThickness: 0.012, bevelSize: 0.012, bevelSegments: 2, steps: 1 });
  geo.translate(0, 0, -depth / 2);
  return add(parent, geo, material, pos, rot);
}

/** Sculpted head: tapered jaw, softened brow/crown, slight face flattening. */
function sculptedHeadGeo(seed = 3) {
  const geo = sphere(0.30, 48, 36);
  const p = geo.attributes.position;
  for (let i = 0; i < p.count; i++) {
    let x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    const ny = y / 0.30;
    // Jaw taper below the cheek line, chin kept forward.
    if (ny < -0.08) {
      const t = Math.min(1, (-ny - 0.08) / 0.92);
      const f = 1 - 0.30 * t * t;
      x *= f; z = z * (1 - 0.16 * t) + (z > 0 ? 0.018 * t : 0);
    }
    // Cheek fullness band.
    if (ny > -0.35 && ny < 0.15) x *= 1.05;
    // Gentle brow shelf + forehead curvature.
    if (z > 0.16 && ny > 0.1 && ny < 0.45) z += 0.012;
    if (z > 0.2) z *= 0.97;
    // Back of skull fullness.
    if (z < -0.1) z *= 1.04;
    p.setXYZ(i, x, y, z);
  }
  roughen(geo, 0.0012, 30, seed);
  return geo;
}

/* --------------------------------- bust --------------------------------- */
function buildBust(c) {
  const g = new THREE.Group();
  g.name = c.slug;
  const rnd = mulberry32(hashSeed(c.slug));
  const skin = skinMat(c.skin);
  const isMasked = c.hairStyle === 'mask';
  const outfitM = clothMat(c.outfit);
  const outfitDark = clothMat(shade(c.outfit, 0.72));
  const hairM = mat(c.hairColor, { rough: 0.82, clearcoat: 0.12 });
  const hairM2 = mat(shade(c.hairColor, 1.18), { rough: 0.85 });
  const accent = glow(c.accent);
  const torsoM = c.slug === 'kratos' ? skin : (isMasked ? mat(c.outfit, { rough: 0.5, clearcoat: 0.55 }) : outfitM);

  /* Display stand: turned column on a disc, accent ring at the floor. */
  lathe(g, [[0.001, 0], [0.52, 0], [0.58, 0.03], [0.58, 0.09], [0.34, 0.12], [0.20, 0.22], [0.16, 0.40], [0.20, 0.50], [0.34, 0.56], [0.37, 0.60], [0.001, 0.60]],
    mat('#23252a', { rough: 0.38, metal: 0.55 }));
  add(g, new THREE.TorusGeometry(0.50, 0.016, 10, 56), accent, [0, 0.095, 0], [Math.PI / 2, 0, 0]);

  /* Torso: lathe profile waist->chest->shoulder slope->neck, flattened. */
  lathe(g, [[0.001, 0.62], [0.30, 0.62], [0.40, 0.68], [0.455, 0.86], [0.465, 1.04], [0.435, 1.20], [0.375, 1.34], [0.275, 1.43], [0.165, 1.495], [0.125, 1.56]],
    torsoM, { scale: [1, 1, 0.70], grain: 0.0028 });
  // Chest volume + trapezius.
  const chestM = c.slug === 'kratos' ? skin : torsoM;
  add(g, sphere(0.17, 28, 20), chestM, [-0.17, 1.17, 0.20], [0, 0, 0], [1.15, 0.72, 0.55]);
  add(g, sphere(0.17, 28, 20), chestM, [0.17, 1.17, 0.20], [0, 0, 0], [1.15, 0.72, 0.55]);
  add(g, sphere(0.22, 28, 20), c.slug === 'kratos' ? skin : outfitDark, [0, 1.42, -0.03], [0, 0, 0], [1.55, 0.5, 0.85]);
  add(g, cyl(0.115, 0.14, 0.24, 20), skin, [0, 1.52, 0]); // neck
  // Collar ring.
  add(g, new THREE.TorusGeometry(0.165, 0.042, 12, 32), outfitDark, [0, 1.485, 0.01], [Math.PI / 2 - 0.22, 0, 0], [1, 1, 1]);

  /* Shoulder pauldrons (cap segments) + belt. */
  const pauldronM = c.slug === 'isaac-clarke' ? steel(0.45) : outfitDark;
  for (const s of [-1, 1]) {
    add(g, new THREE.SphereGeometry(0.20, 28, 18, 0, Math.PI * 2, 0, Math.PI * 0.52), pauldronM,
      [s * 0.40, 1.36, 0], [0, 0, -s * 0.45], [1.2, 0.85, 1.05]);
  }
  add(g, new THREE.TorusGeometry(0.455, 0.038, 12, 44), leather('#3c2c1c'), [0, 0.80, 0], [Math.PI / 2, 0, 0], [1, 0.72, 1]);
  add(g, box(0.11, 0.075, 0.03), brass(), [0, 0.80, 0.325]);

  /* Arms: tapered sleeves, forearms, sculpted hands. */
  const shoulderL = V(-0.45, 1.30, 0.02), shoulderR = V(0.45, 1.30, 0.02);
  const elbowL = V(-0.57, 1.00, 0.15), elbowR = V(0.57, 1.00, 0.15);
  const handL = V(-0.40, 0.84, 0.41), handR = V(0.40, 0.84, 0.41);
  const sleeveM = isMasked ? torsoM : outfitM;
  const forearmM = (c.slug === 'isaac-clarke' || c.slug === 'selene-vassos') ? pauldronM : (isMasked ? torsoM : skin);
  tube(g, shoulderL, elbowL, 0.108, sleeveM, { r2: 0.088 });
  tube(g, shoulderR, elbowR, 0.108, sleeveM, { r2: 0.088 });
  tube(g, elbowL, handL, 0.082, forearmM, { r2: 0.064 });
  tube(g, elbowR, handR, 0.082, forearmM, { r2: 0.064 });
  for (const h of [handL, handR]) {
    add(g, sphere(0.082, 20, 16), isMasked ? torsoM : skin, h.toArray(), [0.4, 0, 0], [0.9, 0.75, 1.25]);
    add(g, sphere(0.038, 14, 10), isMasked ? torsoM : skin, [h.x + (h.x < 0 ? 0.055 : -0.055), h.y + 0.01, h.z + 0.05]);
  }

  /* ------------------------------ head/face ----------------------------- */
  const headY = 1.84;
  const head = new THREE.Group();
  head.position.set(0, headY, 0);
  g.add(head);
  const eyeMat = mat('#f2ede4', { rough: 0.22, clearcoat: 0.8 });
  const irisColors = { 'aloy': '#7a5a34', 'cloud-strife': '#3a6ea8', 'miles-morales': '#4a3421', 'jesse-faden': '#5a4632' };
  const irisM = mat(irisColors[c.slug] ?? '#4a3826', { rough: 0.3, clearcoat: 0.6 });

  if (isMasked) {
    add(head, sculptedHeadGeo(5), mat('#a52722', { rough: 0.42, clearcoat: 0.55 }), [0, 0, 0], [0, 0, 0], [0.92, 1.12, 0.98]);
    for (const s of [-1, 1]) {
      add(head, sphere(0.082, 20, 16), mat('#eef3f6', { rough: 0.18, clearcoat: 1 }), [s * 0.125, 0.045, 0.258], [0.25, s * -0.3, s * -0.22], [0.72, 1.3, 0.38]);
    }
    // Webbing: fine dark rings/arcs over the mask.
    const webM = mat('#57120d', { rough: 0.5 });
    for (const y of [-0.14, 0.02, 0.17]) {
      add(head, new THREE.TorusGeometry(0.275, 0.007, 6, 40), webM, [0, y, -0.01], [Math.PI / 2, 0, 0], [0.92, 0.98, 1]);
    }
    for (const ry of [-0.5, 0, 0.5]) {
      add(head, new THREE.TorusGeometry(0.28, 0.007, 6, 40), webM, [0, 0.01, 0], [0, ry, 0], [0.92, 1.08, 0.98]);
    }
  } else if (c.hairStyle === 'helmet' && c.slug === 'isaac-clarke') {
    add(head, sphere(0.345, 36, 26), mat('#8d9399', { rough: 0.38, metal: 0.65, clearcoat: 0.3 }), [0, 0.01, 0], [0, 0, 0], [0.98, 1.1, 1.02]);
    add(head, box(0.33, 0.14, 0.05), mat('#14181e', { rough: 0.25, metal: 0.3 }), [0, 0.02, 0.315], [-0.1, 0, 0]);
    add(head, box(0.26, 0.045, 0.02), glow('#54e0ee'), [0, 0.02, 0.345], [-0.1, 0, 0]);
    add(head, new THREE.TorusGeometry(0.335, 0.022, 8, 36, Math.PI), darkSteel(), [0, 0.05, 0], [0, Math.PI / 2, 0], [1, 1.05, 1]);
    add(head, sphere(0.042), glow('#ffd97a'), [0.28, 0.28, 0.18]);
    add(head, cyl(0.05, 0.065, 0.09, 14), darkSteel(), [-0.3, 0.1, 0.05], [0, 0, Math.PI / 2.3]);
  } else {
    add(head, sculptedHeadGeo(hashSeed(c.slug) % 97), skin, [0, 0, 0], [0, 0, 0], [0.92, 1.12, 0.98]);
    if (c.hairStyle === 'helmet') {
      // Selene clear bubble: physical glass over a sculpted head/hair.
      add(head, sphere(0.315, 36, 26), mat(c.hairColor, { rough: 0.85 }), [0, 0.055, -0.03], [-0.5, 0, 0], [0.95, 1.05, 1]);
      add(head, sphere(0.385, 40, 28), mat('#cfe0ea', { rough: 0.08, metal: 0, clearcoat: 1, opacity: 0.32 }), [0, -0.01, 0]);
      add(head, new THREE.TorusGeometry(0.295, 0.045, 12, 36), mat('#e8e2d4', { rough: 0.45, clearcoat: 0.3 }), [0, -0.24, 0], [Math.PI / 2, 0, 0]);
      add(head, box(0.17, 0.08, 0.11), mat('#e8e2d4', { rough: 0.45, clearcoat: 0.3 }), [0.29, 0.31, 0.1], [0, -0.4, 0]);
    }
    // Eyes: sclera + iris + pupil; brows as curved tubes; nose; lips; ears.
    for (const s of [-1, 1]) {
      add(head, sphere(0.034, 16, 12), eyeMat, [s * 0.108, 0.035, 0.262], [0, 0, 0], [1.15, 0.8, 0.55]);
      add(head, sphere(0.019, 14, 10), irisM, [s * 0.108, 0.035, 0.282], [0, 0, 0], [1, 1, 0.5]);
      add(head, sphere(0.009, 10, 8), mat('#0c0a08', { rough: 0.25 }), [s * 0.108, 0.035, 0.296], [0, 0, 0], [1, 1, 0.5]);
      tubeCurve(head, [V(s * 0.055, 0.115, 0.258), V(s * 0.108, 0.135, 0.272), V(s * 0.162, 0.115, 0.238)], 0.016, hairM, { segments: 10 });
      add(head, sphere(0.068, 16, 12), skin, [s * 0.262, -0.01, 0.005], [0, 0, s * 0.15], [0.38, 0.72, 0.55]);
    }
    add(head, new THREE.ConeGeometry(0.042, 0.16, 14), skin, [0, -0.055, 0.295], [1.95, 0, 0], [1, 1, 0.8]);
    add(head, sphere(0.055, 16, 12), skin, [0, -0.115, 0.262], [0, 0, 0], [1.25, 0.6, 0.7]);
    const lipM = mat('#9c5f52', { rough: 0.5, clearcoat: 0.3 });
    tubeCurve(head, [V(-0.052, -0.185, 0.245), V(0, -0.196, 0.262), V(0.052, -0.185, 0.245)], 0.013, lipM, { segments: 10 });
    add(head, sphere(0.042, 14, 10), lipM, [0, -0.205, 0.242], [0, 0, 0], [1.35, 0.5, 0.6]);
    // Beard where the character wears one.
    const beard = (w, h, color, y = -0.20, z = 0.19) => {
      const bm = mat(color, { rough: 0.95 });
      add(head, new THREE.ConeGeometry(w, h, 20), bm, [0, y - h * 0.28, z], [Math.PI + 0.25, 0, 0], [1, 1, 0.82]);
      tubeCurve(head, [V(-0.07, -0.155, 0.255), V(0, -0.135, 0.275), V(0.07, -0.155, 0.255)], 0.02, bm, { segments: 10 });
    };
    if (c.slug === 'kratos') beard(0.185, 0.40, '#5a4a38', -0.17);
    if (c.slug === 'deacon-st-john') beard(0.14, 0.26, '#3a2a1c', -0.18);
    if (c.slug === 'john-marston') beard(0.13, 0.20, '#332619', -0.19, 0.17);
  }

  /* Hair / headwear (sculpted cap + tube strands / lathe hats). */
  const scalp = (theta, r = 0.318, matOverride = null) =>
    add(head, new THREE.SphereGeometry(r, 36, 24, 0, Math.PI * 2, 0, theta * Math.PI), matOverride ?? hairM,
      [0, 0.045, -0.028], [-0.46, 0, 0], [0.95, 1.12, 1.0]);
  const strands = (count, len, r = 0.018, spread = 1) => {
    for (let i = 0; i < count; i++) {
      const a = ((i + rnd() * 0.6) / count - 0.5) * Math.PI * 1.5 * spread;
      const sx = Math.sin(a) * 0.24, sz = 0.10 - Math.cos(a) * 0.17;
      const pts = [
        V(sx, 0.30 - Math.abs(a) * 0.05, sz - 0.05),
        V(Math.sin(a) * 0.31, 0.22, sz * 0.7 - 0.10),
        V(Math.sin(a) * 0.30 + (rnd() - 0.5) * 0.04, 0.22 - len * 0.55, -0.10 - rnd() * len * 0.4),
        V(Math.sin(a) * 0.27, 0.22 - len, -0.12 - rnd() * len * 0.35)
      ];
      tubeCurve(head, pts, r, i % 3 === 0 ? hairM2 : hairM, { segments: 14 });
    }
  };
  switch (c.hairStyle) {
    case 'short': scalp(0.52); strands(9, 0.20); break;
    case 'buzz': scalp(0.44, 0.308); break;
    case 'spiky': {
      scalp(0.42);
      for (let i = 0; i < 9; i++) {
        const a = (i / 8 - 0.5) * 1.9;
        add(head, new THREE.ConeGeometry(0.062, 0.34, 8), i % 2 ? hairM : hairM2,
          [Math.sin(a) * 0.19, 0.40, -Math.cos(a) * 0.05 + 0.03], [Math.cos(a) * 0.55 - 0.35, 0, -a * 0.6]);
      }
      break;
    }
    case 'bun':
      scalp(0.56); strands(7, 0.16);
      add(head, sphere(0.105, 20, 16), hairM, [0, 0.34, -0.26], [0, 0, 0], [1, 0.9, 1]);
      add(head, new THREE.TorusGeometry(0.09, 0.022, 8, 20), brass(), [0, 0.32, -0.24], [0.9, 0, 0]);
      break;
    case 'long': {
      scalp(0.62); strands(10, 0.52, 0.022);
      for (const s of [-1, 1]) {
        tubeCurve(head, [V(s * 0.27, 0.16, 0.10), V(s * 0.31, -0.12, 0.14), V(s * 0.29, -0.42, 0.10)], 0.042, hairM, { segments: 12 });
      }
      if (c.slug === 'geralt-of-rivia') add(head, sphere(0.07, 16, 12), hairM, [0, 0.36, -0.05]); // topknot
      break;
    }
    case 'bob': {
      add(head, new THREE.SphereGeometry(0.335, 36, 24, 0, Math.PI * 2, 0, Math.PI * 0.70), hairM,
        [0, 0.07, -0.045], [-0.52, 0, 0], [0.97, 1.1, 1.02]);
      for (const s of [-1, 1]) add(head, box(0.085, 0.40, 0.20), hairM, [s * 0.285, -0.16, 0.02], [0, 0, -s * 0.07]);
      // Fringe sweep.
      tubeCurve(head, [V(-0.20, 0.20, 0.20), V(-0.05, 0.26, 0.25), V(0.16, 0.19, 0.20)], 0.035, hairM2, { segments: 12 });
      break;
    }
    case 'cap': {
      add(head, new THREE.SphereGeometry(0.325, 32, 20, 0, Math.PI * 2, 0, Math.PI * 0.5), mat('#3d3a30', { rough: 0.9 }),
        [0, 0.06, -0.02], [-0.35, 0, 0], [0.98, 1.08, 1.02]);
      add(head, cyl(0.30, 0.30, 0.028, 24), mat('#33302a', { rough: 0.9 }), [0, 0.245, 0.10], [0.13, 0, 0], [1, 1, 1.35]);
      break;
    }
    case 'fedora':
    case 'cowboy': {
      const hatM = mat(c.hairStyle === 'cowboy' ? '#6e5638' : '#4a3826', { rough: 0.85, clearcoat: 0.12 });
      const brim = c.hairStyle === 'cowboy' ? 0.47 : 0.40;
      lathe(head, [[0.001, 0.30], [0.17, 0.29], [0.205, 0.24], [0.225, 0.10], [0.235, 0.045], [brim, 0.02], [brim + 0.01, 0.0]],
        hatM, { pos: [0, 0.20, -0.01], rot: [0.05, 0, 0.02], grain: 0.0015 });
      add(head, new THREE.TorusGeometry(0.228, 0.028, 10, 32), mat('#2c2119', { rough: 0.8 }), [0, 0.255, -0.01], [Math.PI / 2 + 0.05, 0, 0.02]);
      if (c.hairStyle === 'cowboy') scalp(0.30);
      break;
    }
    case 'bald': {
      // Kratos war-paint band + scalp sheen.
      add(head, new THREE.TorusGeometry(0.295, 0.030, 10, 36, Math.PI * 1.05), mat('#9c2b20', { rough: 0.55, clearcoat: 0.2 }),
        [0, 0.04, 0], [0, 0, Math.PI * 0.98], [0.92, 1.1, 0.98]);
      break;
    }
    default: break;
  }
  if (c.slug === 'aloy') {
    add(head, box(0.075, 0.05, 0.03), glow('#7ad8f0', 2.2), [0.235, 0.10, 0.20], [0, 0.5, 0.2]);
    for (const s of [-1, 1]) {
      tubeCurve(head, [V(s * 0.29, 0.05, 0.13), V(s * 0.33, -0.25, 0.16), V(s * 0.30, -0.52, 0.12)], 0.038, hairM, { segments: 14 });
      for (let i = 0; i < 3; i++) {
        add(head, sphere(0.032, 12, 10), leather('#6e4f30'), [s * 0.315, -0.18 - i * 0.17, 0.15]);
      }
    }
  }

  /* --------------------- layered clothing / gear ---------------------- */
  const hp = { L: handL, R: handR };
  const chest = (w, h, material, y = 1.08, z = 0.315) => plate(g, w, h, 0.035, material, [0, y, z], [-0.10, 0, 0]);
  const strap = (r, tubeR, material, y = 1.06, rz = 0.55) =>
    add(g, new THREE.TorusGeometry(r, tubeR, 10, 44), material, [0, y, 0.01], [Math.PI / 2, 0, rz], [1, 0.72, 1]);

  switch (c.slug) {
    case 'leon-s-kennedy': {
      add(g, new THREE.TorusGeometry(0.215, 0.088, 14, 36), mat('#d8c8a4', { rough: 1 }), [0, 1.46, 0.04], [Math.PI / 2 - 0.30, 0, 0]);
      chest(0.44, 0.52, mat('#4f3d26', { rough: 0.7, clearcoat: 0.2 }));
      tube(g, V(0, 1.30, 0.345), V(0, 0.86, 0.33), 0.012, steel());
      strap(0.47, 0.026, leather('#33261a'), 1.10, 0.55); // shoulder holster strap
      break;
    }
    case 'jin-sakai': {
      chest(0.46, 0.50, mat('#26332a', { rough: 0.75 }));
      for (const y of [0.94, 1.07, 1.20]) {
        tubeCurve(g, [V(-0.24, y, 0.30), V(0, y - 0.015, 0.345), V(0.24, y, 0.30)], 0.020, mat('#6e2a26', { rough: 0.6, clearcoat: 0.2 }), { segments: 14 });
      }
      break;
    }
    case 'kratos': {
      strap(0.48, 0.045, leather('#4a3421'), 1.08, 0.6);
      add(g, new THREE.TorusGeometry(0.20, 0.075, 12, 28, Math.PI * 1.1), mat('#8a7355', { rough: 1 }), [-0.40, 1.38, -0.02], [0.4, 0, 2.4]);
      tube(g, V(-0.18, 1.24, 0.30), V(-0.26, 1.02, 0.29), 0.020, mat('#9c2b20', { rough: 0.55 }));
      tube(g, V(-0.26, 1.02, 0.29), V(-0.20, 0.88, 0.28), 0.018, mat('#9c2b20', { rough: 0.55 }));
      break;
    }
    case 'aloy': {
      lathe(g, [[0.40, 0], [0.47, 0.10], [0.42, 0.24], [0.38, 0.30]], clothMat('#5d4a34'), { pos: [0, 0.66, 0], scale: [1, 1, 0.74], grain: 0.004 });
      tube(g, hp.L, V(-0.42, 1.02, -0.30), 0.045, leather('#5d4226')); // quiver
      for (let i = 0; i < 3; i++) {
        tube(g, V(-0.46 + i * 0.045, 1.05, -0.32), V(-0.52 + i * 0.05, 1.42, -0.38), 0.011, wood());
        add(g, new THREE.ConeGeometry(0.022, 0.06, 8), steel(), [-0.52 + i * 0.05, 1.45, -0.38], [0.3, 0, 0.15]);
      }
      break;
    }
    case 'miles-morales': {
      chest(0.42, 0.48, mat('#1c1c20', { rough: 0.45, clearcoat: 0.55 }));
      add(g, sphere(0.075, 16, 12), mat('#c02722', { rough: 0.4, clearcoat: 0.5 }), [0, 1.16, 0.345], [0, 0, 0], [1, 1.4, 0.35]);
      for (let i = 0; i < 4; i++) for (const s of [-1, 1]) {
        const a = (i - 1.5) * 0.5;
        tube(g, V(s * 0.04, 1.22, 0.34), V(s * (0.15 + Math.abs(a) * 0.07), 1.16 + a * 0.13, 0.32), 0.011, mat('#c02722', { rough: 0.4, clearcoat: 0.5 }));
      }
      for (const y of [0.94, 1.38]) {
        add(g, new THREE.TorusGeometry(0.455, 0.008, 6, 44), mat('#3d3d42', { rough: 0.5 }), [0, y, 0.005], [Math.PI / 2, 0, 0], [1, 0.72, 1]);
      }
      break;
    }
    case 'jesse-faden': {
      chest(0.40, 0.50, mat('#262422', { rough: 0.8 }));
      plate(g, 0.20, 0.34, 0.02, mat('#ddd6c8', { rough: 0.85 }), [0, 1.12, 0.34], [-0.10, 0, 0], 0.45);
      add(g, box(0.05, 0.30, 0.015), mat('#7a1f18', { rough: 0.7 }), [0, 1.10, 0.365], [-0.10, 0, 0]);
      break;
    }
    case 'isaac-clarke': {
      chest(0.48, 0.54, mat('#6d6250', { rough: 0.5, metal: 0.45, clearcoat: 0.2 }));
      add(g, cyl(0.105, 0.105, 0.045, 24), glow('#54e0ee', 2.0), [0, 1.12, 0.34], [Math.PI / 2 - 0.1, 0, 0]);
      for (const s of [-1, 1]) for (let i = 0; i < 3; i++) {
        add(g, box(0.05, 0.018, 0.02), gunmetal(), [s * 0.17, 0.96 + i * 0.07, 0.335]);
      }
      break;
    }
    case 'deacon-st-john': {
      chest(0.44, 0.50, mat('#46503c', { rough: 0.85 }));
      tubeCurve(g, [V(-0.20, 1.28, 0.30), V(0, 1.10, 0.35), V(0.20, 1.28, 0.30)], 0.016, mat('#2e2a22', { rough: 0.8 }), { segments: 12 });
      break;
    }
    case 'sam-porter-bridges': {
      chest(0.42, 0.48, mat('#3d4a5a', { rough: 0.7, clearcoat: 0.15 }));
      add(g, cyl(0.065, 0.065, 0.025, 24), mat('#ddd6c8', { rough: 0.5 }), [-0.16, 1.24, 0.33], [Math.PI / 2 - 0.1, 0, 0]);
      // Baby pod on the chest: clear capsule, soft glow inside.
      add(g, sphere(0.085, 20, 16), mat('#cfe0ea', { rough: 0.1, clearcoat: 1, opacity: 0.35 }), [0.17, 1.04, 0.33], [0, 0, 0], [0.9, 1.15, 0.65]);
      add(g, sphere(0.045, 16, 12), glow('#ffe2a8', 1.2), [0.17, 1.05, 0.335]);
      add(g, new THREE.TorusGeometry(0.085, 0.018, 8, 24), brass(), [0.17, 1.04, 0.35], [0.15, 0, 0], [0.9, 1.15, 1]);
      break;
    }
    case 'cal-kestis': {
      chest(0.42, 0.52, mat('#8a7a5c', { rough: 0.85 }));
      plate(g, 0.24, 0.44, 0.025, mat('#a8906a', { rough: 0.85 }), [0, 1.06, 0.335], [-0.10, 0, 0], 0.7);
      break;
    }
    case 'cloud-strife': {
      strap(0.48, 0.032, leather('#2c2119'), 1.08, 0.5);
      add(g, sphere(0.26, 28, 20), steel(0.32), [-0.43, 1.40, 0.02], [0, 0, 0.35], [1.15, 0.8, 1.05]);
      for (let i = 0; i < 3; i++) add(g, sphere(0.028, 12, 10), darkSteel(), [-0.55 + i * 0.09, 1.50, 0.10]);
      break;
    }
    case 'john-marston': {
      plate(g, 0.20, 0.46, 0.03, leather('#5d4226'), [-0.14, 1.09, 0.315], [-0.10, 0.12, 0]);
      plate(g, 0.20, 0.46, 0.03, leather('#5d4226'), [0.14, 1.09, 0.315], [-0.10, -0.12, 0]);
      add(g, new THREE.TorusGeometry(0.16, 0.045, 10, 28), mat('#8a2f26', { rough: 0.85 }), [0, 1.47, 0.05], [Math.PI / 2 - 0.25, 0, 0]);
      // Bandolier cartridges around the front arc.
      for (let i = 0; i < 8; i++) {
        const a = (i / 7 - 0.5) * 1.7 + 0.55;
        add(g, cyl(0.016, 0.016, 0.055, 10), brass(), [Math.sin(a) * 0.44, 1.08 + Math.cos(a) * 0.10, Math.cos(a) * 0.32], [Math.PI / 2.6, 0, -a]);
      }
      strap(0.48, 0.032, leather('#4a3421'), 1.08, 0.55);
      break;
    }
    case 'geralt-of-rivia': {
      chest(0.44, 0.50, mat('#232327', { rough: 0.6, clearcoat: 0.2 }));
      add(g, new THREE.TorusGeometry(0.20, 0.016, 8, 28), steel(), [0, 1.34, 0.20], [Math.PI / 2 - 0.55, 0, 0]);
      add(g, sphere(0.052, 16, 12), steel(0.3), [0, 1.17, 0.33], [0, 0, 0], [0.9, 1.25, 0.55]);
      add(g, new THREE.ConeGeometry(0.032, 0.09, 10), steel(0.3), [0, 1.15, 0.37], [Math.PI / 2.2, 0, 0]);
      for (const s of [-1, 1]) add(g, new THREE.ConeGeometry(0.022, 0.07, 8), steel(0.3), [s * 0.045, 1.23, 0.32], [0, 0, -s * 0.4]);
      break;
    }
    case 'indiana-jones': {
      chest(0.44, 0.50, mat('#5e4630', { rough: 0.62, clearcoat: 0.25 }));
      plate(g, 0.18, 0.36, 0.02, mat('#b8a888', { rough: 0.85 }), [0, 1.13, 0.34], [-0.10, 0, 0], 0.6);
      strap(0.48, 0.030, leather('#3c2c1c'), 1.09, 0.6);
      plate(g, 0.24, 0.20, 0.09, leather('#7a5c38'), [-0.44, 0.72, 0.24], [0.15, 0.35, 0.1], 0.9); // satchel
      break;
    }
    case 'colt-vahn': {
      chest(0.42, 0.48, mat('#4a3a58', { rough: 0.75 }));
      plate(g, 0.20, 0.36, 0.02, mat('#2e6d6d', { rough: 0.8 }), [0, 1.10, 0.34], [-0.10, 0, 0], 0.55);
      // Headphones + mic.
      add(head, new THREE.TorusGeometry(0.30, 0.022, 8, 28, Math.PI), gunmetal(), [0, 0.06, 0], [0, 0, 0], [0.95, 1.1, 1]);
      for (const s of [-1, 1]) add(head, cyl(0.055, 0.055, 0.045, 16), gunmetal(), [s * 0.285, 0.02, 0], [0, 0, Math.PI / 2]);
      tubeCurve(head, [V(0.27, -0.04, 0.08), V(0.20, -0.16, 0.18), V(0.08, -0.20, 0.22)], 0.011, gunmetal(), { segments: 10 });
      break;
    }
    case 'selene-vassos': {
      chest(0.44, 0.50, mat('#cfc6b0', { rough: 0.55, clearcoat: 0.3 }));
      add(g, box(0.20, 0.13, 0.04), mat('#8d8474', { rough: 0.5, metal: 0.3 }), [0, 1.16, 0.335], [-0.1, 0, 0]);
      for (let i = 0; i < 3; i++) add(g, sphere(0.016, 10, 8), glow(['#54e0a8', '#ffd97a', '#ff6a8a'][i], 1.6), [-0.05 + i * 0.05, 1.18, 0.36]);
      break;
    }
    default: break;
  }

  /* ------------------------ signature weapons ------------------------- */
  switch (c.prop) {
    case 'handgun': {
      add(g, box(0.055, 0.075, 0.26), gunmetal(), [0.46, 0.90, 0.56], [0.35, 0, 0]);
      add(g, box(0.045, 0.05, 0.06), darkSteel(), [0.44, 0.81, 0.47], [0.5, 0, 0]);
      add(g, box(0.02, 0.03, 0.02), steel(), [0.46, 0.95, 0.67]);
      break;
    }
    case 'katana': {
      tubeCurve(g, [V(-0.50, 0.68, 0.54), V(-0.10, 0.98, 0.44), V(0.36, 1.24, 0.38)], 0.024, steel(0.28), { segments: 16, flat: 0.38 });
      tube(g, V(-0.56, 0.63, 0.54), V(-0.44, 0.73, 0.50), 0.027, mat('#241d18', { rough: 0.8 }));
      add(g, cyl(0.052, 0.052, 0.018, 18), brass(), [-0.44, 0.73, 0.50], [0.6, 0, 0.75]);
      add(g, sphere(0.105, 20, 16), mat('#e8e2d4', { rough: 0.45, clearcoat: 0.3 }), [0.36, 0.66, 0.30], [0.4, 0, 0], [1, 1.05, 0.55]);
      for (const s of [-1, 1]) add(g, new THREE.ConeGeometry(0.028, 0.13, 10), brass(), [0.36 + s * 0.09, 0.76, 0.30], [0, 0, -s * 0.5]);
      break;
    }
    case 'axe': {
      tube(g, hp.R, V(0.58, 1.52, 0.40), 0.032, wood(), { r2: 0.028 });
      const headShape = new THREE.Shape();
      headShape.moveTo(-0.05, -0.16); headShape.lineTo(0.10, -0.13); headShape.lineTo(0.16, 0.10); headShape.lineTo(0.02, 0.20); headShape.lineTo(-0.06, 0.08); headShape.closePath();
      const axeGeo = new THREE.ExtrudeGeometry(headShape, { depth: 0.045, bevelEnabled: true, bevelThickness: 0.008, bevelSize: 0.008, bevelSegments: 1 });
      add(g, axeGeo, steel(0.3), [0.58, 1.52, 0.38], [0, 0.5, -0.5]);
      add(g, box(0.02, 0.30, 0.10), glow('#9fe4f5', 1.4), [0.66, 1.60, 0.40], [0, 0.5, -0.5]);
      break;
    }
    case 'bow': {
      tubeCurve(g, [V(-0.62, 1.52, 0.46), V(-0.74, 1.18, 0.52), V(-0.62, 0.84, 0.46)], 0.027, wood(), { segments: 24 });
      tube(g, V(-0.62, 1.52, 0.46), V(-0.30, 1.16, 0.72), 0.008, mat('#d8d2c4', { rough: 0.6 }));
      tube(g, V(-0.62, 0.84, 0.46), V(-0.30, 1.16, 0.72), 0.008, mat('#d8d2c4', { rough: 0.6 }));
      tube(g, V(-0.30, 1.16, 0.55), V(-0.27, 1.16, 0.98), 0.013, wood());
      add(g, new THREE.ConeGeometry(0.022, 0.07, 10), steel(), [-0.27, 1.16, 1.0], [Math.PI / 2, 0, 0]);
      break;
    }
    case 'venom': {
      for (const h of [hp.L, hp.R]) {
        add(g, sphere(0.105, 20, 16), glow('#ffd94a', 2.0), h.toArray());
        add(g, new THREE.TorusGeometry(0.155, 0.024, 8, 24), glow('#ffd94a', 1.5), [h.x, h.y + 0.02, h.z + 0.05], [0.4, 0.3, 0]);
        for (let i = 0; i < 3; i++) {
          add(g, sphere(0.022, 10, 8), glow('#ffe89a', 2.2), [h.x + (rnd() - 0.5) * 0.16, h.y + (rnd() - 0.5) * 0.16, h.z + 0.08 + rnd() * 0.06]);
        }
      }
      break;
    }
    case 'telekinesis': {
      const rock = mat('#7a766e', { rough: 0.95, flat: true });
      const spots = [[0.62, 1.52, 0.45], [0.80, 1.18, 0.28], [0.56, 0.98, 0.62], [-0.72, 1.38, 0.34], [-0.64, 1.08, 0.50], [0.30, 1.62, 0.30]];
      spots.forEach((p, i) => add(g, new THREE.DodecahedronGeometry(0.065 + (i % 3) * 0.028), i === 0 ? glow('#e85a3c', 1.6) : rock, p, [i * 1.1, i * 0.7, i * 0.4]));
      add(g, box(0.05, 0.07, 0.20), gunmetal(), [0.42, 0.86, 0.50], [0.15, 0, 0.15]);
      break;
    }
    case 'rig': {
      plate(g, 0.52, 0.62, 0.22, mat('#5c5648', { rough: 0.6, metal: 0.35 }), [0, 1.08, -0.44], [0.06, 0, 0], 0.92);
      for (const s of [-1, 1]) {
        lathe(g, [[0.075, 0], [0.085, 0.08], [0.085, 0.42], [0.06, 0.52], [0.001, 0.55]], steel(0.45), { pos: [s * 0.16, 0.88, -0.60] });
      }
      tubeCurve(g, [V(0.24, 1.30, -0.40), V(0.40, 1.15, -0.10), V(0.30, 1.02, 0.22)], 0.022, gunmetal(), { segments: 16 });
      break;
    }
    case 'rifle': {
      tube(g, V(-0.38, 0.58, -0.34), V(0.30, 1.42, -0.38), 0.030, gunmetal(), { r2: 0.024 });
      add(g, box(0.07, 0.20, 0.07), wood(), [-0.40, 0.62, -0.34], [0, 0, 0.72]);
      add(g, box(0.045, 0.13, 0.045), darkSteel(), [0.02, 1.02, -0.40], [0, 0, -0.72]);
      tube(g, V(0.14, 1.26, -0.38), V(0.24, 1.40, -0.40), 0.038, mat('#1e1e22', { rough: 0.35, metal: 0.4 }));
      break;
    }
    case 'backpack': {
      plate(g, 0.56, 0.44, 0.24, mat('#4a5a48', { rough: 0.8 }), [0, 0.92, -0.48], [0.05, 0, 0], 0.95);
      plate(g, 0.50, 0.30, 0.20, mat('#6d7a52', { rough: 0.8 }), [0, 1.28, -0.48], [0.05, 0, 0], 0.95);
      for (const s of [-1, 1]) tube(g, V(s * 0.17, 1.20, -0.62), V(s * 0.17, 1.52, -0.62), 0.062, mat('#8a8f7d', { rough: 0.6, metal: 0.3 }));
      tube(g, V(0.50, 1.28, 0.08), V(0.64, 1.74, 0.20), 0.018, steel());
      add(g, new THREE.ConeGeometry(0.075, 0.10, 18), steel(), [0.65, 1.76, 0.20], [2.4, 0, -0.4]);
      add(g, sphere(0.045), glow('#7ad8f0', 2.0), [0.66, 1.78, 0.20]);
      add(g, new THREE.TorusGeometry(0.10, 0.018, 8, 20), accent, [0.66, 1.78, 0.20], [0.6, 0.4, 0]);
      break;
    }
    case 'lightsaber': {
      tube(g, hp.R, V(0.47, 1.08, 0.47), 0.032, steel(0.35), { r2: 0.026 });
      for (let i = 0; i < 3; i++) add(g, new THREE.TorusGeometry(0.034, 0.008, 8, 18), darkSteel(), [0.465 + i * 0.004, 0.90 + i * 0.05, 0.455 + i * 0.01], [0.25, 0, -0.1]);
      tube(g, V(0.47, 1.08, 0.47), V(0.52, 1.98, 0.50), 0.026, glow('#6db9ff', 2.4));
      add(g, sphere(0.028, 12, 10), glow('#bfe2ff', 2.4), [0.52, 1.98, 0.50]);
      // BD-1 on the left shoulder.
      add(g, sphere(0.115, 22, 18), mat('#e0dcd2', { rough: 0.45, clearcoat: 0.3 }), [-0.44, 1.56, 0.06], [0, 0, 0], [1.05, 1.2, 0.9]);
      add(g, sphere(0.085, 20, 16), mat('#e8e4da', { rough: 0.4, clearcoat: 0.3 }), [-0.43, 1.76, 0.13]);
      add(g, cyl(0.048, 0.048, 0.035, 18), mat('#14181e', { rough: 0.15, clearcoat: 0.8 }), [-0.43, 1.76, 0.205], [Math.PI / 2, 0, 0]);
      add(g, sphere(0.018, 10, 8), glow('#bfe2ff', 1.2), [-0.43, 1.76, 0.225]);
      add(g, box(0.13, 0.05, 0.17), mat('#e07a28', { rough: 0.55, clearcoat: 0.2 }), [-0.44, 1.63, 0.05]);
      tube(g, V(-0.43, 1.82, 0.10), V(-0.40, 1.96, 0.08), 0.009, steel());
      add(g, sphere(0.018, 10, 8), glow('#6db9ff', 1.6), [-0.40, 1.97, 0.08]);
      tube(g, V(-0.50, 1.48, 0.10), V(-0.54, 1.38, 0.14), 0.016, darkSteel());
      tube(g, V(-0.38, 1.48, 0.10), V(-0.34, 1.38, 0.14), 0.016, darkSteel());
      break;
    }
    case 'buster-sword': {
      const bladeShape = new THREE.Shape();
      bladeShape.moveTo(-0.17, -0.62); bladeShape.lineTo(0.17, -0.62); bladeShape.lineTo(0.17, 0.48);
      bladeShape.lineTo(0.02, 0.66); bladeShape.lineTo(-0.17, 0.52); bladeShape.closePath();
      const bladeGeo = new THREE.ExtrudeGeometry(bladeShape, { depth: 0.032, bevelEnabled: true, bevelThickness: 0.006, bevelSize: 0.006, bevelSegments: 1 });
      add(g, bladeGeo, mat('#aebac2', { rough: 0.32, metal: 0.85 }), [0.46, 1.66, -0.38], [0, 0.25, -0.42]);
      tube(g, V(0.20, 1.22, -0.32), V(0.08, 1.02, -0.28), 0.034, mat('#4a3423', { rough: 0.8 }));
      for (const p of [[0.42, 1.44, -0.30], [0.54, 1.30, -0.31]]) add(g, sphere(0.034, 12, 10), glow('#58d888', 1.6), p);
      break;
    }
    case 'revolver': {
      tube(g, hp.R, V(0.48, 0.72, 0.64), 0.034, darkSteel());
      add(g, cyl(0.052, 0.052, 0.085, 16), steel(0.35), [0.50, 0.80, 0.58], [Math.PI / 2.4, 0, 0]);
      add(g, box(0.05, 0.07, 0.24), steel(0.35), [0.51, 0.80, 0.70], [0.3, 0, 0]);
      plate(g, 0.05, 0.13, 0.06, wood(), [0.47, 0.72, 0.52], [0.5, 0, 0], 0.8);
      break;
    }
    case 'witcher-swords': {
      for (const s of [-1, 1]) {
        tube(g, V(s * 0.20, 1.66, -0.32), V(s * 0.30, 1.20, -0.42), 0.026, steel(0.35), { r2: 0.020, flat: 0.45 });
        tube(g, V(s * 0.18, 1.66, -0.32), V(s * 0.15, 1.84, -0.28), 0.026, mat('#2c2119', { rough: 0.8 }));
        add(g, box(0.11, 0.025, 0.04), brass(), [s * 0.185, 1.68, -0.31], [0, 0, s * 0.15]);
        add(g, sphere(0.042), s < 0 ? glow('#c8d4e0', 1.2) : brass(), [s * 0.15, 1.86, -0.28]);
      }
      break;
    }
    case 'whip': {
      for (let i = 0; i < 3; i++) {
        add(g, new THREE.TorusGeometry(0.155 - i * 0.028, 0.030, 10, 28), mat('#7a5a34', { rough: 0.8 }),
          [-0.47, 0.80 - i * 0.045, 0.30 + i * 0.015], [0.25, 0.3, 0]);
      }
      tube(g, hp.R, V(0.48, 0.72, 0.60), 0.022, wood());
      tubeCurve(g, [V(0.48, 0.72, 0.60), V(0.56, 0.62, 0.74), V(0.50, 0.54, 0.84)], 0.014, leather('#7a5c38'), { segments: 12 });
      break;
    }
    case 'machete': {
      tube(g, hp.R, V(0.50, 0.74, 0.56), 0.040, mat('#3a2c3a', { rough: 0.7 }));
      const mShape = new THREE.Shape();
      mShape.moveTo(-0.035, 0); mShape.lineTo(0.035, 0); mShape.lineTo(0.045, 0.30); mShape.lineTo(0.0, 0.42); mShape.lineTo(-0.04, 0.28); mShape.closePath();
      const mGeo = new THREE.ExtrudeGeometry(mShape, { depth: 0.014, bevelEnabled: true, bevelThickness: 0.004, bevelSize: 0.004, bevelSegments: 1 });
      add(g, mGeo, steel(0.3), [0.50, 0.74, 0.56], [1.15, 0, -0.25]);
      add(g, new THREE.TorusGeometry(0.47, 0.016, 8, 44), glow('#b45ce8', 1.6), [0, 1.18, -0.20], [0.12, 0, 0], [1, 1.12, 1]);
      break;
    }
    case 'energy-pistol': {
      add(g, box(0.06, 0.08, 0.24), mat('#e8e2d4', { rough: 0.4, clearcoat: 0.4 }), [0.46, 0.84, 0.58], [0.2, 0, 0]);
      add(g, box(0.045, 0.11, 0.06), mat('#8d8474', { rough: 0.5, metal: 0.3 }), [0.44, 0.74, 0.48], [0.45, 0, 0]);
      add(g, sphere(0.038, 14, 10), glow('#ff6a8a', 2.2), [0.46, 0.86, 0.60]);
      for (const s of [-1, 1]) add(g, box(0.015, 0.07, 0.12), mat('#8d8474', { rough: 0.5, metal: 0.3 }), [0.46 + s * 0.045, 0.90, 0.58]);
      break;
    }
    default: break;
  }
  return g;
}

const exporter = new GLTFExporter();
for (const c of characters) {
  const scene = buildBust(c);
  const result = await exporter.parseAsync(scene, { binary: true });
  const file = path.join(outDir, `${c.slug}.glb`);
  await writeFile(file, Buffer.from(result));
  console.log(`${c.slug}.glb  ${(result.byteLength / 1024).toFixed(1)} KiB`);
}
console.log(`Wrote ${characters.length} models to ${outDir}`);
