// Piano — waterfall + 61-key keyboard. Classic script, no build, works on file://.
(function () {
  'use strict';
  globalThis.Piano = {};

  // ── pitch helpers ────────────────────────────────────────────────────────
  const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const LOW = 36, HIGH = 96;                                   // C2 … C7
  const isBlack = m => [1, 3, 6, 8, 10].includes(m % 12);
  const nameOf = m => NAMES[m % 12] + (Math.floor(m / 12) - 1);
  // black key centre, in white-key widths, relative to the white key on its left
  const OFFSET = { 1: -0.12, 3: 0.12, 6: -0.15, 8: 0, 10: 0.15 };
  const BLACK_W = 0.58;

  // ── layout ───────────────────────────────────────────────────────────────
  const keys = [];          // { midi, black, x, w }  in white-key widths
  const byMidi = {};
  let whites = 0;
  for (let m = LOW; m <= HIGH; m++) {
    if (isBlack(m)) {
      const left = byMidi[m - 1];
      keys.push(byMidi[m] = { midi: m, black: true, x: left.x + 1 + OFFSET[m % 12] - BLACK_W / 2, w: BLACK_W });
    } else {
      keys.push(byMidi[m] = { midi: m, black: false, x: whites, w: 1 });
      whites++;
    }
  }

  const keysEl = document.getElementById('keys');
  const pct = v => (v / whites * 100) + '%';
  for (const k of keys) {
    const el = document.createElement('div');
    el.className = 'key ' + (k.black ? 'b' : 'w') + (k.midi % 12 === 0 ? ' c' : '');
    el.style.left = pct(k.x); el.style.width = pct(k.w);
    el.dataset.midi = k.midi;
    if (!k.black) el.innerHTML = '<span>' + nameOf(k.midi) + '</span>';
    keysEl.appendChild(el);
    k.el = el;
  }

  // ── song ─────────────────────────────────────────────────────────────────
  const song = globalThis.PianoSongs['old-memory'];
  document.getElementById('title').textContent = song.title.split(/[（(]/)[0];
  document.getElementById('source').textContent = song.source.split('·')[1].trim();
  const spb = 60 / song.bpm;                                   // seconds per beat at 1×
  const notes = song.notes
    .map(n => ({ hand: n.hand, midi: n.midi, start: n.beat * spb, dur: n.dur * spb }))
    .sort((a, b) => a.start - b.start);
  const songEnd = notes.reduce((e, n) => Math.max(e, n.start + n.dur), 0);
  const LEAD = 2, AHEAD = 3.2;                                 // seconds of song time

  // ── audio ────────────────────────────────────────────────────────────────
  let ac, master;
  function audio() {
    if (!ac) {
      ac = new AudioContext();
      const comp = ac.createDynamicsCompressor();
      master = ac.createGain(); master.gain.value = 0.6;
      master.connect(comp); comp.connect(ac.destination);
    }
    if (ac.state === 'suspended') ac.resume();
    return ac;
  }
  const live = new Set();                                      // sounding voices
  function play(midi, when, dur, vel) {
    const ctx = audio(), f = 440 * 2 ** ((midi - 69) / 12);
    const bright = 1 - (midi - LOW) / (HIGH - LOW);            // high notes decay faster
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, when);
    g.gain.linearRampToValueAtTime(vel, when + 0.008);
    g.gain.exponentialRampToValueAtTime(vel * 0.25, when + 0.25 + 0.6 * bright);
    g.gain.exponentialRampToValueAtTime(0.0005, when + Math.max(dur, 0.3) + 0.5 + bright);
    g.connect(master);
    const oscs = [[1, 1], [2, 0.3], [3, 0.1]].map(([mul, amp]) => {
      const o = ctx.createOscillator(), og = ctx.createGain();
      o.type = 'sine'; o.frequency.value = f * mul; og.gain.value = amp;
      o.connect(og); og.connect(g); o.start(when); o.stop(when + dur + 1.5);
      return o;
    });
    const voice = { oscs, g };
    live.add(voice);
    oscs[0].onended = () => live.delete(voice);
    return voice;
  }
  function silence() {
    const now = ac.currentTime;
    for (const v of live) { v.g.gain.cancelScheduledValues(now); v.g.gain.setTargetAtTime(0, now, 0.03); v.oscs.forEach(o => o.stop(now + 0.15)); }
    live.clear();
  }

  // ── transport ────────────────────────────────────────────────────────────
  const SPEEDS = [0.5, 0.75, 1];
  const state = { playing: false, speed: 1, t0: 0, anchor: -LEAD, next: 0, timer: 0 };
  const time = () => state.playing ? (ac.currentTime - state.t0) * state.speed : state.anchor;

  function playAt(songTime) {                                  // songTime: where playback is now
    state.anchor = songTime;
    state.next = notes.findIndex(n => n.start >= songTime);
    if (state.next < 0) state.next = notes.length;
    state.t0 = ac.currentTime - songTime / state.speed;
  }
  function tick() {                                            // schedule what is due
    if (!state.playing) return;
    const horizon = time() + 0.2 * state.speed;
    while (state.next < notes.length && notes[state.next].start < horizon) {
      const n = notes[state.next++];
      play(n.midi, state.t0 + n.start / state.speed, n.dur / state.speed, n.hand === 'L' ? 0.35 : 0.5);
    }
    if (time() > songEnd + 0.5) toggle(false);
  }
  function toggle(force) {
    const on = force === undefined ? !state.playing : force;
    if (on === state.playing) return;
    audio();
    state.playing = on;
    if (on) {
      if (state.anchor >= songEnd) playAt(-LEAD);
      else playAt(state.anchor);
      tick();
      state.timer = setInterval(tick, 50);
    } else {
      state.anchor = time();
      clearInterval(state.timer);
      silence();
    }
    document.body.classList.toggle('playing', on);
  }
  function setSpeed(s) {
    if (s !== state.speed) {
      if (state.playing) playAt(time());
      state.speed = s;
    }
    document.querySelectorAll('.speed button').forEach(b => b.classList.toggle('on', +b.dataset.s === s));
  }

  // ── controls ─────────────────────────────────────────────────────────────
  document.getElementById('play').addEventListener('click', () => toggle());
  addEventListener('keydown', e => { if (e.code === 'Space' && e.target === document.body) { e.preventDefault(); toggle(); } });
  const speedEl = document.getElementById('speed');
  for (const s of SPEEDS) {
    const b = document.createElement('button');
    b.textContent = s + '×'; b.dataset.s = s;
    b.addEventListener('click', () => setSpeed(s));
    speedEl.appendChild(b);
  }
  setSpeed(1);

  // ── play a key with the mouse ────────────────────────────────────────────
  let held = null;
  keysEl.addEventListener('pointerdown', e => {
    const el = e.target.closest('.key'); if (!el) return;
    e.preventDefault();
    const k = byMidi[el.dataset.midi];
    k.el.classList.add('press');
    const v = play(k.midi, audio().currentTime, 30, 0.5);
    held = { k, v };
  });
  addEventListener('pointerup', () => {
    if (!held) return;
    const now = ac.currentTime, g = held.v.g.gain;
    g.cancelScheduledValues(now); g.setTargetAtTime(0, now, 0.05); held.v.oscs.forEach(o => o.stop(now + 0.3));
    held.k.el.classList.remove('press'); held = null;
  });

  // ── waterfall ────────────────────────────────────────────────────────────
  const cv = document.getElementById('fall'), g = cv.getContext('2d');
  const COLOR = { L: '#38bdf8', R: '#f5a524' };
  let W, H, pps;
  function resize() {
    const dpr = devicePixelRatio || 1, r = cv.getBoundingClientRect();
    W = r.width; H = r.height; pps = H / AHEAD;
    cv.width = W * dpr; cv.height = H * dpr; g.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  addEventListener('resize', resize); resize();

  function draw() {
    const t = time(), kw = W / whites, hit = H;
    g.clearRect(0, 0, W, H);

    // notes
    for (const n of notes) {
      if (n.start > t + AHEAD) break;
      const k = byMidi[n.midi]; if (!k) continue;
      const y = hit - (n.start - t) * pps, h = n.dur * pps;
      if (y > hit || y + h < 0) continue;
      const x = k.x * kw + (k.black ? 1 : 2), w = k.w * kw - (k.black ? 2 : 4);
      const bh = Math.min(h, hit - y), r = Math.min(4, w / 2, bh / 2);
      const grad = g.createLinearGradient(0, y, 0, y + h);
      grad.addColorStop(0, COLOR[n.hand] + '80'); grad.addColorStop(0.7, COLOR[n.hand]);
      g.fillStyle = grad; g.beginPath(); g.roundRect(x, y, w, bh, r); g.fill();
      g.strokeStyle = '#ffffff2e'; g.lineWidth = 1; g.stroke();
      if (bh > 6) { g.fillStyle = '#ffffff55'; g.beginPath(); g.roundRect(x + 1, y + bh - 6, w - 2, 5, 3); g.fill(); }
    }
    // hit line
    const glow = g.createLinearGradient(0, hit - 24, 0, hit);
    glow.addColorStop(0, '#ffffff00'); glow.addColorStop(1, '#ffffff0d');
    g.fillStyle = glow; g.fillRect(0, hit - 24, W, 24);
    g.fillStyle = '#ffffff1f'; g.fillRect(0, hit - 1, W, 1);

    // lit keys
    const lit = {};
    for (const n of notes) {
      if (n.start > t) break;
      if (n.start + n.dur > t) lit[n.midi] = n.hand;
    }
    for (const k of keys) {
      const hand = lit[k.midi] || '';
      if (k.lit !== hand) { k.el.classList.toggle('lit', !!hand); k.el.classList.toggle('L', hand === 'L'); k.el.classList.toggle('R', hand === 'R'); k.lit = hand; }
    }
    requestAnimationFrame(draw);
  }
  requestAnimationFrame(draw);
})();
