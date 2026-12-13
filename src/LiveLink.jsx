import React, { useEffect, useRef, useState } from 'react';
import {
  Radio, Users, PhoneCall, Search, Unlink, Send, ShieldCheck, CheckCheck,
  AlertTriangle, RefreshCw, Clock3, Zap, Paperclip, FileDown, Wifi, Globe, Volume2
} from 'lucide-react';
import { SonicLink, MAX_MESSAGE_BYTES, LINK_SAMPLE_RATE } from './sonicLink';
import { DirectLink, MAX_FILE_BYTES } from './directLink';

const STATE_TEXT = {
  idle: { title: 'Not paired', sub: 'Pick a sound, then pair.' },
  broadcasting: { title: 'Broadcasting…', sub: 'This device is calling out with sound. On the other device press "Find nearby device".' },
  scanning: { title: 'Looking for a nearby device…', sub: 'Listening for a broadcast. Hold this device near the broadcasting one.' },
  listening: { title: 'Waiting for the other device…', sub: 'Keep the devices close.' },
  connecting: { title: 'Device found — pairing…', sub: 'Sending our key. Keep the devices close and the room quiet.' },
  securing: { title: 'Agreeing on a secret key…', sub: 'Almost there — exchanging keys over sound.' },
  connected: { title: 'Paired', sub: 'Both devices share a secret key that never left this room.' }
};

const DIRECT_TEXT = {
  'setting-up': ['Opening the fast link…', 'Swapping sealed connection details — a few seconds.'],
  direct: ['Fast link on', 'Messages and files go straight to the other device.'],
  failed: ['Sound only', 'No direct route between the devices, so messages go over sound (slow, text only).'],
  closed: ['Fast link closed', 'Messages go over sound now.']
};

const fmtSize = (n) => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`;

export default function LiveLink() {
  const [band, setBand] = useState('ultrasonic');
  const [state, setState] = useState('idle');
  const [safety, setSafety] = useState(null);
  const [chat, setChat] = useState([]);          // { id, from: 'me'|'them', text, status }
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [incoming, setIncoming] = useState(null);
  const [error, setError] = useState('');
  const [log, setLog] = useState([]);
  const [direct, setDirect] = useState(null);     // { state, route, reason }
  const [xfer, setXfer] = useState(null);         // { dir, done, total }
  const linkRef = useRef(null);
  const directRef = useRef(null);
  const fileInput = useRef(null);
  const audioRef = useRef(null);                 // { ctx, stream, proc }
  const chatEnd = useRef(null);

  useEffect(() => () => { directRef.current?.close(); stopAudio(); }, []);
  useEffect(() => { chatEnd.current?.scrollIntoView({ block: 'nearest' }); }, [chat, incoming]);

  async function startAudio() {
    if (audioRef.current) return audioRef.current;
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('Microphone needs an https:// page (or localhost).');
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, sampleRate: LINK_SAMPLE_RATE }
    });
    const ctx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: LINK_SAMPLE_RATE });
    if (ctx.state === 'suspended') await ctx.resume();
    if (ctx.sampleRate !== LINK_SAMPLE_RATE) throw new Error(`This browser runs audio at ${ctx.sampleRate} Hz; Live Link needs ${LINK_SAMPLE_RATE} Hz.`);
    const src = ctx.createMediaStreamSource(stream);
    const proc = ctx.createScriptProcessor(4096, 1, 1);
    proc.onaudioprocess = e => linkRef.current?.feed(new Float32Array(e.inputBuffer.getChannelData(0)));
    const mute = ctx.createGain(); mute.gain.value = 0;  // keep the processor running without echoing the mic
    src.connect(proc); proc.connect(mute); mute.connect(ctx.destination);
    audioRef.current = { ctx, stream, proc };
    return audioRef.current;
  }

  function stopAudio() {
    const a = audioRef.current;
    if (!a) return;
    try { a.proc.disconnect(); } catch (_) {}
    a.stream.getTracks().forEach(t => t.stop());
    a.ctx.close().catch(() => {});
    audioRef.current = null;
  }

  function play(pcm) {
    const { ctx } = audioRef.current;
    return new Promise(resolve => {
      const buf = ctx.createBuffer(1, pcm.length, LINK_SAMPLE_RATE);
      buf.copyToChannel(pcm, 0);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ctx.destination);
      src.onended = resolve;
      src.start();
    });
  }

  function makeLink() {
    linkRef.current?.disconnect();
    const link = new SonicLink({
      profile: band,
      transmit: pcm => play(pcm),
      onEvent: ev => {
        if (ev.type === 'state') {
          setState(ev.state); setSafety(ev.safetyCode);
          if (ev.state === 'connected') { setError(''); startDirect(link); }
        }
        if (ev.type === 'found') addLog('Found a broadcasting device on the ' + ev.band + ' band');
        if (ev.type === 'message') { setIncoming(null); setChat(c => [...c, { id: Date.now() + Math.random(), from: 'them', text: ev.text }]); }
        if (ev.type === 'incoming') setIncoming(`${ev.part}/${ev.total}`);
        if (ev.type === 'error') setError(friendlyError(ev.message));
        if (ev.type === 'log') addLog(ev.text);
      }
    });
    linkRef.current = link;
    if (import.meta.env.DEV) window.__liveLink = link; // test hook (dev builds only)
    return link;
  }

  function addLog(text) { setLog(l => [...l.slice(-60), `${new Date().toLocaleTimeString()}  ${text}`]); }

  // After sound pairing: open a direct device-to-device channel (WebRTC). The sound key seals
  // its setup, so the cloud relay only ever holds two short encrypted blobs for a few seconds.
  async function startDirect(link) {
    if (directRef.current || typeof RTCPeerConnection === 'undefined') {
      if (!directRef.current) setDirect({ state: 'failed', reason: 'This browser has no WebRTC.' });
      return;
    }
    const d = new DirectLink({
      onEvent: ev => {
        if (directRef.current !== d) return;
        if (ev.type === 'state') {
          setDirect({ state: ev.state, route: ev.route, reason: ev.reason });
          if (ev.state === 'direct') addLog(`⚡ fast link open (${ev.route === 'local' ? 'same network' : 'peer-to-peer over internet'})`);
          if (ev.state === 'setting-up') addLog(`setting up fast link via ${ev.relay === 'cloud' ? 'cloud relay (2 sealed messages)' : 'this browser (demo)'}`);
          if (ev.state === 'failed') addLog('fast link failed: ' + ev.reason);
          if (ev.state === 'closed' && ev.remote) { addLog('the other device disconnected'); disconnect(); }
        }
        if (ev.type === 'message') setChat(c => [...c, { id: Date.now() + Math.random(), from: 'them', text: ev.text }]);
        if (ev.type === 'file') { setXfer(null); setChat(c => [...c, { id: Date.now() + Math.random(), from: 'them', file: ev }]); }
        if (ev.type === 'progress') setXfer(ev.done >= ev.total ? null : ev);
      }
    });
    directRef.current = d;
    try { d.start(await link.pairing()); } catch (e) { setDirect({ state: 'failed', reason: e.message }); }
  }

  async function begin(how) {
    setError('');
    try {
      await startAudio();
      const link = makeLink();
      if (how === 'broadcast') link.broadcast(); else link.scan();
    } catch (e) {
      setError(/denied|NotAllowed|permission/i.test(e.message || e.name)
        ? 'Microphone access was blocked. Allow the microphone in the address bar and try again.'
        : e.message);
    }
  }

  function disconnect() {
    const d = directRef.current;
    directRef.current = null;
    d?.close();
    setDirect(null); setXfer(null);
    linkRef.current?.disconnect();
    linkRef.current = null;
    stopAudio();
    setState('idle'); setSafety(null); setIncoming(null);
  }

  async function send(e) {
    e?.preventDefault();
    const text = draft.trim();
    if (!text || sending || state !== 'connected') return;
    const id = Date.now();
    setDraft('');
    setSending(true);
    setChat(c => [...c, { id, from: 'me', text, status: 'sending' }]);
    try {
      if (directRef.current?.open) await directRef.current.sendText(text);
      else await linkRef.current.sendMessage(text);
      setChat(c => c.map(m => (m.id === id ? { ...m, status: 'delivered' } : m)));
    } catch (err) {
      setChat(c => c.map(m => (m.id === id ? { ...m, status: 'unconfirmed' } : m)));
      setError(friendlyError(err.message));
    } finally {
      setSending(false);
    }
  }

  async function sendFile(file) {
    if (!file || !directRef.current?.open) return;
    if (file.size > MAX_FILE_BYTES) { setError(`That file is ${fmtSize(file.size)}. The limit is ${fmtSize(MAX_FILE_BYTES)}.`); return; }
    const id = Date.now();
    setChat(c => [...c, { id, from: 'me', file: { name: file.name, size: file.size }, status: 'sending' }]);
    try {
      await directRef.current.sendFile(file);
      setChat(c => c.map(m => (m.id === id ? { ...m, status: 'delivered' } : m)));
    } catch (err) {
      setChat(c => c.map(m => (m.id === id ? { ...m, status: 'unconfirmed' } : m)));
      setError(err.message);
    } finally { setXfer(null); }
  }

  const fast = direct?.state === 'direct';
  const limit = fast ? 20000 : MAX_MESSAGE_BYTES;
  const bytes = new TextEncoder().encode(draft).length;
  const busy = ['listening', 'broadcasting', 'scanning', 'connecting', 'securing'].includes(state);
  const dt = direct && DIRECT_TEXT[direct.state];
  const st = STATE_TEXT[state] || STATE_TEXT.idle;

  return (
    <div className="columns">
      <section className="panel">
        <div className="panel-heading">
          <div className="panel-icon"><Radio size={19} /></div>
          <div>
            <h3>Pair nearby — connect with sound</h3>
            <p>Two devices pair through their speakers and microphones — no link, code or account to share. Then they talk directly.</p>
          </div>
        </div>

        <div className="guide-step">
          <div className="guide-title"><span className="step-num">1</span> Pick the sound (both devices pick the same)</div>
          <div className="choice-grid two">
            {[['ultrasonic', Users, 'Same room', 'Silent sound'], ['audible', PhoneCall, 'Noisy room / far apart', 'Soft beeps']].map(([k, Icon, t, s]) => (
              <button key={k} type="button" className={`choice ${band === k ? 'active' : ''}`} disabled={state !== 'idle'} onClick={() => setBand(k)}>
                <Icon size={18} /><b>{t}</b><small>{s}</small>
              </button>
            ))}
          </div>
        </div>

        <div className="guide-step">
          <div className="guide-title"><span className="step-num">2</span> Pair the two devices</div>
          <p className="hint">Hold the devices close (under 1 m), volume up. On <b>one</b> press <b>Broadcast</b>, on the <b>other</b> press <b>Find nearby device</b>. Pairing takes about 20 seconds.</p>
          {state === 'idle' ? (
            <div className="link-row">
              <button type="button" className="secondary" onClick={() => begin('broadcast')}><Radio size={15} /> Broadcast</button>
              <button type="button" className="primary" style={{ marginTop: 0 }} onClick={() => begin('scan')}><Search size={15} /> Find nearby device</button>
            </div>
          ) : (
            <button type="button" className="secondary" style={{ marginTop: 8 }} onClick={disconnect}><Unlink size={15} /> {state === 'connected' ? 'Disconnect' : 'Cancel'}</button>
          )}
        </div>

        <div className={`link-status ${state}`}>
          {busy ? <RefreshCw size={18} className="spin" /> : state === 'connected' ? <ShieldCheck size={18} /> : <Radio size={18} />}
          <div>
            <b>{st.title}</b>
            <small>{st.sub}</small>
          </div>
        </div>

        {safety && (
          <div className="safety">
            <span>Safety code</span>
            <b>{safety}</b>
            <small>Check that <b>both screens show the same code</b>. If they differ, someone may be interfering — disconnect.</small>
          </div>
        )}

        {dt && (
          <div className={`link-status direct-${direct.state}`}>
            {direct.state === 'setting-up' ? <RefreshCw size={18} className="spin" />
              : fast ? (direct.route === 'local' ? <Wifi size={18} /> : <Globe size={18} />)
              : <Volume2 size={18} />}
            <div>
              <b>{dt[0]}{fast && (direct.route === 'local' ? ' · same Wi-Fi' : ' · peer-to-peer')}</b>
              <small>{direct.state === 'failed' && direct.reason ? direct.reason + ' Messages go over sound (slow, text only).' : dt[1]}</small>
            </div>
          </div>
        )}

        {error && <p className="inline-error"><AlertTriangle size={13} /> {error}</p>}

        <details className="advanced">
          <summary>Activity log</summary>
          <pre className="link-log">{log.length ? log.join('\n') : 'Nothing yet.'}</pre>
        </details>
      </section>

      <section className="panel vault">
        <div className="panel-heading">
          <div className="panel-icon"><Send size={19} /></div>
          <div>
            <h3><span className="step-num">3</span> Chat</h3>
            <p>{fast ? 'Fast link: instant messages and files.' : 'Over sound: short texts, about 6 s per line.'}</p>
          </div>
        </div>

        <div className="chat">
          {chat.length === 0 && !incoming && (
            <div className="chat-empty">{state === 'connected' ? 'Paired. Say hello!' : 'Messages appear here once the devices are paired.'}</div>
          )}
          {chat.map(m => (
            <div key={m.id} className={`bubble ${m.from}`}>
              {m.file ? (
                m.file.url
                  ? <a className="file-chip" href={m.file.url} download={m.file.name}><FileDown size={15} /> {m.file.name} <em>{fmtSize(m.file.size)}</em></a>
                  : <span className="file-chip"><Paperclip size={15} /> {m.file.name} <em>{fmtSize(m.file.size)}</em></span>
              ) : <span>{m.text}</span>}
              {m.from === 'me' && (
                <small>
                  {m.status === 'sending' && <><Clock3 size={11} /> sending…</>}
                  {m.status === 'delivered' && <><CheckCheck size={11} /> delivered</>}
                  {m.status === 'unconfirmed' && <><AlertTriangle size={11} /> not confirmed</>}
                </small>
              )}
            </div>
          ))}
          {incoming && <div className="bubble them typing">receiving… part {incoming}</div>}
          {xfer && <div className={`bubble ${xfer.dir === 'in' ? 'them' : 'me'} typing`}>{xfer.dir === 'in' ? 'receiving' : 'sending'} file… {Math.round(100 * xfer.done / xfer.total)}%</div>}
          <div ref={chatEnd} />
        </div>

        <form onSubmit={send} className="chat-input">
          <input ref={fileInput} type="file" hidden onChange={e => { sendFile(e.target.files[0]); e.target.value = ''; }} />
          <button type="button" className="secondary attach" title={fast ? 'Send a file' : 'Files need the fast link'} disabled={!fast || !!xfer} onClick={() => fileInput.current?.click()}><Paperclip size={16} /></button>
          <textarea
            rows="2"
            value={draft}
            onChange={e => setDraft(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) send(e); }}
            placeholder={state === 'connected' ? 'Type a message…' : 'Pair first'}
            disabled={state !== 'connected'}
            maxLength={limit}
          />
          <button className="primary" disabled={state !== 'connected' || sending || !draft.trim() || bytes > limit}>
            {sending ? <><RefreshCw size={15} className="spin" /> Sending…</> : <><Send size={15} /> Send</>}
          </button>
        </form>
        <p className="hint">{fast ? <><Zap size={11} /> fast link · files up to {fmtSize(MAX_FILE_BYTES)}</> : `${bytes}/${MAX_MESSAGE_BYTES} bytes over sound`} · "delivered" means the other device confirmed it</p>
      </section>
    </div>
  );
}

function friendlyError(msg = '') {
  if (/No answer/i.test(msg)) return 'The other device did not answer. Move closer, turn the volume up, or switch both devices to "Noisy room / far apart" and try again.';
  if (/limit reached/i.test(msg)) return 'This connection has sent its maximum number of packets. Disconnect and connect again.';
  return msg;
}
