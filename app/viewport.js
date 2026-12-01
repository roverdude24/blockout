// The 3D viewport: ground, grid, primitives, the free (orbit) camera, the shot camera driven by the
// timeline, selection + gizmos, and an offscreen renderer for snapshots and video export.

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { clone as cloneSkinned } from 'three/addons/utils/SkeletonUtils.js';
import { buildGeometry } from './geometry.js';
import { isCut, sampleCamera, sampleObject, remapTime, fovToLens, lensToFov, keyPositionHandles, resolveKeyTarget } from '/core/curves.js';
import { objectHeight } from '/core/doc.js';
import { store } from './store.js';
import { h, button, toast } from './ui/kit.js';

const DEG = Math.PI / 180;
const r3 = (v) => Math.round(v * 1000) / 1000;
// a selected camera key takes Move or Rotate (Scale means nothing for a camera, so it moves)
const keyMode = () => (store.state.gizmo === 'rotate' ? 'rotate' : 'translate');
const ACCENT = new THREE.Color('#ff5a1f');
const LENS = { min: 8, max: 300 }; // mm, the same range as the timeline's lens field
const SAFE = { top: 52, bottom: 124, side: 16, chat: 364, gap: 24 }; // keep the shot frame clear of the floating UI

export class Viewport {
  constructor(stage) {
    this.stage = stage;
    this.canvasListeners = []; // [type, fn, opts] added with _on, moved over if the canvas is replaced
    this.renderer = this._makeRenderer();
    stage.append(this.renderer.domElement);
    this.canvas = this.renderer.domElement;
    // Shot view: the canvas fills the window and the scene carries on past the shot frame (overscan),
    // dimmed by this outline's shadow, so you can see what's just out of shot while framing it.
    this.frameEl = document.createElement('div');
    this.frameEl.className = 'shot-frame';
    this.frameEl.hidden = true;
    stage.append(this.frameEl);

    this.scene = new THREE.Scene();
    this.objects = new THREE.Group(); this.objects.name = 'objects';
    this.helpers = new THREE.Group(); this.helpers.name = 'helpers';
    this.scene.add(this.objects, this.helpers);
    this.meshes = new Map(); // id -> { mesh, edges, geoKey, model?, mixer?, clipLength?, modelMats? }
    this.gltfs = new Map(); // model file -> Promise<gltf>, loaded once and cloned per object
    this.loading = new Set(); // model loads in flight (renders wait for them: loaded())

    this._buildEnvironment();
    this._buildCameras();
    this._buildGizmo();
    this._buildShotHelpers();
    this._buildPip();
    this._bindPicking();
    this._bindLensWheel();
    this._bindFly();
    this._bindC4DNav();

    this._previewTimeline = null;
    this._previewTick = 0;
    this._lastPipSig = '';
    this._altHeld = false;
    addEventListener('keydown', (e) => { if (e.key === 'Alt') this._altHeld = true; }, true);
    addEventListener('keyup', (e) => { if (e.key === 'Alt') this._altHeld = false; }, true);
    addEventListener('blur', () => { this._altHeld = false; });

    this.layout();
    addEventListener('resize', () => this.layout());
    // the timeline grows and shrinks with its shots and the audio lane: keep the shot frame clear of it
    const tlEl = document.getElementById('timeline');
    if (tlEl && typeof ResizeObserver !== 'undefined') new ResizeObserver(() => this.layout()).observe(tlEl);
    const chatEl = document.getElementById('prompt'); // and of the chat panel, which can be dragged wider
    if (chatEl && typeof ResizeObserver !== 'undefined') new ResizeObserver(() => this.layout()).observe(chatEl);
    this._lastView = store.state.view;
    store.on('state', (c) => {
      if (c.view) this._applyView();
      if (c.selection) this._applySelection();
      if (c.gizmo) {
        if (this.gizmo.object === this.handleProxy || this.gizmo.object === this.aimProxy) this.gizmo.setMode('translate');
        else this.gizmo.setMode(this.gizmo.object === this.keyProxy ? keyMode() : store.state.gizmo);
      }
      if (c.key) {
        if (store.state.activeHandle) store.set({ activeHandle: null });
        this._rebuildPath();
        this._applyKeyGizmo();
      }
      if (c.activeHandle) {
        this._rebuildCurveHandles();
        this._applyKeyGizmo();
      }
      if (c.pip || c.view) this._updatePipVisibility();
      if (c.autoKey || c.view) this.frameEl.classList.toggle('is-autokey', !!store.state.autoKey && store.state.view === 'shot');
      if (c.chat || c.beside) this.layout();
    });
  }

  // ---------- setup ----------
  _makeRenderer() {
    // Logarithmic depth: with a 5 cm near plane, a plain depth buffer can't tell apart surfaces a few
    // millimetres apart once you zoom out (roads, lawns, rugs lying on the ground flicker and break up).
    // Every renderer that draws the scene needs it, and custom shaders need the logdepthbuf chunks.
    const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: false, logarithmicDepthBuffer: true });
    renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    const canvas = renderer.domElement;
    canvas.addEventListener('webglcontextlost', () => {
      if (canvas !== this.canvas) return;
      // The browser can take the viewport's WebGL context away (too many contexts on the page, a GPU
      // reset, the machine waking from sleep) and the canvas goes blank. It sometimes hands it back
      // (three.js then re-uploads everything); if it hasn't within a second, swap in a fresh canvas.
      clearTimeout(this._recover);
      this._recover = setTimeout(() => { if (canvas === this.canvas && renderer.getContext().isContextLost()) this._replaceRenderer(); }, 1000);
    });
    canvas.addEventListener('webglcontextrestored', () => clearTimeout(this._recover));
    return renderer;
  }

  /** A new renderer and canvas in place of one whose context was lost, with every control and listener moved over. */
  _replaceRenderer() {
    const old = this.renderer, oldCanvas = this.canvas;
    this.renderer = this._makeRenderer();
    this.canvas = this.renderer.domElement;
    this.canvas.style.cursor = oldCanvas.style.cursor;
    // same order as at startup: the controls' listeners first, then ours (some of ours stop the controls')
    for (const c of [this.freeOrbit, this.shotOrbit, this.gizmo]) { c.disconnect(); c.connect(this.canvas); }
    for (const [type, fn, opts] of this.canvasListeners) { oldCanvas.removeEventListener(type, fn, opts); this.canvas.addEventListener(type, fn, opts); }
    oldCanvas.replaceWith(this.canvas);
    old.dispose();
    this.recoveries = (this.recoveries || 0) + 1;
    this.layout();
  }

  _on(type, fn, opts) {
    this.canvasListeners.push([type, fn, opts]);
    this.canvas.addEventListener(type, fn, opts);
  }

  _buildEnvironment() {
    this.hemi = new THREE.HemisphereLight(0xffffff, 0x8a857c, 1.6);
    this.sun = new THREE.DirectionalLight(0xffffff, 2.4);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    const sc = this.sun.shadow.camera; sc.left = -30; sc.right = 30; sc.top = 30; sc.bottom = -30; sc.near = 0.5; sc.far = 120;
    this.sun.shadow.bias = -0.0004; this.sun.shadow.normalBias = 0.02; this.sun.shadow.radius = 3;
    this.scene.add(this.hemi, this.sun, this.sun.target);

    this.groundMat = new THREE.MeshStandardMaterial({ color: 0xdedbd4, roughness: 1 });
    this.ground = new THREE.Mesh(new THREE.PlaneGeometry(600, 600, 60, 60).rotateX(-Math.PI / 2), this.groundMat);
    this.ground.receiveShadow = true; this.ground.name = 'ground';
    this.scene.add(this.ground);

    // Infinite-looking ground grid: 1 m minor, 5 m major lines, X/Z axes tinted, fading with distance.
    this.grid = new THREE.Mesh(new THREE.PlaneGeometry(600, 600, 60, 60).rotateX(-Math.PI / 2), new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4,
      uniforms: { uColor: { value: new THREE.Color(0x000000) }, uFade: { value: 70 } },
      vertexShader: `
        #include <common>
        #include <logdepthbuf_pars_vertex>
        varying vec3 vWorld;
        void main() {
          vec4 w = modelMatrix * vec4(position, 1.0); vWorld = w.xyz; gl_Position = projectionMatrix * viewMatrix * w;
          #include <logdepthbuf_vertex>
        }`,
      fragmentShader: `
        #include <logdepthbuf_pars_fragment>
        uniform vec3 uColor; uniform float uFade; varying vec3 vWorld;
        float line(float size, float width) {
          vec2 c = vWorld.xz / size; vec2 g = abs(fract(c - 0.5) - 0.5) / fwidth(c);
          return 1.0 - min(min(g.x, g.y) / width, 1.0);
        }
        float axis(float v) { return 1.0 - min(abs(v) / fwidth(v) / 1.5, 1.0); }
        void main() {
          #include <logdepthbuf_fragment>
          float d = length(vWorld.xz - cameraPosition.xz);
          float fade = 1.0 - smoothstep(uFade * 0.25, uFade, d);
          float a = max(line(1.0, 1.0) * 0.07, line(5.0, 1.1) * 0.15);
          vec3 col = uColor;
          float ax = axis(vWorld.z), az = axis(vWorld.x);
          if (ax > 0.01) { col = mix(col, vec3(0.85, 0.25, 0.2), ax); a = max(a, ax * 0.45); }
          if (az > 0.01) { col = mix(col, vec3(0.2, 0.4, 0.85), az); a = max(a, az * 0.45); }
          gl_FragColor = vec4(col, a * fade);
          if (gl_FragColor.a < 0.003) discard;
        }`,
    }));
    this.grid.position.y = 0.002;
    this.grid.renderOrder = -1;
    this.scene.add(this.grid);
  }

  _buildCameras() {
    this.freeCam = new THREE.PerspectiveCamera(45, 1, 0.05, 2000);
    this.shotCam = new THREE.PerspectiveCamera(40, 16 / 9, 0.05, 2000);
    // Roll (Dutch tilt, degrees) of each camera. OrbitControls always levels the camera, so tick puts
    // the roll back on after the orbit has aimed it. The shot camera's comes from the timeline keys
    // unless it is being hand-framed.
    this.freeRoll = 0; this.shotRoll = 0;
    this.freeOrbit = new OrbitControls(this.freeCam, this.canvas);
    this.freeOrbit.enableDamping = true; this.freeOrbit.dampingFactor = 0.12;
    this.shotOrbit = new OrbitControls(this.shotCam, this.canvas);
    this.shotOrbit.enabled = false;
    this.shotOrbit.addEventListener('start', () => {
      if (store.state.playing) store.set({ playing: false });
      store.set({ camDirty: true });
    });
    this.shotOrbit.addEventListener('end', () => {
      if (store.state.view === 'shot' && store.state.autoKey && store.state.camDirty) this.commitAutoKey();
    });
    let saved;
    try { saved = JSON.parse(sessionStorage.getItem('cc-freecam') || 'null'); } catch {}
    this.freeCam.position.fromArray(saved?.p || [11, 7.5, 13]);
    this.freeOrbit.target.fromArray(saved?.t || [0, 1, 0]);
    if (saved?.f) { this.freeCam.fov = saved.f; this.freeCam.updateProjectionMatrix(); }
    if (saved?.r) this.freeRoll = saved.r;
    this.freeOrbit.update();
    addEventListener('beforeunload', () => {
      try { sessionStorage.setItem('cc-freecam', JSON.stringify({ p: this.freeCam.position.toArray(), t: this.freeOrbit.target.toArray(), f: this.freeCam.fov, r: this.freeRoll })); } catch {}
    });
  }

  _buildGizmo() {
    this.gizmo = new TransformControls(this.freeCam, this.canvas);
    this.gizmo.setSize(0.85);
    this.gizmo.setMode(store.state.gizmo);
    this.gizmoHelper = this.gizmo.getHelper();
    this.scene.add(this.gizmoHelper);
    this.gizmo.addEventListener('dragging-changed', (e) => {
      this.freeOrbit.enabled = !e.value && store.state.view === 'free';
      this.shotOrbit.enabled = !e.value && store.state.view === 'shot';
      this.dragging = e.value;
      if (e.value && this.gizmo.object === this.handleProxy && this.handleProxy.userData.id) {
        const tl = store.doc?.timeline;
        this._handleDragStart = tl ? keyPositionHandles(tl, this.handleProxy.userData.id) : null;
        this._handleDragPatch = null;
      }
      if (!e.value) this._commitTransform();
    });
    // A camera key, curve handle, or aim target being dragged or turned: redraw path and live preview before committing.
    this.gizmo.addEventListener('objectChange', () => {
      const tl = store.doc?.timeline;
      if (!tl) return;
      if (this.gizmo.object === this.keyProxy && this.keyProxy.userData.id) {
        const id = this.keyProxy.userData.id;
        const orig = tl.keys.find((k) => k.id === id);
        let patch = this._keyPoseFromProxy();
        if (orig?.aimObject) {
          const obj = store.object(orig.aimObject);
          if (obj) {
            const objPos = sampleObject(obj, tl, orig.t).position;
            if (keyMode() === 'translate') {
              const tgt = resolveKeyTarget(orig, tl, orig.t, store.doc.objects).map(r3);
              this.keyProxy.up.set(0, 1, 0);
              this.keyProxy.lookAt(...tgt);
              if (orig.roll) this.keyProxy.rotateZ(orig.roll * DEG);
              patch = { position: this.keyProxy.position.toArray().map(r3), target: tgt };
            } else {
              const off = [r3(patch.target[0] - objPos[0]), r3(patch.target[1] - objPos[1]), r3(patch.target[2] - objPos[2])];
              patch = { ...patch, aimOffset: off };
            }
          }
        }
        this._keyDragPatch = patch;
        this._previewTimeline = { ...tl, keys: tl.keys.map((k) => (k.id === id ? { ...k, ...patch } : k)) };
        this._previewTick++;
        this._rebuildPath(this._previewTimeline);
        this._rebuildCurveHandles(this._previewTimeline);
        return;
      }
      if (this.gizmo.object === this.aimProxy && this.aimProxy.userData.id) {
        const id = this.aimProxy.userData.id;
        const k = tl.keys.find((x) => x.id === id);
        const obj = k?.aimObject && store.object(k.aimObject);
        if (!k || !obj) return;
        const objPos = sampleObject(obj, tl, k.t).position;
        const p = this.aimProxy.position;
        const target = [r3(p.x), r3(p.y), r3(p.z)];
        const aimOffset = [r3(p.x - objPos[0]), r3(p.y - objPos[1]), r3(p.z - objPos[2])];
        const patch = { aimOffset, target };
        this._aimDragPatch = patch;
        this._previewTimeline = { ...tl, keys: tl.keys.map((x) => (x.id === id ? { ...x, ...patch } : x)) };
        this._previewTick++;
        this._rebuildPath(this._previewTimeline);
        this._rebuildCurveHandles(this._previewTimeline);
        return;
      }
      if (this.gizmo.object === this.handleProxy && this.handleProxy.userData.id) {
        const id = this.handleProxy.userData.id;
        const side = this.handleProxy.userData.side;
        const k = tl.keys.find((x) => x.id === id);
        if (!k || !side) return;
        const p = this.handleProxy.position;
        const vec = [r3(p.x - k.position[0]), r3(p.y - k.position[1]), r3(p.z - k.position[2])];
        const patch = side === 'in' ? { handleIn: vec } : { handleOut: vec };
        const start = this._handleDragStart || keyPositionHandles(tl, id);
        const breakNow = !!k.handleBroken || this._altHeld;
        if (this._altHeld && !k.handleBroken) patch.handleBroken = true;
        if (!breakNow) {
          const otherSide = side === 'in' ? 'out' : 'in';
          const hasOther = otherSide === 'in' ? start.hasIn : start.hasOut;
          const otherStart = otherSide === 'in' ? start.in : start.out;
          const len = Math.hypot(vec[0], vec[1], vec[2]);
          const otherLen = otherStart ? Math.hypot(otherStart[0], otherStart[1], otherStart[2]) : 0;
          if (hasOther && len > 1e-4 && otherLen > 1e-4) {
            const aligned = vec.map((c) => r3((-c / len) * otherLen));
            patch[otherSide === 'in' ? 'handleIn' : 'handleOut'] = aligned;
          }
        }
        this._handleDragPatch = patch;
        this._previewTimeline = { ...tl, keys: tl.keys.map((x) => (x.id === id ? { ...x, ...patch } : x)) };
        this._previewTick++;
        this._rebuildPath(this._previewTimeline);
        this._rebuildCurveHandles(this._previewTimeline);
      }
    });
  }

  _buildShotHelpers() {
    const line = (color, opacity = 1) => new THREE.LineBasicMaterial({ color, transparent: true, opacity, depthTest: true });
    // camera body: frustum pyramid + "up" notch, drawn in the camera's local space
    this.rig = new THREE.Group();
    this.rigLines = new THREE.LineSegments(new THREE.BufferGeometry(), line(0x1c1c1a, 0.85));
    this.rig.add(this.rigLines);
    this.aimLine = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]), line(0xff5a1f, 0.6));
    this.targetDot = new THREE.Mesh(new THREE.SphereGeometry(0.06, 12, 8), new THREE.MeshBasicMaterial({ color: 0xff5a1f }));
    // Segments rather than one polyline, so the path can break at a cut instead of drawing the jump.
    this.path = new THREE.LineSegments(new THREE.BufferGeometry(), line(0xff5a1f, 0.7));
    this.targetPath = new THREE.LineSegments(new THREE.BufferGeometry(), line(0xff5a1f, 0.25));
    this.keyDots = new THREE.Group();
    // 3D curve tangent handles for the selected camera key (free view, smooth segments)
    const HANDLE_COLOR = 0x0ea5e9;
    this.handleLines = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: HANDLE_COLOR, transparent: true, opacity: 0.9, depthTest: false }));
    this.handleLines.renderOrder = 10;
    const hGeo = new THREE.SphereGeometry(0.11, 14, 10);
    this.handleInDot = new THREE.Mesh(hGeo, new THREE.MeshBasicMaterial({ color: HANDLE_COLOR, depthTest: false }));
    this.handleOutDot = new THREE.Mesh(hGeo, new THREE.MeshBasicMaterial({ color: HANDLE_COLOR, depthTest: false }));
    this.handleInDot.renderOrder = this.handleOutDot.renderOrder = 11;
    this.handleInDot.visible = this.handleOutDot.visible = this.handleLines.visible = false;
    // 3D Aim Target handle for a selected camera key that tracks an object (free view)
    this.keyAimLine = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]), new THREE.LineBasicMaterial({ color: 0x10b981, transparent: true, opacity: 0.85, depthTest: false }));
    this.keyAimLine.renderOrder = 10;
    this.keyAimDot = new THREE.Mesh(new THREE.SphereGeometry(0.12, 14, 10), new THREE.MeshBasicMaterial({ color: 0x10b981, depthTest: false }));
    this.keyAimDot.renderOrder = 12;
    this.keyAimLine.visible = this.keyAimDot.visible = false;
    this.helpers.add(this.rig, this.aimLine, this.targetDot, this.path, this.targetPath, this.keyDots, this.handleLines, this.handleInDot, this.handleOutDot, this.keyAimLine, this.keyAimDot);
    // The gizmo grabs this stand-in when a camera key is selected (and no object is). It is posed like the
    // camera at that key (a camera, so lookAt faces -Z and roll is a turn about its view axis): Move drags
    // the key's position (the aim point stays put), Rotate turns its aim and roll (the aim distance stays).
    this.keyProxy = new THREE.PerspectiveCamera(); this.keyProxy.name = 'key-proxy';
    // And this stand-in when one of the selected key's 3D curve tangent handles ('in' | 'out') is active.
    this.handleProxy = new THREE.Object3D(); this.handleProxy.name = 'handle-proxy';
    // And this stand-in when dragging the selected key's 3D Aim Target offset ('aim').
    this.aimProxy = new THREE.Object3D(); this.aimProxy.name = 'aim-proxy';
    this.scene.add(this.keyProxy, this.handleProxy, this.aimProxy);
  }

  // ---------- live Shot camera picture-in-picture viewer (Free view) ----------
  _buildPip() {
    const PIP_KEY = 'cc-pip-box';
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(PIP_KEY) || 'null'); } catch {}
    this._pipBox = {
      x: Number.isFinite(saved?.x) ? saved.x : 12,
      y: Number.isFinite(saved?.y) ? saved.y : 52,
      maxDim: Number.isFinite(saved?.maxDim) ? Math.max(140, Math.min(480, saved.maxDim)) : 270,
    };
    this._pipW = 160; this._pipH = 90;
    const saveBox = () => { try { localStorage.setItem(PIP_KEY, JSON.stringify(this._pipBox)); } catch {} };

    this.pipMeta = h('span.cc-mono.pip-meta');
    const toShotBtn = button({ icon: 'frame', kind: 'ghost', title: 'Switch to Shot view (C)', onClick: () => store.set({ view: 'shot' }) });
    toShotBtn.classList.add('pip-iconbtn');
    const closeBtn = button({ icon: 'close', kind: 'ghost', title: 'Hide camera preview (P)', onClick: () => store.set({ pip: false }) });
    closeBtn.classList.add('pip-iconbtn');
    const head = h('div.pip-head', { title: 'Drag to move camera preview' },
      h('span.pip-dot'), h('span.pip-title', {}, 'Shot'), this.pipMeta, toShotBtn, closeBtn);
    this.pipCanvas = h('canvas.pip-canvas', { title: 'Double-click to switch to Shot view (C)' });
    this.pipCtx = this.pipCanvas.getContext('2d');
    this.pipEmpty = h('div.pip-empty', { hidden: true }, 'No camera keys');
    const grip = h('div.pip-resize', { title: 'Drag to resize · double-click to reset' });
    this.pipBody = h('div.pip-body', {}, this.pipCanvas, this.pipEmpty, grip);
    this.pipPanel = h('div.cc-panel.pip-panel', { hidden: true }, head, this.pipBody);
    document.body.append(this.pipPanel);

    this.pipCanvas.addEventListener('dblclick', () => store.set({ view: 'shot' }));
    // drag header to move PiP anywhere on screen
    head.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target.closest('button')) return;
      e.preventDefault();
      head.setPointerCapture(e.pointerId);
      const sx = e.clientX, sy = e.clientY, x0 = this._pipBox.x, y0 = this._pipBox.y;
      this.pipPanel.classList.add('is-dragging');
      const onMove = (ev) => {
        this._pipBox.x = x0 + (ev.clientX - sx);
        this._pipBox.y = y0 + (ev.clientY - sy);
        this._layoutPip();
      };
      const onUp = () => {
        this.pipPanel.classList.remove('is-dragging');
        head.removeEventListener('pointermove', onMove);
        head.removeEventListener('pointerup', onUp);
        head.removeEventListener('pointercancel', onUp);
        saveBox();
      };
      head.addEventListener('pointermove', onMove);
      head.addEventListener('pointerup', onUp);
      head.addEventListener('pointercancel', onUp);
    });
    // drag bottom-right corner to resize PiP preserving exact shot aspect ratio
    grip.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault(); e.stopPropagation();
      grip.setPointerCapture(e.pointerId);
      const sx = e.clientX, sy = e.clientY, d0 = this._pipBox.maxDim;
      const onMove = (ev) => {
        const delta = Math.abs(ev.clientX - sx) > Math.abs(ev.clientY - sy) ? (ev.clientX - sx) : (ev.clientY - sy);
        this._pipBox.maxDim = Math.round(Math.max(140, Math.min(480, d0 + delta)));
        this._layoutPip();
      };
      const onUp = () => {
        grip.removeEventListener('pointermove', onMove);
        grip.removeEventListener('pointerup', onUp);
        grip.removeEventListener('pointercancel', onUp);
        saveBox();
      };
      grip.addEventListener('pointermove', onMove);
      grip.addEventListener('pointerup', onUp);
      grip.addEventListener('pointercancel', onUp);
    });
    grip.addEventListener('dblclick', (e) => { e.stopPropagation(); this._pipBox.maxDim = 270; this._layoutPip(); saveBox(); });
  }

  _updatePipVisibility() {
    if (!this.pipPanel) return;
    const show = store.state.view === 'free' && !!store.state.pip && !!store.doc;
    this.pipPanel.hidden = !show;
    if (show) {
      this._lastPipSig = '';
      this._layoutPip();
    }
  }

  _layoutPip() {
    if (!this.pipPanel || !store.doc) return;
    const aspect = Math.max(0.25, Math.min(4, store.doc.meta.width / store.doc.meta.height));
    const maxDim = this._pipBox.maxDim;
    const cw = aspect >= 1 ? maxDim : Math.round(maxDim * aspect);
    const ch = aspect >= 1 ? Math.round(maxDim / aspect) : maxDim;
    this._pipW = Math.max(84, cw);
    this._pipH = Math.max(84, ch);
    this.pipBody.style.width = `${this._pipW}px`;
    this.pipBody.style.height = `${this._pipH}px`;
    const headH = 26, pad = 6;
    const pw = this._pipW + pad * 2, ph = this._pipH + headH + pad * 2;
    const tl = document.getElementById('timeline');
    const maxY = (tl ? tl.getBoundingClientRect().top - 12 : innerHeight - 124) - ph;
    const x = Math.max(12, Math.min(innerWidth - pw - 12, this._pipBox.x));
    const y = Math.max(12, Math.min(Math.max(12, maxY), this._pipBox.y));
    this.pipPanel.style.left = `${Math.round(x)}px`;
    this.pipPanel.style.top = `${Math.round(y)}px`;
  }

  _ensureOff(width, height) {
    if (this.off?.renderer.getContext().isContextLost()) { this.off.renderer.dispose(); this.off = null; }
    if (!this.off) {
      const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true, logarithmicDepthBuffer: true });
      renderer.setPixelRatio(1);
      renderer.shadowMap.enabled = true;
      renderer.shadowMap.type = THREE.PCFShadowMap;
      this.off = { renderer, w: 0, h: 0, cam: new THREE.PerspectiveCamera(40, 1, 0.05, 2000) };
    }
    if (this.off.w !== width || this.off.h !== height) {
      this.off.renderer.setSize(width, height, false);
      this.off.w = width; this.off.h = height;
    }
    return this.off;
  }

  _renderPip() {
    if (!this.pipPanel || this.pipPanel.hidden || !store.doc || store.state.view !== 'free' || store.state.exporting) return;
    const hasKeys = store.doc.timeline.keys.length > 0;
    this.pipEmpty.hidden = hasKeys;
    this.pipCanvas.hidden = !hasKeys;
    if (!hasKeys) {
      if (this.pipMeta.textContent !== '') this.pipMeta.textContent = '';
      return;
    }
    const meta = `${Math.round(fovToLens(this.shotCam.fov))}mm · ${store.state.time.toFixed(2)}s`;
    if (this.pipMeta.textContent !== meta) this.pipMeta.textContent = meta;

    const dpr = Math.min(devicePixelRatio || 1, 2);
    const bw = Math.max(2, Math.round(this._pipW * dpr));
    const bh = Math.max(2, Math.round(this._pipH * dpr));
    const p = this.shotCam.position, q = this.shotCam.quaternion;
    const sig = `${store.rev}|${store.state.time.toFixed(4)}|${this._previewTick}|${p.x.toFixed(3)},${p.y.toFixed(3)},${p.z.toFixed(3)}|${q.x.toFixed(4)},${q.y.toFixed(4)},${q.z.toFixed(4)},${q.w.toFixed(4)}|${this.shotCam.fov.toFixed(3)}|${bw}x${bh}|${this.loading.size}|${store.doc.env.grid ? 1 : 0}`;
    if (sig === this._lastPipSig) return;
    this._lastPipSig = sig;

    if (this.pipCanvas.width !== bw || this.pipCanvas.height !== bh) {
      this.pipCanvas.width = bw;
      this.pipCanvas.height = bh;
    }
    const { renderer } = this._ensureOff(bw, bh);
    const aspect = store.doc.meta.width / store.doc.meta.height;
    if (Math.abs(this.shotCam.aspect - aspect) > 1e-4) { this.shotCam.aspect = aspect; this.shotCam.updateProjectionMatrix(); }
    const restore = [[this.helpers, this.helpers.visible], [this.gizmoHelper, this.gizmoHelper.visible]];
    this.helpers.visible = false;
    this.gizmoHelper.visible = false;
    const sel = store.state.selection && this.meshes.get(store.state.selection);
    if (sel) { sel.edges.material.color.set(0x000000); sel.edges.material.opacity = 0.22; this._tint(sel, false); }
    renderer.render(this.scene, this.shotCam);
    for (const [o, v] of restore) o.visible = v;
    if (sel) this._applySelection();
    this.pipCtx.drawImage(renderer.domElement, 0, 0, bw, bh);
  }

  _poseKeyProxy(k) {
    const p = this.keyProxy;
    const tl = store.doc?.timeline;
    const tgt = tl ? resolveKeyTarget(k, tl, k.t, store.doc?.objects) : k.target;
    p.position.fromArray(k.position);
    p.up.set(0, 1, 0);
    p.lookAt(...tgt);
    if (k.roll) p.rotateZ(k.roll * DEG);
    p.userData.id = k.id;
    p.userData.dist = Math.max(0.01, p.position.distanceTo(new THREE.Vector3(...tgt)));
  }

  /** The key's position, aim point and roll as the key handle now has them. */
  _keyPoseFromProxy() {
    const p = this.keyProxy;
    const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(p.quaternion);
    const target = p.position.clone().addScaledVector(fwd, p.userData.dist || 1);
    // roll = the handle's turn about its view axis, measured against a level camera aimed the same way
    const level = new THREE.PerspectiveCamera(); level.position.copy(p.position); level.lookAt(target);
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(p.quaternion).applyQuaternion(level.quaternion.clone().invert());
    const roll = Math.round(Math.atan2(-up.x, up.y) / DEG * 100) / 100;
    return { position: p.position.toArray().map(r3), target: target.toArray().map(r3), roll };
  }

  /** Is the pointer on the camera body (the rig at the playhead)? Free view only. */
  _onRig(e) {
    if (store.state.view !== 'free' || !this.rig.visible) return false;
    const rect = this.canvas.getBoundingClientRect(), v = this.rig.position.clone().project(this.freeCam);
    if (v.z < -1 || v.z > 1) return false;
    return Math.hypot(rect.left + (v.x + 1) / 2 * rect.width - e.clientX, rect.top + (1 - v.y) / 2 * rect.height - e.clientY) < 22;
  }

  /** Time on the drawn camera path under the pointer (within a few pixels), or null. Free view only. */
  _pathTimeAt(e) {
    const tl = store.doc?.timeline;
    if (!tl || store.state.view !== 'free' || !tl.keys.length) return null;
    const rect = this.canvas.getBoundingClientRect(), v = new THREE.Vector3();
    const N = Math.max(2, Math.ceil(tl.duration * 30));
    let best = null, bestD = 7; // px
    for (let i = 0; i <= N; i++) {
      const t = (i / N) * tl.duration, s = sampleCamera(tl, t, store.doc?.objects);
      if (!s) break;
      v.fromArray(s.position).project(this.freeCam);
      if (v.z < -1 || v.z > 1) continue;
      const d = Math.hypot(rect.left + (v.x + 1) / 2 * rect.width - e.clientX, rect.top + (1 - v.y) / 2 * rect.height - e.clientY);
      if (d < bestD) { best = t; bestD = d; }
    }
    return best;
  }

  /** Select the camera key at time t, adding one there (the camera's pose at t) when there is none. */
  async _selectKeyAt(t) {
    const tl = store.doc.timeline, half = 0.5 / (tl.fps || 24);
    const near = tl.keys.find((k) => Math.abs(k.t - t) < half);
    if (near) {
      const patch = { key: near.id, selection: null, activeHandle: null };
      if (store.state.snapKeys) { patch.playing = false; patch.time = near.t; patch.camDirty = false; }
      store.set(patch);
      return;
    }
    const s = sampleCamera(tl, t, store.doc?.objects);
    if (!s) return;
    const [r] = await store.op({ op: 'key.add', t: +t.toFixed(3), position: s.position.map(r3), target: s.target.map(r3), fov: s.fov, roll: s.roll || 0 }, 'key camera');
    store.set({ key: r.id, selection: null, activeHandle: null });
  }

  /** The camera key whose diamond is under the pointer (within a few pixels, nearest first), free view only. */
  _keyAtScreen(e) {
    const tl = store.doc?.timeline;
    if (!tl || store.state.view !== 'free') return null;
    const rect = this.canvas.getBoundingClientRect(), v = new THREE.Vector3();
    let best = null, bestD = 14; // px
    for (const k of tl.keys) {
      v.fromArray(k.position).project(this.freeCam);
      if (v.z < -1 || v.z > 1) continue; // behind the camera or past the far plane
      const d = Math.hypot(rect.left + (v.x + 1) / 2 * rect.width - e.clientX, rect.top + (1 - v.y) / 2 * rect.height - e.clientY);
      if (d < bestD) { best = k; bestD = d; }
    }
    return best;
  }

  /** Which 3D curve tangent handle ('in' | 'out') or aim target ('aim') on the selected key is under the pointer. */
  _handleAtScreen(e) {
    if (store.state.view !== 'free' || !store.state.key || store.state.selection) return null;
    const rect = this.canvas.getBoundingClientRect(), v = new THREE.Vector3();
    let best = null, bestD = 16; // px
    for (const [side, dot] of [['aim', this.keyAimDot], ['in', this.handleInDot], ['out', this.handleOutDot]]) {
      if (!dot.visible) continue;
      v.copy(dot.position).project(this.freeCam);
      if (v.z < -1 || v.z > 1) continue;
      const d = Math.hypot(rect.left + (v.x + 1) / 2 * rect.width - e.clientX, rect.top + (1 - v.y) / 2 * rect.height - e.clientY);
      if (d < bestD) { best = side; bestD = d; }
    }
    return best;
  }

  /** Draw the selected camera key's 3D Bezier curve handles (in/out) and tracked Aim target handle in free view. */
  _rebuildCurveHandles(tl = this._previewTimeline || store.doc?.timeline) {
    const id = store.state.key;
    const show = !!tl && !!id && !store.state.selection && store.state.view === 'free';
    if (!show) {
      this.handleInDot.visible = this.handleOutDot.visible = this.handleLines.visible = false;
      this.keyAimLine.visible = this.keyAimDot.visible = false;
      return;
    }
    const k = tl.keys.find((x) => x.id === id);
    const active = store.state.activeHandle;
    // 3D Aim Target handle when this key tracks an object
    if (k?.aimObject && store.object(k.aimObject)) {
      const tgt = resolveKeyTarget(k, tl, k.t, store.doc?.objects);
      const kp = new THREE.Vector3(...k.position), tp = new THREE.Vector3(...tgt);
      this.keyAimDot.position.copy(tp);
      this.keyAimDot.visible = true;
      this.keyAimDot.material.color.setHex(active === 'aim' ? 0xff5a1f : 0x10b981);
      this.keyAimLine.geometry.setFromPoints([kp, tp]);
      this.keyAimLine.material.color.setHex(active === 'aim' ? 0xff5a1f : 0x10b981);
      this.keyAimLine.visible = true;
    } else {
      this.keyAimLine.visible = this.keyAimDot.visible = false;
    }

    const h = k && keyPositionHandles(tl, id);
    if (!k || !h || (!h.hasIn && !h.hasOut)) {
      this.handleInDot.visible = this.handleOutDot.visible = this.handleLines.visible = false;
      return;
    }
    const kp = new THREE.Vector3(...k.position);
    const pts = [];
    const baseCol = h.broken ? 0xf59e0b : 0x0ea5e9;
    this.handleLines.material.color.setHex(baseCol);
    if (h.hasIn && h.in) {
      const pIn = new THREE.Vector3(k.position[0] + h.in[0], k.position[1] + h.in[1], k.position[2] + h.in[2]);
      this.handleInDot.position.copy(pIn);
      this.handleInDot.visible = true;
      this.handleInDot.material.color.setHex(active === 'in' ? 0xff5a1f : baseCol);
      pts.push(kp.clone(), pIn);
    } else this.handleInDot.visible = false;
    if (h.hasOut && h.out) {
      const pOut = new THREE.Vector3(k.position[0] + h.out[0], k.position[1] + h.out[1], k.position[2] + h.out[2]);
      this.handleOutDot.position.copy(pOut);
      this.handleOutDot.visible = true;
      this.handleOutDot.material.color.setHex(active === 'out' ? 0xff5a1f : baseCol);
      pts.push(kp.clone(), pOut);
    } else this.handleOutDot.visible = false;
    this.handleLines.geometry.dispose();
    this.handleLines.geometry = new THREE.BufferGeometry().setFromPoints(pts);
    this.handleLines.visible = pts.length > 0;
  }

  _updateHandleScales() {
    for (const dot of [this.handleInDot, this.handleOutDot, this.keyAimDot]) {
      if (!dot.visible) continue;
      const dist = this.freeCam.position.distanceTo(dot.position);
      const s = Math.max(0.65, Math.min(3.0, dist * 0.14));
      dot.scale.setScalar(s);
    }
  }

  /** Put the gizmo on the selected camera key (or its active 3D curve / aim handle) in free view, or take it off. */
  _applyKeyGizmo() {
    const k = store.state.key && store.doc?.timeline?.keys.find((x) => x.id === store.state.key);
    const on = k && !store.state.selection && store.state.view === 'free';
    if (on && store.state.activeHandle === 'aim') {
      if (k.aimObject && store.object(k.aimObject)) {
        if (this.dragging && this.gizmo.object === this.aimProxy) return;
        const tgt = resolveKeyTarget(k, store.doc.timeline, k.t, store.doc.objects);
        this.aimProxy.position.fromArray(tgt);
        this.aimProxy.userData.id = k.id;
        if (this.gizmo.object !== this.aimProxy) this.gizmo.attach(this.aimProxy);
        this.gizmo.setMode('translate');
        this.keyProxy.userData.id = null;
        this.handleProxy.userData.id = null;
        return;
      }
      store.set({ activeHandle: null });
    }
    if (on && store.state.activeHandle) {
      const side = store.state.activeHandle;
      const h = keyPositionHandles(store.doc.timeline, k.id);
      const vec = side === 'in' ? (h.hasIn ? h.in : null) : (h.hasOut ? h.out : null);
      if (vec) {
        if (this.dragging && this.gizmo.object === this.handleProxy) return;
        this.handleProxy.position.set(k.position[0] + vec[0], k.position[1] + vec[1], k.position[2] + vec[2]);
        this.handleProxy.userData.id = k.id;
        this.handleProxy.userData.side = side;
        if (this.gizmo.object !== this.handleProxy) this.gizmo.attach(this.handleProxy);
        this.gizmo.setMode('translate');
        this.keyProxy.userData.id = null;
        this.aimProxy.userData.id = null;
        return;
      }
      store.set({ activeHandle: null });
    }
    if (on) {
      if (this.dragging && this.gizmo.object === this.keyProxy) return;
      this._poseKeyProxy(k);
      if (this.gizmo.object !== this.keyProxy) this.gizmo.attach(this.keyProxy);
      this.gizmo.setMode(keyMode());
      this.handleProxy.userData.id = null;
      this.handleProxy.userData.side = null;
      this.aimProxy.userData.id = null;
    } else if (this.gizmo.object === this.keyProxy || this.gizmo.object === this.handleProxy || this.gizmo.object === this.aimProxy) {
      this.gizmo.detach();
      this.gizmo.setMode(store.state.gizmo);
      this.keyProxy.userData.id = null;
      this.handleProxy.userData.id = null;
      this.handleProxy.userData.side = null;
      this.aimProxy.userData.id = null;
    }
  }

  _bindPicking() {
    const ray = new THREE.Raycaster();
    let down = null;
    this._on('pointerdown', (e) => {
      down = (this.gizmo.axis && this.gizmo.object) ? null : { x: e.clientX, y: e.clientY, button: e.button };
    });
    this._on('pointerup', (e) => {
      if (!down || down.button !== 0 || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4 || this.dragging) { down = null; return; }
      down = null;
      // In free view, camera handles come before aiming: a 3D curve handle selects that handle; a key's
      // diamond selects that key (and snaps the playhead to it when snap is on); the camera body selects
      // the key at the playhead; a click on the path adds a key there.
      if (!(e.ctrlKey || e.metaKey)) {
        const handleSide = this._handleAtScreen(e);
        if (handleSide) { store.set({ activeHandle: handleSide, selection: null }); return; }
        const key = this._keyAtScreen(e);
        if (key) {
          const patch = { key: key.id, selection: null, activeHandle: null };
          if (store.state.snapKeys) { patch.playing = false; patch.time = key.t; patch.camDirty = false; }
          store.set(patch);
          return;
        }
        if (this._onRig(e)) { this._selectKeyAt(store.state.time).catch(() => {}); return; }
        const pt = this._pathTimeAt(e);
        if (pt != null) { this._selectKeyAt(pt).catch(() => {}); return; }
      }
      const rect = this.canvas.getBoundingClientRect();
      const ndc = new THREE.Vector2(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
      ray.setFromCamera(ndc, this.activeCam);
      const hit = ray.intersectObjects(this._pickables(), false)[0];
      // Ctrl/Cmd-click selects (or clears the selection on empty space). Plain click aims the camera
      // at the clicked point: the object surface, else the ground.
      if (e.ctrlKey || e.metaKey) { store.set({ selection: hit ? hit.object.userData.id : null }); return; }
      const point = hit ? hit.point : ray.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), new THREE.Vector3());
      if (point && point.distanceTo(this.activeCam.position) < 1500) this.aimAt(point);
    });
    // On macOS Ctrl-click also fires a context menu: suppress it over the canvas.
    this._on('contextmenu', (e) => { if (e.ctrlKey) e.preventDefault(); });
    this._on('dblclick', (e) => {
      const hs = this._handleAtScreen(e);
      if (hs && store.state.key) {
        if (hs === 'aim') {
          const k = store.keyById(store.state.key);
          const obj = k?.aimObject && store.object(k.aimObject);
          if (obj) {
            const h = objectHeight(obj);
            const off = [0, r3(h * (obj.type === 'person' ? 0.72 : 0.5)), 0];
            const pos = sampleObject(obj, store.doc.timeline, k.t).position;
            const tgt = [r3(pos[0] + off[0]), r3(pos[1] + off[1]), r3(pos[2] + off[2])];
            store.op({ op: 'key.update', id: store.state.key, aimOffset: off, target: tgt }, 'reset aim offset').catch(() => {});
          }
          return;
        }
        const patch = hs === 'in' ? { handleIn: null } : { handleOut: null };
        store.op({ op: 'key.update', id: store.state.key, ...patch }, 'reset curve handle').catch(() => {});
        return;
      }
      if (store.state.selection) this.frame(store.state.selection);
    });
  }

  // Ctrl/Cmd + scroll (and trackpad pinch, which browsers send as ctrl + wheel) changes the focal length
  // instead of dollying. It edits what the timeline's lens field edits: in free view the work camera's
  // lens, plus the selected key's (one undo step per gesture); in shot view it hand-frames the shot
  // camera like orbit and scroll do there, so press K to key it.
  _bindLensWheel() {
    let commit = null;
    this._on('wheel', (e) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      e.stopImmediatePropagation(); // keep OrbitControls from also zooming
      const dy = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1);
      // ~8% per mouse-wheel notch; pinch sends many small deltas, so it scales smoothly
      const step = Math.max(-0.08, Math.min(0.08, dy * 0.01));
      const cam = this.activeCam;
      const mm = Math.max(LENS.min, Math.min(LENS.max, fovToLens(cam.fov) * Math.exp(-step)));
      const fov = +lensToFov(mm).toFixed(3);
      if (Math.abs(fov - cam.fov) < 1e-3) return;
      if (store.state.view === 'shot') {
        if (store.state.playing) store.set({ playing: false });
        cam.fov = fov; cam.updateProjectionMatrix();
        store.set({ camDirty: true });
        if (store.state.autoKey) this.scheduleAutoKey(250);
      } else {
        this.setFreeFov(fov);
        const id = store.state.key;
        if (id) {
          clearTimeout(commit);
          commit = setTimeout(() => store.op({ op: 'key.update', id, fov: +this.freeCam.fov.toFixed(3) }, 'edit key').catch(() => {}), 250);
        }
      }
      store.emit('state', { lens: true }); // refresh the lens field
    }, { capture: true, passive: false });
  }

  // Fly with the keyboard: W A S D move, Q / E go down / up, Z / X roll, Shift is faster, Alt slower.
  // It works on its own (good on a trackpad: drag still orbits around the aim point ahead), and while
  // the right mouse button is held the mouse looks around too, the arrow keys fly as well, and scroll
  // sets the fly speed. Right-drag without a fly key still pans. In shot view it hand-frames the shot
  // camera like orbit does, so press K to key it.
  _bindFly() {
    const MOVE = {
      KeyW: [0, 0, 1], ArrowUp: [0, 0, 1], KeyS: [0, 0, -1], ArrowDown: [0, 0, -1],
      KeyA: [-1, 0, 0], ArrowLeft: [-1, 0, 0], KeyD: [1, 0, 0], ArrowRight: [1, 0, 0],
      KeyQ: [0, -1, 0], KeyE: [0, 1, 0],
      KeyZ: [0, 0, 0], KeyX: [0, 0, 0], // roll left / right, see _stepFly
    };
    let speed = 4; try { speed = +localStorage.getItem('cc-flyspeed') || 4; } catch {}
    const fly = this.fly = { held: false, active: false, look: false, keys: new Set(), speed, last: 0, MOVE };
    const orbitsOn = () => {
      this.freeOrbit.enabled = store.state.view === 'free' && !this.dragging;
      this.shotOrbit.enabled = store.state.view === 'shot' && !this.dragging;
    };
    const start = () => {
      if (!fly.active) {
        fly.active = true; fly.last = performance.now();
        this.aim = null;
        if (store.state.view === 'shot') { if (store.state.playing) store.set({ playing: false }); store.set({ camDirty: true }); }
      }
      // right button held: the mouse looks instead of panning. The orbit is turned back on before its
      // own pointerup runs (on the document).
      if (fly.held && !fly.look) { fly.look = true; this.activeOrbit.enabled = false; this.canvas.style.cursor = 'none'; }
    };
    const endLook = () => {
      fly.held = false;
      if (fly.look) { fly.look = false; orbitsOn(); this.canvas.style.cursor = ''; }
      if (!fly.keys.size) {
        fly.active = false;
        if (store.state.view === 'shot' && store.state.autoKey && store.state.camDirty) this.scheduleAutoKey(180);
      }
    };
    const stop = () => { fly.keys.clear(); endLook(); };
    this._on('pointerdown', (e) => { if (e.button === 2) fly.held = true; });
    this._on('pointerup', (e) => { if (e.button === 2) endLook(); });
    this._on('pointercancel', stop);
    addEventListener('blur', stop);
    // capture on window, so fly keys never reach the scene shortcuts
    const mods = (e) => { fly.shift = e.shiftKey; fly.alt = e.altKey; };
    addEventListener('keydown', mods, true);
    addEventListener('keyup', mods, true);
    addEventListener('keydown', (e) => {
      if (!MOVE[e.code] || e.metaKey || e.ctrlKey || e.target.closest?.('input, select, textarea, [contenteditable]')) return;
      if (e.code.startsWith('Arrow') && !fly.held) return; // arrows step frames unless the right button is held
      if (e.shiftKey && e.code === 'KeyD' && !fly.active) return; // Shift D duplicates; Shift only speeds up a flight already going
      e.preventDefault(); e.stopImmediatePropagation();
      fly.keys.add(e.code); start();
    }, true);
    addEventListener('keyup', (e) => {
      if (!fly.keys.delete(e.code)) return;
      e.preventDefault();
      if (!fly.keys.size && !fly.held) {
        fly.active = false;
        if (store.state.view === 'shot' && store.state.autoKey && store.state.camDirty) this.scheduleAutoKey(180);
      }
    }, true);
    // mouse look while flying: turn the aim point around the camera
    addEventListener('pointermove', (e) => {
      mods(e);
      if (!fly.look) return;
      const cam = this.activeCam, orbit = this.activeOrbit;
      const off = orbit.target.clone().sub(cam.position);
      const dist = Math.max(0.5, off.length());
      const sph = new THREE.Spherical().setFromVector3(off);
      sph.theta -= e.movementX * 0.003;
      sph.phi = Math.max(0.05, Math.min(Math.PI - 0.05, sph.phi + e.movementY * 0.003));
      sph.radius = dist;
      orbit.target.copy(cam.position).add(new THREE.Vector3().setFromSpherical(sph));
      orbit.update();
    });
    // scroll while the right button is held sets the fly speed instead of dollying
    this._on('wheel', (e) => {
      if (!fly.held || e.ctrlKey || e.metaKey) return;
      e.preventDefault(); e.stopImmediatePropagation();
      fly.speed = Math.max(0.25, Math.min(100, fly.speed * (e.deltaY < 0 ? 1.25 : 0.8)));
      try { localStorage.setItem('cc-flyspeed', String(fly.speed)); } catch {}
      fly.toast?.remove(); // one toast that follows the wheel, not a stack of them
      fly.toast = toast(`Fly speed ${fly.speed < 10 ? fly.speed.toFixed(1) : Math.round(fly.speed)} m/s`, { ms: 1200 });
    }, { capture: true, passive: false });
  }

  _stepFly() {
    const fly = this.fly;
    if (!fly?.active) return;
    const now = performance.now(), dt = Math.min(0.1, (now - fly.last) / 1000);
    fly.last = now;
    if (!fly.keys.size) return;
    // Z / X roll the camera (Dutch tilt), 45°/s (Shift 4x, Alt 1/4)
    const rollDir = (fly.keys.has('KeyX') ? 1 : 0) - (fly.keys.has('KeyZ') ? 1 : 0);
    if (rollDir) {
      const shot = store.state.view === 'shot';
      const r = (shot ? this.shotRoll : this.freeRoll) + rollDir * 45 * (fly.shift ? 4 : fly.alt ? 0.25 : 1) * dt;
      this.setRoll(r);
      if (now - (fly.rollEmit || 0) > 100) { fly.rollEmit = now; store.emit('state', { lens: true }); } // refresh the roll field
    }
    const v = new THREE.Vector3();
    for (const c of fly.keys) v.add(new THREE.Vector3().fromArray(fly.MOVE[c]));
    if (!v.lengthSq()) return;
    const cam = this.activeCam, orbit = this.activeOrbit;
    const fwd = orbit.target.clone().sub(cam.position).normalize();
    const right = new THREE.Vector3().crossVectors(fwd, new THREE.Vector3(0, 1, 0)).normalize();
    const step = fly.speed * (fly.shift ? 4 : fly.alt ? 0.25 : 1) * dt;
    const d = fwd.multiplyScalar(v.z).add(right.multiplyScalar(v.x)).add(new THREE.Vector3(0, v.y, 0)).normalize().multiplyScalar(step);
    cam.position.add(d); orbit.target.add(d);
    orbit.update();
  }

  // Cinema 4D viewport navigation:
  //   Hold 1 + drag (or Alt + Middle-drag): Pan
  //   Hold 2 + drag (or Alt + Right-drag):  Zoom / Dolly
  //   Hold 3 + drag (or Alt + Left-drag):   Orbit
  // Tapping 1 / 2 / 3 without dragging keeps Blockout's Move / Rotate / Scale gizmo switch;
  // starting a 1 / 2 / 3 drag restores the gizmo that was active before the key went down.
  _bindC4DNav() {
    const nav = this.c4dNav = { key: null, prevGizmo: null, drag: null };
    const endDrag = () => {
      if (!nav.drag) return;
      const wasShot = store.state.view === 'shot';
      nav.drag = null;
      this.canvas.style.cursor = '';
      this.freeOrbit.enabled = store.state.view === 'free' && !this.dragging;
      this.shotOrbit.enabled = store.state.view === 'shot' && !this.dragging;
      if (wasShot && store.state.autoKey && store.state.camDirty) this.commitAutoKey();
    };
    addEventListener('keydown', (e) => {
      if (e.repeat || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (e.target.closest?.('input, select, textarea, [contenteditable]')) return;
      if (e.key === '1' || e.key === '2' || e.key === '3') {
        nav.key = e.key;
        nav.prevGizmo = store.state.gizmo;
      }
    }, true);
    addEventListener('keyup', (e) => {
      if (e.key === nav.key) { nav.key = null; nav.prevGizmo = null; }
    }, true);
    addEventListener('blur', () => { nav.key = null; nav.prevGizmo = null; endDrag(); });

    this._on('pointerdown', (e) => {
      let mode = null;
      if (nav.key === '1' && e.button === 0) mode = 'pan';
      else if (nav.key === '2' && e.button === 0) mode = 'zoom';
      else if (nav.key === '3' && e.button === 0) mode = 'orbit';
      else if (e.altKey) {
        if (e.button === 0) mode = 'orbit';
        else if (e.button === 1) mode = 'pan';
        else if (e.button === 2) mode = 'zoom';
      }
      if (!mode) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (nav.key && nav.prevGizmo && store.state.gizmo !== nav.prevGizmo) {
        store.set({ gizmo: nav.prevGizmo });
      }
      this.aim = null;
      this.freeOrbit.enabled = false;
      this.shotOrbit.enabled = false;
      if (store.state.view === 'shot') {
        if (store.state.playing) store.set({ playing: false });
        store.set({ camDirty: true });
      }
      nav.drag = { mode, x: e.clientX, y: e.clientY, pointerId: e.pointerId };
      try { this.canvas.setPointerCapture?.(e.pointerId); } catch {}
      this.canvas.style.cursor = mode === 'pan' ? 'grabbing' : mode === 'zoom' ? 'ns-resize' : 'move';
    }, { capture: true });

    this._on('pointermove', (e) => {
      if (!nav.drag) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const dx = e.clientX - nav.drag.x, dy = e.clientY - nav.drag.y;
      nav.drag.x = e.clientX; nav.drag.y = e.clientY;
      const cam = this.activeCam, orbit = this.activeOrbit;
      const off = cam.position.clone().sub(orbit.target);
      const dist = Math.max(0.15, off.length());
      if (nav.drag.mode === 'orbit') {
        const sph = new THREE.Spherical().setFromVector3(off);
        sph.theta -= dx * 0.006;
        sph.phi = Math.max(0.04, Math.min(Math.PI - 0.04, sph.phi - dy * 0.006));
        sph.radius = dist;
        cam.position.copy(orbit.target).add(new THREE.Vector3().setFromSpherical(sph));
      } else if (nav.drag.mode === 'pan') {
        const right = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 0).normalize();
        const up = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 1).normalize();
        const scale = dist * 0.0018;
        const move = right.multiplyScalar(-dx * scale).addScaledVector(up, dy * scale);
        cam.position.add(move);
        orbit.target.add(move);
      } else if (nav.drag.mode === 'zoom') {
        const nextDist = Math.max(0.15, Math.min(800, dist * Math.exp((dy - dx * 0.5) * 0.006)));
        cam.position.copy(orbit.target).addScaledVector(off.normalize(), nextDist);
      }
      orbit.update();
    }, { capture: true });

    this._on('pointerup', (e) => {
      if (!nav.drag) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      try { this.canvas.releasePointerCapture?.(nav.drag.pointerId); } catch {}
      endDrag();
    }, { capture: true });
    this._on('pointercancel', endDrag, { capture: true });
    this._on('contextmenu', (e) => { if (e.altKey) e.preventDefault(); }, { capture: true });
  }

  get activeCam() { return store.state.view === 'shot' ? this.shotCam : this.freeCam; }
  get activeOrbit() { return store.state.view === 'shot' ? this.shotOrbit : this.freeOrbit; }

  // ---------- layout ----------
  layout() {
    const W = innerWidth, H = innerHeight;
    const shot = store.state.view === 'shot' && !!store.doc;
    // The canvas always fills the window. In shot view the shot frame is a rect inside it, kept clear of
    // the floating UI, and the shot camera's projection is widened past that rect (a view offset), so the
    // frame shows exactly the shot and the rest of the window shows the overscan around it.
    Object.assign(this.stage.style, { left: '0px', top: '0px', width: `${W}px`, height: `${H}px` });
    this.stage.classList.toggle('is-shot', shot);
    this.renderer.setSize(W, H, true);
    this.freeCam.aspect = W / H; this.freeCam.updateProjectionMatrix();
    this.shotCam.aspect = store.doc ? store.doc.meta.width / store.doc.meta.height : W / H;
    this.frameEl.hidden = !shot;
    if (shot) {
      const A = this.shotCam.aspect;
      const chatW = document.getElementById('prompt')?.offsetWidth || 0; // the chat panel can be dragged wider or narrower
      const right = store.state.chat ? (chatW && chatW < W / 2 ? chatW + 24 : SAFE.chat) : SAFE.side;
      const tl = document.getElementById('timeline'); // the timeline grows with the audio lane
      const bottom = tl ? Math.max(SAFE.bottom, innerHeight - tl.getBoundingClientRect().top + 12) : SAFE.bottom;
      // a video with an original to compare (an upscale) gets a Wipe / Beside shot switch under the pair
      const below = store.state.beside?.compare ? 40 : 0;
      const aw = W - SAFE.side - right, ah = H - SAFE.top - bottom - below;
      const V = store.state.beside?.aspect; // a chat video beside the frame: the two the same height, centred together
      const pw = V ? A + V : A, gap = V ? SAFE.gap : 0;
      let h = Math.min(ah, (aw - gap) / pw);
      const w = h * A;
      const x = SAFE.side + (aw - h * pw - gap) / 2, y = SAFE.top + (ah - h) / 2;
      this.besideRect = V ? { x: x + w + gap, y, w: h * V, h } : null;
      this.switchAt = below ? { x: x + (h * pw + gap) / 2, y: y + h + 8 } : null;
      this.shotFrame = { x, y, w, h };
      Object.assign(this.frameEl.style, { left: `${x}px`, top: `${y}px`, width: `${w}px`, height: `${h}px` });
      // the frame is the camera's full view; the window is that view extended on every side
      this.shotCam.setViewOffset(w, h, -x, -y, W, H);
    } else {
      this.shotFrame = null;
      this.besideRect = null;
      this.switchAt = null;
      this.shotCam.clearViewOffset();
    }
    this.shotCam.updateProjectionMatrix();
    this._layoutPip();
    this.onLayout?.(this);
  }

  _applyView() {
    const shot = store.state.view === 'shot';
    // Coming back to free with a key selected: pick up where the shot camera was (position, aim, lens),
    // so free view continues from the shot instead of jumping back to the old work view.
    if (!shot && this._lastView === 'shot' && store.state.key) {
      this.freeCam.position.copy(this.shotCam.position);
      this.freeOrbit.target.copy(this.shotOrbit.target);
      this.freeCam.up.set(0, 1, 0);
      this.setFreeFov(this.shotCam.fov);
      this.freeRoll = this.shotRoll;
      this.freeOrbit.update();
    }
    this._lastView = store.state.view;
    this.freeOrbit.enabled = !shot;
    this.shotOrbit.enabled = shot;
    this.gizmo.camera = this.activeCam;
    this.helpers.visible = !shot;
    if (shot && store.state.activeHandle) store.set({ activeHandle: null });
    this._rebuildCurveHandles();
    this._applyKeyGizmo(); // key handles live in free view only, with the path
    this._updatePipVisibility();
    store.set({ camDirty: false });
    this.layout();
  }

  // ---------- document sync ----------
  sync(doc) {
    const env = doc.env;
    const bg = new THREE.Color(env.background);
    this.scene.background = bg;
    document.documentElement.style.setProperty('--cc-bg', env.background);
    this.groundMat.color.copy(bg).multiplyScalar(0.93);
    this.ground.visible = env.ground;
    this.grid.visible = env.grid;
    this.scene.fog = env.fog > 0 ? new THREE.FogExp2(bg, env.fog) : null;
    this.sun.position.fromArray(env.sun).normalize().multiplyScalar(40);

    const seen = new Set();
    for (const o of doc.objects) {
      seen.add(o.id);
      let m = this.meshes.get(o.id);
      // a person without its own detail follows the scene's env.people
      const params = o.type === 'person' ? { ...o.params, detail: o.params.detail ?? env.people ?? 'low' } : o.params;
      // a model reloads only when its file changes (offset and speed are applied each frame)
      const geoKey = o.type === 'model' ? `model:${params.file}` : o.type + JSON.stringify(params);
      if (!m) {
        const mat = new THREE.MeshStandardMaterial({ roughness: 0.92, metalness: 0, color: o.color });
        const mesh = new THREE.Mesh(new THREE.BufferGeometry(), mat);
        mesh.castShadow = mesh.receiveShadow = true;
        const edges = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.22 }));
        mesh.add(edges);
        this.objects.add(mesh);
        m = { mesh, edges, geoKey: null };
        this.meshes.set(o.id, m);
      }
      const { mesh, edges } = m;
      mesh.userData.id = o.id;
      mesh.name = o.name;
      if (m.geoKey !== geoKey) {
        mesh.geometry.dispose(); edges.geometry.dispose();
        mesh.geometry = buildGeometry(o.type, params);
        // the low-detail person paints its face in vertex colours, multiplied by the object's colour
        mesh.material.vertexColors = !!mesh.geometry.attributes.color;
        mesh.material.needsUpdate = true;
        // A body's fine creases would draw as stray lines, so people (and imported models) show selection
        // with a tint instead.
        m.tint = o.type === 'person' || o.type === 'model';
        if (o.type === 'model') this._loadModel(o.id, m, params.file); else this._dropModel(m);
        edges.geometry = m.tint ? new THREE.BufferGeometry() : new THREE.EdgesGeometry(mesh.geometry, 28);
        m.geoKey = geoKey;
      }
      mesh.material.color.set(o.color);
      const op = o.opacity ?? 1;
      if (mesh.material.opacity !== op || mesh.material.transparent !== op < 1) {
        mesh.material.opacity = op; mesh.material.transparent = op < 1; mesh.material.depthWrite = op >= 1;
        mesh.castShadow = op >= 1; mesh.material.needsUpdate = true;
      }
      if (!(this.dragging && this.gizmo.object === mesh)) {
        mesh.position.fromArray(o.position);
        mesh.rotation.set(o.rotation[0] * DEG, o.rotation[1] * DEG, o.rotation[2] * DEG, 'XYZ');
        mesh.scale.fromArray(o.scale);
      }
    }
    for (const [id, m] of this.meshes) {
      if (seen.has(id)) continue;
      if (this.gizmo.object === m.mesh) this.gizmo.detach();
      this._dropModel(m);
      m.mesh.geometry.dispose(); m.edges.geometry.dispose(); m.mesh.material.dispose();
      this.objects.remove(m.mesh);
      this.meshes.delete(id);
    }
    if (store.state.selection && !this.meshes.has(store.state.selection)) store.set({ selection: null });
    this._applySelection();
    this._rebuildPath();
    this._rebuildCurveHandles();
    this._updatePipVisibility();
    this.layout();
  }

  _applySelection() {
    const id = store.state.selection;
    for (const [mid, m] of this.meshes) {
      const sel = mid === id;
      m.edges.material.color.set(sel ? ACCENT : 0x000000);
      m.edges.material.opacity = sel ? 1 : 0.22;
      this._tint(m, sel && m.tint);
    }
    const m = id && this.meshes.get(id);
    if (m) {
      if (store.state.activeHandle) store.set({ activeHandle: null });
      this.gizmo.attach(m.mesh);
      this.gizmo.setMode(store.state.gizmo);
    } else if (this.gizmo.object !== this.keyProxy && this.gizmo.object !== this.handleProxy && this.gizmo.object !== this.aimProxy) this.gizmo.detach();
    this._rebuildObjPath();
    this._rebuildCurveHandles();
    this._applyKeyGizmo();
  }

  _commitTransform() {
    const mesh = this.gizmo.object;
    if (!mesh) return;
    if (mesh === this.aimProxy) {
      const id = mesh.userData.id, patch = this._aimDragPatch;
      this._previewTimeline = null;
      this._aimDragPatch = null;
      if (id && patch) store.op({ op: 'key.update', id, ...patch }, 'adjust camera aim offset').catch(() => {});
      return;
    }
    if (mesh === this.handleProxy) {
      const id = mesh.userData.id, patch = this._handleDragPatch;
      this._previewTimeline = null;
      this._handleDragStart = null;
      this._handleDragPatch = null;
      if (id && patch) store.op({ op: 'key.update', id, ...patch }, 'adjust camera curve').catch(() => {});
      return;
    }
    if (mesh === this.keyProxy) {
      const id = mesh.userData.id, pose = this._keyDragPatch || this._keyPoseFromProxy();
      this._previewTimeline = null;
      this._keyDragPatch = null;
      if (id) store.op({ op: 'key.update', id, ...pose }, `${keyMode() === 'rotate' ? 'turn' : 'move'} key ${id}`).catch(() => {});
      return;
    }
    const id = mesh.userData.id;
    const o = store.object(id);
    store.op({
      // an animated object gets a key at the playhead instead (adds one, or updates the key there)
      ...(o?.anim?.length ? { op: 'anim.key', t: +store.state.time.toFixed(3) } : { op: 'update' }), id,
      position: mesh.position.toArray().map(r3),
      rotation: [mesh.rotation.x, mesh.rotation.y, mesh.rotation.z].map((v) => Math.round((v / DEG) * 100) / 100),
      scale: mesh.scale.toArray().map(r3),
    }, `move ${id}`).catch(() => {});
  }

  /** Draw the camera path and key diamonds (tl: a preview timeline while a key is being dragged). */
  _rebuildPath(tl = store.doc?.timeline) {
    if (!tl) return;
    const N = Math.max(2, Math.ceil(tl.duration * 30));
    const keys = [...tl.keys].sort((a, b) => a.t - b.t);
    const pts = [], tps = [];
    let prev = null;
    for (let i = 0; i <= N; i++) {
      const s = sampleCamera(tl, (i / N) * tl.duration, store.doc?.objects);
      if (!s) break;
      // During a hold the camera stands still and then cuts: draw no line across the jump (also when
      // the two keys of a cut are closer together than one sample).
      if (prev && !keys.slice(prev.segment, Math.max(prev.segment + 1, s.segment)).some(isCut)) {
        pts.push(new THREE.Vector3(...prev.position), new THREE.Vector3(...s.position));
        tps.push(new THREE.Vector3(...prev.target), new THREE.Vector3(...s.target));
      }
      prev = s;
    }
    this.path.geometry.dispose(); this.path.geometry = new THREE.BufferGeometry().setFromPoints(pts);
    this.targetPath.geometry.dispose(); this.targetPath.geometry = new THREE.BufferGeometry().setFromPoints(tps);
    this.keyDots.clear();
    for (const k of tl.keys) {
      const sel = k.id === store.state.key;
      const dot = new THREE.Mesh(new THREE.OctahedronGeometry(sel ? 0.16 : 0.11), new THREE.MeshBasicMaterial({ color: sel ? 0xff5a1f : 0x1c1c1a }));
      dot.position.fromArray(k.position);
      this.keyDots.add(dot);
    }
    this._rebuildCurveHandles(tl);
  }

  // ---------- camera ----------
  /** Put a camera at the timeline pose for time t. */
  poseCamera(cam, t, orbit, timeline = store.doc.timeline) {
    const s = sampleCamera(timeline, t, store.doc?.objects);
    if (!s) return null;
    cam.position.fromArray(s.position);
    cam.up.set(0, 1, 0);
    cam.lookAt(...s.target);
    if (s.roll) cam.rotateZ(s.roll * DEG);
    if (cam === this.shotCam) this.shotRoll = s.roll || 0;
    if (cam.fov !== s.fov) { cam.fov = s.fov; cam.updateProjectionMatrix(); }
    if (orbit) orbit.target.fromArray(s.target);
    return s;
  }

  /** Roll (degrees) of the camera you look through. In shot view it hand-frames the shot camera: press K to key it. */
  setRoll(deg) {
    const r = Math.round(Math.max(-180, Math.min(180, deg)) * 100) / 100;
    if (store.state.view === 'shot') {
      if (store.state.playing) store.set({ playing: false });
      this.shotRoll = r;
      if (!store.state.camDirty) store.set({ camDirty: true });
    } else this.freeRoll = r;
  }

  _applyRoll(cam, orbit, roll) {
    cam.up.set(0, 1, 0);
    cam.lookAt(orbit.target);
    if (roll) cam.rotateZ(roll * DEG);
  }

  /** Field of view of the free (work) camera, so it can look through the same lens as the shot. */
  setFreeFov(fov) {
    if (!(fov > 0) || Math.abs(this.freeCam.fov - fov) < 1e-3) return;
    this.freeCam.fov = fov; this.freeCam.updateProjectionMatrix();
  }

  /** Current pose of the camera the user is looking through. */
  getPose() {
    const shot = store.state.view === 'shot';
    const cam = this.activeCam, orbit = this.activeOrbit;
    return { position: cam.position.toArray().map(r3), target: orbit.target.toArray().map(r3), fov: Math.round(cam.fov * 100) / 100, roll: Math.round((shot ? this.shotRoll : this.freeRoll) * 100) / 100, view: shot ? 'shot' : 'free', time: store.state.time };
  }

  /** Debounced auto-key commit (for continuous gestures like fly, roll, or lens wheel). */
  scheduleAutoKey(ms = 220) {
    clearTimeout(this._autoKeyTimer);
    this._autoKeyTimer = setTimeout(() => { this._autoKeyTimer = null; this.commitAutoKey(); }, ms);
  }

  /** Flush any pending debounced auto-key before jumping playhead or switching views. */
  flushAutoKey() {
    if (!this._autoKeyTimer && !(store.state.view === 'shot' && store.state.autoKey && store.state.camDirty)) return null;
    clearTimeout(this._autoKeyTimer);
    this._autoKeyTimer = null;
    return this.commitAutoKey();
  }

  /** Auto-key the current Shot camera pose at the playhead (snapping to an exact nearby key if snapKeys is on). */
  async commitAutoKey() {
    if (!store.doc || store.state.view !== 'shot' || !store.state.autoKey) return null;
    clearTimeout(this._autoKeyTimer);
    this._autoKeyTimer = null;
    const tl = store.doc.timeline, fps = tl.fps || 24;
    let targetT = store.state.time;
    if (store.state.snapKeys) {
      const selK = store.state.key && store.keyById(store.state.key);
      if (selK && Math.abs(selK.t - targetT) <= 1 / fps + 1e-6) targetT = selK.t;
      else {
        const near = tl.keys.find((k) => Math.abs(k.t - targetT) <= 0.5 / fps + 1e-6);
        if (near) targetT = near.t;
      }
    }
    const p = this.getPose();
    const existing = tl.keys.find((k) => Math.abs(k.t - targetT) < 1e-3);
    const extra = {};
    if (existing?.aimObject) {
      const obj = store.object(existing.aimObject);
      if (obj) {
        const objPos = sampleObject(obj, tl, targetT).position;
        extra.aimOffset = [r3(p.target[0] - objPos[0]), r3(p.target[1] - objPos[1]), r3(p.target[2] - objPos[2])];
      }
    }
    try {
      const [r] = await store.op({ op: 'key.add', t: +targetT.toFixed(3), position: p.position, target: p.target, fov: p.fov, roll: p.roll, ...extra }, 'auto-key camera');
      store.set({ key: r.id, time: targetT, camDirty: false });
      store.emit('autokey', { id: r.id, t: targetT, replaced: !!r.replaced });
      return r;
    } catch { return null; }
  }

  /** Point the active camera at an object (or the whole set). */
  frame(id) {
    const box = new THREE.Box3();
    if (id && this.meshes.get(id)) box.setFromObject(this.meshes.get(id).mesh);
    else if (this.objects.children.length) box.setFromObject(this.objects);
    else box.set(new THREE.Vector3(-2, 0, -2), new THREE.Vector3(2, 2, 2));
    const center = box.getCenter(new THREE.Vector3());
    const radius = Math.max(0.5, box.getSize(new THREE.Vector3()).length() / 2);
    const cam = this.activeCam, orbit = this.activeOrbit;
    const dir = cam.position.clone().sub(orbit.target).normalize();
    const dist = radius / Math.sin((cam.fov * DEG) / 2) * 1.1;
    orbit.target.copy(center);
    cam.position.copy(center).addScaledVector(dir, dist);
    orbit.update();
    if (store.state.view === 'shot') {
      store.set({ camDirty: true });
      if (store.state.autoKey) this.commitAutoKey();
    }
  }

  /** Where the active camera is focused, on something to stand on: straight below its aim point, the first
   *  upward-facing surface (a table top, a floor), else the ground. Used to place a model dropped on the canvas. */
  focusPoint() {
    const t = this.activeOrbit.target;
    const ray = new THREE.Raycaster(new THREE.Vector3(t.x, Math.max(t.y, 0) + 0.01, t.z), new THREE.Vector3(0, -1, 0));
    const hit = ray.intersectObjects(this._pickables(), false)
      .find((x) => x.face && x.face.normal.clone().transformDirection(x.object.matrixWorld).y > 0.7);
    return new THREE.Vector3(t.x, hit ? Math.max(0, hit.point.y) : 0, t.z);
  }

  /** Smoothly turn the active camera to look at a world point (it stays where it is). */
  aimAt(point, ms = 280) {
    const orbit = this.activeOrbit;
    this.aim = { orbit, from: orbit.target.clone(), to: point.clone(), start: performance.now(), ms };
    if (store.state.view === 'shot') {
      if (store.state.playing) store.set({ playing: false });
      store.set({ camDirty: true }); // press K to key the new framing
    }
  }

  _stepAim() {
    const a = this.aim;
    if (!a) return;
    const u = Math.min(1, (performance.now() - a.start) / a.ms);
    const k = 1 - Math.pow(1 - u, 3);
    a.orbit.target.lerpVectors(a.from, a.to, k);
    a.orbit.update();
    if (u >= 1 || a.orbit !== this.activeOrbit) {
      this.aim = null;
      if (u >= 1 && store.state.view === 'shot' && store.state.autoKey && store.state.camDirty) this.commitAutoKey();
    }
  }

  // ---------- per frame ----------
  /** Put animated objects where they are at time t (the one being dragged stays under the pointer). */
  poseObjects(t, timeline = store.doc.timeline) {
    for (const o of store.doc.objects) {
      if (o.type === 'model') this._poseModel(o, timeline, t);
      if (!o.anim?.length) continue;
      const m = this.meshes.get(o.id);
      if (!m || (this.dragging && this.gizmo.object === m.mesh)) continue;
      const s = sampleObject(o, timeline, t);
      m.mesh.position.fromArray(s.position);
      m.mesh.rotation.set(s.rotation[0] * DEG, s.rotation[1] * DEG, s.rotation[2] * DEG, 'XYZ');
      m.mesh.scale.fromArray(s.scale);
    }
  }

  // ---------- imported models ----------
  /** Resolves once every model in the scene has loaded, so a snapshot or export never misses one. */
  async loaded() {
    while (this.loading.size) await Promise.allSettled([...this.loading]);
  }

  _pickables() {
    const out = [];
    for (const m of this.meshes.values()) {
      out.push(m.mesh);
      m.model?.traverse((c) => { if (c.isMesh) out.push(c); });
    }
    return out;
  }

  _tint(m, on) {
    for (const mat of [m.mesh.material, ...(m.modelMats || [])]) {
      if (!mat.emissive) continue;
      mat.emissive.set(on ? ACCENT : 0x000000);
      mat.emissiveIntensity = 0.35;
    }
  }

  /** Load a model's GLB (once per file) and put a copy of it, with its own skeleton and mixer, under the object. */
  _loadModel(id, m, file) {
    this._dropModel(m);
    m.modelFile = file;
    if (!this.gltfs.has(file)) this.gltfs.set(file, new GLTFLoader().loadAsync(`/models/${encodeURIComponent(file)}`));
    const job = this.gltfs.get(file).then((gltf) => {
      if (m.modelFile !== file || this.meshes.get(id) !== m) return; // replaced or removed while loading
      const model = cloneSkinned(gltf.scene);
      const mats = [];
      model.traverse((c) => {
        c.userData.id = id; // a click on any part selects the object
        if (!c.isMesh) return;
        c.castShadow = c.receiveShadow = true;
        c.frustumCulled = false; // a skinned mesh's bounds are its rest pose, not where the animation puts it
        c.material = Array.isArray(c.material) ? c.material.map((x) => x.clone()) : c.material.clone();
        mats.push(...[c.material].flat());
      });
      m.model = model;
      m.modelMats = mats;
      const clip = gltf.animations[0];
      if (clip) {
        m.mixer = new THREE.AnimationMixer(model);
        const action = m.mixer.clipAction(clip);
        action.setLoop(THREE.LoopOnce, 1);
        action.clampWhenFinished = true;
        action.play();
        m.clipLength = clip.duration;
      }
      m.mesh.add(model);
      this._applySelection();
      this.poseObjects(store.state.time);
    }).catch((e) => {
      this.gltfs.delete(file);
      toast(`Could not load model ${file}: ${e.message}`);
    }).finally(() => this.loading.delete(job));
    this.loading.add(job);
  }

  _dropModel(m) {
    if (!m.model && !m.modelFile) return;
    m.mixer?.stopAllAction();
    if (m.model) m.mesh.remove(m.model);
    for (const mat of m.modelMats || []) mat.dispose();
    m.model = m.mixer = m.modelMats = m.modelFile = m.clipLength = null;
  }

  /** Put a model's animation where it is at shot time t: the action time, less its offset, times its speed. */
  _poseModel(o, timeline, t) {
    const m = this.meshes.get(o.id);
    if (!m?.mixer) return;
    const action = remapTime(timeline, t) + (timeline.start || 0);
    const ct = (action - (o.params.offset || 0)) * (o.params.speed ?? 1);
    m.mixer.setTime(Math.min(Math.max(0, ct), Math.max(0, m.clipLength - 1e-4)));
  }

  _rebuildObjPath() {
    if (!this.objPath) {
      this.objPath = new THREE.Line(new THREE.BufferGeometry(), new THREE.LineDashedMaterial({ color: ACCENT, dashSize: 0.15, gapSize: 0.1, transparent: true, opacity: 0.8 }));
      this.objKeyDots = new THREE.Group();
      this.helpers.add(this.objPath, this.objKeyDots);
    }
    const o = store.state.selection && store.object(store.state.selection);
    const has = !!o?.anim?.length && o.anim.length > 1;
    this.objPath.visible = this.objKeyDots.visible = has;
    this.objKeyDots.clear();
    if (!has) return;
    const t0 = o.anim[0].t, t1 = o.anim[o.anim.length - 1].t;
    const tl = { ...store.doc.timeline, speed: 'linear', start: 0 }; // anim key times are action time
    const N = Math.max(2, Math.ceil((t1 - t0) * 30));
    const pts = [];
    for (let i = 0; i <= N; i++) {
      const p = sampleObject(o, tl, t0 + ((t1 - t0) * i) / N).position;
      pts.push(new THREE.Vector3(p[0], p[1] + 0.02, p[2]));
    }
    this.objPath.geometry.dispose();
    this.objPath.geometry = new THREE.BufferGeometry().setFromPoints(pts);
    this.objPath.computeLineDistances();
    const dotGeo = new THREE.SphereGeometry(0.06, 10, 8), dotMat = new THREE.MeshBasicMaterial({ color: ACCENT });
    for (const k of o.anim) { const d = new THREE.Mesh(dotGeo, dotMat); d.position.fromArray(k.position).setY(k.position[1] + 0.02); this.objKeyDots.add(d); }
  }

  tick() {
    const { view, time, camDirty } = store.state;
    if (!store.doc) return;
    const liveTl = this._previewTimeline || store.doc.timeline;
    this.poseObjects(time, liveTl);
    this._stepAim();
    this._stepFly();
    // shot camera follows the timeline (including live keyframe / curve-handle drags) unless hand-framed
    if (!(view === 'shot' && camDirty)) this.poseCamera(this.shotCam, time, view === 'shot' ? this.shotOrbit : null, liveTl);
    if (view === 'free') {
      this.freeOrbit.update();
      this._applyRoll(this.freeCam, this.freeOrbit, this.freeRoll);
      this._updateRig(liveTl);
      this._updateHandleScales();
    } else if (camDirty) this._applyRoll(this.shotCam, this.shotOrbit, this.shotRoll);
    this.renderer.render(this.scene, this.activeCam);
    if (view === 'free') this._renderPip();
  }

  _updateRig(timeline = store.doc.timeline) {
    const cam = this.shotCam;
    const has = timeline.keys.length > 0;
    this.rig.visible = this.aimLine.visible = this.targetDot.visible = has;
    if (!has) return;
    this.rig.position.copy(cam.position);
    this.rig.quaternion.copy(cam.quaternion);
    const d = 0.9, hh = Math.tan((cam.fov * DEG) / 2) * d, hw = hh * cam.aspect;
    const c = [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]].map(([x, y]) => new THREE.Vector3(x, y, -d));
    const o = new THREE.Vector3();
    const seg = [o, c[0], o, c[1], o, c[2], o, c[3], c[0], c[1], c[1], c[2], c[2], c[3], c[3], c[0],
      new THREE.Vector3(-hw * 0.35, hh * 1.08, -d), new THREE.Vector3(0, hh * 1.4, -d),
      new THREE.Vector3(0, hh * 1.4, -d), new THREE.Vector3(hw * 0.35, hh * 1.08, -d)];
    this.rigLines.geometry.setFromPoints(seg);
    const s = sampleCamera(timeline, store.state.time, store.doc?.objects);
    this.targetDot.position.fromArray(s.target);
    this.aimLine.geometry.setFromPoints([cam.position, this.targetDot.position]);
  }

  // ---------- canvas inspect: bounds and a scale figure ----------
  /** World boxes of every object at time t (tight, rotation-aware), keyed by id. */
  objectBoxes(t, timeline = store.doc.timeline) {
    this.poseObjects(t, timeline);
    this.objects.updateMatrixWorld(true);
    const out = new Map();
    for (const [id, m] of this.meshes) {
      if (!m.mesh.visible) continue;
      const b = new THREE.Box3().setFromObject(m.mesh, true);
      if (!b.isEmpty()) out.set(id, b);
    }
    this.poseObjects(store.state.time);
    return out;
  }
  /** A plain 1.8 m person standing at pos, facing +z, for scale in an inspection sheet (not part of the scene). */
  scaleFigure(pos) {
    const geo = buildGeometry('person', { h: 1.8, body: 'male', detail: 'low' });
    const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: 0xcfcac1, roughness: 0.92, vertexColors: !!geo.attributes.color }));
    mesh.castShadow = mesh.receiveShadow = true;
    mesh.position.fromArray(pos);
    mesh.updateMatrixWorld(true);
    return mesh;
  }

  // ---------- offscreen rendering (snapshots, storyboard, export) ----------
  /**
   * Render the shot camera at time t into an offscreen canvas of width × height.
   * Helpers and gizmos are hidden; the grid follows opts.grid (default: the scene setting).
   * opts.timeline renders another shot's camera and action instead of the active one.
   */
  renderShot(t, width, height, { grid, view = 'shot', from, target, fov, up, only, extra, timeline = store.doc.timeline } = {}) {
    const { renderer, cam } = this._ensureOff(width, height);
    if (from && target) { // a camera of the agent's own, e.g. to check one area without touching the user's view
      cam.position.fromArray(from); cam.up.set(...(up || [0, 1, 0])); cam.lookAt(...target); cam.fov = fov || 40;
    } else if (view === 'free') { cam.position.copy(this.freeCam.position); cam.quaternion.copy(this.freeCam.quaternion); cam.fov = this.freeCam.fov; }
    else this.poseCamera(cam, t, null, timeline);
    cam.aspect = width / height; cam.updateProjectionMatrix();
    const restore = [[this.helpers, this.helpers.visible], [this.gizmoHelper, this.gizmoHelper.visible], [this.grid, this.grid.visible]];
    this.helpers.visible = false; this.gizmoHelper.visible = false;
    if (grid != null) this.grid.visible = !!grid;
    const sel = store.state.selection && this.meshes.get(store.state.selection);
    if (sel) { sel.edges.material.color.set(0x000000); sel.edges.material.opacity = 0.22; this._tint(sel, false); }
    // only: render just these object ids (canvas inspect); extra: temporary meshes such as a scale figure
    if (only) for (const [id, m] of this.meshes) if (!only.has(id)) { restore.push([m.mesh, m.mesh.visible]); m.mesh.visible = false; }
    if (extra?.length) this.scene.add(...extra);
    this.poseObjects(t, timeline);
    renderer.render(this.scene, cam);
    this.poseObjects(store.state.time);
    if (extra?.length) this.scene.remove(...extra);
    for (const [o, v] of restore) o.visible = v;
    if (sel) this._applySelection();
    return renderer.domElement;
  }
}
