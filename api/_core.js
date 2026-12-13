// Backend logic for locked messages (runs as free Vercel serverless functions).
// Stores only ciphertext + a SHA-256 hash of the one-time unlock code in Firestore.
import crypto from 'node:crypto';

const ALLOWED_EXPIRY = new Set([10, 30, 60, 360, 1440]);
export const MAX_WRONG_ATTEMPTS = 5;

export class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const hash = (v) => crypto.createHash('sha256').update(v).digest('hex');
function str(v, name, max = 50000) {
  if (typeof v !== 'string' || !v.length || v.length > max) throw new ApiError(400, `Invalid ${name}.`);
  return v;
}

export async function createMessage(db, uid, data) {
  const ciphertext = str(data?.ciphertext, 'ciphertext');
  const iv = str(data?.iv, 'IV', 100);
  const minutes = Number(data?.expiresInMinutes);
  if (!ALLOWED_EXPIRY.has(minutes)) throw new ApiError(400, 'Unsupported expiry duration.');
  const id = crypto.randomBytes(16).toString('hex');
  const challengeCode = crypto.randomBytes(4).toString('hex').toUpperCase();
  const now = Date.now();
  const expiresAt = now + minutes * 60_000;
  await db.collection('messages').doc(id).create({
    ciphertext, iv, challengeHash: hash(challengeCode), ownerUid: uid,
    createdAt: now, expiresAt, consumedAt: null, wrongAttempts: 0, status: 'locked'
  });
  return { messageId: id, challengeCode, expiresAt: new Date(expiresAt).toISOString() };
}

export async function unlockMessage(db, uid, data) {
  const messageId = str(data?.messageId, 'message ID', 100);
  if (!/^[0-9a-f]{32}$/.test(messageId)) throw new ApiError(404, 'Message not found.');
  const code = str(data?.challengeCode, 'unlock code', 20).toUpperCase();
  const ref = db.collection('messages').doc(messageId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new ApiError(404, 'Message not found.');
    const m = snap.data();
    if (m.expiresAt <= Date.now()) throw new ApiError(410, 'This message has expired.');
    if (m.consumedAt) throw new ApiError(409, 'This message has already been unlocked.');
    if (m.status === 'destroyed') throw new ApiError(410, 'This message was destroyed after too many wrong unlock attempts.');
    const a = Buffer.from(hash(code), 'hex');
    const b = Buffer.from(m.challengeHash, 'hex');
    if (!crypto.timingSafeEqual(a, b)) {
      // Brute-force protection: the message self-destructs after a few wrong codes
      const wrong = (m.wrongAttempts || 0) + 1;
      if (wrong >= MAX_WRONG_ATTEMPTS) {
        tx.update(ref, { wrongAttempts: wrong, status: 'destroyed', ciphertext: '', iv: '' });
        throw new ApiError(403, 'Wrong unlock code. Too many attempts — the message has been destroyed.');
      }
      tx.update(ref, { wrongAttempts: wrong });
      throw new ApiError(403, `Unlock sound did not match (${MAX_WRONG_ATTEMPTS - wrong} attempts left).`);
    }
    // One-time: wipe the ciphertext from the server as it is released
    tx.update(ref, { consumedAt: Date.now(), status: 'unlocked', ciphertext: '', iv: '' });
    return { ciphertext: m.ciphertext, iv: m.iv };
  });
}

// ─── Pair-nearby signalling ────────────────────────────────────────────────
// After two devices pair over sound they swap one sealed WebRTC "offer" and one "answer"
// through here, then talk directly. Per pairing: 2 writes + ~2 reads + 1 delete.
// The server sees only AES-GCM ciphertext; the room ID is derived from the sound key exchange.
const PAIR_TTL_MS = 5 * 60_000;
const PAIR_KINDS = new Set(['offer', 'answer']);

function pairArgs(data) {
  const room = str(data?.room, 'room', 64);
  if (!/^[0-9a-f]{32}$/.test(room)) throw new ApiError(400, 'Invalid room.');
  const kind = data?.kind;
  if (!PAIR_KINDS.has(kind)) throw new ApiError(400, 'Invalid kind.');
  return { room, kind };
}

/** Store this side's sealed connection details. */
export async function pairPut(db, uid, data) {
  const { room, kind } = pairArgs(data);
  const blob = str(data?.blob, 'blob', 12000);
  await db.collection('pairs').doc(hash(room)).set({ [kind]: blob, expiresAt: Date.now() + PAIR_TTL_MS }, { merge: true });
  return { ok: true };
}

/**
 * Wait (up to waitMs) for the other side's details. Uses a realtime listener, so Firestore
 * bills one read up front and one when the data lands — not one per poll.
 * Picking up the answer also deletes the room: nothing is left behind.
 */
export async function pairWait(db, uid, data, waitMs = 8000) {
  const { room, kind } = pairArgs(data);
  const ref = db.collection('pairs').doc(hash(room));
  const blob = await new Promise((resolve, reject) => {
    let done = false, unsub = () => {};
    const finish = (v) => { if (done) return; done = true; clearTimeout(t); unsub(); resolve(v); };
    const t = setTimeout(() => finish(null), waitMs);
    unsub = ref.onSnapshot(snap => {
      const d = snap.exists ? snap.data() : null;
      if (d?.[kind] && d.expiresAt > Date.now()) finish(d[kind]);
    }, e => { if (!done) { done = true; clearTimeout(t); reject(e); } });
  });
  if (blob && kind === 'answer') await ref.delete().catch(() => {});
  return { blob };
}

export async function pair(db, uid, data) {
  if (data?.action === 'put') return pairPut(db, uid, data);
  if (data?.action === 'wait') return pairWait(db, uid, data);
  throw new ApiError(400, 'Invalid action.');
}
