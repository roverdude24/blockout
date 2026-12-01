// Wipe compare: two versions of a video over the canvas area, one each side of a line you drag. "Compare"
// under a chat video that carries a before version (canvas say --attach after.mp4 --compare before.mp4, e.g. an
// upscale) opens it. It covers the canvas area (left of the chat, above the timeline), with its own transport:
// the two videos play in step, the after one with sound. Drag to move the line, scroll to zoom where the pointer
// is, Shift-drag or right-drag to pan; Space plays, ←/→ step a frame, 0 resets the zoom, Esc or × closes it.

import { h, button, icon, segmented } from './ui/kit.js';

export function mountCompare(stage) {
  const vBefore = h('video', { muted: true, playsInline: true, preload: 'auto' });
  vBefore.muted = true;
  const vAfter = h('video', { playsInline: true, preload: 'auto' });
  const inner = (v) => h('div.compare-inner', {}, v);
  const after = h('div.compare-layer', {}, inner(vAfter));
  const before = h('div.compare-layer.compare-before', {}, inner(vBefore));
  // The handle: a hairline down the whole view, and a grip fixed at its middle.
  const knob = h('div.compare-knob', { 'aria-hidden': 'true' }, icon('chevronLeft'), icon('chevronRight'));
  const line = h('div.compare-line', {}, knob);
  const labelB = h('div.compare-label.compare-label--before');
  const labelA = h('div.compare-label.compare-label--after');
  const view = h('div.compare-view', { title: 'Drag: move the line · scroll: zoom · Shift-drag: pan' }, after, before, line, labelB, labelA);

  const playBtn = button({ icon: 'play', kind: 'ghost', title: 'Play (Space)', onClick: () => toggle() });
  const seek = h('input.compare-seek', { type: 'range', min: 0, max: 1000, value: 0, 'aria-label': 'Position' });
  const timeEl = h('span.cc-mono.compare-time', {}, '0.00');
  const zoomEl = h('span.cc-mono.compare-zoom', {}, '1×');
  const resetBtn = button({ label: 'Fit', kind: 'ghost', title: 'Reset the zoom (0)', onClick: () => { setZoom(1, 0, 0); } });
  const closeBtn = button({ icon: 'close', kind: 'ghost', title: 'Close (Esc)', onClick: () => hide() });
  closeBtn.setAttribute('aria-label', 'Close the comparison');
  // Wipe / Beside shot: the same video beside the shot frame instead (main.js wires onBeside)
  let afterFile = null;
  const views = segmented({ value: 'wipe', options: [{ value: 'wipe', label: 'Wipe', icon: 'wipe' }, { value: 'beside', label: 'Beside shot', icon: 'columns' }],
    onChange: (v) => { if (v === 'beside') { views.value = 'wipe'; api.onBeside?.(afterFile, { at: vAfter.currentTime || 0, playing: !vAfter.paused }); } } });
  const bar = h('div.cc-panel.compare-bar', {}, views, playBtn, seek, timeEl, zoomEl, resetBtn, closeBtn);
  const el = h('div.compare', { hidden: true, role: 'dialog', 'aria-label': 'Compare videos' }, view, bar);
  stage.append(el);

  let split = 0.5, zoom = 1, px = 0, py = 0, drag = null, last = null, fps = 24;
  const inners = [...el.querySelectorAll('.compare-inner')];
  function setSplit(f) {
    split = Math.min(1, Math.max(0, f));
    before.style.clipPath = `inset(0 ${(1 - split) * 100}% 0 0)`;
    line.style.left = `${split * 100}%`;
  }
  function setZoom(z, x, y) {
    zoom = z; px = x; py = y;
    if (zoom <= 1) { zoom = 1; px = py = 0; }
    for (const n of inners) n.style.transform = `translate(${px}px, ${py}px) scale(${zoom})`;
    zoomEl.textContent = `${zoom < 10 ? zoom.toFixed(1) : Math.round(zoom)}×`;
  }

  view.addEventListener('contextmenu', (e) => e.preventDefault());
  view.addEventListener('pointerdown', (e) => {
    view.setPointerCapture(e.pointerId);
    drag = e.shiftKey || e.button !== 0 ? 'pan' : 'wipe';
    last = [e.clientX, e.clientY];
    view.classList.toggle('is-panning', drag === 'pan');
    view.classList.toggle('is-wiping', drag === 'wipe');
    if (drag === 'wipe') wipeTo(e.clientX);
  });
  view.addEventListener('pointermove', (e) => {
    if (drag === 'wipe') wipeTo(e.clientX);
    else if (drag === 'pan') { setZoom(zoom, px + e.clientX - last[0], py + e.clientY - last[1]); last = [e.clientX, e.clientY]; }
  });
  const end = () => { drag = null; view.classList.remove('is-panning', 'is-wiping'); };
  view.addEventListener('pointerup', end);
  view.addEventListener('pointercancel', end);
  const wipeTo = (x) => { const r = view.getBoundingClientRect(); setSplit(r.width ? (x - r.left) / r.width : 0.5); };
  view.addEventListener('wheel', (e) => {
    e.preventDefault();
    const r = view.getBoundingClientRect(), mx = e.clientX - r.left, my = e.clientY - r.top;
    const z = Math.min(16, Math.max(1, zoom * Math.exp(-e.deltaY * 0.0015)));
    setZoom(z, mx - (mx - px) * z / zoom, my - (my - py) * z / zoom);
  }, { passive: false });

  // The after video is the clock; the before one follows it.
  const follow = (force) => { if (force || Math.abs(vBefore.currentTime - vAfter.currentTime) > 0.04) vBefore.currentTime = vAfter.currentTime; };
  function toggle() { if (vAfter.paused) vAfter.play().catch(() => {}); else vAfter.pause(); }
  vAfter.addEventListener('play', () => { follow(true); vBefore.play().catch(() => {}); playBtn.replaceChildren(icon('pause')); playBtn.title = 'Pause (Space)'; });
  vAfter.addEventListener('pause', () => { vBefore.pause(); follow(true); playBtn.replaceChildren(icon('play')); playBtn.title = 'Play (Space)'; });
  vAfter.addEventListener('seeked', () => follow(true));
  vAfter.addEventListener('ended', () => { vAfter.currentTime = 0; vAfter.play().catch(() => {}); });
  seek.addEventListener('input', () => { if (vAfter.duration) vAfter.currentTime = (seek.value / 1000) * vAfter.duration; });
  let raf = 0;
  function tick() {
    if (!vAfter.paused) follow(false);
    if (vAfter.duration) {
      if (document.activeElement !== seek) seek.value = String((vAfter.currentTime / vAfter.duration) * 1000);
      timeEl.textContent = `${vAfter.currentTime.toFixed(2)} / ${vAfter.duration.toFixed(2)}`;
    }
    raf = requestAnimationFrame(tick);
  }

  function onKey(e) {
    if (el.hidden || e.target.closest?.('input:not(.compare-seek), textarea, select, [contenteditable]')) return;
    const k = e.key;
    if (k === 'Escape') hide();
    else if (k === ' ') toggle();
    else if (k === 'ArrowLeft' || k === 'ArrowRight') {
      vAfter.pause();
      const d = (k === 'ArrowRight' ? 1 : -1) * (e.shiftKey ? 1 : 1 / fps);
      vAfter.currentTime = Math.max(0, Math.min(vAfter.duration || 0, vAfter.currentTime + d));
    } else if (k === '0') setZoom(1, 0, 0);
    else return;
    e.preventDefault(); e.stopImmediatePropagation();
  }
  addEventListener('keydown', onKey, true);

  /** The canvas area: the window left of the chat and above the timeline. */
  function place() {
    if (el.hidden) return;
    const chat = document.getElementById('prompt'), tl = document.getElementById('timeline');
    const cr = chat && chat.offsetWidth && !chat.querySelector('.chat')?.hidden ? chat.getBoundingClientRect() : null;
    const right = cr && cr.width < innerWidth / 2 ? cr.left - 12 : innerWidth;
    const bottom = tl ? tl.getBoundingClientRect().top - 12 : innerHeight;
    Object.assign(el.style, { left: '12px', top: '12px', width: `${Math.max(200, right - 12)}px`, height: `${Math.max(160, bottom - 12)}px` });
  }
  addEventListener('resize', place);

  /** Open the comparison: before on the left of the line, after on the right. */
  function show({ before: b, after: a, fps: f, at = 0, play = false }) {
    afterFile = a;
    // start where the other view was, playing if it was
    vAfter.addEventListener('loadedmetadata', () => {
      vAfter.currentTime = Math.min(at, Math.max(0, (vAfter.duration || 0) - 0.05));
      if (play) vAfter.play().catch(() => {});
    }, { once: true });
    views.hidden = !api.onBeside;
    fps = f || 24;
    vBefore.src = b.url; vAfter.src = a.url;
    labelB.textContent = b.label || b.name || 'Before';
    labelA.textContent = a.label || a.name || 'After';
    el.hidden = false;
    setSplit(0.5); setZoom(1, 0, 0); place();
    cancelAnimationFrame(raf); tick();
    requestAnimationFrame(place);
  }
  function hide() {
    if (el.hidden) return;
    vAfter.pause(); vBefore.pause();
    for (const v of [vAfter, vBefore]) { v.removeAttribute('src'); v.load(); }
    cancelAnimationFrame(raf);
    el.hidden = true;
  }
  const api = { el, show, hide, place, onBeside: null, get open() { return !el.hidden; } };
  return api;
}
