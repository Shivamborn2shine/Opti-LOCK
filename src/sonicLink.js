/**
 * SONIC-LINK — live, two-way, encrypted data over sound
 *
 * Layer 1  Modem      16-tone FSK per carrier, 40 ms symbols (4 bits per carrier per symbol).
 *                     far    : 1 carrier, 17.8–20.05 kHz, 150 Hz spacing  →  100 bit/s, longest range
 *                     near   : 3 carriers in 17.5–20 kHz, 50 Hz spacing   →  300 bit/s, inaudible
 *                     long   : 1 carrier 0.6–2.85 kHz (robust) or 4 carriers 1–5.9 kHz, 75 Hz spacing
 *                              (≈ 400 bit/s raw) — where phone speakers/mics are strongest and air
 *                              absorption is lowest, so it carries farthest
 *                     The sender picks near/far per burst from how well the last bursts got through.
 * Layer 2  Packets    preamble · header [type session seq len] · body [payload CRC-16]
 *                     Reed–Solomon over GF(16): header RS(14,8), body RS(15,11) blocks,
 *                     interleaved, scrambled. Each retry uses a different preamble + scrambler.
 * Layer 3  Pairing    BEACON (broadcaster, repeated) → HELLO (pubkey A) → HELLO_ACK (pubkey B)
 *                     → CONFIRM (encrypted) → ACK.  ECDH P-256 → HKDF-SHA256 → AES-256-GCM.
 *                     (Or: public keys swapped through the cloud with a pairing code — attachPeer.)
 * Layer 4  Stream     Messages and files of any size, queued. Chunks go out in bursts of up to
 *                     4 packets; the receiver answers each burst with ONE authenticated ACK
 *                     (cumulative + bitmap) and only missing chunks are re-sent. 32-bit counters,
 *                     so a session never runs out.
 *
 * Half-duplex: a device ignores its own microphone while it is transmitting.
 */

import { goertzelMagnitude } from './sonicEngine.js';
import { rsEncode, rsDecode } from './rs16.js';

export const LINK_SAMPLE_RATE = 48000;
export const LINK_PROFILES = {
  ultrasonic: { key: 'ultrasonic', label: 'Silent · far', bases: [17800], step: 150 },
  ultrafast: { key: 'ultrafast', label: 'Silent · near (3× faster)', bases: [17500, 18350, 19200], step: 50 },
  audible: { key: 'audible', label: 'Long range · robust', bases: [600], step: 150 },
  audiblefast: { key: 'audiblefast', label: 'Long range · fast', bases: [1000, 2250, 3500, 4750], step: 75 }
};
const FAST_OF = { ultrasonic: 'ultrafast', audible: 'audiblefast' };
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
const CHUNK_BYTES = 104;                    // + 6 header + 8 tag = 118 ≤ MAX_PAYLOAD
const WINDOW = 4;                           // packets per burst
const MAX_TRIES = 8;                        // per packet
export const MAX_MESSAGE_BYTES = 20000;     // texts: practically unlimited
export const MAX_SOUND_FILE_BYTES = 512 * 1024;

// DATA_END = last packet of a burst; DATA_MORE1..3 = data with 1–3 more packets still coming
export const PKT = { HELLO: 1, HELLO_ACK: 2, CONFIRM: 3, DATA: 4, ACK: 5, BYE: 6, BEACON: 7, DATA_END: 8, DATA_MORE1: 9, DATA_MORE2: 10, DATA_MORE3: 11 };
const isData = (t) => t === PKT.DATA || (t >= PKT.DATA_END && t <= PKT.DATA_MORE3);
const remainingAfter = (t) => (t > PKT.DATA_END ? t - PKT.DATA_END : t === PKT.DATA ? 1 : 0);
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
const carriersOf = (profileKey) => LINK_PROFILES[profileKey].bases.length;

export function packetSymbolCount(payloadLen, carriers = 1) {
  return PRE_LEN + Math.ceil((HDR_SYMS + bodyBlocks(payloadLen) * (BLK_DATA + BLK_NSYM)) / carriers);
}
export function packetDurationMs(payloadLen, carriers = 1) {
  return packetSymbolCount(payloadLen, carriers) * SYM_SAMPLES / LINK_SAMPLE_RATE * 1000;
}

/** Header + interleaved body as 4-bit values (no preamble). */
function packetNibbles({ type, session, seq, payload = new Uint8Array(0) }, variant) {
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
  const out = rsEncode(hdrNib, HDR_NSYM);
  for (let col = 0; col < BLK_DATA + BLK_NSYM; col++) for (let b = 0; b < nb; b++) out.push(blocks[b][col]); // interleave
  return out;
}

/** One entry per 40 ms symbol: the tone index for each carrier. */
export function packetToFrames(pkt, variant = 0, carriers = 1) {
  const data = packetNibbles(pkt, variant);
  const frames = PREAMBLES[variant].map(t => Array(carriers).fill(t));
  for (let i = 0; i < data.length; i += carriers) frames.push(Array.from({ length: carriers }, (_, c) => data[i + c] ?? 0));
  return frames;
}
export function packetToSymbols(pkt, variant = 0) {
  return packetToFrames(pkt, variant, 1).map(f => f[0]);
}

export function modulate(frames, profileKey = 'ultrasonic', amplitude = 0.6) {
  const p = LINK_PROFILES[profileKey];
  const C = p.bases.length;
  const amp = amplitude / Math.sqrt(C);    // several carriers share the power; peaks stay below 1
  const ramp = 240;
  const n = frames.length * SYM_SAMPLES;
  const out = new Float32Array(n + 480);
  const phase = new Float64Array(C);
  for (let s = 0; s < frames.length; s++) {
    const f = typeof frames[s] === 'number' ? [frames[s]] : frames[s];
    for (let c = 0; c < C; c++) {
      const w = 2 * Math.PI * (p.bases[c] + f[c] * p.step) / LINK_SAMPLE_RATE;
      let ph = phase[c];
      for (let j = 0; j < SYM_SAMPLES; j++) {
        const i = s * SYM_SAMPLES + j;
        const env = i < ramp ? i / ramp : i > n - ramp ? Math.max(0, (n - i) / ramp) : 1;
        out[i] += amp * env * Math.sin(ph);
        ph += w;
      }
      phase[c] = ph % (2 * Math.PI);
    }
  }
  return out;
}

/** RS decode using tone confidence: plain first, then mark the shakiest tones as erasures. */
function softDecode(cw, conf, nsym, stats) {
  const fixed = (d) => { if (stats) for (let i = 0; i < d.length; i++) if (d[i] !== cw[i]) stats.fixed++; return d; };
  const plain = rsDecode(cw, nsym);
  if (plain) return fixed(plain);
  const order = conf.map((c, i) => [c, i]).sort((a, b) => a[0] - b[0]).map(x => x[1]);
  for (let e = 1; e <= nsym; e++) {
    const d = rsDecode(cw, nsym, order.slice(0, e));
    if (d) return fixed(d);
  }
  return null;
}

/** Streaming demodulator for one profile (one or more carriers). */
class BandReceiver {
  constructor(profile, onPacket, trace = null) {
    this.p = profile;
    this.trace = trace;          // optional: live decoder events for the visualiser
    this.C = profile.bases.length;
    this.onPacket = onPacket;
    this.freqs = profile.bases.flatMap(b => Array.from({ length: NT }, (_, k) => b + k * profile.step));
    // Noise floor = the quietest moment of the last ~3 s (minimum statistics). It can't be
    // dragged up by long transmissions, and it survives reset() after our own transmit.
    this.blocks = [];
    this.blockMin = Infinity;
    this.blockN = 0;
    this.noise = 1e-7;
    this.reset();
  }

  reset() {
    this.win = new Float32Array(WIN);
    this.hop = 0;
    this.hist = new Map();   // hop index → { e: Float32Array(16·C), tot: per-carrier totals, total }
    this.cand = null;        // sync candidate being refined
    this.frame = null;       // frame being decoded
  }

  get busy() { return !!this.frame || !!this.cand; }

  pushHop(samples) {
    this.win.copyWithin(0, HOP);
    this.win.set(samples, WIN - HOP);
    const e = new Float32Array(NT * this.C);
    const tot = new Float32Array(this.C);
    let total = 0;
    for (let i = 0; i < e.length; i++) {
      const m = goertzelMagnitude(this.win, this.freqs[i], LINK_SAMPLE_RATE);
      e[i] = m * m;
      tot[(i / NT) | 0] += e[i];
      total += e[i];
    }
    const h = this.hop++;
    this.hist.set(h, { e, tot, total });
    this.hist.delete(h - 400);
    this.blockMin = Math.min(this.blockMin, total);
    if (++this.blockN >= 50) {
      this.blocks.push(this.blockMin);
      if (this.blocks.length > 12) this.blocks.shift();
      this.blockMin = Infinity; this.blockN = 0;
    }
    this.noise = Math.max(1e-12, this.blocks.length ? Math.min(...this.blocks, this.blockMin) : this.blockMin);
    if (this.frame) this._readFrame(h); else this._sync(h);
  }

  _frac(h, c, k) {
    const x = this.hist.get(h);
    return x && x.tot[c] > 0 ? x.e[c * NT + k] / x.tot[c] : 0;
  }

  _sync(h) {
    const s = h - (PRE_LEN - 1) * SYM_HOPS;
    if (!this.hist.has(s)) return;
    let energy = 0;
    for (let i = 0; i < PRE_LEN; i++) energy += this.hist.get(s + i * SYM_HOPS).total;
    const loud = energy / PRE_LEN > this.noise * 8;
    let score = 0, variant = 0;
    if (loud) {
      PREAMBLES.forEach((pre, v) => {
        let sc = 0;
        for (let i = 0; i < PRE_LEN; i++) for (let c = 0; c < this.C; c++) sc += this._frac(s + i * SYM_HOPS, c, pre[i]);
        sc /= PRE_LEN * this.C;
        if (sc > score) { score = sc; variant = v; }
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
      this.frame = { s: pick.s, variant: pick.variant, syms: [], conf: [], need: HDR_SYMS, stats: { fixed: 0 } };
      this.trace?.({ t: 'sync', band: this.p.key, variant: pick.variant, score: pick.score });
      this._readFrame(h);
    }
  }

  /** Best tone per carrier for data symbol `idx`. */
  _symbolAt(idx) {
    // Sum neighbouring windows in the later part of the symbol (less echo from the previous one)
    const ctr = this.frame.s + (PRE_LEN + idx) * SYM_HOPS;
    const acc = new Float32Array(NT * this.C);
    for (const d of [0, 1]) {
      const x = this.hist.get(ctr + d);
      if (x) for (let k = 0; k < acc.length; k++) acc[k] += x.e[k];
    }
    const out = [];
    for (let c = 0; c < this.C; c++) {
      const o = c * NT;
      let best = 0, second = 1;
      if (acc[o + 1] > acc[o]) { best = 1; second = 0; }
      for (let k = 2; k < NT; k++) {
        if (acc[o + k] > acc[o + best]) { second = best; best = k; } else if (acc[o + k] > acc[o + second]) second = k;
      }
      out.push({ best, conf: acc[o + best] / (acc[o + second] + 1e-12) });
    }
    return out;
  }

  _readFrame(h) {
    const f = this.frame;
    while (f.syms.length < f.need) {
      const si = Math.floor(f.syms.length / this.C);
      const centre = f.s + (PRE_LEN + si) * SYM_HOPS;
      if (h < centre + 1) return;            // not received yet
      const tones = this._symbolAt(si);
      for (const t of tones) { f.syms.push(t.best); f.conf.push(t.conf); }
      this.trace?.({ t: 'sym', band: this.p.key, i: si, tones: tones.map(t => t.best), conf: tones.map(t => t.conf), part: f.header ? 'body' : 'hdr', of: Math.ceil(f.need / this.C) });
      if (!f.header && f.syms.length >= HDR_SYMS) {
        const hdr = softDecode(f.syms.slice(0, HDR_SYMS), f.conf.slice(0, HDR_SYMS), HDR_NSYM, f.stats);
        if (!hdr) { this.frame = null; this.trace?.({ t: 'pkt', band: this.p.key, ok: false, err: 'header' }); this.onPacket(null, this.p.key, 'header'); return; }
        f.prn = scrambler(f.variant);
        const header = toBytes(hdr.map(n => n ^ f.prn()));
        if (header[3] > MAX_PAYLOAD || !PKT_NAME[header[0]]) { this.frame = null; this.trace?.({ t: 'pkt', band: this.p.key, ok: false, err: 'noise' }); return; }
        this.trace?.({ t: 'hdr', band: this.p.key, type: PKT_NAME[header[0]], seq: header[2], len: header[3] });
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
      const d = softDecode(cw, cf, BLK_NSYM, f.stats);
      if (!d) { this.trace?.({ t: 'pkt', band: this.p.key, ok: false, err: 'body', fixed: f.stats.fixed }); this.onPacket(null, this.p.key, 'body'); return; }
      body.push(...d);
    }
    const [type, session, seq, len] = f.header;
    const bytes = toBytes(body.slice(0, 2 * (len + 2)).map(n => n ^ f.prn()));
    const payload = bytes.slice(0, len);
    if (crc16([...f.header, ...payload]) !== ((bytes[len] << 8) | bytes[len + 1])) { this.trace?.({ t: 'pkt', band: this.p.key, ok: false, err: 'crc', fixed: f.stats.fixed }); this.onPacket(null, this.p.key, 'crc'); return; }
    this.trace?.({ t: 'pkt', band: this.p.key, ok: true, type: PKT_NAME[type], seq, len, fixed: f.stats.fixed, bytes: payload.slice(0, 24) });
    this.onPacket({ type, session, seq, variant: f.variant, payload: Uint8Array.from(payload) }, this.p.key);
  }
}

export class LinkDemodulator {
  constructor(onPacket, profileKeys = Object.keys(LINK_PROFILES), trace = null) {
    this.bands = profileKeys.map(k => new BandReceiver(LINK_PROFILES[k], onPacket, trace));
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

export function compressPoint(raw65) {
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

/** Fresh ECDH key pair + its 33-byte compressed public key. */
export async function newKeyPair() {
  const keys = await subtle().generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const pub = compressPoint(new Uint8Array(await subtle().exportKey('raw', keys.publicKey)));
  return { keys, pub };
}

function nonce(dir, kind, seq) {
  const n = new Uint8Array(12);
  n[0] = dir; n[1] = kind;
  n[8] = (seq >>> 24) & 255; n[9] = (seq >>> 16) & 255; n[10] = (seq >>> 8) & 255; n[11] = seq & 255;
  return n;
}

/** Rebuild a 32-bit counter from its low byte, using the value we expect next. */
function unwrap(low, expect) {
  let v = (expect & ~255) | low;
  if (v < expect - 128) v += 256;
  else if (v > expect + 128) v -= 256;
  return v;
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
 *   onEvent({ type, ... })  'state' | 'message' | 'file' | 'progress' | 'incoming' | 'speed' | 'log' | 'error'
 * Feed microphone audio (48 kHz mono) with link.feed(samples).
 */
export class SonicLink {
  constructor({ transmit, onEvent = () => {}, onTrace = null, profile = 'ultrasonic', clock = realClock, retries = 6, adaptive = true }) {
    this.trace = onTrace;
    this.transmitFn = transmit;
    this.emit = onEvent;
    this.profile = profile;
    this.clock = clock;
    this.retries = retries;
    this.adaptive = adaptive;
    this.demod = new LinkDemodulator((pkt, band, err) => this._onPacket(pkt, band, err), Object.keys(LINK_PROFILES), onTrace);
    this.txChain = Promise.resolve();
    this.muted = false;
    this.waiters = [];
    this.queue = [];
    this._resetSession();
  }

  _resetSession() {
    this.state = 'idle';
    this.role = null;
    this.session = 0;
    this.key = null;
    this.safetyCode = null;
    this.lastHelloAck = null;
    this.pairMaterial = null;
    this.txSeq = 1;              // data packet counter (0 = CONFIRM)
    this.rxNext = 1;             // lowest data counter not yet received
    this.rxGot = new Set();
    this.ackTx = 1;              // ACK counters (0 = CONFIRM's ACK)
    this.ackRx = 0;
    this.ackWaiter = null;
    this.inbox = new Map();      // msgId → { kind, total, parts, got }
    this.msgCounter = 0;
    this.fast = !!FAST_OF[this.profile];
    this.cleanBursts = 0;
    this.fastPenalty = 2;        // clean far bursts needed before trying near again (doubles on failure)
    for (const q of this.queue || []) q.reject(new Error('Disconnected'));
    this.queue = [];
    if (this.quietTimer) this.clock.clearTimeout(this.quietTimer);
    this.quietTimer = null;
  }

  _setState(state, extra = {}) {
    this.state = state;
    this.emit({ type: 'state', state, safetyCode: this.safetyCode, role: this.role, ...extra });
  }

  _log(text) { this.emit({ type: 'log', text }); }

  feed(samples) { if (!this.muted) this.demod.push(samples); }

  // ── transmit (serialised; mutes own mic while sending) ──
  _send(pkt, variant = 0, profileKey = null) {
    const run = async () => {
      // Turnaround gap: give the other device time to switch its microphone back on
      const gap = (this.lastRxAt || 0) + 350 - this.clock.now();
      if (gap > 0) await new Promise(r => this.clock.setTimeout(r, gap));
      // Listen before talk: never start while the other device is mid-packet (max 12 s)
      for (let waited = 0; this.demod.busy && waited < 12000; waited += 200) {
        await new Promise(r => this.clock.setTimeout(r, 200));
      }
      const prof = profileKey || this.txProfile || this.profile;
      const pcm = modulate(packetToFrames({ session: this.session, ...pkt }, variant % 4, carriersOf(prof)), prof);
      this.muted = true;
      this.trace?.({ t: 'tx', band: prof, type: PKT_NAME[pkt.type], seq: pkt.seq, ms: pcm.length / LINK_SAMPLE_RATE * 1000 });
      const numbered = isData(pkt.type) || pkt.type === PKT.ACK;
      this._log(`→ ${PKT_NAME[pkt.type]}${numbered ? ' #' + pkt.seq : ''} ${prof === 'ultrafast' ? '⚡' : ''}(${(pcm.length / LINK_SAMPLE_RATE).toFixed(1)} s)`);
      try { await this.transmitFn(pcm); } finally {
        await new Promise(r => this.clock.setTimeout(r, 150)); // let room echo die out
        this.demod.reset();
        this.muted = false;
      }
    };
    this.txChain = this.txChain.then(run, run);
    return this.txChain;
  }

  _reply(pkt, variant = 0, profileKey = null) { return this._send(pkt, variant, profileKey); }

  /** Send pkt and wait for a matching reply, re-sending on timeout. (Pairing only.) */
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

  // ── public API: pairing ──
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
      ({ keys: this.keys, pub: this.myPub } = await newKeyPair());
      const reply = await this._sendReliable({ type: PKT.HELLO, seq: 0, payload: this.myPub },
        p => p.type === PKT.HELLO_ACK, 33);
      await this._deriveKey(reply.payload);
      this._setState('securing');
      const confirm = await this._encrypt(0, PKT.CONFIRM, enc.encode('SONIC-LINK-OK'));
      await this._sendReliable({ type: PKT.CONFIRM, seq: 0, payload: confirm }, p => p.type === PKT.ACK && p.seq === 0, 8);
      this._setState('connected');
    } catch (e) {
      this._fail(e);
    }
  }

  /**
   * Pair without the sound handshake: the two public keys were swapped another way
   * (pairing code through the cloud). Same key derivation and safety code as over sound.
   */
  async attachPeer({ role, session, keys, myPub, peerPub }) {
    this._resetSession();
    this.role = role;
    this.session = session;
    this.txProfile = this.profile;
    this.keys = keys;
    this.myPub = myPub;
    await this._deriveKey(peerPub);
    this._setState('connected');
  }

  /**
   * Secrets for a faster second channel (e.g. WebRTC), derived from the same key exchange.
   * roomId: 32 hex chars both devices compute independently (never transmitted).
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
    this.ackWaiter?.(null);
    this._resetSession();
    this._setState('idle');
  }

  _fail(e) {
    this.emit({ type: 'error', message: e.message || String(e) });
    this._resetSession();
    this._setState('idle');
  }

  // ── public API: data stream ──
  /** Queue a text message (any length). Resolves when the other device has all of it. */
  sendMessage(text) {
    const bytes = enc.encode(text);
    if (bytes.length > MAX_MESSAGE_BYTES) return Promise.reject(new Error(`Message too long (max ${MAX_MESSAGE_BYTES} bytes)`));
    return this._enqueue(0, bytes);
  }

  /** Queue a file ({ name, type, bytes: Uint8Array }) to stream over sound. */
  sendFile({ name, type = '', bytes }) {
    if (bytes.length > MAX_SOUND_FILE_BYTES) return Promise.reject(new Error(`File too large for sound (max ${MAX_SOUND_FILE_BYTES / 1024} KB)`));
    const head = enc.encode(JSON.stringify({ name: String(name).slice(0, 120), type }));
    const all = new Uint8Array(head.length + 1 + bytes.length);
    all.set(head); all.set(bytes, head.length + 1);
    return this._enqueue(1, all);
  }

  get queued() { return this.queue.length; }

  _enqueue(kind, bytes) {
    if (this.state !== 'connected') return Promise.reject(new Error('Not connected'));
    return new Promise((resolve, reject) => {
      const id = (this.msgCounter++) & 0xff;
      this.queue.push({ id, kind, bytes, resolve, reject });
      this._pump();
    });
  }

  async _pump() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.queue.length && this.state === 'connected') {
        const item = this.queue[0];
        try { await this._sendItem(item); item.resolve(item.id); } catch (e) { item.reject(e); }
        if (this.queue[0] === item) this.queue.shift();
      }
    } finally { this.pumping = false; }
  }

  _dataProfile() {
    const base = this.txProfile || this.profile;
    return this.fast && FAST_OF[base] ? FAST_OF[base] : base;
  }

  /** Adaptive speed: drop to the far (robust) mode after a bad burst, retry near after good ones. */
  _speedResult(ok, usedFast) {
    if (!this.adaptive || !FAST_OF[this.txProfile || this.profile]) return;
    if (usedFast && !ok) {
      this.fast = false; this.cleanBursts = 0; this.fastPenalty = Math.min(32, this.fastPenalty * 2);
      this.emit({ type: 'speed', fast: false }); this._log('speed: far (robust)');
    } else if (usedFast && ok) this.fastPenalty = 2;
    else if (!usedFast && (ok ? ++this.cleanBursts >= this.fastPenalty : (this.cleanBursts = 0, false))) {
      this.fast = true; this.emit({ type: 'speed', fast: true }); this._log('speed: near (fast)');
    }
  }

  async _sendItem(item) {
    const { id, kind, bytes } = item;
    const total = Math.max(1, Math.ceil(bytes.length / CHUNK_BYTES));
    let next = 0, done = 0;
    const inflight = [];
    while (done < total) {
      if (this.state !== 'connected') throw new Error('Disconnected');
      while (inflight.length < WINDOW && next < total) {
        const seq = this.txSeq++;
        const plain = new Uint8Array([id, kind, next >> 8, next & 255, total >> 8, total & 255, ...bytes.subarray(next * CHUNK_BYTES, (next + 1) * CHUNK_BYTES)]);
        inflight.push({ seq, payload: await this._encrypt(seq, PKT.DATA, plain), tries: 0 });
        next++;
      }
      const prof = this._dataProfile();
      const usedFast = prof !== (this.txProfile || this.profile);
      const gotAck = new Promise(r => { this.ackWaiter = r; });
      inflight.forEach((p, i) => {
        this._send({ type: PKT.DATA_END + (inflight.length - 1 - i), seq: p.seq & 255, payload: p.payload }, p.tries, prof);
        p.tries++;
      });
      await this.txChain;
      const ack = await Promise.race([gotAck, this._timeout(packetDurationMs(14) + 2500 + Math.random() * 800)]);
      this.ackWaiter = null;
      const before = inflight.length;
      if (ack) {
        for (let i = inflight.length - 1; i >= 0; i--) {
          const s = inflight[i].seq;
          const off = s - ack.next - 1;
          if (s < ack.next || (off >= 0 && off < 16 && (ack.bitmap >> off) & 1)) inflight.splice(i, 1);
        }
      } else {
        this._log(`↻ no ACK — re-sending ${inflight.length}`);
      }
      const delivered = before - inflight.length;
      done += delivered;
      this._speedResult(!!ack && delivered * 2 >= before, usedFast);
      this.emit({ type: 'progress', id, part: done, total, kind });
      if (inflight.some(p => p.tries >= MAX_TRIES)) throw new Error('No answer from the other device');
    }
  }

  // ── crypto ──
  async _deriveKey(peerPub) {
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

  async _sendDataAck(band, variant) {
    if (this.quietTimer) { this.clock.clearTimeout(this.quietTimer); this.quietTimer = null; }
    let bitmap = 0;
    for (let i = 0; i < 16; i++) if (this.rxGot.has(this.rxNext + 1 + i)) bitmap |= 1 << i;
    const n = this.rxNext;
    const ctr = this.ackTx++;
    const payload = await this._encrypt(ctr, PKT.ACK, new Uint8Array([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255, bitmap >> 8, bitmap & 255]));
    return this._reply({ type: PKT.ACK, seq: ctr & 255, payload }, variant, band);
  }

  _deliver(plain) {
    const [id, kind, iH, iL, tH, tL] = plain;
    const idx = (iH << 8) | iL, total = (tH << 8) | tL;
    let m = this.inbox.get(id);
    if (!m || m.total !== total || m.kind !== kind) { m = { kind, total, parts: [], got: 0 }; this.inbox.set(id, m); }
    if (m.parts[idx]) return;
    m.parts[idx] = plain.slice(6);
    m.got++;
    if (m.got < m.total) { this.emit({ type: 'incoming', id, part: m.got, total: m.total, kind }); return; }
    this.inbox.delete(id);
    const all = new Uint8Array(m.parts.reduce((s, p) => s + p.length, 0));
    let o = 0; for (const p of m.parts) { all.set(p, o); o += p.length; }
    this.trace?.({ t: 'done', kind, size: all.length });
    if (kind === 0) { this.emit({ type: 'message', text: dec.decode(all) }); return; }
    const cut = all.indexOf(0);
    let meta = {};
    try { meta = JSON.parse(dec.decode(all.subarray(0, cut))); } catch (_) {}
    this.emit({ type: 'file', name: String(meta.name || 'file'), mime: String(meta.type || ''), bytes: all.slice(cut + 1) });
  }

  // ── receive path ──
  async _onPacket(pkt, band, err) {
    this.lastRxAt = this.clock.now();
    if (!pkt) { this._log(`✗ damaged packet (${err})`); return; }
    const numbered = isData(pkt.type) || pkt.type === PKT.ACK;
    this._log(`← ${PKT_NAME[pkt.type]}${numbered ? ' #' + pkt.seq : ''} (${band})`);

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
        ({ keys: this.keys, pub: this.myPub } = await newKeyPair());
        await this._deriveKey(pkt.payload);
        this.lastHelloAck = { type: PKT.HELLO_ACK, seq: 0, payload: this.myPub };
        this._setState('securing');
      }
      if (pkt.session === this.session && this.lastHelloAck) this._reply(this.lastHelloAck, pkt.variant);
      return;
    }
    if (!this.session || pkt.session !== this.session) return; // someone else's conversation

    // Pairing replies (HELLO_ACK, ACK of CONFIRM)
    for (const w of [...this.waiters]) {
      if (w.match(pkt)) {
        if (pkt.type === PKT.ACK && !(await this._decrypt(0, PKT.ACK, pkt.payload))) continue; // forged ACK
        this.waiters = this.waiters.filter(x => x !== w);
        w.resolve(pkt);
        return;
      }
    }

    if (pkt.type === PKT.CONFIRM && this.key) {
      const ok = await this._decrypt(0, PKT.CONFIRM, pkt.payload);
      if (ok && dec.decode(ok) === 'SONIC-LINK-OK') {
        if (this.state !== 'connected') this._setState('connected');
        const payload = await this._encrypt(0, PKT.ACK, new Uint8Array(0));
        this._reply({ type: PKT.ACK, seq: 0, payload }, pkt.variant);
      }
      return;
    }

    if (this.state !== 'connected') return;

    if (pkt.type === PKT.ACK) {
      const ctr = unwrap(pkt.seq, this.ackRx + 1);
      const plain = await this._decrypt(ctr, PKT.ACK, pkt.payload);
      if (!plain || plain.length !== 6) return; // forged, or CONFIRM's ACK repeated
      this.ackRx = Math.max(this.ackRx, ctr);
      const next = ((plain[0] << 24) | (plain[1] << 16) | (plain[2] << 8) | plain[3]) >>> 0;
      this.ackWaiter?.({ next, bitmap: (plain[4] << 8) | plain[5] });
      return;
    }

    if (isData(pkt.type)) {
      const full = unwrap(pkt.seq, this.rxNext);
      const plain = await this._decrypt(full, PKT.DATA, pkt.payload);
      this.trace?.({ t: 'dec', ok: !!plain, part: plain ? ((plain[2] << 8) | plain[3]) + 1 : 0, total: plain ? (plain[4] << 8) | plain[5] : 0, kind: plain?.[1] });
      if (!plain) { this._log('✗ packet failed authentication — ignored'); return; }
      if (full >= this.rxNext && !this.rxGot.has(full)) {
        this.rxGot.add(full);
        this._deliver(plain);
        while (this.rxGot.has(this.rxNext)) { this.rxGot.delete(this.rxNext); this.rxNext++; }
      }
      // ACK at the end of a burst; if the last packet of the burst was lost, ACK after a quiet spell
      // (the header says how many packets are still coming, so we never talk over the sender)
      const more = remainingAfter(pkt.type);
      if (!more) this._sendDataAck(band, pkt.variant);
      else {
        if (this.quietTimer) this.clock.clearTimeout(this.quietTimer);
        const check = () => {
          if (this.demod.busy) { this.quietTimer = this.clock.setTimeout(check, 400); return; } // a packet is arriving
          this.quietTimer = null;
          this._sendDataAck(band, pkt.variant);
        };
        this.quietTimer = this.clock.setTimeout(check, more * (packetDurationMs(pkt.payload.length, carriersOf(band)) + 400) + 1200);
      }
    }
  }
}
