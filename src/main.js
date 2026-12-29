import * as Tone from 'tone';
import { Midi } from '@tonejs/midi';
import { toModelBuffer, analyze, extractMelody, trimSilence } from './transcribe.js';
import {
  ALL_KEYS, GRIDS, MOODS, quantize, detectKey, estimateTempo, inKey, keyId, keyLabel, makeChords,
  parseKeyId, snapToKey, voiceChord,
} from './theory.js';

const MODEL_URL = `${import.meta.env.BASE_URL}model/model.json`;
const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

const $ = (id) => document.getElementById(id);
const ui = {
  record: $('recordBtn'),
  file: $('fileInput'),
  status: $('status'),
  liveWrap: $('liveWrap'),
  liveWave: $('liveWave'),
  liveTime: $('liveTime'),
  progress: $('progress'),
  result: $('result'),
  roll: $('roll'),
  summary: $('noteSummary'),
  playPiano: $('playPiano'),
  playOriginal: $('playOriginal'),
  stop: $('stopBtn'),
  fromStart: $('fromStart'),
  keySelect: $('keySelect'),
  keyHint: $('keyHint'),
  fixKey: $('fixKey'),
  bpm: $('bpm'),
  bpmValue: $('bpmValue'),
  mood: $('mood'),
  moodDesc: $('moodDesc'),
  chordsOn: $('chordsOn'),
  grid: $('grid'),
  quantizeBtn: $('quantizeBtn'),
  octave: $('octave'),
  sensitivity: $('sensitivity'),
  download: $('downloadMidi'),
  del: $('deleteBtn'),
  undo: $('undoBtn'),
  editPanel: $('editPanel'),
  selName: $('selName'),
  pitchUp: $('pitchUp'),
  pitchDown: $('pitchDown'),
  longer: $('longer'),
  shorter: $('shorter'),
  deleteNote: $('deleteNote'),
  deselect: $('deselect'),
};

const state = {
  audioBuffer: null, // original recording
  raw: null, // model output, reused when sensitivity changes
  melody: [], // [{ start, duration, midi, velocity }]
  recorder: null,
  playheadRaf: 0,
  keyChoice: 'auto', // 'auto' or a key id like '0-major'
  tempo: null, // { bpm, offset }
  mood: 'auto',
  chords: [], // [{ start, end, chord }]
  playFrom: 0, // seconds; where playback starts, set by tapping the roll
  selected: -1, // index into melody, -1 = nothing selected
  undo: [], // earlier versions of melody
  rangeLock: null, // keeps the piano roll still while dragging a note
  geom: null, // last drawn piano-roll geometry, for hit testing
};

// ---------- Piano ----------

const piano = new Tone.Sampler({
  urls: {
    A0: 'A0.mp3', C1: 'C1.mp3', 'D#1': 'Ds1.mp3', 'F#1': 'Fs1.mp3',
    A1: 'A1.mp3', C2: 'C2.mp3', 'D#2': 'Ds2.mp3', 'F#2': 'Fs2.mp3',
    A2: 'A2.mp3', C3: 'C3.mp3', 'D#3': 'Ds3.mp3', 'F#3': 'Fs3.mp3',
    A3: 'A3.mp3', C4: 'C4.mp3', 'D#4': 'Ds4.mp3', 'F#4': 'Fs4.mp3',
    A4: 'A4.mp3', C5: 'C5.mp3', 'D#5': 'Ds5.mp3', 'F#5': 'Fs5.mp3',
    A5: 'A5.mp3', C6: 'C6.mp3', 'D#6': 'Ds6.mp3', 'F#6': 'Fs6.mp3',
    A6: 'A6.mp3', C7: 'C7.mp3', 'D#7': 'Ds7.mp3', 'F#7': 'Fs7.mp3',
    A7: 'A7.mp3', C8: 'C8.mp3',
  },
  release: 1,
  baseUrl: 'https://tonejs.github.io/audio/salamander/',
}).toDestination();

const originalPlayer = new Tone.Player().toDestination();
let pianoPart = null;
let chordPart = null;

// ---------- Helpers ----------

function setStatus(text) {
  ui.status.textContent = text;
}

function setProgress(fraction) {
  if (fraction == null) {
    ui.progress.hidden = true;
    return;
  }
  ui.progress.hidden = false;
  ui.progress.firstElementChild.style.width = `${Math.round(fraction * 100)}%`;
}

function noteName(midi) {
  return `${NOTE_NAMES[midi % 12]}${Math.floor(midi / 12) - 1}`;
}

function transposedMelody() {
  const shift = Number(ui.octave.value);
  return state.melody.map((n) => ({ ...n, midi: n.midi + shift }));
}

// ---------- Recording ----------

function pickMimeType() {
  const types = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm'];
  return types.find((t) => window.MediaRecorder?.isTypeSupported?.(t)) || '';
}

async function startRecording() {
  await Tone.start(); // iOS needs audio unlocked from a tap
  stopPlayback();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: true, autoGainControl: true },
    });
  } catch (err) {
    setStatus('無法使用麥克風，請在設定裡允許這個網頁使用麥克風。');
    console.error(err);
    return;
  }
  const mimeType = pickMimeType();
  const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
  const chunks = [];
  recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  recorder.onstop = async () => {
    stream.getTracks().forEach((t) => t.stop());
    const blob = new Blob(chunks, { type: recorder.mimeType });
    await handleAudio(await blob.arrayBuffer());
  };
  recorder.start();
  state.recorder = recorder;
  startLiveWave(stream);
  ui.record.textContent = '■ 停止錄音';
  ui.record.classList.add('recording');
  setStatus('錄音中…哼完按停止');
}

function stopRecording() {
  stopLiveWave();
  state.recorder?.stop();
  state.recorder = null;
  ui.record.textContent = '● 開始錄音';
  ui.record.classList.remove('recording');
}

// ---------- Live waveform while recording ----------

const live = { raf: 0, source: null, analyser: null, history: [], t0: 0 };

function startLiveWave(stream) {
  const ctx = Tone.getContext().rawContext;
  live.source = ctx.createMediaStreamSource(stream);
  live.analyser = ctx.createAnalyser();
  live.analyser.fftSize = 1024;
  live.source.connect(live.analyser); // not connected to the speakers
  live.history = [];
  live.t0 = performance.now();
  ui.liveWrap.hidden = false;
  const data = new Float32Array(live.analyser.fftSize);
  const tick = () => {
    live.analyser.getFloatTimeDomainData(data);
    let sum = 0;
    for (const v of data) sum += v * v;
    live.history.push(Math.sqrt(sum / data.length));
    drawLiveWave();
    live.raf = requestAnimationFrame(tick);
  };
  tick();
}

function stopLiveWave() {
  cancelAnimationFrame(live.raf);
  live.source?.disconnect();
  live.source = null;
  ui.liveWrap.hidden = true;
}

function drawLiveWave() {
  const canvas = ui.liveWave;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  const dpr = window.devicePixelRatio || 1;
  if (canvas.width !== w * dpr) {
    canvas.width = w * dpr;
    canvas.height = h * dpr;
  }
  const g = canvas.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  const BAR = 3;
  const count = Math.floor(w / BAR);
  const recent = live.history.slice(-count);
  // Newest on the right, scrolling left, like a voice-memo app.
  recent.forEach((level, i) => {
    const amp = Math.min(1, Math.sqrt(level) * 1.4); // sqrt so quiet humming still shows
    const bh = Math.max(2, amp * (h - 8));
    const x = w - (recent.length - i) * BAR;
    g.fillStyle = amp > 0.12 ? '#ff5a5f' : '#4a4f5c';
    g.fillRect(x, (h - bh) / 2, BAR - 1, bh);
  });
  const secs = (performance.now() - live.t0) / 1000;
  ui.liveTime.textContent = `${Math.floor(secs / 60)}:${String(Math.floor(secs % 60)).padStart(2, '0')}`;
}

// ---------- Transcription ----------

async function handleAudio(arrayBuffer) {
  ui.record.disabled = true;
  try {
    setStatus('讀取錄音…');
    const ctx = Tone.getContext().rawContext;
    const decoded = await ctx.decodeAudioData(arrayBuffer);
    const { buffer: audioBuffer, trimmedStart } = trimSilence(decoded, (ch, len, sr) =>
      ctx.createBuffer(ch, len, sr),
    );
    state.trimNote = trimmedStart >= 0.3 ? `（已剪掉開頭 ${trimmedStart.toFixed(1)} 秒空白）` : '';
    if (audioBuffer.duration < 0.5) {
      setStatus('錄音太短了，再試一次。');
      return;
    }
    state.audioBuffer = audioBuffer;
    state.playFrom = 0;
    ui.fromStart.disabled = true;
    state.keyChoice = 'auto';
    ui.keySelect.value = 'auto';
    originalPlayer.buffer = new Tone.ToneAudioBuffer(audioBuffer);

    setStatus('辨識音符中…（第一次會花比較久，要下載辨識模型）');
    setProgress(0);
    const modelBuffer = await toModelBuffer(audioBuffer);
    state.raw = await analyze(modelBuffer, MODEL_URL, (p) => setProgress(p));
    setProgress(null);
    updateMelody();
  } catch (err) {
    console.error(err);
    setProgress(null);
    setStatus(`發生錯誤：${err.message || err}`);
  } finally {
    ui.record.disabled = false;
  }
}

function updateMelody() {
  if (!state.raw) return;
  stopPlayback();
  if (state.melody.length) pushUndo();
  state.melody = extractMelody(state.raw, Number(ui.sensitivity.value));
  state.selected = -1;
  if (state.playFrom > state.audioBuffer.duration) state.playFrom = 0;
  state.tempo = estimateTempo(state.melody);
  ui.bpm.value = state.tempo.bpm;
  ui.result.hidden = false;
  if (state.melody.length === 0) {
    setStatus('沒有聽到清楚的音，試著哼大聲一點，或把靈敏度調高。');
  } else {
    setStatus(`找到 ${state.melody.length} 個音，按「▶ 鋼琴」聽聽看${state.trimNote || ''}`);
  }
  refreshView();
}

function refreshView() {
  const names = transposedMelody().map((n) => noteName(n.midi));
  ui.summary.textContent = names.length ? `音符：${names.join(' ')}` : '';
  const sel = transposedMelody()[state.selected];
  ui.editPanel.hidden = !sel;
  if (sel) ui.selName.textContent = noteName(sel.midi);
  ui.undo.disabled = state.undo.length === 0;
  updateTheory();
  drawRoll();
}

// ---------- Theory helpers (key, wrong notes, chords) ----------

function currentKey() {
  if (state.keyChoice !== 'auto') return parseKeyId(state.keyChoice);
  return detectKey(transposedMelody());
}

function updateTheory() {
  const notes = transposedMelody();
  if (!notes.length) {
    state.chords = [];
    return;
  }
  const detected = detectKey(notes);
  ui.keySelect.options[0].textContent = `自動：${keyLabel(detected)}`;
  const key = currentKey();
  const wrong = notes.filter((n) => !inKey(n.midi, key)).length;
  ui.fixKey.disabled = wrong === 0;
  ui.fixKey.textContent = wrong ? `🎯 修正走音（${wrong} 個）` : '🎯 沒有走音';
  ui.keyHint.textContent = wrong
    ? `紅框的 ${wrong} 個音不在「${keyLabel(key)}」裡，聽起來可能怪怪的。可以按下面的按鈕一次修正，或自己點來改。`
    : `所有的音都在「${keyLabel(key)}」裡。`;
  if (!state.tempo) state.tempo = estimateTempo(notes);
  state.tempo = { ...state.tempo, bpm: Number(ui.bpm.value) };
  ui.bpmValue.textContent = ui.bpm.value;
  state.chords = makeChords(notes, key, state.tempo, state.mood);
  const mood = MOODS.find((m) => m.id === state.mood);
  const names = state.chords.map((c) => c.chord.name).join(' → ');
  ui.moodDesc.textContent = `${mood.desc} 和弦：${names}`;
}

function fixWrongNotes() {
  const key = currentKey();
  const shift = Number(ui.octave.value);
  pushUndo();
  // Snap in the transposed space so octave choice doesn't matter, then undo the shift.
  state.melody = snapToKey(transposedMelody(), key).map((n) => ({ ...n, midi: n.midi - shift }));
  refreshView();
}

function quantizeMelody() {
  if (!state.melody.length || !state.tempo) return;
  stopPlayback();
  pushUndo();
  state.melody = quantize(state.melody, state.tempo, Number(ui.grid.value));
  if (state.selected >= state.melody.length) state.selected = -1;
  setStatus('已對齊節拍，不滿意可以按「↶ 復原上一步」');
  refreshView();
}

function setupTheoryControls() {
  ui.keySelect.innerHTML = '<option value="auto">自動</option>' +
    ALL_KEYS.map((k) => `<option value="${keyId(k)}">${keyLabel(k)}</option>`).join('');
  ui.mood.innerHTML = MOODS.map((m) => `<option value="${m.id}">${m.name}</option>`).join('');
  ui.keySelect.addEventListener('change', () => {
    state.keyChoice = ui.keySelect.value;
    refreshView();
  });
  ui.fixKey.addEventListener('click', fixWrongNotes);
  ui.grid.innerHTML = GRIDS.map((g) => `<option value="${g.id}">${g.name}</option>`).join('');
  ui.grid.value = '8';
  ui.quantizeBtn.addEventListener('click', quantizeMelody);
  ui.bpm.addEventListener('input', () => {
    stopPlayback();
    refreshView();
  });
  ui.mood.addEventListener('change', () => {
    state.mood = ui.mood.value;
    stopPlayback();
    refreshView();
  });
  ui.chordsOn.addEventListener('change', () => {
    stopPlayback();
    drawRoll();
  });
}

// ---------- Piano roll ----------

const PX_PER_SEC = 90;
const CHORD_LANE = 20; // strip at the top of the roll for chord names
const LABEL_W = 40;

function rollLayout() {
  const notes = transposedMelody();
  const duration = Math.max(state.audioBuffer?.duration || 0, ...notes.map((n) => n.start + n.duration));
  const midis = notes.map((n) => n.midi);
  let lo = (midis.length ? Math.min(...midis) : 60) - 2;
  let hi = (midis.length ? Math.max(...midis) : 72) + 2;
  if (state.rangeLock) {
    lo = Math.min(lo, state.rangeLock.lo);
    hi = Math.max(hi, state.rangeLock.hi);
  }
  return { notes, duration, lo, hi };
}

function drawRoll(playheadSec = null) {
  const canvas = ui.roll;
  const { notes, duration, lo, hi } = rollLayout();
  const cssH = 260 + CHORD_LANE;
  const cssW = Math.max(canvas.parentElement.clientWidth, LABEL_W + duration * PX_PER_SEC + 20);
  const dpr = window.devicePixelRatio || 1;
  canvas.style.width = `${cssW}px`;
  canvas.style.height = `${cssH}px`;
  canvas.width = cssW * dpr;
  canvas.height = cssH * dpr;
  const g = canvas.getContext('2d');
  g.scale(dpr, dpr);

  const rows = hi - lo + 1;
  const rowH = (cssH - CHORD_LANE) / rows;
  const y = (midi) => CHORD_LANE + (hi - midi) * rowH;
  const x = (sec) => LABEL_W + sec * PX_PER_SEC;
  state.geom = { lo, hi, rowH };
  const key = notes.length ? currentKey() : null;

  // Chord lane and bar lines.
  g.fillStyle = '#14161c';
  g.fillRect(0, 0, cssW, CHORD_LANE);
  for (const bar of state.chords) {
    g.strokeStyle = '#3a3f4c';
    g.beginPath();
    g.moveTo(x(bar.start), 0);
    g.lineTo(x(bar.start), cssH);
    g.stroke();
    g.fillStyle = ui.chordsOn.checked ? '#5aa9ff' : '#6b7280';
    g.font = 'bold 12px sans-serif';
    g.textBaseline = 'middle';
    g.fillText(bar.chord.name, x(bar.start) + 4, CHORD_LANE / 2);
  }

  // Rows: black keys darker, C rows labelled.
  for (let m = lo; m <= hi; m++) {
    const black = [1, 3, 6, 8, 10].includes(m % 12);
    g.fillStyle = black ? '#191b22' : '#22252e';
    g.fillRect(0, y(m), cssW, rowH);
    if (key && inKey(m, key)) {
      // Faint tint on rows that are in the key: "safe" notes.
      g.fillStyle = 'rgba(90, 169, 255, 0.06)';
      g.fillRect(0, y(m), cssW, rowH);
    }
    g.fillStyle = '#9aa1b2';
    g.font = '11px sans-serif';
    g.textBaseline = 'middle';
    if (m % 12 === 0 || rowH >= 12) g.fillText(noteName(m), 4, y(m) + rowH / 2);
  }
  // Second grid lines (only when there are no bar lines).
  g.strokeStyle = '#2d313c';
  for (let s = 0; s <= duration && !state.chords.length; s++) {
    g.beginPath();
    g.moveTo(x(s), CHORD_LANE);
    g.lineTo(x(s), cssH);
    g.stroke();
  }
  // Notes.
  notes.forEach((n, i) => {
    const selected = i === state.selected;
    g.fillStyle = selected ? '#ffffff' : `rgba(255, 179, 71, ${0.55 + 0.45 * n.velocity})`;
    const w = Math.max(3, n.duration * PX_PER_SEC - 1);
    g.beginPath();
    g.roundRect(x(n.start), y(n.midi) + 1, w, Math.max(2, rowH - 2), 3);
    g.fill();
    if (key && !inKey(n.midi, key)) {
      g.strokeStyle = '#ff5a5f';
      g.lineWidth = 2;
      g.stroke();
      g.lineWidth = 1;
    }
    if (selected) {
      // Resize handles on both edges.
      g.fillStyle = '#ffb347';
      const hh = Math.max(8, rowH - 6);
      const hy = y(n.midi) + (rowH - hh) / 2;
      g.fillRect(x(n.start) + 1, hy, 3, hh);
      g.fillRect(x(n.start) + w - 4, hy, 3, hh);
      g.fillStyle = '#14161c';
      g.font = 'bold 11px sans-serif';
      if (w > 24 && rowH >= 11) g.fillText(noteName(n.midi), x(n.start) + 7, y(n.midi) + rowH / 2);
    }
  });
  // Play-from marker: blue line with a flag at the top.
  if (state.playFrom > 0) {
    const px = x(state.playFrom);
    g.strokeStyle = '#5aa9ff';
    g.lineWidth = 2;
    g.beginPath();
    g.moveTo(px, 0);
    g.lineTo(px, cssH);
    g.stroke();
    g.fillStyle = '#5aa9ff';
    g.beginPath();
    g.moveTo(px - 7, 0);
    g.lineTo(px + 7, 0);
    g.lineTo(px, 10);
    g.closePath();
    g.fill();
  }
  if (playheadSec != null) {
    g.strokeStyle = '#ffffff';
    g.lineWidth = 2;
    g.beginPath();
    g.moveTo(x(playheadSec), 0);
    g.lineTo(x(playheadSec), cssH);
    g.stroke();
  }
}

function startPlayhead(total, from = 0) {
  cancelAnimationFrame(state.playheadRaf);
  const t0 = Tone.now() - from;
  const tick = () => {
    const t = Tone.now() - t0;
    if (t > total + 0.2) {
      drawRoll();
      return;
    }
    drawRoll(t);
    const wrap = ui.roll.parentElement;
    const px = LABEL_W + t * PX_PER_SEC;
    if (px > wrap.scrollLeft + wrap.clientWidth - 40) wrap.scrollLeft = px - 60;
    state.playheadRaf = requestAnimationFrame(tick);
  };
  const wrap = ui.roll.parentElement;
  const startPx = LABEL_W + from * PX_PER_SEC;
  if (startPx < wrap.scrollLeft || startPx > wrap.scrollLeft + wrap.clientWidth - 40) {
    wrap.scrollLeft = Math.max(0, startPx - 60);
  }
  tick();
}

// ---------- Playback ----------

function stopPlayback() {
  const transport = Tone.getTransport();
  transport.stop();
  transport.cancel();
  pianoPart?.dispose();
  pianoPart = null;
  chordPart?.dispose();
  chordPart = null;
  piano.releaseAll();
  if (originalPlayer.state === 'started') originalPlayer.stop();
  cancelAnimationFrame(state.playheadRaf);
  if (state.melody.length) drawRoll();
}

async function playPiano() {
  await Tone.start();
  stopPlayback();
  if (!piano.loaded) {
    setStatus('載入鋼琴音色中…');
    await Tone.loaded();
    setStatus(`找到 ${state.melody.length} 個音`);
  }
  const notes = transposedMelody();
  if (!notes.length) return;
  pianoPart = new Tone.Part((time, n) => {
    piano.triggerAttackRelease(Tone.Frequency(n.midi, 'midi').toNote(), n.duration, time, n.velocity);
  }, notes.map((n) => [n.start, n])).start(0);
  if (ui.chordsOn.checked && state.chords.length) {
    chordPart = new Tone.Part((time, bar) => {
      const names = voiceChord(bar.chord).map((m) => Tone.Frequency(m, 'midi').toNote());
      piano.triggerAttackRelease(names, bar.end - bar.start, time, 0.35);
    }, state.chords.map((b) => [b.start, b])).start(0);
  }
  const end = Math.max(
    ...notes.map((n) => n.start + n.duration),
    ...(ui.chordsOn.checked ? state.chords.map((b) => b.end) : []),
  );
  const from = state.playFrom < end ? state.playFrom : 0;
  const transport = Tone.getTransport();
  transport.start('+0.05', from);
  startPlayhead(end, from);
}

async function playOriginal() {
  await Tone.start();
  stopPlayback();
  if (!originalPlayer.loaded) return;
  const total = state.audioBuffer.duration;
  const from = state.playFrom < total ? state.playFrom : 0;
  originalPlayer.start(undefined, from);
  startPlayhead(total, from);
}

function setPlayFrom(seconds) {
  stopPlayback();
  state.playFrom = Math.max(0, seconds);
  if (state.playFrom < 0.05) state.playFrom = 0;
  ui.fromStart.disabled = state.playFrom === 0;
  drawRoll();
}

// ---------- MIDI export ----------

function downloadMidi() {
  const midi = new Midi();
  const track = midi.addTrack();
  track.name = 'Melody';
  track.instrument.number = 0; // Acoustic Grand Piano
  for (const n of transposedMelody()) {
    track.addNote({ midi: n.midi, time: n.start, duration: n.duration, velocity: n.velocity });
  }
  if (ui.chordsOn.checked && state.chords.length) {
    const chordTrack = midi.addTrack();
    chordTrack.name = 'Chords';
    for (const bar of state.chords) {
      for (const m of voiceChord(bar.chord)) {
        chordTrack.addNote({ midi: m, time: bar.start, duration: bar.end - bar.start, velocity: 0.5 });
      }
    }
  }
  midi.header.setTempo(state.tempo?.bpm || 120);
  const blob = new Blob([midi.toArray()], { type: 'audio/midi' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
  a.href = url;
  a.download = `hum-${stamp}.mid`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// ---------- Editing notes ----------

function pushUndo() {
  state.undo.push(state.melody.map((n) => ({ ...n })));
  if (state.undo.length > 50) state.undo.shift();
}

function undo() {
  const prev = state.undo.pop();
  if (!prev) return;
  stopPlayback();
  state.melody = prev;
  if (state.selected >= state.melody.length) state.selected = -1;
  refreshView();
}

function previewNote(index) {
  const n = transposedMelody()[index];
  if (!n || !piano.loaded) return;
  Tone.start();
  piano.triggerAttackRelease(Tone.Frequency(n.midi, 'midi').toNote(), Math.min(n.duration, 0.6));
}

function select(index) {
  state.selected = index;
  refreshView();
  if (index >= 0) previewNote(index);
}

function shiftPitch(semitones, record = true) {
  const n = state.melody[state.selected];
  if (!n) return;
  if (record) pushUndo();
  n.midi = Math.max(21, Math.min(108, n.midi + semitones));
  refreshView();
  previewNote(state.selected);
}

function changeLength(seconds) {
  const n = state.melody[state.selected];
  if (!n) return;
  const next = state.melody[state.selected + 1];
  const maxDur = next ? next.start - n.start : Infinity;
  const dur = Math.max(0.08, Math.min(maxDur, n.duration + seconds));
  if (Math.abs(dur - n.duration) < 0.001) return;
  pushUndo();
  n.duration = dur;
  refreshView();
}

function deleteSelected() {
  if (state.selected < 0) return;
  pushUndo();
  state.melody.splice(state.selected, 1);
  state.selected = -1;
  refreshView();
}

/** Which note (index) is under a point on the canvas, or -1. */
function noteAt(px, py) {
  const { hi, rowH } = state.geom;
  const notes = transposedMelody();
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    const x0 = LABEL_W + n.start * PX_PER_SEC;
    const x1 = x0 + Math.max(14, n.duration * PX_PER_SEC); // easy to hit short notes
    const y0 = CHORD_LANE + (hi - n.midi) * rowH;
    // Allow a little slack vertically for fingers.
    if (px >= x0 - 4 && px <= x1 + 4 && py >= y0 - 6 && py <= y0 + rowH + 6) return i;
  }
  return -1;
}

const MIN_NOTE = 0.08; // seconds

/** Which part of a note a point is on: its left edge, right edge or body. */
function zoneAt(index, px, pointerType) {
  const n = transposedMelody()[index];
  const x0 = LABEL_W + n.start * PX_PER_SEC;
  const w = n.duration * PX_PER_SEC;
  const handle = Math.min(pointerType === 'touch' ? 18 : 10, w / 3);
  if (px >= x0 + w - handle) return 'right';
  if (px <= x0 + handle) return 'left';
  return 'move';
}

const drag = { mode: null, startX: 0, startY: 0, orig: null, steps: 0, changed: false, scroll0: 0 };

function rollPoint(e) {
  const rect = ui.roll.getBoundingClientRect();
  return [e.clientX - rect.left, e.clientY - rect.top];
}

function onRollPointerDown(e) {
  if (!state.geom) return;
  const [px, py] = rollPoint(e);
  const index = noteAt(px, py);
  drag.startX = e.clientX;
  drag.startY = e.clientY;
  drag.changed = false;
  ui.roll.setPointerCapture(e.pointerId);
  if (index < 0) {
    // Empty space: drag to scroll sideways, tap to deselect.
    drag.mode = 'scroll';
    drag.scroll0 = ui.roll.parentElement.scrollLeft;
    return;
  }
  stopPlayback();
  if (index !== state.selected) select(index);
  drag.mode = zoneAt(index, px, e.pointerType);
  drag.orig = { ...state.melody[index] };
  drag.steps = 0;
  state.rangeLock = { lo: state.geom.lo, hi: state.geom.hi };
}

function beginChange() {
  if (!drag.changed) pushUndo();
  drag.changed = true;
}

function onRollPointerMove(e) {
  if (!drag.mode) {
    updateCursor(e);
    return;
  }
  const dx = e.clientX - drag.startX;
  const dy = e.clientY - drag.startY;
  if (drag.mode === 'scroll') {
    if (Math.abs(dx) > 4) drag.changed = true;
    ui.roll.parentElement.scrollLeft = drag.scroll0 - dx;
    return;
  }
  const i = state.selected;
  const n = state.melody[i];
  const prev = state.melody[i - 1];
  const next = state.melody[i + 1];
  const prevEnd = prev ? prev.start + prev.duration : 0;
  const nextStart = next ? next.start : Infinity;
  const o = drag.orig;
  const dt = dx / PX_PER_SEC;
  const oEnd = o.start + o.duration;

  if (drag.mode === 'right') {
    const dur = Math.max(MIN_NOTE, Math.min(nextStart - o.start, o.duration + dt));
    if (Math.abs(dx) < 2) return;
    beginChange();
    n.duration = dur;
  } else if (drag.mode === 'left') {
    if (Math.abs(dx) < 2) return;
    const start = Math.max(prevEnd, Math.min(oEnd - MIN_NOTE, o.start + dt));
    beginChange();
    n.start = start;
    n.duration = oEnd - start;
  } else {
    // Body: up/down changes pitch, left/right moves the note in time.
    const steps = Math.round(-dy / state.geom.rowH);
    const moveTime = Math.abs(dx) > 6;
    if (steps === drag.steps && !moveTime) return;
    beginChange();
    if (moveTime) {
      n.start = Math.max(prevEnd, Math.min(nextStart - o.duration, o.start + dt));
      // If the gap is smaller than the note, keep it in place.
      if (n.start + o.duration > nextStart) n.start = o.start;
    }
    if (steps !== drag.steps) {
      n.midi = Math.max(21, Math.min(108, o.midi + steps));
      drag.steps = steps;
      refreshView();
      previewNote(i);
      return;
    }
  }
  refreshView();
}

function onRollPointerUp(e) {
  if (!drag.mode) return;
  const wasTap = !drag.changed;
  if (drag.mode === 'scroll' && wasTap) {
    // Tapping empty space sets where playback starts.
    const [px] = rollPoint(e);
    setPlayFrom((px - LABEL_W) / PX_PER_SEC);
    if (state.selected >= 0) select(-1);
  }
  drag.mode = null;
  state.rangeLock = null;
  refreshView();
}

/** Mouse only: show a resize cursor over note edges. */
function updateCursor(e) {
  if (e.pointerType !== 'mouse' || !state.geom) return;
  const [px, py] = rollPoint(e);
  const index = noteAt(px, py);
  const zone = index < 0 ? null : zoneAt(index, px, 'mouse');
  ui.roll.style.cursor = zone === 'move' ? 'grab' : zone ? 'ew-resize' : 'default';
}

// ---------- Delete ----------

let deleteTimer = 0;

function resetDeleteButton() {
  clearTimeout(deleteTimer);
  ui.del.classList.remove('confirm');
  ui.del.textContent = '🗑 刪除重錄';
}

/** First tap asks for confirmation, second tap within 3 s deletes. */
function onDelete() {
  if (!ui.del.classList.contains('confirm')) {
    ui.del.classList.add('confirm');
    ui.del.textContent = '再按一次確認刪除';
    deleteTimer = setTimeout(resetDeleteButton, 3000);
    return;
  }
  resetDeleteButton();
  stopPlayback();
  state.audioBuffer = null;
  state.raw = null;
  state.melody = [];
  state.undo = [];
  state.selected = -1;
  state.playFrom = 0;
  originalPlayer.buffer = new Tone.ToneAudioBuffer();
  ui.result.hidden = true;
  ui.summary.textContent = '';
  setStatus('已刪除，準備好了就按「開始錄音」重錄');
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// ---------- Wire up ----------

ui.record.addEventListener('click', () => (state.recorder ? stopRecording() : startRecording()));
ui.file.addEventListener('change', async () => {
  const file = ui.file.files[0];
  if (!file) return;
  await Tone.start();
  await handleAudio(await file.arrayBuffer());
  ui.file.value = '';
});
ui.playPiano.addEventListener('click', playPiano);
ui.playOriginal.addEventListener('click', playOriginal);
ui.stop.addEventListener('click', stopPlayback);
ui.fromStart.addEventListener('click', () => setPlayFrom(0));
ui.octave.addEventListener('change', () => {
  stopPlayback();
  refreshView();
});
ui.undo.addEventListener('click', undo);
ui.pitchUp.addEventListener('click', () => shiftPitch(1));
ui.pitchDown.addEventListener('click', () => shiftPitch(-1));
ui.longer.addEventListener('click', () => changeLength(0.1));
ui.shorter.addEventListener('click', () => changeLength(-0.1));
ui.deleteNote.addEventListener('click', deleteSelected);
ui.deselect.addEventListener('click', () => select(-1));
ui.roll.addEventListener('pointerdown', onRollPointerDown);
ui.roll.addEventListener('pointermove', onRollPointerMove);
ui.roll.addEventListener('pointerup', onRollPointerUp);
ui.roll.addEventListener('pointercancel', onRollPointerUp);
ui.sensitivity.addEventListener('change', updateMelody);
ui.download.addEventListener('click', downloadMidi);
ui.del.addEventListener('click', onDelete);
setupTheoryControls();
window.addEventListener('resize', () => state.melody.length && drawRoll());
