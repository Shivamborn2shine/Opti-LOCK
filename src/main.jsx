import React, { useEffect, useRef, useState, useCallback } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ShieldCheck, LockKeyhole, ScanLine, Send, ArrowRight, Copy, Check, Clock3,
  KeyRound, Mic, AlertTriangle, CircleCheck, X, Eye, RefreshCw, MessageSquareLock,
  Shield, Radio, Sparkles, Waves, Play, Square, Repeat, ExternalLink, Activity, EarOff,
  Download, Upload, Volume2
} from 'lucide-react';
import { configured, callFunction } from './firebase';
import { encryptMessage, decryptMessage } from './crypto';
import {
  encodeSonicSequence, SonicTransmitter, SonicStreamDecoder, playSuccessChime,
  SPEED_PRESETS, FREQ_MARK, FREQ_SPACE, FREQUENCY_PROFILES, generateSonicWavBlob, decodeWavFile,
  simulateLoopbackStream
} from './sonicEngine';
import {
  MorseTransmitter, MorseStreamDecoder, MORSE_PROFILES, MORSE_UNIT_MS, encodeMorseSequence,
  generateMorseWavBlob, decodeMorseWavFile, simulateMorseLoopback
} from './morseEngine';
import './styles.css';

function App() {
  const [mode, setMode] = useState(new URLSearchParams(location.search).get('mode') === 'receive' ? 'receive' : 'send');
  const [message, setMessage] = useState('');
  const [expiry, setExpiry] = useState('60');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [created, setCreated] = useState(null);
  const [receiveId, setReceiveId] = useState(new URLSearchParams(location.search).get('id') || '');
  const [receiverKey, setReceiverKey] = useState(location.hash.slice(1));
  const [scanState, setScanState] = useState('idle'); // 'idle' | 'scanning' | 'done'
  const [scanResult, setScanResult] = useState('');
  const [decrypted, setDecrypted] = useState('');
  const [micError, setMicError] = useState('');
  const [freqProfile, setFreqProfile] = useState('ultrasonic'); // 'ultrasonic' | 'audible'
  const [offlineStatus, setOfflineStatus] = useState('');
  const [txWaveform, setTxWaveform] = useState('sine'); // Transmitter waveform
  const [txVolume, setTxVolume] = useState(75); // Transmitter volume %
  const [loopbackRunning, setLoopbackRunning] = useState(false);
  const [modulation, setModulation] = useState('morse'); // 'morse' (ultrasonic OOK Morse) | 'bfsk'
  const isMorse = modulation === 'morse';
  const bandLabel = (key) => isMorse
    ? (MORSE_PROFILES[key]?.shortLabel || 'Morse')
    : (FREQUENCY_PROFILES[key]?.shortLabel || 'FSK');

  // Sonic Transmitter States
  const [sonicRunning, setSonicRunning] = useState(false);
  const [sonicSymbol, setSonicSymbol] = useState(-1); // -1: idle, 0: space, 1: mark
  const [sonicSpeed, setSonicSpeed] = useState('balanced');
  const [sonicLoop, setSonicLoop] = useState(true);
  const [sonicProgress, setSonicProgress] = useState(0);
  const [sonicCycle, setSonicCycle] = useState(1);

  // Sonic Receiver Real-Time States
  const [rxStatus, setRxStatus] = useState('idle');
  const [rxSignal, setRxSignal] = useState(0);
  const [rxProgress, setRxProgress] = useState(0);
  const [rxTelemetry, setRxTelemetry] = useState(null); // Full telemetry from decoder
  const [showSecurity, setShowSecurity] = useState(false);

  // Wave animation
  const [wavePhase, setWavePhase] = useState(0);
  const waveAnimRef = useRef(null);

  // Demo Mode state
  const [demoMode, setDemoMode] = useState(() => {
    const saved = localStorage.getItem('optilock_demo_mode');
    return saved !== null ? saved === 'true' : true;
  });

  const transmitterRef = useRef(null);
  const morseTxRef = useRef(null);
  const streamRef = useRef(null);
  const audioCtxRef = useRef(null);
  const processorRef = useRef(null);
  const decoderRef = useRef(null);
  const spectrogramCanvasRef = useRef(null);
  const waveformHistoryRef = useRef([]);

  useEffect(() => {
    transmitterRef.current = new SonicTransmitter();
    morseTxRef.current = new MorseTransmitter();
    const syncFromUrl = () => {
      const q = new URLSearchParams(location.search);
      if (q.get('mode')) setMode(q.get('mode'));
      if (q.get('id')) setReceiveId(q.get('id'));
      if (location.hash) setReceiverKey(location.hash.slice(1));
    };
    window.addEventListener('hashchange', syncFromUrl);
    window.addEventListener('popstate', syncFromUrl);
    return () => {
      window.removeEventListener('hashchange', syncFromUrl);
      window.removeEventListener('popstate', syncFromUrl);
      stopMicrophone();
      transmitterRef.current?.dispose();
      morseTxRef.current?.dispose();
    };
  }, []);

  // Wave animation for transmitter viz
  useEffect(() => {
    if (!sonicRunning) {
      if (waveAnimRef.current) cancelAnimationFrame(waveAnimRef.current);
      return;
    }
    let frame = 0;
    const animate = () => {
      frame++;
      setWavePhase(frame * 0.08);
      waveAnimRef.current = requestAnimationFrame(animate);
    };
    animate();
    return () => { if (waveAnimRef.current) cancelAnimationFrame(waveAnimRef.current); };
  }, [sonicRunning]);

  function stopMicrophone() {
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
    setRxStatus('idle');
    setRxProgress(0);
  }

  function clearAlerts() { setError(''); setNotice(''); }

  function handleMessageIdChange(val) {
    if (val.includes('id=') || val.includes('#')) {
      try {
        const url = new URL(val, location.origin);
        const id = url.searchParams.get('id');
        const hash = url.hash.slice(1);
        if (id) setReceiveId(id);
        if (hash) setReceiverKey(hash);
        return;
      } catch {}
    }
    setReceiveId(val);
  }

  async function copyText(value, label) {
    try {
      await navigator.clipboard.writeText(value);
      setNotice(`${label} copied.`);
    } catch {
      setNotice('Clipboard access unavailable. Select and copy the value manually.');
    }
  }

  async function createMessage(e) {
    e?.preventDefault(); clearAlerts(); setCreated(null);
    if (!message.trim()) return setError('Write a message before creating a secure link.');
    if (!demoMode && !configured) return setError('Firebase is not configured yet. Switch to Local Demo Mode or follow README.md.');
    setBusy(true);
    try {
      const encrypted = await encryptMessage(message.trim());
      const result = await callFunction('createMessage', {
        ciphertext: encrypted.ciphertext,
        iv: encrypted.iv,
        expiresInMinutes: Number(expiry)
      }, demoMode);

      const link = `${location.origin}${location.pathname}?mode=receive&id=${result.messageId}#${encrypted.keyFragment}`;
      setCreated({ ...result, ...encrypted, link });
      setMessage('');
      setNotice(demoMode
        ? 'Message encrypted locally and stored in local vault (Demo Mode). Share the receiver link or test in the Receiver tab!'
        : 'Message encrypted locally and stored as ciphertext. Share the complete receiver link, then play the ultrasonic challenge.');
    } catch (e) {
      setError(e.message || 'Could not create secure message.');
    } finally {
      setBusy(false);
    }
  }

  // Ultrasonic FSK Transmitter
  async function runSonic() {
    if (!created?.challengeCode) return;
    if (sonicRunning) {
      transmitterRef.current?.stop();
      morseTxRef.current?.stop();
      setSonicRunning(false);
      setSonicSymbol(-1);
      setSonicProgress(0);
      return;
    }

    try {
      (isMorse ? encodeMorseSequence : encodeSonicSequence)(created.challengeCode);
    } catch (err) {
      setError(err.message);
      return;
    }

    setSonicRunning(true);
    setSonicSymbol(-1);
    setSonicCycle(1);
    setSonicProgress(0);

    try {
      if (isMorse) {
        await morseTxRef.current.transmit(
          created.challengeCode,
          sonicSpeed,
          {
            onProgress: (p) => setSonicProgress(p),
            onSymbol: (sym) => setSonicSymbol(sym),
            onCycleComplete: (c) => setSonicCycle(c)
          },
          sonicLoop,
          freqProfile,
          txVolume / 100
        );
      } else await transmitterRef.current.transmit(
        created.challengeCode,
        sonicSpeed,
        {
          onProgress: (p) => setSonicProgress(p),
          onSymbol: (sym) => setSonicSymbol(sym),
          onCycleComplete: (c) => setSonicCycle(c)
        },
        sonicLoop,
        freqProfile,
        txWaveform,
        txVolume / 100
      );
    } catch (err) {
      console.error('Sonic transmission error:', err);
    }

    setSonicSymbol(-1);
    setSonicRunning(false);
    setSonicProgress(0);
  }

  function downloadKeyAudio() {
    if (!created?.challengeCode) return;
    try {
      const blob = isMorse
        ? generateMorseWavBlob(created.challengeCode, sonicSpeed, freqProfile)
        : generateSonicWavBlob(created.challengeCode, sonicSpeed, freqProfile, txWaveform);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `sonic_key_${created.challengeCode}_${modulation}_${freqProfile}.wav`;
      a.click();
      URL.revokeObjectURL(url);
      setNotice(`Downloaded key.wav (${bandLabel(freqProfile)}). Deliver this out-of-band to receiver.`);
    } catch (e) {
      setError(e.message);
    }
  }

  async function handleOfflineWav(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    setOfflineStatus('Decoding WAV audio frames...');
    clearAlerts();
    try {
      let res = isMorse ? await decodeMorseWavFile(file) : await decodeWavFile(file);
      if (!res.success) {
        const alt = isMorse ? await decodeWavFile(file) : await decodeMorseWavFile(file);
        if (alt.success) res = alt;
      }
      if (res.success && res.code) {
        setOfflineStatus(`Decoded: ${res.code} (${res.profile})`);
        setScanResult(res.code);
        setNotice(`Acoustic key recovered from WAV file: ${res.code}. Verifying & decrypting...`);
        unlockWithCode(res.code);
      } else {
        setOfflineStatus(`Decode error: ${res.error}`);
        setError(res.error || 'Could not find a valid key sequence in this audio file.');
      }
    } catch (err) {
      setOfflineStatus(`File error: ${err.message}`);
      setError(err.message);
    }
  }

  // Real-Time Microphone Receiver
  async function startMicrophone() {
    setMicError(''); setError(''); setScanResult(''); setScanState('scanning');
    waveformHistoryRef.current = [];

    const symbolMs = SPEED_PRESETS[sonicSpeed].symbolMs;
    const prof = FREQUENCY_PROFILES[freqProfile] || FREQUENCY_PROFILES.ultrasonic;
    decoderRef.current = isMorse ? new MorseStreamDecoder({ profileKey: freqProfile, dualProfile: true }) : new SonicStreamDecoder({
      symbolMs,
      freqMark: prof.mark,
      freqSpace: prof.space,
      profileKey: freqProfile,
      multiSpeed: true,
      dualProfile: true
    });

    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error('Microphone access requires HTTPS or localhost in a modern browser.');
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

      // Web Audio Pre-Filter: strip room rumble & low-frequency handling noise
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

      processor.onaudioprocess = (e) => {
        const inputData = e.inputBuffer.getChannelData(0);
        const audioData = new Float32Array(inputData);
        const now = performance.now();

        const res = decoderRef.current.processAudioChunk(audioData, now);

        setRxStatus(res.state);
        setRxSignal(res.signalStrength);
        setRxProgress(res.progress);
        setRxTelemetry(res); // Store full telemetry for UI

        // Waveform history (enhanced with confidence)
        waveformHistoryRef.current.push({
          t: now,
          markMag: res.markMagnitude,
          spaceMag: res.spaceMagnitude,
          signal: res.signalStrength,
          confidence: res.symbolConfidence || 0,
          snrDb: res.snrDb || 0,
          noiseFloor: res.noiseFloor || 0,
          sym: res.currentSymbol,
          morse: res.modulation === 'morse',
          carrierHz: res.freqMarkHz
        });
        if (waveformHistoryRef.current.length > 120) waveformHistoryRef.current.shift();
        drawSpectrogram(waveformHistoryRef.current);

        // SUCCESS!
        if (res.state === 'success' && res.code) {
          playSuccessChime();
          setScanResult(res.code);
          setScanState('done');
          stopMicrophone();
          const speedLabel = res.decodedAtSpeed ? `${res.decodedAtSpeed}ms` : '';
          const fecLabel = res.fecCorrected ? ` | 1-bit FEC corrected (bit #${res.fecBitIndex})` : '';
          if (res.modulation === 'morse') {
            setNotice(`Ultrasonic Morse key verified! Code: ${res.code} | CRC-8 ✓ | Carrier: ${(res.freqMarkHz / 1000).toFixed(1)} kHz | Dot: ${res.unitMs}ms`);
            unlockWithCode(res.code);
            return;
          }
          setNotice(`Acoustic key verified! Code: ${res.code} | CRC-8 ✓${fecLabel} | Confidence: ${res.avgConfidence || '—'}%${speedLabel ? ` | Speed: ${speedLabel}` : ''}`);
          unlockWithCode(res.code);
          return;
        }
      };

      source.connect(filter);
      filter.connect(processor);
      processor.connect(audioCtx.destination);
    } catch (e) {
      setScanState('idle');
      setMicError(e.message || 'Microphone permission failed.');
    }
  }

  // 1-Click Synthetic Acoustic Loopback Self-Test
  async function runSyntheticLoopback() {
    setMicError(''); setError(''); setScanResult(''); setScanState('scanning');
    setLoopbackRunning(true);
    waveformHistoryRef.current = [];

    const targetCode = (created?.challengeCode)
      ? created.challengeCode
      : (scanResult.length === 8 ? scanResult : 'B5E399AA');

    decoderRef.current = isMorse ? new MorseStreamDecoder({ profileKey: freqProfile, dualProfile: true }) : new SonicStreamDecoder({
      symbolMs: SPEED_PRESETS[sonicSpeed].symbolMs,
      profileKey: freqProfile,
      multiSpeed: true,
      dualProfile: true
    });

    setNotice(`Running acoustic loopback self-test on challenge [${targetCode}] (${bandLabel(freqProfile)})...`);

    try {
      await (isMorse ? simulateMorseLoopback : simulateLoopbackStream)(targetCode, sonicSpeed, freqProfile, (audioChunk, t) => {
        if (!decoderRef.current) return;
        const res = decoderRef.current.processAudioChunk(audioChunk, t);
        setRxStatus(res.state);
        setRxSignal(res.signalStrength);
        setRxProgress(res.progress);
        setRxTelemetry(res);

        waveformHistoryRef.current.push({
          t,
          markMag: res.markMagnitude,
          spaceMag: res.spaceMagnitude,
          signal: res.signalStrength,
          confidence: res.symbolConfidence || 0,
          snrDb: res.snrDb || 0,
          noiseFloor: res.noiseFloor || 0,
          sym: res.currentSymbol,
          morse: res.modulation === 'morse',
          carrierHz: res.freqMarkHz
        });
        if (waveformHistoryRef.current.length > 120) waveformHistoryRef.current.shift();
        drawSpectrogram(waveformHistoryRef.current);

        if (res.state === 'success' && res.code) {
          playSuccessChime();
          setScanResult(res.code);
          setScanState('done');
          setLoopbackRunning(false);
          const fecLabel = res.fecCorrected ? ` (1-bit FEC corrected)` : '';
          setNotice(`Acoustic key verified via loopback! Code: ${res.code} | CRC-8 ✓${fecLabel}${res.modulation === 'morse' ? ` | Morse: ${res.morseText}` : ''}`);
          unlockWithCode(res.code);
        }
      });
    } catch (err) {
      setError(`Loopback test error: ${err.message}`);
    } finally {
      setLoopbackRunning(false);
    }
  }

  function drawSpectrogram(samples) {
    const canvas = spectrogramCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const w = canvas.width;
    const h = canvas.height;

    // Dark background with subtle gradient
    const bg = ctx.createLinearGradient(0, 0, 0, h);
    bg.addColorStop(0, '#060a08');
    bg.addColorStop(1, '#030504');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    if (samples.length < 2) return;

    // Grid lines
    ctx.strokeStyle = '#0f1a13';
    ctx.lineWidth = 0.5;
    for (let gy = 0; gy < 5; gy++) {
      const yy = (gy / 4) * h;
      ctx.beginPath();
      ctx.moveTo(0, yy);
      ctx.lineTo(w, yy);
      ctx.stroke();
    }
    for (let gx = 0; gx < 8; gx++) {
      const xx = (gx / 7) * w;
      ctx.beginPath();
      ctx.moveTo(xx, 0);
      ctx.lineTo(xx, h);
      ctx.stroke();
    }

    // Noise floor indicator (subtle red dashed line)
    const latestNF = samples[samples.length - 1].noiseFloor || 0;
    const maxMag = Math.max(0.01, ...samples.map(s => Math.max(s.markMag, s.spaceMag)));
    if (latestNF > 0) {
      const nfY = h - ((latestNF / maxMag) * (h * 0.4) + h * 0.1);
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = '#5a2020';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, Math.min(h - 2, nfY));
      ctx.lineTo(w, Math.min(h - 2, nfY));
      ctx.stroke();
      ctx.setLineDash([]);
    }

    const count = samples.length;

    // Mark frequency (lime green) with glow
    ctx.shadowColor = '#b8f07833';
    ctx.shadowBlur = 4;
    ctx.strokeStyle = '#b8f078';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    for (let i = 0; i < count; i++) {
      const x = (i / (count - 1)) * w;
      const y = h - ((samples[i].markMag / maxMag) * (h * 0.4) + h * 0.1);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // Space frequency (cyan blue) with glow
    ctx.shadowColor = '#78c8f033';
    ctx.strokeStyle = '#78c8f0';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    for (let i = 0; i < count; i++) {
      const x = (i / (count - 1)) * w;
      const y = h - ((samples[i].spaceMag / maxMag) * (h * 0.4) + h * 0.1);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.shadowBlur = 0;

    // Demodulated symbol bar at bottom (mini bit indicator)
    const barH = 4;
    for (let i = 0; i < count; i++) {
      const x = (i / (count - 1)) * w;
      const bw = Math.max(1, w / count);
      if (samples[i].sym === 1) {
        ctx.fillStyle = '#b8f07888';
        ctx.fillRect(x, h - barH, bw, barH);
      } else if (samples[i].sym === 0) {
        ctx.fillStyle = '#78c8f088';
        ctx.fillRect(x, h - barH, bw, barH);
      }
    }

    // Frequency labels
    const prof = FREQUENCY_PROFILES[freqProfile] || FREQUENCY_PROFILES.ultrasonic;
    ctx.font = '8px "DM Mono", monospace';
    ctx.fillStyle = '#b8f07899';
    const last = samples[samples.length - 1];
    if (last?.morse) {
      ctx.fillText(`CARRIER ${(last.carrierHz / 1000).toFixed(1)}k`, 3, 10);
      ctx.fillStyle = '#78c8f099';
      ctx.fillText('NOISE REF', 3, 20);
    } else {
      ctx.fillText(`MARK ${(prof.mark / 1000).toFixed(1)}k`, 3, 10);
      ctx.fillStyle = '#78c8f099';
      ctx.fillText(`SPACE ${(prof.space / 1000).toFixed(1)}k`, 3, 20);
    }
  }

  async function unlockWithCode(codeToUse) {
    clearAlerts(); setDecrypted('');
    const targetCode = (codeToUse || scanResult).trim().toUpperCase();
    if (!receiveId.trim()) return setError('Open the complete receiver link or enter the message ID.');
    if (!receiverKey.trim()) return setError('The key fragment is missing. Open the original complete secure link.');
    if (!targetCode) return setError('Listen for the sender\'s ultrasonic frequency sequence first.');
    if (!demoMode && !configured) return setError('Firebase is not configured yet. Switch to Local Demo Mode or follow README.md.');
    setBusy(true);
    try {
      const encrypted = await callFunction('unlockMessage', {
        messageId: receiveId.trim(),
        challengeCode: targetCode
      }, demoMode);
      const plaintext = await decryptMessage(encrypted, receiverKey.trim());
      setDecrypted(plaintext);
      setNotice('Challenge accepted! CRC-8 verified and message decrypted locally.');
    } catch (e) {
      setError(e.message || 'Could not unlock this message.');
    } finally {
      setBusy(false);
    }
  }

  const isActive = sonicSymbol === 1 || sonicSymbol === 0;

  return (
    <div className="shell">
      <header className="topbar">
        <a className="brand" href="#top" onClick={e => { e.preventDefault(); setMode('send'); }}>
          <span className="brand-mark"><LockKeyhole size={19} /></span>
          <span>SONIC<span className="lime">·</span>LOCK</span>
        </a>
        <div className="top-meta">
          <a
            href="/sensor.html"
            target="_blank"
            rel="noreferrer"
            className="demo-pill"
            style={{ textDecoration: 'none', color: 'var(--lime)', borderColor: '#3b5843', background: '#122218' }}
            title="Open Ultrasonic Sensor & Frequency Analyzer Laboratory"
          >
            <Activity size={12} /> SENSOR LAB
          </a>
          <button
            type="button"
            className={`demo-pill ${demoMode ? '' : 'cloud'}`}
            onClick={() => {
              const next = !demoMode;
              setDemoMode(next);
              localStorage.setItem('optilock_demo_mode', String(next));
            }}
            title="Click to toggle between Local Demo Mode and Firebase Cloud Functions"
          >
            <span className="dot" style={{ background: demoMode ? '#b8f078' : '#e5b978' }} />
            {demoMode ? 'LOCAL DEMO MODE (INSTANT)' : 'FIREBASE CLOUD MODE'}
          </button>
          <i />
          SONICSECURE / T007
        </div>
      </header>

      <main id="top">
        <section className="hero">
          <div className="hero-copy">
            <div className="eyebrow"><span /> PRIVATE BY PRESENCE</div>
            <h1>Some messages<br />deserve <em>another lock.</em></h1>
            <p>Encrypted in your browser. Unlocked after a live ultrasonic frequency challenge — inaudible to humans, verified by microphone. Designed for messages that deserve a deliberate second step.</p>
            <div className="pills">
              <span><ShieldCheck size={14} /> AES-256-GCM</span>
              <span><Waves size={14} /> Ultrasonic FSK + CRC-8</span>
              <span><KeyRound size={14} /> Local Decryption</span>
            </div>
          </div>
          <div className="hero-art">
            <div className="orbit orbit-one" />
            <div className="orbit orbit-two" />
            <div className="phone">
              <div className="speaker" />
              <div className="phone-top"><span>SONIC SESSION</span><span className="dot" /></div>
              <div className="phone-lock">
                <div><LockKeyhole size={32} /></div>
                <span>MESSAGE SEALED</span>
              </div>
              <div className="wave">{Array.from({ length: 19 }, (_, i) => <i key={i} style={{ height: `${7 + (i * 13) % 17}px` }} />)}</div>
              <div className="phone-foot"><span>CHALLENGE READY</span><span>01 / 01</span></div>
            </div>
            <div className="float-card">
              <ShieldCheck size={18} />
              <div><b>Local Encryption</b><small>Zero Plaintext Stored</small></div>
              <CircleCheck size={16} />
            </div>
            <div className="art-caption">A second channel. Zero-error ultrasonic lock.</div>
          </div>
        </section>

        <section className="workspace">
          <div className="workspace-head">
            <div>
              <div className="kicker">SECURE MESSAGE WORKSPACE</div>
              <h2>Choose your side.</h2>
            </div>
            <div className="tabs">
              <button className={mode === 'send' ? 'active' : ''} onClick={() => { setMode('send'); clearAlerts(); }}>
                <Send size={15} /> Sender
              </button>
              <button className={mode === 'receive' ? 'active' : ''} onClick={() => {
                setMode('receive');
                clearAlerts();
                if (created) {
                  if (!receiveId) setReceiveId(created.messageId);
                  if (!receiverKey) setReceiverKey(created.keyFragment);
                }
              }}>
                <ScanLine size={15} /> Receiver
              </button>
            </div>
          </div>

          {demoMode ? (
            <div className="demo-banner">
              <Sparkles size={16} />
              <span><b>Local Demo Mode Active:</b> Ciphertext & one-time challenges are simulated locally. You can test encryption, ultrasonic transmission, microphone scanning, and unlocking immediately without deploying Cloud Functions!</span>
              <button type="button" onClick={() => { setDemoMode(false); localStorage.setItem('optilock_demo_mode', 'false'); }}>Use Cloud</button>
            </div>
          ) : (
            !configured && (
              <div className="setup">
                <AlertTriangle size={18} />
                <div>
                  <b>Firebase setup required</b>
                  <p>Copy <code>.env.example</code> to <code>.env.local</code>, add your Firebase web config, enable Anonymous Authentication, create Firestore, then deploy Cloud Functions.</p>
                </div>
              </div>
            )
          )}

          {error && <div className="alert error"><AlertTriangle size={17} /><span>{error}</span><button onClick={() => setError('')}><X size={15} /></button></div>}
          {notice && <div className="alert success"><CircleCheck size={17} /><span>{notice}</span><button onClick={() => setNotice('')}><X size={15} /></button></div>}

          {mode === 'send' ? (
            <div className="columns">
              {/* Compose Panel */}
              <section className="panel">
                <div className="panel-heading">
                  <div className="panel-icon"><MessageSquareLock size={19} /></div>
                  <div>
                    <h3>Compose a message</h3>
                    <p>Your words are encrypted before upload.</p>
                  </div>
                </div>
                <form onSubmit={createMessage}>
                  <label htmlFor="secret">SECRET MESSAGE <small>PRIVATE INPUT</small></label>
                  <textarea
                    id="secret"
                    rows="6"
                    maxLength="4000"
                    value={message}
                    onChange={e => setMessage(e.target.value)}
                    placeholder="Write something meant only for the right person…"
                  />
                  <div className="field-foot">
                    <span>{message.length}/4000 characters</span>
                    <span><LockKeyhole size={12} /> Encrypted locally</span>
                  </div>
                  <label htmlFor="expiry">MESSAGE EXPIRY</label>
                  <select id="expiry" value={expiry} onChange={e => setExpiry(e.target.value)}>
                    <option value="10">10 minutes</option>
                    <option value="30">30 minutes</option>
                    <option value="60">1 hour</option>
                    <option value="360">6 hours</option>
                    <option value="1440">24 hours</option>
                  </select>
                  <button className="primary" disabled={busy || !message.trim()}>
                    {busy ? <><RefreshCw className="spin" size={16} /> Creating…</> : <><LockKeyhole size={16} /> Encrypt & create challenge <ArrowRight size={16} /></>}
                  </button>
                </form>
                <div className="trust">
                  <Shield size={15} />
                  <span>Firebase receives ciphertext and the IV — never the plaintext or AES key.</span>
                </div>
              </section>

              {/* Sonic Transmitter Panel */}
              <section className="panel challenge-panel">
                <div className="panel-heading">
                  <div className="panel-icon amber"><Radio size={19} /></div>
                  <div>
                    <h3>Ultrasonic challenge</h3>
                    <p>Near-ultrasonic FSK pulse sequence with CRC-8 validation.</p>
                  </div>
                </div>

                {created ? (
                  <>
                    <div className="created">
                      <span className="success-ring"><Check size={22} /></span>
                      <b>Message sealed successfully</b>
                      <small>Reference · {created.messageId.slice(0, 12)}…</small>
                    </div>

                    <div className="share">
                      <div>
                        <small>SECURE RECEIVER LINK</small>
                        <p>{created.link.slice(0, 45)}…</p>
                      </div>
                      <button className="square" onClick={() => copyText(created.link, 'Receiver link')} title="Copy receiver link">
                        <Copy size={16} />
                      </button>
                    </div>

                    <div style={{ display: 'flex', gap: '8px', marginBottom: '12px' }}>
                      <button
                        type="button"
                        className="secondary"
                        style={{ flex: 1, minHeight: '36px', fontSize: '11px', margin: 0 }}
                        onClick={() => {
                          setMode('receive');
                          setReceiveId(created.messageId);
                          setReceiverKey(created.keyFragment);
                          clearAlerts();
                          setNotice('Switched to Receiver tab with message ID and AES key loaded.');
                        }}
                      >
                        <ScanLine size={14} /> Test in Receiver Tab
                      </button>
                      <button
                        type="button"
                        className="secondary"
                        style={{ flex: 1, minHeight: '36px', fontSize: '11px', margin: 0 }}
                        onClick={() => window.open(`/beam.html?code=${created.challengeCode}`, '_blank')}
                        title="Open dedicated ultrasonic projector"
                      >
                        <ExternalLink size={14} /> Fullscreen Beam Page
                      </button>
                    </div>

                    {/* Modulation Selector: Ultrasonic Morse vs BFSK */}
                    <div style={{ display: 'flex', gap: '8px', marginBottom: '8px' }}>
                      {[['morse', '·–· Morse (OOK)'], ['bfsk', '⇅ Binary FSK']].map(([k, lbl]) => (
                        <button
                          key={k}
                          type="button"
                          className={`quiet ${modulation === k ? 'active' : ''}`}
                          style={{
                            flex: 1, padding: '6px', fontSize: '11px',
                            borderColor: modulation === k ? 'var(--lime)' : '#28372e',
                            color: modulation === k ? 'var(--lime)' : '#819086'
                          }}
                          disabled={sonicRunning}
                          onClick={() => setModulation(k)}
                        >
                          {lbl}
                        </button>
                      ))}
                    </div>

                    {/* Frequency Band Selector */}
                    <div style={{ display: 'flex', gap: '8px', marginBottom: '10px' }}>
                      <button
                        type="button"
                        className={`quiet ${freqProfile === 'ultrasonic' ? 'active' : ''}`}
                        style={{
                          flex: 1, padding: '6px', fontSize: '11px',
                          borderColor: freqProfile === 'ultrasonic' ? 'var(--lime)' : '#28372e',
                          color: freqProfile === 'ultrasonic' ? 'var(--lime)' : '#819086'
                        }}
                        onClick={() => setFreqProfile('ultrasonic')}
                      >
                        <EarOff size={13} style={{ display: 'inline', marginRight: '4px' }} />
                        {isMorse ? 'Ultrasonic (18.5 kHz)' : 'Near-Ultrasonic (19.5/20.5 kHz)'}
                      </button>
                      <button
                        type="button"
                        className={`quiet ${freqProfile === 'audible' ? 'active' : ''}`}
                        style={{
                          flex: 1, padding: '6px', fontSize: '11px',
                          borderColor: freqProfile === 'audible' ? 'var(--lime)' : '#28372e',
                          color: freqProfile === 'audible' ? 'var(--lime)' : '#819086'
                        }}
                        onClick={() => setFreqProfile('audible')}
                      >
                        <Volume2 size={13} style={{ display: 'inline', marginRight: '4px' }} />
                        {isMorse ? 'Audible Lab (1.0 kHz)' : 'Audible Lab (1.0/2.0 kHz)'}
                      </button>
                    </div>

                    {/* Speed & Loop Controls */}
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px', fontSize: '11px' }}>
                      <div style={{ display: 'flex', gap: '6px' }}>
                        {['turbo', 'balanced', 'safe'].map(s => (
                          <button
                            key={s}
                            type="button"
                            className={`quiet ${sonicSpeed === s ? 'active' : ''}`}
                            style={{
                              padding: '3px 8px',
                              borderRadius: '4px',
                              border: sonicSpeed === s ? '1px solid var(--lime)' : '1px solid #28372e',
                              color: sonicSpeed === s ? 'var(--lime)' : '#819086'
                            }}
                            onClick={() => setSonicSpeed(s)}
                          >
                            {s.toUpperCase()}{isMorse ? ` · ${MORSE_UNIT_MS[s]}ms dot` : ''}
                          </button>
                        ))}
                      </div>
                      <label style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer', margin: 0 }}>
                        <input type="checkbox" checked={sonicLoop} onChange={e => setSonicLoop(e.target.checked)} />
                        <span>Loop continuously</span>
                      </label>
                    </div>

                    {/* Waveform Selector & Volume Slider */}
                    {isMorse ? (
                      <div style={{ font: '10px "DM Mono", monospace', color: '#718078', marginBottom: '8px', wordBreak: 'break-word' }}>
                        <span style={{ color: '#b8f078' }}>MORSE FRAME:</span> {encodeMorseSequence(created.challengeCode).morseText}
                        <span style={{ color: '#536b56' }}> · ≈{(encodeMorseSequence(created.challengeCode).durationMs(MORSE_UNIT_MS[sonicSpeed]) / 1000).toFixed(1)}s · sine carrier, click-free keying</span>
                      </div>
                    ) : (
                    <div style={{ display: 'flex', gap: '6px', marginBottom: '8px', flexWrap: 'wrap' }}>
                      <span style={{ font: '9px "DM Mono", monospace', color: '#718078', letterSpacing: '.1em', alignSelf: 'center', marginRight: '4px' }}>CARRIER:</span>
                      {['sine', 'square', 'triangle', 'sawtooth'].map(wf => (
                        <button
                          key={wf}
                          type="button"
                          className={`quiet ${txWaveform === wf ? 'active' : ''}`}
                          style={{
                            padding: '3px 7px', fontSize: '10px',
                            borderColor: txWaveform === wf ? 'var(--lime)' : '#28372e',
                            color: txWaveform === wf ? 'var(--lime)' : '#718078'
                          }}
                          onClick={() => setTxWaveform(wf)}
                        >
                          {wf === 'sine' ? '∿' : wf === 'square' ? '⊓' : wf === 'triangle' ? '△' : '⋰'} {wf.charAt(0).toUpperCase() + wf.slice(1)}
                        </button>
                      ))}
                    </div>
                    )}

                    {/* Transmitter Volume Slider */}
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '10px', background: '#0b110e', padding: '6px 10px', borderRadius: '6px', border: '1px solid #1a261f' }}>
                      <span style={{ font: '9px "DM Mono", monospace', color: '#718078', letterSpacing: '.1em' }}>OUTPUT LEVEL:</span>
                      <input
                        type="range"
                        min="20"
                        max="100"
                        value={txVolume}
                        onChange={e => setTxVolume(Number(e.target.value))}
                        style={{ flex: 1, accentColor: 'var(--lime)', height: '4px', cursor: 'pointer' }}
                      />
                      <span style={{ font: '9px "DM Mono", monospace', color: 'var(--lime)', width: '32px', textAlign: 'right' }}>{txVolume}%</span>
                    </div>

                    {/* Sonic Projector & WAV Export Buttons */}
                    <div style={{ display: 'flex', gap: '8px', marginBottom: '12px' }}>
                      <button className="secondary" onClick={runSonic} style={{ flex: 1, margin: 0 }}>
                        {sonicRunning ? <><Square size={16} /> Stop Transmission</> : <><Play size={16} /> Broadcast {bandLabel(freqProfile)}</>}
                      </button>
                      <button
                        type="button"
                        className="quiet"
                        onClick={downloadKeyAudio}
                        style={{ padding: '0 12px', fontSize: '11px', borderColor: '#355338', color: 'var(--lime)' }}
                        title="Export audio key as WAV file (Channel B File Transfer)"
                      >
                        <Download size={14} style={{ marginRight: '4px' }} /> Save key.wav
                      </button>
                    </div>

                    {/* Sonic Visualization Box */}
                    <div
                      className="flash"
                      style={{
                        background: '#080b09',
                        color: '#ffffff',
                        position: 'relative',
                        minHeight: '140px'
                      }}
                    >
                      {!sonicRunning ? (
                        <div>
                          <Waves size={28} />
                          <b>READY TO BROADCAST</b>
                          <small>Receiver: place microphone near this device</small>
                        </div>
                      ) : (
                        <div style={{ width: '100%' }}>
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '10px', marginBottom: '8px' }}>
                            <EarOff size={14} style={{ color: '#78c8f0' }} />
                            <span style={{ font: '700 12px "DM Mono", monospace', color: sonicSymbol === 1 ? '#b8f078' : sonicSymbol === 0 ? '#78c8f0' : '#555' }}>
                              {isMorse
                                ? (sonicSymbol === 1 ? `TONE ${(MORSE_PROFILES[freqProfile]?.carrier || 18500) / 1000}kHz` : 'GAP')
                                : sonicSymbol === 1 ? `MARK ${FREQ_MARK / 1000}kHz` : sonicSymbol === 0 ? `SPACE ${FREQ_SPACE / 1000}kHz` : 'SILENT'}
                            </span>
                            <span style={{ font: '600 11px "DM Mono", monospace', color: '#819086' }}>
                              CYCLE #{sonicCycle}
                            </span>
                          </div>
                          <div className="sonic-wave-bars" style={{ justifyContent: 'center', marginBottom: '8px' }}>
                            {Array.from({ length: 24 }).map((_, i) => {
                              const height = isActive
                                ? 8 + Math.sin(wavePhase + i * 0.45) * 14 + Math.sin(wavePhase * 1.2 + i * 0.8) * 6
                                : 3;
                              return (
                                <div
                                  key={i}
                                  className="wave-bar"
                                  style={{
                                    height: `${Math.max(2, height)}px`,
                                    background: sonicSymbol === 1 ? '#b8f078' : sonicSymbol === 0 ? '#78c8f0' : '#333',
                                    opacity: isActive ? 0.85 : 0.25
                                  }}
                                />
                              );
                            })}
                          </div>
                          <div style={{ font: '600 13px "DM Mono", monospace', color: 'var(--lime)' }}>
                            Progress: {sonicProgress}%
                          </div>
                        </div>
                      )}
                    </div>

                    <div className="challenge-meta">
                      <span><Clock3 size={13} /> Expires {new Date(created.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                      <button onClick={() => copyText(created.challengeCode, 'Test challenge')}>
                        <Copy size={12} /> Challenge: <b>{created.challengeCode}</b>
                      </button>
                    </div>
                    <p className="micro">{isMorse
                      ? 'Ultrasonic Morse: <KA> + 8 code chars + CRC-8 + <AR>, keyed on/off on one inaudible carrier. Place receiver microphone near this device\'s speaker.'
                      : 'CRC-8 protected Manchester FSK protocol. Place receiver microphone near this device\'s speaker.'}</p>
                  </>
                ) : (
                  <div className="empty">
                    <div className="empty-visual">
                      <LockKeyhole size={27} />
                      <div className="wave">{Array.from({ length: 9 }, (_, i) => <i key={i} style={{ height: `${7 + (i * 7) % 15}px` }} />)}</div>
                    </div>
                    <b>Your challenge appears here</b>
                    <p>Encrypt a message first. Sonic-LOCK will generate a near-ultrasonic FSK sequence for the receiver microphone to decode — completely inaudible to humans.</p>
                    <div className="steps">
                      <span><i>01</i> Encrypt</span>
                      <ArrowRight size={12} />
                      <span><i>02</i> Sonic Beam</span>
                      <ArrowRight size={12} />
                      <span><i>03</i> Unlock</span>
                    </div>
                  </div>
                )}
              </section>
            </div>
          ) : (
            <div className="columns">
              {/* Receiver Scanner Panel */}
              <section className="panel">
                <div className="panel-heading">
                  <div className="panel-icon"><Mic size={19} /></div>
                  <div>
                    <h3>Verify & unlock</h3>
                    <p>Real-time ultrasonic microphone decoder with instant CRC-8 verification.</p>
                  </div>
                </div>

                <label htmlFor="message-id">MESSAGE ID <small>URL OR 32-HEX ID</small></label>
                <input
                  id="message-id"
                  value={receiveId}
                  onChange={e => handleMessageIdChange(e.target.value)}
                  placeholder="Filled from secure link or paste full receiver URL"
                />

                <label htmlFor="receiver-key">KEY FRAGMENT <small>{receiverKey ? 'KEY READY' : 'REQUIRED FROM LINK #'}</small></label>
                <input
                  id="receiver-key"
                  value={receiverKey}
                  onChange={e => setReceiverKey(e.target.value)}
                  placeholder="AES-256 key from link hash (loaded automatically)"
                />

                <label>ACOUSTIC MICROPHONE SCANNER <small>{scanState === 'scanning' ? 'ACTIVE' : 'READY'}</small></label>
                <div className="camera live-scanner-box" style={{ height: '170px' }}>
                  {scanState !== 'scanning' ? (
                    <div className="camera-empty">
                      <div className="scan-box">
                        <span /><span /><span /><span />
                        <Waves size={32} />
                      </div>
                      <b>{scanState === 'done' ? 'Frequency sequence captured & verified' : 'Microphone standing by'}</b>
                      <small>Click below to start acoustic listener (auto-detects speed & profile)</small>
                    </div>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', height: '100%', gap: '6px', width: '100%' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                        <Radio size={20} className="spin-slow" style={{ color: rxStatus === 'receiving' ? 'var(--lime)' : rxStatus === 'detecting' ? 'var(--amber)' : '#555' }} />
                        <b style={{ color: '#fff', font: '600 13px Manrope, sans-serif' }}>
                          {rxStatus === 'receiving' ? `RECEIVING ${rxProgress}%` : rxStatus === 'detecting' ? 'SIGNAL DETECTED' : 'LISTENING...'}
                        </b>
                      </div>
                      {/* Live Signal Quality Indicators */}
                      <div style={{ display: 'flex', gap: '12px', font: '9px "DM Mono", monospace', color: '#718078' }}>
                        <span style={{ color: rxTelemetry?.snrDb > 10 ? '#b8f078' : rxTelemetry?.snrDb > 5 ? 'var(--amber)' : '#ff9e94' }}>
                          SNR: {rxTelemetry?.snrDb?.toFixed(1) || '—'} dB
                        </span>
                        <span>CONF: {rxTelemetry?.symbolConfidence || 0}%</span>
                        <span>NF: {((rxTelemetry?.noiseFloor || 0) * 1000).toFixed(1)}</span>
                      </div>
                      {/* Live Morse letters */}
                      {rxTelemetry?.modulation === 'morse' && (
                        <div style={{ width: '92%', maxWidth: '290px', textAlign: 'center' }}>
                          <div style={{ font: '8px "DM Mono", monospace', color: '#536b56', marginBottom: '3px' }}>
                            {rxTelemetry.sfdFound ? '<KA> LOCKED' : 'WAITING FOR <KA>'}{rxTelemetry.unitMs ? ` · DOT ${rxTelemetry.unitMs}ms` : ''}
                          </div>
                          <div style={{ font: '11px "DM Mono", monospace', color: '#b8f078', minHeight: '14px', overflow: 'hidden', whiteSpace: 'nowrap' }}>
                            {rxTelemetry.morseText || (rxTelemetry.morseLetters || []).join(' ') || '·'}
                          </div>
                        </div>
                      )}
                      {/* Decoded Bits Live Stream (5-byte blocks with CRC-8 and FEC highlighting) */}
                      {rxTelemetry?.bitsDecoded && rxTelemetry.bitsDecoded.length > 0 && (
                        <div style={{ width: '92%', maxWidth: '270px' }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', font: '8px "DM Mono", monospace', color: '#536b56', marginBottom: '3px' }}>
                            <span>BITS: {rxTelemetry.bitsDecoded.length}/40</span>
                            {rxTelemetry.fecCorrected && (
                              <span style={{ color: 'var(--amber)', fontWeight: 'bold' }}>
                                FEC: BIT #{rxTelemetry.fecBitIndex} FIXED
                              </span>
                            )}
                            <span>{rxTelemetry.bitsDecoded.length >= 40 ? (rxTelemetry.crcMatch ? 'CRC-8 ✓' : 'CHECKING...') : 'STREAMING'}</span>
                          </div>
                          <div style={{ display: 'flex', gap: '3px', justifyContent: 'center' }}>
                            {[0, 1, 2, 3, 4].map(byteIdx => (
                              <div
                                key={byteIdx}
                                style={{
                                  display: 'flex', gap: '1px', padding: '1px',
                                  borderRadius: '2px',
                                  background: byteIdx === 4 ? '#18241b' : 'transparent',
                                  border: byteIdx === 4 ? '1px dashed #3a5c3e' : 'none'
                                }}
                                title={byteIdx === 4 ? 'CRC-8 Checksum Byte' : `Payload Byte ${byteIdx}`}
                              >
                                {Array.from({ length: 8 }).map((_, bitInByte) => {
                                  const i = byteIdx * 8 + bitInByte;
                                  const hasBit = i < rxTelemetry.bitsDecoded.length;
                                  const bit = hasBit ? rxTelemetry.bitsDecoded[i] : null;
                                  const conf = rxTelemetry.bitConfidences?.[i] || 50;
                                  const isFec = rxTelemetry.fecCorrected && rxTelemetry.fecBitIndex === i;

                                  let color = '#1a2a1e';
                                  if (hasBit) {
                                    if (isFec) color = 'var(--amber)';
                                    else if (bit === 1) color = conf > 70 ? '#b8f078' : conf > 40 ? '#8ac060' : '#5a7848';
                                    else color = conf > 70 ? '#78c8f0' : conf > 40 ? '#5a9ab8' : '#3a6a80';
                                  }

                                  return (
                                    <div
                                      key={i}
                                      title={hasBit ? `Bit ${i} (${byteIdx === 4 ? 'CRC' : `B${byteIdx}`}): ${bit} (${conf}% conf)${isFec ? ' [FEC Fixed]' : ''}` : `Bit ${i} (pending)`}
                                      style={{
                                        width: '4px', height: '11px',
                                        background: color,
                                        borderRadius: '1px',
                                        opacity: hasBit ? (isFec ? 1 : (conf > 50 ? 1 : 0.65)) : 0.3,
                                        boxShadow: isFec ? '0 0 4px var(--amber)' : 'none'
                                      }}
                                    />
                                  );
                                })}
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                      <small style={{ color: '#536b56', font: '9px "DM Mono", monospace' }}>
                        {bandLabel(freqProfile)} · {isMorse ? 'Auto speed recovery' : 'Multi-speed scanning'}
                        {rxTelemetry?.crcFailures > 0 && <span style={{ color: '#ff9e94' }}> · {rxTelemetry.crcFailures} CRC retries</span>}
                      </small>
                    </div>
                  )}
                </div>

                {/* Enhanced Real-time Spectrogram HUD */}
                {scanState === 'scanning' && (
                  <div className="oscilloscope-container">
                    <div className="oscilloscope-head">
                      <span style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
                        <Activity size={12} /> {isMorse ? 'MORSE CARRIER' : 'FSK SPECTRUM'}
                      </span>
                      <span className={`signal-pill ${rxStatus === 'receiving' ? 'good' : rxSignal > (rxTelemetry?.adaptiveThreshold || 0.005) ? 'fair' : 'poor'}`}>
                        {rxStatus === 'receiving'
                          ? `LOCKING ${rxProgress}%`
                          : rxSignal > (rxTelemetry?.adaptiveThreshold || 0.005)
                            ? `SIGNAL (AGC: ${rxTelemetry?.agcGain?.toFixed(0) || '—'}x)`
                            : 'SCANNING'}
                      </span>
                    </div>
                    <canvas ref={spectrogramCanvasRef} width={320} height={56} className="waveform-canvas" />
                    <div className="rx-progress-bar">
                      <div className="rx-progress-fill" style={{ width: `${rxProgress}%` }} />
                    </div>
                    {/* Decode Diagnostics */}
                    {rxTelemetry && (
                      <div style={{ display: 'flex', justifyContent: 'space-between', font: '8px "DM Mono", monospace', color: '#536b56', marginTop: '5px' }}>
                        <span>Scans: {rxTelemetry.decodeAttempts || 0}</span>
                        <span style={{ color: rxTelemetry.sfdFound ? 'var(--lime)' : '#536b56' }}>
                          {isMorse ? 'KA' : 'SFD'}: {rxTelemetry.sfdFound ? `${Math.round((rxTelemetry.sfdCorrelation || 0.95) * 100)}%` : '—'}
                        </span>
                        <span>Band: {rxTelemetry.detectedProfile === 'ultrasonic' ? (isMorse ? '18.5k' : '19.5k') : '1.0k'}</span>
                        <span style={{ color: rxTelemetry.fecCorrected ? 'var(--amber)' : rxTelemetry.crcMatch ? 'var(--lime)' : '#536b56' }}>
                          {rxTelemetry.fecCorrected ? 'FEC FIXED' : rxTelemetry.crcMatch ? 'CRC-8 ✓' : rxTelemetry.crcFailures > 0 ? `${rxTelemetry.crcFailures} retry` : '—'}
                        </span>
                        {rxTelemetry.decodedAtSpeed && (
                          <span style={{ color: 'var(--amber)' }}>Speed: {rxTelemetry.decodedAtSpeed}ms</span>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {/* Modulation Selector for Receiver */}
                <div style={{ display: 'flex', gap: '8px', margin: '10px 0 0' }}>
                  {[['morse', '·–· Morse'], ['bfsk', '⇅ BFSK']].map(([k, lbl]) => (
                    <button
                      key={k}
                      type="button"
                      className={`quiet ${modulation === k ? 'active' : ''}`}
                      style={{
                        flex: 1, padding: '4px', fontSize: '10px',
                        borderColor: modulation === k ? 'var(--lime)' : '#28372e',
                        color: modulation === k ? 'var(--lime)' : '#819086'
                      }}
                      disabled={scanState === 'scanning'}
                      onClick={() => setModulation(k)}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>

                {/* Frequency Band Selector for Receiver */}
                <div style={{ display: 'flex', gap: '8px', margin: '8px 0 8px' }}>
                  <button
                    type="button"
                    className={`quiet ${freqProfile === 'ultrasonic' ? 'active' : ''}`}
                    style={{
                      flex: 1, padding: '4px', fontSize: '10px',
                      borderColor: freqProfile === 'ultrasonic' ? 'var(--lime)' : '#28372e',
                      color: freqProfile === 'ultrasonic' ? 'var(--lime)' : '#819086'
                    }}
                    onClick={() => setFreqProfile('ultrasonic')}
                  >
                    <EarOff size={11} style={{ marginRight: '4px' }} /> Near-Ultrasonic
                  </button>
                  <button
                    type="button"
                    className={`quiet ${freqProfile === 'audible' ? 'active' : ''}`}
                    style={{
                      flex: 1, padding: '4px', fontSize: '10px',
                      borderColor: freqProfile === 'audible' ? 'var(--lime)' : '#28372e',
                      color: freqProfile === 'audible' ? 'var(--lime)' : '#819086'
                    }}
                    onClick={() => setFreqProfile('audible')}
                  >
                    <Volume2 size={11} style={{ marginRight: '4px' }} /> Audible Lab
                  </button>
                </div>

                <div className="camera-actions" style={{ display: 'flex', gap: '8px' }}>
                  {scanState !== 'scanning' ? (
                    <>
                      <button className="secondary" onClick={startMicrophone} style={{ flex: 2, margin: 0 }}>
                        <Mic size={15} /> Listen with Mic
                      </button>
                      <button
                        type="button"
                        className="quiet"
                        onClick={runSyntheticLoopback}
                        disabled={loopbackRunning}
                        style={{
                          flex: 1.2, margin: 0, padding: '0 8px', fontSize: '11px',
                          borderColor: '#355338', color: 'var(--lime)', display: 'flex',
                          alignItems: 'center', justifyContent: 'center', gap: '5px'
                        }}
                        title="Simulate acoustic transmission internally for instant zero-hardware testing"
                      >
                        <Repeat size={13} className={loopbackRunning ? 'spin' : ''} />
                        <span>Loopback Test</span>
                      </button>
                      <label className="quiet" style={{
                        flex: 1, margin: 0, cursor: 'pointer', display: 'flex',
                        alignItems: 'center', justifyContent: 'center', gap: '5px',
                        borderColor: '#355338', color: 'var(--lime)'
                      }}>
                        <Upload size={13} />
                        <span>WAV</span>
                        <input type="file" accept=".wav" onChange={handleOfflineWav} style={{ display: 'none' }} />
                      </label>
                    </>
                  ) : (
                    <>
                      <button className="secondary" onClick={() => unlockWithCode(scanResult)}>
                        <ScanLine size={15} /> Manual Decode Check
                      </button>
                      <button className="quiet" onClick={() => { stopMicrophone(); setScanState('idle'); setLoopbackRunning(false); }}>
                        Stop
                      </button>
                    </>
                  )}
                </div>
                {offlineStatus && <p style={{ font: '10px "DM Mono", monospace', color: 'var(--lime)', margin: '6px 0 0' }}>{offlineStatus}</p>}

                {micError && <p className="inline-error">{micError}</p>}

                <label htmlFor="challenge-code">DECODED CHALLENGE <small>8 HEX CHARACTERS · CRC-8 VERIFIED</small></label>
                <input
                  id="challenge-code"
                  value={scanResult}
                  maxLength={8}
                  onChange={e => setScanResult(e.target.value.toUpperCase())}
                  placeholder="Automatically decoded upon CRC-8 match"
                />
                <p className="micro">Microphone auto-triggers unlock on valid acoustic frame + CRC-8 match. Multi-speed scanning (50/80/120ms) with AGC noise adaptation and auto-retry on CRC failures.</p>

                <button className="primary" onClick={() => unlockWithCode()} disabled={busy}>
                  {busy ? <><RefreshCw className="spin" size={16} /> Verifying…</> : <><LockKeyhole size={16} /> Verify & decrypt <ArrowRight size={16} /></>}
                </button>
              </section>

              {/* Message Vault Panel */}
              <section className="panel vault">
                <div className="panel-heading">
                  <div className="panel-icon"><Eye size={19} /></div>
                  <div>
                    <h3>Message vault</h3>
                    <p>Plaintext appears only after verification.</p>
                  </div>
                </div>

                {decrypted ? (
                  <div className="decrypted">
                    <div><CircleCheck size={15} /> VERIFIED & DECRYPTED</div>
                    <p>{decrypted}</p>
                    <button className="quiet" onClick={() => { setDecrypted(''); setScanResult(''); }}>
                      Clear from screen
                    </button>
                  </div>
                ) : (
                  <div className="vault-empty">
                    <div className="vault-lock"><LockKeyhole size={32} /></div>
                    <b>Nothing revealed yet</b>
                    <p>After a valid ultrasonic challenge, the ciphertext will be returned and decrypted in this browser.</p>
                    <div className="vault-check">
                      <span><Check size={13} /> CRC-8 checksum verification</span>
                      <span><Check size={13} /> AES-GCM integrity check</span>
                      <span><Check size={13} /> Local zero-knowledge decryption</span>
                    </div>
                  </div>
                )}

                <div className="security-note">
                  <KeyRound size={17} />
                  <div>
                    <b>About the secret link</b>
                    <p>The AES key lives after <code>#</code> in the link. Browsers do not send the fragment in the HTTP request, keeping the key strictly on the client side.</p>
                    <button onClick={() => setShowSecurity(!showSecurity)}>
                      {showSecurity ? 'Hide security details' : 'View security details'} <ArrowRight size={12} />
                    </button>
                    {showSecurity && (
                      <p className="expanded">This prototype uses AES-256-GCM encryption with near-ultrasonic FSK challenges and CRC-8 hardware verification for fast, 0-error physical proximity gating. The frequencies ({FREQ_MARK / 1000}–{FREQ_SPACE / 1000} kHz) are above human hearing range.</p>
                    )}
                  </div>
                </div>
              </section>
            </div>
          )}
        </section>

        <section className="bottom">
          <div>
            <div className="kicker">BUILT FOR INTENTIONAL SHARING</div>
            <h2>One message. One challenge. One unlock.</h2>
            <p>Sonic-LOCK adds a live zero-error ultrasonic verification step to encrypted messaging.</p>
          </div>
          <div className="bottom-pills">
            <span><ShieldCheck size={15} /> AES-GCM</span>
            <span><Clock3 size={15} /> Expiring messages</span>
            <span><Waves size={15} /> Ultrasonic FSK CRC-8</span>
          </div>
        </section>
      </main>

      <footer>
        <span>© 2026 SONIC-LOCK · SONICSECURE</span>
        <span>PROTOTYPE 0.3 · ULTRASONIC FREQUENCY ENGINE</span>
        <span><span className="dot" /> NO THIRD-PARTY ENCRYPTION SERVICE</span>
      </footer>
    </div>
  );
}

createRoot(document.getElementById('root')).render(<App />);
