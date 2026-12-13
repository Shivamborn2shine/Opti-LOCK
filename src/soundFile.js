/**
 * Shareable unlock-sound files.
 *
 * WAV files are large and many apps (WhatsApp, Instagram, …) won't send them, so the
 * "Send a recording" option exports a small MP3 that every platform accepts.
 * The sound uses the audible 1 kHz Morse carrier: MP3/voice-note codecs remove the
 * silent 18.5 kHz band. The code is played twice so a clipped start still decodes.
 */
import { Mp3Encoder } from '@breezystack/lamejs';
import { synthesizeMorsePcm } from './morseEngine.js';
import { SAMPLE_RATE } from './sonicEngine.js';

const KBPS = 32;          // plenty for a 1 kHz tone; ~4 KB per second
const REPEATS = 2;
const GAP_MS = 1200;      // > 7 Morse units → receiver sees an end-of-frame gap

export function shareableMorsePcm(code, speedKey = 'balanced') {
  const one = synthesizeMorsePcm(code, speedKey, 'audible', { leadMs: 400, tailMs: 0, amplitude: 0.8 });
  const gap = Math.round(SAMPLE_RATE * GAP_MS / 1000);
  const out = new Float32Array(REPEATS * (one.length + gap));
  for (let r = 0; r < REPEATS; r++) out.set(one, r * (one.length + gap));
  return out;
}

export function encodeMp3(pcm, sampleRate = SAMPLE_RATE) {
  const enc = new Mp3Encoder(1, sampleRate, KBPS);
  const pcm16 = new Int16Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) pcm16[i] = Math.max(-32768, Math.min(32767, Math.round(pcm[i] * 32767)));
  const chunks = [];
  for (let i = 0; i < pcm16.length; i += 1152) {
    const buf = enc.encodeBuffer(pcm16.subarray(i, i + 1152));
    if (buf.length) chunks.push(new Uint8Array(buf));
  }
  const end = enc.flush();
  if (end.length) chunks.push(new Uint8Array(end));
  return new Blob(chunks, { type: 'audio/mpeg' });
}

/** The unlock sound as an MP3 File, ready to share or download. */
export function makeUnlockSoundFile(code, speedKey = 'balanced') {
  const blob = encodeMp3(shareableMorsePcm(code, speedKey));
  return new File([blob], 'unlock-sound.mp3', { type: 'audio/mpeg' });
}

/**
 * Share through the phone's share sheet (WhatsApp, Telegram, Gmail…) when the browser
 * supports sharing files; otherwise download it. Returns 'shared' | 'downloaded' | 'cancelled'.
 */
export async function shareOrDownload(file) {
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: 'Unlock sound', text: 'Play this near your device to unlock the message.' });
      return 'shared';
    } catch (e) {
      if (e?.name === 'AbortError') return 'cancelled';
      // fall through to download (e.g. share blocked by the browser)
    }
  }
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return 'downloaded';
}
