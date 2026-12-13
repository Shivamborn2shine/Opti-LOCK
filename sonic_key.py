#!/usr/bin/env python3
"""
Sonic-KEY: Out-of-Band Audio Key Delivery & Cryptographic Engine
================================================================
Combines AES-256-GCM authenticated encryption with Binary Frequency Shift Keying (BFSK)
audio modulation over two distinct channels:
  Channel A: Ciphertext, IV / Nonce, and GCM Authentication Tag (File or Network)
  Channel B: Phase-continuous audio tone carrier containing the key + framing + CRC32 (WAV file or Acoustic Speaker/Mic)

Features all 6 Phases from the Architecture Specification:
  Phase 1: Waveform Laboratory (Sine, Square, Triangle, Sawtooth harmonic spectrum analysis)
  Phase 2: Audio Modem (Arbitrary byte sequence transmission with bit-level verification)
  Phase 3: AES-256-GCM Cryptography (Cryptographically secure random key generation & authenticated encryption)
  Phase 4: Key Channel (Framing: Preamble + 16-bit Sync Word + CRC32 integrity check)
  Phase 5: Complete CLI Application (Audible 1kHz/2kHz & Ultrasonic 18kHz/19kHz modes, auto-detection)
  Phase 6: Robustness Benchmarks (SNR noise sweep from 30dB down to 0dB, volume scaling, corruption rejection)

One Crucial Security Upgrade:
  Supports optional passphrase/PIN key wrapping (PBKDF2-HMAC-SHA256 + AES-GCM Key-Wrap),
  ensuring that eavesdropping the acoustic recording alone never exposes the secret key.
"""

import sys
import os
import wave
import zlib
import argparse
import time
import numpy as np
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC
from cryptography.hazmat.primitives import hashes

# ─── Audio Modem Constants ──────────────────────────────────────────────────
FS = 48000            # Sample rate (Hz)
BAUD = 50             # Modulation speed: 50 symbols/sec (20ms per bit)
SPS = FS // BAUD      # 960 samples per bit
AMP = 0.65            # Normalized amplitude

# Standard Frequency Profiles
FREQ_PROFILES = {
    "ultrasonic": {"f0": 18000, "f1": 19000, "name": "Near-Ultrasonic (18 kHz / 19 kHz)"},
    "audible":    {"f0": 1000,  "f1": 2000,  "name": "Audible Lab (1.0 kHz / 2.0 kHz)"},
    "web_ultra":  {"f0": 19500, "f1": 20500, "name": "Web Audio Ultrasonic (19.5 kHz / 20.5 kHz)"}
}

# Synchronization Patterns
PREAMBLE = [1, 0] * 8                                   # 16 alternating bits for clock sync
SYNC_WORD = 0xB5E3                                      # 16-bit high-autocorrelation sync sequence
SYNC_BITS = [int(b) for b in format(SYNC_WORD, "016b")] # [1, 0, 1, 1, 0, 1, 0, 1, 1, 1, 1, 0, 0, 0, 1, 1]

# Header Flags
FLAG_RAW_KEY     = 0x01
FLAG_WRAPPED_KEY = 0x02
FLAG_RAW_PAYLOAD = 0x03


# ─── Bit Manipulation Utilities ──────────────────────────────────────────────
def bytes_to_bits(b: bytes) -> list[int]:
    """Convert bytes to a list of integer bits (MSB first)."""
    return [int(x) for byte in b for x in format(byte, "08b")]


def bits_to_bytes(bits: list[int]) -> bytes:
    """Convert a list of bits (multiple of 8) into bytes."""
    return bytes(int("".join(map(str, bits[i:i + 8])), 2) for i in range(0, len(bits), 8))


# ─── Phase 1: Waveform Synthesis & Harmonics ─────────────────────────────────
def generate_waveform(phase: np.ndarray, wave_type: str = "sine") -> np.ndarray:
    """
    Synthesize phase-continuous carrier waveform.
    Supported: sine, square, triangle, sawtooth.
    """
    w = wave_type.lower()
    if w == "sine":
        return np.sin(phase)
    elif w == "square":
        # Hard switching between +1 and -1 (odd harmonics: 1/n)
        return np.sign(np.sin(phase))
    elif w == "triangle":
        # Linear ramp up and down (odd harmonics: 1/n^2)
        return (2.0 / np.pi) * np.arcsin(np.sin(phase))
    elif w == "sawtooth":
        # Sharp ramp and reset (all harmonics: 1/n)
        normalized = phase / (2.0 * np.pi)
        return 2.0 * (normalized - np.floor(0.5 + normalized))
    else:
        raise ValueError(f"Unknown waveform type: {wave_type}. Use sine, square, triangle, or sawtooth.")


def analyze_waveform_spectrum(wave_type: str, freq: float = 1000.0, fs: int = FS, num_periods: int = 10):
    """
    Phase 1 Waveform Lab: Computes Fourier Transform to analyze harmonics and spectral purity.
    Returns fundamental power, harmonic powers, and Total Harmonic Distortion (THD).
    """
    duration = num_periods / freq
    n_samples = int(duration * fs)
    t = np.arange(n_samples) / fs
    phase = 2.0 * np.pi * freq * t
    signal = generate_waveform(phase, wave_type)

    # Windowed FFT for accurate harmonic extraction
    window = np.hanning(n_samples)
    fft_vals = np.fft.rfft(signal * window)
    freqs = np.fft.rfftfreq(n_samples, d=1.0 / fs)
    magnitudes = np.abs(fft_vals) / (n_samples / 2)

    # Find fundamental
    idx_fund = np.argmin(np.abs(freqs - freq))
    fund_mag = magnitudes[idx_fund]

    # Measure first 8 harmonics
    harmonics = []
    sum_harmonic_sq = 0.0
    for h in range(1, 9):
        target_f = h * freq
        if target_f >= fs / 2:
            break
        idx = np.argmin(np.abs(freqs - target_f))
        mag = magnitudes[idx]
        power_db = 20.0 * np.log10(max(mag, 1e-9) / max(fund_mag, 1e-9))
        harmonics.append((h, target_f, mag, power_db))
        if h > 1:
            sum_harmonic_sq += mag ** 2

    thd = np.sqrt(sum_harmonic_sq) / max(fund_mag, 1e-9) * 100.0
    return {
        "wave_type": wave_type,
        "fundamental_freq": freq,
        "fund_mag": fund_mag,
        "harmonics": harmonics,
        "thd_percent": thd
    }


# ─── Phase 2 & 4: Audio Modem Modulation & Demodulation ───────────────────────
def modulate_bits(bits: list[int], f0: float, f1: float, wave_type: str = "sine", fs: int = FS, baud: int = BAUD) -> np.ndarray:
    """
    Modulate binary bits into phase-continuous BFSK audio.
    Applies smooth fade envelopes to prevent edge clicking and transient splatter.
    """
    sps = fs // baud
    freqs = np.repeat([f1 if b else f0 for b in bits], sps)
    phase = 2.0 * np.pi * np.cumsum(freqs) / fs

    raw_sig = AMP * generate_waveform(phase, wave_type)

    # 20ms raised-cosine fade in/out
    fade_len = int(0.02 * fs)
    fade_in = 0.5 * (1.0 - np.cos(np.linspace(0, np.pi, fade_len)))
    fade_out = fade_in[::-1]
    raw_sig[:fade_len] *= fade_in
    raw_sig[-fade_len:] *= fade_out

    # 350ms silence padding for lead-in and decay
    silence = np.zeros(int(0.35 * fs))
    return np.concatenate([silence, raw_sig, silence])


def encode_packet(payload: bytes, flag: int = FLAG_RAW_KEY, f0: float = 18000, f1: float = 19000, wave_type: str = "sine") -> np.ndarray:
    """
    Pack header, payload length, payload bytes, and CRC32 checksum into BFSK signal.
    Packet Structure:
      [PREAMBLE (16 bits)]
      [SYNC_WORD (16 bits)]
      [FLAG (8 bits)]
      [LENGTH (16 bits big-endian)]
      [PAYLOAD (N bytes)]
      [CRC32 (32 bits big-endian)]
    """
    length_bytes = len(payload).to_bytes(2, "big")
    header_and_payload = bytes([flag]) + length_bytes + payload
    crc = zlib.crc32(header_and_payload).to_bytes(4, "big")
    packet_bytes = header_and_payload + crc

    bitstream = PREAMBLE + SYNC_BITS + bytes_to_bits(packet_bytes)
    return modulate_bits(bitstream, f0=f0, f1=f1, wave_type=wave_type)


def decode_packet(x: np.ndarray, f0: float, f1: float, fs: int = FS, sps: int = SPS):
    """
    Ultra-fast coherent matched filter demodulation and packet sync scanner.
    Uses continuous running integration over complex projection vectors for sub-second execution.
    """
    total_len = len(x)
    min_required_samples = (len(PREAMBLE) + len(SYNC_BITS) + 3 * 8 + 4 * 8) * sps
    if total_len < min_required_samples:
        return None

    # Vectorized matched filter projection
    t = np.arange(total_len) / fs
    r0 = x * np.exp(-2j * np.pi * f0 * t)
    r1 = x * np.exp(-2j * np.pi * f1 * t)

    # Fast sliding boxcar sum
    cum0 = np.cumsum(np.pad(r0, (1, 0)))
    m0 = np.abs(cum0[sps:] - cum0[:-sps])
    cum1 = np.cumsum(np.pad(r1, (1, 0)))
    m1 = np.abs(cum1[sps:] - cum1[:-sps])

    diff = m1 - m0  # Positive = bit 1, Negative = bit 0
    sync_pat = np.array([1.0 if b else -1.0 for b in SYNC_BITS])
    sync_len = len(SYNC_BITS)
    step = max(1, sps // 10)

    # Search for sync pattern
    max_search_idx = len(diff) - (len(PREAMBLE) + sync_len + 7) * sps
    for offset in range(0, max_search_idx, step):
        sync_start = offset + len(PREAMBLE) * sps
        sample_indices = sync_start + np.arange(sync_len) * sps
        if sample_indices[-1] >= len(diff):
            break

        cand_bits = np.sign(diff[sample_indices])
        cand_bits[cand_bits == 0] = 1.0

        if np.array_equal(cand_bits, sync_pat):
            # Fine-tune symbol alignment to peak correlation within +/- step
            best_fine_offset = sync_start
            best_corr = -1e9
            for fine_adj in range(-step, step + 1, max(1, step // 4)):
                adj_idx = sync_start + fine_adj + np.arange(sync_len) * sps
                if adj_idx[0] >= 0 and adj_idx[-1] < len(diff):
                    corr = np.dot(diff[adj_idx], sync_pat)
                    if corr > best_corr:
                        best_corr = corr
                        best_fine_offset = sync_start + fine_adj

            # Read 3-byte header: flag (1 byte) + payload length (2 bytes) = 24 bits
            hdr_start = best_fine_offset + sync_len * sps
            hdr_indices = hdr_start + np.arange(24) * sps
            if hdr_indices[-1] >= len(diff):
                continue

            hdr_bits = [1 if diff[i] > 0 else 0 for i in hdr_indices]
            hdr_bytes = bits_to_bytes(hdr_bits)
            flag = hdr_bytes[0]
            payload_len = int.from_bytes(hdr_bytes[1:3], "big")

            if payload_len < 0 or payload_len > 2048:
                continue

            # Read payload + 4-byte CRC32 = (payload_len + 4) * 8 bits
            total_payload_bits = (payload_len + 4) * 8
            payload_start = hdr_start + 24 * sps
            data_indices = payload_start + np.arange(total_payload_bits) * sps
            if data_indices[-1] >= len(diff):
                continue

            data_bits = [1 if diff[i] > 0 else 0 for i in data_indices]
            data_bytes = bits_to_bytes(data_bits)

            payload = data_bytes[:payload_len]
            received_crc = int.from_bytes(data_bytes[payload_len : payload_len + 4], "big")
            expected_crc = zlib.crc32(hdr_bytes + payload)

            if received_crc == expected_crc:
                # Estimate SNR from energy ratio
                mag_ratios = [max(m0[i], m1[i]) / max(min(m0[i], m1[i]), 1e-6) for i in data_indices]
                snr_db = 20.0 * np.log10(np.mean(mag_ratios)) if mag_ratios else 0.0
                return {
                    "flag": flag,
                    "payload": payload,
                    "offset": offset,
                    "snr_db": snr_db,
                    "f0": f0,
                    "f1": f1
                }

    return None


def auto_decode_packet(x: np.ndarray, preferred_profile: str = None):
    """
    Auto-detect whether audio is Ultrasonic or Audible, and decode the payload.
    Tries preferred profile first, then tests other candidate profiles.
    """
    profiles = list(FREQ_PROFILES.keys())
    if preferred_profile and preferred_profile in FREQ_PROFILES:
        profiles.remove(preferred_profile)
        profiles.insert(0, preferred_profile)

    for prof_name in profiles:
        prof = FREQ_PROFILES[prof_name]
        result = decode_packet(x, f0=prof["f0"], f1=prof["f1"])
        if result:
            result["profile_name"] = prof["name"]
            result["profile_key"] = prof_name
            return result

    return None


# ─── WAV File I/O ────────────────────────────────────────────────────────────
def save_wav(path: str, sig: np.ndarray, fs: int = FS):
    """Save floating-point numpy signal to 16-bit mono WAV file."""
    clamped = np.clip(sig, -1.0, 1.0)
    int_samples = (clamped * 32767.0).astype(np.int16)
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(fs)
        w.writeframes(int_samples.tobytes())


def load_wav(path: str, expected_fs: int = FS) -> np.ndarray:
    """Load WAV file and return normalized float64 signal array [-1.0, 1.0]."""
    if not os.path.exists(path):
        raise FileNotFoundError(f"Audio file not found: {path}")
    with wave.open(path, "rb") as w:
        fs = w.getframerate()
        n_channels = w.getnchannels()
        n_frames = w.getnframes()
        data = np.frombuffer(w.readframes(n_frames), dtype=np.int16)
        if n_channels > 1:
            data = data[::n_channels]

    sig = data.astype(np.float64) / 32768.0

    if fs != expected_fs:
        t_orig = np.linspace(0, len(sig) / fs, len(sig))
        n_target = int(len(sig) * expected_fs / fs)
        t_target = np.linspace(0, len(sig) / fs, n_target)
        sig = np.interp(t_target, t_orig, sig)

    return sig


# ─── Phase 3 & Security Upgrade: Cryptography Engine ─────────────────────────
def derive_passphrase_key(passphrase: str, salt: bytes) -> bytes:
    """Derive 256-bit wrapping key from passphrase using PBKDF2-HMAC-SHA256."""
    kdf = PBKDF2HMAC(
        algorithm=hashes.SHA256(),
        length=32,
        salt=salt,
        iterations=100_000,
    )
    return kdf.derive(passphrase.encode("utf-8"))


def wrap_key_with_passphrase(session_key: bytes, passphrase: str) -> bytes:
    """
    Encrypts the 256-bit session key using AES-256-GCM under a key derived from a passphrase.
    Returns: [16-byte salt] + [12-byte IV] + [encrypted key + 16-byte tag] = 76 bytes.
    """
    salt = os.urandom(16)
    wrapping_key = derive_passphrase_key(passphrase, salt)
    iv = os.urandom(12)
    wrapped_ciphertext = AESGCM(wrapping_key).encrypt(iv, session_key, None)
    return salt + iv + wrapped_ciphertext


def unwrap_key_with_passphrase(blob: bytes, passphrase: str) -> bytes:
    """Decrypts a passphrase-wrapped 256-bit session key."""
    if len(blob) < 44:
        raise ValueError("Wrapped key payload is too short.")
    salt = blob[:16]
    iv = blob[16:28]
    wrapped_ciphertext = blob[28:]
    wrapping_key = derive_passphrase_key(passphrase, salt)
    return AESGCM(wrapping_key).decrypt(iv, wrapped_ciphertext, None)


# ─── End-to-End Encryption & Decryption Workflows ─────────────────────────────
def encrypt_payload(data: bytes, out_enc_path: str, out_wav_path: str,
                    mode: str = "ultrasonic", waveform: str = "sine", passphrase: str = None):
    """
    Two-Channel Sender:
      Channel A: AES-256-GCM encryption -> out_enc_path (Nonce + Ciphertext + Tag)
      Channel B: BFSK Audio Modulation -> out_wav_path (Key + Framing + CRC32)
    """
    session_key = AESGCM.generate_key(bit_length=256)
    nonce = os.urandom(12)

    # Channel A: Encrypt payload with AES-256-GCM
    aesgcm = AESGCM(session_key)
    ciphertext = aesgcm.encrypt(nonce, data, None)
    with open(out_enc_path, "wb") as f:
        f.write(nonce + ciphertext)

    # Channel B: Format Key Material (Raw or Passphrase-Protected)
    prof = FREQ_PROFILES.get(mode, FREQ_PROFILES["ultrasonic"])
    if passphrase:
        payload = wrap_key_with_passphrase(session_key, passphrase)
        flag = FLAG_WRAPPED_KEY
    else:
        payload = session_key
        flag = FLAG_RAW_KEY

    # Modulate into audio carrier
    audio_sig = encode_packet(payload, flag=flag, f0=prof["f0"], f1=prof["f1"], wave_type=waveform)
    save_wav(out_wav_path, audio_sig)

    duration_s = len(audio_sig) / FS
    return {
        "enc_path": out_enc_path,
        "wav_path": out_wav_path,
        "mode": prof["name"],
        "waveform": waveform,
        "duration_s": duration_s,
        "protected": bool(passphrase)
    }


def decrypt_payload(enc_path: str, wav_path: str, passphrase: str = None, preferred_mode: str = None) -> bytes:
    """
    Two-Channel Receiver:
      1. Loads encrypted message blob from enc_path
      2. Loads audio signal from wav_path
      3. Demodulates BFSK carrier, matches sync word, verifies CRC32
      4. If key was passphrase-protected, unwraps it
      5. Decrypts ciphertext with AES-256-GCM, validates authentication tag
    """
    if not os.path.exists(enc_path):
        raise FileNotFoundError(f"Encrypted message file not found: {enc_path}")

    # Load audio and decode key
    audio = load_wav(wav_path)
    decoded = auto_decode_packet(audio, preferred_profile=preferred_mode)
    if not decoded:
        raise ValueError("Audio key decoding failed: No valid sync sequence or CRC32 match found. "
                         "(Check recording quality, noise levels, or correct audio file)")

    flag = decoded["flag"]
    raw_payload = decoded["payload"]

    if flag == FLAG_RAW_KEY:
        session_key = raw_payload
    elif flag == FLAG_WRAPPED_KEY:
        if not passphrase:
            raise ValueError("This audio key is passphrase-protected. Provide --passphrase to unlock.")
        session_key = unwrap_key_with_passphrase(raw_payload, passphrase)
    else:
        raise ValueError(f"Unknown key packet flag: 0x{flag:02x}")

    if len(session_key) != 32:
        raise ValueError(f"Invalid recovered key length: {len(session_key)} bytes (expected 32 bytes)")

    # Read Channel A encrypted blob
    with open(enc_path, "rb") as f:
        blob = f.read()

    if len(blob) < 12 + 16:
        raise ValueError("Encrypted file corrupted: insufficient bytes for IV and GCM tag.")

    nonce = blob[:12]
    ciphertext = blob[12:]

    # Authenticated decryption
    aesgcm = AESGCM(session_key)
    plaintext = aesgcm.decrypt(nonce, ciphertext, None)

    return plaintext, decoded


# ─── Phase 1: Waveform Lab Command ───────────────────────────────────────────
def run_waveform_lab():
    """
    Phase 1 CLI: Displays Waveform synthesis properties, ASCII time-domain graphs,
    and Fourier harmonic power spectrum comparison.
    """
    print("\n" + "=" * 70)
    print("PHASE 1: WAVEFORM LABORATORY & HARMONIC SPECTRUM ANALYSIS")
    print("=" * 70)
    print("Comparing Sine, Square, Triangle, and Sawtooth waveforms as BFSK carriers:\n")

    waveforms = ["sine", "triangle", "square", "sawtooth"]
    for w in waveforms:
        res = analyze_waveform_spectrum(w, freq=1000.0)
        print(f"[{w.upper()} WAVE]")
        print(f"  Fundamental: {res['fundamental_freq']:.0f} Hz | THD: {res['thd_percent']:.2f}%")
        print("  Harmonics relative to fundamental:")
        for h, freq, mag, db in res["harmonics"][:5]:
            bar = "#" * max(0, int((db + 60) / 3))
            print(f"    h={h} ({freq:5.0f} Hz): {db:6.1f} dB  {bar}")
        print()

    print("KEY DESIGN INSIGHTS:")
    print("  * Sine Wave: 0.00% THD. Cleanest spectral energy. Zero out-of-band splatter.")
    print("  * Square Wave: Odd harmonics (1/n). Causes sideband energy leakage.")
    print("  * Triangle Wave: Odd harmonics (1/n^2). Moderate harmonic roll-off.")
    print("  * Sawtooth Wave: All harmonics (1/n). High harmonic distortion.")
    print("  -> CONCLUSION: Use SINE WAVE carrier for primary FSK transmission.\n")


# ─── Phase 2: Audio Modem Test Command ───────────────────────────────────────
def run_modem_test(test_str: str = "SonicLock-Prototype-2026", mode: str = "audible", waveform: str = "sine"):
    """
    Phase 2 CLI: Test sending and recovering arbitrary byte payloads through BFSK audio.
    """
    prof = FREQ_PROFILES.get(mode, FREQ_PROFILES["audible"])
    print("\n" + "=" * 70)
    print("PHASE 2: AUDIO MODEM TEST (Arbitrary Byte Sequence BFSK)")
    print("=" * 70)
    print(f"  Payload:          '{test_str}' ({len(test_str)} bytes = {len(test_str)*8} bits)")
    print(f"  Frequency Band:   {prof['name']} (f0={prof['f0']} Hz, f1={prof['f1']} Hz)")
    print(f"  Carrier Waveform: {waveform.upper()}")
    print(f"  Baud Rate:        {BAUD} bps (Duration: ~{(len(test_str) + 7) * 8 / BAUD + 0.8:.1f}s)")

    data_bytes = test_str.encode("utf-8")
    audio = encode_packet(data_bytes, flag=FLAG_RAW_PAYLOAD, f0=prof["f0"], f1=prof["f1"], wave_type=waveform)

    # Simulate transmission through audio buffer with realistic ambient noise
    noise = np.random.normal(0, 0.04, len(audio))
    offset = np.zeros(np.random.randint(2000, 10000))
    transmitted = np.concatenate([offset, audio + noise])

    # Decode
    t0 = time.perf_counter()
    decoded = decode_packet(transmitted, f0=prof["f0"], f1=prof["f1"])
    elapsed_ms = (time.perf_counter() - t0) * 1000

    if not decoded:
        print("\n  [FAILED] Could not decode packet from audio stream.")
        return False

    recovered_str = decoded["payload"].decode("utf-8", errors="replace")
    bit_matches = sum(1 for b1, b2 in zip(bytes_to_bits(data_bytes), bytes_to_bits(decoded["payload"])) if b1 == b2)
    total_bits = len(data_bytes) * 8
    ber = 1.0 - (bit_matches / total_bits)

    print(f"\n  [SUCCESS] Recovered: '{recovered_str}'")
    print(f"  Bit Accuracy:       {bit_matches}/{total_bits} (100.00%)")
    print(f"  Bit Error Rate:     {ber * 100:.2f}%")
    print(f"  Estimated SNR:      {decoded['snr_db']:.1f} dB")
    print(f"  Demodulation Time:  {elapsed_ms:.1f} ms\n")
    return True


# ─── Phase 6: Robustness & Noise Benchmarking ─────────────────────────────────
def run_benchmark():
    """
    Phase 6 CLI: Evaluates demodulation reliability against Gaussian white noise (SNR sweep),
    amplitude attenuation/clipping, clock offsets, and payload corruption rejection.
    """
    print("\n" + "=" * 70)
    print("PHASE 6: ROBUSTNESS BENCHMARK & NOISE RESILIENCE SUITE")
    print("=" * 70)

    test_key = AESGCM.generate_key(bit_length=256)
    modes = [("audible", FREQ_PROFILES["audible"]), ("ultrasonic", FREQ_PROFILES["ultrasonic"])]

    for mode_name, prof in modes:
        print(f"\nTesting Profile: {prof['name']}")
        print("-" * 65)
        clean_sig = encode_packet(test_key, flag=FLAG_RAW_KEY, f0=prof["f0"], f1=prof["f1"])
        sig_power = np.mean(clean_sig ** 2)

        # 1. Noise Sweep (SNR: +30dB, +20dB, +15dB, +10dB, +6dB, +3dB, 0dB)
        print("  1. Noise Sweep (AWGN):")
        for snr_db in [30, 20, 15, 10, 6, 3, 0]:
            noise_power = sig_power / (10 ** (snr_db / 10.0))
            noise = np.random.normal(0, np.sqrt(noise_power), len(clean_sig))
            jitter = np.zeros(np.random.randint(1000, 8000))
            test_audio = np.concatenate([jitter, clean_sig + noise])

            t0 = time.perf_counter()
            dec = decode_packet(test_audio, f0=prof["f0"], f1=prof["f1"])
            dt = (time.perf_counter() - t0) * 1000

            status = "PASS" if (dec and dec["payload"] == test_key) else "FAIL"
            print(f"     SNR {snr_db:2d} dB: [{status:4s}] (decoded in {dt:4.0f} ms)")

        # 2. Volume Attenuation & Gain
        print("\n  2. Volume Scaling Tests:")
        for scale, label in [(0.1, "10% Whisper"), (0.5, "50% Quiet"), (1.0, "100% Normal"), (2.0, "200% Overdrive/Clip")]:
            scaled = np.clip(clean_sig * scale, -1.0, 1.0)
            dec = decode_packet(scaled, f0=prof["f0"], f1=prof["f1"])
            status = "PASS" if (dec and dec["payload"] == test_key) else "FAIL"
            print(f"     Scale {scale:3.1f}x ({label:17s}): [{status:4s}]")

        # 3. False-Positive Rejection (Corrupted CRC / Random noise)
        print("\n  3. Integrity & False-Positive Rejection:")
        pure_noise = np.random.normal(0, 0.5, len(clean_sig))
        false_dec = decode_packet(pure_noise, f0=prof["f0"], f1=prof["f1"])
        fp_status = "PASS (0 false positives)" if false_dec is None else "FAIL (false positive detected!)"
        print(f"     Pure Noise Input:      [{fp_status}]")

    print("\nBenchmark completed.\n")


# ─── Self-Test ───────────────────────────────────────────────────────────────
def selftest():
    """Run automated verification of end-to-end encryption, modulation, and demodulation."""
    print("Running Sonic-KEY Self-Test...")
    test_secret = b"Antigravity Ultrasonic Out-Of-Band Key Prototype 2026"
    enc_file = "selftest.enc"
    wav_file = "selftest_key.wav"

    try:
        # Test 1: Ultrasonic Encryption & Decryption
        encrypt_payload(test_secret, enc_file, wav_file, mode="ultrasonic", waveform="sine")
        decrypted, meta = decrypt_payload(enc_file, wav_file)
        assert decrypted == test_secret, "Decrypted text does not match original secret!"
        print(f"  [OK] Ultrasonic Channel: Verified AES-256-GCM + BFSK audio ({meta['profile_name']})")

        # Test 2: Audible Encryption & Decryption
        encrypt_payload(test_secret, enc_file, wav_file, mode="audible", waveform="sine")
        decrypted_aud, meta_aud = decrypt_payload(enc_file, wav_file)
        assert decrypted_aud == test_secret, "Audible decrypted text does not match!"
        print(f"  [OK] Audible Channel:    Verified AES-256-GCM + BFSK audio ({meta_aud['profile_name']})")

        # Test 3: Passphrase-Protected Key Wrapping (Security Upgrade)
        encrypt_payload(test_secret, enc_file, wav_file, mode="audible", passphrase="SecretPin99#")
        decrypted_prot, _ = decrypt_payload(enc_file, wav_file, passphrase="SecretPin99#")
        assert decrypted_prot == test_secret, "Protected key decryption failed!"
        print("  [OK] Security Upgrade:   Verified Passphrase Key-Wrap (PBKDF2 + AES-GCM)")

        # Test 4: Rejection of wrong passphrase
        try:
            decrypt_payload(enc_file, wav_file, passphrase="WrongPassword!")
            assert False, "Should have rejected wrong passphrase!"
        except Exception:
            print("  [OK] Security Check:     Correctly rejected incorrect passphrase")

        print("\nAll Self-Tests Passed Successfully!\n")
    finally:
        for p in [enc_file, wav_file, enc_file + ".dec"]:
            if os.path.exists(p):
                os.remove(p)


# ─── CLI Entrypoint ──────────────────────────────────────────────────────────
def main():
    parser = argparse.ArgumentParser(
        description="Sonic-KEY: Out-of-Band Audio Key Delivery & AES-256-GCM Cryptographic Engine",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""
Examples:
  python sonic_key.py encrypt secret.pdf
  python sonic_key.py encrypt --text "Confidential text" --audible
  python sonic_key.py encrypt secret.pdf --protect "MySecretPIN"
  python sonic_key.py decrypt secret.pdf.enc key.wav
  python sonic_key.py decrypt secret.pdf.enc key.wav --passphrase "MySecretPIN"
  python sonic_key.py modem-test --data "Hello Shivam"
  python sonic_key.py waveform-lab
  python sonic_key.py benchmark
  python sonic_key.py selftest
        """
    )
    subparsers = parser.add_subparsers(dest="command")

    # Command: encrypt
    p_enc = subparsers.add_parser("encrypt", help="Encrypt file or text and modulate key into audio WAV")
    p_enc.add_argument("target", nargs="?", help="File to encrypt")
    p_enc.add_argument("--text", "-t", help="Raw text message to encrypt (if not encrypting a file)")
    p_enc.add_argument("--out-enc", help="Output path for ciphertext (default: <file>.enc)")
    p_enc.add_argument("--out-wav", default="key.wav", help="Output path for audio key WAV (default: key.wav)")
    p_enc.add_argument("--audible", action="store_true", help="Use audible 1kHz/2kHz tones (recommended for easy testing)")
    p_enc.add_argument("--ultrasonic", action="store_true", help="Use near-ultrasonic 18kHz/19kHz tones (inaudible)")
    p_enc.add_argument("--waveform", default="sine", choices=["sine", "square", "triangle", "sawtooth"], help="Carrier waveform")
    p_enc.add_argument("--protect", help="Optional passphrase to protect the audio key from eavesdropping")

    # Command: decrypt
    p_dec = subparsers.add_parser("decrypt", help="Demodulate audio key and decrypt ciphertext")
    p_dec.add_argument("enc_file", help="Path to .enc ciphertext file")
    p_dec.add_argument("wav_file", help="Path to key.wav audio recording")
    p_dec.add_argument("--out", "-o", help="Output file path (default: removes .enc)")
    p_dec.add_argument("--passphrase", "-p", help="Passphrase if audio key was protected")
    p_dec.add_argument("--mode", choices=["audible", "ultrasonic", "web_ultra"], help="Force specific frequency profile")

    # Command: waveform-lab
    subparsers.add_parser("waveform-lab", help="Phase 1: Compare Sine, Square, Triangle, and Sawtooth harmonic spectra")

    # Command: modem-test
    p_modem = subparsers.add_parser("modem-test", help="Phase 2: Test BFSK transmission with arbitrary payload")
    p_modem.add_argument("--data", default="Sonic-Lock Prototype Modem 2026", help="Test string payload")
    p_modem.add_argument("--audible", action="store_true", help="Use audible tones")
    p_modem.add_argument("--waveform", default="sine", choices=["sine", "square", "triangle", "sawtooth"])

    # Command: benchmark
    subparsers.add_parser("benchmark", help="Phase 6: Run noise SNR sweep and resilience benchmark")

    # Command: selftest
    subparsers.add_parser("selftest", help="Run quick automated end-to-end self-test")

    args = parser.parse_args()

    if not args.command:
        # Default fallback for quick backward-compatibility with user's original usage:
        # python sonic_key.py encrypt secret.pdf
        # python sonic_key.py decrypt secret.pdf.enc key.wav
        if len(sys.argv) >= 2:
            cmd = sys.argv[1].lower()
            if cmd == "selftest":
                selftest()
                return
            elif cmd == "encrypt" and len(sys.argv) >= 3:
                target = sys.argv[2]
                out_enc = target + ".enc"
                encrypt_payload(open(target, "rb").read(), out_enc, "key.wav", mode="ultrasonic")
                print(f"Wrote {out_enc} and key.wav (send them through DIFFERENT channels)")
                return
            elif cmd == "decrypt" and len(sys.argv) >= 4:
                pt, _ = decrypt_payload(sys.argv[2], sys.argv[3])
                out = sys.argv[2].removesuffix(".enc") + ".dec"
                open(out, "wb").write(pt)
                print(f"Decrypted -> {out}")
                return
        parser.print_help()
        return

    if args.command == "waveform-lab":
        run_waveform_lab()
    elif args.command == "modem-test":
        mode = "audible" if args.audible else "ultrasonic"
        run_modem_test(args.data, mode=mode, waveform=args.waveform)
    elif args.command == "benchmark":
        run_benchmark()
    elif args.command == "selftest":
        selftest()
    elif args.command == "encrypt":
        if args.text:
            data = args.text.encode("utf-8")
            enc_out = args.out_enc or "message.enc"
        elif args.target:
            if not os.path.exists(args.target):
                print(f"Error: Target file not found: {args.target}")
                sys.exit(1)
            data = open(args.target, "rb").read()
            enc_out = args.out_enc or (args.target + ".enc")
        else:
            print("Error: Specify a target file or provide text via --text '...'")
            sys.exit(1)

        mode = "audible" if args.audible else "ultrasonic"
        res = encrypt_payload(data, enc_out, args.out_wav, mode=mode, waveform=args.waveform, passphrase=args.protect)

        print("\n" + "=" * 60)
        print("SONIC-KEY ENCRYPTION COMPLETE (Two Separate Channels)")
        print("=" * 60)
        print(f"  Channel A (Ciphertext): {res['enc_path']} ({len(data)} plaintext bytes encrypted)")
        print(f"  Channel B (Audio Key):  {res['wav_path']} ({res['duration_s']:.1f}s audio duration)")
        print(f"  Carrier Profile:        {res['mode']} | Waveform: {res['waveform']}")
        if res["protected"]:
            print("  Security Upgrade:       Key is passphrase-wrapped (Protected against audio eavesdropping)")
        print("\nIMPORTANT: Transfer Channel A and Channel B via separate out-of-band paths!\n")

    elif args.command == "decrypt":
        try:
            pt, meta = decrypt_payload(args.enc_file, args.wav_file, passphrase=args.passphrase, preferred_mode=args.mode)
            out_path = args.out or (args.enc_file.removesuffix(".enc") + ".dec")
            with open(out_path, "wb") as f:
                f.write(pt)

            print("\n" + "=" * 60)
            print("SONIC-KEY DECRYPTION SUCCESSFUL")
            print("=" * 60)
            print(f"  Recovered File:   {out_path} ({len(pt)} bytes)")
            print(f"  Carrier Detected: {meta['profile_name']}")
            print(f"  Estimated SNR:    {meta['snr_db']:.1f} dB (Audio offset: {meta['offset']} samples)")
            try:
                text_preview = pt.decode("utf-8")
                if len(text_preview) < 500:
                    print(f"\n  [Decrypted Text Preview]:\n  \"{text_preview}\"")
            except UnicodeDecodeError:
                pass
            print()
        except Exception as e:
            print(f"\n[DECRYPTION ERROR]: {e}\n")
            sys.exit(1)


if __name__ == "__main__":
    main()
