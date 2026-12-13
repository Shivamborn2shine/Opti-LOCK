// Two simulated devices talk through a virtual room: distance loss, echoes, noise,
// each device hearing its own speaker, and optional whole-packet loss.
// Usage: npm run sim -- '{"gain":0.03,"noise":0.01,"loss":0.2,"profile":"ultrasonic","verbose":true}'
const L = await import('../src/sonicLink.js');
const SR = 48000;
const opts = JSON.parse(process.argv[2] || '{}');
const { gain = 0.08, noise = 0.01, reverb = true, profile = 'ultrasonic', loss = 0, seed = 1 } = opts;
let rs = seed; const rnd = () => (rs = (rs * 16807) % 2147483647) / 2147483647;

// virtual clock
let T = 0; const timers = [];
const clock = { now: () => T / SR * 1000, setTimeout: (fn, ms) => { const t = { at: T + ms * SR / 1000, fn }; timers.push(t); return t; }, clearTimeout: t => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); } };

// room impulse response: direct + decaying reflections (RT60 ~ 0.35 s)
const ir = [[0, 1]];
if (reverb) for (let i = 0; i < 60; i++) { const d = Math.floor((0.002 + rnd() * 0.25) * SR); ir.push([d, (rnd() - 0.5) * 0.9 * Math.pow(10, -3 * (d / SR) / 0.35)]); }
function room(pcm, g) {
  const maxD = Math.max(...ir.map(x => x[0]));
  const out = new Float32Array(pcm.length + maxD);
  for (const [d, a] of ir) { const ga = a * g; for (let i = 0; i < pcm.length; i++) out[i + d] += pcm[i] * ga; }
  return out;
}
const plays = []; // { to, pcm, start, end, resolve }
function makeSide(name, other) {
  const side = { name, events: [], msgs: [], files: [] };
  side.link = new L.SonicLink({
    profile, clock, adaptive: opts.adaptive ?? true,
    onEvent: e => { side.events.push(e); if (e.type === 'message') side.msgs.push(e.text); if (e.type === 'file') side.files.push(e); if (opts.verbose && e.type !== 'progress') console.log(`[${(T / SR).toFixed(2)}s] ${name}:`, e.type, e.text || e.state || e.message || '', e.safetyCode ? 'SAS ' + e.safetyCode : ''); },
    transmit: pcm => new Promise(resolve => {
      const drop = rnd() < loss; // whole-packet loss (someone coughs / door slams)
      plays.push({ to: other(), pcm: drop ? room(pcm.map(() => (rnd() - .5) * 0.5), gain) : room(pcm, gain), start: T, end: T + pcm.length, resolve });
      plays.push({ to: side, pcm: room(pcm, 0.6), start: T, end: T + pcm.length }); // hears itself
    })
  });
  return side;
}
let A, B; A = makeSide('A', () => B); B = makeSide('B', () => A);

const STEP = 1024;
async function run(untilFn, maxSec) {
  const limit = T + maxSec * SR;
  while (!untilFn() && T < limit) {
    for (const side of [A, B]) {
      const buf = new Float32Array(STEP);
      for (let i = 0; i < STEP; i++) buf[i] = (rnd() * 2 - 1) * noise;
      for (const p of plays) if (p.to === side) {
        for (let i = 0; i < STEP; i++) { const k = T + i - p.start; if (k >= 0 && k < p.pcm.length) buf[i] += p.pcm[k]; }
      }
      side.link.feed(buf);
    }
    T += STEP;
    for (const p of [...plays]) {
      if (p.resolve && T >= p.end) { p.resolve(); p.resolve = null; }
      if (T >= p.start + p.pcm.length) plays.splice(plays.indexOf(p), 1);
    }
    for (const t of [...timers]) if (t.at <= T) { timers.splice(timers.indexOf(t), 1); t.fn(); }
    await new Promise(r => setImmediate(r));
  }
}

const t0 = T;
// pair:true → B broadcasts beacons, A scans and connects on its own (the "Pair nearby" flow)
if (opts.pair) { B.link.broadcast(); await run(() => false, 0.7); A.link.scan(); }
else { B.link.listen(); A.link.connect(); }
await run(() => A.link.state === 'connected' && B.link.state === 'connected' || (!opts.pair && A.link.state === 'idle'), 120);
const handshakeS = (T - t0) / SR;
let ok = A.link.state === 'connected' && B.link.state === 'connected' && A.link.safetyCode === B.link.safetyCode;
if (ok) { const [pa, pb] = [await A.link.pairing(), await B.link.pairing()]; ok = pa.roomId === pb.roomId && pa.offerer !== pb.offerer; }
const result = { mode: opts.pair ? 'pair' : 'connect', profile, gain, noise, loss, handshake: ok ? `${handshakeS.toFixed(1)}s SAS ${A.link.safetyCode}` : 'FAILED ' + A.link.state + '/' + B.link.state };
if (ok) {
  const m1 = 'Hi B — meet at gate 4 at 6:30 🚪';
  let t1 = T; A.link.sendMessage(m1).catch(e => result.err = e.message);
  await run(() => B.msgs.length >= 1 || result.err, 300); result.msg1 = B.msgs[0] === m1 ? `ok ${((T - t1) / SR).toFixed(1)}s` : 'FAIL';
  t1 = T; B.link.sendMessage('Got it, see you 👍').catch(e => result.err = e.message);
  await run(() => A.msgs.length >= 1 || result.err, 300); result.reply = A.msgs[0] === 'Got it, see you 👍' ? `ok ${((T - t1) / SR).toFixed(1)}s` : 'FAIL';
  // a bigger file streamed over sound (several bursts)
  const size = opts.file ?? 1500;
  const bytes = Uint8Array.from({ length: size }, (_, i) => (i * 31 + 7) & 255);
  t1 = T; A.link.sendFile({ name: 'notes.bin', type: 'application/octet-stream', bytes }).catch(e => result.err = e.message);
  await run(() => B.files.length >= 1 || result.err, 1800);
  const f = B.files[0];
  const secs = (T - t1) / SR;
  result.file = f && f.bytes.length === size && f.bytes.every((v, i) => v === bytes[i]) ? `ok ${size}B ${secs.toFixed(1)}s = ${(size * 8 / secs).toFixed(0)} bit/s` : 'FAIL';
  result.speedChanges = A.events.filter(e => e.type === 'speed').map(e => e.fast ? 'near' : 'far').join(',') || 'none';
  result.retries = [...A.events, ...B.events].filter(e => e.type === 'log' && e.text.startsWith('↻')).length;
  result.crcErrors = [...A.events, ...B.events].filter(e => e.type === 'log' && e.text.includes('damaged')).length;
}
console.log(JSON.stringify(result));
process.exit(0);
