// Synthetic exercises only. No local repertoire is loaded or played.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
const source = name => readFileSync(new URL('../' + name, import.meta.url), 'utf8');
const ctx = vm.createContext({ TextDecoder });
vm.runInContext(source('score.js'), ctx);
vm.runInContext(source('midi.js'), ctx);
const { build, paginate, timing, pitch } = ctx.PianoScore;
const exercise = { key: 'C', time: '4/4', bpm: 120, notes: [] };
for (let beat = 0; beat < 40; beat++) exercise.notes.push({ beat, dur: 1, hand: 'R', midi: 60 + beat % 5 });
exercise.notes.push({ beat: 3, dur: 6, hand: 'L', midi: 48 });
for (const midi of [60, 64, 67, 72]) exercise.notes.push({ beat: 12, dur: .5, hand: 'L', midi });
const model = build(exercise);
assert.equal(model.bars.length, 10);
assert(model.bars[1].events.L.some(e => e.beat === 4 && e.continuation));
assert.equal(model.bars[3].events.L.filter(e => e.beat === 12 && e.midi !== null).length, 4);
assert(model.bars[0].events.L.some(e => e.midi === null && e.beat === 0));
for (const width of [220, 460, 1000]) {
  const pages = paginate(model.bars, width);
  assert.equal(pages.at(-1).end, model.bars.length);
  for (let i = 1; i < pages.length; i++) {
    assert.equal(pages[i].start, pages[i - 1].end, 'each measure appears on one page');
    assert(pages[i].end > pages[i - 1].end, 'pages must advance');
    assert(pages[i].trigger > pages[i - 1].trigger, 'page thresholds must advance');
    assert.equal(pages[i].trigger, model.bars[pages[i - 1].end].start, 'flip at first new measure');
  }
}
assert.equal(paginate(model.bars, 1000)[1].trigger, model.bars[paginate(model.bars, 1000)[1].start].start);
const changed = build({ ...exercise, timeSignatures: [{ beat: 4, time: '3/4' }], keySignatures: [{ beat: 2, key: 'D' }] });
assert.equal(changed.bars[1].end, 7);
const changedEvent = changed.bars[0].events.R.find(e => e.beat === 2);
assert.equal(changedEvent.key, 'D');
assert.equal(pitch(62, changedEvent.key).digit, '1');
assert.equal(pitch(60, 'C').octave, 0);
assert.equal(pitch(48, 'C').octave, -1);
assert.equal(pitch(69, 'Am').digit, '6');
assert.equal(pitch(66, 'D').digit, '3', 'movable notation follows the key');
assert.equal(pitch(66, 'D', 'fixed').digit, '♯4', 'fixed C exposes the same black key');
assert.equal(pitch(70, 'Bb', 'fixed').digit, '♭7', 'flat keys prefer a flat spelling');
assert.equal(pitch(61, 'C', 'fixed').number, '1');
assert.equal(pitch(61, 'C', 'fixed').accidental, '♯');
assert.equal(pitch(58, 'Bb', 'fixed').octave, -1);
const unknown = build({ notes: [{ beat: 0, dur: 1, midi: 60, hand: 'R' }] });
assert.equal(unknown.warnings.length, 3);
assert(unknown.bars.every(b => b.events.L.every(e => e.midi === null)));
assert.equal(build({ ...exercise, notes: [{ beat: 0, dur: 1.5, midi: 60, hand: 'R' }] }).bars[0].events.R.filter(e => e.midi !== null)[0].length, 1.5);
const clock = timing({ bpm: 120, tempos: [{ beat: -1, bpm: 90 }, { beat: 4, bpm: 60 }, { beat: 8, bpm: 180 }] });
for (const beat of [-2, -1, -.25, 0, 3.75, 4, 5, 8, 16]) assert(Math.abs(clock.beat(clock.seconds(beat)) - beat) < 1e-7);
for (const [beat, sec] of [[-2, -7 / 6], [-1, -2 / 3], [0, 0], [4, 2], [5, 3], [8, 6], [11, 7]]) {
  assert(Math.abs(clock.seconds(beat) - sec) < 1e-9, 'tempo segments preserve exact elapsed time including pickup beats');
}

// Build a small SMF with tempo, meter and key changes and isolated exercise tones.
const vlq = n => { const a = [n & 127]; while ((n >>= 7)) a.unshift((n & 127) | 128); return a; };
const track = [];
const event = (delta, ...bytes) => track.push(...vlq(delta), ...bytes);
event(0, 255, 81, 3, 7, 161, 32); // 120 bpm
event(0, 255, 88, 4, 4, 2, 24, 8);
event(0, 255, 89, 2, 0, 0); // C
event(0, 144, 60, 80); event(480, 128, 60, 0);
event(480, 255, 89, 2, 2, 0); // D at beat 2
event(0, 144, 62, 80); event(480, 128, 62, 0);
event(480, 255, 81, 3, 15, 66, 64); // 60 bpm at beat 4
event(0, 255, 88, 4, 3, 2, 24, 8);
event(0, 144, 64, 80); event(480, 128, 64, 0); event(0, 255, 47, 0);
const bytes = new Uint8Array([77,84,104,100,0,0,0,6,0,0,0,1,1,224,77,84,114,107,0,0,track.length >> 8,track.length & 255,...track]);
const imported = ctx.PianoMidi.parse(bytes.buffer, 'Exercise');
assert.equal(imported.key, 'C');
assert(imported.keySignatures.some(k => k.beat === 2 && k.key === 'D'));
assert(imported.timeSignatures.some(s => s.beat === 4 && s.time === '3/4'));
assert.equal(timing(imported).seconds(5), 3);
const withoutKeys = bytes.slice();
for (let i = 0; i < withoutKeys.length - 2; i++) if (withoutKeys[i] === 255 && withoutKeys[i + 1] === 89 && withoutKeys[i + 2] === 2) withoutKeys[i + 1] = 1;
assert.equal(ctx.PianoMidi.parse(withoutKeys.buffer, 'Unknown key exercise').key, null);
// Unknown-key behavior is checked separately; no guessing a key from pitches.
assert(build({ ...exercise, key: null }).warnings.some(w => w.includes('调号未知')));

// Preserve independent attacks and exact tick timing, including a short note,
// leading silence, a roll, and same-pitch overlaps on separate channels.
const smf = tracks => {
  const header = [77,84,104,100,0,0,0,6,0,1,tracks.length >> 8,tracks.length & 255,1,224];
  return new Uint8Array([...header, ...tracks.flatMap(t => [77,84,114,107,(t.length >>> 24) & 255,(t.length >>> 16) & 255,(t.length >>> 8) & 255,t.length & 255,...t])]).buffer;
};
const makeTrack = (name, events, program = 0) => {
  const nameBytes = [...new TextEncoder().encode(name)];
  let last = 0;
  return [0,255,3,...vlq(nameBytes.length),...nameBytes,0,192,program,
    ...events.slice().sort((a,b) => a[0] - b[0]).flatMap(([tick, ...data]) => { const delta = tick - last; last = tick; return [...vlq(delta),...data]; }),0,255,47,0];
};
const precise = ctx.PianoMidi.parse(smf([makeTrack('Piano', [
  [2003,144,60,80], [2027,144,64,80], [2101,145,60,80],
  [2407,128,60,0], [2421,129,60,0], [2427,128,64,0],
  [2450,144,60,80], [2455,128,60,0]
])]), 'Timing exercise');
assert.equal(precise.notes.length, 4, 'overlaps and short attacks survive import');
assert.equal(precise.notes[0].beat, 2003 / 480, 'leading silence and off-grid onset survive');
assert.equal(precise.notes[0].dur, 404 / 480, 'no legato fill or release quantization');
assert.equal(precise.notes[1].beat, 2027 / 480, 'rolled onset stays separate');
assert.equal(precise.notes.at(-1).dur, 5 / 480, 'short note survives');
assert.equal(precise.handAssignment.method, 'pitch');
assert(build(precise).warnings.some(w => w.includes('左右手')));
const separated = ctx.PianoMidi.parse(smf([
  makeTrack('Piano', [[0,144,90,80], [480,128,90,0]]),
  makeTrack('Sound 2', [[0,144,71,80], [480,128,71,0]])
]), 'Two piano parts');
assert.equal(separated.handAssignment.method, 'two-piano-tracks');
assert.equal(separated.notes.find(n => n.midi === 71).hand, 'L', 'upper-register left part remains left');
const instruments = ctx.PianoMidi.parse(smf([
  makeTrack('Piano', [[0,144,90,80], [480,128,90,0]]),
  makeTrack('Strings', [[0,144,71,80], [480,128,71,0]], 44)
]), 'Instrument classes');
assert.equal(instruments.handAssignment.method, 'pitch', 'instruments are not hands');
const lanes = ctx.PianoMidi.parse(smf([
  makeTrack('Piano', [[0,144,90,80], [480,128,90,0]]),
  makeTrack('Piano overlap voice 2', [[0,144,71,80], [480,128,71,0]])
]), 'Overlap lanes');
assert.equal(lanes.handAssignment.method, 'pitch', 'overlap lanes are not hands');
const named = ctx.PianoMidi.parse(smf([
  makeTrack('Left hand', [[0,144,74,80], [480,128,74,0]]),
  makeTrack('Right hand', [[0,144,65,80], [480,128,65,0]])
]), 'Crossed hands');
assert.equal(named.notes.find(n => n.midi === 74).hand, 'L', 'explicit hands survive crossed pitch ranges');
const repeated = ctx.PianoMidi.parse(smf([makeTrack('Exercise', [
  [0,144,60,80], [96,144,60,80], [240,128,60,0], [480,128,60,0]
])]), 'Repeated pitch');
assert.equal(repeated.notes[0].dur, .5, 'same-channel repeated notes pair in onset order');
assert.equal(repeated.notes[1].dur, .8);

// Minimal DOM and silent AudioContext exercise the actual transport and SVG renderer.
class Element {
  constructor(tag = 'div') { this.tagName = tag; this.children = []; this.attrs = {}; this.events = {}; this.dataset = {}; this.style = { setProperty(k, v) { this[k] = v; } }; this.clientWidth = 1000; this.hidden = false; this.textContent = ''; this.className = ''; const set = new Set(); this.classList = { add: x => set.add(x), remove: x => set.delete(x), contains: x => set.has(x), toggle: (x, on) => { on ??= !set.has(x); on ? set.add(x) : set.delete(x); } }; }
  append(...nodes) { this.children.push(...nodes); }
  appendChild(node) { this.append(node); return node; }
  replaceChildren(...nodes) { this.children = nodes; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k]; }
  addEventListener(k, fn) { this.events[k] = fn; }
  querySelector(k) { return k === '.fill' ? fill : knob; }
  getBoundingClientRect() { return { left: 0, width: 1000, height: 400 }; }
  getContext() { return { setTransform() {}, clearRect() {}, createLinearGradient() { return { addColorStop() {} }; }, beginPath() {}, roundRect() {}, fill() {}, stroke() {}, fillRect() {} }; }
  setPointerCapture() {}
  closest() { return null; }
  set innerHTML(value) { this.children = []; this.html = value; }
}
const ids = Object.fromEntries(['keys', 'songs', 'score', 'play', 'speed', 'speed-value', 'progress', 'volume', 'volume-value', 'file', 'status', 'fall', 'stage'].map(x => [x, new Element()]));
const fill = new Element(), knob = new Element(), switches = ['R', 'L'].map(hand => { const b = new Element('button'); b.dataset.hand = hand; b.setAttribute('aria-pressed', 'false'); return b; });
let now = 0, oscillators = [], observed = [];
let frameId = 0;
const frames = new Map();
const runFrame = () => { const batch = [...frames.values()]; frames.clear(); batch.forEach(fn => fn()); };
const param = () => ({ setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {}, cancelScheduledValues() {}, setTargetAtTime() {} });
class AudioContext {
  get currentTime() { return now; }
  state = 'running'; destination = {};
  createDynamicsCompressor() { return { connect() {} }; }
  createGain() { return { gain: param(), connect() {} }; }
  createOscillator() { const o = { frequency: {}, connect() {}, start(t) { this.started = t; }, stop(t) { this.stopped = t; } }; oscillators.push(o); return o; }
}
const ui = vm.createContext({ console, AudioContext, document: { body: new Element(), getElementById: id => ids[id], createElement: tag => new Element(tag), createElementNS: (_, tag) => new Element(tag), querySelectorAll: () => switches }, addEventListener() {}, requestAnimationFrame(fn) { const id = ++frameId; frames.set(id, fn); return id; }, ResizeObserver: class { constructor(fn) { this.fn = fn; } observe(el) { observed.push(el); } }, setInterval() { return 1; }, clearInterval() {}, setTimeout() {}, clearTimeout() {}, devicePixelRatio: 1, PianoSongs: { 'old-memory': { ...exercise, title: 'Exercise', notes: [{ beat: 0, dur: 8, hand: 'R', midi: 60 }, { beat: 8, dur: 1, hand: 'R', midi: 62 }] } } });
vm.runInContext(source('score.js'), ui);
const modeContainer = new Element(), modeScore = ui.PianoScore.create(modeContainer, () => {});
const modeSong = { ...exercise, key: 'D', notes: [
  { beat: 0, dur: 1, midi: 66, hand: 'R' }, { beat: 0, dur: 1, midi: 54, hand: 'L' }
] };
const unchangedSong = JSON.stringify(modeSong);
modeScore.load(modeSong); modeScore.show('R', true); modeScore.show('L', true);
const modeNotes = () => modeContainer.children[1].children[0].children.filter(n => n.attrs['data-midi']);
assert(modeContainer.children[0].children[0].textContent.includes('按琴键 · 1=C · 原调 1=D'));
assert.equal(modeNotes().length, 2);
for (const note of modeNotes()) {
  const number = note.children.find(c => c.attrs.class === 'note-digit');
  const accidental = note.children.find(c => c.attrs.class === 'note-accidental');
  assert.equal(number.textContent, '4'); assert.equal(accidental.textContent, '♯');
  assert(+accidental.attrs.x < +number.attrs.x, 'accidental sits left of the centred digit');
}
modeScore.setMode('movable');
assert(modeNotes().every(n => !n.children.some(c => c.attrs.class === 'note-accidental')));
assert.equal(JSON.stringify(modeSong), unchangedSong, 'notation mode never modifies source pitches or timing');
// Renderer geometry: ascending visual y must mean descending pitch; hit areas and
// octave dots remain inside their symbol bounds, with no neighbouring overlap.
const geometryHeights = [];
for (const count of [2, 4, 6]) {
  const notes = [];
  for (const hand of ['R', 'L']) for (const midi of (hand === 'R' ? [60, 64, 67, 72, 76, 79] : [36, 40, 43, 48, 52, 55]).slice(0, count)) notes.push({ beat: 0, dur: .5, midi, hand });
  const container = new Element(), score = ui.PianoScore.create(container, () => {});
  score.load({ ...exercise, notes }); score.show('R', true); score.show('L', true);
  const viewport = container.children[1], svg = viewport.children[0];
  const height = +svg.attrs.height; geometryHeights.push([count, height]);
  assert(height <= 280, `${count}-note chords fit both hands in 280px: ${height}`);
  for (const hand of ['R', 'L']) {
    const groups = svg.children.filter(n => n.attrs.class === 'score-note ' + hand && n.attrs['data-midi'] !== '' && +n.attrs['data-beat'] === 0);
    let previousBottom = 0, previousMidi = Infinity;
    for (const group of groups) {
      const hit = group.children.find(n => n.tagName === 'rect');
      const top = +hit.attrs.y, bottom = top + +hit.attrs.height;
      assert(+group.attrs['data-midi'] < previousMidi, 'highest chord pitch is first/top');
      assert(top > previousBottom, 'adjacent chord hit/highlight rectangles never overlap');
      assert(top >= 0 && bottom < height, 'all chord symbols fit SVG');
      assert(!group.children.some(n => n.attrs.class === 'duration-label'), 'chord names only in tooltip and accessible label');
      assert(group.attrs['aria-label'].includes('拍'));
      for (const dot of group.children.filter(n => n.tagName === 'circle')) assert(+dot.attrs.cy - +dot.attrs.r >= top && +dot.attrs.cy + +dot.attrs.r <= bottom);
      previousBottom = bottom; previousMidi = +group.attrs['data-midi'];
    }
  }
}
const singleContainer = new Element(), singleScore = ui.PianoScore.create(singleContainer, () => {});
singleScore.load({ ...exercise, notes: [{ beat: 0, dur: .25, midi: 24, hand: 'L' }] }); singleScore.show('L', true);
const low = singleContainer.children[1].children[0].children.find(n => n.attrs['data-midi'] === '24');
const name = low.children.find(n => n.attrs.class === 'duration-label');
const lowestDot = Math.max(...low.children.filter(n => n.tagName === 'circle').map(n => +n.attrs.cy + +n.attrs.r));
assert(+name.attrs.y - 9 >= lowestDot + 1, 'low-octave sixteenth name clears octave dots');
console.log('Renderer SVG heights for 2/4/6-note two-hand eighth-note chords:', geometryHeights);
vm.runInContext(source('piano.js').replace(/\}\)\(\);\s*$/, 'globalThis.transport = { toggle, seek, setSpeed, time, state, loadSong, addSong, score }; })();'), ui);
const t = ui.transport;
assert(observed.includes(ids.stage));
assert.equal(switches[0].getAttribute('aria-pressed'), 'false');
switches[0].events.click(); assert.equal(ids.score.hidden, false);
t.seek(1); t.toggle(true); now = .5;
assert.equal(t.time(), 1.5);
t.setSpeed(.5); assert.equal(t.time(), 1.5);
assert.equal(oscillators.at(-1).started, now, 'held note resumes at new speed');
assert.equal(oscillators.at(-1).stopped - now, 6.5, 'remaining duration uses new speed');
now = 1.5; assert.equal(t.time(), 2);
t.toggle(false); now = 20; assert.equal(t.time(), 2, 'pause freezes');
const svg = ids.score.children[1].children[0];
const cursor = svg.children.at(-1), frozenX = cursor.attrs.x1;
t.score.update(t.time()); assert.equal(cursor.attrs.x1, frozenX);
t.seek(.25); assert.equal(t.time(), .25); assert.notEqual(cursor.attrs.x1, frozenX);
t.toggle(true); now += 1; assert.equal(t.time(), .75);
t.toggle(false);
t.addSong('second', { ...exercise, title: 'Second' }); t.loadSong('second'); assert.equal(t.time(), -2);
const threshold = paginate(model.bars, 956)[1].trigger;
t.seek(0); const firstCursorX = ids.score.children[1].children[0].children.at(-1).attrs.x1;
t.seek((threshold - .001) / 2); const previousPage = ids.score.children[0].children[0].textContent;
ids.score.children[1].scrollLeft = 100;
t.seek(threshold / 2); assert.notEqual(ids.score.children[0].children[0].textContent, previousPage, 'SVG page flips exactly at new measure');
assert.equal(ids.score.children[1].scrollLeft, 0, 'page flip resets horizontal scroll');
assert(Math.abs(+ids.score.children[1].children[0].children.at(-1).attrs.x1 - +firstCursorX) < 1e-6, 'new page cursor starts at same left coordinate');
t.seek((threshold - .001) / 2); assert.equal(ids.score.children[0].children[0].textContent, previousPage, 'backward seek restores prior page');
t.addSong('imported', imported); t.loadSong('imported'); t.seek(2);
assert.equal(t.time(), 2);
t.toggle(true); now += 1; assert.equal(t.time(), 2.5); t.toggle(false);
switches[1].events.click(); assert.equal(switches[1].getAttribute('aria-pressed'), 'true');
switches[0].events.click(); assert.equal(ids.score.hidden, false, 'hand toggles are independent');
switches[1].events.click(); assert.equal(ids.score.hidden, true);
// Zero speed holds time without scheduling infinite oscillator times; raising
// speed resumes only when the transport was already playing.
t.loadSong('old-memory'); t.seek(1); t.setSpeed(1); t.toggle(true);
now += .25; const beforeZero = t.time();
ids.speed.value = '0'; ids.speed.events.input(); runFrame();
const voicesAtZero = oscillators.length;
now += 10;
assert.equal(t.time(), beforeZero);
assert.equal(ids['speed-value'].textContent, '0%');
assert.equal(t.state.playing, true);
t.seek(2); assert.equal(t.time(), 2);
assert.equal(oscillators.length, voicesAtZero, 'zero-speed seek schedules no voices');
ids.speed.value = '37'; ids.speed.events.input(); runFrame();
assert(Math.abs(t.time() - 2) < 1e-9, 'resume preserves frozen position');
now += 2; assert(Math.abs(t.time() - 2.74) < 1e-9);
t.toggle(false); const paused = t.time();
t.setSpeed(0); t.toggle(true); now += 5;
assert.equal(t.time(), paused, 'play at zero also holds position');
t.toggle(false); t.setSpeed(.01); now += 5;
assert.equal(t.time(), paused, 'speed changes while paused never start playback');
t.setSpeed(1); assert.equal(ids['speed-value'].textContent, '100%');
assert(oscillators.every(o => Number.isFinite(o.started) && Number.isFinite(o.stopped)), 'all scheduled audio times remain finite');
// A stationary page must settle, including zero speed. Pointer bursts rebuild
// held voices once, and cancellation releases pointer state just like pointerup.
runFrame(); runFrame(); assert.equal(frames.size, 0, 'paused page has no animation loop');
t.seek(1); t.toggle(true);
const voicesBeforeDrag = oscillators.length;
for (let i = 0; i < 240; i++) { ids.speed.value = String(20 + i % 81); ids.speed.events.input(); }
assert.equal(oscillators.length, voicesBeforeDrag, 'input burst leaves audio rebuild to frame');
runFrame();
assert.equal(oscillators.length, voicesBeforeDrag + 3, 'one held note is rebuilt once for the entire input burst');
assert.equal(t.state.speed, .97);
const down = { button: 0, pointerId: 1, clientX: 200 };
ids.progress.events.pointerdown(down);
assert.equal(t.state.playing, false, 'scrub pauses audio while previewing');
const silentVoices = oscillators.length;
for (let i = 0; i < 200; i++) ids.progress.events.pointermove({ clientX: i * 4 });
runFrame();
assert.equal(oscillators.length, silentVoices, 'scrub previews create no audio voices');
assert(Math.abs(t.time() - .796 * 4.5) < 1e-9, 'latest scrub position wins');
ids.progress.events.pointercancel();
assert.equal(t.state.playing, true, 'cancel restores prior playback state');
assert(!ids.progress.classList.contains('drag'));
ids.progress.events.lostpointercapture();
t.toggle(false);
ids.progress.events.pointerdown(down); ids.progress.events.pointerup();
assert.equal(t.state.playing, false, 'scrubbing a paused song stays paused');
t.setSpeed(0); t.toggle(true); runFrame(); runFrame();
assert.equal(frames.size, 0, 'zero speed has no animation loop');
t.toggle(false);
console.log('PASS: notation, rests/chords/ties, missing metadata, nonoverlapping pagination and left reset, compact chord geometry and hit bounds, meter/key/tempo changes, MIDI metadata, silent transport pause/seek/speed/long-note resume/song switch, independent hand toggles and ResizeObserver wiring.');
