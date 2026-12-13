import React, { useState, useEffect, useRef, useCallback } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Activity, Radio, Mic, Play, Square, RefreshCw, Check, AlertTriangle,
  Waves, Sliders, Copy, ArrowLeft, Download, BarChart2, Volume2, EarOff,
  Zap, Upload, Layers, Info, Repeat, ShieldCheck, Gauge
} from 'lucide-react';
import {
  SonicStreamDecoder, SPEED_PRESETS, playSuccessChime,
  FREQUENCY_PROFILES, generateSonicWavBlob, decodeWavFile, computeWaveformHarmonics,
  simulateLoopbackStream
} from './sonicEngine';
import './styles.css';

function SensorApp() {
  // Navigation tabs: 'sensor' | 'waveform-lab' | 'modem-test'
  const [tab, setTab] = useState('sensor');

  // Sensor Settings
  const [active, setActive] = useState(false);
  const [speed, setSpeed] = useState('balanced');
  const [freqProfile, setFreqProfile] = useState('ultrasonic'); // 'ultrasonic' | 'audible'
  const [sound, setSound] = useState(true);

  // In-tab Simulation State
  const [simRunning, setSimRunning] = useState(false);
  const [simCode, setSimCode] = useState('B5E399AA');
  const [simSpeed, setSimSpeed] = useState('balanced');

  // Real-time Sensor Telemetry
  const [telemetry, setTelemetry] = useState({
    signalStrength: 0,
    snr: 0,
    snrDb: 0,
    markMag: 0,
    spaceMag: 0,
    currentSymbol: -1,
    symbolConfidence: 0,
    hasSignal: false,
    state: 'idle',
    progress: 0,
    sfdFound: false,
    sfdCorrelation: 0,
    crcMatch: false,
    fecCorrected: false,
    fecBitIndex: null,
    receivedCrc: null,
    calculatedCrc: null,
    code: null,
    bitsDecoded: [],
    bitConfidences: [],
    avgConfidence: 0,
    detectedProfile: 'ultrasonic',
    noiseFloor: 0,
    agcGain: 1,
    adaptiveThreshold: 0,
    decodedAtSpeed: null
  });

  // Recording & Diagnostic Log
  const [isRecording, setIsRecording] = useState(false);
  const [recordedTrace, setRecordedTrace] = useState([]);
  const [eventLog, setEventLog] = useState([
    { t: new Date().toLocaleTimeString(), msg: 'Sensor initialized. Dual-band auto-detect + Goertzel engine ready.', type: 'info' }
  ]);

  // Offline WAV file upload state
  const [offlineDecoding, setOfflineDecoding] = useState(false);
  const [offlineResult, setOfflineResult] = useState(null);

  // Phase 1: Waveform Lab State
  const [labWave, setLabWave] = useState('sine');
  const [labFreq, setLabFreq] = useState(1000);
  const [labPlaying, setLabPlaying] = useState(false);
  const labAudioCtxRef = useRef(null);
  const labOscRef = useRef(null);
  const labGainRef = useRef(null);
  const labCanvasRef = useRef(null);

  // Phase 2: Modem Test State
  const [modemCode, setModemCode] = useState('B5E399AA');
  const [modemResult, setModemResult] = useState(null);

  const streamRef = useRef(null);
  const audioCtxRef = useRef(null);
  const processorRef = useRef(null);
  const analyserRef = useRef(null);
  const freqDataRef = useRef(null);
  const decoderRef = useRef(null);
  const animRef = useRef(null);

  const spectrogramCanvasRef = useRef(null);
  const recordBufferRef = useRef([]);
  const lastLogStateRef = useRef('');
  const waveformHistoryRef = useRef([]);

  const addLog = useCallback((msg, type = 'info') => {
    setEventLog(prev => [{ t: new Date().toLocaleTimeString(), msg, type }, ...prev.slice(0, 59)]);
  }, []);

  const currentProf = FREQUENCY_PROFILES[freqProfile] || FREQUENCY_PROFILES.ultrasonic;

  useEffect(() => {
    decoderRef.current = new SonicStreamDecoder({
      symbolMs: SPEED_PRESETS[speed].symbolMs,
      freqMark: currentProf.mark,
      freqSpace: currentProf.space,
      profileKey: freqProfile,
      multiSpeed: true,
      dualProfile: true
    });
    return () => {
      stopSensor();
      stopLabAudio();
    };
  }, [speed, freqProfile]);

  function stopSensor() {
    if (animRef.current) cancelAnimationFrame(animRef.current);
    if (processorRef.current) {
      processorRef.current.disconnect();
      processorRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach(t => t.stop());
    }
    if (audioCtxRef.current && audioCtxRef.current.state !== 'closed') {
      audioCtxRef.current.close().catch(() => {});
    }
    streamRef.current = null;
    audioCtxRef.current = null;
    analyserRef.current = null;
    setActive(false);
    setIsRecording(false);
    addLog('Acoustic sensor stopped.', 'warn');
  }

  async function startSensor() {
    if (active) {
      stopSensor();
      return;
    }

    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error('Microphone access requires HTTPS or localhost in modern browsers.');
      }

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          sampleRate: 48000
        },
        video: false
      });

      streamRef.current = stream;
      const audioCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 48000 });
      audioCtxRef.current = audioCtx;

      const source = audioCtx.createMediaStreamSource(stream);

      // Raw FFT Analyser for Full 0-24kHz Spectrum
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 2048;
      analyser.smoothingTimeConstant = 0.65;
      analyserRef.current = analyser;
      source.connect(analyser);

      // Pre-filter: isolate target frequency band from background rumble
      const filter = audioCtx.createBiquadFilter();
      if (freqProfile === 'ultrasonic') {
        filter.type = 'highpass';
        filter.frequency.setValueAtTime(12000, audioCtx.currentTime);
      } else {
        filter.type = 'highpass';
        filter.frequency.setValueAtTime(350, audioCtx.currentTime);
      }

      const bufferSize = 2048;
      const processor = audioCtx.createScriptProcessor(bufferSize, 1, 1);
      processorRef.current = processor;

      setActive(true);
      decoderRef.current.reset();
      waveformHistoryRef.current = [];
      recordBufferRef.current = [];
      addLog(`Microphone active. Mode: ${currentProf.shortLabel} (${currentProf.space/1000}k / ${currentProf.mark/1000}k Hz).`, 'info');

      source.connect(filter);
      filter.connect(processor);
      processor.connect(audioCtx.destination);

      processor.onaudioprocess = (e) => {
        const inputData = e.inputBuffer.getChannelData(0);
        const audioData = new Float32Array(inputData);
        const now = performance.now();

        const res = decoderRef.current.processAudioChunk(audioData, now);

        if (isRecording) {
          recordBufferRef.current.push({
            t: Math.round(now),
            markMag: res.markMagnitude,
            spaceMag: res.spaceMagnitude,
            sym: res.currentSymbol,
            signal: res.signalStrength,
            snrDb: res.snrDb
          });
        }

        waveformHistoryRef.current.push({
          t: now,
          markMag: res.markMagnitude,
          spaceMag: res.spaceMagnitude,
          sym: res.currentSymbol,
          signal: res.signalStrength,
          snrDb: res.snrDb,
          noiseFloor: res.noiseFloor
        });
        if (waveformHistoryRef.current.length > 120) waveformHistoryRef.current.shift();

        renderSpectrogram(waveformHistoryRef.current, res);

        setTelemetry({
          signalStrength: res.signalStrength,
          snr: res.snr,
          snrDb: res.snrDb || 0,
          markMag: res.markMagnitude,
          spaceMag: res.spaceMagnitude,
          currentSymbol: res.currentSymbol,
          symbolConfidence: res.symbolConfidence || 0,
          hasSignal: res.hasSignal,
          state: res.state,
          progress: res.progress,
          sfdFound: res.sfdFound,
          sfdCorrelation: res.sfdCorrelation || 0,
          crcMatch: res.crcMatch,
          fecCorrected: res.fecCorrected || false,
          fecBitIndex: res.fecBitIndex ?? null,
          receivedCrc: res.receivedCrcHex,
          calculatedCrc: res.calculatedCrcHex,
          code: res.code,
          bitsDecoded: res.bitsDecoded || [],
          bitConfidences: res.bitConfidences || [],
          avgConfidence: res.avgConfidence || 0,
          detectedProfile: res.detectedProfile || freqProfile,
          noiseFloor: res.noiseFloor || 0,
          agcGain: res.agcGain || 1,
          adaptiveThreshold: res.adaptiveThreshold || 0,
          decodedAtSpeed: res.decodedAtSpeed || null
        });

        if (res.state !== lastLogStateRef.current) {
          if (res.state === 'detecting') addLog(`Carrier detected (${res.detectedProfile === 'ultrasonic' ? '19.5k' : '1.0k'}). AGC syncing...`, 'info');
          if (res.state === 'receiving') addLog(`SFD delimiter confirmed (${Math.round((res.sfdCorrelation || 0.95)*100)}% match)! Decoding Manchester bits...`, 'info');
          if (res.state === 'success' && res.code) {
            if (sound) playSuccessChime();
            const fecNote = res.fecCorrected ? ` [1-bit FEC repaired bit #${res.fecBitIndex}]` : '';
            addLog(`SUCCESS! Frame validated with CRC-8 (0x${res.receivedCrcHex}). Code: ${res.code}${fecNote}`, 'success');
          }
          lastLogStateRef.current = res.state;
        }
      };
    } catch (e) {
      setActive(false);
      addLog(`Microphone Error: ${e.message}`, 'error');
    }
  }

  // In-Tab Acoustic Loopback Simulation (Zero Hardware Required)
  async function runSensorSimulation() {
    if (simRunning) return;
    setSimRunning(true);
    addLog(`Running synthetic loopback simulation for [${simCode}] (${simSpeed}, ${freqProfile})...`, 'info');

    decoderRef.current.reset();
    waveformHistoryRef.current = [];
    recordBufferRef.current = [];

    try {
      await simulateLoopbackStream(simCode, simSpeed, freqProfile, (audioChunk, t) => {
        const res = decoderRef.current.processAudioChunk(audioChunk, t);

        if (isRecording) {
          recordBufferRef.current.push({
            t: Math.round(t),
            markMag: res.markMagnitude,
            spaceMag: res.spaceMagnitude,
            sym: res.currentSymbol,
            signal: res.signalStrength,
            snrDb: res.snrDb
          });
        }

        waveformHistoryRef.current.push({
          t,
          markMag: res.markMagnitude,
          spaceMag: res.spaceMagnitude,
          sym: res.currentSymbol,
          signal: res.signalStrength,
          snrDb: res.snrDb,
          noiseFloor: res.noiseFloor
        });
        if (waveformHistoryRef.current.length > 120) waveformHistoryRef.current.shift();

        renderSpectrogram(waveformHistoryRef.current, res);

        setTelemetry({
          signalStrength: res.signalStrength,
          snr: res.snr,
          snrDb: res.snrDb || 0,
          markMag: res.markMagnitude,
          spaceMag: res.spaceMagnitude,
          currentSymbol: res.currentSymbol,
          symbolConfidence: res.symbolConfidence || 0,
          hasSignal: res.hasSignal,
          state: res.state,
          progress: res.progress,
          sfdFound: res.sfdFound,
          sfdCorrelation: res.sfdCorrelation || 0,
          crcMatch: res.crcMatch,
          fecCorrected: res.fecCorrected || false,
          fecBitIndex: res.fecBitIndex ?? null,
          receivedCrc: res.receivedCrcHex,
          calculatedCrc: res.calculatedCrcHex,
          code: res.code,
          bitsDecoded: res.bitsDecoded || [],
          bitConfidences: res.bitConfidences || [],
          avgConfidence: res.avgConfidence || 0,
          detectedProfile: res.detectedProfile || freqProfile,
          noiseFloor: res.noiseFloor || 0,
          agcGain: res.agcGain || 1,
          adaptiveThreshold: res.adaptiveThreshold || 0,
          decodedAtSpeed: res.decodedAtSpeed || null
        });

        if (res.state === 'success' && res.code) {
          if (sound) playSuccessChime();
          const fecNote = res.fecCorrected ? ` (1-bit FEC repaired bit #${res.fecBitIndex})` : '';
          addLog(`Simulation SUCCESS! Validated Code: ${res.code} | CRC-8 ✓${fecNote}`, 'success');
        }
      });
    } catch (e) {
      addLog(`Simulation error: ${e.message}`, 'error');
    } finally {
      setSimRunning(false);
    }
  }

  function exportRecordedTrace() {
    if (recordBufferRef.current.length === 0) {
      alert('No recorded sensor trace available. Click "Record Trace" while sensor is active first.');
      return;
    }
    const dataStr = 'data:text/json;charset=utf-8,' + encodeURIComponent(JSON.stringify({
      timestamp: new Date().toISOString(),
      profile: freqProfile,
      speed,
      telemetryPoints: recordBufferRef.current
    }, null, 2));
    const a = document.createElement('a');
    a.href = dataStr;
    a.download = `sonic_sensor_trace_${Date.now()}.json`;
    a.click();
    addLog(`Exported ${recordBufferRef.current.length} telemetry points to JSON.`, 'info');
  }

  function renderSpectrogram(history, latestRes) {
    const canvas = spectrogramCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const w = canvas.width;
    const h = canvas.height;

    // Background
    ctx.fillStyle = '#040806';
    ctx.fillRect(0, 0, w, h);

    const deck1H = Math.floor(h * 0.46);
    const deck2Y = deck1H + 1;
    const deck2H = h - deck2Y;

    // --- DECK 1: WIDEBAND FFT SPECTRUM (0 - 24 kHz) ---
    // Background tint & grid
    ctx.fillStyle = '#060d09';
    ctx.fillRect(0, 0, w, deck1H);

    ctx.strokeStyle = '#0f1d14';
    ctx.lineWidth = 1;
    ctx.beginPath();
    [0.25, 0.5, 0.75].forEach(r => {
      const gy = deck1H * r;
      ctx.moveTo(0, gy); ctx.lineTo(w, gy);
    });
    ctx.stroke();

    // Frequency markers across 0 - 24 kHz
    const freqMarkers = [
      { f: 1000, label: '1k' },
      { f: 2000, label: '2k' },
      { f: 6000, label: '6k' },
      { f: 10000, label: '10k' },
      { f: 15000, label: '15k' },
      { f: 19500, label: '19.5k' },
      { f: 20500, label: '20.5k' }
    ];

    freqMarkers.forEach(m => {
      const x = (m.f / 24000) * w;
      const isTarget = (freqProfile === 'ultrasonic' && (m.f === 19500 || m.f === 20500)) ||
                       (freqProfile === 'audible' && (m.f === 1000 || m.f === 2000));

      ctx.strokeStyle = isTarget ? (m.f === currentProf.mark ? 'rgba(184, 240, 120, 0.5)' : 'rgba(120, 200, 240, 0.5)') : '#132319';
      ctx.setLineDash(isTarget ? [2, 2] : []);
      ctx.beginPath();
      ctx.moveTo(x, 0); ctx.lineTo(x, deck1H);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.fillStyle = isTarget ? (m.f === currentProf.mark ? '#b8f078' : '#78c8f0') : '#475d4f';
      ctx.font = isTarget ? '700 8px "DM Mono", monospace' : '8px "DM Mono", monospace';
      ctx.fillText(m.label, Math.min(w - 22, Math.max(2, x - 8)), deck1H - 4);
    });

    // Draw FFT curve
    let fftValues = null;
    if (analyserRef.current) {
      const binCount = analyserRef.current.frequencyBinCount;
      if (!freqDataRef.current || freqDataRef.current.length !== binCount) {
        freqDataRef.current = new Uint8Array(binCount);
      }
      analyserRef.current.getByteFrequencyData(freqDataRef.current);
      fftValues = freqDataRef.current;
    }

    if (fftValues && fftValues.length > 0) {
      const binCount = fftValues.length;
      ctx.beginPath();
      ctx.moveTo(0, deck1H);
      for (let i = 0; i < binCount; i++) {
        const x = (i / binCount) * w;
        const normVal = fftValues[i] / 255;
        const y = deck1H - (normVal * (deck1H - 12));
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }

      // Gradient fill under spectrum
      const grad = ctx.createLinearGradient(0, 0, 0, deck1H);
      grad.addColorStop(0, 'rgba(184, 240, 120, 0.35)');
      grad.addColorStop(0.6, 'rgba(120, 200, 240, 0.15)');
      grad.addColorStop(1, 'rgba(6, 13, 9, 0)');

      ctx.strokeStyle = '#a8e86c';
      ctx.lineWidth = 1.4;
      ctx.stroke();

      ctx.lineTo(w, deck1H);
      ctx.lineTo(0, deck1H);
      ctx.fillStyle = grad;
      ctx.fill();
    } else {
      // Synthetic FFT curve if live mic is idle or loopback test is active
      const markMag = latestRes?.markMagnitude || telemetry.markMag || 0;
      const spaceMag = latestRes?.spaceMagnitude || telemetry.spaceMag || 0;
      const noise = latestRes?.noiseFloor || telemetry.noiseFloor || 0.02;

      ctx.beginPath();
      ctx.moveTo(0, deck1H - 4);
      for (let px = 0; px <= w; px += 2) {
        const freq = (px / w) * 24000;
        // Gaussian bump at space and mark frequencies
        const dMark = (freq - currentProf.mark) / 300;
        const dSpace = (freq - currentProf.space) / 300;
        const bumpMark = markMag * Math.exp(-0.5 * dMark * dMark) * 1400;
        const bumpSpace = spaceMag * Math.exp(-0.5 * dSpace * dSpace) * 1400;
        const baseline = (noise * 300) + (Math.sin(px * 0.1) * 1.5);
        const y = Math.max(4, deck1H - Math.min(deck1H - 6, bumpMark + bumpSpace + baseline));
        ctx.lineTo(px, y);
      }
      ctx.strokeStyle = '#7ec584';
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }

    // Deck 1 Label
    ctx.fillStyle = '#7e9686';
    ctx.font = '8px "DM Mono", monospace';
    ctx.fillText('0-24 kHz FFT SPECTRUM', 6, 11);
    if (telemetry.detectedProfile) {
      ctx.fillStyle = '#b8f078';
      ctx.fillText(`BAND: ${telemetry.detectedProfile.toUpperCase()}`, w - 120, 11);
    }

    // --- DECK DIVIDER ---
    ctx.strokeStyle = '#1b2f21';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, deck1H); ctx.lineTo(w, deck1H);
    ctx.stroke();

    // --- DECK 2: FSK TEMPORAL ENERGY ENVELOPE ---
    ctx.fillStyle = '#040806';
    ctx.fillRect(0, deck2Y, w, deck2H);

    // Deck 2 Sub-grid
    ctx.strokeStyle = '#0e1a12';
    ctx.lineWidth = 1;
    ctx.beginPath();
    [0.33, 0.66].forEach(r => {
      const gy = deck2Y + deck2H * r;
      ctx.moveTo(0, gy); ctx.lineTo(w, gy);
    });
    ctx.stroke();

    // Noise floor line
    const noiseFloor = latestRes?.noiseFloor ?? telemetry.noiseFloor ?? 0.03;
    const maxMagRef = Math.max(0.04, ...history.map(h => Math.max(h.markMag || 0, h.spaceMag || 0)));
    const noiseY = deck2Y + deck2H - Math.min(deck2H - 8, (noiseFloor / maxMagRef) * (deck2H * 0.85));

    ctx.strokeStyle = '#3e5244';
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(0, noiseY); ctx.lineTo(w, noiseY);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = '#556a5c';
    ctx.font = '7px "DM Mono", monospace';
    ctx.fillText('NOISE FLOOR', w - 60, Math.max(deck2Y + 10, noiseY - 3));

    if (history.length >= 2) {
      const count = history.length;

      // MARK frequency waveform (lime)
      ctx.strokeStyle = '#b8f078';
      ctx.lineWidth = 2;
      ctx.beginPath();
      for (let i = 0; i < count; i++) {
        const x = (i / (count - 1)) * w;
        const norm = (history[i].markMag || 0) / maxMagRef;
        const y = deck2Y + deck2H - (norm * (deck2H * 0.82) + 4);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();

      // SPACE frequency waveform (cyan)
      ctx.strokeStyle = '#78c8f0';
      ctx.lineWidth = 2;
      ctx.beginPath();
      for (let i = 0; i < count; i++) {
        const x = (i / (count - 1)) * w;
        const norm = (history[i].spaceMag || 0) / maxMagRef;
        const y = deck2Y + deck2H - (norm * (deck2H * 0.82) + 4);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }

    // Deck 2 Labels & Legend
    ctx.font = '8px "DM Mono", monospace';
    ctx.fillStyle = '#b8f078';
    ctx.fillText(`● MARK (${currentProf.mark / 1000}kHz)`, 6, deck2Y + 12);
    ctx.fillStyle = '#78c8f0';
    ctx.fillText(`● SPACE (${currentProf.space / 1000}kHz)`, 110, deck2Y + 12);

    // Current Symbol & Discriminator readout
    const curSym = latestRes?.currentSymbol ?? telemetry.currentSymbol;
    const curConf = Math.round((latestRes?.symbolConfidence ?? telemetry.symbolConfidence ?? 0) * 100);
    const symColor = curSym === 1 ? '#b8f078' : curSym === 0 ? '#78c8f0' : '#607266';
    const symText = curSym === 1 ? `MARK [1] (${curConf}%)` : curSym === 0 ? `SPACE [0] (${curConf}%)` : 'IDLE';

    ctx.fillStyle = symColor;
    ctx.font = '700 9px "DM Mono", monospace';
    ctx.fillText(`SYM: ${symText}`, w - 118, deck2Y + 12);
  }

  // Handle WAV file drag-and-drop or file upload
  async function handleWavUpload(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    setOfflineDecoding(true);
    setOfflineResult(null);
    try {
      const res = await decodeWavFile(file);
      setOfflineResult(res);
      if (res.success) {
        addLog(`Offline WAV decoded! Code: ${res.code} (Mode: ${res.profile})`, 'success');
        if (sound) playSuccessChime();
      } else {
        addLog(`Offline WAV: ${res.error}`, 'error');
      }
    } catch (err) {
      setOfflineResult({ success: false, error: err.message });
      addLog(`Offline WAV Error: ${err.message}`, 'error');
    } finally {
      setOfflineDecoding(false);
    }
  }

  // Phase 1: Waveform Lab Oscilloscope Rendering
  useEffect(() => {
    if (tab !== 'waveform-lab') return;
    const canvas = labCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const w = canvas.width;
    const h = canvas.height;

    ctx.fillStyle = '#060a08';
    ctx.fillRect(0, 0, w, h);

    // Grid
    ctx.strokeStyle = '#15241b';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, h / 2); ctx.lineTo(w, h / 2);
    for (let x = 0; x < w; x += 40) {
      ctx.moveTo(x, 0); ctx.lineTo(x, h);
    }
    ctx.stroke();

    // Draw 3 cycles of the waveform
    const cycles = 3;
    ctx.strokeStyle = '#b8f078';
    ctx.lineWidth = 2.5;
    ctx.beginPath();

    for (let px = 0; px < w; px++) {
      const t = (px / w) * cycles * 2 * Math.PI;
      let val = 0;
      if (labWave === 'sine') val = Math.sin(t);
      else if (labWave === 'square') val = Math.sign(Math.sin(t));
      else if (labWave === 'triangle') val = (2 / Math.PI) * Math.asin(Math.sin(t));
      else if (labWave === 'sawtooth') {
        const norm = (t / (2 * Math.PI)) % 1;
        val = 2 * (norm < 0 ? norm + 1 : norm) - 1;
      }

      const y = h / 2 - val * (h * 0.38);
      if (px === 0) ctx.moveTo(px, y);
      else ctx.lineTo(px, y);
    }
    ctx.stroke();
  }, [tab, labWave, labFreq]);

  function toggleLabAudio() {
    if (labPlaying) {
      stopLabAudio();
      return;
    }
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const ctx = new AudioCtx();
      labAudioCtxRef.current = ctx;

      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = labWave;
      osc.frequency.setValueAtTime(labFreq, ctx.currentTime);
      gain.gain.setValueAtTime(0.2, ctx.currentTime);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();

      labOscRef.current = osc;
      labGainRef.current = gain;
      setLabPlaying(true);
    } catch (e) {
      console.error(e);
    }
  }

  function stopLabAudio() {
    if (labOscRef.current) {
      labOscRef.current.stop();
      labOscRef.current.disconnect();
      labOscRef.current = null;
    }
    if (labAudioCtxRef.current && labAudioCtxRef.current.state !== 'closed') {
      labAudioCtxRef.current.close().catch(() => {});
      labAudioCtxRef.current = null;
    }
    setLabPlaying(false);
  }

  // Phase 2: Modem Loopback Simulation
  async function runModemTest() {
    try {
      const clean = modemCode.replace(/[^0-9A-Fa-f]/g, '').slice(0, 8).toUpperCase();
      if (clean.length !== 8) {
        alert('Please enter an 8-character hex code.');
        return;
      }
      setModemResult({ running: true });
      const blob = generateSonicWavBlob(clean, 'turbo', 'audible', 'sine');
      const decoded = await decodeWavFile(blob);
      setModemResult({
        running: false,
        inputCode: clean,
        recoveredCode: decoded.code,
        match: decoded.code === clean,
        ber: decoded.code === clean ? '0.00%' : '100%',
        profile: decoded.profile,
        crc: decoded.crc
      });
      addLog(`Modem loopback test: ${decoded.code === clean ? 'PASSED (0.00% BER)' : 'FAILED'}`, decoded.code === clean ? 'success' : 'error');
    } catch (e) {
      setModemResult({ running: false, error: e.message });
    }
  }

  const harmonicsData = computeWaveformHarmonics(labWave, labFreq);

  return (
    <div className="shell" style={{ maxWidth: '1280px', padding: '24px 20px' }}>
      {/* Top Navigation */}
      <header className="topbar" style={{ height: 'auto', paddingBottom: '20px', borderBottom: '1px solid #1f2c24' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
          <a href="/" className="back-link"><ArrowLeft size={16} /> Sonic-LOCK App</a>
          <span style={{ color: '#334438' }}>|</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: 'var(--lime)', font: '800 15px Manrope, sans-serif' }}>
            <Activity size={18} /> ACOUSTIC SIGNAL & SPECTRUM LAB
          </div>
        </div>

        {/* Tab Switcher */}
        <div className="tabs" style={{ background: '#090f0c', borderColor: '#233428' }}>
          <button className={tab === 'sensor' ? 'active' : ''} onClick={() => setTab('sensor')}>
            <Mic size={14} /> Real-Time Sensor
          </button>
          <button className={tab === 'waveform-lab' ? 'active' : ''} onClick={() => setTab('waveform-lab')}>
            <Waves size={14} /> Phase 1: Waveform Lab
          </button>
          <button className={tab === 'modem-test' ? 'active' : ''} onClick={() => setTab('modem-test')}>
            <Layers size={14} /> Phase 2: Modem Test
          </button>
        </div>

        <button
          type="button"
          className="secondary"
          style={{ minHeight: '34px', fontSize: '11px', margin: 0 }}
          onClick={() => window.open('/beam.html', '_blank')}
        >
          <Waves size={14} /> Open Transmitter
        </button>
      </header>

      {/* TAB 1: Real-Time Microphone Sensor & DSP Diagnostic Console */}
      {tab === 'sensor' && (
        <div style={{ display: 'grid', gridTemplateColumns: '1.08fr 0.92fr', gap: '22px', marginTop: '24px' }}>
          {/* Left Column: Acoustic Sensor, Spectrogram, Loopback & Offline WAV */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>
            <div className="panel" style={{ padding: '18px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px', flexWrap: 'wrap', gap: '8px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <Mic size={17} style={{ color: 'var(--lime)' }} />
                  <div>
                    <b style={{ font: '600 14px Manrope, sans-serif', display: 'block' }}>Real-Time Acoustic Sensor & DSP Diagnostics</b>
                    <small style={{ color: '#7a8c80', fontSize: '10px' }}>Continuous dual-band FSK demodulation & spectral analysis</small>
                  </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  {/* Record telemetry trace button */}
                  <button
                    type="button"
                    className={isRecording ? 'quiet' : 'secondary'}
                    style={{
                      margin: 0, minHeight: '32px', padding: '0 10px', fontSize: '11px',
                      borderColor: isRecording ? '#e55353' : undefined,
                      color: isRecording ? '#ff8c8c' : undefined
                    }}
                    onClick={() => {
                      if (!isRecording) {
                        recordBufferRef.current = [];
                        setIsRecording(true);
                        addLog('Telemetry recording started.', 'info');
                      } else {
                        setIsRecording(false);
                        addLog(`Telemetry recording stopped (${recordBufferRef.current.length} points).`, 'info');
                      }
                    }}
                    title="Record telemetry points for session analysis"
                  >
                    <span style={{
                      display: 'inline-block', width: '8px', height: '8px', borderRadius: '50%',
                      background: isRecording ? '#e55353' : '#6b7d72', marginRight: '6px',
                      boxShadow: isRecording ? '0 0 6px #e55353' : 'none'
                    }} />
                    {isRecording ? `Rec (${recordBufferRef.current.length})` : 'Record Trace'}
                  </button>

                  {recordBufferRef.current.length > 0 && !isRecording && (
                    <button
                      type="button"
                      className="secondary"
                      style={{ margin: 0, minHeight: '32px', padding: '0 10px', fontSize: '11px' }}
                      onClick={exportRecordedTrace}
                      title="Download recorded telemetry JSON"
                    >
                      <Download size={12} /> JSON
                    </button>
                  )}

                  <button
                    className={active ? 'quiet' : 'primary'}
                    style={{ margin: 0, minHeight: '32px', padding: '0 14px', fontSize: '11px' }}
                    onClick={startSensor}
                  >
                    {active ? <><Square size={13} /> Stop Sensor</> : <><Play size={13} /> Start Sensor</>}
                  </button>
                </div>
              </div>

              {/* Band Toggle (Audible vs Ultrasonic) */}
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px', marginBottom: '14px' }}>
                <button
                  type="button"
                  className={`quiet ${freqProfile === 'ultrasonic' ? 'lime' : ''}`}
                  style={{
                    padding: '8px 10px', fontSize: '11px',
                    borderColor: freqProfile === 'ultrasonic' ? 'var(--lime)' : '#233428',
                    display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px'
                  }}
                  onClick={() => setFreqProfile('ultrasonic')}
                >
                  <EarOff size={13} />
                  <span>Near-Ultrasonic (<b>19.5k / 20.5k</b> Hz)</span>
                </button>
                <button
                  type="button"
                  className={`quiet ${freqProfile === 'audible' ? 'lime' : ''}`}
                  style={{
                    padding: '8px 10px', fontSize: '11px',
                    borderColor: freqProfile === 'audible' ? 'var(--lime)' : '#233428',
                    display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px'
                  }}
                  onClick={() => setFreqProfile('audible')}
                >
                  <Volume2 size={13} />
                  <span>Audible Lab (<b>1.0k / 2.0k</b> Hz)</span>
                </button>
              </div>

              {/* FSK Discriminator Balance Meter & Energy Gauge */}
              <div style={{
                background: '#060b08', border: '1px solid #1a2a20', borderRadius: '10px',
                padding: '14px', marginBottom: '14px'
              }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
                  <span style={{ fontSize: '10px', color: '#889a8e', fontFamily: '"DM Mono", monospace', display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <Gauge size={12} style={{ color: 'var(--lime)' }} /> FSK DISCRIMINATOR NEEDLE: D = (M - S) / (M + S)
                  </span>
                  <span style={{
                    fontSize: '10px', fontFamily: '"DM Mono", monospace',
                    color: telemetry.hasSignal ? '#b8f078' : '#6b7d72',
                    display: 'flex', alignItems: 'center', gap: '5px'
                  }}>
                    {telemetry.hasSignal ? <><Radio size={11} className="spin-slow" /> LOCKED ({telemetry.detectedProfile?.toUpperCase() || freqProfile.toUpperCase()})</> : 'AWAITING CARRIER'}
                  </span>
                </div>

                {/* Balance Needle Track */}
                {(() => {
                  const m = telemetry.markMag || 0;
                  const s = telemetry.spaceMag || 0;
                  const sum = m + s;
                  const d = sum > 0.0005 ? (m - s) / sum : 0; // -1 (Space) to +1 (Mark)
                  const needlePct = Math.min(96, Math.max(4, 50 + (d * 46)));
                  return (
                    <div>
                      <div style={{ position: 'relative', height: '14px', background: '#0e1812', borderRadius: '7px', border: '1px solid #1c2e22', overflow: 'hidden' }}>
                        {/* Center Zero Line */}
                        <div style={{ position: 'absolute', left: '50%', top: 0, bottom: 0, width: '2px', background: '#2d4536', transform: 'translateX(-50%)' }} />
                        {/* Active deflection fill */}
                        {d > 0 ? (
                          <div style={{
                            position: 'absolute', left: '50%', top: 0, bottom: 0,
                            width: `${(d * 46)}%`, background: 'rgba(184, 240, 120, 0.35)',
                            transition: 'width 0.08s ease-out'
                          }} />
                        ) : d < 0 ? (
                          <div style={{
                            position: 'absolute', right: '50%', top: 0, bottom: 0,
                            width: `${Math.abs(d * 46)}%`, background: 'rgba(120, 200, 240, 0.35)',
                            transition: 'width 0.08s ease-out'
                          }} />
                        ) : null}
                        {/* Needle */}
                        <div style={{
                          position: 'absolute', left: `${needlePct}%`, top: '1px', bottom: '1px',
                          width: '4px', borderRadius: '2px',
                          background: d > 0.15 ? '#b8f078' : d < -0.15 ? '#78c8f0' : '#889a8e',
                          boxShadow: d > 0.15 ? '0 0 8px #b8f078' : d < -0.15 ? '0 0 8px #78c8f0' : 'none',
                          transform: 'translateX(-50%)',
                          transition: 'left 0.08s ease-out'
                        }} />
                      </div>

                      <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '6px', fontSize: '9px', fontFamily: '"DM Mono", monospace', color: '#667a6d' }}>
                        <span style={{ color: '#78c8f0' }}>◀ SPACE (0) [{currentProf.space/1000}kHz]</span>
                        <span>0.00 (CENTER / BALANCED)</span>
                        <span style={{ color: '#b8f078' }}>MARK (1) [{currentProf.mark/1000}kHz] ▶</span>
                      </div>
                    </div>
                  );
                })()}

                {/* Dual Vertical Magnitude Indicators */}
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px', marginTop: '12px' }}>
                  <div style={{ background: '#09100c', padding: '8px 10px', borderRadius: '6px', border: '1px solid #16241b' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '10px', fontFamily: '"DM Mono", monospace', marginBottom: '4px' }}>
                      <span style={{ color: '#b8f078' }}>MARK {currentProf.mark/1000}kHz</span>
                      <span style={{ color: '#d8f6c3' }}>{(telemetry.markMag * 1000).toFixed(1)} mU</span>
                    </div>
                    <div style={{ height: '6px', background: '#122017', borderRadius: '3px', overflow: 'hidden' }}>
                      <div style={{
                        height: '100%',
                        width: `${Math.min(100, Math.max(0, telemetry.markMag * 2200))}%`,
                        background: '#b8f078',
                        transition: 'width 0.08s ease-out'
                      }} />
                    </div>
                  </div>

                  <div style={{ background: '#09100c', padding: '8px 10px', borderRadius: '6px', border: '1px solid #16241b' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '10px', fontFamily: '"DM Mono", monospace', marginBottom: '4px' }}>
                      <span style={{ color: '#78c8f0' }}>SPACE {currentProf.space/1000}kHz</span>
                      <span style={{ color: '#b8e4f6' }}>{(telemetry.spaceMag * 1000).toFixed(1)} mU</span>
                    </div>
                    <div style={{ height: '6px', background: '#111e24', borderRadius: '3px', overflow: 'hidden' }}>
                      <div style={{
                        height: '100%',
                        width: `${Math.min(100, Math.max(0, telemetry.spaceMag * 2200))}%`,
                        background: '#78c8f0',
                        transition: 'width 0.08s ease-out'
                      }} />
                    </div>
                  </div>
                </div>
              </div>

              {/* Dual-Deck Spectrogram & FFT Canvas */}
              <div className="oscilloscope-container" style={{ padding: '12px 14px' }}>
                <div className="oscilloscope-head" style={{ marginBottom: '8px' }}>
                  <span style={{ display: 'flex', alignItems: 'center', gap: '6px', color: '#b8f078' }}>
                    <Activity size={13} /> DUAL-DECK SPECTROGRAM: FFT (0-24kHz) + FSK ENVELOPE
                  </span>
                  <span style={{ color: '#8fa094', fontSize: '10px', fontFamily: '"DM Mono", monospace' }}>
                    SNR: <b style={{ color: '#b8f078' }}>{telemetry.snrDb} dB</b> · Noise: <b>{(telemetry.noiseFloor * 1000).toFixed(1)}mU</b>
                  </span>
                </div>
                <canvas
                  ref={spectrogramCanvasRef}
                  width={540}
                  height={170}
                  className="waveform-canvas"
                  style={{ width: '100%', height: '170px', borderRadius: '6px' }}
                />
              </div>
            </div>

            {/* In-Tab Acoustic Loopback Simulation Toolbar */}
            <div className="panel" style={{ padding: '18px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' }}>
                <Repeat size={16} style={{ color: 'var(--lime)' }} />
                <b style={{ font: '600 14px Manrope, sans-serif' }}>In-Tab Acoustic Loopback Simulator</b>
                <span className="signal-pill fair" style={{ marginLeft: 'auto', fontSize: '9px', padding: '2px 8px' }}>
                  ZERO HARDWARE REQUIRED
                </span>
              </div>
              <p style={{ fontSize: '11px', color: '#8f9f93', margin: '0 0 12px' }}>
                Directly feeds synthesized FSK audio into the demodulation engine in real-time. Test decoding, SFD lock, and CRC verification without microphone permissions.
              </p>

              <div style={{ display: 'grid', gridTemplateColumns: '1.4fr 1fr auto', gap: '8px', alignItems: 'center' }}>
                <div>
                  <label style={{ fontSize: '9px', color: '#7a8c80', display: 'block', marginBottom: '3px' }}>SIMULATION HEX TOKEN (8 HEX CHARS)</label>
                  <input
                    type="text"
                    value={simCode}
                    maxLength={8}
                    onChange={(e) => setSimCode(e.target.value.toUpperCase().replace(/[^0-9A-F]/g, ''))}
                    placeholder="B5E399AA"
                    style={{
                      width: '100%', background: '#090e0c', border: '1px solid #233428',
                      color: 'var(--lime)', padding: '6px 10px', borderRadius: '6px',
                      font: '700 12px "DM Mono", monospace', letterSpacing: '0.1em'
                    }}
                  />
                </div>

                <div>
                  <label style={{ fontSize: '9px', color: '#7a8c80', display: 'block', marginBottom: '3px' }}>MODULATION SPEED</label>
                  <select
                    value={simSpeed}
                    onChange={(e) => setSimSpeed(e.target.value)}
                    style={{
                      width: '100%', background: '#090e0c', border: '1px solid #233428',
                      color: '#d8f6c3', padding: '6px 10px', borderRadius: '6px',
                      font: '11px "DM Mono", monospace'
                    }}
                  >
                    <option value="turbo">Turbo (50ms / 20 baud)</option>
                    <option value="balanced">Balanced (80ms / 12.5 baud)</option>
                    <option value="safe">Safe (120ms / 8.3 baud)</option>
                  </select>
                </div>

                <div style={{ alignSelf: 'flex-end' }}>
                  <button
                    type="button"
                    className="primary"
                    disabled={simRunning}
                    style={{ margin: 0, minHeight: '34px', padding: '0 14px', fontSize: '11px' }}
                    onClick={runSensorSimulation}
                  >
                    {simRunning ? <><RefreshCw size={13} className="spin-slow" /> Simulating...</> : <><Play size={13} /> Run Simulation</>}
                  </button>
                </div>
              </div>
            </div>

            {/* Offline WAV File Dropzone */}
            <div className="panel" style={{ padding: '18px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '10px' }}>
                <Upload size={16} style={{ color: 'var(--lime)' }} />
                <b style={{ font: '600 14px Manrope, sans-serif' }}>Channel B File Demodulator (Offline WAV)</b>
              </div>
              <p style={{ fontSize: '11px', color: '#8f9f93', margin: '0 0 12px' }}>
                Upload or drop a recorded <code>key.wav</code> file. Decodes directly without needing a microphone.
              </p>
              <div style={{
                border: '1px dashed #34473a', borderRadius: '10px', padding: '18px', textAlign: 'center',
                background: '#090e0c', cursor: 'pointer'
              }}>
                <input type="file" accept=".wav" onChange={handleWavUpload} style={{ display: 'none' }} id="wav-upload" />
                <label htmlFor="wav-upload" style={{ cursor: 'pointer', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '8px' }}>
                  <Download size={22} style={{ color: 'var(--lime)' }} />
                  <span style={{ fontSize: '11px', color: '#d8f6c3' }}>
                    {offlineDecoding ? 'Decoding Audio Frames...' : 'Click to Upload or Drag & Drop key.wav'}
                  </span>
                </label>
              </div>

              {offlineResult && (
                <div style={{
                  marginTop: '12px', padding: '12px', borderRadius: '8px',
                  background: offlineResult.success ? '#15251a' : '#2b1716',
                  border: offlineResult.success ? '1px solid #36593c' : '1px solid #633230',
                  color: offlineResult.success ? '#c8f5b4' : '#ffc3bb',
                  fontSize: '11px'
                }}>
                  {offlineResult.success ? (
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <div>
                        <b>Recovered Code: {offlineResult.code}</b>
                        <small style={{ display: 'block', color: '#82a988' }}>
                          Mode: {offlineResult.profile} · CRC-8: 0x{offlineResult.crc}
                        </small>
                      </div>
                      <button className="secondary" style={{ minHeight: '30px', margin: 0, padding: '0 10px', fontSize: '10px' }}
                        onClick={() => navigator.clipboard.writeText(offlineResult.code)}>
                        <Copy size={12} /> Copy
                      </button>
                    </div>
                  ) : (
                    <span>Error: {offlineResult.error}</span>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Right Column: 6-Metric Telemetry Matrix, 5-Byte Shift Register & Log */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>
            {/* 6-Metric Telemetry Matrix */}
            <div className="panel" style={{ padding: '18px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <BarChart2 size={16} style={{ color: 'var(--lime)' }} />
                  <b style={{ font: '600 14px Manrope, sans-serif' }}>DSP Channel Telemetry Matrix</b>
                </div>
                <span className={`signal-pill ${telemetry.state === 'success' ? 'good' : telemetry.state === 'receiving' ? 'fair' : 'poor'}`}>
                  {telemetry.state === 'success' ? 'VALIDATED' : telemetry.state === 'receiving' ? `RX (${telemetry.progress}%)` : telemetry.hasSignal ? 'CARRIER LOCK' : 'IDLE'}
                </span>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '8px' }}>
                <div style={{ background: '#090f0c', padding: '10px', borderRadius: '8px', border: '1px solid #1a2920' }}>
                  <small style={{ font: '9px "DM Mono", monospace', color: '#768a7c', display: 'block' }}>SNR (DECIBELS)</small>
                  <b style={{ font: '700 15px "DM Mono", monospace', color: telemetry.snrDb >= 6 ? '#b8f078' : '#e5b978' }}>
                    {telemetry.snrDb > 0 ? `+${telemetry.snrDb}` : telemetry.snrDb} dB
                  </b>
                  <div style={{ fontSize: '9px', color: '#55695c' }}>{telemetry.snr}x linear</div>
                </div>

                <div style={{ background: '#090f0c', padding: '10px', borderRadius: '8px', border: '1px solid #1a2920' }}>
                  <small style={{ font: '9px "DM Mono", monospace', color: '#768a7c', display: 'block' }}>NOISE FLOOR</small>
                  <b style={{ font: '700 15px "DM Mono", monospace', color: '#d8f6c3' }}>
                    {(telemetry.noiseFloor * 1000).toFixed(1)} <span style={{ fontSize: '10px', fontWeight: 400 }}>mU</span>
                  </b>
                  <div style={{ fontSize: '9px', color: '#55695c' }}>Dynamic EMA</div>
                </div>

                <div style={{ background: '#090f0c', padding: '10px', borderRadius: '8px', border: '1px solid #1a2920' }}>
                  <small style={{ font: '9px "DM Mono", monospace', color: '#768a7c', display: 'block' }}>AGC GAIN</small>
                  <b style={{ font: '700 15px "DM Mono", monospace', color: '#78c8f0' }}>
                    {(telemetry.agcGain || 1).toFixed(2)}x
                  </b>
                  <div style={{ fontSize: '9px', color: '#55695c' }}>Auto Level</div>
                </div>

                <div style={{ background: '#090f0c', padding: '10px', borderRadius: '8px', border: '1px solid #1a2920' }}>
                  <small style={{ font: '9px "DM Mono", monospace', color: '#768a7c', display: 'block' }}>SFD SYNC MATCH</small>
                  <b style={{ font: '700 15px "DM Mono", monospace', color: telemetry.sfdFound ? '#b8f078' : '#889a8e' }}>
                    {Math.round((telemetry.sfdCorrelation || 0) * 100)}%
                  </b>
                  <div style={{ fontSize: '9px', color: '#55695c' }}>{telemetry.sfdFound ? 'SYNC LOCKED' : 'SEARCHING'}</div>
                </div>

                <div style={{ background: '#090f0c', padding: '10px', borderRadius: '8px', border: '1px solid #1a2920' }}>
                  <small style={{ font: '9px "DM Mono", monospace', color: '#768a7c', display: 'block' }}>CARRIER BAND</small>
                  <b style={{ font: '700 13px "DM Mono", monospace', color: '#b8f078' }}>
                    {telemetry.detectedProfile ? telemetry.detectedProfile.toUpperCase() : freqProfile.toUpperCase()}
                  </b>
                  <div style={{ fontSize: '9px', color: '#55695c' }}>{currentProf.space/1000}k / {currentProf.mark/1000}k</div>
                </div>

                <div style={{ background: '#090f0c', padding: '10px', borderRadius: '8px', border: '1px solid #1a2920' }}>
                  <small style={{ font: '9px "DM Mono", monospace', color: '#768a7c', display: 'block' }}>MODEM SPEED</small>
                  <b style={{ font: '700 13px "DM Mono", monospace', color: '#d8f6c3' }}>
                    {(telemetry.decodedAtSpeed || speed).toUpperCase()}
                  </b>
                  <div style={{ fontSize: '9px', color: '#55695c' }}>
                    {Math.round(1000 / (SPEED_PRESETS[speed]?.symbolMs || 80))} Baud
                  </div>
                </div>
              </div>
            </div>

            {/* Demodulated Shift Register (5-Byte Structured View) */}
            <div className="panel" style={{ padding: '18px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <Zap size={16} style={{ color: 'var(--lime)' }} />
                  <b style={{ font: '600 14px Manrope, sans-serif' }}>Demodulated Bitstream (40 Bits / 5 Bytes)</b>
                </div>
                {telemetry.fecCorrected && (
                  <span style={{
                    fontSize: '10px', fontFamily: '"DM Mono", monospace',
                    background: '#2c1630', color: '#e879f9', padding: '2px 8px', borderRadius: '4px',
                    border: '1px solid #86198f', display: 'flex', alignItems: 'center', gap: '4px'
                  }}>
                    <ShieldCheck size={12} /> 1-BIT FEC REPAIRED BIT #{telemetry.fecBitIndex}
                  </span>
                )}
              </div>

              {/* Progress bar */}
              <div style={{ height: '4px', background: '#122018', borderRadius: '2px', overflow: 'hidden', marginBottom: '14px' }}>
                <div style={{
                  height: '100%', width: `${telemetry.progress || 0}%`,
                  background: telemetry.state === 'success' ? '#b8f078' : '#78c8f0',
                  transition: 'width 0.12s linear'
                }} />
              </div>

              {/* 5 Distinct Byte Cards */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                {[0, 1, 2, 3, 4].map(byteIdx => {
                  const isCrc = byteIdx === 4;
                  const startBit = byteIdx * 8;
                  const endBit = startBit + 8;
                  const byteBits = telemetry.bitsDecoded ? telemetry.bitsDecoded.slice(startBit, endBit) : [];
                  const byteHex = (telemetry.code && !isCrc)
                    ? telemetry.code.slice(byteIdx * 2, byteIdx * 2 + 2)
                    : isCrc
                      ? (telemetry.receivedCrc || '--')
                      : '--';

                  return (
                    <div
                      key={byteIdx}
                      style={{
                        background: '#090e0c', borderRadius: '6px', padding: '8px 10px',
                        border: isCrc ? '1px dashed #6b5329' : '1px solid #1a2920',
                        display: 'grid', gridTemplateColumns: '90px 1fr 60px', gap: '10px', alignItems: 'center'
                      }}
                    >
                      <div>
                        <small style={{ font: '700 9px "DM Mono", monospace', color: isCrc ? '#e5b978' : '#7e9686', display: 'block' }}>
                          {isCrc ? 'BYTE 5: CRC-8' : `BYTE ${byteIdx + 1}: DATA`}
                        </small>
                        <span style={{ font: '800 12px "DM Mono", monospace', color: isCrc ? '#f3cf8a' : '#d8f6c3' }}>
                          0x{byteHex}
                        </span>
                      </div>

                      {/* 8 bits */}
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(8, 1fr)', gap: '4px' }}>
                        {Array.from({ length: 8 }).map((_, bitOffset) => {
                          const globalIdx = startBit + bitOffset;
                          const bit = byteBits[bitOffset];
                          const conf = telemetry.bitConfidences?.[globalIdx] ?? 0;
                          const isFecBit = telemetry.fecCorrected && telemetry.fecBitIndex === globalIdx;

                          return (
                            <div
                              key={bitOffset}
                              style={{
                                textAlign: 'center', padding: '4px 0', borderRadius: '4px',
                                background: isFecBit ? '#3b0764' : bit === undefined ? '#0f1712' : bit === 1 ? '#1c3422' : '#141e19',
                                color: isFecBit ? '#e879f9' : bit === undefined ? '#3e5246' : isCrc ? '#e5b978' : '#b8f078',
                                font: '700 11px "DM Mono", monospace',
                                border: isFecBit ? '1px solid #d946ef' : isCrc ? '1px dashed #594426' : '1px solid #203426',
                                position: 'relative'
                              }}
                              title={`Bit ${globalIdx}: ${bit !== undefined ? bit : 'waiting'} (Confidence: ${Math.round(conf * 100)}%)`}
                            >
                              {bit !== undefined ? bit : '·'}
                              {bit !== undefined && (
                                <div style={{
                                  position: 'absolute', bottom: '1px', left: '2px', right: '2px', height: '2px',
                                  background: conf > 0.7 ? '#b8f078' : conf > 0.4 ? '#e5b978' : '#e55353',
                                  borderRadius: '1px', opacity: 0.8
                                }} />
                              )}
                            </div>
                          );
                        })}
                      </div>

                      <div style={{ textAlign: 'right', font: '9px "DM Mono", monospace', color: '#687e70' }}>
                        Bits {startBit}–{endBit - 1}
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Validated Challenge Token Release */}
              {telemetry.code && (
                <div style={{
                  marginTop: '14px', padding: '14px 16px', background: '#0e1e14',
                  border: '1px solid #365e3e', borderRadius: '10px',
                  display: 'flex', justifyContent: 'space-between', alignItems: 'center'
                }}>
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                      <Check size={14} style={{ color: 'var(--lime)' }} />
                      <small style={{ font: '700 10px "DM Mono", monospace', color: '#b8f078' }}>
                        AUTHENTICATED CHALLENGE KEY RELEASED
                      </small>
                    </div>
                    <p style={{ margin: '4px 0 0', font: '800 24px "DM Mono", monospace', color: 'var(--lime)', letterSpacing: '0.18em' }}>
                      {telemetry.code}
                    </p>
                    <small style={{ font: '9px "DM Mono", monospace', color: '#7a9483' }}>
                      CRC-8 Match: 0x{telemetry.receivedCrc} ✓ {telemetry.fecCorrected ? '(Repaired via 1-bit FEC)' : '(Bit-perfect integrity)'}
                    </small>
                  </div>
                  <button
                    className="secondary"
                    style={{ margin: 0, minHeight: '36px', fontSize: '11px', padding: '0 14px' }}
                    onClick={() => {
                      navigator.clipboard.writeText(telemetry.code);
                      addLog(`Copied key [${telemetry.code}] to clipboard!`, 'success');
                    }}
                  >
                    <Copy size={13} /> Copy Token
                  </button>
                </div>
              )}
            </div>

            {/* Diagnostic Event Log */}
            <div className="panel" style={{ padding: '18px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
                <b style={{ font: '600 13px Manrope, sans-serif' }}>Diagnostic Sensor Log</b>
                <button className="quiet" style={{ padding: '4px 8px', fontSize: '10px' }} onClick={() => setEventLog([])}>Clear</button>
              </div>
              <div style={{ maxHeight: '180px', overflowY: 'auto', background: '#090e0c', padding: '8px', borderRadius: '8px', fontSize: '10px', fontFamily: '"DM Mono", monospace' }}>
                {eventLog.length === 0 ? (
                  <div style={{ color: '#44554b', padding: '4px 0', textAlign: 'center' }}>No log events yet. Start the sensor or run loopback test.</div>
                ) : (
                  eventLog.map((e, idx) => (
                    <div key={idx} style={{ color: e.type === 'success' ? '#b8f078' : e.type === 'error' ? '#ff9e94' : e.type === 'warn' ? '#f5d082' : '#8fa094', padding: '3px 0' }}>
                      <span style={{ color: '#556' }}>[{e.t}]</span> {e.msg}
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: Phase 1 Waveform Laboratory */}
      {tab === 'waveform-lab' && (
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '22px', marginTop: '24px' }}>
          {/* Waveform Oscilloscope & Controls */}
          <div className="panel" style={{ padding: '20px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
              <div>
                <b style={{ font: '600 16px Manrope, sans-serif', display: 'block' }}>Phase 1: Carrier Waveform Laboratory</b>
                <small style={{ color: '#88988e' }}>Time-domain oscilloscope & live synthesis</small>
              </div>
              <button
                type="button"
                className={labPlaying ? 'quiet' : 'primary'}
                style={{ margin: 0, minHeight: '34px', fontSize: '11px', padding: '0 14px' }}
                onClick={toggleLabAudio}
              >
                {labPlaying ? <><Square size={13} /> Mute Tone</> : <><Volume2 size={13} /> Test Tone</>}
              </button>
            </div>

            {/* Waveform Selector */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '8px', marginBottom: '16px' }}>
              {[
                { id: 'sine', label: 'Sine', note: '0.0% THD' },
                { id: 'triangle', label: 'Triangle', note: '12.2% THD' },
                { id: 'square', label: 'Square', note: '41.8% THD' },
                { id: 'sawtooth', label: 'Sawtooth', note: '71.5% THD' },
              ].map(w => (
                <button
                  key={w.id}
                  type="button"
                  className={`speed-btn ${labWave === w.id ? 'active' : ''}`}
                  onClick={() => {
                    setLabWave(w.id);
                    if (labOscRef.current) labOscRef.current.type = w.id;
                  }}
                  style={{ padding: '10px 8px' }}
                >
                  <b>{w.label}</b>
                  <small>{w.note}</small>
                </button>
              ))}
            </div>

            {/* Frequency Slider */}
            <div style={{ marginBottom: '16px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '11px', fontFamily: '"DM Mono", monospace', marginBottom: '6px' }}>
                <span>CARRIER FREQUENCY: <b>{labFreq} Hz</b></span>
                <span style={{ color: '#7a8e80' }}>500 Hz – 2500 Hz</span>
              </div>
              <input
                type="range"
                min="500"
                max="2500"
                step="50"
                value={labFreq}
                onChange={e => {
                  const val = Number(e.target.value);
                  setLabFreq(val);
                  if (labOscRef.current && labAudioCtxRef.current) {
                    labOscRef.current.frequency.setValueAtTime(val, labAudioCtxRef.current.currentTime);
                  }
                }}
                style={{ width: '100%', accentColor: 'var(--lime)' }}
              />
            </div>

            {/* Oscilloscope Canvas */}
            <canvas ref={labCanvasRef} width={500} height={160} style={{ width: '100%', height: '160px', borderRadius: '8px', border: '1px solid #1f3025' }} />

            <div style={{ marginTop: '14px', padding: '12px', background: '#0e1713', borderRadius: '8px', border: '1px solid #233428', fontSize: '11px', lineHeight: '1.6', color: '#9cb5a2' }}>
              <Info size={14} style={{ display: 'inline', marginRight: '6px', color: 'var(--lime)' }} />
              <b>Acoustic Carrier Guidance:</b> Sine waves concentrate 100% of energy at the fundamental frequency. Square and Sawtooth waves introduce odd and even harmonics that cause sideband splatter and acoustic aliasing when transmitted near the Nyquist frequency limit.
            </div>
          </div>

          {/* Fourier Harmonics Spectrum Analysis */}
          <div className="panel" style={{ padding: '20px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
              <div>
                <b style={{ font: '600 16px Manrope, sans-serif', display: 'block' }}>Fourier Harmonic Spectrum</b>
                <small style={{ color: '#88988e' }}>Power distribution across harmonics (H1..H7)</small>
              </div>
              <span className="signal-pill good" style={{ font: '11px "DM Mono", monospace' }}>
                THD: {harmonicsData.thdPercent}%
              </span>
            </div>

            {/* Harmonics Bars */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginBottom: '20px' }}>
              {harmonicsData.harmonics.map(h => (
                <div key={h.h} style={{ fontSize: '11px', fontFamily: '"DM Mono", monospace' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '3px' }}>
                    <span>H{h.h} ({h.freq} Hz): <b>{h.db.toFixed(1)} dB</b></span>
                    <span style={{ color: '#7a8e80' }}>Amp: {(h.amp * 100).toFixed(1)}%</span>
                  </div>
                  <div style={{ height: '7px', background: '#121b16', borderRadius: '4px', overflow: 'hidden' }}>
                    <div style={{
                      height: '100%',
                      width: `${Math.max(2, Math.min(100, (h.db + 60) * 1.66))}%`,
                      background: h.h === 1 ? 'var(--lime)' : '#78c8f0',
                      borderRadius: '4px'
                    }} />
                  </div>
                </div>
              ))}
            </div>

            {/* Comparison Table */}
            <div style={{ border: '1px solid #24352a', borderRadius: '8px', overflow: 'hidden', fontSize: '11px' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left' }}>
                <thead>
                  <tr style={{ background: '#14221a', color: '#b8f078', borderBottom: '1px solid #24352a' }}>
                    <th style={{ padding: '8px 10px' }}>Waveform</th>
                    <th style={{ padding: '8px 10px' }}>THD</th>
                    <th style={{ padding: '8px 10px' }}>Harmonic Roll-off</th>
                    <th style={{ padding: '8px 10px' }}>Verdict</th>
                  </tr>
                </thead>
                <tbody style={{ color: '#c9d8ce' }}>
                  <tr style={{ borderBottom: '1px solid #1a271f' }}>
                    <td style={{ padding: '8px 10px' }}><b>Sine</b></td>
                    <td style={{ padding: '8px 10px' }}>0.0%</td>
                    <td style={{ padding: '8px 10px' }}>None (Pure)</td>
                    <td style={{ padding: '8px 10px', color: 'var(--lime)' }}>★ Optimal Carrier</td>
                  </tr>
                  <tr style={{ borderBottom: '1px solid #1a271f' }}>
                    <td style={{ padding: '8px 10px' }}><b>Triangle</b></td>
                    <td style={{ padding: '8px 10px' }}>12.2%</td>
                    <td style={{ padding: '8px 10px' }}>Odd: 1/n²</td>
                    <td style={{ padding: '8px 10px' }}>Acceptable</td>
                  </tr>
                  <tr style={{ borderBottom: '1px solid #1a271f' }}>
                    <td style={{ padding: '8px 10px' }}><b>Square</b></td>
                    <td style={{ padding: '8px 10px' }}>41.8%</td>
                    <td style={{ padding: '8px 10px' }}>Odd: 1/n</td>
                    <td style={{ padding: '8px 10px', color: '#e5b978' }}>Sideband bleed</td>
                  </tr>
                  <tr>
                    <td style={{ padding: '8px 10px' }}><b>Sawtooth</b></td>
                    <td style={{ padding: '8px 10px' }}>71.5%</td>
                    <td style={{ padding: '8px 10px' }}>All: 1/n</td>
                    <td style={{ padding: '8px 10px', color: '#ff9e94' }}>Severe distortion</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* TAB 3: Phase 2 Audio Modem Test */}
      {tab === 'modem-test' && (
        <div style={{ maxWidth: '800px', margin: '24px auto', display: 'flex', flexDirection: 'column', gap: '20px' }}>
          <div className="panel" style={{ padding: '24px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '16px' }}>
              <Layers size={20} style={{ color: 'var(--lime)' }} />
              <div>
                <b style={{ font: '600 17px Manrope, sans-serif', display: 'block' }}>Phase 2: Audio Modem Testing Harness</b>
                <small style={{ color: '#88988e' }}>Arbitrary byte sequence BFSK modulation & offline loopback verification</small>
              </div>
            </div>

            <div style={{ display: 'flex', gap: '10px', marginBottom: '16px' }}>
              <input
                type="text"
                maxLength={8}
                value={modemCode}
                onChange={e => setModemCode(e.target.value.toUpperCase().replace(/[^0-9A-F]/g, ''))}
                placeholder="Enter 8-hex challenge code"
                style={{ flex: 1, font: '700 16px "DM Mono", monospace', letterSpacing: '0.15em' }}
              />
              <button className="primary" style={{ minWidth: '150px', margin: 0 }} onClick={runModemTest}>
                <Play size={14} /> Run Loopback Test
              </button>
            </div>

            {modemResult && (
              <div style={{
                padding: '16px', borderRadius: '10px',
                background: modemResult.running ? '#131b17' : modemResult.match ? '#142518' : '#2b1716',
                border: modemResult.match ? '1px solid #36593c' : '1px solid #633230',
                fontSize: '12px', lineHeight: '1.7'
              }}>
                {modemResult.running ? (
                  <span>Modulating sequence to 16-bit PCM WAV and running Goertzel detector...</span>
                ) : modemResult.match ? (
                  <div>
                    <b style={{ color: 'var(--lime)', fontSize: '14px', display: 'block', marginBottom: '4px' }}>
                      ✓ 100% BIT RECOVERY VERIFIED
                    </b>
                    <div>Transmitted: <code>{modemResult.inputCode}</code></div>
                    <div>Demodulated: <code>{modemResult.recoveredCode}</code></div>
                    <div>Bit Error Rate (BER): <b>{modemResult.ber}</b> · CRC Checksum: <b>0x{modemResult.crc}</b></div>
                    <div>Carrier Band: <b>{modemResult.profile}</b></div>
                  </div>
                ) : (
                  <div>
                    <b style={{ color: '#ff9e94', fontSize: '14px', display: 'block', marginBottom: '4px' }}>
                      ✗ LOOPBACK DEMODULATION FAILED
                    </b>
                    <span>{modemResult.error || 'Bit mismatch during decode.'}</span>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById('root')).render(<SensorApp />);
