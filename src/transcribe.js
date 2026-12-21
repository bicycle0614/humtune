import {
  BasicPitch,
  outputToNotesPoly,
  addPitchBendsToNoteEvents,
  noteFramesToTime,
} from '@spotify/basic-pitch';

export const MODEL_SAMPLE_RATE = 22050;

// A singing/humming voice sits roughly between C2 and C6.
const MIN_FREQ = 65;
const MAX_FREQ = 1050;
const MIN_NOTE_FRAMES = 8; // ~90 ms; shorter blips are usually noise

let basicPitch = null;

function getModel(modelUrl) {
  if (!basicPitch) basicPitch = new BasicPitch(modelUrl);
  return basicPitch;
}

/** Downmix to mono and resample to the rate the model expects. */
export async function toModelBuffer(audioBuffer) {
  const length = Math.ceil(audioBuffer.duration * MODEL_SAMPLE_RATE);
  const ctx = new OfflineAudioContext(1, length, MODEL_SAMPLE_RATE);
  const src = ctx.createBufferSource();
  src.buffer = audioBuffer;
  src.connect(ctx.destination);
  src.start();
  return ctx.startRendering();
}

/**
 * Run the neural network once. Returns raw model output, which
 * `extractMelody` can turn into notes quickly with different settings.
 */
export async function analyze(modelBuffer, modelUrl, onProgress = () => {}) {
  const frames = [];
  const onsets = [];
  const contours = [];
  await getModel(modelUrl).evaluateModel(
    modelBuffer,
    (f, o, c) => {
      frames.push(...f);
      onsets.push(...o);
      contours.push(...c);
    },
    onProgress,
  );
  return { frames, onsets, contours, loudness: loudnessEnvelope(modelBuffer) };
}

const LOUDNESS_HOP = 0.01; // seconds

/** RMS loudness every 10 ms, used to tell held notes from repeated ones. */
function loudnessEnvelope(buffer) {
  const data = buffer.getChannelData(0);
  const hop = Math.round(buffer.sampleRate * LOUDNESS_HOP);
  const env = new Float32Array(Math.ceil(data.length / hop));
  for (let i = 0; i < env.length; i++) {
    let sum = 0;
    const end = Math.min(data.length, (i + 1) * hop);
    for (let j = i * hop; j < end; j++) sum += data[j] * data[j];
    env[i] = Math.sqrt(sum / hop);
  }
  return env;
}

function loudnessRange(env, from, to) {
  const a = Math.max(0, Math.floor(from / LOUDNESS_HOP));
  const b = Math.min(env.length, Math.ceil(to / LOUDNESS_HOP));
  const values = Array.from(env.subarray(a, b));
  return values.length ? values : [0];
}

function median(values) {
  const sorted = [...values].sort((x, y) => x - y);
  return sorted[Math.floor(sorted.length / 2)];
}

/**
 * Vibrato and scoops can make the model start a new note in the middle of
 * a held one. Join same-pitch neighbours unless the voice actually dipped
 * between them (which is what a deliberately repeated note sounds like).
 */
export function mergeHeldNotes(melody, loudness) {
  const out = [];
  for (const note of melody) {
    const prev = out[out.length - 1];
    if (prev && prev.midi === note.midi) {
      const prevEnd = prev.start + prev.duration;
      const gap = note.start - prevEnd;
      if (gap < 0.12) {
        const boundary = (prevEnd + note.start) / 2;
        const dip = Math.min(...loudnessRange(loudness, boundary - 0.06, boundary + 0.06));
        const level = Math.min(
          median(loudnessRange(loudness, prev.start, prevEnd)),
          median(loudnessRange(loudness, note.start, note.start + note.duration)),
        );
        if (dip > level * 0.6) {
          prev.duration = note.start + note.duration - prev.start;
          prev.velocity = Math.max(prev.velocity, note.velocity);
          continue;
        }
      }
    }
    out.push({ ...note });
  }
  return out;
}

/**
 * Turn raw model output into a single melody line.
 * sensitivity: 0 (only clear notes) .. 1 (pick up everything).
 */
export function extractMelody(raw, sensitivity = 0.5) {
  const onsetThresh = 0.8 - sensitivity * 0.6; // 0.8 .. 0.2
  const frameThresh = 0.45 - sensitivity * 0.3; // 0.45 .. 0.15
  const events = outputToNotesPoly(
    raw.frames,
    raw.onsets,
    onsetThresh,
    frameThresh,
    MIN_NOTE_FRAMES,
    true,
    MAX_FREQ,
    MIN_FREQ,
    true,
  );
  const notes = noteFramesToTime(addPitchBendsToNoteEvents(raw.contours, events));
  const melody = mergeHeldNotes(toMonophonic(notes), raw.loudness);
  return mergeHeldNotes(absorbWobbles(melody), raw.loudness);
}

/**
 * Humming is one note at a time, but the model can report overtones or
 * overlapping notes. Keep the strongest note wherever notes overlap and
 * trim each note so it ends when the next begins.
 */
export function toMonophonic(notes) {
  const sorted = notes
    .map((n) => ({
      start: n.startTimeSeconds,
      duration: n.durationSeconds,
      midi: n.pitchMidi,
      velocity: Math.min(1, Math.max(0.35, n.amplitude)),
      weight: n.amplitude * n.durationSeconds,
    }))
    .sort((a, b) => a.start - b.start);

  const melody = [];
  for (const note of sorted) {
    const prev = melody[melody.length - 1];
    if (!prev || note.start >= prev.start + prev.duration - 0.03) {
      melody.push(note);
      continue;
    }
    // Overlap. Same start region: keep the stronger one.
    if (note.start - prev.start < 0.08) {
      if (note.weight > prev.weight) melody[melody.length - 1] = note;
      continue;
    }
    // Later start: the new note takes over, previous one is cut short.
    prev.duration = note.start - prev.start;
    melody.push(note);
  }
  return melody
    .filter((n) => n.duration >= 0.06)
    .map(({ start, duration, midi, velocity }) => ({ start, duration, midi, velocity }));
}

/**
 * Vibrato and slides between notes show up as very short notes a semitone
 * or two away from their neighbours. Fold them into the neighbouring note.
 */
export function absorbWobbles(melody, maxLen = 0.16) {
  const notes = melody.map((n) => ({ ...n }));
  const touching = (a, b) => b.start - (a.start + a.duration) < 0.05;
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    if (n.duration >= maxLen) continue;
    const prev = notes[i - 1];
    const next = notes[i + 1];
    const candidates = [prev, next].filter(
      (m) => m && m.duration > n.duration && Math.abs(m.midi - n.midi) <= 2 &&
        (m === prev ? touching(prev, n) : touching(n, next)),
    );
    if (!candidates.length) continue;
    const target = candidates.sort(
      (a, b) => Math.abs(a.midi - n.midi) - Math.abs(b.midi - n.midi) || b.duration - a.duration,
    )[0];
    if (target === prev) {
      prev.duration = n.start + n.duration - prev.start;
    } else {
      next.duration = next.start + next.duration - n.start;
      next.start = n.start;
    }
    notes.splice(i, 1);
    i--;
  }
  return notes;
}
