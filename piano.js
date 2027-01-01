// Piano — waterfall + 61-key keyboard. Classic scripts, no build, works on file://.
(function () {
  'use strict';

  // ── pitch helpers ────────────────────────────────────────────────────────
  const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const LOW = 36, HIGH = 96;                                   // C2 … C7
  const isBlack = m => [1, 3, 6, 8, 10].includes(m % 12);
  const nameOf = m => NAMES[m % 12] + (Math.floor(m / 12) - 1);
  // black key centre, in white-key widths, relative to the white key on its left
  const OFFSET = { 1: -0.12, 3: 0.12, 6: -0.15, 8: 0, 10: 0.15 };
  const BLACK_W = 0.58;

  // ── layout: one table drives both the DOM keys and the waterfall columns ──
  const keys = [], byMidi = {};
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

  // ── audio ────────────────────────────────────────────────────────────────
  const volumeEl = document.getElementById('volume');
  const volumeValue = document.getElementById('volume-value');
  const VOLUME_KEY = 'piano-volume';
  let volume = 60;
  try {
    const saved = localStorage.getItem(VOLUME_KEY);
    if (saved !== null && saved.trim() !== '' && Number.isFinite(Number(saved))) {
      volume = Math.min(100, Math.max(0, Math.round(Number(saved))));
    }
  } catch (_) { /* Storage may be unavailable in private or local-file browsing. */ }
  let ac, master;
  function setVolume(value) {
    volume = Math.min(100, Math.max(0, Number(value)));
    volumeEl.value = volume;
    const text = volume === 0 ? '静音' : volume + '%';
    volumeValue.textContent = text;
    volumeEl.setAttribute('aria-valuetext', text);
    volumeEl.style.setProperty('--level', volume + '%');
    if (master) {
      master.gain.cancelScheduledValues(ac.currentTime);
      master.gain.setTargetAtTime(volume / 100, ac.currentTime, 0.015);
    }
    try { localStorage.setItem(VOLUME_KEY, String(volume)); } catch (_) { /* Optional persistence. */ }
  }
  volumeEl.addEventListener('input', () => setVolume(volumeEl.value));
  setVolume(volume);
  function audio() {
    if (!ac) {
      ac = new AudioContext();
      const comp = ac.createDynamicsCompressor();
      master = ac.createGain(); master.gain.value = volume / 100;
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

  // ── songs ────────────────────────────────────────────────────────────────
  const LEAD = 2, AHEAD = 3.2;                                 // seconds of song time
  const songs = new Map();                                     // id → song
  let song, notes = [], songEnd = 0, songStart = 0;
  const titleOf = s => s.title.split(/[（(]/)[0];
  const songsEl = document.getElementById('songs');

  function addSong(id, s) { songs.set(id, s); renderSongs(); }
  function renderSongs() {
    songsEl.innerHTML = '';
    for (const [id, s] of songs) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'song' + (id === song?.id ? ' on' : ''); b.textContent = titleOf(s);
      b.title = s.title; b.onclick = () => loadSong(id);
      songsEl.appendChild(b);
    }
    const add = document.createElement('button');
    add.type = 'button'; add.className = 'song add'; add.textContent = '+ 导入 MIDI';
    add.onclick = () => fileEl.click();
    songsEl.appendChild(add);
  }
  function loadSong(id, autoplay) {
    if (state.playing) toggle(false);
    song = { id, ...songs.get(id) };
    const clock = PianoScore.timing(song);
    notes = song.notes
      .map(n => ({ hand: n.hand, midi: n.midi, start: clock.seconds(n.beat), dur: clock.seconds(n.beat + n.dur) - clock.seconds(n.beat) }))
      .sort((a, b) => a.start - b.start);
    songStart = notes.reduce((start, n) => Math.min(start, n.start), 0);
    songEnd = notes.reduce((e, n) => Math.max(e, n.start + n.dur), 0);
    state.anchor = songStart - LEAD;
    score.load(song);
    document.title = titleOf(song);
    renderSongs();
    syncProgress();
    if (autoplay) toggle(true);
  }

  // ── transport ────────────────────────────────────────────────────────────
  const state = { playing: false, speed: 1, t0: 0, anchor: -LEAD, next: 0, timer: 0 };
  const time = () => state.playing && state.speed > 0 ? (ac.currentTime - state.t0) * state.speed : state.anchor;

  function playAt(songTime) {                                  // songTime: where playback is now
    state.anchor = songTime;
    if (state.speed === 0) return;                              // hold position without dividing by zero
    state.next = notes.findIndex(n => n.start >= songTime);
    if (state.next < 0) state.next = notes.length;
    state.t0 = ac.currentTime - songTime / state.speed;
    // Rebuild the sounding portion too, after pause, seek or a speed change.
    for (const n of notes) {
      if (n.start >= songTime) break;
      if (n.start + n.dur > songTime) play(n.midi, ac.currentTime, (n.start + n.dur - songTime) / state.speed, n.hand === 'L' ? 0.35 : 0.5);
    }
  }
  function tick() {                                            // schedule what is due
    if (!state.playing || state.speed === 0) return;
    const horizon = time() + 0.2 * state.speed;
    while (state.next < notes.length && notes[state.next].start < horizon) {
      const n = notes[state.next++];
      play(n.midi, state.t0 + n.start / state.speed, n.dur / state.speed, n.hand === 'L' ? 0.35 : 0.5);
    }
    syncProgress();
    if (time() > songEnd + 0.5) toggle(false);
  }
  function toggle(force) {
    const on = force === undefined ? !state.playing : force;
    if (on === state.playing) return;
    if (!on) state.anchor = time();                             // freeze position while the clock still runs
    audio();
    state.playing = on;
    if (on) {
      playAt(state.anchor >= songEnd ? songStart - LEAD : state.anchor);
      tick();
      state.timer = setInterval(tick, 50);
    } else {
      clearInterval(state.timer);
      silence();
    }
    syncProgress();
    document.body.classList.toggle('playing', on);
  }
  function seek(t) {                                           // jump to songTime t
    t = Math.min(Math.max(t, songStart), songEnd);
    if (state.playing) { silence(); playAt(t); tick(); } else state.anchor = t;
    syncProgress();
  }
  function setSpeed(s) {
    if (!Number.isFinite(s)) return;
    s = Math.min(100, Math.max(0, Math.round(s * 100))) / 100;
    if (s !== state.speed) {
      const position = time();
      if (state.playing) silence();
      state.speed = s;
      if (state.playing) { playAt(position); tick(); }
    }
    const percent = Math.round(s * 100);
    speedEl.value = percent;
    speedValue.textContent = percent + '%';
    speedEl.setAttribute('aria-valuetext', percent === 0 ? '0%，停住' : percent + '%');
    speedEl.style.setProperty('--level', percent + '%');
    syncProgress();
  }

  // ── controls ─────────────────────────────────────────────────────────────
  const score = PianoScore.create(document.getElementById('score'), seek);
  document.querySelectorAll('.score-switches button').forEach(button => {
    button.addEventListener('click', () => {
      const enabled = button.getAttribute('aria-pressed') !== 'true';
      button.setAttribute('aria-pressed', String(enabled));
      score.show(button.dataset.hand, enabled);
      score.update(time());
      resize();
    });
  });
  const playEl = document.getElementById('play');
  playEl.addEventListener('click', () => toggle());
  addEventListener('keydown', e => { if (e.code === 'Space' && !e.repeat && !e.target.closest('button, input, select, textarea, [role="button"]')) { e.preventDefault(); toggle(); } });
  addEventListener('keyup', e => { if (e.code === 'Space') e.preventDefault(); });

  const speedEl = document.getElementById('speed');
  const speedValue = document.getElementById('speed-value');
  speedEl.addEventListener('input', () => setSpeed(Number(speedEl.value) / 100));

  const prog = document.getElementById('progress'), fill = prog.querySelector('.fill'), knob = prog.querySelector('.knob');
  function syncProgress() {
    const p = (songEnd > songStart ? (Math.min(Math.max(time(), songStart), songEnd) - songStart) / (songEnd - songStart) * 100 : 0) + '%';
    fill.style.width = p; knob.style.left = p;
    score.update(time());
  }
  const seekFromEvent = e => { const r = prog.getBoundingClientRect(); seek(songStart + (e.clientX - r.left) / r.width * (songEnd - songStart)); };
  prog.addEventListener('pointerdown', e => { prog.setPointerCapture(e.pointerId); prog.classList.add('drag'); seekFromEvent(e); });
  prog.addEventListener('pointermove', e => { if (prog.classList.contains('drag')) seekFromEvent(e); });
  for (const ev of ['pointerup', 'pointercancel']) prog.addEventListener(ev, () => prog.classList.remove('drag'));

  // import: button picks a file, or drop one anywhere on the page
  const fileEl = document.getElementById('file'), statusEl = document.getElementById('status');
  let flash = 0, imports = 0;
  async function importMidi(file) {
    try {
      const s = PianoMidi.parse(await file.arrayBuffer(), file.name.replace(/\.(mid|midi)$/i, ''));
      const id = 'import-' + imports++;
      addSong(id, s);
      loadSong(id, true);
    } catch (err) {
      statusEl.textContent = '无法导入 ' + file.name + '：' + err.message;
      clearTimeout(flash); flash = setTimeout(() => statusEl.textContent = '', 4000);
    }
  }
  fileEl.addEventListener('change', () => { if (fileEl.files[0]) importMidi(fileEl.files[0]); fileEl.value = ''; });
  addEventListener('dragover', e => { e.preventDefault(); document.body.classList.add('dropping'); });
  addEventListener('dragleave', e => { if (!e.relatedTarget) document.body.classList.remove('dropping'); });
  addEventListener('drop', e => {
    e.preventDefault(); document.body.classList.remove('dropping');
    if (e.dataTransfer.files[0]) importMidi(e.dataTransfer.files[0]);
  });

  // ── play a key with the mouse ────────────────────────────────────────────
  let held = null;
  keysEl.addEventListener('pointerdown', e => {
    const el = e.target.closest('.key'); if (!el) return;
    e.preventDefault();
    const k = byMidi[el.dataset.midi];
    k.el.classList.add('press');
    held = { k, v: play(k.midi, audio().currentTime, 30, 0.5) };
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
  new ResizeObserver(resize).observe(document.getElementById('stage'));

  function draw() {
    const t = time(), kw = W / whites, hit = H;
    score.update(t);
    g.clearRect(0, 0, W, H);

    // notes: a bar sits exactly on its key (same table as the DOM);
    // its bottom edge lands on the key top at n.start, then it slides into the key
    for (const n of notes) {
      if (n.start > t + AHEAD) break;
      const k = byMidi[n.midi]; if (!k) continue;
      const h = n.dur * pps, y = hit - (n.start + n.dur - t) * pps;
      if (y >= hit || y + h < 0) continue;
      const x = k.x * kw + (k.black ? 1 : 2), w = k.w * kw - (k.black ? 2 : 4);
      const bh = Math.min(h, hit - y), r = Math.min(4, w / 2, bh / 2);
      const grad = g.createLinearGradient(0, y, 0, y + h);
      grad.addColorStop(0, COLOR[n.hand] + '80'); grad.addColorStop(0.7, COLOR[n.hand]);
      g.fillStyle = grad; g.beginPath(); g.roundRect(x, y, w, bh, r); g.fill();
      g.strokeStyle = '#ffffff2e'; g.lineWidth = 1; g.stroke();
      if (bh > 6 && y + h <= hit) { g.fillStyle = '#ffffff55'; g.beginPath(); g.roundRect(x + 1, y + bh - 6, w - 2, 5, 3); g.fill(); }
    }
    // hit line
    const glow = g.createLinearGradient(0, hit - 24, 0, hit);
    glow.addColorStop(0, '#ffffff00'); glow.addColorStop(1, '#ffffff0d');
    g.fillStyle = glow; g.fillRect(0, hit - 24, W, 24);
    g.fillStyle = '#ffffff1f'; g.fillRect(0, hit - 1, W, 1);

    // lit keys + progress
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

  // ── go ───────────────────────────────────────────────────────────────────
  setSpeed(1);
  addSong('old-memory', globalThis.PianoSongs['old-memory']);
  loadSong('old-memory');
})();
