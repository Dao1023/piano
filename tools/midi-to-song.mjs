#!/usr/bin/env node
// tools/midi-to-song.mjs — zero-dependency Standard MIDI File → songs/<song>.json converter.
//
//   node tools/midi-to-song.mjs <in.mid> <out.json> --key D --time 4/4 --title "Old Memory" \
//        [--source "..."] [--bpm <n>] [--js <out.js>] [--id <songId>] \
//        [--note "<free text, e.g. placeholder status>"] \
//        [--hand-split <midi> | --hand-by-track] [--pickup <beats>|auto] [--merge-restrikes] \
//        [--roll-window <beats>] [--roll-pos end|start] [--legato-tol <beats>] [--quiet]
//
// Emits the song schema used by the player (docs/SONG_SCHEMA.md):
//   { title, source, key, time, bpm, pickup, notes: [{ beat, dur, hand, midi, degree, name }] }
// With --js it also writes a dual-format script (classic <script> on file://, importable over http)
// registering the same object on globalThis.PianoSongs[<id>] — generated from the JSON, never hand-edited.
//
// Timing rules (all beats are quarter notes, quantised to a 1/16-note grid = 0.25 beat):
//   * onsets: rounded to the nearest 1/16 note. A "roll" (≥2 notes of one track spread over ≤ --roll-window
//     beats, default 0.2) is an arpeggiated chord: all its notes get one onset — where the LAST note of the roll
//     lands (--roll-pos end, default) or the first (--roll-pos start).
//   * durations: pianists release early, so the note-off is snapped to the next onset of the same track if it lies
//     within --legato-tol beats (default 0.5) after the raw release ("legato fill"); otherwise to the next whole
//     beat if that is within max(0.25, 15 %) of the duration; otherwise to the nearest 1/16 note.
//   * a same-pitch note-on that arrives while the previous same-pitch note of that track is still sounding is a MIDI
//     tie → merged. Back-to-back re-strikes stay separate unless --merge-restrikes is given.
//   * notes shorter than 1/32 are dropped unless they belong to a roll (they take the roll's longest duration) or
//     lead directly into the next note within a 1/16 note (grace-like → 1/16).
//   * bar grid: time-signature events from tick 0. First note on a downbeat → beat 0 / pickup 0; first note in the
//     second half of a bar → pickup (negative beats); in the first half → the first full bar starts with rests;
//     not on a beat at all → the file grid is ignored and beat 0 = first note. --pickup N overrides.
//   * hands: two note tracks whose registers are clearly separated (≤5 % of notes re-classified by the best pitch
//     threshold) → by track (higher → R); otherwise a pitch threshold (--hand-split forces one).

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';

const Q16 = 1 / 4; // 1/16 note = 0.25 quarter beats
const q16 = (x) => Math.round(x / Q16) * Q16;
const q16up = (x) => Math.ceil(x / Q16 - 1e-9) * Q16;

// ---------- CLI ----------
const USAGE = `usage: node tools/midi-to-song.mjs <in.mid> <out.json> --key <D> --time <4/4> --title <title>
                 [--source <text>] [--note <text>] [--bpm <n>] [--js <out.js>] [--id <songId>]
                 [--hand-split <midi>] [--hand-by-track] [--pickup <beats>|auto] [--merge-restrikes]
                 [--roll-window <beats>] [--roll-pos end|start] [--legato-tol <beats>] [--quiet]`;

function parseArgs(argv) {
  const a = { positional: [], handByTrack: false, mergeRestrikes: false, quiet: false, pickup: 'auto', rollWindow: 0.2, rollPos: 'end', legatoTol: 0.5 };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    const need = () => { if (i + 1 >= argv.length) throw new Error(`missing value for ${t}`); return argv[++i]; };
    if (t === '--key') a.key = need();
    else if (t === '--time') a.time = need();
    else if (t === '--title') a.title = need();
    else if (t === '--source') a.source = need();
    else if (t === '--note') a.note = need();
    else if (t === '--bpm') a.bpm = Number(need());
    else if (t === '--js') a.js = need();
    else if (t === '--id') a.id = need();
    else if (t === '--hand-split') a.handSplit = Number(need());
    else if (t === '--hand-by-track') a.handByTrack = true;
    else if (t === '--pickup') a.pickup = need();
    else if (t === '--merge-restrikes') a.mergeRestrikes = true;
    else if (t === '--roll-window') a.rollWindow = Number(need());
    else if (t === '--roll-pos') a.rollPos = need();
    else if (t === '--legato-tol') a.legatoTol = Number(need());
    else if (t === '--quiet') a.quiet = true;
    else if (t === '-h' || t === '--help') { console.log(USAGE); process.exit(0); }
    else if (t.startsWith('--')) throw new Error(`unknown option ${t}`);
    else a.positional.push(t);
  }
  if (a.positional.length !== 2) { console.error(USAGE); process.exit(2); }
  for (const k of ['key', 'time', 'title']) if (!a[k]) { console.error(`--${k} is required\n${USAGE}`); process.exit(2); }
  if (!/^\d+\/\d+$/.test(a.time)) { console.error('--time must look like 4/4'); process.exit(2); }
  if (a.pickup !== 'auto') { a.pickup = Number(a.pickup); if (!Number.isFinite(a.pickup)) { console.error('--pickup must be a number or auto'); process.exit(2); } }
  for (const k of ['bpm', 'rollWindow', 'legatoTol']) if (a[k] !== undefined && !(a[k] > 0)) { console.error(`--${k} must be > 0`); process.exit(2); }
  if (!['end', 'start'].includes(a.rollPos)) { console.error('--roll-pos must be end or start'); process.exit(2); }
  a.in = resolve(a.positional[0]);
  a.out = resolve(a.positional[1]);
  a.id ||= basename(a.out).replace(/\.json$/i, '');
  return a;
}

// ---------- SMF parsing ----------
function parseSMF(buf) {
  if (buf.length < 14 || buf.toString('latin1', 0, 4) !== 'MThd') throw new Error('not a Standard MIDI File (no MThd)');
  const hlen = buf.readUInt32BE(4);
  const header = { format: buf.readUInt16BE(8), ntrk: buf.readUInt16BE(10), division: buf.readUInt16BE(12) };
  const smpte = (header.division & 0x8000) ? { fps: 256 - (header.division >> 8), tpf: header.division & 0xff } : null;
  const division = smpte ? null : header.division;
  if (!smpte && division <= 0) throw new Error(`bad division ${division}`);
  let pos = 8 + hlen;
  const tracks = [];
  for (let t = 0; t < header.ntrk && pos + 8 <= buf.length; t++) {
    const id = buf.toString('latin1', pos, pos + 4);
    if (id !== 'MTrk') throw new Error(`expected MTrk at byte ${pos}, got "${id}"`);
    const len = buf.readUInt32BE(pos + 4);
    tracks.push(parseTrack(buf.subarray(pos + 8, pos + 8 + len), t));
    pos += 8 + len;
  }
  return { ...header, division, smpte, tracks };
}

function parseTrack(data, index) {
  let i = 0, tick = 0, running = 0;
  const events = [];
  const vlq = () => { let v = 0, c; do { c = data[i++]; v = (v << 7) | (c & 0x7f); } while (c & 0x80 && i < data.length); return v; };
  while (i < data.length) {
    tick += vlq();
    let status = data[i];
    if (status & 0x80) { i++; if (status < 0xf0) running = status; } else status = running;
    const type = status & 0xf0;
    if (status === 0xff) {
      const metaType = data[i++]; const len = vlq(); const payload = data.subarray(i, i + len); i += len;
      events.push({ tick, kind: 'meta', metaType, payload });
      if (metaType === 0x2f) break;
    } else if (status === 0xf0 || status === 0xf7) {
      const len = vlq(); i += len;
      events.push({ tick, kind: 'sysex', length: len });
    } else if (!running) {
      throw new Error(`track ${index}: data byte before any status byte at offset ${i}`);
    } else if (type === 0xc0 || type === 0xd0) {
      events.push({ tick, kind: 'ch', status, ch: status & 0x0f, data: [data[i++]] });
    } else {
      events.push({ tick, kind: 'ch', status, ch: status & 0x0f, data: [data[i++], data[i++]] });
    }
  }
  return { index, events, name: '', endTick: tick };
}

// Conductor data (names, tempo map, time signatures) + note on/off pairs → notes.
function collect(smf) {
  const tempos = [], timeSigs = [], keySigs = [];
  const notes = [];
  for (const tr of smf.tracks) {
    const open = new Map(); // `${ch}:${pitch}` → stack of open notes
    for (const ev of tr.events) {
      if (ev.kind === 'meta') {
        const p = ev.payload;
        if (ev.metaType === 0x03) tr.name = Buffer.from(p).toString('latin1').trim();
        else if (ev.metaType === 0x51 && p.length >= 3) tempos.push({ tick: ev.tick, usPerQuarter: (p[0] << 16) | (p[1] << 8) | p[2] });
        else if (ev.metaType === 0x58 && p.length >= 2) timeSigs.push({ tick: ev.tick, nn: p[0], dd: p[1] });
        else if (ev.metaType === 0x59 && p.length >= 2) keySigs.push({ tick: ev.tick, sf: p[0] < 128 ? p[0] : p[0] - 256, mi: p[1] });
        continue;
      }
      if (ev.kind !== 'ch') continue;
      const type = ev.status & 0xf0;
      if (type === 0x90 && ev.data[1] > 0) {
        const key = `${ev.ch}:${ev.data[0]}`;
        if (!open.has(key)) open.set(key, []);
        open.get(key).push({ track: tr.index, ch: ev.ch, pitch: ev.data[0], vel: ev.data[1], onTick: ev.tick, offTick: null });
      } else if (type === 0x80 || (type === 0x90 && ev.data[1] === 0)) {
        const stack = open.get(`${ev.ch}:${ev.data[0]}`);
        if (stack && stack.length) { const n = stack.pop(); n.offTick = ev.tick; notes.push(n); }
      }
    }
    for (const stack of open.values()) for (const n of stack) { n.offTick = tr.endTick; notes.push(n); } // unterminated
  }
  notes.sort((a, b) => a.onTick - b.onTick || a.pitch - b.pitch);
  tempos.sort((a, b) => a.tick - b.tick);
  timeSigs.sort((a, b) => a.tick - b.tick);
  return { notes, tempos, timeSigs, keySigs };
}

// ---------- timing ----------
// ticks → quarter-note beats. PPQ: tick/division. SMPTE: via the tempo map.
function makeTickToBeat(smf, tempos) {
  if (smf.division) return (tick) => tick / smf.division;
  const map = tempos.length ? tempos : [{ tick: 0, usPerQuarter: 500000 }];
  const tps = smf.smpte.fps * smf.smpte.tpf;
  return (tick) => {
    let beat = 0, t = 0, i = 0;
    while (i < map.length && map[i].tick < tick) { beat += ((map[i].tick - t) / tps) * 1e6 / map[i].usPerQuarter; t = map[i].tick; i++; }
    const us = map[Math.min(i, map.length - 1)].usPerQuarter;
    return beat + ((tick - t) / tps) * 1e6 / us;
  };
}

// Bar grid from the time-signature events: [{ startBeat, beats }] up to endBeat.
function buildBars(timeSigs, defaultBeats, endBeat) {
  const sigs = timeSigs.length ? timeSigs : [{ beat: 0, beats: defaultBeats }];
  const bars = [];
  for (let i = 0; i < sigs.length; i++) {
    const end = i + 1 < sigs.length ? sigs[i + 1].beat : Infinity;
    for (let b = sigs[i].beat; b < end - 1e-9 && b < endBeat - 1e-9; b += sigs[i].beats) bars.push({ startBeat: b, beats: sigs[i].beats });
  }
  return bars;
}

// ---------- pitch spelling ----------
const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const FLAT_NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
const KEY_PC = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const DEGREE_OF = { 0: 1, 2: 2, 4: 3, 5: 4, 7: 5, 9: 6, 11: 7 }; // semitones above the (relative) major tonic → 简谱 digit
// Spelling of the 5 chromatic degrees: offsets 1, 6, 8 written as raised (#), 3, 10 as lowered (b).
const CHROMATIC_PREF = { 1: '#', 6: '#', 8: '#', 3: 'b', 10: 'b' };

function parseKey(key) {
  const m = /^([A-G])([b#]?)(m?)$/i.exec(key.trim());
  if (!m) throw new Error(`unsupported key "${key}"`);
  let pc = (KEY_PC[m[1].toUpperCase()] + (m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0) + 12) % 12;
  const minor = m[3].toLowerCase() === 'm';
  if (minor) pc = (pc + 3) % 12; // relative major: spell with its scale
  return { label: key.trim(), minor, tonicPc: pc };
}

function spell(midi, key) {
  const pc = midi % 12;
  const off = (pc - key.tonicPc + 12) % 12;
  let degree;
  if (DEGREE_OF[off] !== undefined) degree = String(DEGREE_OF[off]);
  else degree = CHROMATIC_PREF[off] + String(DEGREE_OF[(off + (CHROMATIC_PREF[off] === '#' ? -1 : 1) + 12) % 12]);
  // 简谱 central octave = tonic … leading tone in the octave whose tonic lies in midi 60..71 (1=C → C4=60; 1=D → D4=62 … 7=C#5=73)
  const base = 60 + key.tonicPc;
  const oct = Math.floor((midi - base) / 12);
  const suffix = oct > 0 ? "'".repeat(oct) : ','.repeat(-oct);
  const name = (CHROMATIC_PREF[off] === 'b' ? FLAT_NAMES : NOTE_NAMES)[pc] + (Math.floor(midi / 12) - 1);
  return { degree: degree + suffix, name };
}

// ---------- hands ----------
function assignHands(notes, opts, log, trackNames) {
  const byTrack = new Map();
  for (const n of notes) { if (!byTrack.has(n.track)) byTrack.set(n.track, []); byTrack.get(n.track).push(n); }
  const median = (arr) => { const s = [...arr].sort((a, b) => a - b); return s[s.length >> 1]; };
  const stats = [...byTrack.keys()].map((t) => { const ps = byTrack.get(t).map((n) => n.pitch); return { track: t, name: trackNames[t], min: Math.min(...ps), max: Math.max(...ps), med: median(ps) }; })
    .sort((a, b) => b.med - a.med);

  if (opts.handSplit !== undefined) {
    for (const n of notes) n.hand = n.pitch >= opts.handSplit ? 'R' : 'L';
    log(`hand split: pitch threshold midi ${opts.handSplit} (user-set); R = >= ${opts.handSplit}`);
    return;
  }
  if (stats.length >= 2) {
    const hi = stats[0], lo = stats[stats.length - 1];
    const hiP = byTrack.get(hi.track).map((n) => n.pitch), loP = byTrack.get(lo.track).map((n) => n.pitch);
    let best = { mis: Infinity, t: 60 };
    for (let t = 0; t <= 128; t++) {
      const mis = hiP.filter((p) => p < t).length + loP.filter((p) => p >= t).length;
      if (mis < best.mis) best = { mis, t };
    }
    const total = notes.length;
    const useTrack = opts.handByTrack || (stats.length === 2 && best.mis / total <= 0.05);
    if (useTrack) {
      if (stats.length !== 2) throw new Error(`--hand-by-track needs exactly 2 note tracks, found ${stats.length}; use --hand-split`);
      for (const n of notes) n.hand = n.track === hi.track ? 'R' : 'L';
      log(`hand split: by track — track ${hi.track} "${hi.name}" → R (midi ${hi.min}–${hi.max}, median ${hi.med}), track ${lo.track} "${lo.name}" → L (midi ${lo.min}–${lo.max}, median ${lo.med}); ` +
          `the best pitch threshold ${best.t} would re-classify ${best.mis}/${total} notes (${(100 * best.mis / total).toFixed(1)} %)`);
      return;
    }
    for (const n of notes) n.hand = n.pitch >= best.t ? 'R' : 'L';
    log(`hand split: pitch threshold midi ${best.t} (tracks overlap: ${best.mis}/${total} notes); R = >= ${best.t}`);
    return;
  }
  for (const n of notes) n.hand = n.pitch >= 60 ? 'R' : 'L';
  log('hand split: single note track, default pitch threshold midi 60; R = >= 60');
}

// ---------- main ----------
function main() {
  const opts = parseArgs(process.argv.slice(2));
  const log = (s) => { if (!opts.quiet) console.log(s); };
  const warn = (s) => console.error(`warning: ${s}`);
  const smf = parseSMF(readFileSync(opts.in));
  const { notes: rawNotes, tempos, timeSigs } = collect(smf);
  const tickToBeat = makeTickToBeat(smf, tempos);
  const trackNames = smf.tracks.map((t) => t.name);
  log(`file: format ${smf.format}, ${smf.ntrk} track(s), division ${smf.division ?? `${smf.smpte.fps} fps × ${smf.smpte.tpf}`}; ` +
      smf.tracks.map((t, i) => `#${i} "${t.name}" (${rawNotes.filter((n) => n.track === i).length} notes)`).join(', '));

  // tempo → bpm
  if (!tempos.length) warn('no tempo event; assuming 120 bpm');
  const firstTempo = tempos[0] ?? { usPerQuarter: 500000 };
  const bpm = Math.round(60_000_000 / firstTempo.usPerQuarter * 10) / 10;
  const distinct = new Set(tempos.map((t) => t.usPerQuarter));
  log(`tempo map: ${tempos.length} tempo event(s), ${distinct.size} distinct → ${bpm} bpm${distinct.size > 1 ? ' (first value used; tempo changes ignored for beats)' : ''}`);

  // time signature & bar grid
  const [nn, dd] = opts.time.split('/').map(Number);
  const beatsPerBar = nn * 4 / dd;
  for (const s of timeSigs) { s.beats = s.nn * 4 / 2 ** s.dd; s.beat = tickToBeat(s.tick); }
  const sigList = timeSigs.map((s) => `${s.nn}/${2 ** s.dd} (beat ${s.beat})`);
  const oddBars = timeSigs.filter((s) => Math.abs(s.beats - beatsPerBar) > 1e-9);
  for (const s of oddBars) warn(`MIDI time signature ${s.nn}/${2 ** s.dd} at beat ${s.beat} differs from --time ${opts.time} (kept as a short bar)`);
  log(`time signatures: ${sigList.length ? sigList.join(', ') : '(none in file)'}; nominal ${opts.time}`);

  const firstOn = rawNotes.length ? rawNotes[0].onTick : 0;
  const lastOff = rawNotes.reduce((m, n) => Math.max(m, n.offTick), 0);
  const bars = buildBars(timeSigs, beatsPerBar, tickToBeat(lastOff) + beatsPerBar);

  // beat 0 and pickup
  const firstBeatRaw = tickToBeat(firstOn);
  let originBeat, pickup;
  const eps = 1e-6;
  const bar = bars.find((b) => firstBeatRaw >= b.startBeat - eps && firstBeatRaw < b.startBeat + b.beats - eps) ?? bars[0];
  const posInBar = firstBeatRaw - bar.startBeat;
  if (opts.pickup !== 'auto') { pickup = opts.pickup; originBeat = firstBeatRaw + pickup; }
  else if (Math.abs(posInBar) < 1 / 32) { originBeat = bar.startBeat; pickup = 0; }
  else if (Math.abs(posInBar - q16(posInBar)) < 1 / 32 && q16(posInBar) > 0) {
    if (q16(posInBar) > bar.beats / 2) { pickup = bar.beats - q16(posInBar); originBeat = bar.startBeat + bar.beats; }
    else { originBeat = bar.startBeat; pickup = 0; }
  } else {
    warn(`first note at beat ${firstBeatRaw.toFixed(4)} (${posInBar.toFixed(4)} into its bar) is not on a beat; ignoring the file grid, beat 0 = first note`);
    originBeat = q16(firstBeatRaw); pickup = 0;
  }
  log(`first note-on: tick ${firstOn} = beat ${firstBeatRaw.toFixed(4)} on the file grid (${posInBar.toFixed(4)} into bar ${bars.indexOf(bar) + 1}) → beat 0 = file beat ${originBeat}, pickup = ${pickup}`);

  // raw beats relative to origin
  const notes = rawNotes.map((n) => ({ ...n, onRaw: tickToBeat(n.onTick) - originBeat, offRaw: tickToBeat(n.offTick) - originBeat }));
  assignHands(notes, opts, log, trackNames);

  // merge MIDI ties: same track & pitch, overlapping (or same quantised onset); optionally re-strikes
  notes.sort((a, b) => a.onRaw - b.onRaw || a.pitch - b.pitch);
  const merged = [];
  const lastByKey = new Map();
  for (const n of notes) {
    const key = `${n.track}:${n.pitch}`;
    const prev = lastByKey.get(key);
    if (prev && (n.onRaw < prev.offRaw - eps || (opts.mergeRestrikes && Math.abs(n.onRaw - prev.offRaw) < eps) || q16(n.onRaw) === q16(prev.onRaw))) {
      prev.offRaw = Math.max(prev.offRaw, n.offRaw); prev.mergedCount = (prev.mergedCount ?? 0) + 1; continue;
    }
    lastByKey.set(key, n); merged.push(n);
  }
  const tiesMerged = notes.length - merged.length;

  // rolls: per track, group notes whose first-to-current onset spread ≤ rollWindow
  const byTrack = new Map();
  for (const n of merged) { if (!byTrack.has(n.track)) byTrack.set(n.track, []); byTrack.get(n.track).push(n); }
  let rolls = 0;
  const clusters = [];
  for (const ns of byTrack.values()) {
    let cur = null;
    for (const n of ns) {
      if (cur && n.onRaw - cur.first.onRaw <= opts.rollWindow + eps) cur.members.push(n);
      else { cur = { first: n, members: [n], track: n.track }; clusters.push(cur); }
      n.cluster = cur;
    }
  }
  for (const c of clusters) {
    const last = c.members[c.members.length - 1];
    c.on = q16(opts.rollPos === 'end' ? last.onRaw : c.first.onRaw);
    c.maxRaw = Math.max(...c.members.map((m) => m.offRaw - m.onRaw));
    if (c.members.length > 1 && last.onRaw - c.first.onRaw > 0.05) rolls++;
  }
  const sortedClusters = clusters.sort((a, b) => a.on - b.on);
  for (let i = 0; i < sortedClusters.length; i++) {
    const c = sortedClusters[i];
    c.next = null;
    for (let j = i + 1; j < sortedClusters.length; j++) if (sortedClusters[j].track === c.track && sortedClusters[j].on > c.on) { c.next = sortedClusters[j].on; break; }
  }
  log(`rolls: ${rolls} arpeggiated chord(s) detected (spread ≤ ${opts.rollWindow} beat), placed where the roll's ${opts.rollPos} note lands`);

  // next same-pitch onset per track (after quantisation) for clamping
  const nextSamePitch = new Map();
  const seenPitch = new Map();
  for (let i = sortedClusters.length - 1; i >= 0; i--) {
    for (const m of sortedClusters[i].members) {
      const key = `${m.track}:${m.pitch}`;
      nextSamePitch.set(m, seenPitch.has(key) ? seenPitch.get(key) : Infinity);
    }
    for (const m of sortedClusters[i].members) seenPitch.set(`${m.track}:${m.pitch}`, sortedClusters[i].on);
  }
  // next onset of the same hand (any pitch) after this cluster — for grace detection
  const nextHandOn = new Map();
  const handNext = new Map();
  for (let i = sortedClusters.length - 1; i >= 0; i--) {
    const c = sortedClusters[i];
    for (const m of c.members) nextHandOn.set(m, handNext.has(m.hand) ? handNext.get(m.hand) : Infinity);
    handNext.set(c.hand, c.on);
  }

  const key = parseKey(opts.key);
  const out = [];
  let dropped = 0, grace = 0, rescued = 0;
  for (const c of sortedClusters) {
    for (const n of c.members) {
      const rawDur = n.offRaw - n.onRaw;
      let end;
      if (c.next !== null && n.offRaw <= c.next + eps && c.next - n.offRaw <= opts.legatoTol + eps) end = c.next;      // legato fill
      else {                                                                                                                // beat snap / nearest 16th
        const beatUp = Math.ceil(n.offRaw - eps);
        end = beatUp - n.offRaw <= Math.max(Q16, 0.15 * rawDur) + eps ? beatUp : q16(n.offRaw);                       // beat snap / nearest 16th
      }
      let dur = end - c.on;
      if (dur < 0) dur = 0;
      if (rawDur < 1 / 32 - eps) {
        if (c.members.length > 1 && c.maxRaw >= 1 / 32) { dur = Math.max(dur, q16up(c.maxRaw)); rescued++; }           // roll member: take the roll's duration
        else {
          const lead = nextHandOn.get(n) - c.on;
          if (lead > 0 && lead <= Q16 + eps) { dur = Math.min(Q16, Math.max(lead, 1 / 32)); grace++; }                  // grace-like
          else { dropped++; continue; }
        }
      }
      if (dur < Q16 - eps) dur = Q16;
      const gap = nextSamePitch.get(n) - c.on;
      if (gap > 0 && dur > gap + eps) dur = Math.max(gap, 1 / 32);
      const { degree, name } = spell(n.pitch, key);
      out.push({ beat: c.on, dur, hand: n.hand, midi: n.pitch, degree, name });
    }
  }
  out.sort((a, b) => a.beat - b.beat || (a.hand === b.hand ? a.midi - b.midi : a.hand === 'L' ? -1 : 1));

  const song = {
    title: opts.title,
    source: opts.source ?? `MIDI import: ${basename(opts.in)}`,
    ...(opts.note ? { note: opts.note } : {}),
    key: opts.key,
    time: opts.time,
    bpm: opts.bpm ?? bpm,
    pickup,
    notes: out,
  };
  mkdirSync(dirname(opts.out), { recursive: true });
  writeFileSync(opts.out, JSON.stringify(song, null, 2) + '\n', 'utf8');
  log(`wrote ${opts.out}: ${out.length} notes (${tiesMerged} MIDI tie(s) merged, ${dropped} dropped < 1/32, ${grace} grace-like kept, ${rescued} roll member(s) given the roll's duration)`);

  if (opts.js) {
    const jsPath = resolve(opts.js);
    const js = `// 双格式：file:// 下作为普通 <script> 加载；http 下也可被 import() 加载\n` +
      `// 由 tools/midi-to-song.mjs 从 ${basename(opts.out)} 生成——请勿手改，改 JSON 后重新生成。\n` +
      `(function (root) {\n  const song = ${JSON.stringify(song, null, 2)};\n  (root.PianoSongs = root.PianoSongs || {})[${JSON.stringify(opts.id)}] = song;\n})(globalThis);\n`;
    mkdirSync(dirname(jsPath), { recursive: true });
    writeFileSync(jsPath, js, 'utf8');
    log(`wrote ${jsPath} (dual format, id "${opts.id}")`);
  }

  // ---------- sanity check on the real bar grid (shifted by the origin) ----------
  const totalBeats = out.reduce((m, n) => Math.max(m, n.beat + n.dur), 0);
  const grid = bars.map((b) => ({ startBeat: b.startBeat - originBeat, beats: b.beats })).filter((b) => b.startBeat < totalBeats - eps || b.startBeat <= 0);
  const barOf = (x) => { let lo = 0, hi = grid.length - 1, best = 0; while (lo <= hi) { const mid = (lo + hi) >> 1; if (grid[mid].startBeat <= x + eps) { best = mid; lo = mid + 1; } else hi = mid - 1; } return best; };
  const totalBars = Math.max(barOf(totalBeats - eps) + 1, barOf(Math.max(0, totalBeats - eps)) + 1);
  const lo = Math.min(...out.map((n) => n.midi)), hi = Math.max(...out.map((n) => n.midi));
  const badRange = out.filter((n) => n.midi < 36 || n.midi > 96).map((n) => `${n.name}@${n.beat}`);
  const perBar = new Map();
  for (const n of out) { const b = barOf(n.beat); if (!perBar.has(b)) perBar.set(b, { L: [], R: [] }); const g = grid[b]; perBar.get(b)[n.hand].push([Math.max(n.beat, g.startBeat), Math.min(n.beat + n.dur, g.startBeat + g.beats)]); }
  const unionLen = (ivs) => { ivs.sort((a, b) => a[0] - b[0]); let len = 0, cur = null; for (const [s, e] of ivs) { if (!cur || s > cur[1] + eps) { if (cur) len += cur[1] - cur[0]; cur = [s, e]; } else cur[1] = Math.max(cur[1], e); } if (cur) len += cur[1] - cur[0]; return len; };
  const over = [];
  for (let b = 0; b < totalBars; b++) { const e = perBar.get(b) ?? { L: [], R: [] }; for (const h of ['L', 'R']) { const len = unionLen(e[h]); if (len > grid[b].beats + 1e-6) over.push(`bar ${b + 1} ${h} ${len.toFixed(2)}`); } }
  const offGrid = out.filter((n) => Math.abs(n.beat / Q16 - Math.round(n.beat / Q16)) > 1e-6 || Math.abs(n.dur / Q16 - Math.round(n.dur / Q16)) > 1e-6).length;
  const shortBars = grid.map((g, i) => ({ g, i })).filter(({ g }) => Math.abs(g.beats - beatsPerBar) > 1e-9).map(({ g, i }) => `#${i + 1} (${g.beats} beats)`);
  console.log(`sanity: ${out.length} notes, ${totalBars} bars (${totalBeats} beats ≈ ${(totalBeats * 60 / song.bpm).toFixed(1)} s at ♩=${song.bpm})` +
    `${shortBars.length ? `; short bar(s) vs ${opts.time}: ${shortBars.join(', ')}` : ''}; midi ${lo}–${hi} ${badRange.length ? 'OUTSIDE 36–96: ' + badRange.join(', ') : 'OK'}; ` +
    `per-hand bar fill: ${over.length ? 'OVER in ' + over.join(', ') : 'OK'}; off-grid: ${offGrid}`);
  if (badRange.length || over.length || offGrid) process.exitCode = 1;
}

main();
