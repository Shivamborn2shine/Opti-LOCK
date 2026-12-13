// Backend rules (api/_core.js) against an in-memory stand-in for Firestore.
import { createMessage, unlockMessage, pairPut, pairWait } from '../api/_core.js';

function fakeDb() {
  const store = new Map(), subs = new Map(), stats = { reads: 0, writes: 0 };
  const notify = id => (subs.get(id) || []).forEach(fn => fn());
  return {
    store, stats,
    collection: () => ({ doc: id => ({
      id,
      create: async d => { if (store.has(id)) throw new Error('exists'); store.set(id, structuredClone(d)); },
      set: async (d, o) => { stats.writes++; store.set(id, o?.merge ? { ...store.get(id), ...structuredClone(d) } : structuredClone(d)); notify(id); },
      delete: async () => { stats.writes++; store.delete(id); notify(id); },
      onSnapshot: (cb) => { // realtime listener: billed one read per snapshot delivered
        const fire = () => { stats.reads++; cb({ exists: store.has(id), data: () => structuredClone(store.get(id)) }); };
        const list = subs.get(id) || []; list.push(fire); subs.set(id, list);
        queueMicrotask(fire);
        return () => subs.set(id, (subs.get(id) || []).filter(f => f !== fire));
      }
    }) }),
    runTransaction: async fn => {
      const writes = [];
      const tx = { get: async ref => ({ exists: store.has(ref.id), data: () => structuredClone(store.get(ref.id)) }), update: (ref, d) => writes.push([ref.id, d]) };
      try { return await fn(tx); } finally { for (const [id, d] of writes) store.set(id, { ...store.get(id), ...d }); }
    }
  };
}
const err = async p => { try { await p; return null; } catch (e) { return e; } };

export async function run() {
  const db = fakeDb(), out = [];
  const t = (name, ok) => out.push({ name: 'Backend: ' + name, ok, detail: ok ? 'ok' : 'FAILED' });
  const m = await createMessage(db, 'u1', { ciphertext: 'CT', iv: 'IV', expiresInMinutes: 60 });
  t('create returns id + 8-char code', /^[0-9a-f]{32}$/.test(m.messageId) && /^[0-9A-F]{8}$/.test(m.challengeCode));
  t('server stores only a hash of the code', !JSON.stringify(db.store.get(m.messageId)).includes(m.challengeCode));
  const w = await err(unlockMessage(db, 'u2', { messageId: m.messageId, challengeCode: '00000000' }));
  t('wrong code rejected, attempts counted', w?.status === 403 && /4 attempts left/.test(w.message));
  const ok = await unlockMessage(db, 'u2', { messageId: m.messageId, challengeCode: m.challengeCode });
  t('right code releases ciphertext', ok.ciphertext === 'CT' && ok.iv === 'IV');
  t('ciphertext wiped after unlock', db.store.get(m.messageId).ciphertext === '');
  t('second unlock refused', (await err(unlockMessage(db, 'u2', { messageId: m.messageId, challengeCode: m.challengeCode })))?.status === 409);
  const b = await createMessage(db, 'u1', { ciphertext: 'X', iv: 'Y', expiresInMinutes: 10 });
  let last; for (let i = 0; i < 5; i++) last = await err(unlockMessage(db, 'u3', { messageId: b.messageId, challengeCode: 'DEADBEEF' }));
  t('5 wrong codes destroy the message', /destroyed/.test(last?.message) && db.store.get(b.messageId).ciphertext === '');
  t('destroyed message stays closed', (await err(unlockMessage(db, 'u3', { messageId: b.messageId, challengeCode: b.challengeCode })))?.status === 410);
  const e = await createMessage(db, 'u1', { ciphertext: 'X', iv: 'Y', expiresInMinutes: 10 });
  db.store.get(e.messageId).expiresAt = Date.now() - 1;
  t('expired message refused', (await err(unlockMessage(db, 'u', { messageId: e.messageId, challengeCode: e.challengeCode })))?.status === 410);
  t('invalid expiry rejected', (await err(createMessage(db, 'u', { ciphertext: 'a', iv: 'b', expiresInMinutes: 7 })))?.status === 400);
  t('unknown message → 404', (await err(unlockMessage(db, 'u', { messageId: 'f'.repeat(32), challengeCode: 'AAAAAAAA' })))?.status === 404);

  // Pair-nearby relay
  const pdb = fakeDb(), room = 'ab'.repeat(16);
  const waiting = pairWait(pdb, 'b', { room, kind: 'answer' }, 2000);           // broadcaster waits first
  await pairPut(pdb, 'b', { room, kind: 'offer', blob: 'SEALED-OFFER' });
  const clearId = pdb.store.has(room) || pdb.store.size !== 1;
  const off = await pairWait(pdb, 'j', { room, kind: 'offer' }, 2000);
  await pairPut(pdb, 'j', { room, kind: 'answer', blob: 'SEALED-ANSWER' });
  const ans = await waiting;
  t('pair: offer and answer relayed', off.blob === 'SEALED-OFFER' && ans.blob === 'SEALED-ANSWER');
  t('pair: room deleted after answer is picked up', pdb.store.size === 0);
  t('pair: room id not stored in the clear (hashed doc id)', !clearId);
  t(`pair: cheap (${pdb.stats.writes} writes, ${pdb.stats.reads} reads)`, pdb.stats.writes <= 3 && pdb.stats.reads <= 6);
  t('pair: wait times out empty', (await pairWait(fakeDb(), 'x', { room, kind: 'offer' }, 50)).blob === null);
  t('pair: bad room rejected', (await err(pairPut(pdb, 'x', { room: 'zz', kind: 'offer', blob: 'a' })))?.status === 400);
  return out;
}
