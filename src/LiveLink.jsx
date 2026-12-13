import React, { useEffect, useRef, useState } from 'react';
import {
  Radio, Users, PhoneCall, Search, Unlink, Send, ShieldCheck, CheckCheck, AlertTriangle, RefreshCw,
  Clock3, Zap, Paperclip, FileDown, Wifi, Globe, Volume2, KeyRound, Waves, Copy
} from 'lucide-react';
import { SonicLink, MAX_MESSAGE_BYTES, MAX_SOUND_FILE_BYTES, LINK_SAMPLE_RATE } from './sonicLink';
import { DirectLink, MAX_FILE_BYTES } from './directLink';
import { newPairCode, normalizePairCode, hostWithCode, joinWithCode } from './pairCode';
import SignalScope, { createTraceBus } from './SignalScope';

const STATE_TEXT = {
  idle: { title: 'Not paired', sub: 'Choose how to pair, then start.' },
  broadcasting: { title: 'Broadcasting…', sub: 'This device is calling out with sound. On the other device press "Find nearby device".' },
  scanning: { title: 'Looking for a nearby device…', sub: 'Listening for a broadcast. Hold this device near the broadcasting one.' },
  hosting: { title: 'Waiting for the other device…', sub: 'Type this code on the other device.' },
  joining: { title: 'Joining…', sub: 'Exchanging keys through the cloud.' },
  listening: { title: 'Waiting for the other device…', sub: 'Keep the devices close.' },
  connecting: { title: 'Device found — pairing…', sub: 'Sending our key. Keep the devices close and the room quiet.' },
  securing: { title: 'Agreeing on a secret key…', sub: 'Almost there — exchanging keys over sound.' },
  connected: { title: 'Paired', sub: 'Both devices share a secret key.' }
};

const DIRECT_TEXT = {
  'setting-up': ['Opening the fast link…', 'Swapping sealed connection details — a few seconds.'],
  direct: ['Fast link on', 'Messages and files go straight to the other device.'],
  failed: ['Sound channel', 'No direct route between the devices, so everything goes over sound.'],
  closed: ['Fast link closed', 'Everything goes over sound now.']
};

const SOUND_BPS = { ultrasonic: { near: 140, far: 50 }, audible: { near: 185, far: 50 } }; // measured in the room simulation
const fmtSize = (n) => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`;
const fmtTime = (s) => s < 90 ? `${Math.round(s)} s` : `${Math.round(s / 60)} min`;

export default function LiveLink() {
  const [band, setBand] = useState('ultrasonic');
  const [method, setMethod] = useState('sound');     // 'sound' | 'code'
  const [channel, setChannel] = useState('sound');   // 'sound' (frequency only) | 'fast'
  const [state, setState] = useState('idle');
  const [safety, setSafety] = useState(null);
  const [code, setCode] = useState('');
  const [codeInput, setCodeInput] = useState('');
  const [chat, setChat] = useState([]);              // { id, from, text | file, status }
  const [draft, setDraft] = useState('');
  const [incoming, setIncoming] = useState(null);
  const [error, setError] = useState('');
  const [log, setLog] = useState([]);
  const [direct, setDirect] = useState(null);         // { state, route, reason }
  const [xfer, setXfer] = useState(null);             // { dir, done, total }
  const [near, setNear] = useState(true);             // sound speed: near (fast) vs far (robust)
  const linkRef = useRef(null);
  const busRef = useRef(createTraceBus());
  const [analyser, setAnalyser] = useState(null);
  const directRef = useRef(null);
  const channelRef = useRef(channel);
  const abortRef = useRef(null);
  const fileInput = useRef(null);
  const audioRef = useRef(null);                      // { ctx, stream, proc }
  const chatEnd = useRef(null);

  useEffect(() => { channelRef.current = channel; }, [channel]);
  useEffect(() => () => { abortRef.current?.abort(); directRef.current?.close(); stopAudio(); }, []);
  useEffect(() => { chatEnd.current?.scrollIntoView({ block: 'nearest' }); }, [chat, incoming, xfer]);

  async function startAudio() {
    if (audioRef.current) return audioRef.current;
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('Microphone needs an https:// page (or localhost).');
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, sampleRate: LINK_SAMPLE_RATE }
    });
    const ctx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: LINK_SAMPLE_RATE });
    if (ctx.state === 'suspended') await ctx.resume();
    if (ctx.sampleRate !== LINK_SAMPLE_RATE) throw new Error(`This browser runs audio at ${ctx.sampleRate} Hz; the sound channel needs ${LINK_SAMPLE_RATE} Hz.`);
    const src = ctx.createMediaStreamSource(stream);
    const proc = ctx.createScriptProcessor(4096, 1, 1);
    proc.onaudioprocess = e => linkRef.current?.feed(new Float32Array(e.inputBuffer.getChannelData(0)));
    const mute = ctx.createGain(); mute.gain.value = 0;  // keep the processor running without echoing the mic
    src.connect(proc); proc.connect(mute); mute.connect(ctx.destination);
    const an = ctx.createAnalyser();             // feeds the live decoder view
    an.fftSize = 8192; an.smoothingTimeConstant = 0; an.minDecibels = -115; an.maxDecibels = -35;
    src.connect(an);
    setAnalyser(an);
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
    setAnalyser(null);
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

  const addChat = (m) => setChat(c => [...c, { id: Date.now() + Math.random(), ...m }]);
  const patchChat = (id, p) => setChat(c => c.map(m => (m.id === id ? { ...m, ...p } : m)));
  function addLog(text) { setLog(l => [...l.slice(-80), `${new Date().toLocaleTimeString()}  ${text}`]); }

  function makeLink() {
    linkRef.current?.disconnect();
    const link = new SonicLink({
      profile: band,
      transmit: pcm => play(pcm),
      onTrace: ev => busRef.current.emit(ev),
      onEvent: ev => {
        if (ev.type === 'state') {
          setState(ev.state); setSafety(ev.safetyCode);
          if (ev.state === 'connected') { setError(''); setCode(''); if (channelRef.current === 'fast') startDirect(link); }
        }
        if (ev.type === 'found') addLog('Found a broadcasting device on the ' + ev.band + ' band');
        if (ev.type === 'speed') setNear(ev.fast);
        if (ev.type === 'progress' && ev.kind === 1) setXfer(ev.part >= ev.total ? null : { dir: 'out', done: ev.part, total: ev.total });
        if (ev.type === 'message') { setIncoming(null); addChat({ from: 'them', text: ev.text, via: 'sound' }); }
        if (ev.type === 'file') {
          setIncoming(null);
          const url = URL.createObjectURL(new Blob([ev.bytes], { type: ev.mime || 'application/octet-stream' }));
          addChat({ from: 'them', file: { name: ev.name, size: ev.bytes.length, url }, via: 'sound' });
        }
        if (ev.type === 'incoming') setIncoming(`${ev.kind ? 'file' : 'message'} · part ${ev.part}/${ev.total}`);
        if (ev.type === 'error') setError(friendlyError(ev.message));
        if (ev.type === 'log') addLog(ev.text);
      }
    });
    linkRef.current = link;
    if (import.meta.env.DEV) window.__liveLink = link; // test hook (dev builds only)
    return link;
  }

  // Optional fast link (WebRTC). The pairing key seals its setup, so the cloud relay only ever
  // holds two short encrypted blobs for a few seconds.
  async function startDirect(link) {
    if (directRef.current) return;
    if (typeof RTCPeerConnection === 'undefined') { setDirect({ state: 'failed', reason: 'This browser has no WebRTC.' }); return; }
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
        if (ev.type === 'message') addChat({ from: 'them', text: ev.text, via: 'fast' });
        if (ev.type === 'file') { setXfer(null); addChat({ from: 'them', file: ev, via: 'fast' }); }
        if (ev.type === 'progress') setXfer(ev.done >= ev.total ? null : ev);
      }
    });
    directRef.current = d;
    try { d.start(await link.pairing()); } catch (e) { setDirect({ state: 'failed', reason: e.message }); }
  }

  function micError(e) {
    return /denied|NotAllowed|permission/i.test(e.message || e.name)
      ? 'Microphone access was blocked. Allow the microphone in the address bar and try again.'
      : e.message;
  }

  async function begin(how) {
    setError('');
    try {
      await startAudio();
      const link = makeLink();
      setNear(true);
      if (how === 'broadcast') link.broadcast(); else link.scan();
    } catch (e) { setError(micError(e)); }
  }

  async function beginCode(asHost) {
    setError('');
    let joinCode = null;
    if (!asHost) {
      joinCode = normalizePairCode(codeInput);
      if (!joinCode) { setError('Enter the 8-character code shown on the other device.'); return; }
    }
    const ac = new AbortController();
    abortRef.current = ac;
    try {
      await startAudio();
      const link = makeLink();
      setNear(true);
      let peer;
      if (asHost) {
        const c = newPairCode();
        setCode(c); setState('hosting');
        addLog('pairing code created — waiting for the other device');
        peer = await hostWithCode(c, { signal: ac.signal });
      } else {
        setState('joining');
        peer = await joinWithCode(joinCode, { signal: ac.signal });
      }
      if (ac.signal.aborted) return;
      addLog('keys exchanged through the cloud (2 sealed messages, now deleted)');
      await link.attachPeer(peer);
    } catch (e) {
      if (ac.signal.aborted) return;
      setState('idle'); setCode('');
      setError(micError(e));
    }
  }

  function disconnect() {
    abortRef.current?.abort();
    abortRef.current = null;
    const d = directRef.current;
    directRef.current = null;
    d?.close();
    setDirect(null); setXfer(null); setCode('');
    linkRef.current?.disconnect();
    linkRef.current = null;
    stopAudio();
    setState('idle'); setSafety(null); setIncoming(null);
  }

  const fast = direct?.state === 'direct';

  async function send(e) {
    e?.preventDefault();
    const text = draft.trim();
    if (!text || state !== 'connected') return;
    const id = Date.now();
    setDraft('');
    setChat(c => [...c, { id, from: 'me', text, status: 'sending', via: fast ? 'fast' : 'sound' }]);
    try {
      if (fast) await directRef.current.sendText(text);
      else await linkRef.current.sendMessage(text);
      patchChat(id, { status: 'delivered' });
    } catch (err) {
      patchChat(id, { status: 'unconfirmed' });
      setError(friendlyError(err.message));
    }
  }

  async function sendFile(file) {
    if (!file || state !== 'connected') return;
    const limit = fast ? MAX_FILE_BYTES : MAX_SOUND_FILE_BYTES;
    if (file.size > limit) {
      setError(`That file is ${fmtSize(file.size)}. The limit is ${fmtSize(limit)}${fast ? '' : ' over sound — use the fast link for bigger files'}.`);
      return;
    }
    const id = Date.now();
    setChat(c => [...c, { id, from: 'me', file: { name: file.name, size: file.size }, status: 'sending', via: fast ? 'fast' : 'sound' }]);
    try {
      if (fast) await directRef.current.sendFile(file);
      else {
        await linkRef.current.sendFile({ name: file.name, type: file.type, bytes: new Uint8Array(await file.arrayBuffer()) });
      }
      patchChat(id, { status: 'delivered' });
    } catch (err) {
      patchChat(id, { status: 'unconfirmed' });
      setError(friendlyError(err.message));
    } finally { setXfer(null); }
  }

  const bytes = new TextEncoder().encode(draft).length;
  const busy = ['listening', 'broadcasting', 'scanning', 'connecting', 'securing', 'hosting', 'joining'].includes(state);
  const st = STATE_TEXT[state] || STATE_TEXT.idle;
  const dt = direct && DIRECT_TEXT[direct.state];
  const soundRate = SOUND_BPS[band][near ? 'near' : 'far'];
  const idle = state === 'idle';

  return (
    <>
    <div className="columns">
      <section className="panel">
        <div className="panel-heading">
          <div className="panel-icon"><Radio size={19} /></div>
          <div>
            <h3>Pair nearby — talk over sound</h3>
            <p>Two devices pair, then send messages and files through their speakers and microphones — no internet needed for the data.</p>
          </div>
        </div>

        <div className="guide-step">
          <div className="guide-title"><span className="step-num">1</span> Choose the sound (both devices the same)</div>
          <div className="choice-grid two">
            {[['ultrasonic', Users, 'Silent', 'Inaudible 17.5–20 kHz · same room'], ['audible', PhoneCall, 'Long range', '1–6 kHz tones · fastest, carries farthest']].map(([k, Icon, t, s]) => (
              <button key={k} type="button" className={`choice ${band === k ? 'active' : ''}`} disabled={!idle} onClick={() => setBand(k)}>
                <Icon size={18} /><b>{t}</b><small>{s}</small>
              </button>
            ))}
          </div>
        </div>

        <div className="guide-step">
          <div className="guide-title"><span className="step-num">2</span> How do you pair?</div>
          <div className="choice-grid two">
            {[['sound', Waves, 'With sound', 'No internet · ~20 s'], ['code', KeyRound, 'With a code', 'Cloud · ~3 s']].map(([k, Icon, t, s]) => (
              <button key={k} type="button" className={`choice ${method === k ? 'active' : ''}`} disabled={!idle} onClick={() => setMethod(k)}>
                <Icon size={18} /><b>{t}</b><small>{s}</small>
              </button>
            ))}
          </div>
          <label className="adv-check" style={{ marginTop: 10 }}>
            <input type="checkbox" checked={channel === 'fast'} disabled={!idle} onChange={e => setChannel(e.target.checked ? 'fast' : 'sound')} />
            Also open a fast Wi-Fi/internet link after pairing (sound stays as backup)
          </label>
        </div>

        <div className="guide-step">
          <div className="guide-title"><span className="step-num">3</span> Pair the two devices</div>
          {idle && method === 'sound' && (<>
            <p className="hint">Hold the devices close, volume up. On <b>one</b> press <b>Broadcast</b>, on the <b>other</b> press <b>Find nearby device</b>.</p>
            <div className="link-row">
              <button type="button" className="secondary" onClick={() => begin('broadcast')}><Radio size={15} /> Broadcast</button>
              <button type="button" className="primary" style={{ marginTop: 0 }} onClick={() => begin('scan')}><Search size={15} /> Find nearby device</button>
            </div>
          </>)}
          {idle && method === 'code' && (<>
            <p className="hint">On <b>one</b> device press <b>Create code</b>. On the <b>other</b> type that code and press <b>Join</b>.</p>
            <div className="link-row">
              <button type="button" className="secondary" onClick={() => beginCode(true)}><KeyRound size={15} /> Create code</button>
              <input value={codeInput} onChange={e => setCodeInput(e.target.value)} placeholder="ABCD-EFGH" maxLength={9} autoCapitalize="characters" onKeyDown={e => { if (e.key === 'Enter') beginCode(false); }} />
              <button type="button" className="primary" style={{ marginTop: 0, width: 'auto' }} onClick={() => beginCode(false)}>Join</button>
            </div>
          </>)}
          {!idle && (
            <button type="button" className="secondary" style={{ marginTop: 8 }} onClick={disconnect}><Unlink size={15} /> {state === 'connected' ? 'Disconnect' : 'Cancel'}</button>
          )}
        </div>

        {code && (
          <div className="safety">
            <span>Pairing code</span>
            <b>{code}</b>
            <small>Type it on the other device. It works once, for 5 minutes. <button type="button" className="link-btn" onClick={() => navigator.clipboard?.writeText(code)}><Copy size={11} /> copy</button></small>
          </div>
        )}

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

        {state === 'connected' && !fast && (
          <div className="link-status connected">
            <Volume2 size={18} />
            <div>
              <b>Sound channel · {band === 'audible' ? 'long range' : 'silent'}, {near ? 'fast mode ⚡' : 'robust mode'}</b>
              <small>About {Math.round(soundRate / 8)} bytes/s. Switches between fast ({band === 'audible' ? 4 : 3} tones at once) and robust (1 strong tone) by itself.</small>
            </div>
          </div>
        )}

        {dt && (
          <div className={`link-status direct-${direct.state}`}>
            {direct.state === 'setting-up' ? <RefreshCw size={18} className="spin" />
              : fast ? (direct.route === 'local' ? <Wifi size={18} /> : <Globe size={18} />)
              : <Volume2 size={18} />}
            <div>
              <b>{dt[0]}{fast && (direct.route === 'local' ? ' · same Wi-Fi' : ' · peer-to-peer')}</b>
              <small>{direct.state === 'failed' && direct.reason ? direct.reason + ' Everything goes over sound.' : dt[1]}</small>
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
            <h3><span className="step-num">4</span> Chat &amp; files</h3>
            <p>{fast ? 'Fast link: instant messages, files up to 100 MB.' : `Over sound: messages of any length, files up to ${fmtSize(MAX_SOUND_FILE_BYTES)}. Send as many as you like — they queue.`}</p>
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
              <small>
                {m.via === 'sound' ? <Volume2 size={10} /> : <Zap size={10} />}
                {m.from === 'me' && m.status === 'sending' && <><Clock3 size={11} /> sending…</>}
                {m.from === 'me' && m.status === 'delivered' && <><CheckCheck size={11} /> delivered</>}
                {m.from === 'me' && m.status === 'unconfirmed' && <><AlertTriangle size={11} /> not confirmed</>}
              </small>
            </div>
          ))}
          {incoming && <div className="bubble them typing">receiving over sound… {incoming}</div>}
          {xfer && <div className={`bubble ${xfer.dir === 'in' ? 'them' : 'me'} typing`}>{xfer.dir === 'in' ? 'receiving' : 'sending'} file… {Math.round(100 * xfer.done / xfer.total)}%</div>}
          <div ref={chatEnd} />
        </div>

        <form onSubmit={send} className="chat-input">
          <input ref={fileInput} type="file" hidden onChange={e => { sendFile(e.target.files[0]); e.target.value = ''; }} />
          <button type="button" className="secondary attach" title="Send a file" disabled={state !== 'connected' || !!xfer} onClick={() => fileInput.current?.click()}><Paperclip size={16} /></button>
          <textarea
            rows="2"
            value={draft}
            onChange={e => setDraft(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) send(e); }}
            placeholder={state === 'connected' ? 'Type a message…' : 'Pair first'}
            disabled={state !== 'connected'}
            maxLength={MAX_MESSAGE_BYTES}
          />
          <button className="primary" disabled={state !== 'connected' || !draft.trim() || bytes > MAX_MESSAGE_BYTES}><Send size={15} /> Send</button>
        </form>
        <p className="hint">
          {fast ? <><Zap size={11} /> fast link</> : <>over sound · this message ≈ {fmtTime(Math.max(3, bytes * 8 / soundRate))}</>} · "delivered" means the other device confirmed it
        </p>
      </section>
    </div>
    <SignalScope bus={busRef.current} analyser={analyser} band={band} />
    </>
  );
}

function friendlyError(msg = '') {
  if (/No answer/i.test(msg)) return 'The other device stopped answering. Move closer, turn the volume up, or switch both devices to "Long range", then try again.';
  if (/Failed to fetch|not reachable/i.test(msg)) return 'Pairing with a code needs internet. Use "With sound" instead.';
  return msg;
}
