import { SonicStreamDecoder, simulateLoopbackStream, SPEED_PRESETS, FREQUENCY_PROFILES } from './src/sonicEngine.js';

console.log('Testing SonicStreamDecoder and simulateLoopbackStream in Node environment...');

const testCode = 'B5E399AA';
const speedKey = 'balanced';
const profileKey = 'ultrasonic';
const prof = FREQUENCY_PROFILES[profileKey];

const decoder = new SonicStreamDecoder({
  symbolMs: SPEED_PRESETS[speedKey].symbolMs,
  freqMark: prof.mark,
  freqSpace: prof.space,
  profileKey: profileKey,
  multiSpeed: true,
  dualProfile: true
});

let frames = 0;
let finalRes = null;

const states = new Set();
await simulateLoopbackStream(testCode, speedKey, profileKey, (chunk) => {
  frames++;
  const res = decoder.processAudioChunk(chunk, frames * chunkMs);
  if (res.state && res.state !== 'idle') states.add(res.state);
  if (res.state === 'success' || (res.code && res.crcMatch)) {
    finalRes = res;
  }
});

console.log(`Processed ${frames} audio chunks. States visited:`, Array.from(states));

console.log(`Processed ${frames} audio chunks.`);
if (finalRes && finalRes.code === testCode) {
  console.log(`[PASS] Decoded token: ${finalRes.code} (CRC: 0x${finalRes.receivedCrcHex}, FEC: ${finalRes.fecCorrected})`);
  process.exit(0);
} else {
  console.log(`[FAIL] Result:`, finalRes);
  process.exit(1);
}
