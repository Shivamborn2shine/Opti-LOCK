import React, { useEffect, useRef, useState } from 'react';
import {
  Radio, Users, PhoneCall, Link2, Unlink, Send, ShieldCheck, CheckCheck,
  AlertTriangle, Mic, RefreshCw, Clock3
} from 'lucide-react';
import { SonicLink, MAX_MESSAGE_BYTES, LINK_SAMPLE_RATE } from './sonicLink';

const STATE_TEXT = {
  idle: { title: 'Not connected', sub: 'Choose a sound, then connect.' },
  listening: { title: 'Waiting for the other device…', sub: 'Ask them to press Connect, with their speaker near your microphone.' },
  connecting: { title: 'Calling the other device…', sub: 'Sending a hello. Keep the devices close and the room quiet.' },
  securing: { title: 'Agreeing on a secret key…', sub: 'Almost there — exchanging keys over sound.' },
  connected: { title: 'Connected', sub: 'Messages are encrypted and sent as sound.' }
};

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
  const linkRef = useRef(null);
  const audioRef = useRef(null);                 // { ctx, stream, proc }
  const chatEnd = useRef(null);

  useEffect(() => () => stopAudio(), []);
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
        if (ev.type === 'state') { setState(ev.state); setSafety(ev.safetyCode); if (ev.state === 'connected') setError(''); }
        if (ev.type === 'message') { setIncoming(null); setChat(c => [...c, { id: Date.now() + Math.random(), from: 'them', text: ev.text }]); }
        if (ev.type === 'incoming') setIncoming(`${ev.part}/${ev.total}`);
        if (ev.type === 'error') setError(friendlyError(ev.message));
        if (ev.type === 'log') setLog(l => [...l.slice(-60), `${new Date().toLocaleTimeString()}  ${ev.text}`]);
      }
    });
    linkRef.current = link;
    if (import.meta.env.DEV) window.__liveLink = link; // test hook (dev builds only)
    return link;
  }

  async function begin(asInitiator) {
    setError('');
    try {
      await startAudio();
      const link = makeLink();
      if (asInitiator) link.connect(); else link.listen();
    } catch (e) {
      setError(/denied|NotAllowed|permission/i.test(e.message || e.name)
        ? 'Microphone access was blocked. Allow the microphone in the address bar and try again.'
        : e.message);
    }
  }

  function disconnect() {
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
      await linkRef.current.sendMessage(text);
      setChat(c => c.map(m => (m.id === id ? { ...m, status: 'delivered' } : m)));
    } catch (err) {
      setChat(c => c.map(m => (m.id === id ? { ...m, status: 'unconfirmed' } : m)));
      setError(friendlyError(err.message));
    } finally {
      setSending(false);
    }
  }

  const bytes = new TextEncoder().encode(draft).length;
  const busy = state === 'listening' || state === 'connecting' || state === 'securing';
  const st = STATE_TEXT[state] || STATE_TEXT.idle;

  return (
    <div className="columns">
      <section className="panel">
        <div className="panel-heading">
          <div className="panel-icon"><Radio size={19} /></div>
          <div>
            <h3>Live Link — chat over sound</h3>
            <p>Two devices connect through their speakers and microphones. No internet needed after the page loads.</p>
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
          <div className="guide-title"><span className="step-num">2</span> Connect the two devices</div>
          <p className="hint">Place the devices close together (under 1 m) with volume up. On <b>one</b> device press <b>Wait for connection</b>, then on the <b>other</b> press <b>Connect</b>.</p>
          {state === 'idle' ? (
            <div className="link-row">
              <button type="button" className="secondary" onClick={() => begin(false)}><Mic size={15} /> Wait for connection</button>
              <button type="button" className="primary" style={{ marginTop: 0 }} onClick={() => begin(true)}><Link2 size={15} /> Connect</button>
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
            <p>Short texts work best — about 6 s for a one-line message.</p>
          </div>
        </div>

        <div className="chat">
          {chat.length === 0 && !incoming && (
            <div className="chat-empty">{state === 'connected' ? 'Connected. Say hello!' : 'Messages appear here once the devices are connected.'}</div>
          )}
          {chat.map(m => (
            <div key={m.id} className={`bubble ${m.from}`}>
              <span>{m.text}</span>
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
          <div ref={chatEnd} />
        </div>

        <form onSubmit={send} className="chat-input">
          <textarea
            rows="2"
            value={draft}
            onChange={e => setDraft(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) send(e); }}
            placeholder={state === 'connected' ? 'Type a message…' : 'Connect first'}
            disabled={state !== 'connected'}
            maxLength={MAX_MESSAGE_BYTES}
          />
          <button className="primary" disabled={state !== 'connected' || sending || !draft.trim() || bytes > MAX_MESSAGE_BYTES}>
            {sending ? <><RefreshCw size={15} className="spin" /> Sending…</> : <><Send size={15} /> Send</>}
          </button>
        </form>
        <p className="hint">{bytes}/{MAX_MESSAGE_BYTES} bytes · one message at a time · "delivered" means the other device confirmed it</p>
      </section>
    </div>
  );
}

function friendlyError(msg = '') {
  if (/No answer/i.test(msg)) return 'The other device did not answer. Move closer, turn the volume up, or switch both devices to "Noisy room / far apart" and try again.';
  if (/limit reached/i.test(msg)) return 'This connection has sent its maximum number of packets. Disconnect and connect again.';
  return msg;
}
