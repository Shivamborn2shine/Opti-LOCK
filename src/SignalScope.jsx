import React, { useEffect, useRef, useState } from 'react';
import { Activity, Radio } from 'lucide-react';
import { LINK_PROFILES } from './sonicLink';

/** Tiny pub/sub so the modem can stream decoder events without re-rendering the whole page. */
export function createTraceBus() {
  const subs = new Set();
  return { emit: (ev) => subs.forEach(fn => fn(ev)), on: (fn) => { subs.add(fn); return () => subs.delete(fn); } };
}

const VIEW = { ultrasonic: [17300, 20300], audible: [400, 6100] };
const FAMILY = { ultrasonic: ['ultrasonic', 'ultrafast'], audible: ['audible', 'audiblefast'] };
const STAGES = ['Sound', 'Preamble', 'Header', 'Body', 'Repair', 'CRC', 'Decrypt', 'Message'];
const BAND_NAME = { ultrasonic: 'silent·far', ultrafast: 'silent·near', audible: 'long·robust', audiblefast: 'long·fast' };
const hex = (n) => n.toString(16).toUpperCase();

/**
 * Live view of sound → data:
 *   waterfall (what the microphone hears, with the tone grid) →
 *   symbol tape (each 40 ms symbol becomes one 4-bit value per carrier) →
 *   pipeline (preamble lock → header → body → Reed–Solomon repair → CRC → decrypt → message).
 */
export default function SignalScope({ bus, analyser, band }) {
  const canvas = useRef(null);
  const overlay = useRef(null);
  const marks = useRef([]);             // pending vertical markers for the waterfall
  const tapeRef = useRef([]);
  const [tape, setTape] = useState([]);
  const [stage, setStage] = useState({ at: 0, bad: -1, detail: {} });
  const [packets, setPackets] = useState([]);
  const [tx, setTx] = useState(null);
  const [stats, setStats] = useState({ ok: 0, bad: 0, fixed: 0 });
  const [lo, hi] = VIEW[band] || VIEW.ultrasonic;

  // Decoder events
  useEffect(() => {
    if (!bus) return;
    let pending = false;
    const flushTape = () => { pending = false; setTape(tapeRef.current.slice()); };
    let txTimer;
    const off = bus.on(ev => {
      if (ev.band && !FAMILY[band]?.includes(ev.band)) return; // other band: ignore
      if (ev.t === 'sync') {
        marks.current.push('#b5e853');
        tapeRef.current = [...tapeRef.current.slice(-40), { sep: true, band: ev.band }];
        setStage({ at: 1, bad: -1, detail: { band: ev.band, score: ev.score } });
      } else if (ev.t === 'sym') {
        tapeRef.current.push({ tones: ev.tones, conf: ev.conf, part: ev.part });
        if (tapeRef.current.length > 44) tapeRef.current.splice(0, tapeRef.current.length - 44);
        if (!pending) { pending = true; requestAnimationFrame(flushTape); }
        if (ev.part === 'body') setStage(s => (s.at >= 3 && s.detail.of === ev.of && s.detail.i >= ev.i ? s : { ...s, at: 3, detail: { ...s.detail, i: ev.i + 1, of: ev.of } }));
      } else if (ev.t === 'hdr') {
        setStage(s => ({ ...s, at: 2, detail: { ...s.detail, type: ev.type, seq: ev.seq, len: ev.len } }));
      } else if (ev.t === 'pkt') {
        const failAt = ev.err === 'header' || ev.err === 'noise' ? 2 : ev.err === 'body' ? 4 : ev.err === 'crc' ? 5 : -1;
        setStage(s => (ev.ok ? { ...s, at: 5, detail: { ...s.detail, fixed: ev.fixed } } : { ...s, bad: failAt }));
        setStats(s => ({ ok: s.ok + (ev.ok ? 1 : 0), bad: s.bad + (ev.ok || ev.err === 'noise' ? 0 : 1), fixed: s.fixed + (ev.fixed || 0) }));
        if (ev.err === 'noise') return;
        setPackets(p => [...p.slice(-5), ev.ok
          ? { ok: true, text: `← ${ev.type} #${ev.seq} · ${ev.len} B · ${BAND_NAME[ev.band]} · ${ev.fixed ? `repaired ${ev.fixed} nibble${ev.fixed > 1 ? 's' : ''}` : 'clean'} · CRC ✓`, bytes: ev.bytes }
          : { ok: false, text: `✗ ${ev.err === 'header' ? 'header unreadable' : ev.err === 'body' ? 'too damaged to repair' : 'checksum failed'} (${BAND_NAME[ev.band]})` }]);
      } else if (ev.t === 'dec') {
        setStage(s => (ev.ok ? { ...s, at: 6, detail: { ...s.detail, part: ev.part, total: ev.total } } : { ...s, bad: 6 }));
      } else if (ev.t === 'done') {
        setStage(s => ({ ...s, at: 7, detail: { ...s.detail, done: ev.kind ? 'file' : 'message', size: ev.size } }));
      } else if (ev.t === 'tx') {
        marks.current.push('#e9b44c');
        setTx(ev);
        clearTimeout(txTimer);
        txTimer = setTimeout(() => setTx(null), ev.ms + 100);
      }
    });
    return () => { off(); clearTimeout(txTimer); };
  }, [bus, band]);

  // Tone grid overlay
  useEffect(() => {
    const c = overlay.current;
    if (!c) return;
    const g = c.getContext('2d');
    const H = c.height, W = c.width;
    g.clearRect(0, 0, W, H);
    g.font = '9px "DM Mono", monospace';
    for (const key of FAMILY[band] || []) {
      const p = LINK_PROFILES[key];
      p.bases.forEach((b, ci) => {
        const top = H * (1 - (b + 15 * p.step - lo) / (hi - lo));
        const bot = H * (1 - (b - lo) / (hi - lo));
        const x = key.endsWith('fast') ? W - 6 : W - 12;
        g.fillStyle = key.endsWith('fast') ? 'rgba(181,232,83,.55)' : 'rgba(233,180,76,.55)';
        g.fillRect(x, top, 4, Math.max(1, bot - top));
        if (key.endsWith('fast')) { g.fillStyle = 'rgba(181,232,83,.7)'; g.fillText(`C${ci + 1}`, W - 30, (top + bot) / 2 + 3); }
      });
    }
    g.fillStyle = 'rgba(200,214,204,.6)';
    g.fillText(`${(hi / 1000).toFixed(1)} kHz`, 4, 10);
    g.fillText(`${(lo / 1000).toFixed(1)} kHz`, 4, H - 4);
  }, [band, lo, hi]);

  // Waterfall
  useEffect(() => {
    const c = canvas.current;
    if (!c || !analyser) return;
    const g = c.getContext('2d', { willReadFrequently: false });
    const W = c.width, H = c.height;
    const data = new Uint8Array(analyser.frequencyBinCount);
    const binHz = analyser.context.sampleRate / analyser.fftSize;
    const col = g.createImageData(2, H);
    const rows = Array.from({ length: H }, (_, y) => Math.round((hi - (y / H) * (hi - lo)) / binHz));
    let raf;
    const draw = () => {
      analyser.getByteFrequencyData(data);
      g.drawImage(c, -2, 0);
      for (let y = 0; y < H; y++) {
        const b = rows[y];
        const v = Math.max(data[b - 1] || 0, data[b], data[b + 1] || 0) / 255;  // keep 1-bin tones visible
        const k = Math.pow(v, 1.6);
        const r = 10 + 230 * Math.max(0, k - 0.55) * 2.2, gr = 18 + 220 * k, bl = 14 + 40 * k;
        for (let x = 0; x < 2; x++) {
          const i = (y * 2 + x) * 4;
          col.data[i] = Math.min(255, r); col.data[i + 1] = Math.min(255, gr); col.data[i + 2] = bl; col.data[i + 3] = 255;
        }
      }
      g.putImageData(col, W - 2, 0);
      const m = marks.current.shift();
      if (m) { g.fillStyle = m; g.fillRect(W - 2, 0, 2, H); }
      raf = requestAnimationFrame(draw);
    };
    g.fillStyle = '#070a08'; g.fillRect(0, 0, W, H);
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [analyser, lo, hi]);

  const d = stage.detail;
  const stageNote = [
    analyser ? 'listening' : 'mic off',
    d.band ? `${BAND_NAME[d.band]} · ${Math.round((d.score || 0) * 100)}% match` : '',
    d.type ? `${d.type} #${d.seq} · ${d.len} B` : '',
    d.of ? `${d.i || 0}/${d.of} symbols` : '',
    d.fixed != null ? `${d.fixed} fixed` : '',
    stage.at >= 5 ? '✓' : '',
    d.total ? `chunk ${d.part}/${d.total}` : '',
    d.done ? `${d.done} · ${d.size} B` : ''
  ];

  return (
    <section className="panel scope">
      <div className="panel-heading">
        <div className="panel-icon"><Activity size={19} /></div>
        <div>
          <h3>Live decoder — sound to data</h3>
          <p>What the microphone hears, and how each tone becomes bits, then a checked, decrypted message.</p>
        </div>
        <div className="scope-stats">
          <span><b>{stats.ok}</b> packets</span>
          <span><b>{stats.fixed}</b> repaired</span>
          <span className={stats.bad ? 'bad' : ''}><b>{stats.bad}</b> lost</span>
        </div>
      </div>

      <div className="scope-wf">
        <canvas ref={canvas} width={720} height={150} />
        <canvas ref={overlay} width={720} height={150} className="scope-overlay" />
        {!analyser && <div className="scope-empty"><Radio size={16} /> Start pairing to switch the microphone on</div>}
        {tx && <div className="scope-tx">▶ sending {tx.type}{tx.seq ? ` #${tx.seq}` : ''} · {BAND_NAME[tx.band]} · {(tx.ms / 1000).toFixed(1)} s (own mic paused)</div>}
        <div className="scope-legend"><i className="lime" /> packet found <i className="amber" /> we transmit <span>right edge: tone bands (amber = far, green = near carriers)</span></div>
      </div>

      <div className="scope-pipe">
        {STAGES.map((s, i) => (
          <div key={s} className={`pipe-step ${stage.bad === i ? 'bad' : i <= stage.at ? 'on' : ''}`}>
            <b>{s}</b><small>{stageNote[i]}</small>
          </div>
        ))}
      </div>

      <div className="scope-tape" title="Each column is one 40 ms symbol: the tone heard on each carrier = one hex digit (4 bits). Brighter = more certain.">
        {tape.length === 0 && <span className="tape-empty">symbols appear here as they are decoded</span>}
        {tape.map((x, i) => x.sep
          ? <span key={i} className="tape-sep" title="preamble locked">|</span>
          : (
            <span key={i} className={`tape-cell ${x.part}`}>
              {x.tones.map((t, c) => <em key={c} style={{ opacity: Math.max(0.25, Math.min(1, Math.log10(x.conf[c] + 1) / 1.2)) }}>{hex(t)}</em>)}
            </span>
          ))}
      </div>

      <div className="scope-log">
        {packets.length === 0 ? <span className="tape-empty">decoded packets will be listed here</span> : packets.map((p, i) => (
          <div key={i} className={p.ok ? 'ok' : 'bad'}>
            {p.text}
            {p.bytes && <code>{Array.from(p.bytes, b => b.toString(16).padStart(2, '0')).join(' ')}…</code>}
          </div>
        ))}
      </div>
    </section>
  );
}
