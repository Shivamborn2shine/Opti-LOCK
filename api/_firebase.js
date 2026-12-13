import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';
import { ApiError } from './_core.js';

// FIREBASE_SERVICE_ACCOUNT = the whole service-account JSON (Firebase console →
// Project settings → Service accounts → Generate new private key), pasted into Vercel.
function app() {
  if (getApps().length) return getApps()[0];
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) throw new ApiError(500, 'Server not configured: FIREBASE_SERVICE_ACCOUNT is missing in Vercel environment variables.');
  let sa;
  try { sa = JSON.parse(raw); } catch { throw new ApiError(500, 'Server not configured: FIREBASE_SERVICE_ACCOUNT is not valid JSON.'); }
  if (sa.private_key) sa.private_key = sa.private_key.replace(/\\n/g, '\n');
  return initializeApp({ credential: cert(sa) });
}

export const db = () => getFirestore(app());

export async function verifyUser(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  if (!m) throw new ApiError(401, 'Sign-in required.');
  const auth = getAuth(app()); // config errors surface as-is, not as "sign-in expired"
  try { return (await auth.verifyIdToken(m[1])).uid; }
  catch { throw new ApiError(401, 'Sign-in expired. Reload the page.'); }
}

/** Wrap a core function as a Vercel handler: POST JSON in, JSON out. */
export function handler(fn) {
  return async (req, res) => {
    if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).json({ error: 'Use POST.' }); }
    try {
      const uid = await verifyUser(req);
      const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      res.status(200).json(await fn(db(), uid, body));
    } catch (e) {
      const status = e instanceof ApiError ? e.status : 500;
      if (status === 500 && !(e instanceof ApiError)) console.error(e);
      res.status(status).json({ error: e instanceof ApiError ? e.message : 'Server error.' });
    }
  };
}
