// Music theory helpers, written so they can be used without knowing theory.
// A melody is [{ start, duration, midi, velocity }] with times in seconds.

export const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

const MAJOR_STEPS = [0, 2, 4, 5, 7, 9, 11];
const MINOR_STEPS = [0, 2, 3, 5, 7, 8, 10];

// Krumhansl-Kessler key profiles: how strongly each scale degree "belongs".
const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

/** All 24 keys, e.g. { tonic: 0, mode: 'major' } is C major. */
export const ALL_KEYS = [];
for (let t = 0; t < 12; t++) {
  ALL_KEYS.push({ tonic: t, mode: 'major' });
  ALL_KEYS.push({ tonic: t, mode: 'minor' });
}

export function keyId(key) {
  return `${key.tonic}-${key.mode}`;
}

export function parseKeyId(id) {
  const [t, mode] = id.split('-');
  return { tonic: Number(t), mode };
}

export function keyLabel(key) {
  const name = NOTE_NAMES[key.tonic];
  return key.mode === 'major' ? `${name} 大調（明亮）` : `${name} 小調（憂鬱）`;
}

export function scalePitchClasses(key) {
  const steps = key.mode === 'major' ? MAJOR_STEPS : MINOR_STEPS;
  return steps.map((s) => (key.tonic + s) % 12);
}

export function inKey(midi, key) {
  return scalePitchClasses(key).includes(((midi % 12) + 12) % 12);
}

function correlation(a, b) {
  const ma = a.reduce((x, y) => x + y, 0) / a.length;
  const mb = b.reduce((x, y) => x + y, 0) / b.length;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < a.length; i++) {
    num += (a[i] - ma) * (b[i] - mb);
    da += (a[i] - ma) ** 2;
    db += (b[i] - mb) ** 2;
  }
  return da && db ? num / Math.sqrt(da * db) : 0;
}

/** Guess the key of a melody from how long each pitch is held. */
export function detectKey(melody) {
  const hist = new Array(12).fill(0);
  for (const n of melody) hist[n.midi % 12] += n.duration;
  // The last note is usually "home"; give it a little extra weight.
  const last = melody[melody.length - 1];
  if (last) hist[last.midi % 12] += last.duration * 0.5;
  let best = { tonic: 0, mode: 'major' };
  let bestScore = -Infinity;
  for (const key of ALL_KEYS) {
    const profile = key.mode === 'major' ? MAJOR_PROFILE : MINOR_PROFILE;
    const rotated = profile.map((_, i) => profile[(i - key.tonic + 12) % 12]);
    // Slight preference for major so ties go to the simpler choice.
    const score = correlation(hist, rotated) + (key.mode === 'major' ? 0.01 : 0);
    if (score > bestScore) {
      bestScore = score;
      best = key;
    }
  }
  return best;
}

/**
 * Move every out-of-key note to the closest note in the key. When both
 * neighbours are equally close, go the way the melody is already heading.
 */
export function snapToKey(melody, key) {
  return melody.map((n, i) => {
    if (inKey(n.midi, key)) return { ...n };
    const up = n.midi + 1;
    const down = n.midi - 1;
    // In a 7-note scale an out-of-key note always has an in-key note a
    // semitone above or below, often both.
    const upOk = inKey(up, key);
    const downOk = inKey(down, key);
    let midi;
    if (upOk && !downOk) midi = up;
    else if (downOk && !upOk) midi = down;
    else {
      const prev = melody[i - 1];
      midi = prev && prev.midi > n.midi ? down : up;
    }
    return { ...n, midi };
  });
}

// ---------- Tempo ----------

/**
 * Guess beats per minute from where notes start. Tries each tempo and
 * picks the one whose eighth-note grid lines up best with the onsets.
 * Returns { bpm, offset } where offset is the time of the first beat.
 */
export function estimateTempo(melody) {
  if (melody.length < 3) return { bpm: 90, offset: melody[0]?.start || 0 };
  const onsets = melody.map((n) => n.start);
  const offset = onsets[0];
  let best = { bpm: 90, score: -Infinity };
  for (let bpm = 60; bpm <= 160; bpm++) {
    const eighth = 60 / bpm / 2;
    let err = 0;
    for (const t of onsets) {
      const pos = (t - offset) / eighth;
      const d = Math.abs(pos - Math.round(pos)); // 0 .. 0.5 of an eighth
      err += d * d;
    }
    // Normalise, and gently prefer tempos near a comfortable 100 bpm so a
    // grid that is "too fine" (which fits anything) doesn't win.
    const score = -err / onsets.length - Math.abs(Math.log2(bpm / 100)) * 0.08;
    if (score > best.score) best = { bpm, score };
  }
  return { bpm: best.bpm, offset };
}

// ---------- Chords ----------

// Chords built on each scale degree (in a major key): I ii iii IV V vi.
// Minor keys use the same chords as their relative major.
const DEGREE_ROOTS = { I: 0, ii: 2, iii: 4, IV: 5, V: 7, vi: 9 };
const DEGREE_QUALITY = { I: 'maj', ii: 'min', iii: 'min', IV: 'maj', V: 'maj', vi: 'min' };

export const MOODS = [
  { id: 'auto', name: '自動配（跟著旋律選）', desc: '依照每一小節唱的音，挑最搭的和弦。' },
  { id: 'pop', name: '溫暖・流行', degrees: ['I', 'V', 'vi', 'IV'], desc: '最常見的流行歌進行，溫暖又好記。' },
  { id: 'sad', name: '感傷・抒情', degrees: ['vi', 'IV', 'I', 'V'], desc: '從憂鬱的和弦開始，適合抒情、失戀歌。' },
  { id: 'retro', name: '懷舊・經典', degrees: ['I', 'vi', 'IV', 'V'], desc: '五〇年代老歌的味道，甜甜的、很復古。' },
  { id: 'bright', name: '明亮・輕快', degrees: ['I', 'IV', 'V', 'IV'], desc: '簡單直接，適合輕快、開心的旋律。' },
  { id: 'anime', name: '熱血・日系', degrees: ['IV', 'V', 'iii', 'vi'], desc: '日系動畫歌常用，有往前衝、催淚的感覺。' },
];

/** The major key whose chords we use (relative major for minor keys). */
function chordTonic(key) {
  return key.mode === 'major' ? key.tonic : (key.tonic + 3) % 12;
}

export function chordFor(degree, key) {
  const root = (chordTonic(key) + DEGREE_ROOTS[degree]) % 12;
  const quality = DEGREE_QUALITY[degree];
  const third = quality === 'maj' ? 4 : 3;
  return {
    degree,
    root,
    pitchClasses: [root, (root + third) % 12, (root + 7) % 12],
    name: NOTE_NAMES[root] + (quality === 'min' ? 'm' : ''),
  };
}

/** Pick the best chord for each bar from the notes sung in it. */
function autoChords(melody, key, bars) {
  const degrees = Object.keys(DEGREE_ROOTS);
  const home = key.mode === 'major' ? 'I' : 'vi';
  // Small bias towards the most common, stable chords.
  const bias = { I: 0.15, IV: 0.1, V: 0.1, vi: 0.1, ii: 0, iii: -0.05 };
  return bars.map((bar, i) => {
    const notes = melody.filter((n) => n.start < bar.end && n.start + n.duration > bar.start);
    let best = home;
    let bestScore = -Infinity;
    for (const d of degrees) {
      const chord = chordFor(d, key);
      let score = bias[d];
      for (const n of notes) {
        const overlap = Math.min(n.start + n.duration, bar.end) - Math.max(n.start, bar.start);
        const pc = n.midi % 12;
        if (chord.pitchClasses.includes(pc)) score += overlap * (pc === chord.root ? 1.2 : 1);
        else score -= overlap * 0.3;
      }
      if (i === 0 && d === home) score += 0.2; // start at home
      if (i === bars.length - 1 && d === home) score += 0.4; // end at home
      if (score > bestScore) {
        bestScore = score;
        best = d;
      }
    }
    return best;
  });
}

/**
 * Split the melody into bars of 4 beats and give each bar a chord.
 * Returns [{ start, end, chord }].
 */
export function makeChords(melody, key, tempo, moodId) {
  if (!melody.length) return [];
  const barLen = (60 / tempo.bpm) * 4;
  const end = Math.max(...melody.map((n) => n.start + n.duration));
  const bars = [];
  for (let t = tempo.offset; t < end - 0.05; t += barLen) bars.push({ start: t, end: t + barLen });
  const mood = MOODS.find((m) => m.id === moodId) || MOODS[0];
  const degrees = mood.degrees
    ? bars.map((_, i) => mood.degrees[i % mood.degrees.length])
    : autoChords(melody, key, bars);
  return bars.map((bar, i) => ({ ...bar, chord: chordFor(degrees[i], key) }));
}

/** MIDI notes to play for a chord: a bass note plus a close triad. */
export function voiceChord(chord) {
  const bass = 36 + chord.root; // C2..B2
  const base = 48 + chord.root; // C3..B3
  const third = base + ((chord.pitchClasses[1] - chord.root + 12) % 12);
  const fifth = base + 7;
  return [bass, base, third, fifth];
}

// ---------- Quantize ----------

export const GRIDS = [
  { id: 4, name: '四分音符（一拍，比較整齊）' },
  { id: 8, name: '八分音符（半拍，推薦）' },
  { id: 16, name: '十六分音符（四分之一拍，保留細節）' },
];

/**
 * Line notes up with the beat: move each start to the nearest grid line
 * and round each length to whole grid steps. Small gaps between notes are
 * closed so the melody flows; notes never overlap.
 * grid: 4 = quarter notes, 8 = eighths, 16 = sixteenths.
 */
export function quantize(melody, tempo, grid = 8) {
  const step = (60 / tempo.bpm) * (4 / grid);
  const snap = (t) => tempo.offset + Math.round((t - tempo.offset) / step) * step;
  const out = [];
  for (const n of melody) {
    const start = Math.max(tempo.offset, snap(n.start));
    const prev = out[out.length - 1];
    // Two notes landing on the same grid line: keep the longer one.
    if (prev && Math.abs(prev.start - start) < step / 2) {
      if (n.duration > prev.duration) Object.assign(prev, { ...n, start });
      continue;
    }
    out.push({ ...n, start });
  }
  for (let i = 0; i < out.length; i++) {
    const n = out[i];
    const next = out[i + 1];
    let steps = Math.max(1, Math.round(n.duration / step));
    let end = n.start + steps * step;
    if (next) {
      const gap = next.start - end;
      // Close gaps shorter than one step, and never run into the next note.
      if (gap < step - 1e-6) end = next.start;
    }
    n.duration = Math.max(step, end - n.start);
    if (next && n.start + n.duration > next.start) n.duration = next.start - n.start;
  }
  return out;
}
