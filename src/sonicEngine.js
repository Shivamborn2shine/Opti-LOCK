/**
 * SONIC-LOCK Multi-Mode Audio Frequency Protocol Engine
 * 
 * Implements Binary Frequency Shift Keying (BFSK) carrier modulation across:
 *   1. Audible Band (1,000 Hz / 2,000 Hz): For human testing, hardware compatibility & debugging
 *   2. Near-Ultrasonic Band (19,500 Hz / 20,500 Hz): Silent proximity challenge delivery
 * 
 * Waveforms Supported (Phase 1):
 *   - Sine (0% THD, optimal carrier)
 *   - Square (Odd harmonics 1/n)
 *   - Triangle (Odd harmonics 1/n^2)
 *   - Sawtooth (All harmonics 1/n)
 * 
 * Features:
 *   - Web Audio API Live Acoustic Transmission (OscillatorNode with smooth envelope)
 *   - Real-time Goertzel Algorithm DFT Binning (low-overhead spectrum detection)
 *   - Manchester Biphase-L Clock Framing & SFD Delimiter Violation
 *   - CRC-8 Checksum (0x07 polynomial)
 *   - Offline 16-bit PCM WAV File Generation & File-based Decoding
 *   - Phase 1 Harmonic Spectrum Analyzer & THD computation
 */

// ─── Standard Frequency Profiles ──────────────────────────────────
export const FREQUENCY_PROFILES = {
  ultrasonic: {
    key: 'ultrasonic',
    label: 'Near-Ultrasonic (19.5 / 20.5 kHz)',
    shortLabel: 'Ultrasonic (Silent)',
    mark: 19500,
    space: 20500,
    isAudible: false,
    desc: 'Silent to human ears. Requires responsive speakers & mics.'
  },
  audible: {
    key: 'audible',
    label: 'Audible Lab (1.0 / 2.0 kHz)',
    shortLabel: 'Audible (1k / 2kHz)',
    mark: 2000,
    space: 1000,
    isAudible: true,
    desc: 'Clearly audible tones. Recommended for easy testing on any device.'
  }
};

// Default constants for backward compatibility
export const FREQ_MARK  = FREQUENCY_PROFILES.ultrasonic.mark;   // 19500 Hz
export const FREQ_SPACE = FREQUENCY_PROFILES.ultrasonic.space;  // 20500 Hz
export const SAMPLE_RATE = 48000;                               // Hz — Web Audio default

// ─── Speed Presets ────────────────────────────────────────────────
export const SPEED_PRESETS = {
  turbo:    { label: 'Turbo (50ms)',    symbolMs: 50,  desc: 'Fast, needs quiet environment' },
  balanced: { label: 'Balanced (80ms)', symbolMs: 80,  desc: 'Reliable in most environments' },
  safe:     { label: 'Safe (120ms)',    symbolMs: 120, desc: 'Maximum range & noise tolerance' }
};

export const DEFAULT_SPEED = 'balanced';

// ─── CRC-8 Checksum (Polynomial 0x07) ─────────────────────────────
export function crc8(bytes) {
  let crc = 0x00;
  for (const b of bytes) {
    crc ^= b;
    for (let i = 0; i < 8; i++) {
      if (crc & 0x80) {
        crc = ((crc << 1) ^ 0x07) & 0xFF;
      } else {
        crc = (crc << 1) & 0xFF;
      }
    }
  }
  return crc;
}

// ─── FSK Sequence Encoder ─────────────────────────────────────────
/**
 * Encodes an 8-character hex challenge code into an FSK symbol array.
 * Output: array of values: 1 = MARK, 0 = SPACE, -1 = SILENCE
 */
export function encodeSonicSequence(hexCode) {
  const cleanHex = hexCode.replace(/[^0-9A-Fa-f]/g, '').slice(0, 8).toUpperCase();
  if (cleanHex.length !== 8) {
    throw new Error('Challenge code must be exactly 8 hexadecimal characters.');
  }

  const payloadBytes = [];
  for (let i = 0; i < 8; i += 2) {
    payloadBytes.push(parseInt(cleanHex.slice(i, i + 2), 16));
  }
  const checksum = crc8(payloadBytes);
  const allBytes = [...payloadBytes, checksum]; // 5 bytes = 40 bits

  const symbols = [];

  // 1. Preamble: 8 alternating tones for receiver clock calibration
  for (let i = 0; i < 4; i++) {
    symbols.push(1, 0); // MARK, SPACE alternating
  }

  // 2. Start-of-Frame Delimiter (SFD): Manchester violation
  // 3 consecutive MARKs followed by 3 consecutive SPACEs
  symbols.push(1, 1, 1, 0, 0, 0);

  // 3. Manchester Data (40 bits -> 80 symbols)
  // Bit 1: [MARK, SPACE] = [1, 0]
  // Bit 0: [SPACE, MARK] = [0, 1]
  for (const byte of allBytes) {
    for (let bitIdx = 7; bitIdx >= 0; bitIdx--) {
      const bit = (byte >> bitIdx) & 1;
      if (bit === 1) {
        symbols.push(1, 0);
      } else {
        symbols.push(0, 1);
      }
    }
  }

  // 4. End of Frame (EOF): 2 silence symbols (-1)
  symbols.push(-1, -1);

  return {
    hexCode: cleanHex,
    checksumHex: checksum.toString(16).padStart(2, '0').toUpperCase(),
    symbols,
    totalSymbols: symbols.length, // 8 + 6 + 80 + 2 = 96 symbols
    durationMs: (symbolMs) => symbols.length * symbolMs
  };
}

// ─── Phase 1: Waveform Laboratory Spectrum Analysis ───────────────
/**
 * Calculates theoretical and empirical harmonic breakdown for Phase 1.
 */
export function computeWaveformHarmonics(waveType = 'sine', freq = 1000, numHarmonics = 7) {
  const w = waveType.toLowerCase();
  const harmonics = [];
  let sumHarmonicSq = 0;

  for (let h = 1; h <= numHarmonics; h++) {
    let amp = 0.00001;
    if (w === 'sine') {
      amp = (h === 1) ? 1.0 : 0.00005;
    } else if (w === 'square') {
      amp = (h % 2 === 1) ? (1.0 / h) : 0.0001;
    } else if (w === 'triangle') {
      amp = (h % 2 === 1) ? (1.0 / (h * h)) : 0.0001;
    } else if (w === 'sawtooth') {
      amp = 1.0 / h;
    }

    const db = 20 * Math.log10(Math.max(amp, 1e-5));
    harmonics.push({
      h,
      freq: h * freq,
      amp,
      db: Math.max(-80, db)
    });

    if (h > 1) {
      sumHarmonicSq += amp * amp;
    }
  }

  const thd = (Math.sqrt(sumHarmonicSq) * 100).toFixed(1);
  return {
    waveType: w,
    fundamental: freq,
    harmonics,
    thdPercent: thd
  };
}

// ─── WAV File Generator (Channel B File Transfer) ─────────────────
/**
 * Synthesizes an encoded hex challenge code into a downloadable 16-bit PCM WAV Blob.
 */
export function generateSonicWavBlob(hexCode, speedKey = 'balanced', profileKey = 'audible', waveform = 'sine') {
  const encoded = encodeSonicSequence(hexCode);
  const prof = FREQUENCY_PROFILES[profileKey] || FREQUENCY_PROFILES.audible;
  const symbolMs = SPEED_PRESETS[speedKey].symbolMs;
  const sampleRate = SAMPLE_RATE;
  const sps = Math.round((sampleRate * symbolMs) / 1000);

  const leadSilence = Math.round(0.35 * sampleRate);
  const totalSamples = leadSilence * 2 + encoded.symbols.length * sps;
  const buffer = new Float32Array(totalSamples);

  let phase = 0;
  let offset = leadSilence;

  for (const sym of encoded.symbols) {
    if (sym === -1) {
      offset += sps;
      continue;
    }
    const freq = sym === 1 ? prof.mark : prof.space;
    const phaseInc = (2 * Math.PI * freq) / sampleRate;

    const fadeSamples = Math.min(Math.round(0.002 * sampleRate), Math.floor(sps / 4));
    for (let i = 0; i < sps; i++) {
      phase += phaseInc;
      let val = 0;
      if (waveform === 'sine') val = Math.sin(phase);
      else if (waveform === 'square') val = Math.sign(Math.sin(phase));
      else if (waveform === 'triangle') val = (2 / Math.PI) * Math.asin(Math.sin(phase));
      else if (waveform === 'sawtooth') {
        const norm = (phase / (2 * Math.PI)) % 1;
        val = 2 * (norm < 0 ? norm + 1 : norm) - 1;
      }

      let env = 0.75;
      if (i < fadeSamples) env *= (i / fadeSamples);
      else if (i > sps - fadeSamples) env *= ((sps - i) / fadeSamples);

      buffer[offset + i] = val * env;
    }
    offset += sps;
  }

  return pcmToWavBlob(buffer, sampleRate);
}

function pcmToWavBlob(samples, sampleRate) {
  const numChannels = 1;
  const bytesPerSample = 2;
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataSize = samples.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  function writeString(offset, str) {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  }

  writeString(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeString(8, 'WAVE');
  writeString(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true); // 16-bit
  writeString(36, 'data');
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++, offset += 2) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

// ─── Offline WAV Demodulator ─────────────────────────────────────
/**
 * Decodes an uploaded or dropped WAV file offline and recovers the challenge code.
 */
export async function decodeWavFile(fileOrBlob) {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  const ctx = new AudioCtx({ sampleRate: SAMPLE_RATE });
  const arrayBuffer = await fileOrBlob.arrayBuffer();
  const audioBuffer = await ctx.decodeAudioData(arrayBuffer);
  const channelData = audioBuffer.getChannelData(0);
  const sampleRate = audioBuffer.sampleRate;
  ctx.close().catch(() => {});

  // Try both Audible and Ultrasonic profiles across all speeds
  const profilesToTry = ['audible', 'ultrasonic'];
  const speedsToTry = ['balanced', 'turbo', 'safe'];

  for (const profKey of profilesToTry) {
    const prof = FREQUENCY_PROFILES[profKey];
    for (const speedKey of speedsToTry) {
      const symMs = SPEED_PRESETS[speedKey].symbolMs;
      const decoder = new SonicStreamDecoder({
        symbolMs: symMs,
        sampleRate,
        freqMark: prof.mark,
        freqSpace: prof.space,
        profileKey: profKey
      });

      const chunkSize = 2048;
      let mockTime = 0;
      const timeInc = (chunkSize / sampleRate) * 1000;

      for (let offset = 0; offset < channelData.length; offset += chunkSize) {
        const chunk = channelData.subarray(offset, Math.min(offset + chunkSize, channelData.length));
        if (chunk.length < 512) break;
        const res = decoder.processAudioChunk(chunk, mockTime);
        mockTime += timeInc;
        if (res.state === 'success' && res.code) {
          return {
            success: true,
            code: res.code,
            profile: prof.label,
            speed: SPEED_PRESETS[speedKey].label,
            crc: res.receivedCrcHex
          };
        }
      }
    }
  }

  return { success: false, error: 'No valid Sonic-LOCK key frame detected in WAV file.' };
}

// ─── Ultrasonic & Audible Transmitter ─────────────────────────────
/**
 * Plays the encoded FSK audio sequence through the speaker.
 * Supports configurable frequency profile and carrier waveform.
 */
export class SonicTransmitter {
  constructor() {
    this.audioCtx = null;
    this.isTransmitting = false;
    this.stopFlag = false;
    this.activeNodes = [];
  }

  _ensureContext() {
    if (!this.audioCtx || this.audioCtx.state === 'closed') {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) throw new Error('Web Audio API not supported.');
      this.audioCtx = new AudioCtx({ sampleRate: SAMPLE_RATE });
    }
    if (this.audioCtx.state === 'suspended') {
      this.audioCtx.resume();
    }
    return this.audioCtx;
  }

  /**
   * Continuous-Phase FSK (CPFSK) tone scheduler.
   * Uses a single continuous oscillator across symbols to ensure zero phase discontinuity,
   * avoiding acoustic clicks and harmonic splatter.
   */
  _scheduleContinuousPhase(ctx, startTime, symbols, symbolSec, prof, waveform = 'sine', volume = 0.75) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = waveform;
    this.activeNodes.push(osc, gain);

    const firstValid = symbols.find(s => s !== -1) ?? 1;
    const initialFreq = firstValid === 1 ? prof.mark : prof.space;
    osc.frequency.setValueAtTime(initialFreq, startTime);

    // Initial smooth fade-in (3ms)
    gain.gain.setValueAtTime(0.0001, startTime);

    let t = startTime;
    const rampTime = Math.min(0.004, symbolSec * 0.15);

    for (let i = 0; i < symbols.length; i++) {
      const sym = symbols[i];
      if (sym === -1) {
        // Inter-frame silence
        gain.gain.linearRampToValueAtTime(0.0001, t + rampTime);
      } else {
        const freq = sym === 1 ? prof.mark : prof.space;
        // Schedule continuous-phase frequency shift
        osc.frequency.setValueAtTime(freq, t);
        gain.gain.setValueAtTime(volume, t);
      }
      t += symbolSec;
    }

    // Smooth fade-out at end of sequence
    gain.gain.setValueAtTime(volume, t);
    gain.gain.linearRampToValueAtTime(0.0001, t + 0.015);

    osc.connect(gain);
    gain.connect(ctx.destination);

    osc.start(startTime);
    osc.stop(t + 0.03);

    osc.onended = () => {
      try {
        osc.disconnect();
        gain.disconnect();
      } catch (e) {}
      const i1 = this.activeNodes.indexOf(osc);
      if (i1 !== -1) this.activeNodes.splice(i1, 1);
      const i2 = this.activeNodes.indexOf(gain);
      if (i2 !== -1) this.activeNodes.splice(i2, 1);
    };
  }

  /**
   * Transmit the full FSK sequence for a challenge code.
   */
  async transmit(hexCode, speedKey = 'balanced', callbacks = {}, loop = false, profileKey = 'ultrasonic', waveform = 'sine', volume = 0.75) {
    const ctx = this._ensureContext();
    const encoded = encodeSonicSequence(hexCode);
    const symbolMs = SPEED_PRESETS[speedKey].symbolMs;
    const symbolSec = symbolMs / 1000;
    const prof = FREQUENCY_PROFILES[profileKey] || FREQUENCY_PROFILES.ultrasonic;

    this.isTransmitting = true;
    this.stopFlag = false;

    let cycleCount = 0;

    do {
      if (this.stopFlag) break;

      // Pre-gap: 400ms silence for receiver noise floor calibration
      callbacks.onSymbol?.(-1, 0);
      await this._wait(400);
      if (this.stopFlag) break;

      // Schedule continuous-phase CPFSK burst
      const startTime = ctx.currentTime + 0.05;
      this._scheduleContinuousPhase(ctx, startTime, encoded.symbols, symbolSec, prof, waveform, volume);

      // Real-time progress and symbol callback loop
      for (let i = 0; i < encoded.symbols.length; i++) {
        if (this.stopFlag) break;
        callbacks.onSymbol?.(encoded.symbols[i], i);
        callbacks.onProgress?.(Math.round(((i + 1) / encoded.symbols.length) * 100));
        await this._wait(symbolMs);
      }

      if (this.stopFlag) break;

      cycleCount++;
      callbacks.onCycleComplete?.(cycleCount);

      // Inter-frame gap: 800ms silence between loops
      if (loop && !this.stopFlag) {
        callbacks.onSymbol?.(-1, -1);
        await this._wait(800);
      }

    } while (loop && !this.stopFlag);

    this.isTransmitting = false;
  }

  stop() {
    this.stopFlag = true;
    this.isTransmitting = false;
    for (const node of this.activeNodes) {
      try {
        if (node.stop) node.stop();
        node.disconnect();
      } catch (e) {}
    }
    this.activeNodes = [];
  }

  dispose() {
    this.stop();
    if (this.audioCtx && this.audioCtx.state !== 'closed') {
      this.audioCtx.close().catch(() => {});
    }
    this.audioCtx = null;
  }

  _wait(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}

// ─── Goertzel Algorithm ──────────────────────────────────────────
/**
 * Exact continuous-frequency Goertzel magnitude calculator.
 * Normalized by N so magnitude is independent of window size.
 */
export function goertzelMagnitude(samples, targetFreq, sampleRate) {
  const N = samples.length;
  if (N === 0) return 0;
  const omega = (2 * Math.PI * targetFreq) / sampleRate;
  const coeff = 2 * Math.cos(omega);

  let s0 = 0, s1 = 0, s2 = 0;
  for (let i = 0; i < N; i++) {
    s0 = samples[i] + coeff * s1 - s2;
    s2 = s1;
    s1 = s0;
  }

  const power = (s1 * s1 + s2 * s2 - coeff * s1 * s2) / (N * N);
  return Math.sqrt(Math.max(0, power));
}

// ─── Stream Decoder ──────────────────────────────────────────────
/**
 * Advanced real-time microphone & audio stream decoder with:
 *  - Sub-windowed Goertzel slicing (~10ms temporal resolution)
 *  - Dual-band auto-detection (Audible + Near-Ultrasonic concurrent tracking)
 *  - Adaptive Gain Control (AGC) with exponential noise floor tracking
 *  - Normalized Matched-Filter correlation for SFD frame lock
 *  - Manchester Biphase Clock Recovery with per-bit confidence scoring
 *  - CRC-8 Checksum verification with 1-bit Forward Error Correction (FEC)
 *  - Multi-speed parallel scanning (50ms, 80ms, 120ms)
 *  - High-precision telemetry for real-time visualization HUD
 */
export class SonicStreamDecoder {
  constructor(options = {}) {
    this.targetSymbolMs = options.symbolMs || 80;
    this.sampleRate = options.sampleRate || SAMPLE_RATE;
    this.profileKey = options.profileKey || 'ultrasonic';
    const prof = FREQUENCY_PROFILES[this.profileKey] || FREQUENCY_PROFILES.ultrasonic;
    this.freqMark = options.freqMark || prof.mark;
    this.freqSpace = options.freqSpace || prof.space;
    this.multiSpeed = options.multiSpeed !== false;
    this.dualProfile = options.dualProfile !== false; // Enable dual-band auto-detection

    this.state = 'idle'; // 'idle' | 'detecting' | 'receiving' | 'success'
    this.progress = 0;
    this.lastDecodedCode = null;

    this.symbolBuffer = [];
    this.maxBufferSize = 1500; // Sub-window history buffer (~15 seconds)

    // Sub-window size: 512 samples at 48kHz is ~10.67ms
    this.subWinSize = 512;

    // AGC State
    this.noiseFloor = 0.002;
    this.signalPeak = 0.02;
    this.agcGain = 1.0;
    this._noiseAlpha = 0.03;
    this._signalAlpha = 0.2;

    // Telemetry
    this.signalStrength = 0;
    this.snr = 0;
    this.snrDb = 0;
    this.detectedProfile = this.profileKey;
    this.decodeAttempts = 0;
    this.crcFailures = 0;
    this.fecSuccesses = 0;
    this.lastCrcFailBits = [];
    this.bestCandidate = null;
    this.lastSfdCorrelation = 0;
  }

  reset() {
    this.symbolBuffer = [];
    this.state = 'idle';
    this.progress = 0;
    this.lastDecodedCode = null;
    this.signalStrength = 0;
    this.snr = 0;
    this.snrDb = 0;
    this.noiseFloor = 0.002;
    this.signalPeak = 0.02;
    this.agcGain = 1.0;
    this.decodeAttempts = 0;
    this.crcFailures = 0;
    this.fecSuccesses = 0;
    this.lastCrcFailBits = [];
    this.bestCandidate = null;
    this.lastSfdCorrelation = 0;
  }

  setSpeed(symbolMs) {
    this.targetSymbolMs = symbolMs;
  }

  setFrequencies(mark, space, profileKey) {
    this.freqMark = mark;
    this.freqSpace = space;
    if (profileKey) {
      this.profileKey = profileKey;
      this.detectedProfile = profileKey;
    }
    this.reset();
  }

  /**
   * AGC: Exponential noise floor and signal peak tracking.
   */
  _updateAGC(maxMag) {
    if (maxMag < this.noiseFloor * 1.6) {
      this.noiseFloor = this.noiseFloor * (1 - this._noiseAlpha) + maxMag * this._noiseAlpha;
    } else {
      this.noiseFloor *= (1 - this._noiseAlpha * 0.08);
    }

    if (maxMag > this.signalPeak) {
      this.signalPeak = this.signalPeak * (1 - this._signalAlpha) + maxMag * this._signalAlpha;
    } else {
      this.signalPeak *= (1 - this._noiseAlpha * 0.4);
    }

    const dynamicRange = Math.max(0.001, this.signalPeak - this.noiseFloor);
    this.agcGain = 1.0 / dynamicRange;
    return this.noiseFloor + dynamicRange * 0.32;
  }

  /**
   * Processes incoming PCM audio buffer. Slices into sub-windows (~10.6ms) for
   * high-precision temporal resolution.
   */
  processAudioChunk(audioData, timestamp) {
    const numSubWins = Math.max(1, Math.floor(audioData.length / this.subWinSize));
    const subWinMs = (this.subWinSize / this.sampleRate) * 1000;

    let latestMark = 0;
    let latestSpace = 0;
    let latestTotal = 0;
    let latestSym = -1;
    let latestConf = 0;
    let latestSnrDb = 0;
    let hasSignalThisChunk = false;

    // Evaluate both bands if dual-profile is active
    const altProfileKey = this.profileKey === 'ultrasonic' ? 'audible' : 'ultrasonic';
    const altProf = FREQUENCY_PROFILES[altProfileKey];

    let priBandEnergy = 0;
    let altBandEnergy = 0;

    for (let w = 0; w < numSubWins; w++) {
      const startIdx = w * this.subWinSize;
      const endIdx = Math.min(startIdx + this.subWinSize, audioData.length);
      const subChunk = audioData.subarray(startIdx, endIdx);
      const subTime = timestamp + (w * subWinMs);

      // Primary band magnitudes
      const markMag = goertzelMagnitude(subChunk, this.freqMark, this.sampleRate);
      const spaceMag = goertzelMagnitude(subChunk, this.freqSpace, this.sampleRate);
      priBandEnergy += markMag + spaceMag;

      // Alternative band magnitudes (for auto-detect)
      let altMark = 0, altSpace = 0;
      if (this.dualProfile && altProf) {
        altMark = goertzelMagnitude(subChunk, altProf.mark, this.sampleRate);
        altSpace = goertzelMagnitude(subChunk, altProf.space, this.sampleRate);
        altBandEnergy += altMark + altSpace;
      }

      // Check if alternative band is substantially stronger
      let activeMark = markMag;
      let activeSpace = spaceMag;
      let currentActiveBand = this.profileKey;

      if (this.dualProfile && altProf && altBandEnergy > priBandEnergy * 2.2 && altBandEnergy > 0.008) {
        activeMark = altMark;
        activeSpace = altSpace;
        currentActiveBand = altProfileKey;
        this.detectedProfile = altProfileKey;
      }

      const totalMag = activeMark + activeSpace;
      const maxMag = Math.max(activeMark, activeSpace);
      const minMag = Math.min(activeMark, activeSpace);

      const adaptiveThreshold = this._updateAGC(maxMag);
      const subHasSignal = maxMag > adaptiveThreshold && totalMag > 0.001;

      let sym = -1;
      let conf = 0;
      let diff = 0;

      if (subHasSignal && totalMag > 0) {
        hasSignalThisChunk = true;
        diff = (activeMark - activeSpace) / totalMag;
        conf = Math.min(100, Math.round(Math.abs(diff) * 100));
        if (diff > 0.18) sym = 1;
        else if (diff < -0.18) sym = 0;
      }

      const snrLinear = maxMag / Math.max(0.0001, minMag);
      const snrDb = 20 * Math.log10(Math.max(1, snrLinear));

      this.symbolBuffer.push({
        t: subTime,
        sym,
        diff,
        markMag: activeMark,
        spaceMag: activeSpace,
        totalMag,
        confidence: conf,
        snrDb,
        band: currentActiveBand
      });

      latestMark = activeMark;
      latestSpace = activeSpace;
      latestTotal = totalMag;
      latestSym = sym;
      latestConf = conf;
      latestSnrDb = snrDb;
    }

    if (this.symbolBuffer.length > this.maxBufferSize) {
      this.symbolBuffer.splice(0, this.symbolBuffer.length - this.maxBufferSize);
    }

    this.signalStrength = Math.max(latestMark, latestSpace);
    this.snr = latestTotal / Math.max(0.0001, this.noiseFloor);
    this.snrDb = latestSnrDb;

    // Scan for valid frames across speeds
    let result = { syncFound: false, success: false };
    const speedsToTry = [this.targetSymbolMs];
    if (this.multiSpeed) {
      for (const preset of Object.values(SPEED_PRESETS)) {
        if (!speedsToTry.includes(preset.symbolMs)) speedsToTry.push(preset.symbolMs);
      }
    }

    for (const tryMs of speedsToTry) {
      const r = this._attemptDecode(timestamp, tryMs);
      if (r.success) {
        result = r;
        result.decodedAtSpeed = tryMs;
        break;
      }
      if (r.syncFound && (!result.syncFound || (r.progress || 0) > (result.progress || 0))) {
        result = r;
        result.decodedAtSpeed = tryMs;
      }
    }

    if (result.syncFound && result.bitsDecoded?.length > 0) {
      if (!this.bestCandidate || result.bitsDecoded.length >= (this.bestCandidate.bitsDecoded?.length || 0)) {
        this.bestCandidate = { ...result };
      }
    }

    const telemetry = {
      state: this.state,
      progress: this.progress,
      signalStrength: Math.round(this.signalStrength * 1000) / 1000,
      snr: Math.round(this.snr * 10) / 10,
      snrDb: Math.round(this.snrDb * 10) / 10,
      markMagnitude: Math.round(latestMark * 10000) / 10000,
      spaceMagnitude: Math.round(latestSpace * 10000) / 10000,
      currentSymbol: latestSym,
      symbolConfidence: latestConf,
      hasSignal: hasSignalThisChunk,
      noiseFloor: Math.round(this.noiseFloor * 10000) / 10000,
      agcGain: Math.round(this.agcGain * 10) / 10,
      adaptiveThreshold: Math.round((this.noiseFloor + (this.signalPeak - this.noiseFloor) * 0.32) * 10000) / 10000,
      code: result.code || null,
      sfdFound: result.syncFound || false,
      sfdCorrelation: Math.round((result.sfdScore || this.lastSfdCorrelation) * 100) / 100,
      crcMatch: result.crcMatch || false,
      fecCorrected: result.fecCorrected || false,
      fecBitIndex: result.fecBitIndex ?? null,
      receivedCrcHex: result.receivedCrcHex || null,
      calculatedCrcHex: result.calculatedCrcHex || null,
      bitsDecoded: result.bitsDecoded || (this.bestCandidate?.bitsDecoded) || [],
      bitConfidences: result.bitConfidences || (this.bestCandidate?.bitConfidences) || [],
      avgConfidence: result.avgConfidence || 0,
      decodedAtSpeed: result.decodedAtSpeed || null,
      decodeAttempts: this.decodeAttempts,
      crcFailures: this.crcFailures,
      fecSuccesses: this.fecSuccesses,
      freqMarkHz: this.freqMark,
      freqSpaceHz: this.freqSpace,
      profileKey: this.profileKey,
      detectedProfile: this.detectedProfile
    };

    if (result.success) {
      this.state = 'success';
      this.progress = 100;
      this.lastDecodedCode = result.code;
      return { ...telemetry, state: 'success', progress: 100, code: result.code };
    }

    if (result.syncFound) {
      this.state = 'receiving';
      this.progress = Math.min(99, Math.max(5, result.progress));
      return { ...telemetry, state: 'receiving', progress: this.progress };
    }

    this.state = hasSignalThisChunk ? 'detecting' : 'idle';
    this.progress = 0;
    return { ...telemetry, state: this.state, progress: 0 };
  }

  /**
   * SFD correlation, Manchester clock recovery, and CRC-8 + 1-bit FEC decoder.
   */
  _attemptDecode(now, symMs) {
    const sfdWidthMs = 6 * symMs;
    const payloadDurationMs = 80 * symMs;
    const totalFrameMs = sfdWidthMs + payloadDurationMs;

    const buf = this.symbolBuffer;
    if (buf.length < 15) return { syncFound: false, success: false };

    const minStart = Math.max(buf[0]?.t || 0, now - totalFrameMs - 3500);
    const maxStart = now - sfdWidthMs;
    const stepMs = Math.max(6, symMs * 0.15);

    for (let sfdT = maxStart; sfdT >= minStart; sfdT -= stepMs) {
      const midT = sfdT + (3 * symMs);
      const sfdEnd = sfdT + sfdWidthMs;

      // Samples in high half (expecting MARK: diff > 0)
      const highSamples = buf.filter(s => s.t >= sfdT && s.t < midT && s.sym !== -1);
      // Samples in low half (expecting SPACE: diff < 0)
      const lowSamples = buf.filter(s => s.t >= midT && s.t < sfdEnd && s.sym !== -1);

      if (highSamples.length < 2 || lowSamples.length < 2) continue;

      const avgDiffHigh = highSamples.reduce((sum, s) => sum + s.diff, 0) / highSamples.length;
      const avgDiffLow = lowSamples.reduce((sum, s) => sum + s.diff, 0) / lowSamples.length;

      // Matched filter correlation score
      const sfdContrast = avgDiffHigh - avgDiffLow;
      const sfdScore = Math.max(0, Math.min(1, sfdContrast / 1.6));

      // Valid SFD delimiter confirmed
      if (avgDiffHigh > 0.22 && avgDiffLow < -0.22 && sfdContrast > 0.65) {
        this.decodeAttempts++;
        this.lastSfdCorrelation = sfdScore;

        const payloadStart = sfdEnd;
        const elapsed = now - payloadStart;
        const progress = Math.min(100, Math.max(5, Math.round((elapsed / payloadDurationMs) * 100)));

        const bitsAvailable = Math.min(40, Math.max(0, Math.floor(elapsed / (2 * symMs))));
        const decodedBits = [];
        const bitConfidences = [];
        let validManchester = true;

        for (let bitIdx = 0; bitIdx < bitsAvailable; bitIdx++) {
          const tBitStart = payloadStart + (bitIdx * 2 * symMs);
          const tBitMid = tBitStart + symMs;
          const tBitEnd = tBitStart + (2 * symMs);

          // Guard interval: skip 15% edges to avoid phase transition jitter
          const guard = symMs * 0.15;
          const h1 = buf.filter(s => s.t >= tBitStart + guard && s.t <= tBitMid - guard && s.sym !== -1);
          const h2 = buf.filter(s => s.t >= tBitMid + guard && s.t <= tBitEnd - guard && s.sym !== -1);

          let d1 = 0, d2 = 0;
          if (h1.length > 0) d1 = h1.reduce((acc, s) => acc + s.diff, 0) / h1.length;
          if (h2.length > 0) d2 = h2.reduce((acc, s) => acc + s.diff, 0) / h2.length;

          // Manchester rule:
          // Bit 1: [MARK, SPACE] -> d1 > 0, d2 < 0
          // Bit 0: [SPACE, MARK] -> d1 < 0, d2 > 0
          const bitContrast = d1 - d2;
          const bitConfidence = Math.min(100, Math.round(Math.abs(bitContrast) * 55));

          if (bitContrast > 0.25) {
            decodedBits.push(1);
            bitConfidences.push(bitConfidence);
          } else if (bitContrast < -0.25) {
            decodedBits.push(0);
            bitConfidences.push(bitConfidence);
          } else {
            // Soft decision fallback with low confidence
            decodedBits.push(bitContrast >= 0 ? 1 : 0);
            bitConfidences.push(Math.max(10, bitConfidence));
          }
        }

        if (elapsed < payloadDurationMs) {
          return {
            syncFound: true, progress, bitsDecoded: decodedBits, bitConfidences,
            sfdScore, success: false
          };
        }

        if (decodedBits.length === 40) {
          const bytes = [];
          for (let b = 0; b < 5; b++) {
            let val = 0;
            for (let bit = 0; bit < 8; bit++) {
              val = (val << 1) | decodedBits[b * 8 + bit];
            }
            bytes.push(val);
          }

          const payloadBytes = bytes.slice(0, 4);
          const receivedCrc = bytes[4];
          const calculatedCrc = crc8(payloadBytes);
          const receivedCrcHex = receivedCrc.toString(16).padStart(2, '0').toUpperCase();
          const calculatedCrcHex = calculatedCrc.toString(16).padStart(2, '0').toUpperCase();
          const crcMatch = calculatedCrc === receivedCrc;
          const avgConfidence = bitConfidences.length > 0
            ? Math.round(bitConfidences.reduce((a, b) => a + b, 0) / bitConfidences.length)
            : 0;

          if (crcMatch) {
            const hexCode = payloadBytes.map(b => b.toString(16).padStart(2, '0')).join('').toUpperCase();
            return {
              syncFound: true, success: true, code: hexCode, progress: 100,
              bitsDecoded: decodedBits, bitConfidences, avgConfidence,
              crcMatch: true, receivedCrcHex, calculatedCrcHex, sfdScore,
              fecCorrected: false
            };
          }

          // 1-Bit Forward Error Correction (FEC):
          // If CRC fails due to 1 corrupted bit, test flipping candidate bits
          // starting with the lowest-confidence bits.
          let fecSuccess = false;
          let fecCode = null;
          let correctedBitIdx = -1;

          // Rank bit indices by lowest confidence
          const indexedConfidence = bitConfidences.map((c, i) => ({ i, c })).sort((a, b) => a.c - b.c);

          for (const item of indexedConfidence) {
            const flippedBits = [...decodedBits];
            flippedBits[item.i] ^= 1;

            const fBytes = [];
            for (let b = 0; b < 5; b++) {
              let val = 0;
              for (let bit = 0; bit < 8; bit++) {
                val = (val << 1) | flippedBits[b * 8 + bit];
              }
              fBytes.push(val);
            }

            const fPayload = fBytes.slice(0, 4);
            const fCrc = fBytes[4];
            if (crc8(fPayload) === fCrc) {
              fecSuccess = true;
              fecCode = fPayload.map(b => b.toString(16).padStart(2, '0')).join('').toUpperCase();
              correctedBitIdx = item.i;
              this.fecSuccesses++;
              break;
            }
          }

          if (fecSuccess && fecCode) {
            return {
              syncFound: true, success: true, code: fecCode, progress: 100,
              bitsDecoded: decodedBits, bitConfidences, avgConfidence,
              crcMatch: true, receivedCrcHex, calculatedCrcHex, sfdScore,
              fecCorrected: true, fecBitIndex: correctedBitIdx
            };
          }

          // CRC failure without FEC resolution
          this.crcFailures++;
          this.lastCrcFailBits = [...decodedBits];
          continue; // Keep scanning other SFD positions
        } else {
          return { syncFound: true, progress: 100, bitsDecoded: decodedBits, bitConfidences, success: false };
        }
      }
    }

    return { syncFound: false, success: false };
  }
}

// ─── Synthetic Loopback Audio Streamer ────────────────────────────
/**
 * Synthesizes PCM audio for a challenge code and streams it into a decoder
 * in real-time, allowing 1-click in-browser self-testing with zero hardware.
 */
export async function simulateLoopbackStream(hexCode, speedKey = 'balanced', profileKey = 'audible', onChunk) {
  const blob = generateSonicWavBlob(hexCode, speedKey, profileKey, 'sine');
  const arrayBuffer = await blob.arrayBuffer();
  let channelData = null;

  if (typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext)) {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const ctx = new AudioCtx({ sampleRate: SAMPLE_RATE });
      const audioBuffer = await ctx.decodeAudioData(arrayBuffer.slice(0));
      channelData = audioBuffer.getChannelData(0);
      ctx.close().catch(() => {});
    } catch (_) {
      channelData = null;
    }
  }

  // Fallback: Direct 16-bit PCM sample extraction from WAV array buffer
  if (!channelData) {
    const view = new DataView(arrayBuffer);
    const numSamples = Math.max(0, Math.floor((arrayBuffer.byteLength - 44) / 2));
    channelData = new Float32Array(numSamples);
    for (let i = 0; i < numSamples; i++) {
      channelData[i] = view.getInt16(44 + i * 2, true) / 32768.0;
    }
  }

  const chunkSize = 2048;
  const chunkMs = (chunkSize / SAMPLE_RATE) * 1000;
  let offset = 0;
  let t = performance.now();

  return new Promise((resolve) => {
    const timer = setInterval(() => {
      if (offset >= channelData.length) {
        clearInterval(timer);
        resolve({ success: true });
        return;
      }
      const chunk = channelData.subarray(offset, Math.min(offset + chunkSize, channelData.length));
      offset += chunkSize;
      t += chunkMs;
      onChunk(new Float32Array(chunk), t);
    }, chunkMs);
  });
}

// ─── Success Chime ───────────────────────────────────────────────
export function playSuccessChime() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;

    const notes = [523.25, 659.25, 783.99]; // C5 -> E5 -> G5
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + i * 0.12);

      gain.gain.setValueAtTime(0.01, now + i * 0.12);
      gain.gain.exponentialRampToValueAtTime(0.2, now + i * 0.12 + 0.04);
      gain.gain.exponentialRampToValueAtTime(0.001, now + i * 0.12 + 0.3);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + i * 0.12);
      osc.stop(now + i * 0.12 + 0.3);
    });
  } catch (e) {}
}
