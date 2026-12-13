import React, { useState, useEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Radio, Play, Square, Repeat, ArrowLeft, Volume2, Waves, EarOff, Download, Activity, Check
} from 'lucide-react';
import {
  encodeSonicSequence, SonicTransmitter, SPEED_PRESETS,
  FREQUENCY_PROFILES, generateSonicWavBlob
} from './sonicEngine';
import './styles.css';

function BeamApp() {
  const query = new URLSearchParams(window.location.search);
  const initialCode = (query.get('code') || 'A3F9B21C').toUpperCase().slice(0, 8);

  const [code, setCode] = useState(initialCode);
  const [speed, setSpeed] = useState('balanced');
  const [freqProfile, setFreqProfile] = useState('ultrasonic'); // 'ultrasonic' | 'audible'
  const [waveform, setWaveform] = useState('sine'); // 'sine' | 'triangle' | 'square' | 'sawtooth'
  const [loop, setLoop] = useState(true);
  const [transmitting, setTransmitting] = useState(false);
  const [currentSymbol, setCurrentSymbol] = useState(-1); // -1: idle, 0: space, 1: mark
  const [progress, setProgress] = useState(0);
  const [cycleCount, setCycleCount] = useState(0);
  const [wavePhase, setWavePhase] = useState(0);
  const [downloaded, setDownloaded] = useState(false);
  const [volume, setVolume] = useState(75);

  const transmitterRef = useRef(null);
  const animRef = useRef(null);

  useEffect(() => {
    transmitterRef.current = new SonicTransmitter();
    return () => {
      transmitterRef.current?.dispose();
      if (animRef.current) cancelAnimationFrame(animRef.current);
    };
  }, []);

  // Animated wave effect during transmission
  useEffect(() => {
    if (!transmitting) {
      if (animRef.current) cancelAnimationFrame(animRef.current);
      return;
    }
    let frame = 0;
    const animate = () => {
      frame++;
      setWavePhase(frame * 0.08);
      animRef.current = requestAnimationFrame(animate);
    };
    animate();
    return () => { if (animRef.current) cancelAnimationFrame(animRef.current); };
  }, [transmitting]);

  function stopTransmission() {
    transmitterRef.current?.stop();
    setTransmitting(false);
    setCurrentSymbol(-1);
    setProgress(0);
  }

  async function startTransmission() {
    if (transmitting) {
      stopTransmission();
      return;
    }

    try {
      encodeSonicSequence(code);
    } catch (e) {
      alert(e.message);
      return;
    }

    setTransmitting(true);
    setCycleCount(0);

    try {
      await transmitterRef.current.transmit(code, speed, {
        onProgress: (p) => setProgress(p),
        onSymbol: (sym) => setCurrentSymbol(sym),
        onCycleComplete: (c) => setCycleCount(c)
      }, loop, freqProfile, waveform, volume / 100);
    } catch (e) {
      console.error('Transmission error:', e);
    }

    setTransmitting(false);
    setCurrentSymbol(-1);
    setProgress(0);
  }

  function handleDownloadWav() {
    try {
      encodeSonicSequence(code);
      const blob = generateSonicWavBlob(code, speed, freqProfile, waveform);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `sonic_key_${code}_${freqProfile}.wav`;
      a.click();
      URL.revokeObjectURL(url);
      setDownloaded(true);
      setTimeout(() => setDownloaded(false), 3000);
    } catch (e) {
      alert(e.message);
    }
  }

  const activeProf = FREQUENCY_PROFILES[freqProfile] || FREQUENCY_PROFILES.ultrasonic;
  const isActive = currentSymbol === 1 || currentSymbol === 0;
  const freqLabel = currentSymbol === 1
    ? `${(activeProf.mark / 1000).toFixed(1)} kHz`
    : currentSymbol === 0
      ? `${(activeProf.space / 1000).toFixed(1)} kHz`
      : 'SILENT';

  return (
    <div className={`beam-app ${transmitting ? 'active-broadcast' : ''}`} style={{ background: '#0a100e' }}>
      {transmitting ? (
        <>
          <div className="beam-hud" style={{ color: '#fff' }}>
            <div className="hud-left">
              <span className="live-badge"><Radio size={14} className="spin-slow" /> TRANSMITTING</span>
              <span className="hud-code">CODE: <b>{code}</b></span>
              <span>BAND: <b>{activeProf.shortLabel}</b></span>
              <span>WAVE: <b>{waveform.toUpperCase()}</b></span>
              <span>CYCLE: #{cycleCount + 1}</span>
              <span>{progress}%</span>
            </div>
            <div className="hud-right">
              <button className="hud-btn" onClick={stopTransmission}><Square size={14} /> Stop Beam</button>
            </div>
          </div>

          <div className="sonic-broadcast-stage">
            <div className="sonic-viz-container">
              <div className="sonic-freq-display" style={{ color: currentSymbol === 1 ? '#b8f078' : currentSymbol === 0 ? '#78c8f0' : '#555' }}>
                <Waves size={24} />
                <span className="freq-value">{freqLabel}</span>
                <span className="freq-badge">{currentSymbol === 1 ? 'MARK (1)' : currentSymbol === 0 ? 'SPACE (0)' : 'IDLE GAP'}</span>
              </div>
              <div className="sonic-wave-bars">
                {Array.from({ length: 32 }).map((_, i) => {
                  const height = isActive
                    ? 16 + Math.sin(wavePhase + i * 0.4) * 24 + Math.sin(wavePhase * 1.3 + i * 0.7) * 12
                    : 4;
                  return (
                    <div
                      key={i}
                      className="wave-bar"
                      style={{
                        height: `${Math.max(4, height)}px`,
                        background: currentSymbol === 1 ? '#b8f078' : currentSymbol === 0 ? '#78c8f0' : '#223226',
                        opacity: isActive ? 0.95 : 0.3
                      }}
                    />
                  );
                })}
              </div>
              <div className="sonic-progress-ring">
                <svg viewBox="0 0 120 120" width="130" height="130">
                  <circle cx="60" cy="60" r="52" fill="none" stroke="#16241a" strokeWidth="6" />
                  <circle
                    cx="60" cy="60" r="52" fill="none"
                    stroke={isActive ? (currentSymbol === 1 ? '#b8f078' : '#78c8f0') : '#333'}
                    strokeWidth="6"
                    strokeDasharray={`${progress * 3.27} 327`}
                    strokeLinecap="round"
                    transform="rotate(-90 60 60)"
                    style={{ transition: 'stroke-dasharray 0.08s ease' }}
                  />
                  <text x="60" y="56" textAnchor="middle" fill="#fff" style={{ font: '700 24px "DM Mono", monospace' }}>{progress}%</text>
                  <text x="60" y="74" textAnchor="middle" fill="#819086" style={{ font: '9px "DM Mono", monospace' }}>PROGRESS</text>
                </svg>
              </div>
              <p className="sonic-status-caption">
                {activeProf.isAudible
                  ? `Broadcasting audible lab tones (${activeProf.space / 1000} kHz / ${activeProf.mark / 1000} kHz) with ${waveform.toUpperCase()} wave.`
                  : `Transmitting near-ultrasonic carrier frequencies (${activeProf.mark / 1000} / ${activeProf.space / 1000} kHz) silently.`
                }
              </p>
            </div>
          </div>
        </>
      ) : (
        <div className="beam-shell">
          <header className="beam-header">
            <div style={{ display: 'flex', gap: '14px', alignItems: 'center' }}>
              <a href="/" className="back-link"><ArrowLeft size={16} /> Back to Sonic-LOCK</a>
              <span style={{ color: '#2d3e33' }}>|</span>
              <a href="/sensor.html" target="_blank" rel="noreferrer" className="back-link"><Waves size={14} /> Open Sensor & Waveform Lab</a>
            </div>
            <div className="beam-brand">
              <span className="dot" /> MULTI-MODE SONIC TRANSMITTER · BFSK ENGINE
            </div>
          </header>

          <main className="beam-card">
            <div className="card-top">
              <div className="beam-icon"><Waves size={24} /></div>
              <div>
                <h2>Frequency Shift Keying (BFSK) Transmitter</h2>
                <p>Dual-carrier FSK modulation · Manchester clock alignment · CRC-8 checksum</p>
              </div>
            </div>

            <div className="beam-config">
              <div className="input-group">
                <label>CHALLENGE CODE (8 HEX CHARACTERS)</label>
                <input
                  type="text"
                  maxLength={8}
                  value={code}
                  onChange={e => setCode(e.target.value.toUpperCase().replace(/[^0-9A-F]/g, ''))}
                  placeholder="e.g. A3F9B21C"
                  className="code-input"
                />
              </div>

              {/* Frequency Band Selector (Audible vs Ultrasonic) */}
              <div className="input-group">
                <label>CARRIER FREQUENCY BAND</label>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
                  <button
                    type="button"
                    className={`speed-btn ${freqProfile === 'ultrasonic' ? 'active' : ''}`}
                    onClick={() => setFreqProfile('ultrasonic')}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                      <EarOff size={14} />
                      <b>Near-Ultrasonic (19.5 / 20.5 kHz)</b>
                    </div>
                    <small>Silent to humans · Inaudible proximity gate</small>
                  </button>

                  <button
                    type="button"
                    className={`speed-btn ${freqProfile === 'audible' ? 'active' : ''}`}
                    onClick={() => setFreqProfile('audible')}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                      <Volume2 size={14} />
                      <b>Audible Lab (1.0 / 2.0 kHz)</b>
                    </div>
                    <small>Audible tones · Recommended for testing & verification</small>
                  </button>
                </div>
              </div>

              {/* Carrier Waveform Selection (Phase 1) */}
              <div className="input-group">
                <label>CARRIER WAVEFORM (PHASE 1 HARMONIC PURITY)</label>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '8px' }}>
                  {[
                    { id: 'sine', label: 'Sine', note: '0% THD (Best)' },
                    { id: 'triangle', label: 'Triangle', note: '12% THD' },
                    { id: 'square', label: 'Square', note: '42% THD' },
                    { id: 'sawtooth', label: 'Sawtooth', note: '71% THD' },
                  ].map(w => (
                    <button
                      key={w.id}
                      type="button"
                      className={`speed-btn ${waveform === w.id ? 'active' : ''}`}
                      onClick={() => setWaveform(w.id)}
                      style={{ padding: '8px 10px' }}
                    >
                      <b>{w.label}</b>
                      <small>{w.note}</small>
                    </button>
                  ))}
                </div>
              </div>

              <div className="input-group">
                <label>TRANSMISSION SPEED</label>
                <div className="speed-selector">
                  {Object.entries(SPEED_PRESETS).map(([key, item]) => (
                    <button
                      key={key}
                      type="button"
                      className={`speed-btn ${speed === key ? 'active' : ''}`}
                      onClick={() => setSpeed(key)}
                    >
                      <b>{item.label}</b>
                      <small>{item.desc}</small>
                    </button>
                  ))}
                </div>
              </div>

              <div className="options-row" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px' }}>
                <label className="checkbox-label">
                  <input type="checkbox" checked={loop} onChange={e => setLoop(e.target.checked)} />
                  <Repeat size={14} /> Loop broadcast continuously until unlocked
                </label>

                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span style={{ font: '9px "DM Mono", monospace', color: '#718078' }}>VOLUME:</span>
                  <input
                    type="range"
                    min="20"
                    max="100"
                    value={volume}
                    onChange={e => setVolume(Number(e.target.value))}
                    style={{ accentColor: 'var(--lime)', width: '80px', height: '4px', cursor: 'pointer' }}
                  />
                  <span style={{ font: '9px "DM Mono", monospace', color: 'var(--lime)', width: '28px' }}>{volume}%</span>
                </div>

                {/* Channel B WAV export */}
                <button
                  type="button"
                  className="quiet"
                  style={{ display: 'flex', alignItems: 'center', gap: '6px', color: '#b8f078', borderColor: '#355338' }}
                  onClick={handleDownloadWav}
                >
                  {downloaded ? <Check size={14} /> : <Download size={14} />}
                  {downloaded ? 'Downloaded WAV!' : 'Export key.wav'}
                </button>
              </div>

              <div className="info-box">
                {activeProf.isAudible ? <Volume2 size={16} /> : <EarOff size={16} />}
                <div>
                  <b>{activeProf.label}:</b> {activeProf.desc} Modulates bit 1 as {activeProf.mark / 1000} kHz and bit 0 as {activeProf.space / 1000} kHz using a {waveform.toUpperCase()} carrier wave.
                </div>
              </div>

              <div className="action-row">
                <button className="primary beam-start-btn" onClick={startTransmission}>
                  <Play size={17} /> Start {activeProf.shortLabel} Broadcast
                </button>
              </div>
            </div>
          </main>
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById('root')).render(<BeamApp />);
