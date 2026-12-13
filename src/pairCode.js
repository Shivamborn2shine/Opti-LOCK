/**
 * Pairing with a short code through the cloud (instead of the ~20 s sound handshake).
 *
 * Host shows a code like "K7QM-2XPD". Both sides stretch it (PBKDF2) into a relay room ID and a
 * sealing key, then swap ECDH public keys as sealed blobs via /api/pair (deleted once picked up).
 * The resulting session key is the same kind the sound handshake makes, so after this the two
 * devices can talk over sound only, with no internet. Both screens show the same safety code.
 */
import { makeRelay, seal, unseal } from './directLink';
import { newKeyPair } from './sonicLink';

const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L
const CODE_LEN = 8;                                   // ≈ 40 bits
const HOST_WAIT_MS = 5 * 60_000;

const b64 = (u8) => btoa(String.fromCharCode(...u8));
const unb64 = (s) => Uint8Array.from(atob(s), c => c.charCodeAt(0));

export function newPairCode() {
  const r = crypto.getRandomValues(new Uint8Array(CODE_LEN));
  const s = Array.from(r, b => ALPHABET[b % ALPHABET.length]).join('');
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

/** "k7qm 2xpd" → "K7QM-2XPD", or null if it can't be a code. */
export function normalizePairCode(input) {
  const s = String(input || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (s.length !== CODE_LEN || [...s].some(c => !ALPHABET.includes(c))) return null;
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

async function roomFor(code) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(code), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: new TextEncoder().encode('opti-lock pair code v1'), iterations: 150000 }, base, 384));
  const roomId = Array.from(bits.slice(0, 16), b => b.toString(16).padStart(2, '0')).join('');
  const key = await crypto.subtle.importKey('raw', bits.slice(16), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  return { roomId, key };
}

/** Host: publish our public key under the code and wait for the other device. */
export async function hostWithCode(code, { relay = makeRelay(), signal } = {}) {
  const { roomId, key } = await roomFor(code);
  const { keys, pub } = await newKeyPair();
  const session = 1 + Math.floor(Math.random() * 254);
  await relay.put(roomId, 'offer', await seal(key, roomId, 'offer', { pub: b64(pub), session }));
  const ans = await relay.wait(roomId, 'answer', Date.now() + HOST_WAIT_MS, signal);
  if (signal?.aborted) throw new Error('Cancelled');
  if (!ans) throw new Error('Nobody joined with this code in 5 minutes. Create a new code.');
  const { pub: peer } = await unseal(key, roomId, 'answer', ans);
  return { role: 'responder', session, keys, myPub: pub, peerPub: unb64(peer) };
}

/** Joiner: fetch the host's public key with the code, answer with ours. */
export async function joinWithCode(code, { relay = makeRelay(), signal } = {}) {
  const { roomId, key } = await roomFor(code);
  const off = await relay.wait(roomId, 'offer', Date.now() + 10000, signal);
  if (!off) throw new Error('No device is waiting with that code. Check the code, or create a new one.');
  const { pub: peer, session } = await unseal(key, roomId, 'offer', off);
  const { keys, pub } = await newKeyPair();
  await relay.put(roomId, 'answer', await seal(key, roomId, 'answer', { pub: b64(pub) }));
  return { role: 'initiator', session, keys, myPub: pub, peerPub: unb64(peer) };
}
