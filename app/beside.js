// A chat video shown beside the shot frame. "Beside shot" under a video in the chat puts it in the viewport
// to the right of the shot frame, the two the same height and centred together (viewport.layout places
// both), hides the chat and switches to shot view. The video follows the timeline: play, pause and scrub
// move it with the playhead. A render of the whole timeline lines up with every shot in order; a video as
// long as the active shot alone (a single-shot export) lines up with that shot. Muted, as the timeline's
// audio track already plays. The × closes it and brings the chat back.

import { h, button, segmented } from './ui/kit.js';
import { store } from './store.js';
import { shotList } from '/core/doc.js';

export function mountBeside(stage) {
  const video = h('video', { muted: true, playsInline: true, preload: 'auto' });
  video.muted = true;
  const close = button({ icon: 'close', kind: 'ghost', title: 'Close video and show the chat', onClick: () => hide() });
  close.classList.add('beside-close');
  close.setAttribute('aria-label', 'Close video and show the chat');
  const label = h('div.beside-label');
  const el = h('div.beside', { hidden: true }, video, close, label);
  stage.append(el);
  // Wipe / Beside shot, under the pair, for a video that carries its original (an upscale)
  let current = null;
  const api = { onWipe: null, useShot: null };
  const views = segmented({ value: 'beside', options: [{ value: 'wipe', label: 'Wipe', icon: 'wipe' }, { value: 'beside', label: 'Beside shot', icon: 'columns' }],
    onChange: (v) => { if (v === 'wipe' && current?.compare) { views.value = 'beside'; api.onWipe?.(current); } } });
  const switchEl = h('div.cc-panel.view-switch', { hidden: true }, views);
  stage.append(switchEl);

  /** Show a video beside the shot. Reads its size first so the layout can pair it with the frame. */
  let pending = null; // the url being loaded: the latest pick wins over one still loading
  let loaded = null;  // the url the player holds now
  function show(file) {
    const { url, name } = file;
    current = file;
    if (store.state.beside?.url === url && !pending && loaded === url) { store.set({ view: 'shot', chat: false }); return; }
    if (pending === url) return;
    pending = url;
    video.src = url;
    label.textContent = name || '';
    video.onloadedmetadata = () => {
      if (pending !== url) return;
      pending = null; loaded = url;
      const aspect = video.videoWidth && video.videoHeight ? video.videoWidth / video.videoHeight : 9 / 16;
      store.set({ beside: { url, name, aspect, compare: !!file.compare }, view: 'shot', chat: false });
      sync(true);
    };
    video.onerror = () => {
      if (pending !== url) return;
      pending = null;
      store.emit('error', `couldn't load ${name || 'the video'}`);
      // keep showing the video that was there: load it again and pick up at the playhead
      const cur = store.state.beside;
      if (cur) { pending = cur.url; video.src = cur.url; label.textContent = cur.name || ''; video.onloadedmetadata = () => { if (pending !== cur.url) return; pending = null; loaded = cur.url; sync(true); }; video.onerror = () => { if (pending === cur.url) pending = null; }; video.load(); }
    };
    loaded = null;
    video.load();
  }
  function hide() {
    pending = null; loaded = null; current = null;
    if (!store.state.beside) return;
    video.pause();
    video.removeAttribute('src'); video.load();
    store.set({ beside: null, chat: true });
  }

  // Where the playhead is, in seconds of the video.
  function videoTime() {
    const doc = store.doc, t = store.state.time;
    if (!doc) return t;
    const shots = shotList(doc);
    const total = shots.reduce((a, s) => a + s.timeline.duration, 0);
    const dur = video.duration || 0;
    // a single-shot export: as long as the active shot and not as long as the whole timeline
    if (shots.length > 1 && Math.abs(dur - doc.timeline.duration) < 0.1 && Math.abs(dur - total) >= 0.1) return t;
    let before = 0;
    for (const s of shots) { if (s.active) break; before += s.timeline.duration; }
    return before + t;
  }
  /** Put the playhead where the video is at `vt` seconds (the inverse of videoTime), switching shot when the
   *  video covers the whole timeline. `play` carries on playing from there (through the cuts). */
  async function seekVideo(vt, play) {
    const doc = store.doc;
    if (!doc) return;
    const shots = shotList(doc);
    const total = shots.reduce((a, s) => a + s.timeline.duration, 0);
    const single = shots.length < 2 || (Math.abs((video.duration || total) - total) >= 0.1 && Math.abs((video.duration || 0) - doc.timeline.duration) < 0.1);
    let shot = shots.find((s) => s.active), t = vt;
    if (!single) {
      let before = 0;
      shot = shots[shots.length - 1];
      for (const s of shots) { if (vt < before + s.timeline.duration) { shot = s; break; } before += s.timeline.duration; }
      t = vt - (shots.slice(0, shots.indexOf(shot)).reduce((a, s) => a + s.timeline.duration, 0));
      if (!shot.active) await api.useShot?.(shot.id);
    }
    store.set({ time: Math.max(0, Math.min(store.doc.timeline.duration, t)), ...(play ? { playing: true, ...(shots.length > 1 && !single ? { playAll: true } : {}) } : {}) });
  }
  function sync(force = false) {
    if (!store.state.beside || !video.duration) return;
    const want = Math.min(videoTime(), Math.max(0, video.duration - 0.001));
    if (store.state.playing && want < video.duration - 0.05) {
      // playing: let the video run, and pull it back only when it drifts
      if (video.paused) { video.currentTime = want; video.play().catch(() => {}); }
      else if (force || Math.abs(video.currentTime - want) > 0.15) video.currentTime = want;
    } else {
      if (!video.paused) video.pause();
      if (force || Math.abs(video.currentTime - want) > 1e-3) video.currentTime = want;
    }
  }
  store.on('state', (c) => {
    if (c.time || c.playing) sync(!!c.playing);
  });
  store.on('doc', () => sync(true));

  /** Where the video is now, in its own seconds (a getter, so Object.assign below must not copy it). */
  Object.defineProperty(api, 'currentTime', { get: () => video.currentTime || 0 });
  return Object.assign(api, {
    el, show, hide, seekVideo,
    /** viewport.layout() calls this with the video's rect (or null to hide it) and where the view switch goes. */
    place(r, at) {
      el.hidden = !r;
      if (r) Object.assign(el.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.w}px`, height: `${r.h}px` });
      switchEl.hidden = !(r && at && current?.compare);
      if (!switchEl.hidden) Object.assign(switchEl.style, { left: `${at.x}px`, top: `${at.y}px` });
    },
  });
}
