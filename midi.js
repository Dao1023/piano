// midi.js — Standard MIDI File → song schema (docs/SONG_SCHEMA.md), in the browser. Zero dependencies.
// Port of tools/midi-to-song.mjs (timing rules, see there): onsets on a 1/16 grid, rolls collapse to one
// onset, legato fill, ties merged, hands by track (higher → R).
(function () {
  'use strict';
  const Q16 = 1 / 4, q16 = x => Math.round(x / Q16) * Q16;
  const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const median = arr => arr.sort((x, y) => x - y)[arr.length >> 1];

  function parseTrack(u8) {
    let i = 0, tick = 0, running = 0;
    const events = [];
    const vlq = () => { let v = 0, c; do { c = u8[i++]; v = (v << 7) | (c & 0x7f); } while (c & 0x80 && i < u8.length); return v; };
    while (i < u8.length) {
      tick += vlq();
      let status = u8[i];
      if (status & 0x80) { i++; if (status < 0xf0) running = status; } else status = running;
      const type = status & 0xf0;
      if (status === 0xff) {
        const meta = u8[i++], len = vlq(), payload = u8.subarray(i, i + len); i += len;
        events.push({ tick, meta, payload });
        if (meta === 0x2f) break;
      } else if (status === 0xf0 || status === 0xf7) i += vlq();
      else if (type === 0xc0 || type === 0xd0) events.push({ tick, status, a: u8[i++], b: 0 });
      else if (status & 0x80) events.push({ tick, status, a: u8[i++], b: u8[i++] });
    }
    return { events, endTick: tick };
  }

  function parse(buf, title) {
    const d = new DataView(buf), u8 = new Uint8Array(buf);
    if (buf.byteLength < 14 || String.fromCharCode(...u8.subarray(0, 4)) !== 'MThd') throw new Error('不是 Standard MIDI 文件');
    const ntrk = d.getUint16(10), division = d.getUint16(12);
    if (division & 0x8000) throw new Error('不支持 SMPTE 时间格式');
    const tracks = [];
    for (let pos = 8 + d.getUint32(4), t = 0; t < ntrk && pos + 8 <= buf.byteLength; t++) {
      const len = d.getUint32(pos + 4);
      tracks.push(parseTrack(u8.subarray(pos + 8, pos + 8 + len)));
      pos += 8 + len;
    }

    // conductor events + note on/off pairs
    const tempos = [], sigs = [], keySigs = [], raw = [];
    tracks.forEach((tr, index) => {
      const open = new Map();
      const release = (ch, p, tick) => { const s = open.get(ch << 8 | p); if (s && s.length) { const n = s.pop(); n.offTick = tick; raw.push(n); } };
      for (const ev of tr.events) {
        if (ev.meta !== undefined) {
          const p = ev.payload;
          if (ev.meta === 0x51 && p.length >= 3) tempos.push({ tick: ev.tick, us: (p[0] << 16) | (p[1] << 8) | p[2] });
          else if (ev.meta === 0x58 && p.length >= 2) sigs.push({ tick: ev.tick, nn: p[0], dd: p[1], beats: p[0] * 4 / 2 ** p[1] });
          else if (ev.meta === 0x59 && p.length >= 2) {
            const sf = p[0] > 127 ? p[0] - 256 : p[0];
            const names = p[1] === 1 ? ['Abm', 'Ebm', 'Bbm', 'Fm', 'Cm', 'Gm', 'Dm', 'Am', 'Em', 'Bm', 'F#m', 'C#m', 'G#m', 'D#m', 'A#m'] : ['Cb', 'Gb', 'Db', 'Ab', 'Eb', 'Bb', 'F', 'C', 'G', 'D', 'A', 'E', 'B', 'F#', 'C#'];
            if (sf >= -7 && sf <= 7) keySigs.push({ tick: ev.tick, key: names[sf + 7] });
          }
          continue;
        }
        const type = ev.status & 0xf0, ch = ev.status & 0x0f;
        if (type === 0x90 && ev.b > 0) {
          const k = ch << 8 | ev.a;
          if (!open.has(k)) open.set(k, []);
          open.get(k).push({ track: index, pitch: ev.a, onTick: ev.tick, offTick: tr.endTick });
        } else if (type === 0x80 || type === 0x90) release(ch, ev.a, ev.tick);
      }
      for (const s of open.values()) for (const n of s) raw.push(n); // never released
    });
    if (!raw.length) throw new Error('文件里没有音符');
    raw.sort((a, b) => a.onTick - b.onTick || a.pitch - b.pitch);
    tempos.sort((a, b) => a.tick - b.tick); sigs.sort((a, b) => a.tick - b.tick);

    const toBeat = tick => tick / division;
    const sig = sigs.filter(s => s.tick === 0).pop() ?? { nn: 4, dd: 2, beats: 4 };
    const barLen = beat => (sigs.filter(s => s.tick / division <= beat).pop() ?? sig).beats;

    // beat 0 = the downbeat before the first note; a first note late in its bar is a pickup
    let bar = 0, first = toBeat(raw[0].onTick);
    while (true) {
      const nextSig = sigs.find(s => toBeat(s.tick) > bar + 1e-6);
      const nextBar = Math.min(bar + barLen(bar), nextSig ? toBeat(nextSig.tick) : Infinity);
      if (nextBar > first) break;
      bar = nextBar;
    }
    const pos = first - bar, len = barLen(bar);
    const pickup = pos > len / 2 && Math.abs(pos) >= 1 / 32;
    const origin = pickup ? bar + len : bar;

    // hands: several tracks → by track, above the overall median pitch → R; one track → pitch 60
    const byTrack = new Map();
    for (const n of raw) { if (!byTrack.has(n.track)) byTrack.set(n.track, []); byTrack.get(n.track).push(n); }
    const split = median(raw.map(n => n.pitch));
    for (const ns of byTrack.values()) {
      const hand = byTrack.size > 1 ? (median(ns.map(n => n.pitch)) >= split ? 'R' : 'L') : null;
      for (const n of ns) n.hand = hand ?? (n.pitch >= 60 ? 'R' : 'L');
    }

    // beats relative to origin; ties (same track & pitch, overlapping) merge into the first note
    for (const n of raw) { n.on = toBeat(n.onTick) - origin; n.off = toBeat(n.offTick) - origin; }
    const lastTie = new Map(), kept = [];
    for (const n of raw) {
      const k = n.track + ':' + n.pitch, prev = lastTie.get(k);
      if (prev && n.on < prev.off - 1e-6) prev.off = Math.max(prev.off, n.off);
      else { lastTie.set(k, n); kept.push(n); }
    }

    // per track: a roll (onsets within 0.2 beat) shares one onset at its last note
    const out = [];
    for (const track of byTrack.keys()) {
      const groups = [];
      for (const n of kept) {
        if (n.track !== track) continue;
        const g = groups[groups.length - 1];
        if (g && n.on - g[0].on <= 0.2 + 1e-6) g.push(n); else groups.push([n]);
      }
      const onset = g => q16(g[g.length - 1].on);
      groups.forEach((g, i) => {
        const on = onset(g), next = groups[i + 1] ? onset(groups[i + 1]) : Infinity;
        const nextSame = new Map();
        for (let j = groups.length - 1; j >= 0; j--) for (const m of groups[j]) { m.nextSame = nextSame.get(m.pitch) ?? Infinity; nextSame.set(m.pitch, onset(groups[j])); }
        for (const n of g) {
          const rawDur = n.off - n.on;
          let end;
          if (n.off <= next && next - n.off <= 0.5 + 1e-6) end = next;                                // legato fill
          else if (Math.ceil(n.off - 1e-6) - n.off <= Math.max(Q16, 0.15 * rawDur) + 1e-6) end = Math.ceil(n.off - 1e-6);
          else end = q16(n.off);
          let dur = Math.max(end - on, 0);
          if (rawDur < 1 / 32 - 1e-6) { if (g.length > 1) dur = Math.max(dur, q16(Math.max(...g.map(m => m.off - m.on)))); else continue; }
          dur = Math.max(dur, Q16);
          if (n.nextSame - on > 0) dur = Math.min(dur, Math.max(n.nextSame - on, 1 / 32));
          out.push({ beat: on, dur, hand: n.hand, midi: n.pitch, name: NAMES[n.pitch % 12] + (Math.floor(n.pitch / 12) - 1) });
        }
      });
    }
    out.sort((a, b) => a.beat - b.beat || a.midi - b.midi);
    const timeSignatures = [{ beat: -origin, time: `${sig.nn}/${2 ** sig.dd}` }, ...sigs.map(s => ({ beat: toBeat(s.tick) - origin, time: `${s.nn}/${2 ** s.dd}` }))];
    const keySignatures = keySigs.sort((a, b) => a.tick - b.tick).map(k => ({ beat: toBeat(k.tick) - origin, key: k.key }));
    // Rebase tempo events while retaining the tempo active at the new beat zero.
    const activeTempo = tempos.filter(t => toBeat(t.tick) <= origin).pop();
    const tempoMap = [{ beat: -origin, bpm: 120 }, ...tempos.map(t => ({ beat: toBeat(t.tick) - origin, bpm: 60000000 / t.us }))];
    const activeKey = keySignatures.filter(k => k.beat <= 0).pop()?.key;
    const activeSig = timeSignatures.filter(s => s.beat <= 0).pop()?.time;
    return { title, source: 'MIDI 导入', key: activeKey || null, time: activeSig || `${sig.nn}/${2 ** sig.dd}`, bpm: 60000000 / (activeTempo?.us ?? 500000), pickup: pickup ? origin - first : 0,
      tempos: tempoMap, timeSignatures, keySignatures, notes: out };
  }

  globalThis.PianoMidi = { parse };
})();
