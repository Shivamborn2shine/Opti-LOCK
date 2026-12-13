// Shareable unlock-sound export: small MP3 (not WAV) that every chat app accepts.
// (Decoding MP3 needs a browser; that path was verified in Chrome: direct and after Opus 16 kbps re-compression.)
import { makeUnlockSoundFile, shareableMorsePcm } from '../src/soundFile.js';

export async function run() {
  const f = makeUnlockSoundFile('6B599201', 'balanced');
  const head = new Uint8Array(await f.slice(0, 2).arrayBuffer());
  const wavKB = (44 + shareableMorsePcm('6B599201').length * 2) / 1024;
  return [
    { name: 'Sound file is MP3 (audio/mpeg, valid frame header)', ok: f.type === 'audio/mpeg' && f.name.endsWith('.mp3') && head[0] === 0xff && (head[1] & 0xe0) === 0xe0, detail: f.name },
    { name: 'Sound file is small enough for any chat app', ok: f.size < 200 * 1024, detail: `${Math.round(f.size / 1024)} KB (WAV would be ${Math.round(wavKB)} KB)` }
  ];
}
