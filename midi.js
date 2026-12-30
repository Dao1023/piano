// midi.js — Standard MIDI File → song schema (docs/SONG_SCHEMA.md), in the browser. Zero dependencies.
// Playback preserves MIDI ticks, independent attacks, overlaps and leading silence.
// Track-based hand assignment is limited to explicit hand names or two separated piano parts.
(function () {
  'use strict';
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
      } else if (status === 0xf0 || status === 0xf7) { const len = vlq(); i += len; }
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
    if (!division) throw new Error('无效的 MIDI 时间分辨率');
    const tracks = [];
    for (let pos = 8 + d.getUint32(4), t = 0; t < ntrk && pos + 8 <= buf.byteLength; t++) {
      const len = d.getUint32(pos + 4);
      tracks.push(parseTrack(u8.subarray(pos + 8, pos + 8 + len)));
      pos += 8 + len;
    }

    // conductor events + note on/off pairs
    const tempos = [], sigs = [], keySigs = [], raw = [];
    tracks.forEach((tr, index) => {
      const open = new Map(); tr.name = ''; tr.programs = new Set();
      // Pair repeated same-channel/pitch notes in onset order (FIFO).
      const release = (ch, p, tick) => { const s = open.get(ch << 8 | p); if (s && s.length) { const n = s.shift(); n.offTick = tick; raw.push(n); } };
      for (const ev of tr.events) {
        if (ev.meta !== undefined) {
          const p = ev.payload;
          if (ev.meta === 0x03) tr.name = new TextDecoder().decode(p);
          else if (ev.meta === 0x51 && p.length >= 3) tempos.push({ tick: ev.tick, us: (p[0] << 16) | (p[1] << 8) | p[2] });
          else if (ev.meta === 0x58 && p.length >= 2) sigs.push({ tick: ev.tick, nn: p[0], dd: p[1], beats: p[0] * 4 / 2 ** p[1] });
          else if (ev.meta === 0x59 && p.length >= 2) {
            const sf = p[0] > 127 ? p[0] - 256 : p[0];
            const names = p[1] === 1 ? ['Abm', 'Ebm', 'Bbm', 'Fm', 'Cm', 'Gm', 'Dm', 'Am', 'Em', 'Bm', 'F#m', 'C#m', 'G#m', 'D#m', 'A#m'] : ['Cb', 'Gb', 'Db', 'Ab', 'Eb', 'Bb', 'F', 'C', 'G', 'D', 'A', 'E', 'B', 'F#', 'C#'];
            if (sf >= -7 && sf <= 7) keySigs.push({ tick: ev.tick, key: names[sf + 7] });
          }
          continue;
        }
        const type = ev.status & 0xf0, ch = ev.status & 0x0f;
        if (type === 0xc0) tr.programs.add(ev.a);
        if (type === 0x90 && ev.b > 0) {
          const k = ch << 8 | ev.a;
          if (!open.has(k)) open.set(k, []);
          open.get(k).push({ track: index, channel: ch, pitch: ev.a, velocity: ev.b, onTick: ev.tick, offTick: tr.endTick });
        } else if (type === 0x80 || type === 0x90) release(ch, ev.a, ev.tick);
      }
      for (const s of open.values()) for (const n of s) raw.push(n); // never released
    });
    if (!raw.length) throw new Error('文件里没有音符');
    raw.sort((a, b) => a.onTick - b.onTick || a.pitch - b.pitch);
    tempos.sort((a, b) => a.tick - b.tick); sigs.sort((a, b) => a.tick - b.tick);

    const toBeat = tick => tick / division;
    const sig = sigs.filter(s => s.tick === 0).pop() ?? { nn: 4, dd: 2, beats: 4 };

    // Instrument classes and overlap-encoding lanes are not left/right hands.
    const byTrack = new Map();
    for (const n of raw) { if (!byTrack.has(n.track)) byTrack.set(n.track, []); byTrack.get(n.track).push(n); }
    const ids = [...byTrack.keys()];
    const namedHand = name => /(?:\bright\s*hand\b|\brh\b|右手)/i.test(name) ? 'R' : /(?:\bleft\s*hand\b|\blh\b|左手)/i.test(name) ? 'L' : null;
    const assigned = new Map(ids.map(id => [id, namedHand(tracks[id].name)]));
    let handAssignment = { method: 'pitch', approximate: true, message: '左右手按音高估计，尚未经人工确认' };
    if (ids.every(id => assigned.get(id)) && new Set(assigned.values()).size === 2) {
      handAssignment = { method: 'named-tracks', approximate: false };
    } else if (ids.length === 2 && ids.every(id => !/overlap\s*voice/i.test(tracks[id].name) && [...tracks[id].programs].every(p => p === 0) && byTrack.get(id).every(n => n.channel !== 9))) {
      const ordered = ids.slice().sort((a, b) => median(byTrack.get(a).map(n => n.pitch)) - median(byTrack.get(b).map(n => n.pitch)));
      const [low, high] = ordered;
      let mistakes = Infinity;
      for (let split = 0; split <= 128; split++) mistakes = Math.min(mistakes, byTrack.get(low).filter(n => n.pitch >= split).length + byTrack.get(high).filter(n => n.pitch < split).length);
      if (mistakes / raw.length <= .05) {
        assigned.set(low, 'L'); assigned.set(high, 'R');
        handAssignment = { method: 'two-piano-tracks', approximate: true, message: '左右手按两个钢琴音轨的音区推定，尚未经人工确认' };
      }
    }
    const out = raw.filter(n => n.offTick > n.onTick).map(n => ({
      beat: toBeat(n.onTick), dur: toBeat(n.offTick - n.onTick),
      hand: handAssignment.method === 'pitch' ? (n.pitch >= 60 ? 'R' : 'L') : assigned.get(n.track),
      midi: n.pitch, velocity: n.velocity, sourceTrack: n.track, channel: n.channel,
      name: NAMES[n.pitch % 12] + (Math.floor(n.pitch / 12) - 1)
    }));
    out.sort((a, b) => a.beat - b.beat || a.midi - b.midi);
    const timeSignatures = [{ beat: 0, time: `${sig.nn}/${2 ** sig.dd}` }, ...sigs.map(s => ({ beat: toBeat(s.tick), time: `${s.nn}/${2 ** s.dd}` }))];
    const keySignatures = keySigs.sort((a, b) => a.tick - b.tick).map(k => ({ beat: toBeat(k.tick), key: k.key }));
    const activeTempo = tempos.filter(t => t.tick === 0).pop();
    const tempoMap = [{ beat: 0, bpm: 120 }, ...tempos.map(t => ({ beat: toBeat(t.tick), bpm: 60000000 / t.us }))];
    const activeKey = keySignatures.filter(k => k.beat <= 0).pop()?.key;
    const activeSig = timeSignatures.filter(s => s.beat <= 0).pop()?.time;
    return { title, source: 'MIDI 导入', key: activeKey || null, time: activeSig || `${sig.nn}/${2 ** sig.dd}`, bpm: 60000000 / (activeTempo?.us ?? 500000), pickup: 0,
      tempos: tempoMap, timeSignatures, keySignatures, handAssignment, notes: out };
  }

  globalThis.PianoMidi = { parse };
})();
