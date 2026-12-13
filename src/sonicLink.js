/**
 * SONIC-LINK — live, two-way, encrypted messaging over sound
 *
 * Layer 1  Modem      16-tone FSK (4 bits per 40 ms symbol = 100 bit/s raw)
 *                     Silent band 17.8–20.05 kHz, audible band 0.6–2.85 kHz,
 *                     150 Hz tone spacing, continuous phase.
 * Layer 2  Packets    preamble · header [type session seq len] · body [payload CRC-16]
 *                     Reed–Solomon over GF(16): header RS(14,8), body RS(15,11) blocks,
 *                     interleaved, scrambled. Each retry uses a different preamble +
 *                     scrambler so a "dead spot" in the room never hits the same tone twice.
 * Layer 3  Pairing    BEACON (broadcaster says "I'm here", repeated) → the other device hears it and
 *                     answers HELLO (pubkey A) → HELLO_ACK (pubkey B) → CONFIRM (encrypted) → ACK
 *                     ECDH P-256 → HKDF-SHA256 → AES-256-GCM session key.
 *                     Both screens show the same 6-digit safety code (detects a man in the middle).
 * Layer 4  Messages   DATA packets, encrypted + authenticated, chunked, each one ACKed
 *                     (ACKs are authenticated too). Lost packets are re-sent automatically.
 *
 * Half-duplex: a device ignores its own microphone while it is transmitting.
 */

import { goertzelMagnitude } from './sonicEngine.js';
import { rsEncode, rsDecode } from './rs16.js';

export const LINK_SAMPLE_RATE = 48000;
export const LINK_PROFILES = {
  ultrasonic: { key: 'ultrasonic', label: 'Silent (17.8–20 kHz)', base: 17800, step: 150 },
  audible: { key: 'audible', label: 'Audible (0.6–2.9 kHz)', base: 600, step: 150 }
};
const NT = 16;
const SYM_SAMPLES = 1920;        // 40 ms
const HOP = 240;                 // 5 ms
const SYM_HOPS = SYM_SAMPLES / HOP;
const WIN = 1200;                // 25 ms analysis window
// Four sync patterns (one per retry). Any two share at most one tone at any
// time shift, so the receiver can't confuse them or lock on at the wrong moment.
const PREAMBLES = [
  [10, 13, 2, 9, 14, 7, 3, 15],
  [2, 5, 1, 10, 14, 8, 0, 3],
  [14, 0, 13, 10, 6, 12, 3, 7],
  [6, 1, 5, 12, 4, 9, 2, 13]
];
const PRE_LEN = 8;
const SYNC_THRESHOLD = 0.42;
const HDR_DATA = 8, HDR_NSYM = 6;           // header: 4 bytes → RS(14,8)
const BLK_DATA = 11, BLK_NSYM = 4;          // body blocks: RS(15,11)
const HDR_SYMS = HDR_DATA + HDR_NSYM;
export const MAX_PAYLOAD = 120;
export const MAX_MESSAGE_BYTES = 600;
const CHUNK_BYTES = 96;

export const PKT = { HELLO: 1, HELLO_ACK: 2, CONFIRM: 3, DATA: 4, ACK: 5, BYE: 6, BEACON: 7 };
const PKT_NAME = Object.fromEntries(Object.entries(PKT).map(([k, v]) => [v, k]));

// ─── Layer 1/2: modem ──────────────────────────────────────────────────────
export function crc16(bytes) {
  let c = 0xffff;
  for (const b of bytes) {
    c ^= b << 8;
    for (let i = 0; i < 8; i++) c = c & 0x8000 ? ((c << 1) ^ 0x1021) & 0xffff : (c << 1) & 0xffff;
  }
  return c;
}

const SEEDS = [0xace1, 0x1d2c, 0x7f31, 0x52a9];
function scrambler(variant) {
  let x = SEEDS[variant];
  return () => { x ^= x << 7; x &= 0xffff; x ^= x >> 9; x ^= x << 8; x &= 0xffff; return x & 15; };
}
const toNibbles = (bytes) => bytes.flatMap(b => [b >> 4, b & 15]);
const toBytes = (nib) => { const out = []; for (let i = 0; i + 1 < nib.length; i += 2) out.push((nib[i] << 4) | nib[i + 1]); return out; };
const bodyBlocks = (len) => Math.ceil((2 * (len + 2)) / BLK_DATA);

export function packetSymbolCount(payloadLen) {
  return PRE_LEN + HDR_SYMS + bodyBlocks(payloadLen) * (BLK_DATA + BLK_NSYM);
}
export function packetDurationMs(payloadLen) {
  return packetSymbolCount(payloadLen) * SYM_SAMPLES / LINK_SAMPLE_RATE * 1000;
}

export function packetToSymbols({ type, session, seq, payload = new Uint8Array(0) }, variant = 0) {
  if (payload.length > MAX_PAYLOAD) throw new Error('Payload too large');
  const prn = scrambler(variant);
  const header = [type, session, seq, payload.length];
  const c = crc16([...header, ...payload]);
  const hdrNib = toNibbles(header).map(n => n ^ prn());
  const bodyNib = toNibbles([...payload, c >> 8, c & 0xff]).map(n => n ^ prn());
  const nb = bodyBlocks(payload.length);
  while (bodyNib.length < nb * BLK_DATA) bodyNib.push(0);
  const blocks = [];
  for (let b = 0; b < nb; b++) blocks.push(rsEncode(bodyNib.slice(b * BLK_DATA, (b + 1) * BLK_DATA), BLK_NSYM));
  const syms = [...PREAMBLES[variant], ...rsEncode(hdrNib, HDR_NSYM)];
  for (let col = 0; col < BLK_DATA + BLK_NSYM; col++) for (let b = 0; b < nb; b++) syms.push(blocks[b][col]); // interleave
  return syms;
}

export function modulate(symbols, profileKey = 'ultrasonic', amplitude = 0.6) {
  const p = LINK_PROFILES[profileKey];
  const ramp = 240;
  const n = symbols.length * SYM_SAMPLES;
  const out = new Float32Array(n + 480);
  let phase = 0;
  for (let s = 0; s < symbols.length; s++) {
    const w = 2 * Math.PI * (p.base + symbols[s] * p.step) / LINK_SAMPLE_RATE;
    for (let j = 0; j < SYM_SAMPLES; j++) {
      const i = s * SYM_SAMPLES + j;
      const env = i < ramp ? i / ramp : i > n - ramp ? Math.max(0, (n - i) / ramp) : 1;
      out[i] = amplitude * env * Math.sin(phase);
      phase += w;
    }
    phase %= 2 * Math.PI;
  }
  return out;
}

/** RS decode using tone confidence: plain first, then mark the shakiest tones as erasures. */
function softDecode(cw, conf, nsym) {
  const plain = rsDecode(cw, nsym);
  if (plain) return plain;
  const order = conf.map((c, i) => [c, i]).sort((a, b) => a[0] - b[0]).map(x => x[1]);
  for (let e = 1; e <= nsym; e++) {
    const d = rsDecode(cw, nsym, order.slice(0, e));
    if (d) return d;
  }
  return null;
}

/** Streaming demodulator for one frequency band. */
class BandReceiver {
  constructor(profile, onPacket) {
    this.p = profile;
    this.onPacket = onPacket;
    this.freqs = Array.from({ length: NT }, (_, k) => profile.base + k * profile.step);
    this.noise = 1e-7;
    this.reset();
  }

  reset() {
    this.win = new Float32Array(WIN);
    this.hop = 0;
    this.hist = new Map();   // hop index → { e: Float32Array(16), total }
    this.cand = null;        // sync candidate being refined
    this.frame = null;       // frame being decoded
  }

  get busy() { return !!this.frame || !!this.cand; }

  pushHop(samples) {
    this.win.copyWithin(0, HOP);
    this.win.set(samples, WIN - HOP);
    const e = new Float32Array(NT);
    let total = 0;
    for (let k = 0; k < NT; k++) {
      const m = goertzelMagnitude(this.win, this.freqs[k], LINK_SAMPLE_RATE);
      e[k] = m * m;
      total += e[k];
    }
    const h = this.hop++;
    this.hist.set(h, { e, total });
    this.hist.delete(h - 400);
    if (!this.frame) this.noise = total < this.noise * 4 ? this.noise * 0.99 + total * 0.01 : this.noise * 1.002;
    if (this.frame) this._readFrame(h); else this._sync(h);
  }

  _frac(h, k) {
    const x = this.hist.get(h);
    return x && x.total > 0 ? x.e[k] / x.total : 0;
  }

  _sync(h) {
    const s = h - (PRE_LEN - 1) * SYM_HOPS;
    if (!this.hist.has(s)) return;
    let energy = 0;
    for (let i = 0; i < PRE_LEN; i++) energy += this.hist.get(s + i * SYM_HOPS).total;
    const loud = energy / PRE_LEN > this.noise * 6;
    let score = 0, variant = 0;
    if (loud) {
      PREAMBLES.forEach((pre, v) => {
        let sc = 0;
        for (let i = 0; i < PRE_LEN; i++) sc += this._frac(s + i * SYM_HOPS, pre[i]);
        if (sc / PRE_LEN > score) { score = sc / PRE_LEN; variant = v; }
      });
    }
    if (score > SYNC_THRESHOLD) {
      if (!this.cand) this.cand = { scores: [] };
      this.cand.scores.push({ s, score, variant });
    }
    // Plateau finished (or long enough): lock onto its centre
    if (this.cand && (score <= SYNC_THRESHOLD || this.cand.scores.length >= 5)) {
      const best = Math.max(...this.cand.scores.map(x => x.score));
      const good = this.cand.scores.filter(x => x.score >= best - 0.06);
      const pick = good[Math.floor(good.length / 2)];
      this.cand = null;
      this.frame = { s: pick.s, variant: pick.variant, syms: [], conf: [], need: HDR_SYMS };
      this._readFrame(h);
    }
  }

  _symbolAt(idx) {
    // Sum neighbouring windows in the later part of the symbol (less echo from the previous one)
    const c = this.frame.s + (PRE_LEN + idx) * SYM_HOPS;
    const acc = new Float32Array(NT);
    for (const d of [0, 1]) {
      const x = this.hist.get(c + d);
      if (x) for (let k = 0; k < NT; k++) acc[k] += x.e[k];
    }
    let best = 0, second = 1;
    if (acc[1] > acc[0]) { best = 1; second = 0; }
    for (let k = 2; k < NT; k++) {
      if (acc[k] > acc[best]) { second = best; best = k; } else if (acc[k] > acc[second]) second = k;
    }
    return { best, conf: acc[best] / (acc[second] + 1e-12) };
  }

  _readFrame(h) {
    const f = this.frame;
    while (f.syms.length < f.need) {
      const centre = f.s + (PRE_LEN + f.syms.length) * SYM_HOPS;
      if (h < centre + 1) return;            // not received yet
      const sym = this._symbolAt(f.syms.length);
      f.syms.push(sym.best); f.conf.push(sym.conf);
      if (f.syms.length === HDR_SYMS) {
        const hdr = softDecode(f.syms.slice(), f.conf.slice(), HDR_NSYM);
        if (!hdr) { this.frame = null; this.onPacket(null, this.p.key, 'header'); return; }
        f.prn = scrambler(f.variant);
        const header = toBytes(hdr.map(n => n ^ f.prn()));
        if (header[3] > MAX_PAYLOAD || !PKT_NAME[header[0]]) { this.frame = null; return; }
        f.header = header;
        f.blocks = bodyBlocks(header[3]);
        f.need = HDR_SYMS + f.blocks * (BLK_DATA + BLK_NSYM);
      }
    }
    this.frame = null;
    // De-interleave and repair each body block
    const body = [];
    for (let b = 0; b < f.blocks; b++) {
      const cw = [], cf = [];
      for (let col = 0; col < BLK_DATA + BLK_NSYM; col++) {
        const i = HDR_SYMS + col * f.blocks + b;
        cw.push(f.syms[i]); cf.push(f.conf[i]);
      }
      const d = softDecode(cw, cf, BLK_NSYM);
      if (!d) { this.onPacket(null, this.p.key, 'body'); return; }
      body.push(...d);
    }
    const [type, session, seq, len] = f.header;
    const bytes = toBytes(body.slice(0, 2 * (len + 2)).map(n => n ^ f.prn()));
    const payload = bytes.slice(0, len);
    if (crc16([...f.header, ...payload]) !== ((bytes[len] << 8) | bytes[len + 1])) { this.onPacket(null, this.p.key, 'crc'); return; }
    this.onPacket({ type, session, seq, variant: f.variant, payload: Uint8Array.from(payload) }, this.p.key);
  }
}

export class LinkDemodulator {
  constructor(onPacket, profileKeys = Object.keys(LINK_PROFILES)) {
    this.bands = profileKeys.map(k => new BandReceiver(LINK_PROFILES[k], onPacket));
    this.pending = new Float32Array(0);
  }
  get busy() { return this.bands.some(b => b.busy); }
  reset() { this.bands.forEach(b => b.reset()); this.pending = new Float32Array(0); }
  push(samples) {
    const buf = new Float32Array(this.pending.length + samples.length);
    buf.set(this.pending); buf.set(samples, this.pending.length);
    let off = 0;
    for (; off + HOP <= buf.length; off += HOP) {
      const hop = buf.subarray(off, off + HOP);
      for (const b of this.bands) b.pushHop(hop);
    }
    this.pending = buf.slice(off);
  }
}

// ─── Layer 3/4 crypto helpers ──────────────────────────────────────────────
const P256_P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const P256_B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;
const toBig = (bytes) => BigInt('0x' + Array.from(bytes, b => b.toString(16).padStart(2, '0')).join(''));
const toBytes32 = (n) => Uint8Array.from(n.toString(16).padStart(64, '0').match(/../g), h => parseInt(h, 16));
function modPow(b, e, m) { let r = 1n; b %= m; while (e > 0n) { if (e & 1n) r = r * b % m; b = b * b % m; e >>= 1n; } return r; }

function compressPoint(raw65) {
  const out = new Uint8Array(33);
  out[0] = (raw65[64] & 1) ? 3 : 2;
  out.set(raw65.slice(1, 33), 1);
  return out;
}
function decompressPoint(c33) {
  const x = toBig(c33.slice(1));
  const p = P256_P;
  const y2 = ((x * x % p) * x - 3n * x + P256_B) % p;
  let y = modPow((y2 + p) % p, (p + 1n) / 4n, p);
  if (Number(y & 1n) !== (c33[0] & 1)) y = p - y;
  const out = new Uint8Array(65);
  out[0] = 4; out.set(toBytes32(x), 1); out.set(toBytes32(y), 33);
  return out;
}

const subtle = () => globalThis.crypto.subtle;
const enc = new TextEncoder();
const dec = new TextDecoder();

function nonce(dir, kind, seq) {
  const n = new Uint8Array(12);
  n[0] = dir; n[1] = kind; n[11] = seq;
  return n;
}

// ─── Layer 3/4: link session ───────────────────────────────────────────────
const realClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (t) => clearTimeout(t)
};

/**
 * new SonicLink({ transmit, onEvent, profile })
 *   transmit(Float32Array) → Promise resolved when the sound finished playing
 *   onEvent({ type, ... })  'state' | 'message' | 'progress' | 'log' | 'error'
 * Feed microphone audio (48 kHz mono) with link.feed(samples).
 */
export class SonicLink {
  constructor({ transmit, onEvent = () => {}, profile = 'ultrasonic', clock = realClock, retries = 6 }) {
    this.transmitFn = transmit;
    this.emit = onEvent;
    this.profile = profile;
    this.clock = clock;
    this.retries = retries;
    this.demod = new LinkDemodulator((pkt, band, err) => this._onPacket(pkt, band, err));
    this.txChain = Promise.resolve();
    this.muted = false;
    this.waiters = [];
    this._resetSession();
  }

  _resetSession() {
    this.state = 'idle';
    this.role = null;
    this.session = 0;
    this.key = null;
    this.safetyCode = null;
    this.txSeq = 0;
    this.rxSeen = new Set();
    this.lastHelloAck = null;
    this.pairMaterial = null;
    this.inbox = new Map(); // msgId → { total, parts }
    this.msgCounter = 0;
  }

  _setState(state, extra = {}) {
    this.state = state;
    this.emit({ type: 'state', state, safetyCode: this.safetyCode, role: this.role, ...extra });
  }

  _log(text) { this.emit({ type: 'log', text }); }

  feed(samples) { if (!this.muted) this.demod.push(samples); }

  // ── transmit (serialised; mutes own mic while sending) ──
  _send(pkt, variant = 0) {
    const run = async () => {
      // Turnaround gap: give the other device time to switch its microphone back on
      const gap = (this.lastRxAt || 0) + 350 - this.clock.now();
      if (gap > 0) await new Promise(r => this.clock.setTimeout(r, gap));
      // Listen before talk: never start while the other device is mid-packet (max 12 s)
      for (let waited = 0; this.demod.busy && waited < 12000; waited += 200) {
        await new Promise(r => this.clock.setTimeout(r, 200));
      }
      const pcm = modulate(packetToSymbols({ session: this.session, ...pkt }, variant % 4), this.txProfile || this.profile);
      this.muted = true;
      this._log(`→ ${PKT_NAME[pkt.type]}${pkt.type === PKT.DATA || pkt.type === PKT.ACK ? ' #' + pkt.seq : ''} (${(pcm.length / LINK_SAMPLE_RATE).toFixed(1)} s)`);
      try { await this.transmitFn(pcm); } finally {
        await new Promise(r => this.clock.setTimeout(r, 150)); // let room echo die out
        this.demod.reset();
        this.muted = false;
      }
    };
    this.txChain = this.txChain.then(run, run);
    return this.txChain;
  }

  _reply(pkt, variant = 0) { return this._send(pkt, variant); }

  /** Send pkt and wait for a matching reply, re-sending on timeout. */
  async _sendReliable(pkt, match, replyPayloadLen) {
    for (let attempt = 1; attempt <= this.retries; attempt++) {
      if (this.state === 'idle') throw new Error('Disconnected');
      if (attempt > 1) {
        this._log(`↻ retry ${attempt}/${this.retries}`);
        // random back-off so two devices that collided don't collide again
        await new Promise(r => this.clock.setTimeout(r, 300 + Math.random() * 2500));
      }
      const got = this._waitFor(match);
      await this._send(pkt, attempt - 1);
      const reply = await Promise.race([got.promise, this._timeout(packetDurationMs(replyPayloadLen) + 1500 + Math.random() * 500)]);
      if (reply) return reply;
      got.cancel();
    }
    throw new Error('No answer from the other device');
  }

  _waitFor(match) {
    let w;
    const promise = new Promise(resolve => { w = { match, resolve }; this.waiters.push(w); });
    return { promise, cancel: () => { this.waiters = this.waiters.filter(x => x !== w); } };
  }

  _timeout(ms) {
    // Extend the deadline while a packet is still arriving
    return new Promise(resolve => {
      const check = () => (this.demod.busy ? this.clock.setTimeout(check, 400) : resolve(null));
      this.clock.setTimeout(check, ms);
    });
  }

  // ── public API ──
  /** Start listening for a device that wants to connect. */
  listen() {
    this._resetSession();
    this.role = 'responder';
    this._setState('listening');
  }

  /**
   * Pairing, broadcaster side: repeat a short BEACON every few seconds until a nearby
   * device answers with HELLO (then the normal key exchange runs).
   */
  broadcast(intervalMs = 3000) {
    this._resetSession();
    this.role = 'responder';
    this.session = 1 + Math.floor(Math.random() * 254);
    this.txProfile = this.profile;
    this._setState('broadcasting');
    const token = (this.beaconToken = {});
    const loop = async () => {
      while (this.state === 'broadcasting' && this.beaconToken === token) {
        await this._send({ type: PKT.BEACON, seq: 0 });
        // random spacing: leaves the other device room to answer, avoids lock-step with others
        await new Promise(r => this.clock.setTimeout(r, intervalMs + Math.random() * 1500));
      }
    };
    loop();
  }

  /** Pairing, joining side: listen for a broadcaster's BEACON, then connect to it automatically. */
  scan() {
    this._resetSession();
    this.role = 'initiator';
    this._setState('scanning');
  }

  /** Actively connect to a listening device (or to the broadcaster we heard). */
  async connect(session = null, band = null) {
    this._resetSession();
    this.role = 'initiator';
    this.session = session || 1 + Math.floor(Math.random() * 254);
    this.txProfile = band || this.profile;
    this._setState('connecting');
    try {
      this.keys = await subtle().generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
      this.myPub = compressPoint(new Uint8Array(await subtle().exportKey('raw', this.keys.publicKey)));
      const reply = await this._sendReliable({ type: PKT.HELLO, seq: 0, payload: this.myPub },
        p => p.type === PKT.HELLO_ACK, 33);
      await this._deriveKey(reply.payload, this.myPub, reply.payload);
      this._setState('securing');
      const confirm = await this._encrypt(0, PKT.CONFIRM, enc.encode('SONIC-LINK-OK'));
      await this._sendReliable({ type: PKT.CONFIRM, seq: 0, payload: confirm }, p => p.type === PKT.ACK && p.seq === 0, 8);
      this.txSeq = 1;
      this._setState('connected');
    } catch (e) {
      this._fail(e);
    }
  }

  /** Send a text message (encrypted, chunked, acknowledged). */
  async sendMessage(text) {
    if (this.state !== 'connected') throw new Error('Not connected');
    const bytes = enc.encode(text);
    if (bytes.length > MAX_MESSAGE_BYTES) throw new Error(`Message too long (max ${MAX_MESSAGE_BYTES} bytes)`);
    const id = (this.msgCounter++) & 0xff;
    const total = Math.max(1, Math.ceil(bytes.length / CHUNK_BYTES));
    for (let i = 0; i < total; i++) {
      if (this.txSeq > 255) throw new Error('Session limit reached — reconnect to continue');
      const seq = this.txSeq++;
      const plain = new Uint8Array([id, i, total, ...bytes.slice(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES)]);
      const payload = await this._encrypt(seq, PKT.DATA, plain);
      this.emit({ type: 'progress', id, part: i + 1, total });
      await this._sendReliable({ type: PKT.DATA, seq, payload }, p => p.type === PKT.ACK && p.seq === seq, 8);
    }
    return id;
  }

  /**
   * Secrets for a faster second channel (e.g. WebRTC), derived from the same sound key exchange.
   * roomId: 32 hex chars both devices compute independently (never sent over sound).
   * key: AES-GCM key for sealing that channel's setup data.
   */
  async pairing() {
    if (!this.pairMaterial) throw new Error('Not paired');
    const { hk, salt } = this.pairMaterial;
    const bits = new Uint8Array(await subtle().deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode('opti-lock pair v1') }, hk, 384));
    const roomId = Array.from(bits.slice(0, 16), b => b.toString(16).padStart(2, '0')).join('');
    const key = await subtle().importKey('raw', bits.slice(16), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    return { roomId, key, offerer: this.role === 'responder' };
  }

  disconnect() {
    this.beaconToken = null;
    for (const w of this.waiters) w.resolve(null);
    this.waiters = [];
    this._resetSession();
    this._setState('idle');
  }

  _fail(e) {
    this.emit({ type: 'error', message: e.message || String(e) });
    this._resetSession();
    this._setState('idle');
  }

  // ── crypto ──
  async _deriveKey(peerPub, pubA, pubB) {
    const peer = await subtle().importKey('raw', decompressPoint(peerPub), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    const secret = new Uint8Array(await subtle().deriveBits({ name: 'ECDH', public: peer }, this.keys.privateKey, 256));
    const [A, B] = this.role === 'initiator' ? [this.myPub, peerPub] : [peerPub, this.myPub];
    const salt = new Uint8Array([this.session, ...A, ...B]);
    const hk = await subtle().importKey('raw', secret, 'HKDF', false, ['deriveKey', 'deriveBits']);
    this.pairMaterial = { hk, salt };
    this.key = await subtle().deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode('sonic-link v1 key') },
      hk, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const sas = new Uint8Array(await subtle().deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode('sonic-link v1 sas') }, hk, 32));
    const n = ((sas[0] << 16) | (sas[1] << 8) | sas[2]) % 1000000;
    this.safetyCode = String(n).padStart(6, '0').replace(/(\d{3})(\d{3})/, '$1 $2');
  }

  get dir() { return this.role === 'initiator' ? 0 : 1; }

  async _encrypt(seq, kind, plain, dir = this.dir) {
    return new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv: nonce(dir, kind, seq), tagLength: 64 }, this.key, plain));
  }

  async _decrypt(seq, kind, data, dir = 1 - this.dir) {
    try {
      return new Uint8Array(await subtle().decrypt({ name: 'AES-GCM', iv: nonce(dir, kind, seq), tagLength: 64 }, this.key, data));
    } catch (_) { return null; }
  }

  async _sendAck(seq, variant) {
    const payload = await this._encrypt(seq, PKT.ACK, new Uint8Array(0));
    return this._reply({ type: PKT.ACK, seq, payload }, variant);
  }

  // ── receive path ──
  async _onPacket(pkt, band, err) {
    this.lastRxAt = this.clock.now();
    if (!pkt) { this._log(`✗ damaged packet (${err})`); return; }
    this._log(`← ${PKT_NAME[pkt.type]}${pkt.type === PKT.DATA || pkt.type === PKT.ACK ? ' #' + pkt.seq : ''} (${band})`);

    // Joiner: a broadcaster nearby — connect to it on the band we heard it
    if (pkt.type === PKT.BEACON) {
      if (this.state === 'scanning' && this.role === 'initiator') {
        this.emit({ type: 'found', band });
        this.connect(pkt.session, band);
      }
      return;
    }

    // Responder: accept a new HELLO while listening/broadcasting, or a repeated HELLO of our session
    if (pkt.type === PKT.HELLO && this.role === 'responder') {
      const open = this.state === 'listening' || (this.state === 'broadcasting' && pkt.session === this.session);
      if (open && pkt.payload.length === 33) {
        this.beaconToken = null;
        this.state = 'securing'; // claim synchronously so a repeated HELLO can't start a 2nd exchange
        this.session = pkt.session;
        this.txProfile = band;            // answer on the band we were called on
        this.keys = await subtle().generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
        this.myPub = compressPoint(new Uint8Array(await subtle().exportKey('raw', this.keys.publicKey)));
        await this._deriveKey(pkt.payload, pkt.payload, this.myPub);
        this.lastHelloAck = { type: PKT.HELLO_ACK, seq: 0, payload: this.myPub };
        this._setState('securing');
      }
      if (pkt.session === this.session && this.lastHelloAck) this._reply(this.lastHelloAck, pkt.variant);
      return;
    }
    if (!this.session || pkt.session !== this.session) return; // someone else's conversation

    // Initiator side matches replies here
    for (const w of [...this.waiters]) {
      if (w.match(pkt)) {
        if (pkt.type === PKT.ACK && !(await this._decrypt(pkt.seq, PKT.ACK, pkt.payload))) continue; // forged ACK
        this.waiters = this.waiters.filter(x => x !== w);
        w.resolve(pkt);
        return;
      }
    }

    if (pkt.type === PKT.CONFIRM && this.key) {
      const ok = await this._decrypt(0, PKT.CONFIRM, pkt.payload);
      if (ok && dec.decode(ok) === 'SONIC-LINK-OK') {
        if (this.state !== 'connected') { this.txSeq = 1; this._setState('connected'); }
        this._sendAck(0, pkt.variant);
      }
      return;
    }

    if (pkt.type === PKT.DATA && this.state === 'connected') {
      const plain = await this._decrypt(pkt.seq, PKT.DATA, pkt.payload);
      if (!plain) { this._log('✗ message failed authentication — ignored'); return; }
      if (!this.rxSeen.has(pkt.seq)) {
        this.rxSeen.add(pkt.seq);
        const [id, idx, total] = plain;
        const entry = this.inbox.get(id) || { total, parts: [] };
        entry.parts[idx] = plain.slice(3);
        this.inbox.set(id, entry);
        const have = entry.parts.filter(Boolean).length;
        if (have === entry.total) {
          const all = new Uint8Array(entry.parts.reduce((s, p) => s + p.length, 0));
          let o = 0; for (const p of entry.parts) { all.set(p, o); o += p.length; }
          this.inbox.delete(id);
          this.emit({ type: 'message', text: dec.decode(all) });
        } else {
          this.emit({ type: 'incoming', part: have, total: entry.total });
        }
      }
      this._sendAck(pkt.seq, pkt.variant); // always ACK (the previous ACK may have been lost)
    }
  }
}
