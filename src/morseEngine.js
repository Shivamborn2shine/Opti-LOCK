/**
 * SONIC-MORSE — Ultrasonic Morse Code Challenge Channel
 *
 * The one-time unlock code is sent as Morse code, but instead of flashing a
 * screen or beeping an audible tone, each dot/dash is a short burst of a
 * single near-ultrasonic carrier (default 18.5 kHz). Most adults cannot hear
 * above ~17 kHz, yet every phone/laptop microphone sampling at 44.1/48 kHz can
 * capture it (Nyquist = 22–24 kHz).
 *
 * Modulation : On-Off Keying (OOK) of one sine carrier = classic CW Morse.
 * Shaping    : raised-cosine ramps on every element so keying makes no audible
 *              "click" (a hard on/off of an ultrasonic tone leaks energy down
 *              into the audible band).
 * Frame      : <KA> C1 C2 ... C8 K1 K2 <AR>
 *                KA  = start prosign  -.-.-
 *                C1..C8 = 8 hex chars of the challenge code
 *                K1 K2  = CRC-8 of the 4 code bytes, as 2 hex chars
 *                AR  = end prosign    .-.-.
 * Receiver   : Goertzel detector at the carrier + an off-carrier reference bin
 *              (rejects broadband clicks/noise), adaptive threshold with
 *              hysteresis, run-length timing, automatic speed (unit) recovery
 *              via 2-cluster dot/dash classification, frame search, CRC check.
 */

import { crc8, goertzelMagnitude, SAMPLE_RATE } from './sonicEngine.js';

// ─── Morse alphabet (hex charset is all we need for the challenge) ─────────
export const MORSE_TABLE = {
  '0': '-----', '1': '.----', '2': '..---', '3': '...--', '4': '....-',
  '5': '.....', '6': '-....', '7': '--...', '8': '---..', '9': '----.',
  'A': '.-', 'B': '-...', 'C': '-.-.', 'D': '-..', 'E': '.', 'F': '..-.'
};
export const PROSIGN_START = '-.-.-'; // KA — "attention / start of message"
export const PROSIGN_END = '.-.-.';   // AR — "end of message"
const REVERSE_TABLE = Object.fromEntries(Object.entries(MORSE_TABLE).map(([k, v]) => [v, k]));
REVERSE_TABLE[PROSIGN_START] = '<KA>';
REVERSE_TABLE[PROSIGN_END] = '<AR>';

// ─── Carrier profiles ──────────────────────────────────────────────────────
export const MORSE_PROFILES = {
  ultrasonic: {
    key: 'ultrasonic',
    label: 'Ultrasonic Morse (18.5 kHz)',
    shortLabel: 'Ultrasonic Morse',
    carrier: 18500,
    reference: 16500, // off-carrier bin used to reject broadband noise
    isAudible: false
  },
  audible: {
    key: 'audible',
    label: 'Audible Morse (1.0 kHz)',
    shortLabel: 'Audible Morse',
    carrier: 1000,
    reference: 2500,
    isAudible: true
  }
};

// Morse "unit" (dot length) per speed preset. Dash = 3u, gaps 1u / 3u / 7u.
export const MORSE_UNIT_MS = { turbo: 40, balanced: 60, safe: 90 };

const SLICE_MS = 5;          // detector time resolution
const RAMP_MS = 4;           // raised-cosine keying ramp
const MIN_RUN_MS = 12;       // shorter tone/silence blips are treated as glitches

// ─── Encoder ───────────────────────────────────────────────────────────────
/**
 * Build the Morse frame for an 8-hex-char challenge.
 * Returns the element timeline: [{ on: bool, units: n }]
 */
export function encodeMorseSequence(hexCode) {
  const clean = String(hexCode).replace(/[^0-9A-Fa-f]/g, '').slice(0, 8).toUpperCase();
  if (clean.length !== 8) throw new Error('Challenge code must be exactly 8 hexadecimal characters.');

  const bytes = [];
  for (let i = 0; i < 8; i += 2) bytes.push(parseInt(clean.slice(i, i + 2), 16));
  const checksumHex = crc8(bytes).toString(16).padStart(2, '0').toUpperCase();

  const letters = [PROSIGN_START, ...[...(clean + checksumHex)].map(c => MORSE_TABLE[c]), PROSIGN_END];
  const timeline = [];
  letters.forEach((pattern, li) => {
    if (li > 0) timeline.push({ on: false, units: 3 });           // letter gap
    [...pattern].forEach((el, ei) => {
      if (ei > 0) timeline.push({ on: false, units: 1 });         // element gap
      timeline.push({ on: true, units: el === '-' ? 3 : 1, el });
    });
  });

  const totalUnits = timeline.reduce((s, e) => s + e.units, 0);
  return {
    hexCode: clean,
    checksumHex,
    morseText: letters.join(' '),
    letters,
    timeline,
    totalUnits,
    durationMs: (unitMs) => totalUnits * unitMs
  };
}

// ─── PCM synthesis (shared by WAV export and loopback test) ────────────────
function raisedCosineEnvelope(n, total, rampSamples) {
  if (n < rampSamples) return 0.5 - 0.5 * Math.cos(Math.PI * n / rampSamples);
  if (n > total - rampSamples) return 0.5 - 0.5 * Math.cos(Math.PI * (total - n) / rampSamples);
  return 1;
}

export function synthesizeMorsePcm(hexCode, speedKey = 'balanced', profileKey = 'ultrasonic', opts = {}) {
  const { leadMs = 500, tailMs = 500, amplitude = 0.7, noise = 0, sampleRate = SAMPLE_RATE } = opts;
  const enc = encodeMorseSequence(hexCode);
  const unitMs = MORSE_UNIT_MS[speedKey] || MORSE_UNIT_MS.balanced;
  const prof = MORSE_PROFILES[profileKey] || MORSE_PROFILES.ultrasonic;
  const unitSamples = Math.round(sampleRate * unitMs / 1000);
  const ramp = Math.round(sampleRate * RAMP_MS / 1000);
  const lead = Math.round(sampleRate * leadMs / 1000);
  const total = lead + enc.totalUnits * unitSamples + Math.round(sampleRate * tailMs / 1000);
  const out = new Float32Array(total);
  const w = 2 * Math.PI * prof.carrier / sampleRate;

  let pos = lead;
  for (const el of enc.timeline) {
    const len = el.units * unitSamples;
    if (el.on) {
      for (let n = 0; n < len; n++) {
        out[pos + n] = amplitude * raisedCosineEnvelope(n, len, ramp) * Math.sin(w * (pos + n));
      }
    }
    pos += len;
  }
  if (noise > 0) for (let i = 0; i < total; i++) out[i] += (Math.random() * 2 - 1) * noise;
  return out;
}

function pcmToWavBlob(samples, sampleRate) {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buffer);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

export function generateMorseWavBlob(hexCode, speedKey = 'balanced', profileKey = 'ultrasonic') {
  return pcmToWavBlob(synthesizeMorsePcm(hexCode, speedKey, profileKey), SAMPLE_RATE);
}

// ─── Live transmitter (Web Audio) ──────────────────────────────────────────
export class MorseTransmitter {
  constructor() {
    this.audioCtx = null;
    this.stopFlag = false;
    this.nodes = [];
  }

  _ctx() {
    if (!this.audioCtx || this.audioCtx.state === 'closed') {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) throw new Error('Web Audio API not supported.');
      this.audioCtx = new Ctx({ sampleRate: SAMPLE_RATE });
    }
    if (this.audioCtx.state === 'suspended') this.audioCtx.resume();
    return this.audioCtx;
  }

  _schedule(ctx, start, enc, unitSec, carrier, volume) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(carrier, start);
    gain.gain.setValueAtTime(0, start);
    const ramp = RAMP_MS / 1000;

    let t = start;
    for (const el of enc.timeline) {
      const dur = el.units * unitSec;
      if (el.on) {
        // setValueCurveAtTime gives a true raised-cosine (no audible key clicks)
        const up = new Float32Array(16).map((_, i) => volume * (0.5 - 0.5 * Math.cos(Math.PI * i / 15)));
        const down = new Float32Array(16).map((_, i) => volume * (0.5 + 0.5 * Math.cos(Math.PI * i / 15)));
        gain.gain.setValueCurveAtTime(up, t, ramp);
        gain.gain.setValueAtTime(volume, t + dur - ramp);
        gain.gain.setValueCurveAtTime(down, t + dur - ramp, ramp);
      }
      t += dur;
    }
    osc.connect(gain).connect(ctx.destination);
    osc.start(start);
    osc.stop(t + 0.05);
    this.nodes.push(osc, gain);
    osc.onended = () => {
      try { osc.disconnect(); gain.disconnect(); } catch (_) {}
      this.nodes = this.nodes.filter(n => n !== osc && n !== gain);
    };
    return t;
  }

  /**
   * callbacks: onSymbol(1|0|-1), onProgress(0..100), onCycleComplete(n), onLetter(idx)
   */
  async transmit(hexCode, speedKey = 'balanced', callbacks = {}, loop = false, profileKey = 'ultrasonic', volume = 0.75) {
    const ctx = this._ctx();
    const enc = encodeMorseSequence(hexCode);
    const unitMs = MORSE_UNIT_MS[speedKey] || MORSE_UNIT_MS.balanced;
    const prof = MORSE_PROFILES[profileKey] || MORSE_PROFILES.ultrasonic;
    this.stopFlag = false;
    let cycle = 0;

    do {
      callbacks.onSymbol?.(-1);
      await this._wait(400); // silence lets the receiver learn the noise floor
      if (this.stopFlag) break;

      const start = ctx.currentTime + 0.05;
      this._schedule(ctx, start, enc, unitMs / 1000, prof.carrier, volume);

      // UI mirror of the scheduled keying (audio timing is sample-accurate regardless)
      let elapsed = 0;
      for (const el of enc.timeline) {
        if (this.stopFlag) break;
        callbacks.onSymbol?.(el.on ? 1 : 0);
        await this._wait(el.units * unitMs);
        elapsed += el.units;
        callbacks.onProgress?.(Math.round((elapsed / enc.totalUnits) * 100));
      }
      if (this.stopFlag) break;
      callbacks.onSymbol?.(-1);
      callbacks.onCycleComplete?.(++cycle);
      if (loop) await this._wait(1200); // > 7 units: receiver sees an end-of-frame gap
    } while (loop && !this.stopFlag);
  }

  stop() {
    this.stopFlag = true;
    for (const n of this.nodes) { try { n.stop?.(); n.disconnect(); } catch (_) {} }
    this.nodes = [];
  }

  dispose() {
    this.stop();
    if (this.audioCtx && this.audioCtx.state !== 'closed') this.audioCtx.close().catch(() => {});
    this.audioCtx = null;
  }

  _wait(ms) { return new Promise(r => setTimeout(r, ms)); }
}

// ─── Receiver ──────────────────────────────────────────────────────────────
/** Tone/no-tone detector + run-length recorder for one carrier. */
class CarrierTrack {
  constructor(profile, sampleRate) {
    this.profile = profile;
    this.sampleRate = sampleRate;
    this.noiseFloor = 0.0005;
    this.peak = 0.005;
    this.on = false;
    this.runMs = 0;
    this.runs = [];          // completed runs: { on, ms }
    this.lastMag = 0;
    this.lastRef = 0;
    this.lastConfidence = 0;
  }

  /** Feed one 5 ms slice. Returns true when a run just ended. */
  slice(samples) {
    // 10 ms analysis window hopped every 5 ms: better SNR, same time resolution
    const win = new Float32Array((this.prev?.length || 0) + samples.length);
    if (this.prev) win.set(this.prev);
    win.set(samples, this.prev?.length || 0);
    this.prev = samples.slice();
    const mag = goertzelMagnitude(win, this.profile.carrier, this.sampleRate);
    const ref = goertzelMagnitude(win, this.profile.reference, this.sampleRate);
    this.lastMag = mag; this.lastRef = ref;

    const hi = this.noiseFloor + (this.peak - this.noiseFloor) * 0.45;
    const lo = this.noiseFloor + (this.peak - this.noiseFloor) * 0.25;
    const tonal = mag > ref * 3;               // narrowband, not a click / hiss
    const strong = mag > this.noiseFloor * 4;
    let isOn = this.on ? (mag > lo && tonal) : (mag > hi && tonal && strong);

    // Adaptive levels
    if (isOn) this.peak = this.peak * 0.97 + mag * 0.03;
    else this.noiseFloor = Math.max(1e-6, this.noiseFloor * 0.98 + mag * 0.02);
    if (mag > this.peak) this.peak = mag;
    this.peak = Math.max(this.peak * 0.9995, this.noiseFloor * 4);

    const span = Math.max(1e-6, this.peak - this.noiseFloor);
    this.lastConfidence = Math.min(100, Math.round(Math.abs(mag - (hi + lo) / 2) / span * 200));

    let ended = false;
    if (isOn === this.on) {
      this.runMs += SLICE_MS;
    } else {
      this._push(this.on, this.runMs);
      this.on = isOn;
      this.runMs = SLICE_MS;
      ended = true;
    }
    return ended;
  }

  _push(on, ms) {
    if (ms <= 0) return;
    const last = this.runs[this.runs.length - 1];
    if (ms < MIN_RUN_MS && last) {
      // Glitch (spike or dropout): fold it into the surrounding run. The next
      // run has the same state as `last`, so it merges below and bridges the gap.
      last.ms += ms;
      return;
    }
    if (last && last.on === on) last.ms += ms;
    else this.runs.push({ on, ms });
    if (this.runs.length > 400) this.runs.splice(0, this.runs.length - 400);
  }

  /** Runs including the one in progress. */
  allRuns() {
    return [...this.runs, { on: this.on, ms: this.runMs, open: true }];
  }

  snrDb() {
    return Math.round(20 * Math.log10(Math.max(1e-6, this.lastMag) / Math.max(1e-6, this.noiseFloor)));
  }
}

/** Estimate the dot length from tone durations (2-means: dots vs dashes). */
export function estimateUnitMs(onDurations) {
  const d = onDurations.filter(x => x >= MIN_RUN_MS).sort((a, b) => a - b);
  if (d.length < 3) return null;
  let c1 = d[0], c2 = d[d.length - 1];
  if (c2 < c1 * 1.8) return c1; // all one class: assume dots (prosigns guarantee both)
  for (let it = 0; it < 10; it++) {
    const a = [], b = [];
    for (const x of d) (Math.abs(x - c1) <= Math.abs(x - c2) ? a : b).push(x);
    c1 = a.reduce((s, x) => s + x, 0) / a.length;
    c2 = b.length ? b.reduce((s, x) => s + x, 0) / b.length : c1 * 3;
  }
  return (c1 + c2 / 3) / 2; // dots ≈ 1u, dashes ≈ 3u
}

/** Turn run-lengths into Morse letters (null separators mark word/frame gaps). */
export function runsToLetters(runs, unitMs) {
  const letters = [];
  let cur = '';
  for (const r of runs) {
    if (r.on) {
      cur += r.ms < 2 * unitMs ? '.' : '-';
    } else if (r.ms >= 2 * unitMs) {
      if (cur) letters.push(cur);
      cur = '';
      if (r.ms >= 5 * unitMs) letters.push(null); // word / frame gap
    }
  }
  if (cur) letters.push(cur);
  return letters;
}

/** Find <KA> 10 hex chars <AR>, verify CRC-8. */
export function parseMorseFrame(letters) {
  const chars = letters.map(l => (l === null ? '|' : (REVERSE_TABLE[l] || '?')));
  let best = { found: false, chars };
  for (let i = chars.length - 1; i >= 0; i--) {
    if (chars[i] !== '<KA>') continue;
    const body = [];
    let ended = false;
    for (let j = i + 1; j < chars.length; j++) {
      if (chars[j] === '<AR>') { ended = true; break; }
      if (chars[j] === '|' || chars[j] === '<KA>') break;
      body.push(chars[j]);
    }
    const partial = { found: true, body, ended, chars };
    if (!best.found) best = partial;
    if (!ended || body.length !== 10 || body.some(c => !/^[0-9A-F]$/.test(c))) continue;

    const code = body.slice(0, 8).join('');
    const rxCrc = body.slice(8).join('');
    const bytes = [];
    for (let k = 0; k < 8; k += 2) bytes.push(parseInt(code.slice(k, k + 2), 16));
    const calc = crc8(bytes).toString(16).padStart(2, '0').toUpperCase();
    return { ...partial, success: calc === rxCrc, code, receivedCrcHex: rxCrc, calculatedCrcHex: calc };
  }
  return best;
}

/**
 * Streaming decoder. Same telemetry shape the existing receiver UI consumes
 * (state, progress, signalStrength, markMagnitude, ...), plus Morse fields.
 */
export class MorseStreamDecoder {
  constructor(options = {}) {
    this.sampleRate = options.sampleRate || SAMPLE_RATE;
    this.profileKey = options.profileKey || 'ultrasonic';
    const keys = options.dualProfile === false ? [this.profileKey] : Object.keys(MORSE_PROFILES);
    this.tracks = keys.map(k => new CarrierTrack(MORSE_PROFILES[k], this.sampleRate));
    this.sliceLen = Math.round(this.sampleRate * SLICE_MS / 1000);
    this.pending = new Float32Array(0);
    this.decodeAttempts = 0;
    this.crcFailures = 0;
    this.lastFailedFrame = '';
    this.result = null;
  }

  reset() {
    const keys = this.tracks.map(t => t.profile.key);
    this.tracks = keys.map(k => new CarrierTrack(MORSE_PROFILES[k], this.sampleRate));
    this.pending = new Float32Array(0);
    this.result = null;
    this.reported = false;
  }

  _decodeTrack(track) {
    const runs = track.allRuns();
    const unit = estimateUnitMs(runs.filter(r => r.on && !r.open).map(r => r.ms));
    if (!unit) return { unit: null, letters: [], frame: { found: false } };
    const letters = runsToLetters(runs, unit);
    return { unit, letters, frame: parseMorseFrame(letters) };
  }

  processAudioChunk(audioData /*, timestamp (unused: we clock by samples) */) {
    const buf = new Float32Array(this.pending.length + audioData.length);
    buf.set(this.pending); buf.set(audioData, this.pending.length);
    let off = 0;
    let runEnded = false;
    while (off + this.sliceLen <= buf.length) {
      const s = buf.subarray(off, off + this.sliceLen);
      for (const t of this.tracks) runEnded = t.slice(s) || runEnded;
      off += this.sliceLen;
    }
    this.pending = buf.slice(off);
    return this._telemetry(runEnded);
  }

  /** Push trailing silence so the final run closes (offline file decode). */
  flush() {
    return this.processAudioChunk(new Float32Array(this.sampleRate)); // 1 s silence
  }

  _telemetry(runEnded) {
    // Strongest carrier relative to its own noise floor
    const track = this.tracks.reduce((a, b) => (b.lastMag / b.noiseFloor > a.lastMag / a.noiseFloor ? b : a));
    const active = this.tracks.find(t => t.runs.some(r => r.on)) ? this.tracks
      .filter(t => t.runs.some(r => r.on))
      .reduce((a, b) => (b.runs.filter(r => r.on).length > a.runs.filter(r => r.on).length ? b : a)) : track;

    let dec = this._lastDec || { unit: null, letters: [], frame: { found: false } };
    if (runEnded && !this.result) {
      for (const t of this.tracks) {
        const d = this._decodeTrack(t);
        if (d.frame.success) { this.result = { ...d, profile: t.profile.key }; break; }
        if (d.frame.ended && d.frame.body?.length) {
          const sig = d.frame.body.join('');
          if (sig !== this.lastFailedFrame) { this.crcFailures++; this.lastFailedFrame = sig; }
        }
        if (t === active) dec = d;
      }
      this.decodeAttempts++;
      this._lastDec = dec;
    }
    if (this.result) dec = this.result;

    // Display the carrier that is actually keying, not whichever bin is noisiest
    const shown = active;
    const span = Math.max(1e-6, shown.peak - shown.noiseFloor);
    const signalStrength = Math.max(0, Math.min(100, Math.round((shown.lastMag - shown.noiseFloor) / span * 100)));
    // Success is reported exactly once; later chunks report 'done' so callers don't unlock twice
    const firstSuccess = !!this.result && !this.reported;
    if (firstSuccess) this.reported = true;
    const bodyLen = dec.frame?.body?.length || 0;
    const progress = this.result ? 100 : dec.frame?.found ? Math.min(99, Math.max(5, Math.round(bodyLen / 11 * 100))) : 0;
    const anyOn = this.tracks.some(t => t.on);
    const state = this.result ? (firstSuccess ? 'success' : 'done') : dec.frame?.found ? 'receiving' : anyOn ? 'detecting' : 'idle';

    return {
      modulation: 'morse',
      state,
      progress,
      signalStrength,
      markMagnitude: shown.lastMag,
      spaceMagnitude: shown.lastRef,
      currentSymbol: shown.on ? 1 : -1,
      symbolConfidence: shown.lastConfidence,
      hasSignal: anyOn,
      snrDb: shown.snrDb(),
      noiseFloor: Math.round(shown.noiseFloor * 10000) / 10000,
      code: this.result?.frame.code || null,
      success: !!this.result,
      sfdFound: !!dec.frame?.found,          // "<KA> start prosign locked"
      sfdCorrelation: dec.frame?.found ? 1 : 0,
      crcMatch: !!this.result,
      receivedCrcHex: dec.frame?.receivedCrcHex || null,
      calculatedCrcHex: dec.frame?.calculatedCrcHex || null,
      morseLetters: (dec.letters || []).filter(Boolean).slice(-16),
      morseText: (dec.frame?.chars || []).filter(c => c !== '|').slice(-14).join(' '),
      unitMs: dec.unit ? Math.round(dec.unit) : null,
      decodedAtSpeed: dec.unit ? Math.round(dec.unit) : null,
      bitsDecoded: [],
      bitConfidences: [],
      avgConfidence: shown.lastConfidence,
      decodeAttempts: this.decodeAttempts,
      crcFailures: this.crcFailures,
      fecCorrected: false,
      freqMarkHz: (this.result ? MORSE_PROFILES[this.result.profile] : shown.profile).carrier,
      profileKey: this.profileKey,
      detectedProfile: this.result?.profile || active.profile.key
    };
  }
}

// ─── Offline decode & loopback self-test ───────────────────────────────────
async function blobToSamples(fileOrBlob) {
  const ab = await fileOrBlob.arrayBuffer();
  const Ctx = typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext);
  if (Ctx) {
    try {
      const ctx = new Ctx({ sampleRate: SAMPLE_RATE });
      const audio = await ctx.decodeAudioData(ab.slice(0));
      ctx.close().catch(() => {});
      return { samples: audio.getChannelData(0), sampleRate: audio.sampleRate };
    } catch (_) { /* fall through to raw PCM */ }
  }
  const v = new DataView(ab);
  const n = Math.max(0, Math.floor((ab.byteLength - 44) / 2));
  const samples = new Float32Array(n);
  for (let i = 0; i < n; i++) samples[i] = v.getInt16(44 + i * 2, true) / 32768;
  return { samples, sampleRate: v.getUint32(24, true) || SAMPLE_RATE };
}

export function decodeMorseSamples(samples, sampleRate = SAMPLE_RATE) {
  const dec = new MorseStreamDecoder({ sampleRate });
  let res = null;
  for (let i = 0; i < samples.length; i += 2048) {
    res = dec.processAudioChunk(samples.subarray(i, Math.min(i + 2048, samples.length)));
    if (res.success) break;
  }
  if (!res?.success) res = dec.flush();
  return res;
}

export async function decodeMorseWavFile(fileOrBlob) {
  const { samples, sampleRate } = await blobToSamples(fileOrBlob);
  const res = decodeMorseSamples(samples, sampleRate);
  if (res.success) {
    return { success: true, code: res.code, profile: MORSE_PROFILES[res.detectedProfile]?.shortLabel, unitMs: res.unitMs };
  }
  return {
    success: false,
    error: res.sfdFound
      ? `Morse frame found but incomplete or CRC failed (heard: ${res.morseText || '—'}).`
      : 'No Morse <KA> start signal found in this audio.'
  };
}

/** Stream a synthesized (noisy) Morse transmission into onChunk in real time. */
export async function simulateMorseLoopback(hexCode, speedKey = 'balanced', profileKey = 'ultrasonic', onChunk) {
  const pcm = synthesizeMorsePcm(hexCode, speedKey, profileKey, { noise: 0.02, amplitude: 0.5 });
  const chunk = 2048;
  const chunkMs = chunk / SAMPLE_RATE * 1000;
  let off = 0;
  let t = performance.now();
  return new Promise(resolve => {
    const timer = setInterval(() => {
      if (off >= pcm.length) { clearInterval(timer); resolve({ success: true }); return; }
      const c = pcm.slice(off, Math.min(off + chunk, pcm.length));
      off += chunk; t += chunkMs;
      onChunk(c, t);
    }, chunkMs);
  });
}
