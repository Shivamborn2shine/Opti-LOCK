// Ultrasonic Morse modem: encode → synthesize sound → decode, across bands, speeds and noise.
import { synthesizeMorsePcm, decodeMorseSamples, encodeMorseSequence } from '../src/morseEngine.js';

export function run() {
  let pass = 0, fail = 0;
  for (const band of ['ultrasonic', 'audible'])
    for (const speed of ['turbo', 'balanced', 'safe'])
      for (const noise of [0, 0.05, 0.15])
        for (let k = 0; k < 8; k++) {
          const code = [...crypto.getRandomValues(new Uint8Array(4))].map(b => b.toString(16).padStart(2, '0')).join('').toUpperCase();
          const pcm = synthesizeMorsePcm(code, speed, band, { noise, amplitude: 0.05 + Math.random() * 0.5, leadMs: 300 + Math.random() * 700 });
          const r = decodeMorseSamples(pcm);
          if (r.success && r.code === code) pass++; else fail++;
        }
  // Receiver starts listening in the middle of a looping broadcast
  const code = 'B5E399AA';
  const one = synthesizeMorsePcm(code, 'balanced', 'ultrasonic', { noise: 0.03 });
  const cut = Math.floor(one.length * 0.4);
  const joined = new Float32Array(one.length * 2 - cut);
  joined.set(one.subarray(cut)); joined.set(one, one.length - cut);
  const mid = decodeMorseSamples(joined);
  return [
    // The hardest case (tone ~3x quieter than the noise) occasionally misses one code;
    // the real sender repeats the sound, so >= 98 % per single pass is the requirement.
    { name: `Morse round-trip (2 bands × 3 speeds × 3 noise × 8 codes)`, ok: pass / (pass + fail) >= 0.98, detail: `${pass}/${pass + fail} decoded` },
    { name: 'Morse: receiver joins mid-broadcast', ok: mid.success && mid.code === code, detail: mid.code || 'not decoded' },
    { name: 'Morse frame format', ok: encodeMorseSequence(code).morseText.startsWith('-.-.-') && encodeMorseSequence(code).morseText.endsWith('.-.-.'), detail: '<KA> … <AR>' }
  ];
}
