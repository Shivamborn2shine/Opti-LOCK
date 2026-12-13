/**
 * Reed–Solomon error correction over GF(16) (one symbol = one 4-bit tone).
 * Errors-and-erasures decoder (Berlekamp–Massey + Chien search + Forney).
 * With `nsym` check symbols it repairs e errors and f erasures when 2e + f <= nsym.
 */
const EXP = new Array(30);
const LOG = new Array(16).fill(0);
{
  let x = 1;
  for (let i = 0; i < 15; i++) {
    EXP[i] = x; LOG[x] = i;
    x <<= 1;
    if (x & 0x10) x ^= 0x13; // primitive polynomial x^4 + x + 1
  }
  for (let i = 15; i < 30; i++) EXP[i] = EXP[i - 15];
}
const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);
const div = (a, b) => { if (!b) throw new Error('div0'); return a ? EXP[(LOG[a] + 15 - LOG[b]) % 15] : 0; };
const pow = (a, n) => EXP[(((LOG[a] * n) % 15) + 15) % 15];
const inv = (a) => EXP[15 - LOG[a]];

const polyScale = (p, x) => p.map(c => mul(c, x));
function polyAdd(p, q) {
  const r = new Array(Math.max(p.length, q.length)).fill(0);
  for (let i = 0; i < p.length; i++) r[i + r.length - p.length] = p[i];
  for (let i = 0; i < q.length; i++) r[i + r.length - q.length] ^= q[i];
  return r;
}
function polyMul(p, q) {
  const r = new Array(p.length + q.length - 1).fill(0);
  for (let j = 0; j < q.length; j++) for (let i = 0; i < p.length; i++) r[i + j] ^= mul(p[i], q[j]);
  return r;
}
function polyEval(p, x) { let y = p[0]; for (let i = 1; i < p.length; i++) y = mul(y, x) ^ p[i]; return y; }
function polyDiv(dividend, divisor) {
  const out = dividend.slice();
  for (let i = 0; i < dividend.length - (divisor.length - 1); i++) {
    const c = out[i];
    if (c) for (let j = 1; j < divisor.length; j++) if (divisor[j]) out[i + j] ^= mul(divisor[j], c);
  }
  const sep = out.length - (divisor.length - 1);
  return [out.slice(0, sep), out.slice(sep)];
}

const genCache = {};
function generator(nsym) {
  if (!genCache[nsym]) { let g = [1]; for (let i = 0; i < nsym; i++) g = polyMul(g, [1, pow(2, i)]); genCache[nsym] = g; }
  return genCache[nsym];
}

/** data: array of nibbles (length + nsym <= 15). Returns data + nsym check nibbles. */
export function rsEncode(data, nsym) {
  const gen = generator(nsym);
  const out = data.concat(new Array(nsym).fill(0));
  for (let i = 0; i < data.length; i++) {
    const c = out[i];
    if (c) for (let j = 1; j < gen.length; j++) out[i + j] ^= mul(gen[j], c);
  }
  for (let i = 0; i < data.length; i++) out[i] = data[i];
  return out;
}

function syndromes(msg, nsym) {
  const s = [0];
  for (let i = 0; i < nsym; i++) s.push(polyEval(msg, pow(2, i)));
  return s;
}

function forneySyndromes(synd, erasePos, n) {
  const f = synd.slice(1);
  for (const p of erasePos) {
    const x = pow(2, n - 1 - p);
    for (let j = 0; j < f.length - 1; j++) f[j] = mul(f[j], x) ^ f[j + 1];
  }
  return f;
}

function errorLocator(synd, nsym, eraseCount) {
  let loc = [1], old = [1];
  const shift = synd.length > nsym ? synd.length - nsym : 0;
  for (let i = 0; i < nsym - eraseCount; i++) {
    const K = i + shift;
    let delta = synd[K];
    for (let j = 1; j < loc.length; j++) delta ^= mul(loc[loc.length - 1 - j], synd[K - j]);
    old = old.concat([0]);
    if (delta) {
      if (old.length > loc.length) {
        const nl = polyScale(old, delta);
        old = polyScale(loc, inv(delta));
        loc = nl;
      }
      loc = polyAdd(loc, polyScale(old, delta));
    }
  }
  while (loc.length && loc[0] === 0) loc.shift();
  if ((loc.length - 1 - eraseCount) * 2 + eraseCount > nsym) return null;
  return loc;
}

function findErrors(locRev, n) {
  const errs = locRev.length - 1;
  const pos = [];
  for (let i = 0; i < n; i++) if (polyEval(locRev, pow(2, i)) === 0) pos.push(n - 1 - i);
  return pos.length === errs ? pos : null;
}

function correctErrata(msg, synd, errPos) {
  const coefPos = errPos.map(p => msg.length - 1 - p);
  let loc = [1];
  for (const c of coefPos) loc = polyMul(loc, polyAdd([1], [pow(2, c), 0]));
  const sRev = synd.slice().reverse();
  const evalRev = polyDiv(polyMul(sRev, loc), [1].concat(new Array(loc.length).fill(0)))[1];
  const ev = evalRev.slice().reverse();
  const X = coefPos.map(c => pow(2, c));
  const E = new Array(msg.length).fill(0);
  for (let i = 0; i < X.length; i++) {
    const Xi = X[i], XiInv = inv(Xi);
    let prime = 1;
    for (let j = 0; j < X.length; j++) if (j !== i) prime = mul(prime, 1 ^ mul(XiInv, X[j]));
    if (!prime) return null;
    const y = mul(Xi, polyEval(ev.slice().reverse(), XiInv));
    E[errPos[i]] = div(y, prime);
  }
  return polyAdd(msg, E);
}

/**
 * Decode a codeword (data + nsym check nibbles). erasures = indexes known to be unreliable.
 * Returns the corrected data nibbles, or null if it can't be repaired.
 */
export function rsDecode(codeword, nsym, erasures = []) {
  if (erasures.length > nsym) return null;
  const msg = codeword.slice();
  for (const e of erasures) msg[e] = 0;
  let synd = syndromes(msg, nsym);
  if (Math.max(...synd) === 0) return msg.slice(0, -nsym);
  const fs = forneySyndromes(synd, erasures, msg.length);
  const loc = errorLocator(fs, nsym, erasures.length);
  if (!loc) return null;
  const errPos = findErrors(loc.slice().reverse(), msg.length);
  if (!errPos) return null;
  const fixed = correctErrata(msg, synd, erasures.concat(errPos));
  if (!fixed) return null;
  synd = syndromes(fixed, nsym);
  if (Math.max(...synd) !== 0) return null;
  return fixed.slice(0, -nsym);
}
