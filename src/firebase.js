import { initializeApp } from 'firebase/app';
import { getAuth, signInAnonymously } from 'firebase/auth';

const config = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID
};

export const configured = Object.values(config).every(v => typeof v === 'string' && v && !v.startsWith('your_'));

let auth;
if (configured) {
  try {
    const app = initializeApp(config);
    auth = getAuth(app);
  } catch (e) {
    console.warn('Firebase initialization warning:', e);
  }
}

export async function ensureAuth() {
  if (!configured) throw new Error('Firebase is not configured. Copy .env.example to .env.local and add your Firebase web app settings.');
  if (!auth.currentUser) await signInAnonymously(auth);
}

// Local simulation helpers for Demo Mode
const LOCAL_STORAGE_PREFIX = 'optilock_msg_';

function randomHex(bytes) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

export async function localCreateMessage(data) {
  const expiresInMinutes = Number(data?.expiresInMinutes) || 60;
  const messageId = randomHex(16);
  const challengeCode = randomHex(4).toUpperCase();
  const challengeHash = await sha256Hex(challengeCode);
  const now = Date.now();
  const expiresAt = now + expiresInMinutes * 60_000;
  const record = {
    ciphertext: data.ciphertext,
    iv: data.iv,
    challengeHash,
    createdAt: now,
    expiresAt,
    consumedAt: null,
    status: 'locked'
  };
  localStorage.setItem(LOCAL_STORAGE_PREFIX + messageId, JSON.stringify(record));
  return { messageId, challengeCode, expiresAt: new Date(expiresAt).toISOString() };
}

export async function localUnlockMessage(data) {
  const messageId = (data?.messageId || '').trim();
  const code = (data?.challengeCode || '').trim().toUpperCase();
  const raw = localStorage.getItem(LOCAL_STORAGE_PREFIX + messageId);
  if (!raw) {
    throw new Error('Message not found in local vault. If created in Local Demo Mode, ensure sender and receiver links are tested in the same browser.');
  }
  const m = JSON.parse(raw);
  if (m.expiresAt <= Date.now()) throw new Error('This message has expired.');
  if (m.consumedAt) throw new Error('This message has already been unlocked.');
  const inputHash = await sha256Hex(code);
  if (inputHash !== m.challengeHash) throw new Error('Unlock sound did not match.');
  m.consumedAt = Date.now();
  m.status = 'unlocked';
  localStorage.setItem(LOCAL_STORAGE_PREFIX + messageId, JSON.stringify(m));
  return { ciphertext: m.ciphertext, iv: m.iv };
}

export async function callFunction(name, data, forceDemo = false) {
  if (forceDemo) {
    if (name === 'createMessage') return await localCreateMessage(data);
    if (name === 'unlockMessage') return await localUnlockMessage(data);
  }

  // If already saved in local storage, unlock directly from local vault
  if (name === 'unlockMessage' && localStorage.getItem(LOCAL_STORAGE_PREFIX + (data?.messageId || '').trim())) {
    return await localUnlockMessage(data);
  }

  // Cloud mode: free Vercel serverless functions (/api/*) backed by Firestore.
  // Never fall back to this-browser storage here, or the receiver could never open it.
  await ensureAuth();
  const token = await auth.currentUser.getIdToken();
  let res;
  try {
    res = await fetch(`/api/${name}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(data)
    });
  } catch {
    throw new Error('Cloud backend is not reachable. Check your internet connection, or switch to Demo mode.');
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 404 && !body.error) throw new Error('Cloud backend not found. It runs only on the deployed Vercel site — use Demo mode locally.');
    throw new Error(body.error || `Cloud error (${res.status}).`);
  }
  return body;
}
