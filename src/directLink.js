/**
 * DIRECT LINK — the fast channel that takes over after two devices pair over sound.
 *
 * Sound pairing (sonicLink.js) gives both devices the same secret without any server.
 * From it they derive a room ID and a sealing key. They then swap one WebRTC offer and one
 * answer, sealed with AES-GCM, through a tiny relay (the cloud /api/pair, or this browser's
 * storage in demo mode). After that every byte goes device-to-device: on the same Wi-Fi it
 * stays on the local network, otherwise it goes peer-to-peer over the internet.
 *
 * Security chain: sound proximity → ECDH key → sealed offer/answer (the relay can't read or
 * change them) → the DTLS fingerprints inside them lock the direct channel to the paired device.
 */
import { callFunction, configured } from './firebase';

const ICE_SERVERS = [{ urls: 'stun:stun.l.google.com:19302' }];
const CONNECT_TIMEOUT_MS = 30000;
const CHUNK = 16 * 1024;
export const MAX_FILE_BYTES = 100 * 1024 * 1024;

const b64 = (u8) => btoa(String.fromCharCode(...u8));
const unb64 = (s) => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const enc = new TextEncoder();
const dec = new TextDecoder();

export async function seal(key, roomId, kind, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: enc.encode(`${roomId}:${kind}`) }, key, enc.encode(JSON.stringify(obj))));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv); out.set(ct, 12);
  return b64(out);
}

export async function unseal(key, roomId, kind, blob) {
  try {
    const raw = unb64(blob);
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: raw.slice(0, 12), additionalData: enc.encode(`${roomId}:${kind}`) }, key, raw.slice(12));
    return JSON.parse(dec.decode(pt));
  } catch {
    throw new Error('Connection details failed the security check (not sealed by the paired device).');
  }
}

/** Relay for the two sealed setup messages. Cloud when configured, else same-browser storage. */
export function makeRelay(useCloud = configured) {
  if (useCloud) {
    return {
      name: 'cloud',
      put: (room, kind, blob) => callFunction('pair', { action: 'put', room, kind, blob }),
      async wait(room, kind, deadline, signal) {
        while (Date.now() < deadline && !signal?.aborted) {
          const { blob } = await callFunction('pair', { action: 'wait', room, kind });
          if (blob) return blob;
        }
        return null;
      }
    };
  }
  const k = (room, kind) => `optilock_pair_${room}_${kind}`;
  return {
    name: 'local',
    async put(room, kind, blob) { localStorage.setItem(k(room, kind), JSON.stringify({ blob, at: Date.now() })); },
    async wait(room, kind, deadline, signal) {
      while (Date.now() < deadline && !signal?.aborted) {
        const v = JSON.parse(localStorage.getItem(k(room, kind)) || 'null');
        if (v && Date.now() - v.at < 5 * 60_000) {
          if (kind === 'answer') { localStorage.removeItem(k(room, 'offer')); localStorage.removeItem(k(room, 'answer')); }
          return v.blob;
        }
        await new Promise(r => setTimeout(r, 300));
      }
      return null;
    }
  };
}

function iceDone(pc, maxMs = 2500) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise(resolve => {
    const t = setTimeout(resolve, maxMs);
    pc.addEventListener('icegatheringstatechange', () => {
      if (pc.iceGatheringState === 'complete') { clearTimeout(t); resolve(); }
    });
  });
}

/**
 * new DirectLink({ onEvent })
 *   onEvent: { type: 'state', state: 'setting-up'|'direct'|'failed'|'closed', route }
 *            { type: 'message', text } · { type: 'file', name, size, url }
 *            { type: 'progress', id, done, total, dir: 'in'|'out' }
 */
export class DirectLink {
  constructor({ onEvent = () => {} }) {
    this.emit = onEvent;
    this.pc = null;
    this.dc = null;
    this.pending = new Map(); // id → { ok, fail } (waiting for the other side's ack)
    this.rxFile = null;
    this.closed = false;
  }

  get open() { return this.dc?.readyState === 'open'; }

  async start({ roomId, key, offerer }, relay = makeRelay()) {
    this.emit({ type: 'state', state: 'setting-up', relay: relay.name });
    const deadline = Date.now() + CONNECT_TIMEOUT_MS;
    try {
      const pc = (this.pc = new RTCPeerConnection({ iceServers: ICE_SERVERS }));
      const opened = new Promise((resolve, reject) => {
        const use = (dc) => { this._wire(dc); dc.addEventListener('open', resolve, { once: true }); };
        if (offerer) use(pc.createDataChannel('opti-lock', { ordered: true }));
        else pc.addEventListener('datachannel', e => use(e.channel));
        pc.addEventListener('connectionstatechange', () => { if (pc.connectionState === 'failed') reject(new Error('ice failed')); });
      });

      if (offerer) {
        await pc.setLocalDescription(await pc.createOffer());
        await iceDone(pc);
        await relay.put(roomId, 'offer', await seal(key, roomId, 'offer', pc.localDescription.toJSON()));
        const ans = await relay.wait(roomId, 'answer', deadline);
        if (!ans) throw new Error('The other device did not finish setting up the fast link.');
        await pc.setRemoteDescription(await unseal(key, roomId, 'answer', ans));
      } else {
        const off = await relay.wait(roomId, 'offer', deadline);
        if (!off) throw new Error('The other device did not start the fast link.');
        await pc.setRemoteDescription(await unseal(key, roomId, 'offer', off));
        await pc.setLocalDescription(await pc.createAnswer());
        await iceDone(pc);
        await relay.put(roomId, 'answer', await seal(key, roomId, 'answer', pc.localDescription.toJSON()));
      }

      await Promise.race([opened, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), Math.max(1000, deadline - Date.now())))]);
      if (this.closed) return;
      this.emit({ type: 'state', state: 'direct', route: await this._route() });
    } catch (e) {
      if (this.closed) return;
      this._teardown();
      const msg = /timeout|ice failed/.test(e.message)
        ? 'The devices could not reach each other directly (different networks that block peer-to-peer).'
        : e.message;
      this.emit({ type: 'state', state: 'failed', reason: msg });
    }
  }

  /** 'local' when both devices are on the same network, 'internet' for peer-to-peer across networks. */
  async _route() {
    try {
      const stats = await this.pc.getStats();
      let pair;
      stats.forEach(s => { if (s.type === 'transport' && s.selectedCandidatePairId) pair = stats.get(s.selectedCandidatePairId); });
      if (!pair) stats.forEach(s => { if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pair = s; });
      const local = pair && stats.get(pair.localCandidateId);
      const remote = pair && stats.get(pair.remoteCandidateId);
      if (local?.candidateType === 'host' && remote?.candidateType === 'host') return 'local';
      return local ? 'internet' : 'unknown';
    } catch { return 'unknown'; }
  }

  _wire(dc) {
    this.dc = dc;
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = 1 << 20;
    dc.addEventListener('message', e => this._onData(e.data));
    dc.addEventListener('close', () => {
      if (this.closed) return;
      this._teardown();
      this.emit({ type: 'state', state: 'closed' });
    });
  }

  _onData(data) {
    if (typeof data !== 'string') { // file chunk
      const f = this.rxFile;
      if (!f) return;
      f.parts.push(data); f.got += data.byteLength;
      this.emit({ type: 'progress', id: f.id, done: f.got, total: f.size, dir: 'in' });
      return;
    }
    let m; try { m = JSON.parse(data); } catch { return; }
    if (m.t === 'msg') { this.emit({ type: 'message', text: String(m.text) }); this._raw({ t: 'ack', id: m.id }); }
    else if (m.t === 'ack') { this.pending.get(m.id)?.ok(); this.pending.delete(m.id); }
    else if (m.t === 'file') {
      if (!(m.size >= 0 && m.size <= MAX_FILE_BYTES)) return;
      this.rxFile = { id: m.id, name: String(m.name).slice(0, 200), size: m.size, mime: String(m.mime || ''), parts: [], got: 0 };
    } else if (m.t === 'file-end' && this.rxFile?.id === m.id) {
      const f = this.rxFile; this.rxFile = null;
      if (f.got !== f.size) return;
      const blob = new Blob(f.parts, { type: f.mime || 'application/octet-stream' });
      this.emit({ type: 'file', name: f.name, size: f.size, url: URL.createObjectURL(blob) });
      this._raw({ t: 'ack', id: m.id });
    } else if (m.t === 'bye') { this.close(true); }
  }

  _raw(obj) { if (this.open) this.dc.send(JSON.stringify(obj)); }

  _acked(id, ms) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error('No confirmation from the other device.')); }, ms);
      this.pending.set(id, {
        ok: () => { clearTimeout(t); resolve(); },
        fail: () => { clearTimeout(t); reject(new Error('Fast link closed before the other device confirmed.')); }
      });
    });
  }

  /** Resolves when the other device confirms it received the text. */
  async sendText(text) {
    if (!this.open) throw new Error('Fast link is not open.');
    const id = crypto.randomUUID();
    const ack = this._acked(id, 10000);
    this._raw({ t: 'msg', id, text });
    return ack;
  }

  /** Streams a file in 16 KB chunks; resolves when the other device has all of it. */
  async sendFile(file) {
    if (!this.open) throw new Error('Fast link is not open.');
    if (file.size > MAX_FILE_BYTES) throw new Error(`File too large (max ${MAX_FILE_BYTES / 1048576} MB).`);
    const id = crypto.randomUUID();
    this._raw({ t: 'file', id, name: file.name, size: file.size, mime: file.type });
    for (let off = 0; off < file.size; off += CHUNK) {
      if (!this.open) throw new Error('Fast link closed during transfer.');
      if (this.dc.bufferedAmount > 4 << 20) {
        await new Promise(r => this.dc.addEventListener('bufferedamountlow', r, { once: true }));
      }
      this.dc.send(await file.slice(off, off + CHUNK).arrayBuffer());
      this.emit({ type: 'progress', id, done: Math.min(file.size, off + CHUNK), total: file.size, dir: 'out' });
    }
    const ack = this._acked(id, 60000);
    this._raw({ t: 'file-end', id });
    await ack;
    return id;
  }

  _teardown() {
    try { this.dc?.close(); } catch (_) {}
    try { this.pc?.close(); } catch (_) {}
    this.dc = null; this.pc = null;
    for (const p of this.pending.values()) p.fail();
    this.pending.clear();
  }

  close(remote = false) {
    if (this.closed) return;
    if (!remote) { try { this._raw({ t: 'bye' }); } catch (_) {} }
    this.closed = true;
    this._teardown();
    this.emit({ type: 'state', state: 'closed', remote });
  }
}
