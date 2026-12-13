const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, Timestamp, FieldValue } = require('firebase-admin/firestore');
const crypto = require('node:crypto');
initializeApp();
const db = getFirestore();
const allowedExpiry = new Set([10, 30, 60, 360, 1440]);
function needAuth(req) { if (!req.auth) throw new HttpsError('unauthenticated', 'Anonymous sign-in is required.'); return req.auth.uid; }
function str(v, name, max=50000) { if (typeof v !== 'string' || !v.length || v.length > max) throw new HttpsError('invalid-argument', `Invalid ${name}.`); return v; }
function hash(v) { return crypto.createHash('sha256').update(v).digest('hex'); }
function randomChallenge() { return crypto.randomBytes(4).toString('hex').toUpperCase(); }
exports.createMessage = onCall({ enforceAppCheck: false }, async req => {
  const uid = needAuth(req);
  const ciphertext = str(req.data?.ciphertext, 'ciphertext');
  const iv = str(req.data?.iv, 'IV', 100);
  const expiresInMinutes = Number(req.data?.expiresInMinutes);
  if (!allowedExpiry.has(expiresInMinutes)) throw new HttpsError('invalid-argument', 'Unsupported expiry duration.');
  const id = crypto.randomBytes(16).toString('hex');
  const challengeCode = randomChallenge();
  const now = Timestamp.now();
  const expiresAt = Timestamp.fromMillis(now.toMillis() + expiresInMinutes * 60_000);
  await db.collection('messages').doc(id).create({
    ciphertext, iv, challengeHash: hash(challengeCode), ownerUid: uid,
    createdAt: now, expiresAt, consumedAt: null, status: 'locked'
  });
  return { messageId: id, challengeCode, expiresAt: expiresAt.toDate().toISOString() };
});
exports.unlockMessage = onCall(async req => {
  needAuth(req);
  const messageId = str(req.data?.messageId, 'message ID', 100);
  const code = str(req.data?.challengeCode, 'challenge code', 20).toUpperCase();
  const ref = db.collection('messages').doc(messageId);
  return db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError('not-found', 'Message not found.');
    const m = snap.data();
    if (m.expiresAt.toMillis() <= Date.now()) throw new HttpsError('deadline-exceeded', 'This message has expired.');
    if (m.consumedAt) throw new HttpsError('failed-precondition', 'This message has already been unlocked.');
    const a = Buffer.from(hash(code), 'hex');
    const b = Buffer.from(m.challengeHash, 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new HttpsError('permission-denied', 'Ultrasonic challenge did not match.');
    tx.update(ref, { consumedAt: FieldValue.serverTimestamp(), status: 'unlocked' });
    return { ciphertext: m.ciphertext, iv: m.iv };
  });
});
