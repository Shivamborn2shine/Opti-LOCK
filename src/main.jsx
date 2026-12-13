import React, { useEffect, useRef, useState, useCallback } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ShieldCheck, LockKeyhole, ScanLine, Send, ArrowRight, Copy, Check, Clock3,
  KeyRound, Mic, AlertTriangle, CircleCheck, X, Eye, RefreshCw, MessageSquareLock,
  Shield, Radio, Sparkles, Waves, Play, Square, Repeat, ExternalLink, Activity, EarOff,
  Download, Upload, Volume2, Users, PhoneCall, FileAudio, Share2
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
import LiveLink from './LiveLink';
import { makeUnlockSoundFile, shareOrDownload } from './soundFile';
import './styles.css';

// How the sender delivers the unlock sound. Chooses the frequency automatically.
const DELIVERY_OPTIONS = [
  { key: 'nearby', icon: Users, title: 'Next to me', sub: 'Silent sound', profile: 'ultrasonic',
    tip: 'Hold both devices close (under 1 m) in a quiet place. Nobody hears anything. If it does not unlock in ~30 s, choose "On a call" to use the audible sound instead.' },
  { key: 'call', icon: PhoneCall, title: 'On a call', sub: 'Soft beeps', profile: 'audible',
    tip: 'Phone and video calls cut out silent frequencies, so soft beeps are used. Turn off noise cancellation in your call app if you can, and put the call on speaker.' },
  { key: 'recording', icon: FileAudio, title: 'Send a recording', sub: 'Voice note', profile: 'audible',
    tip: 'Tap "Share sound file" to send a small MP3 through WhatsApp, Telegram, email…, or record a voice note while the sound plays. The receiver uploads it or plays it near their mic.' }
];

function App() {
  const [mode, setMode] = useState(() => {
    const m = new URLSearchParams(location.search).get('mode');
    return m === 'receive' || m === 'link' ? m : 'send';
  });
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
  const [delivery, setDelivery] = useState('nearby'); // 'nearby' | 'call' | 'recording'
  const [showCode, setShowCode] = useState(false);
  function chooseDelivery(key) {
    setDelivery(key);
    setFreqProfile(DELIVERY_OPTIONS.find(o => o.key === key)?.profile || 'ultrasonic');
  }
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
    if (!demoMode && !configured) return setError('Cloud mode is not set up on this site yet (Firebase settings missing). Use Demo mode, or see HANDBOOK.md section 9.');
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
      setNotice('Message locked. Now do steps 2 and 3 on the right.');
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

  // Share the unlock sound as a small MP3 (works on WhatsApp, Telegram, email…)
  async function shareKeyAudio() {
    if (!created?.challengeCode) return;
    try {
      const file = makeUnlockSoundFile(created.challengeCode, sonicSpeed);
      const how = await shareOrDownload(file);
      if (how === 'shared') setNotice('Unlock sound shared. Send it separately from the link (e.g. a different app).');
      if (how === 'downloaded') setNotice(`unlock-sound.mp3 downloaded (${Math.round(file.size / 1024)} KB). Send it to the receiver in any app — separately from the link.`);
    } catch (e) {
      setError(e.message);
    }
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
      setNotice('Sound file downloaded. Send it to the receiver separately from the link (e.g. a different app).');
    } catch (e) {
      setError(e.message);
    }
  }

  async function handleOfflineWav(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    setOfflineStatus('Checking the recording…');
    clearAlerts();
    try {
      let res = isMorse ? await decodeMorseWavFile(file) : await decodeWavFile(file);
      if (!res.success) {
        const alt = isMorse ? await decodeWavFile(file) : await decodeMorseWavFile(file);
        if (alt.success) res = alt;
      }
      if (res.success && res.code) {
        setOfflineStatus('');
        setScanResult(res.code);
        setNotice('Unlock sound found in the recording. Opening your message…');
        unlockWithCode(res.code);
      } else {
        setOfflineStatus('');
        setError('No unlock sound found in that recording. Ask the sender to record it again closer to the speaker, using "On a call / Send a recording" (soft beeps).');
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
      if (freqProfile === 'ultrasonic' && !isMorse) {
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
            setNotice('Unlock sound recognised. Opening your message…');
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
      setMicError(/denied|permission|NotAllowed/i.test(e.message || e.name || '')
        ? 'Microphone access was blocked. Allow the microphone in your browser\'s address bar, then press Start listening again.'
        : (e.message || 'Could not start the microphone.'));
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
    if (!receiveId.trim()) return setError('Paste the secure link you received first (step 1).');
    if (!receiverKey.trim()) return setError('The link is incomplete — the part after # is missing. Ask the sender to copy the whole link again.');
    if (!targetCode) return setError('Start listening and ask the sender to play the unlock sound.');
    if (!demoMode && !configured) return setError('Cloud mode is not set up on this site yet (Firebase settings missing). Use Demo mode, or see HANDBOOK.md section 9.');
    setBusy(true);
    try {
      const encrypted = await callFunction('unlockMessage', {
        messageId: receiveId.trim(),
        challengeCode: targetCode
      }, demoMode);
      const plaintext = await decryptMessage(encrypted, receiverKey.trim());
      setDecrypted(plaintext);
      setNotice('Unlocked! Your message is now shown in the message panel. It opens only once — read it before you leave.');
    } catch (e) {
      setError(e.message || 'Could not unlock this message.');
    } finally {
      setBusy(false);
    }
  }

  const isActive = sonicSymbol === 1 || sonicSymbol === 0;
  const linkLoaded = !!(receiveId.trim() && receiverKey.trim());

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
            <p>Lock a message in your browser and share the link. It opens only after the receiver's microphone hears your unlock sound — a Morse code played on a frequency humans can't hear.</p>
            <div className="pills">
              <span><ShieldCheck size={14} /> AES-256-GCM</span>
              <span><Waves size={14} /> Ultrasonic Morse + CRC-8</span>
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
              <h2>{mode === 'send' ? 'Send a locked message' : mode === 'receive' ? 'Open a locked message' : 'Pair nearby devices'}</h2>
            </div>
            <div className="tabs">
              <button className={mode === 'send' ? 'active' : ''} onClick={() => { setMode('send'); clearAlerts(); }}>
                <Send size={15} /> I'm sending
              </button>
              <button className={mode === 'receive' ? 'active' : ''} onClick={() => {
                setMode('receive');
                clearAlerts();
                if (created) {
                  if (!receiveId) setReceiveId(created.messageId);
                  if (!receiverKey) setReceiverKey(created.keyFragment);
                }
              }}>
                <ScanLine size={15} /> I'm receiving
              </button>
              <button className={mode === 'link' ? 'active' : ''} onClick={() => { setMode('link'); clearAlerts(); }}>
                <Radio size={15} /> Pair nearby
              </button>
            </div>
          </div>

          {mode === 'link' ? null : demoMode ? (
            <div className="demo-banner">
              <Sparkles size={16} />
              <span><b>Demo mode:</b> messages are stored only in this browser, so sender and receiver must use this same browser. To send to another device, switch to Cloud.</span>
              <button type="button" onClick={() => { setDemoMode(false); localStorage.setItem('optilock_demo_mode', 'false'); }}>Use Cloud</button>
            </div>
          ) : (
            !configured && (
              <div className="setup">
                <AlertTriangle size={18} />
                <div>
                  <b>Cloud mode not set up on this site</b>
                  <p>This build has no Firebase settings. On Vercel: add the six <code>VITE_FIREBASE_*</code> variables and <code>FIREBASE_SERVICE_ACCOUNT</code>, then redeploy. Locally: copy <code>.env.example</code> to <code>.env.local</code>. Until then, use Demo mode (top right).</p>
                </div>
              </div>
            )
          )}

          {error && <div className="alert error"><AlertTriangle size={17} /><span>{error}</span><button onClick={() => setError('')}><X size={15} /></button></div>}
          {notice && <div className="alert success"><CircleCheck size={17} /><span>{notice}</span><button onClick={() => setNotice('')}><X size={15} /></button></div>}

          {mode === 'link' ? <LiveLink /> : mode === 'send' ? (
            <div className="columns">
              {/* Compose Panel */}
              <section className="panel">
                <div className="panel-heading">
                  <div className="panel-icon"><MessageSquareLock size={19} /></div>
                  <div>
                    <h3><span className="step-num">1</span> Write & lock your message</h3>
                    <p>It is encrypted on this device before anything is uploaded.</p>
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
                  <label htmlFor="expiry">DELETE IF NOT OPENED WITHIN</label>
                  <select id="expiry" value={expiry} onChange={e => setExpiry(e.target.value)}>
                    <option value="10">10 minutes</option>
                    <option value="30">30 minutes</option>
                    <option value="60">1 hour</option>
                    <option value="360">6 hours</option>
                    <option value="1440">24 hours</option>
                  </select>
                  <button className="primary" disabled={busy || !message.trim()}>
                    {busy ? <><RefreshCw className="spin" size={16} /> Creating…</> : <><LockKeyhole size={16} /> Lock message <ArrowRight size={16} /></>}
                  </button>
                </form>
                <div className="trust">
                  <Shield size={15} />
                  <span>The server only ever stores scrambled (encrypted) text. The key travels inside your link and never reaches the server.</span>
                </div>
              </section>

              {/* Step 2 + 3: Share link, play unlock sound */}
              <section className="panel challenge-panel">
                <div className="panel-heading">
                  <div className="panel-icon amber"><Radio size={19} /></div>
                  <div>
                    <h3>Share & unlock</h3>
                    <p>The link alone can't open the message — the receiver also has to hear the sound.</p>
                  </div>
                </div>

                {created ? (
                  <>
                    <div className="guide-step">
                      <div className="guide-title"><span className="step-num">2</span> Send this link to the receiver</div>
                      <p className="hint">Use any chat app (WhatsApp, email, SMS). It is useless without step 3.</p>
                      <div className="link-row">
                        <code>{created.link}</code>
                        <button type="button" className="secondary" onClick={() => copyText(created.link, 'Secure link')}>
                          <Copy size={14} /> Copy link
                        </button>
                      </div>
                      <p className="hint"><Clock3 size={11} /> Expires at {new Date(created.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · can be unlocked only once</p>
                    </div>

                    <div className="guide-step">
                      <div className="guide-title"><span className="step-num">3</span> Where is the receiver?</div>
                      <div className="choice-grid">
                        {DELIVERY_OPTIONS.map(opt => (
                          <button
                            key={opt.key}
                            type="button"
                            className={`choice ${delivery === opt.key ? 'active' : ''}`}
                            disabled={sonicRunning}
                            onClick={() => chooseDelivery(opt.key)}
                          >
                            <opt.icon size={18} />
                            <b>{opt.title}</b>
                            <small>{opt.sub}</small>
                          </button>
                        ))}
                      </div>
                      <p className="hint tip">{DELIVERY_OPTIONS.find(o => o.key === delivery)?.tip}</p>

                      <button className="primary" onClick={runSonic} style={{ marginTop: '12px' }}>
                        {sonicRunning ? <><Square size={16} /> Stop sound</> : <><Play size={16} /> Play unlock sound</>}
                      </button>
                      {delivery === 'recording' && (
                        <button type="button" className="secondary" onClick={isMorse ? shareKeyAudio : downloadKeyAudio} style={{ marginTop: '8px' }}>
                          {isMorse ? <><Share2 size={15} /> Share sound file (MP3)</> : <><Download size={15} /> Download sound file (WAV)</>}
                        </button>
                      )}
                    </div>

                    {/* Live transmit status */}
                    <div className="flash" style={{ background: '#080b09', color: '#fff', position: 'relative', minHeight: '110px' }}>
                      {!sonicRunning ? (
                        <div>
                          <Waves size={24} />
                          <b>READY</b>
                          <small>{delivery === 'nearby' ? 'You will hear nothing — that is normal.' : 'You will hear soft beeps.'}</small>
                        </div>
                      ) : (
                        <div style={{ width: '100%' }}>
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '10px', marginBottom: '8px' }}>
                            <span style={{ font: '700 12px "DM Mono", monospace', color: isActive ? '#b8f078' : '#555' }}>
                              {isMorse
                                ? (sonicSymbol === 1 ? `TONE ${(MORSE_PROFILES[freqProfile]?.carrier || 18500) / 1000} kHz` : 'GAP')
                                : sonicSymbol === 1 ? `MARK ${FREQ_MARK / 1000}kHz` : sonicSymbol === 0 ? `SPACE ${FREQ_SPACE / 1000}kHz` : 'SILENT'}
                            </span>
                            <span style={{ font: '600 11px "DM Mono", monospace', color: '#819086' }}>
                              {sonicLoop ? `REPEAT #${sonicCycle}` : ''}
                            </span>
                          </div>
                          <div className="sonic-wave-bars" style={{ justifyContent: 'center', marginBottom: '8px' }}>
                            {Array.from({ length: 24 }).map((_, i) => {
                              const height = isActive ? 8 + Math.sin(wavePhase + i * 0.45) * 14 + Math.sin(wavePhase * 1.2 + i * 0.8) * 6 : 3;
                              return (
                                <div key={i} className="wave-bar" style={{
                                  height: `${Math.max(2, height)}px`,
                                  background: sonicSymbol === 1 ? '#b8f078' : sonicSymbol === 0 ? '#78c8f0' : '#333',
                                  opacity: isActive ? 0.85 : 0.25
                                }} />
                              );
                            })}
                          </div>
                          <div style={{ font: '600 12px "DM Mono", monospace', color: 'var(--lime)' }}>
                            {sonicProgress}% · keep playing until the receiver sees "Unlocked"
                          </div>
                        </div>
                      )}
                    </div>

                    {/* Advanced (collapsed) */}
                    <details className="advanced">
                      <summary>Advanced settings</summary>
                      <div className="advanced-body">
                        <div className="adv-row">
                          <span>Signal type</span>
                          <div className="seg">
                            {[['morse', 'Morse'], ['bfsk', 'Binary FSK']].map(([k, lbl]) => (
                              <button key={k} type="button" className={modulation === k ? 'active' : ''} disabled={sonicRunning} onClick={() => setModulation(k)}>{lbl}</button>
                            ))}
                          </div>
                        </div>
                        <div className="adv-row">
                          <span>Frequency</span>
                          <div className="seg">
                            <button type="button" className={freqProfile === 'ultrasonic' ? 'active' : ''} disabled={sonicRunning} onClick={() => setFreqProfile('ultrasonic')}>
                              {isMorse ? 'Silent 18.5 kHz' : 'Silent 19.5/20.5 kHz'}
                            </button>
                            <button type="button" className={freqProfile === 'audible' ? 'active' : ''} disabled={sonicRunning} onClick={() => setFreqProfile('audible')}>
                              {isMorse ? 'Audible 1 kHz' : 'Audible 1/2 kHz'}
                            </button>
                          </div>
                        </div>
                        <div className="adv-row">
                          <span>Speed</span>
                          <div className="seg">
                            {['turbo', 'balanced', 'safe'].map(s => (
                              <button key={s} type="button" className={sonicSpeed === s ? 'active' : ''} disabled={sonicRunning} onClick={() => setSonicSpeed(s)}>
                                {s === 'turbo' ? 'Fast' : s === 'balanced' ? 'Normal' : 'Slow & sure'}
                              </button>
                            ))}
                          </div>
                        </div>
                        <div className="adv-row">
                          <span>Volume</span>
                          <input type="range" min="20" max="100" value={txVolume} onChange={e => setTxVolume(Number(e.target.value))} style={{ flex: 1, accentColor: 'var(--lime)' }} />
                          <span style={{ width: '36px', textAlign: 'right' }}>{txVolume}%</span>
                        </div>
                        <label className="adv-check">
                          <input type="checkbox" checked={sonicLoop} onChange={e => setSonicLoop(e.target.checked)} /> Repeat sound until stopped
                        </label>
                        {!isMorse && (
                          <div className="adv-row">
                            <span>Waveform</span>
                            <div className="seg">
                              {['sine', 'square', 'triangle', 'sawtooth'].map(wf => (
                                <button key={wf} type="button" className={txWaveform === wf ? 'active' : ''} onClick={() => setTxWaveform(wf)}>{wf}</button>
                              ))}
                            </div>
                          </div>
                        )}
                        {isMorse && (
                          <p className="hint mono">Morse frame: {encodeMorseSequence(created.challengeCode).morseText} · ≈{(encodeMorseSequence(created.challengeCode).durationMs(MORSE_UNIT_MS[sonicSpeed]) / 1000).toFixed(0)}s</p>
                        )}
                        <div className="adv-row">
                          <button type="button" className="quiet" onClick={() => setShowCode(v => !v)}>
                            <Eye size={13} /> {showCode ? `Code: ${created.challengeCode}` : 'Show unlock code (testing only)'}
                          </button>
                          <button type="button" className="quiet" onClick={() => window.open(`/beam.html?code=${created.challengeCode}`, '_blank')}>
                            <ExternalLink size={13} /> Fullscreen beam page
                          </button>
                          <button type="button" className="quiet" onClick={() => {
                            setMode('receive'); setReceiveId(created.messageId); setReceiverKey(created.keyFragment); clearAlerts();
                          }}>
                            <ScanLine size={13} /> Test as receiver here
                          </button>
                        </div>
                      </div>
                    </details>
                  </>
                ) : (
                  <div className="empty">
                    <div className="empty-visual">
                      <LockKeyhole size={27} />
                      <div className="wave">{Array.from({ length: 9 }, (_, i) => <i key={i} style={{ height: `${7 + (i * 7) % 15}px` }} />)}</div>
                    </div>
                    <b>Start with step 1</b>
                    <p>Write your message and press <b>Lock message</b>. You'll then get a link to share and an unlock sound to play.</p>
                    <div className="steps">
                      <span><i>01</i> Write & lock</span>
                      <ArrowRight size={12} />
                      <span><i>02</i> Share link</span>
                      <ArrowRight size={12} />
                      <span><i>03</i> Play sound</span>
                    </div>
                  </div>
                )}
              </section>
            </div>
          ) : (
            <div className="columns">
              {/* Receiver: guided steps */}
              <section className="panel">
                <div className="panel-heading">
                  <div className="panel-icon"><Mic size={19} /></div>
                  <div>
                    <h3>Unlock a message</h3>
                    <p>Two steps: open the link, then let your mic hear the sender's sound.</p>
                  </div>
                </div>

                {/* Step 1: link */}
                <div className="guide-step">
                  <div className="guide-title">
                    <span className="step-num">{linkLoaded ? <Check size={11} /> : '1'}</span>
                    {linkLoaded ? 'Secure link loaded' : 'Paste the secure link you received'}
                  </div>
                  {linkLoaded ? (
                    <p className="hint">Message {receiveId.slice(0, 10)}… is ready. <button type="button" className="link-btn" onClick={() => { setReceiveId(''); setReceiverKey(''); }}>Use a different link</button></p>
                  ) : (
                    <input
                      id="secure-link"
                      onChange={e => handleMessageIdChange(e.target.value.trim())}
                      placeholder="https://…?mode=receive&id=…#…"
                    />
                  )}
                </div>

                {/* Step 2: listen */}
                <div className="guide-step">
                  <div className="guide-title"><span className="step-num">2</span> Hear the unlock sound</div>
                  <p className="hint">Ask the sender to press <b>Play unlock sound</b>, then keep your device near their speaker (or near your call speaker). Silent and audible sounds are both detected automatically.</p>

                  <div className="camera live-scanner-box" style={{ height: '150px' }}>
                    {scanState !== 'scanning' ? (
                      <div className="camera-empty">
                        <div className="scan-box"><span /><span /><span /><span /><Waves size={30} /></div>
                        <b>{scanState === 'done' ? 'Sound recognised' : 'Microphone is off'}</b>
                        <small>{scanState === 'done' ? 'See your message on the right' : 'Press Start listening below'}</small>
                      </div>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', height: '100%', gap: '8px', width: '100%' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                          <Radio size={20} className="spin-slow" style={{ color: rxStatus === 'receiving' ? 'var(--lime)' : rxStatus === 'detecting' ? 'var(--amber)' : '#555' }} />
                          <b style={{ color: '#fff', font: '600 13px Manrope, sans-serif' }}>
                            {rxStatus === 'receiving' ? `Receiving… ${rxProgress}%` : rxStatus === 'detecting' ? 'Sound detected — hold still' : 'Listening…'}
                          </b>
                        </div>
                        <div className="rx-progress-bar" style={{ width: '80%' }}>
                          <div className="rx-progress-fill" style={{ width: `${rxProgress}%` }} />
                        </div>
                        <small style={{ color: '#718078', font: '10px "DM Mono", monospace' }}>
                          {rxStatus === 'idle' ? 'Waiting for the sender to start the sound' : rxTelemetry?.morseText || ''}
                        </small>
                      </div>
                    )}
                  </div>

                  {scanState !== 'scanning' ? (
                    <>
                      <button className="primary" onClick={startMicrophone} disabled={!linkLoaded}>
                        <Mic size={16} /> Start listening
                      </button>
                      <label className="secondary upload-btn" style={{ marginTop: '8px' }}>
                        <Upload size={15} /> Or upload a recording (voice note / audio file)
                        <input type="file" accept="audio/*,.wav,.ogg,.opus,.mp3,.m4a" onChange={handleOfflineWav} style={{ display: 'none' }} />
                      </label>
                    </>
                  ) : (
                    <button className="secondary" style={{ marginTop: '12px' }} onClick={() => { stopMicrophone(); setScanState('idle'); setLoopbackRunning(false); }}>
                      <Square size={15} /> Stop listening
                    </button>
                  )}
                  {offlineStatus && <p className="hint">{offlineStatus}</p>}
                  {micError && <p className="inline-error">{micError}</p>}
                </div>

                <details className="advanced">
                  <summary>Advanced & testing</summary>
                  <div className="advanced-body">
                    <div className="adv-row">
                      <span>Signal type</span>
                      <div className="seg">
                        {[['morse', 'Morse'], ['bfsk', 'Binary FSK']].map(([k, lbl]) => (
                          <button key={k} type="button" className={modulation === k ? 'active' : ''} disabled={scanState === 'scanning'} onClick={() => setModulation(k)}>{lbl}</button>
                        ))}
                      </div>
                    </div>
                    {!isMorse && (
                      <div className="adv-row">
                        <span>Frequency</span>
                        <div className="seg">
                          <button type="button" className={freqProfile === 'ultrasonic' ? 'active' : ''} onClick={() => setFreqProfile('ultrasonic')}>Silent</button>
                          <button type="button" className={freqProfile === 'audible' ? 'active' : ''} onClick={() => setFreqProfile('audible')}>Audible</button>
                        </div>
                      </div>
                    )}

                    {scanState === 'scanning' && (
                      <div className="oscilloscope-container">
                        <div className="oscilloscope-head">
                          <span style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
                            <Activity size={12} /> {isMorse ? 'MORSE CARRIER' : 'FSK SPECTRUM'}
                          </span>
                          <span>SNR {rxTelemetry?.snrDb ?? '—'} dB</span>
                        </div>
                        <canvas ref={spectrogramCanvasRef} width={320} height={56} className="waveform-canvas" />
                        {rxTelemetry && (
                          <div style={{ display: 'flex', justifyContent: 'space-between', font: '8px "DM Mono", monospace', color: '#536b56', marginTop: '5px' }}>
                            <span>{isMorse ? 'KA' : 'SFD'}: {rxTelemetry.sfdFound ? '✓' : '—'}</span>
                            <span>Band: {rxTelemetry.detectedProfile === 'ultrasonic' ? (isMorse ? '18.5k' : '19.5k') : '1.0k'}</span>
                            <span>{rxTelemetry.crcMatch ? 'CRC-8 ✓' : rxTelemetry.crcFailures > 0 ? `${rxTelemetry.crcFailures} retry` : 'CRC —'}</span>
                            {rxTelemetry.decodedAtSpeed && <span>{isMorse ? 'Dot' : 'Speed'}: {rxTelemetry.decodedAtSpeed}ms</span>}
                          </div>
                        )}
                      </div>
                    )}

                    <button type="button" className="quiet" onClick={runSyntheticLoopback} disabled={loopbackRunning || scanState === 'scanning' || !linkLoaded}>
                      <Repeat size={13} className={loopbackRunning ? 'spin' : ''} /> Run loopback self-test (no speaker needed)
                    </button>

                    <label htmlFor="challenge-code" style={{ marginTop: '12px' }}>MANUAL UNLOCK CODE <small>TESTING ONLY</small></label>
                    <div className="link-row">
                      <input id="challenge-code" value={scanResult} maxLength={8} onChange={e => setScanResult(e.target.value.toUpperCase())} placeholder="8-character code" />
                      <button className="secondary" onClick={() => unlockWithCode()} disabled={busy || !scanResult}>
                        {busy ? <RefreshCw className="spin" size={14} /> : <LockKeyhole size={14} />} Unlock
                      </button>
                    </div>

                    <label htmlFor="message-id">MESSAGE ID</label>
                    <input id="message-id" value={receiveId} onChange={e => handleMessageIdChange(e.target.value)} placeholder="From the secure link" />
                    <label htmlFor="receiver-key">KEY FRAGMENT <small>PART AFTER # IN THE LINK</small></label>
                    <input id="receiver-key" value={receiverKey} onChange={e => setReceiverKey(e.target.value)} placeholder="AES-256 key from link" />
                  </div>
                </details>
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
                    <b>Your message will appear here</b>
                    <p>As soon as the unlock sound is recognised, the message is decrypted on this device and shown here.</p>
                    <div className="vault-check">
                      <span><Check size={13} /> Sound checked for errors (CRC-8)</span>
                      <span><Check size={13} /> One-time code — works once, then expires</span>
                      <span><Check size={13} /> Decrypted only on your device</span>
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
                      <p className="expanded">Messages are encrypted with AES-256-GCM in the sender's browser. The unlock code is a one-time 8-character code sent as Morse code on an 18.5 kHz tone (above adult hearing), protected by a CRC-8 checksum. The server stores only a hash of the code and releases the encrypted text once, after the correct code is presented.</p>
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
            <p>Sonic-LOCK adds a "you must be here to hear it" step to encrypted messaging.</p>
          </div>
          <div className="bottom-pills">
            <span><ShieldCheck size={15} /> AES-GCM</span>
            <span><Clock3 size={15} /> Expiring messages</span>
            <span><Waves size={15} /> Ultrasonic Morse</span>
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
