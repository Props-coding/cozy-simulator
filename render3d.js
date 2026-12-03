// The 3D view (three.js), added in build 0.90.
//
// The house is still drawn by the same hand-made drawings as before (the
// furniture, characters, walls and floors in render*.js). What changes is
// how they are put on screen: instead of one flat picture, each object is
// painted once onto its own little card, and the cards are stood upright
// in a real 3D scene, seen through a tilted camera. So the floor recedes
// into the distance, things further back look a little smaller, tall
// objects really stand up, and the whole house looks like a miniature
// diorama. On top of that come soft glowing lights (bloom), a gentle
// focus blur at the top and bottom of the view (the "tilt-shift" look of
// a model village), floating dust indoors and fireflies outside at night.
//
// How an object's card is shaped: in the flat drawings, an object's front
// face is drawn upward from where it touches the floor, and its top is
// drawn above that. So each card is bent like an L: the front part stands
// straight up, and the part showing the top lies flat at the object's
// height. Whatever is drawn below the touching point (soft shadows, rugs)
// lies flat on the floor.
//
// If the computer can't do 3D (no WebGL), or a friend turns it off in the
// settings, the house is drawn exactly as before (drawScene in
// render-scene.js). Settings live in config.js under `view3d`.
import * as THREE from "three";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/addons/postprocessing/UnrealBloomPass.js";
import { ShaderPass } from "three/addons/postprocessing/ShaderPass.js";

const SETTINGS = () => CONFIG.view3d ?? {};
const PREF_KEY = "porchlight.view3d"; // this computer's choice ("on" or "off")
const PAGE = 2048; // the size of each sheet of cards (pixels)

// --- On or off ---
let broken = false; // the 3D view failed on this computer: stay classic
export function view3dWanted() {
  if (SETTINGS().on === false) return false;
  try {
    const pref = localStorage.getItem(PREF_KEY);
    if (pref) return pref === "on";
  } catch {
    // (private window: just use the default)
  }
  return true;
}
export function setView3dWanted(on) {
  try {
    localStorage.setItem(PREF_KEY, on ? "on" : "off");
  } catch {
    // (private window: it lasts until the page closes)
  }
}
export function view3dActive() {
  return !broken && !!renderer && view3dWanted();
}

// --- The 3D stage ---
let renderer = null, scene = null, composer = null;
let eye = null; // the 3D camera (the flat view's is `camera`, in render.js)
let bloomPass = null, blurPassH = null, blurPassV = null, finishPass = null;
let pitch = 0, depthStretch = 1, heightStretch = 1; // see placeCamera
let maxTexture = 4096;

// Turn the 3D stage on (once). Returns false when this computer can't.
function start() {
  if (renderer || broken) return !!renderer;
  try {
    const glCanvas = document.createElement("canvas");
    const test = glCanvas.getContext("webgl2", { antialias: false, alpha: false, powerPreference: "high-performance" });
    if (!test) throw new Error("no WebGL2");
    renderer = new THREE.WebGLRenderer({ canvas: glCanvas, context: test, antialias: false, alpha: false });
  } catch (err) {
    console.warn("The 3D view isn't available on this computer, so the house is drawn flat.", err);
    broken = true;
    return false;
  }
  // The drawings' colors are used exactly as painted (no color conversion),
  // so the 3D house has the same colors as the flat one.
  THREE.ColorManagement.enabled = false;
  renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
  renderer.toneMapping = THREE.NoToneMapping;
  renderer.setPixelRatio(1);
  renderer.setClearColor(0x1b1510, 1);
  renderer.domElement.addEventListener("webglcontextlost", (e) => {
    e.preventDefault();
    broken = true; // (back to the flat house for the rest of the visit)
  });
  maxTexture = Math.min(16384, renderer.capabilities.maxTextureSize);

  scene = new THREE.Scene();
  eye = new THREE.PerspectiveCamera(26, 1.5, 10, 20000);

  composer = new EffectComposer(renderer, new THREE.WebGLRenderTarget(16, 16, { type: THREE.HalfFloatType }));
  composer.addPass(new RenderPass(scene, eye));
  bloomPass = new UnrealBloomPass(new THREE.Vector2(16, 16), 0.4, 0.6, 0.72);
  // Only bright, colorful things glow (lamps, fire, neon, fireflies), not
  // everything that's merely light: snow and white walls stay crisp.
  bloomPass.materialHighPassFilter.fragmentShader = `
    uniform sampler2D tDiffuse; uniform float luminosityThreshold, smoothWidth;
    varying vec2 vUv;
    void main() {
      vec4 t = texture2D(tDiffuse, vUv);
      float hi = max(t.r, max(t.g, t.b)), lo = min(t.r, min(t.g, t.b));
      float glow = smoothstep(luminosityThreshold, luminosityThreshold + smoothWidth, hi) * smoothstep(0.14, 0.4, hi - lo);
      gl_FragColor = vec4(t.rgb * glow, 1.0);
    }`;
  bloomPass.highPassUniforms.smoothWidth.value = 0.12;
  composer.addPass(bloomPass);
  blurPassH = new ShaderPass(TILT_SHIFT);
  blurPassV = new ShaderPass(TILT_SHIFT);
  composer.addPass(blurPassH);
  composer.addPass(blurPassV);
  finishPass = new ShaderPass(FINISH);
  composer.addPass(finishPass);

  makeFloorPlane();
  makeLayers();
  makeMotes();
  return true;
}

// The miniature-village focus: sharp across the middle, softly blurred
// toward the top and bottom edges (run twice: across, then up and down).
const TILT_SHIFT = {
  uniforms: { tDiffuse: { value: null }, step: { value: new THREE.Vector2(0, 0) }, focus: { value: 0.5 }, band: { value: 0.28 }, amount: { value: 1 } },
  vertexShader: "varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
  fragmentShader: `
    uniform sampler2D tDiffuse; uniform vec2 step; uniform float focus, band, amount;
    varying vec2 vUv;
    void main() {
      float d = clamp((abs(vUv.y - focus) - band) * 3.0, 0.0, 1.0) * amount;
      if (d <= 0.001) { gl_FragColor = texture2D(tDiffuse, vUv); return; }
      vec4 sum = vec4(0.0); float total = 0.0;
      for (int i = -4; i <= 4; i++) {
        float w = 1.0 - abs(float(i)) / 5.0;
        sum += texture2D(tDiffuse, vUv + step * float(i) * d) * w;
        total += w;
      }
      gl_FragColor = sum / total;
    }`,
};

// The last touch: a soft darkening toward the corners (vignette), a little
// warmth and a touch more contrast and color.
const FINISH = {
  uniforms: { tDiffuse: { value: null }, aspect: { value: 1.5 }, vignette: { value: 0.32 }, warmth: { value: 0.04 }, punch: { value: 0.08 } },
  vertexShader: "varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
  fragmentShader: `
    uniform sampler2D tDiffuse; uniform float aspect, vignette, warmth, punch;
    varying vec2 vUv;
    void main() {
      vec3 c = texture2D(tDiffuse, vUv).rgb;
      float grey = dot(c, vec3(0.299, 0.587, 0.114));
      c = mix(vec3(grey), c, 1.0 + punch);                 // a little more color
      c = (c - 0.5) * (1.0 + punch * 0.6) + 0.5;          // a little more contrast
      c += vec3(warmth, warmth * 0.45, -warmth * 0.6) * (1.0 - grey); // warm shadows
      vec2 p = (vUv - 0.5) * vec2(aspect, 1.0);
      c *= 1.0 - vignette * smoothstep(0.35, 1.05, length(p));
      gl_FragColor = vec4(clamp(c, 0.0, 1.0), 1.0);
    }`,
};

// --- Where things go ---
// A spot in the flat drawings (x, y in the house's own pixels) becomes a
// spot in 3D: x stays x, y becomes the distance into the scene (z), and a
// card's height above the floor becomes 3D height. The two "stretch"
// numbers undo the camera's tilt, so at the middle of the view everything
// is exactly the size it was drawn.
const floorPoint = (x, y) => new THREE.Vector3(x, 0, y * depthStretch);

let view = { left: 0, top: 0, right: 1, bottom: 1 }; // the flat view this frame
let region = { left: 0, top: 0, right: 1, bottom: 1 }; // the floor the camera can see
function placeCamera(width, height) {
  const s = SETTINGS();
  pitch = ((s.pitch ?? 60) * Math.PI) / 180;
  depthStretch = 1 / Math.sin(pitch);
  heightStretch = 1 / Math.cos(pitch);
  const fov = s.fov ?? 28;
  const w = view.right - view.left, h = view.bottom - view.top;
  eye.fov = fov;
  eye.aspect = w / h;
  // How far away the camera stands: the same as the flat view's size. It
  // only changes with the view's size (never while you walk), so the view
  // doesn't breathe in and out.
  const key = `${w.toFixed(1)}|${h.toFixed(1)}|${fov}|${pitch}|${houseVersion}/${viewFloor}`;
  if (fit.key !== key) fit = { key, ...fitCamera(w, h, fov) };
  // Where it looks: the flat camera's own smooth follow (render.js), kept
  // inside the map so its edges stay out of sight, then eased a little more
  // so it glides.
  const world = houseBounds();
  let cx = (view.left + view.right) / 2, cy = (view.top + view.bottom) / 2;
  if (!mapView && camera.x !== null && (fit.wide || fit.tall)) {
    cx = camera.x;
    cy = camera.y;
  }
  const keep = (v, lo, hi) => (lo > hi ? (lo + hi) / 2 : Math.max(lo, Math.min(hi, v)));
  if (fit.wide) cx = keep(cx, world.left + fit.left, world.right - fit.right);
  if (fit.tall) cy = keep(cy, world.top + fit.top, world.bottom - fit.bottom);
  const now = performance.now();
  const dt = Math.min(0.1, (now - glide.at) / 1000);
  glide.at = now;
  if (glide.floor !== viewFloor || glide.x === null || Math.hypot(cx - glide.x, cy - glide.y) > 400) Object.assign(glide, { x: cx, y: cy, floor: viewFloor });
  else {
    const k = 1 - Math.exp(-dt * 14); // (the same glide at any frame rate)
    glide.x += (cx - glide.x) * k;
    glide.y += (cy - glide.y) * k;
  }
  aimAt(glide.x, glide.y, fit.distance);
  // The flat drawings on top (names, signs) line up with this view.
  view = { left: glide.x - w / 2, right: glide.x + w / 2, top: glide.y - h / 2, bottom: glide.y + h / 2 };
  // The patch of floor in view (wider at the back, like any perspective).
  const xs = [], ys = [];
  for (const [nx, ny] of [[-1, -1], [1, -1], [-1, 1], [1, 1], [0, 1], [0, -1]]) {
    const hit = floorUnder(nx, ny);
    if (!hit) continue;
    xs.push(hit.x);
    ys.push(hit.y);
  }
  const pad = 30;
  region = {
    left: Math.max(view.left - w, Math.min(...xs) - pad),
    right: Math.min(view.right + w, Math.max(...xs) + pad),
    top: Math.max(view.top - h * 1.5, Math.min(...ys) - pad - 160), // (room for tall things at the back)
    bottom: Math.min(view.bottom + h, Math.max(...ys) + pad),
  };
  if (renderer.domElement.width !== width || renderer.domElement.height !== height) {
    renderer.setSize(width, height, false);
    composer.setSize(width, height);
  }
  blurPassH.uniforms.step.value.set((s.blur ?? 1.6) / width, 0);
  blurPassV.uniforms.step.value.set(0, (s.blur ?? 1.6) / height);
  finishPass.uniforms.aspect.value = width / height;
}

let fit = { key: "" };
let builtFor = null; // the camera angle the 3D shapes were built for
const glide = { x: null, y: null, floor: null, at: 0 };
function aimAt(cx, cy, distance) {
  const target = floorPoint(cx, cy);
  eye.position.set(target.x, distance * Math.sin(pitch), target.z + distance * Math.cos(pitch));
  eye.near = distance * 0.2;
  eye.far = distance * 6;
  eye.lookAt(target);
  eye.updateProjectionMatrix();
  eye.updateMatrixWorld();
}
// The camera's distance for a view this size, and how far its patch of
// floor reaches past the middle on each side (the patch is the same shape
// wherever the camera looks, so this is worked out once).
function fitCamera(w, h, fov) {
  const world = houseBounds();
  const distance = h / 2 / Math.tan((fov * Math.PI) / 360);
  const reach = () => {
    aimAt(0, 0, distance);
    const tl = floorUnder(-1, 1), tr = floorUnder(1, 1), bl = floorUnder(-1, -1), br = floorUnder(1, -1);
    return { left: -Math.min(tl.x, bl.x), right: Math.max(tr.x, br.x), top: -Math.min(tl.y, tr.y), bottom: Math.max(bl.y, br.y) };
  };
  const ww = world.right - world.left, wh = world.bottom - world.top;
  const wide = ww > w + 1, tall = wh > h + 1;
  // (The camera never zooms in to hide an edge: that cropped smaller rooms
  // like the bedrooms. Where the tilted view is bigger than the map, it
  // shows the whole map, centered, with the dark around it.)
  const r = reach();
  return { distance, wide, tall, ...r };
}

// Where a point on the screen (-1..1 each way) meets the floor, in the
// flat drawings' pixels (or null if it looks above the horizon).
const ray = new THREE.Raycaster();
const ground = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
function floorUnder(nx, ny) {
  ray.setFromCamera(new THREE.Vector2(nx, ny), eye);
  const hit = new THREE.Vector3();
  if (!ray.ray.intersectPlane(ground, hit)) return null;
  return { x: hit.x, y: hit.z / depthStretch };
}

// Where a spot on the floor (flat-drawing pixels) shows on screen, as a
// position in the flat view (so drawings made for the flat view land on
// it).
function onScreen(x, y) {
  const p = floorPoint(x, y).project(eye);
  return { x: view.left + ((p.x + 1) / 2) * (view.right - view.left), y: view.top + ((1 - p.y) / 2) * (view.bottom - view.top) };
}

// --- Measuring a drawing ---
// To give each object a card just big enough, its drawing is first "acted
// out" on a pretend canvas that draws nothing and only notes the area
// every line, shape, picture and word would cover.
function makeMeasurer() {
  const real = document.createElement("canvas").getContext("2d");
  let m = null; // the current transform (cached)
  let box = null, path = null, clipBox = null, unknown = false;
  const clipStack = [];
  const matrix = () => (m ??= real.getTransform());
  const grow = (b, x, y) => {
    if (!b) return { x0: x, y0: y, x1: x, y1: y };
    if (x < b.x0) b.x0 = x;
    if (y < b.y0) b.y0 = y;
    if (x > b.x1) b.x1 = x;
    if (y > b.y1) b.y1 = y;
    return b;
  };
  const toPath = (x, y) => {
    const t = matrix();
    path = grow(path, t.a * x + t.c * y + t.e, t.b * x + t.d * y + t.f);
  };
  const scaleOf = () => {
    const t = matrix();
    return Math.max(Math.hypot(t.a, t.b), Math.hypot(t.c, t.d));
  };
  const add = (b, extra = 0) => {
    if (!b) return;
    let e = extra;
    if (real.shadowColor && !/^rgba\([^)]*,\s*0\)$/.test(real.shadowColor) && (real.shadowBlur || real.shadowOffsetX || real.shadowOffsetY)) e += real.shadowBlur * 2 + Math.max(Math.abs(real.shadowOffsetX), Math.abs(real.shadowOffsetY));
    if (real.filter && real.filter !== "none") e += 6;
    let x0 = b.x0 - e, y0 = b.y0 - e, x1 = b.x1 + e, y1 = b.y1 + e;
    if (clipBox) {
      x0 = Math.max(x0, clipBox.x0);
      y0 = Math.max(y0, clipBox.y0);
      x1 = Math.min(x1, clipBox.x1);
      y1 = Math.min(y1, clipBox.y1);
      if (x1 < x0 || y1 < y0) return;
    }
    box = grow(box, x0, y0);
    box = grow(box, x1, y1);
  };
  const rectBox = (x, y, w, h) => {
    const t = matrix();
    let b = null;
    for (const [px, py] of [[x, y], [x + w, y], [x, y + h], [x + w, y + h]]) b = grow(b, t.a * px + t.c * py + t.e, t.b * px + t.d * py + t.f);
    return b;
  };
  const isPath2D = (a) => typeof Path2D !== "undefined" && a instanceof Path2D;
  const fakeCanvas = { width: 4096, height: 4096 };
  const own = {
    canvas: fakeCanvas,
    save() {
      real.save();
      clipStack.push(clipBox && { ...clipBox });
    },
    restore() {
      real.restore();
      m = null;
      if (clipStack.length) clipBox = clipStack.pop();
    },
    translate(x, y) { real.translate(x, y); m = null; },
    scale(x, y) { real.scale(x, y); m = null; },
    rotate(a) { real.rotate(a); m = null; },
    transform(...a) { real.transform(...a); m = null; },
    setTransform(...a) { real.setTransform(...a); m = null; },
    resetTransform() { real.resetTransform(); m = null; },
    getTransform() { return real.getTransform(); },
    beginPath() { path = null; },
    closePath() {},
    moveTo(x, y) { toPath(x, y); },
    lineTo(x, y) { toPath(x, y); },
    quadraticCurveTo(cx, cy, x, y) { toPath(cx, cy); toPath(x, y); },
    bezierCurveTo(a, b, c, d, x, y) { toPath(a, b); toPath(c, d); toPath(x, y); },
    arcTo(x1, y1, x2, y2) { toPath(x1, y1); toPath(x2, y2); },
    arc(x, y, r) { toPath(x - r, y - r); toPath(x + r, y + r); toPath(x - r, y + r); toPath(x + r, y - r); },
    ellipse(x, y, rx, ry) { const r = Math.max(rx, ry); own.arc(x, y, r); },
    rect(x, y, w, h) { toPath(x, y); toPath(x + w, y + h); toPath(x + w, y); toPath(x, y + h); },
    roundRect(x, y, w, h) { own.rect(x, y, w, h); },
    fill(a) {
      if (isPath2D(a)) unknown = true;
      else add(path, 1);
    },
    stroke(a) {
      if (isPath2D(a)) unknown = true;
      else add(path, (real.lineWidth * scaleOf()) / 2 + 2);
    },
    clip(a) {
      if (isPath2D(a) || !path) return;
      const b = { ...path };
      clipBox = clipBox ? { x0: Math.max(clipBox.x0, b.x0), y0: Math.max(clipBox.y0, b.y0), x1: Math.min(clipBox.x1, b.x1), y1: Math.min(clipBox.y1, b.y1) } : b;
    },
    fillRect(x, y, w, h) { add(rectBox(x, y, w, h), 1); },
    strokeRect(x, y, w, h) { add(rectBox(x, y, w, h), (real.lineWidth * scaleOf()) / 2 + 2); },
    clearRect() {},
    fillText(text, x, y) { add(textBox(String(text), x, y), 2); },
    strokeText(text, x, y) { add(textBox(String(text), x, y), (real.lineWidth * scaleOf()) / 2 + 2); },
    drawImage(img, ...a) {
      if (a.length === 2) add(rectBox(a[0], a[1], img.width, img.height), 1);
      else if (a.length === 4) add(rectBox(a[0], a[1], a[2], a[3]), 1);
      else if (a.length === 8) add(rectBox(a[4], a[5], a[6], a[7]), 1);
    },
    putImageData(data, x, y) { add({ x0: x, y0: y, x1: x + data.width, y1: y + data.height }); },
  };
  const textBox = (text, x, y) => {
    const size = parseFloat(/(\d+(?:\.\d+)?)px/.exec(real.font)?.[1] ?? "10");
    const w = real.measureText(text).width;
    const align = real.textAlign;
    const left = align === "center" ? x - w / 2 : align === "right" || align === "end" ? x - w : x;
    return rectBox(left, y - size * 1.2, w, size * 1.8);
  };
  const proxy = new Proxy(real, {
    get(target, key) {
      if (Object.hasOwn(own, key)) return own[key];
      const v = target[key];
      return typeof v === "function" ? v.bind(target) : v;
    },
    set(target, key, value) {
      target[key] = value;
      return true;
    },
  });
  return {
    // Acts out one drawing; returns the area it covers, null if it drew
    // nothing, or "unknown" when it can't tell.
    measure(draw) {
      real.reset?.();
      real.setTransform(1, 0, 0, 1, 0, 0);
      m = null;
      box = null;
      path = null;
      clipBox = null;
      clipStack.length = 0;
      unknown = false;
      draw(proxy);
      if (unknown) return "unknown";
      return box;
    },
  };
}
const measurer = makeMeasurer();

// When the quick measure can't tell (a few drawings use shapes it can't
// see inside), draw it for real on a small picture of the whole map and
// look where the colored pixels are.
let scanCtx = null;
function scanBounds(draw) {
  const b = houseBounds();
  const s = 0.25;
  const w = Math.ceil((b.right - b.left) * s) + 2, h = Math.ceil((b.bottom - b.top + 400) * s) + 2;
  if (!scanCtx || scanCtx.canvas.width !== w || scanCtx.canvas.height !== h) {
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    scanCtx = c.getContext("2d", { willReadFrequently: true });
  }
  scanCtx.setTransform(1, 0, 0, 1, 0, 0);
  scanCtx.clearRect(0, 0, w, h);
  scanCtx.setTransform(s, 0, 0, s, -b.left * s, -(b.top - 300) * s);
  scanCtx.save();
  draw(scanCtx);
  scanCtx.restore();
  const data = scanCtx.getImageData(0, 0, w, h).data;
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (data[(y * w + x) * 4 + 3] > 0) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) return null;
  return { x0: x0 / s + b.left - 4, x1: (x1 + 1) / s + b.left + 4, y0: y0 / s + b.top - 300 - 4, y1: (y1 + 1) / s + b.top - 300 + 4 };
}

// Measures a drawing, and notes whether it moves by itself (it asks for
// the time while drawing, like a flickering fire or a swaying tree).
function measureSprite(draw) {
  let ticking = false;
  const perfNow = performance.now, dateNow = Date.now;
  performance.now = () => {
    ticking = true;
    return perfNow.call(performance);
  };
  Date.now = () => {
    ticking = true;
    return dateNow();
  };
  const outlines = outlinesOn;
  outlinesOn = false; // (just measuring: the outline is added as padding)
  let box;
  try {
    box = measurer.measure(draw);
  } catch {
    box = "unknown";
  } finally {
    performance.now = perfNow;
    Date.now = dateNow;
    outlinesOn = outlines;
  }
  if (box === "unknown") box = scanBounds(draw);
  return { box, ticking };
}

// --- Sheets of cards ---
// Each object's picture is painted onto a big shared sheet (a texture),
// packed in rows. One sheet holds many objects, which keeps the 3D
// drawing quick.
class Sheet {
  constructor() {
    this.canvas = document.createElement("canvas");
    this.canvas.width = this.canvas.height = PAGE;
    this.ctx = this.canvas.getContext("2d");
    this.texture = new THREE.CanvasTexture(this.canvas);
    Object.assign(this.texture, { flipY: false, premultiplyAlpha: true, generateMipmaps: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, colorSpace: THREE.NoColorSpace });
    this.material = new THREE.MeshBasicMaterial({ map: this.texture, transparent: true, depthTest: false, depthWrite: false, premultipliedAlpha: true, side: THREE.DoubleSide });
    this.x = 0;
    this.y = 0;
    this.row = 0;
  }
  // A free spot w by h on this sheet, or null when it's full.
  place(w, h) {
    if (w > PAGE || h > PAGE) return null;
    if (this.x + w > PAGE) {
      this.x = 0;
      this.y += this.row + 1;
      this.row = 0;
    }
    if (this.y + h > PAGE) return null;
    const spot = { x: this.x, y: this.y, w, h };
    this.x += w + 1;
    this.row = Math.max(this.row, h);
    return spot;
  }
  reset() {
    this.x = this.y = this.row = 0;
  }
  dispose() {
    this.texture.dispose();
    this.material.dispose();
  }
}

// Paints one card's picture: the object's drawing, shifted so its area
// lands on the card's spot (and nothing spills past it).
function paintCard(ctx, card, at) {
  const s = card.scale;
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(at.x, at.y, at.w, at.h);
  ctx.beginPath();
  ctx.rect(at.x, at.y, at.w, at.h);
  ctx.clip();
  ctx.setTransform(s, 0, 0, s, at.x - card.box.x0 * s, at.y - card.box.y0 * s);
  ctx.imageSmoothingEnabled = false;
  try {
    card.draw(ctx);
  } catch (err) {
    noteError(err);
  }
  ctx.restore();
}

// Sends a small part of a sheet's picture to the graphics chip without
// resending the whole sheet. The picture is painted on the "easel" (a
// spare canvas the size of a sheet) at the same spot first.
const easel = document.createElement("canvas");
easel.width = easel.height = PAGE;
const easelCtx = easel.getContext("2d");
function sendPart(sheet, from, to) {
  const props = renderer.properties.get(sheet.texture);
  if (!props.__webglTexture) {
    sheet.texture.needsUpdate = true; // (not on the chip yet: send it whole)
    return;
  }
  const gl = renderer.getContext(), state = renderer.state;
  state.bindTexture(gl.TEXTURE_2D, props.__webglTexture);
  // (Through three.js's own record of these settings, so it stays in step.)
  state.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  state.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  state.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
  state.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
  state.pixelStorei(gl.UNPACK_ROW_LENGTH, easel.width);
  state.pixelStorei(gl.UNPACK_SKIP_PIXELS, from.x);
  state.pixelStorei(gl.UNPACK_SKIP_ROWS, from.y);
  gl.texSubImage2D(gl.TEXTURE_2D, 0, to.x, to.y, to.w, to.h, gl.RGBA, gl.UNSIGNED_BYTE, easel);
  state.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
  state.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
  state.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
}

// The shape of a card in 3D (see the top of this file): the part drawn
// below where the object touches the floor lies on the floor; the front
// stands up to the object's height; the top lies flat at that height.
function shapeCard(geometry, card, sheetSize) {
  const { box, base, rise, at } = card;
  const s = card.scale;
  const pos = geometry.attributes.position.array, uv = geometry.attributes.uv.array;
  let n = 0;
  const u0 = at.x / sheetSize, u1 = (at.x + (box.x1 - box.x0) * s) / sheetSize;
  const v = (sy) => (at.y + (sy - box.y0) * s) / sheetSize;
  const quad = (ya, yb, place) => {
    if (yb - ya < 0.01 || n >= 3) return;
    const a = place(ya), b = place(yb);
    const o = n * 12, t = n * 8;
    pos.set([box.x0, a[0], a[1], box.x1, a[0], a[1], box.x0, b[0], b[1], box.x1, b[0], b[1]], o);
    uv.set([u0, v(ya), u1, v(ya), u0, v(yb), u1, v(yb)], t);
    n++;
  };
  const bend = base - rise; // where the front meets the top
  quad(box.y0, Math.min(box.y1, bend), (sy) => [rise * heightStretch, (sy + rise) * depthStretch]);
  quad(Math.max(box.y0, bend), Math.min(box.y1, base), (sy) => [(base - sy) * heightStretch, base * depthStretch]);
  quad(Math.max(box.y0, base), box.y1, (sy) => [0, sy * depthStretch]);
  geometry.setDrawRange(0, n * 6);
  geometry.attributes.position.needsUpdate = true;
  geometry.attributes.uv.needsUpdate = true;
  geometry.computeBoundingSphere();
}
const QUAD_INDEX = [];
for (let q = 0; q < 3; q++) QUAD_INDEX.push(q * 4, q * 4 + 2, q * 4 + 1, q * 4 + 1, q * 4 + 2, q * 4 + 3);
function cardGeometry() {
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(new Float32Array(36), 3));
  g.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(24), 2));
  g.setIndex(QUAD_INDEX);
  return g;
}

// How tall an object is: its drawing's height above where it touches the
// floor, less the part that shows its top (as deep as its footprint).
function riseOf(card) {
  const above = card.base - card.box.y0;
  return Math.max(0, Math.min(above, above - (card.depth ?? 0)));
}

// --- Furniture in 3D ---
// Most furniture (bookcases, chairs, sofas, beds, desks, the stove...) is
// described in render-models*.js as real parts: boxes with a size, a color
// and a material. Here each part becomes a real 3D block, and each side
// of it gets that side's own painting (wood grain, fabric, book spines,
// drawers), so the piece is a proper little 3D model that the light falls
// on. Pieces that look the same (same kind, facing, size and color) share
// one shape.
const FACE_SCALE = 2; // (how many texture pixels per drawing pixel)
const modelShapes = new Map(); // key -> { geometry, material }
const modelSheets = [];
let modelMaterials = new Map(); // sheet -> material
function modelMaterial(sheet) {
  let m = modelMaterials.get(sheet);
  if (!m) {
    m = new THREE.MeshLambertMaterial({ map: sheet.texture, transparent: true, alphaTest: 0.04, side: THREE.DoubleSide, premultipliedAlpha: true });
    modelMaterials.set(sheet, m);
  }
  return m;
}
let lightsMade = false;
function makeLights() {
  if (lightsMade) return;
  lightsMade = true;
  // Soft light from all round (a warm floor, a bright sky), and a gentle
  // sun from above and a little in front, from the left: tops are
  // brightest, fronts a little less, and the sides away from it shaded.
  scene.add(new THREE.HemisphereLight(0xfff8ee, 0x8a7560, 2.0));
  const sun = new THREE.DirectionalLight(0xfff1dc, 1.05);
  sun.position.set(-0.45, 1, 0.6);
  scene.add(sun);
}

// Where a point of a model lands: x, y in the model's own frame (grid
// units), z up (pixels), turned the way the piece faces. Returns the 3D
// spot relative to the piece's top-left corner.
function modelPlacer(f, model, facing) {
  const { W, D } = model;
  const mirror = facing === "left";
  return (mx, my, mz) => {
    let wx, wy;
    if (facing === "back") [wx, wy] = [W - mx, D - my];
    else if (facing === "right" || facing === "left") [wx, wy] = [my, W - mx];
    else [wx, wy] = [mx, my];
    if (mirror) wx = (f.w ?? D) - wx;
    return new THREE.Vector3(wx * TILE, mz * heightStretch, wy * TILE * depthStretch);
  };
}

function modelMesh(f, plan) {
  const { model, facing, kind } = plan;
  const key = `${kind}|${facing}|${f.w}x${f.h}|${f.color}|${f.seat}|${f.back}|${!!f.journal}|${f.game}|${f.look}|${modelVariant(f)}|${pitch.toFixed(3)}`;
  let shape = modelShapes.get(key);
  if (!shape) {
    shape = buildModel(f, model, facing);
    if (!shape) return null;
    if (modelShapes.size > 300) modelShapes.clear();
    modelShapes.set(key, shape);
  }
  makeLights();
  const mesh = new THREE.Mesh(shape.geometry, shape.material);
  const at = toScreen(f.x, f.y);
  mesh.position.set(at.x, 0, at.y * depthStretch);
  return mesh;
}

function buildModel(f, model, facing) {
  const place = modelPlacer(f, model, facing);
  // Every side of every part that shows, with its size in pixels.
  const faces = [];
  model.parts.forEach((p) => {
    if (p.lid && (facing === "right" || facing === "left")) return; // (turned: open on top, like the flat view)
    const seed = p.x * 13.1 + p.y * 7.7 + p.z * 0.31 + p.w * 3.3;
    for (const [name, o, u, v, U, V] of partFaces(p)) {
      if (U < 0.3 || V < 0.3) continue;
      faces.push({ p, name, o, u, v, U, V, seed, w: Math.ceil(U * FACE_SCALE) + 4, h: Math.ceil(V * FACE_SCALE) + 4 });
    }
  });
  if (!faces.length) return null;
  // Room on a sheet for all of them (one piece stays on one sheet).
  let area = 0;
  for (const fc of faces) area += fc.w * fc.h;
  let sheet = modelSheets.at(-1);
  const tryPlace = (sh) => {
    const saved = { x: sh.x, y: sh.y, row: sh.row };
    for (const fc of [...faces].sort((a, b) => b.h - a.h)) {
      fc.at = sh.place(fc.w, fc.h);
      if (!fc.at) {
        Object.assign(sh, saved);
        return false;
      }
    }
    return true;
  };
  if (!sheet || !tryPlace(sheet)) {
    if (area > PAGE * PAGE * 0.9) return null; // (too big for a sheet: it stays a card)
    sheet = new Sheet();
    modelSheets.push(sheet);
    if (!tryPlace(sheet)) return null;
  }
  // Paint each side (lit evenly: the 3D light does the shading).
  const ctx = sheet.ctx;
  for (const fc of faces) {
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(fc.at.x, fc.at.y, fc.w, fc.h);
    ctx.beginPath();
    ctx.rect(fc.at.x, fc.at.y, fc.w, fc.h);
    ctx.clip();
    ctx.setTransform(FACE_SCALE, 0, 0, FACE_SCALE, fc.at.x + 2, fc.at.y + 2);
    try {
      drawFace(ctx, fc.p, fc.name, fc.U, fc.V, fc.name === "top" ? 6 : 0, fc.seed);
    } catch (err) {
      noteError(err);
    }
    ctx.restore();
  }
  sheet.texture.needsUpdate = true;
  // The 3D shape: one flat square per side, facing outward.
  const pos = [], nor = [], uv = [], index = [];
  const center = new THREE.Vector3();
  const e1 = new THREE.Vector3(), e2 = new THREE.Vector3(), n = new THREE.Vector3(), out = new THREE.Vector3();
  for (const fc of faces) {
    const { p } = fc;
    center.copy(place(p.x + p.w / 2, p.y + p.d / 2, p.z + p.h / 2));
    const a = place(...fc.o), b = place(...fc.u), c = place(...fc.v);
    const d = b.clone().add(c).sub(a); // (the fourth corner)
    e1.subVectors(b, a);
    e2.subVectors(c, a);
    n.crossVectors(e1, e2).normalize();
    out.subVectors(a.clone().add(d).multiplyScalar(0.5), center);
    if (n.dot(out) < 0) n.negate();
    const base = pos.length / 3;
    for (const q of [a, b, c, d]) {
      pos.push(q.x, q.y, q.z);
      nor.push(n.x, n.y, n.z);
    }
    // (The painting starts 2 pixels in, and a hair inside so neighbors
    // on the sheet don't bleed in.)
    const u0 = (fc.at.x + 2 + 0.5) / PAGE, u1 = (fc.at.x + 2 + fc.U * FACE_SCALE - 0.5) / PAGE;
    const v0 = (fc.at.y + 2 + 0.5) / PAGE, v1 = (fc.at.y + 2 + fc.V * FACE_SCALE - 0.5) / PAGE;
    uv.push(u0, v0, u1, v0, u0, v1, u1, v1);
    index.push(base, base + 2, base + 1, base + 1, base + 2, base + 3);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  geometry.setAttribute("normal", new THREE.Float32BufferAttribute(nor, 3));
  geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
  geometry.setIndex(index);
  geometry.computeBoundingSphere();
  return { geometry, material: modelMaterial(sheet) };
}

// A 3D piece's two cards: its soft shadow on the floor, and the small
// drawn extras that sit on it (a lamp, a plant, fairy lights), stood up
// in the middle of the piece.
function modelCards(f, plan) {
  const { model, facing } = plan;
  const P = modelProjector(model, facing === "left" ? "right" : facing);
  const turned = (ctx, draw) => (facing === "left" ? sideView(ctx, f, draw) : draw()); // (left: the right-facing one, mirrored)
  const shadow = (ctx) => {
    const at = toScreen(f.x, f.y);
    if (facing === "right" || facing === "left") {
      const { W, D } = model;
      turned(ctx, () => {
        const corners = [[0, 0], [W, 0], [W, D], [0, D]].map(([x, y]) => P(x, y, 0));
        ctx.fillStyle = "rgba(40, 25, 10, 0.16)";
        ctx.beginPath();
        corners.forEach((q, i) => ctx[i ? "lineTo" : "moveTo"](at.x + q.x + (i === 1 || i === 2 ? 4 : -2), at.y + q.y + (i < 2 ? 3 : 5)));
        ctx.closePath();
        ctx.fill();
      });
    } else drawShadow(ctx, f.x, f.y, f.w, f.h);
  };
  if (!model.after && !model.live) return { shadow, extras: null };
  const extras = (ctx) => {
    const at = toScreen(f.x, f.y);
    turned(ctx, () => {
      ctx.save();
      ctx.translate(at.x, at.y);
      model.after?.(ctx, P, facing === "left" ? "right" : facing);
      ctx.restore();
      model.live?.(ctx, (x, y, z) => {
        const q = P(x, y, z);
        return { x: at.x + q.x, y: at.y + q.y };
      }, facing === "left" ? "right" : facing, f);
    });
  };
  return { shadow, extras };
}

// --- The objects that stay put (walls, furniture, signs) ---
let fixed = { list: null, scale: 0, cards: [], sheets: [], group: null, turn: 0 };
function cardScale() {
  return Math.min(2, Math.max(1, viewScale * 1.1));
}
function bakeFixed(sprites) {
  for (const sheet of fixed.sheets) sheet.dispose();
  if (fixed.group) {
    scene.remove(fixed.group);
    for (const card of fixed.cards) card?.mesh?.geometry.dispose();
    // (A 3D piece's shape is shared and kept: see modelShapes.)
  }
  const scale = cardScale();
  const cards = [];
  // Furniture built from parts becomes a real 3D object (see "Furniture
  // in 3D" below); only its shadow and the little extras on it (a lamp, a
  // plant) stay as cards.
  const entries = [], jobs = [];
  for (const sprite of sprites) {
    const plan = sprite.piece && SETTINGS().models !== false ? modelFor3d(sprite.piece) : null;
    if (!plan) {
      jobs.push(sprite);
      continue;
    }
    const mesh = modelMesh(sprite.piece, plan);
    if (!mesh) {
      jobs.push(sprite);
      continue;
    }
    entries.push({ sortY: sprite.sortY, sub: 1, mesh });
    const { shadow, extras } = modelCards(sprite.piece, plan);
    jobs.push({ sortY: sprite.sortY, sub: 0, base: toScreen(0, sprite.piece.y).y - 1, draw: shadow });
    if (extras) jobs.push({ sortY: sprite.sortY, sub: 2, base: toScreen(0, sprite.piece.y + (sprite.piece.h ?? 0) / 2).y, draw: extras });
  }
  for (const sprite of jobs) {
    const { box, ticking } = measureSprite(sprite.draw);
    if (!box) {
      cards.push(null);
      continue;
    }
    const pad = ticking ? 10 : 3;
    const card = {
      sprite,
      draw: sprite.draw,
      ticking,
      box: { x0: Math.floor(box.x0 - pad), y0: Math.floor(box.y0 - pad), x1: Math.ceil(box.x1 + pad), y1: Math.ceil(box.y1 + pad + 4) },
      base: sprite.base ?? toScreen(0, sprite.sortY).y,
      depth: sprite.depth ?? 0,
      scale,
    };
    card.rise = sprite.rise ?? riseOf(card);
    cards.push(card);
  }
  // Pack the cards onto sheets, biggest first (they fit together best).
  const live = cards.filter(Boolean);
  let area = 0;
  for (const c of live) area += (c.box.x1 - c.box.x0) * (c.box.y1 - c.box.y0) * scale * scale;
  const fit = Math.min(1, Math.sqrt((PAGE * PAGE * 3.5) / Math.max(1, area))); // (lots of things: a bit softer)
  for (const c of live) c.scale = scale * fit;
  const sheets = [new Sheet()];
  for (const c of [...live].sort((a, b) => b.box.y1 - b.box.y0 - (a.box.y1 - a.box.y0))) {
    const w = Math.ceil((c.box.x1 - c.box.x0) * c.scale), h = Math.ceil((c.box.y1 - c.box.y0) * c.scale);
    let at = sheets.at(-1).place(w, h);
    if (!at) {
      sheets.push(new Sheet());
      at = sheets.at(-1).place(w, h);
    }
    if (!at) {
      // (Too big for a sheet: draw it smaller.)
      c.scale *= Math.min((PAGE - 2) / w, (PAGE - 2) / h);
      at = sheets.at(-1).place(Math.ceil((c.box.x1 - c.box.x0) * c.scale), Math.ceil((c.box.y1 - c.box.y0) * c.scale)) ?? (sheets.push(new Sheet()), sheets.at(-1).place(PAGE - 2, PAGE - 2));
    }
    c.at = at;
    c.sheet = sheets.at(-1);
  }
  const group = new THREE.Group();
  for (const c of live) {
    paintCard(c.sheet.ctx, c, c.at);
    c.mesh = new THREE.Mesh(cardGeometry(), c.sheet.material);
    c.mesh.frustumCulled = true;
    shapeCard(c.mesh.geometry, c, PAGE);
    group.add(c.mesh);
    entries.push({ sortY: c.sprite.sortY, sub: c.sprite.sub ?? 0, mesh: c.mesh });
  }
  for (const e of entries) if (e.sub === 1) group.add(e.mesh);
  for (const sheet of sheets) sheet.texture.needsUpdate = true;
  scene.add(group);
  fixed = { list: sprites, scale, cards: live, entries, sheets, group, turn: 0 };
}

// Repaints a card that changes (fires, swaying plants, a door near you).
function repaintFixed(card) {
  const at = { x: 0, y: 0, w: card.at.w, h: card.at.h };
  paintCard(easelCtx, card, at);
  sendPart(card.sheet, at, card.at);
}

// --- Things that move (friends, pets, residents) ---
const moving = { sheet: null, pool: [], used: 0 };
function movingCards(sprites) {
  if (!moving.sheet) {
    moving.sheet = new Sheet();
    moving.sheet.texture.needsUpdate = true;
  }
  const sheet = moving.sheet;
  sheet.reset();
  const scale = cardScale();
  const cards = [];
  easelCtx.setTransform(1, 0, 0, 1, 0, 0);
  easelCtx.clearRect(0, 0, PAGE, PAGE); // (nothing left over from other cards)
  for (const sprite of sprites) {
    const { box } = measureSprite(sprite.draw);
    if (!box) continue;
    const card = { draw: sprite.draw, scale, box: { x0: Math.floor(box.x0 - 3), y0: Math.floor(box.y0 - 3), x1: Math.ceil(box.x1 + 3), y1: Math.ceil(box.y1 + 4) }, base: toScreen(0, sprite.sortY).y, depth: sprite.depth ?? 0, sprite };
    card.rise = sprite.rise ?? riseOf(card);
    const w = Math.ceil((card.box.x1 - card.box.x0) * scale), h = Math.ceil((card.box.y1 - card.box.y0) * scale);
    card.at = sheet.place(w, h);
    if (!card.at) continue; // (a crowd too big for one sheet: the rest wait a frame)
    paintCard(easelCtx, card, card.at);
    cards.push(card);
  }
  if (cards.length) {
    const used = sheet.y + sheet.row;
    sendPart(sheet, { x: 0, y: 0 }, { x: 0, y: 0, w: PAGE, h: Math.min(PAGE, used + 1) });
  }
  // A mesh for each (kept and reused from frame to frame).
  while (moving.pool.length < cards.length) {
    const mesh = new THREE.Mesh(cardGeometry(), sheet.material);
    scene.add(mesh);
    moving.pool.push(mesh);
  }
  moving.pool.forEach((mesh, i) => {
    mesh.visible = i < cards.length;
    if (i < cards.length) {
      shapeCard(mesh.geometry, cards[i], PAGE);
      cards[i].mesh = mesh;
    }
  });
  return cards;
}

// --- The floor ---
let floorPlane = null, floorShown = null;
function makeFloorPlane() {
  const texture = new THREE.CanvasTexture(document.createElement("canvas"));
  Object.assign(texture, { colorSpace: THREE.NoColorSpace, anisotropy: renderer.capabilities.getMaxAnisotropy(), minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter });
  floorPlane = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ map: texture, depthTest: false, depthWrite: false }));
  floorPlane.rotation.x = -Math.PI / 2;
  floorPlane.renderOrder = -1e6;
  scene.add(floorPlane);
}
function updateFloor() {
  drawFloors(scratchLayerCtx()); // (keeps the saved floor picture up to date)
  if (floorShown === floorCanvas) return;
  floorShown = floorCanvas;
  let picture = floorCanvas;
  if (picture.width > maxTexture || picture.height > maxTexture) {
    // (Too big for this graphics chip: a slightly softer copy.)
    const k = Math.min(maxTexture / picture.width, maxTexture / picture.height);
    const c = document.createElement("canvas");
    c.width = Math.floor(picture.width * k);
    c.height = Math.floor(picture.height * k);
    c.getContext("2d").drawImage(picture, 0, 0, c.width, c.height);
    picture = c;
  }
  const map = floorPlane.material.map;
  map.image = picture;
  map.dispose(); // (a new size needs a new texture on the chip)
  map.needsUpdate = true;
  const b = houseBounds();
  const w = floorCanvas.width / floorScale, h = floorCanvas.height / floorScale;
  floorPlane.scale.set(w, h * depthStretch, 1);
  floorPlane.position.set(b.left + w / 2, 0, (b.top + h / 2) * depthStretch);
}
let tinyCtx = null;
function scratchLayerCtx() {
  if (!tinyCtx) {
    const c = document.createElement("canvas");
    c.width = c.height = 1;
    tinyCtx = c.getContext("2d");
  }
  return tinyCtx;
}

// --- Flat layers drawn over the floor each frame ---
// "under": things on the floor under everyone (pond sparkles, rune marks).
// "over": the light and dark of the room (lamps, night), drawn over
// everything, plus the outline of a piece you're placing.
const layers = {};
function makeLayers() {
  for (const [name, order] of [["under", -9e5], ["over", 9e5]]) {
    const canvas = document.createElement("canvas");
    const texture = new THREE.CanvasTexture(canvas);
    Object.assign(texture, { colorSpace: THREE.NoColorSpace, premultiplyAlpha: true, generateMipmaps: false, minFilter: THREE.LinearFilter });
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ map: texture, transparent: true, depthTest: false, depthWrite: false, premultipliedAlpha: true }));
    mesh.rotation.x = -Math.PI / 2;
    mesh.renderOrder = order;
    scene.add(mesh);
    layers[name] = { canvas, ctx: canvas.getContext("2d"), texture, mesh };
  }
}
// Draws one layer with the flat drawings' own code, over the whole patch
// of floor in view.
function paintLayer(layer, resolution, paint) {
  const w = region.right - region.left, h = region.bottom - region.top;
  const cw = Math.max(1, Math.round(w * resolution)), ch = Math.max(1, Math.round(h * resolution));
  if (layer.canvas.width !== cw || layer.canvas.height !== ch) {
    layer.canvas.width = cw;
    layer.canvas.height = ch;
    layer.texture.dispose();
  }
  const ctx = layer.ctx;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, cw, ch);
  ctx.setTransform(cw / w, 0, 0, ch / h, -region.left * (cw / w), -region.top * (ch / h));
  ctx.imageSmoothingEnabled = false;
  // While this layer is drawn, "what's on screen" is the patch in view,
  // so night and lamp light cover all of it.
  const realBounds = globalThis.viewBounds;
  const patch = { ...region };
  globalThis.viewBounds = () => patch;
  try {
    paint(ctx);
  } catch (err) {
    noteError(err);
  } finally {
    globalThis.viewBounds = realBounds;
  }
  layer.texture.needsUpdate = true;
  layer.mesh.scale.set(w, h * depthStretch, 1);
  layer.mesh.position.set(region.left + w / 2, 0, (region.top + h / 2) * depthStretch);
}

// --- Dust and fireflies ---
let motes = null;
const MOTES = 140;
function makeMotes() {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(MOTES * 3), 3));
  geometry.setAttribute("color", new THREE.BufferAttribute(new Float32Array(MOTES * 3), 3));
  const dot = document.createElement("canvas");
  dot.width = dot.height = 32;
  const d = dot.getContext("2d");
  const g = d.createRadialGradient(16, 16, 0, 16, 16, 16);
  g.addColorStop(0, "rgba(255,255,255,1)");
  g.addColorStop(0.35, "rgba(255,255,255,0.6)");
  g.addColorStop(1, "rgba(255,255,255,0)");
  d.fillStyle = g;
  d.fillRect(0, 0, 32, 32);
  const material = new THREE.PointsMaterial({ size: 6, map: new THREE.CanvasTexture(dot), vertexColors: true, transparent: true, depthTest: false, depthWrite: false, blending: THREE.AdditiveBlending });
  material.map.colorSpace = THREE.NoColorSpace;
  motes = new THREE.Points(geometry, material);
  motes.renderOrder = 9.5e5;
  motes.frustumCulled = false;
  motes.seeds = Array.from({ length: MOTES }, (_, i) => ({ x: rand(i, 1), y: rand(i, 2), h: rand(i, 3), speed: 0.3 + rand(i, 4), phase: rand(i, 5) * 6.28 }));
  scene.add(motes);
}
// (The same "random" numbers every time, so the pictures test is steady.)
function rand(i, k) {
  const v = Math.sin(i * 127.1 + k * 311.7) * 43758.5453;
  return v - Math.floor(v);
}
function updateMotes(t) {
  const s = SETTINGS();
  const outside = isOutdoorFloor(viewFloor);
  const night = outside && (viewFloor === ALLEY_FLOOR || outdoorNightLevel() > 0.4);
  const show = s.motes !== false && (!outside || night);
  motes.visible = show;
  if (!show) return;
  motes.material.size = night ? 7 : 4.5;
  const pos = motes.geometry.attributes.position.array, col = motes.geometry.attributes.color.array;
  const w = view.right - view.left, h = view.bottom - view.top;
  motes.seeds.forEach((m, i) => {
    const drift = t * m.speed * (night ? 6 : 3);
    const x = view.left + ((m.x * w + drift + Math.sin(t * 0.3 + m.phase) * 20) % w + w) % w;
    const y = view.top + ((m.y * h + Math.cos(t * 0.21 + m.phase) * 15) % h + h) % h;
    const lift = (night ? 8 + m.h * 50 : 10 + m.h * 90) + Math.sin(t * 0.8 + m.phase) * 6;
    pos[i * 3] = x;
    pos[i * 3 + 1] = lift * heightStretch;
    pos[i * 3 + 2] = y * depthStretch;
    if (night) {
      // Fireflies: yellow-green, blinking slowly, each on its own beat.
      const blink = Math.max(0, Math.sin(t * (0.9 + m.speed) + m.phase * 3)) ** 3;
      col.set([0.85 * blink, 1.0 * blink, 0.35 * blink], i * 3);
    } else {
      // Dust: warm, faint, twinkling a little as it turns in the light.
      const glint = 0.12 + 0.12 * (0.5 + 0.5 * Math.sin(t * 1.7 + m.phase * 5));
      col.set([glint, glint * 0.9, glint * 0.7], i * 3);
    }
  });
  motes.geometry.attributes.position.needsUpdate = true;
  motes.geometry.attributes.color.needsUpdate = true;
}

// --- Problems ---
// A drawing that fails is noted for the tests (porchlightTest.frameErrors)
// and in the console, but never stops the house.
function noteError(err) {
  console.error(err);
  globalThis.porchlightTest?.frameErrors.push("3D view: " + String(err?.stack ?? err));
}

// --- Drawing a frame ---
// Like drawScene (render-scene.js), but in 3D. Returns false if the 3D
// view isn't available, so the flat one draws instead.
export function drawScene3d(ctx, players, studySign, pets = [], floor = 0, held = null, me = null) {
  if (!view3dWanted() || broken || !start()) return false;
  viewFloor = floor;
  players = players.filter((p) => floorOf(p.y) === floor);
  pets = pets.filter((pet) => floorOf(pet.y) === floor);
  const at = me && floorOf(me.y) === floor ? toScreen(me.x + PLAYER_SIZE / 2, me.y + PLAYER_SIZE / 2) : null;
  if (at) followWithCamera(at.x, at.y);
  view = viewBounds();
  const width = ctx.canvas.width, height = ctx.canvas.height;
  const s = SETTINGS();
  placeCamera(width, height);
  // (A new camera angle: everything's 3D shape depends on it, so rebuild.)
  if (builtFor !== pitch) {
    builtFor = pitch;
    fixed.list = null;
    floorShown = null;
  }

  // The floor, and what lies on it.
  updateFloor();
  paintLayer(layers.under, Math.min(viewScale, 1.5), (c) => {
    drawPondShimmer(c, me ? [...players, me] : players);
    if (!isOutdoorFloor(viewFloor)) drawOutsideWeather(c, lawnAreas(), true);
    dropRuneMarks(players);
    drawRuneMarks(c);
  });

  // Walls and furniture: cards made once (per floor, and when the house
  // changes), then a few repainted each frame so changes show.
  const statics = getStaticSprites();
  if (fixed.list !== statics || Math.abs(fixed.scale - cardScale()) > 0.05) bakeFixed(statics);
  const near = (card) => [...players, ...(me ? [me] : [])].some((p) => {
    const c = toScreen(p.x + PLAYER_SIZE / 2, p.y + PLAYER_SIZE / 2);
    return c.x > card.box.x0 - 120 && c.x < card.box.x1 + 120 && c.y > card.box.y0 - 120 && c.y < card.box.y1 + 160;
  });
  const cards = fixed.cards.filter(Boolean);
  const turn = fixed.turn++;
  for (const card of cards) if (card.ticking || (turn % 3 === 0 && near(card))) repaintFixed(card);
  for (let i = 0; i < Math.min(6, cards.length); i++) repaintFixed(cards[(turn * 6 + i) % cards.length]);

  // Friends, pets and residents: fresh cards every frame.
  const extra = [];
  for (const p of players) {
    extra.push({ sortY: p.sortY ?? p.y + PLAYER_SIZE, draw: (c) => drawPlayerBody(c, p) });
    p.umbrella = isOutdoorFloor(floor) && OUTDOORS.raining && !p.asleep;
    if (p.umbrella) extra.push({ sortY: (p.sortY ?? p.y + PLAYER_SIZE) + 0.0001, draw: (c) => drawUmbrella(c, p) });
    if (p.fishing && isOutdoorFloor(floor)) {
      extra.push({ sortY: p.y + PLAYER_SIZE + 0.0002, rise: 40, draw: (c) => drawFishingLine(c, p) });
      extra.push({ sortY: p.fishing.by - 0.5, draw: (c) => drawBobber(c, p) });
    }
  }
  for (const pet of pets) extra.push({ sortY: pet.y, draw: (c) => drawPet(c, pet) });
  extra.push(...residentSprites(floor));
  const movers = movingCards(extra);

  // Everything in the same order as the flat view: lower on screen in front.
  const order = [...fixed.entries, ...movers.map((card) => ({ sortY: card.sprite.sortY, sub: 0, mesh: card.mesh }))];
  order.sort((a, b) => a.sortY - b.sortY || a.sub - b.sub);
  order.forEach((o, i) => {
    o.mesh.renderOrder = i;
  });

  // Light and dark over everything, and the piece you're placing.
  paintLayer(layers.over, Math.min(viewScale, 1.25), (c) => {
    drawLights(c);
    if (held) drawHeldPiece(c, held);
    drawDebugOverlays(c);
  });

  const t = performance.now() / 1000;
  updateMotes(t);
  const night = isOutdoorFloor(viewFloor) ? Math.max(viewFloor === ALLEY_FLOOR ? 0.85 : 0, outdoorNightLevel()) : 0.3;
  bloomPass.enabled = s.bloom !== 0;
  bloomPass.strength = (s.bloom ?? 0.45) * (0.5 + night);
  bloomPass.threshold = 0.9 - night * 0.14;
  blurPassH.enabled = blurPassV.enabled = (s.tiltShift ?? 1) > 0;
  blurPassH.uniforms.amount.value = blurPassV.uniforms.amount.value = s.tiltShift ?? 1;
  finishPass.uniforms.vignette.value = s.vignette ?? 0.3;
  composer.render();

  // The finished picture goes onto the house's own canvas, then names,
  // signs and speech on top (sharp, and always facing you).
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(renderer.domElement, 0, 0, width, height);
  ctx.setTransform(viewScale, 0, 0, viewScale, 0, 0);
  ctx.translate(-view.left, -view.top);
  ctx.imageSmoothingEnabled = false;
  const realToScreen = globalThis.toScreen;
  globalThis.toScreen = (gx, gy) => {
    const p = realToScreen(gx, gy);
    return onScreen(p.x, p.y);
  };
  try {
    if (studySign) drawStudySign(ctx, studySign);
    for (const tag of layoutPlayerTags(ctx, players)) drawPlayerTag(ctx, tag);
    for (const pet of pets) drawPetHearts(ctx, pet);
    drawDoorTags(ctx, me);
  } catch (err) {
    noteError(err);
  } finally {
    globalThis.toScreen = realToScreen;
  }
  ctx.restore();
  return true;
}

// --- Clicks and pop-ups ---
// In 3D a spot on the screen and a spot on the floor no longer line up
// one-to-one, so these two answer "which spot did I click?" and "where on
// the page is this spot?" through the camera. (The flat versions are in
// render-scene.js.)
const flatScreenToGrid = globalThis.screenToGrid, flatGridToPage = globalThis.gridToPage;
globalThis.screenToGrid = (canvas, px, py) => {
  if (!view3dActive() || !eye) return flatScreenToGrid(canvas, px, py);
  const hit = floorUnder((px / canvas.clientWidth) * 2 - 1, 1 - (py / canvas.clientHeight) * 2);
  if (!hit) return flatScreenToGrid(canvas, px, py);
  return { x: (hit.x - ORIGIN_X) / TILE, y: (hit.y - ORIGIN_Y) / TILE };
};
globalThis.gridToPage = (canvas, gx, gy) => {
  if (!view3dActive() || !eye) return flatGridToPage(canvas, gx, gy);
  const p = floorPoint(ORIGIN_X + gx * TILE, ORIGIN_Y + gy * TILE).project(eye);
  const r = canvas.getBoundingClientRect();
  return { x: r.left + ((p.x + 1) / 2) * canvas.clientWidth, y: r.top + ((1 - p.y) / 2) * canvas.clientHeight };
};
