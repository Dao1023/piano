// Numbered notation. Quarter-note beats remain separate from playback seconds.
(function (root) {
  'use strict';
  const EPS = 1e-6, SVG = 'http://www.w3.org/2000/svg';
  const PITCH = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
  function tonic(key) {
    const m = /^([A-G])([#b]?)(m?)$/.exec(key || '');
    if (!m) return null;
    // Minor is written as 6 = tonic, relative to its major key.
    const pc = (PITCH[m[1]] + (m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0) + 12) % 12;
    return { pc: m[3] ? (pc + 3) % 12 : pc, minor: !!m[3], label: (m[3] ? '6=' : '1=') + m[1] + m[2] };
  }
  const prefersFlats = key => /b/.test(key || '') || key === 'F' || key === 'Dm';
  function pitch(midi, key, mode = 'movable') {
    const t = tonic(mode === 'fixed' ? 'C' : key) || tonic('C'), relative = midi - (60 + t.pc);
    const pc = ((relative % 12) + 12) % 12;
    const degrees = prefersFlats(key)
      ? ['1', '♭2', '2', '♭3', '3', '4', '♭5', '5', '♭6', '6', '♭7', '7']
      : ['1', '♯1', '2', '♯2', '3', '4', '♯4', '5', '♯5', '6', '♯6', '7'];
    const digit = degrees[pc];
    return { digit, number: digit.slice(-1), accidental: digit.length > 1 ? digit[0] : '', octave: Math.floor(relative / 12) };
  }
  function meter(value) {
    const m = /^(\d+)\/(\d+)$/.exec(value || '');
    if (!m || +m[1] < 1 || +m[2] < 1) return null;
    return +m[1] * 4 / +m[2];
  }
  function timing(song) {
    const fallback = Number.isFinite(song.bpm) && song.bpm > 0 ? song.bpm : 120;
    const map = [{ beat: 0, bpm: fallback }, ...(song.tempos || [])]
      .filter(e => Number.isFinite(e.beat) && e.bpm > 0).sort((a, b) => a.beat - b.beat);
    const points = [];
    for (const e of map) {
      if (points.length && points[points.length - 1].beat === e.beat) points.pop();
      points.push({ ...e });
    }
    // Integrate tempo segments once; both directions then use a binary lookup.
    points[0].sec = 0;
    for (let i = 1; i < points.length; i++) points[i].sec = points[i - 1].sec + (points[i].beat - points[i - 1].beat) * 60 / points[i - 1].bpm;
    const segment = (value, field) => {
      let lo = 0, hi = points.length;
      while (lo < hi) { const mid = (lo + hi) >>> 1; if (points[mid][field] <= value) lo = mid + 1; else hi = mid; }
      return points[Math.max(0, lo - 1)];
    };
    const rawSeconds = value => { const p = segment(value, 'beat'); return p.sec + (value - p.beat) * 60 / (value < points[0].beat ? fallback : p.bpm); };
    const origin = rawSeconds(0);
    const seconds = value => rawSeconds(value) - origin;
    function beat(value) {
      value += origin;
      const p = segment(value, 'sec');
      return p.beat + (value - p.sec) * (value < points[0].sec ? fallback : p.bpm) / 60;
    }
    return { seconds, beat };
  }
  function rhythm(length) {
    for (const base of [1, .5, .25, .125, .0625]) {
      if (Math.abs(length - base) < EPS) return { lines: Math.max(0, -Math.log2(base)), dotted: false };
      if (Math.abs(length - base * 1.5) < EPS) return { lines: Math.max(0, -Math.log2(base)), dotted: true };
    }
    return { lines: 0, dotted: false, exact: Math.round(length * 1000) / 1000 };
  }
  function build(song) {
    const valid = (song.notes || []).filter(n => Number.isFinite(n.beat) && n.dur > 0 && Number.isInteger(n.midi));
    const end = valid.reduce((x, n) => Math.max(x, n.beat + n.dur), 0);
    const first = valid.reduce((x, n) => Math.min(x, n.beat), 0);
    const signatures = [{ beat: 0, time: song.time }, ...(song.timeSignatures || [])]
      .filter(s => Number.isFinite(s.beat) && meter(s.time)).sort((a, b) => a.beat - b.beat);
    const keys = [{ beat: 0, key: song.key }, ...(song.keySignatures || [])].sort((a, b) => a.beat - b.beat);
    const at = (list, b) => list.filter(s => s.beat <= b + EPS).pop() || list[0];
    const bars = [], warnings = [];
    if (song.handAssignment?.approximate) warnings.push(song.handAssignment.message);
    if (!signatures.length || !meter(song.time)) warnings.push('拍号缺失：仅按 4 拍分组，小节线为参考');
    if (!tonic(song.key)) warnings.push('调号未知：以 1=C 参考记谱');
    if (!(song.bpm > 0)) warnings.push('速度缺失：播放采用 ♩=120');
    let start = first, number = first < 0 ? 0 : 1;
    while (start < end - EPS) {
      const signature = at(signatures, start), len = meter(signature?.time) || 4;
      const change = signatures.find(s => s.beat > start + EPS);
      let stop = start < 0 ? 0 : start + len;
      if (change) stop = Math.min(stop, change.beat);
      const bar = { start, end: stop, number: number++, time: signature?.time || '4/4?', key: at(keys, start)?.key, events: { R: [], L: [] } };
      for (const hand of ['R', 'L']) {
        const ns = valid.filter(n => n.hand === hand && n.beat < stop - EPS && n.beat + n.dur > start + EPS);
        const add = (from, to, midi, continuation, original) => {
          let b = from;
          while (b < to - EPS) {
            const remaining = to - b;
            const length = Math.abs(remaining - 1.5) < EPS ? 1.5 : Math.min(remaining, 1);
            bar.events[hand].push({ beat: b, length, midi, continuation, original, end: to, key: at(keys, b)?.key });
            continuation = midi !== null; b += length;
          }
        };
        for (const n of ns) add(Math.max(start, n.beat), Math.min(stop, n.beat + n.dur), n.midi, n.beat < start - EPS, n);
        // Rests cover only intervals with no sounding voice in this hand.
        let covered = start;
        for (const n of ns.slice().sort((a, b) => a.beat - b.beat)) {
          if (n.beat > covered + EPS) add(covered, Math.min(n.beat, stop), null, false, null);
          covered = Math.max(covered, n.beat + n.dur);
        }
        if (covered < stop - EPS) add(covered, stop, null, false, null);
        bar.events[hand].sort((a, b) => a.beat - b.beat || b.midi - a.midi);
      }
      bar.slots = [...new Set([start, stop, ...Object.values(bar.events).flat().map(e => e.beat)])].sort((a, b) => a - b);
      bar.width = Math.max(130, (bar.slots.length - 1) * 48 + 28);
      bars.push(bar); start = stop;
    }
    return { bars, warnings, end, timing: timing(song), song };
  }
  function paginate(bars, width) {
    const pages = [];
    for (let start = 0; start < bars.length;) {
      let end = start, used = 0;
      while (end < bars.length && (end === start || used + bars[end].width <= width)) used += bars[end++].width;
      pages.push({ start, end, trigger: pages.length ? bars[start].start : -Infinity });
      if (end === bars.length) break;
      start = end;
    }
    return pages;
  }
  function create(container, seek) {
    let model, pages = [], pageIndex = -1, currentBeat = 0, lastWidth = 0, drawnHands = '', active = [], cursor, rowRanges = [];
    let mode = 'fixed';
    try { if (localStorage.getItem('piano-score-mode') === 'movable') mode = 'movable'; } catch (_) { /* Storage is optional. */ }
    const shown = { R: false, L: false };
    const heading = document.createElement('div'); heading.className = 'score-heading';
    const meta = document.createElement('span'); meta.className = 'score-meta';
    const setting = document.createElement('label'); setting.className = 'score-setting';
    const caption = document.createElement('span'); caption.textContent = '记谱';
    const modeSelect = document.createElement('select'); modeSelect.setAttribute('aria-label', '简谱记谱方式');
    modeSelect.title = '按琴键：白键对应 1–7，黑键带 ♯ 或 ♭；随曲调：数字按曲目调号换算。♯ 升半音，♭ 降半音。';
    for (const [value, text] of [['fixed', '按琴键（1=C）'], ['movable', '随曲调（首调）']]) {
      const option = document.createElement('option'); option.value = value; option.textContent = text; modeSelect.appendChild(option);
    }
    modeSelect.value = mode;
    modeSelect.addEventListener('change', () => setMode(modeSelect.value));
    setting.append(caption, modeSelect); heading.append(meta, setting);
    const viewport = document.createElement('div'); viewport.className = 'score-viewport';
    container.append(heading, viewport);
    let widthDirty = true, lastSeconds = NaN;
    new ResizeObserver(() => { widthDirty = true; update(lastSeconds); }).observe(viewport);
    function setMode(value) {
      mode = value === 'fixed' ? 'fixed' : 'movable'; modeSelect.value = mode;
      try { localStorage.setItem('piano-score-mode', mode); } catch (_) { /* Storage is optional. */ }
      pageIndex = -1; update(model ? model.timing.seconds(currentBeat) : 0);
    }
    function el(tag, attrs, text, parent) {
      const n = document.createElementNS(SVG, tag);
      for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
      if (text !== undefined) n.textContent = text;
      if (parent) parent.appendChild(n);
      return n;
    }
    function render(index) {
      pageIndex = index; drawnHands = Object.keys(shown).filter(h => shown[h]).join(''); active = []; rowRanges = []; cursor = null;
      viewport.replaceChildren(); viewport.scrollLeft = 0;
      if (!pages[index]) { meta.textContent = '没有可显示的音符'; return; }
      const page = pages[index], bars = model.bars.slice(page.start, page.end);
      const width = Math.max(lastWidth, bars.reduce((s, b) => s + b.width, 0));
      const extra = Math.max(0, width - bars.reduce((s, b) => s + b.width, 0)) / bars.length;
      // Measure each symbol, including octave dots, rhythm marks and optional name.
      // Stack from the top in descending pitch order, using these same bounds for hit areas.
      function symbol(event, chord) {
        const p = event.midi === null ? { digit: '0', number: '0', accidental: '', octave: 0 } : pitch(event.midi, event.key, mode);
        const r = rhythm(event.length), dots = event.continuation ? 0 : Math.abs(p.octave);
        const top = dots && p.octave > 0 ? -12 - (dots - 1) * 3 - 1.2 : -10;
        const dotBottom = dots && p.octave < 0 ? 4 + r.lines * 2.5 + (dots - 1) * 3 + 1.2 : 2;
        const bottom = Math.max(dotBottom, r.lines ? 3 + (r.lines - 1) * 2.5 + 1 : 2);
        const name = !chord && event.midi !== null && !event.continuation;
        const labelY = bottom + 11;
        return { event, p, r, top, bottom: name || r.exact ? labelY + 2 : bottom, labelY, name };
      }
      let y = 20;
      const rows = [];
      for (const hand of ['R', 'L'].filter(h => shown[h])) {
        const columns = new Map();
        for (const bar of bars) for (const event of bar.events[hand]) {
          if (!columns.has(event.beat)) columns.set(event.beat, []);
          columns.get(event.beat).push(event);
        }
        const layouts = new Map(); let contentHeight = 0;
        for (const events of columns.values()) {
          const symbols = events.map(e => symbol(e, events.length > 1));
          let offset = 0;
          for (const s of symbols) { s.baseline = offset - s.top; offset += s.bottom - s.top + 3; layouts.set(s.event, s); }
          contentHeight = Math.max(contentHeight, offset - 3);
        }
        const height = Math.max(46, contentHeight + 7);
        rows.push({ hand, top: y, height, layouts, contentHeight }); y += height;
      }
      const svg = el('svg', { width, height: y + 6, viewBox: `0 0 ${width} ${y + 6}`, role: 'img', 'aria-label': '双手简谱，点击音符定位' });
      viewport.append(svg);
      const changes = (model.song.keySignatures || []).filter(k => k.beat > bars[0].start && k.beat < bars[bars.length - 1].end);
      const keyLabel = tonic(bars[0].key)?.label || '调号未知';
      const notationLabel = mode === 'fixed' ? `按琴键 · 1=C · 原调 ${keyLabel}` : `随曲调 · ${tonic(bars[0].key)?.label || '1=C（参考）'}`;
      const originalKey = mode === 'fixed' ? '原调 ' : '';
      meta.textContent = `${notationLabel} · ${bars[0].time} · 第 ${bars[0].number || '弱起'}–${bars[bars.length - 1].number} 小节` + changes.map(k => ` · 拍 ${k.beat + 1}: ${originalKey}${tonic(k.key)?.label || '调号未知'}`).join('') + (model.warnings.length ? ' · ' + model.warnings.join('；') : '');
      let x = 42;
      for (const bar of bars) {
        const w = bar.width + extra - (bar === bars[bars.length - 1] ? 42 : 0);
        const origin = x;
        const position = beat => {
          let i = bar.slots.findIndex(s => s > beat + EPS) - 1;
          if (i < 0) i = beat >= bar.end - EPS ? bar.slots.length - 2 : 0;
          return origin + 12 + (i + (beat - bar.slots[i]) / (bar.slots[i + 1] - bar.slots[i])) / (bar.slots.length - 1) * (w - 24);
        };
        rowRanges.push({ start: bar.start, end: bar.end, pos: position });
        el('text', { x: x + 10, y: 18, class: 'measure-number' }, bar.number || '弱起', svg);
        if (bar !== bars[0] && (bar.time !== bars[bars.indexOf(bar) - 1].time || bar.key !== bars[bars.indexOf(bar) - 1].key)) el('text', { x: x + 28, y: 18, class: 'measure-number' }, `${originalKey}${tonic(bar.key)?.label || '?'} ${bar.time}`, svg);
        for (const row of rows) {
          if (bar === bars[0]) el('text', { x: 4, y: row.top + row.height / 2, class: 'hand-label' }, row.hand === 'R' ? '右手' : '左手', svg);
          el('line', { x1: x + w, x2: x + w, y1: row.top + 4, y2: row.top + row.height - 8, class: 'bar-line' }, undefined, svg);
          for (const event of bar.events[row.hand]) {
            const s = row.layouts.get(event), { p, r } = s;
            const gx = position(event.beat), gy = row.top + 4 + s.baseline;
            const noteName = event.midi === null ? '休止' : ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'][event.midi % 12] + (Math.floor(event.midi / 12) - 1);
            const label = `${noteName}${event.continuation ? ' 延音' : ''} · ${event.length} 拍 · 点击定位`;
            const group = el('g', { class: 'score-note ' + row.hand, tabindex: 0, role: 'button', 'aria-label': label, 'data-midi': event.midi ?? '', 'data-beat': event.beat }, undefined, svg);
            group.addEventListener('click', () => seek(model.timing.seconds(event.beat)));
            group.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); seek(model.timing.seconds(event.beat)); } });
            const text = event.continuation ? '−' : p.number;
            el('rect', { x: gx - 21, y: gy + s.top - 1, width: 39, height: s.bottom - s.top + 2, rx: 3, class: 'note-hit' }, undefined, group);
            if (!event.continuation && p.accidental) el('text', { x: gx - 8, y: gy - 1, class: 'note-accidental', 'text-anchor': 'end' }, p.accidental, group);
            el('text', { x: gx, y: gy, class: 'note-digit', 'text-anchor': 'middle' }, text + (r.dotted ? '·' : ''), group);
            if (!event.continuation) for (let dot = 0; dot < Math.abs(p.octave); dot++) el('circle', { cx: gx, cy: p.octave > 0 ? gy - 12 - dot * 3 : gy + 4 + r.lines * 2.5 + dot * 3, r: 1.2 }, undefined, group);
            for (let line = 0; line < r.lines; line++) el('line', { x1: gx - 7, x2: gx + 7, y1: gy + 3 + line * 2.5, y2: gy + 3 + line * 2.5, class: 'rhythm-line' }, undefined, group);
            if (r.exact || s.name) el('text', { x: gx, y: gy + s.labelY, 'text-anchor': 'middle', class: 'duration-label' }, r.exact ? `${r.exact}拍` : noteName, group);
            el('title', {}, label, group);
            active.push({ group, event });
          }
        }
        x += w;
      }
      cursor = el('line', { y1: 24, y2: y, class: 'score-cursor' }, undefined, svg);
    }
    function update(seconds) {
      if (!model || (!shown.R && !shown.L)) return;
      if (!Number.isFinite(seconds)) seconds = 0;
      if (seconds === lastSeconds && !widthDirty && pageIndex >= 0) return;
      lastSeconds = seconds;
      currentBeat = model.timing.beat(seconds);
      if (widthDirty) {
        const width = Math.max(220, viewport.clientWidth - 2); widthDirty = false;
        if (width !== lastWidth) { lastWidth = width; pages = paginate(model.bars, width - 42); pageIndex = -1; }
      }
      let index = 0;
      while (index + 1 < pages.length && currentBeat >= pages[index + 1].trigger - EPS) index++;
      if (index !== pageIndex || drawnHands !== Object.keys(shown).filter(h => shown[h]).join('')) render(index);
      const range = rowRanges.find(r => currentBeat >= r.start - EPS && currentBeat < r.end - EPS) || (currentBeat < (rowRanges[0]?.start || 0) ? rowRanges[0] : rowRanges[rowRanges.length - 1]);
      if (range && cursor) { const x = range.pos(Math.max(range.start, Math.min(range.end, currentBeat))); cursor.setAttribute('x1', x); cursor.setAttribute('x2', x); }
      for (const item of active) {
        const on = currentBeat >= item.event.beat - EPS && currentBeat < item.event.beat + item.event.length - EPS;
        if (on !== item.on) { item.group.classList.toggle('active', on); item.on = on; }
      }
    }
    return {
      load(song) { model = build(song); pageIndex = -1; lastWidth = 0; widthDirty = true; update(0); },
      show(hand, value) { shown[hand] = value; container.hidden = !shown.R && !shown.L; pageIndex = -1; widthDirty = true; update(model ? model.timing.seconds(currentBeat) : 0); },
      setMode,
      update
    };
  }
  root.PianoScore = { build, paginate, timing, pitch, create };
})(globalThis);
