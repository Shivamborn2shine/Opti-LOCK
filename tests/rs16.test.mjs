// Reed–Solomon GF(16): random errors and erasures within capacity must always be corrected.
import { rsEncode, rsDecode } from '../src/rs16.js';

export function run() {
  const R = k => Math.floor(Math.random() * k);
  let ok = 0, n = 0;
  for (const [k, nsym] of [[11, 4], [8, 6], [5, 4], [9, 6]]) for (let t = 0; t < 4000; t++) {
    const data = Array.from({ length: k }, () => R(16));
    const cw = rsEncode(data, nsym);
    const nErr = R(Math.floor(nsym / 2) + 1);
    const nEra = R(nsym - 2 * nErr + 1);                      // stay within 2e + f <= nsym
    const idx = [...Array(cw.length).keys()].sort(() => Math.random() - 0.5);
    const rx = cw.slice();
    for (const p of idx.slice(0, nErr)) rx[p] ^= 1 + R(15);
    const era = idx.slice(nErr, nErr + nEra);
    for (const p of era) rx[p] = R(16);
    const d = rsDecode(rx, nsym, era);
    n++; if (d && d.join() === data.join()) ok++;
  }
  return [{ name: 'Reed–Solomon GF(16) errors + erasures within capacity', ok: ok === n, detail: `${ok}/${n} corrected` }];
}
