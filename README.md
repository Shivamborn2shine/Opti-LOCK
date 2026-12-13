# Sonic-LOCK & Sonic-KEY — Two-Channel Acoustic Key Delivery & Proximity Prototype

> 📡 **New: Pair nearby** — pair two devices by sound (Broadcast / Find nearby) or with a cloud code, then stream messages and files **over sound only**: 16-FSK with 1 carrier (far, robust) or 3 carriers in the inaudible 17.5–20 kHz band, or 4 carriers at 1–6 kHz for long range (≈185 bit/s), chosen automatically; live decoder view (`src/SignalScope.jsx`); Reed–Solomon, burst ACKs, AES-256-GCM (`src/sonicLink.js`, `src/pairCode.js`). Optional WebRTC fast link (`src/directLink.js`, relay `api/pair.js`).
>
> 📘 **New here? Read the [User Handbook](HANDBOOK.md)** — how to send and unlock a message, which sound mode to use, and troubleshooting.

A dual-implementation prototype combining **cryptography**, **audio digital signal processing (DSP)**, and **out-of-band key delivery**:
1. **Python CLI Engine (`sonic_key.py`)**: High-performance cryptographic & acoustic BFSK modem implementation across all 6 phases with sub-second coherent matched filtering.
2. **Web Application (`index.html`, `beam.html`, `sensor.html`)**: Interactive React + Vite application with real-time Goertzel spectrum detection, Waveform Laboratory, offline `.wav` file decoding, and proximity challenge gating.

---

## Architectural Analysis & Technical Design

### 1. Which waveform should you choose?
| Waveform | THD (%) | Harmonic Roll-off | Evaluation for BFSK Modems |
| :--- | :--- | :--- | :--- |
| **Sine Wave** | **0.0%** | None (Single fundamental frequency) | **Optimal Carrier.** No sideband splatter, no out-of-band harmonics, zero aliasing distortion near Nyquist. |
| **Triangle Wave** | 12.2% | Odd harmonics: $1/n^2$ | Moderate harmonic roll-off. Less aggressive splatter than square waves, but lacks mathematical purity. |
| **Square Wave** | 41.8% | Odd harmonics: $1/n$ | High sideband energy leakage. Harmonics near high frequencies fold back as aliasing distortion. |
| **Sawtooth Wave** | 71.5% | All harmonics: $1/n$ | Severe harmonic distortion and maximum out-of-band splatter. Unsuitable for clean FSK. |

> **Conclusion**: Always use a **Sine wave** carrier. Security comes from the mathematical encryption, not an obscure waveform.

---

### 2. Why Binary FSK (BFSK) over Morse Code?
- **Morse Code**: Designed for human ear-brain timing parsing (dots, dashes, inter-element spaces). Variable length, timing-jitter sensitive, zero inherent clock synchronization, and inefficient for 256-bit cryptographic keys.
- **Binary BFSK**: Orthogonal frequencies ($f_0$ for bit 0, $f_1$ for bit 1) with continuous phase integration ($\theta[n] = 2\pi \sum \frac{f[k]}{f_s}$). Standardized baud rates, deterministic transmission duration, continuous clock recovery, and trivial integration with framing preambles and CRC checksums.

---

### 2b. Ultrasonic Morse Mode (default in the web app — `src/morseEngine.js`)
The original Opti-LOCK proposal flashed the unlock code as **Morse code on a screen** for the camera. The current build sends the same Morse code as **sound that humans can't hear**:

| Item | Design |
| :--- | :--- |
| Carrier | Single sine tone at **18.5 kHz** (inaudible to most adults; captured by any 44.1/48 kHz mic). 1.0 kHz audible lab mode for testing. |
| Modulation | On-Off Keying (classic CW Morse): tone = dot/dash, silence = gaps. Dot = 1 unit, dash = 3, gaps 1 / 3 / 7. |
| Keying | Raised-cosine 4 ms ramps, so switching the ultrasonic tone on/off makes no audible click. |
| Frame | `<KA>` (start, `-.-.-`) + 8 hex code chars + CRC-8 as 2 hex chars + `<AR>` (end, `.-.-.`). |
| Speeds | Turbo 40 ms dot (~6 s/frame), Balanced 60 ms (~9 s), Safe 90 ms (~14 s). |
| Receiver | Goertzel tone detector (10 ms window, 5 ms hop) + an off-carrier noise-reference bin, adaptive threshold with hysteresis, automatic speed recovery (dot/dash 2-means clustering), `<KA>`…`<AR>` frame search, CRC-8 check. Works when the receiver joins mid-broadcast. |

Choose **Morse** or **BFSK** with the modulation toggle on both the Sender and Receiver panels. Live mic, loopback self-test and `key.wav` export/import all support both (WAV import tries both decoders).

### 3. Frequencies: Audible vs. Near-Ultrasonic
Both implementations provide a **Dual-Mode Frequency Selector**:
- **Audible Lab Mode ($f_0 = 1,000 \text{ Hz}, f_1 = 2,000 \text{ Hz}$)**:
  - 100% hardware compatibility across any low-cost laptop, desktop, or smartphone speaker and microphone.
  - Zero acoustic hardware roll-off or software noise cancellation filtering.
  - Immediate auditory confirmation of transmission errors or channel clipping.
- **Near-Ultrasonic Mode ($18.0 \text{–} 19.0 \text{ kHz}$ in Python / $19.5 \text{–} 20.5 \text{ kHz}$ in Web)**:
  - Inaudible to adult humans ($>17.5 \text{ kHz}$).
  - Ideal for physical proximity verification and silent challenge gating.
  - Auto-detected by the Python demodulator.

---

### 4. Two-Channel Architecture (Channel A + Channel B)
```
Sender
  ├── Channel A (Encrypted Payload): AES-256-GCM (Nonce + Ciphertext + Auth Tag) -> File or Cloud
  └── Channel B (Acoustic Key Carrier): BFSK Audio -> WAV File or Live Acoustic Broadcast
Receiver
  ├── Reads Channel A & Channel B separately
  ├── Demodulates BFSK carrier, aligns Sync Word (0xB5E3), validates CRC32 / CRC-8
  └── Decrypts payload with AES-256-GCM. Unlocks ONLY if authentication succeeds.
```

### 5. Crucial Security Upgrade: Passphrase Key-Wrapping
To prevent an acoustic eavesdropper who records the audio carrier from decrypting the ciphertext, `sonic_key.py` supports **Passphrase-Protected Key-Wrapping**:
- The 256-bit session key is wrapped using `PBKDF2-HMAC-SHA256` (100,000 iterations) + `AES-256-GCM`.
- Eavesdropping the audio channel alone reveals zero plaintext without the recipient's pre-shared secret factor.

---

## Python CLI Implementation (`sonic_key.py`)

### Requirements
```bash
pip install numpy cryptography
```

### Commands & Usage

#### 1. Encrypt (Two-Channel Generation)
```bash
# Encrypt file or text with audible carrier (1k / 2kHz):
python sonic_key.py encrypt secret.pdf --audible
python sonic_key.py encrypt --text "Top Secret Message" --audible

# Encrypt with silent near-ultrasonic carrier (18k / 19kHz):
python sonic_key.py encrypt secret.pdf --ultrasonic

# Security Upgrade: Protect key against audio eavesdropping with a passphrase:
python sonic_key.py encrypt secret.pdf --protect "MySecretPIN99#"
```

#### 2. Decrypt (Auto-detects Audible or Ultrasonic)
```bash
python sonic_key.py decrypt secret.pdf.enc key.wav
python sonic_key.py decrypt secret.pdf.enc key.wav --passphrase "MySecretPIN99#"
```

#### 3. Phase 1: Waveform Laboratory
Displays Fourier harmonic breakdown, THD%, and spectral comparison across Sine, Square, Triangle, and Sawtooth carriers:
```bash
python sonic_key.py waveform-lab
```

#### 4. Phase 2: Audio Modem Test
Transmits arbitrary byte payloads through BFSK audio and verifies bit-for-bit accuracy:
```bash
python sonic_key.py modem-test --data "Hello Shivam" --audible
```

#### 5. Phase 6: Noise & Robustness Benchmarking
Evaluates demodulation across AWGN noise levels (SNR 30dB down to 0dB), volume scaling (10% whisper to 200% overdrive clip), and pure noise rejection:
```bash
python sonic_key.py benchmark
```

#### 6. End-to-End Self-Test
```bash
python sonic_key.py selftest
```

---

## Web Application (`React + Vite`)

### Running Locally
```bash
npm install
npm run dev
```

### Web Pages
1. **Main Application (`/`)**:
   - **Sender**: AES-256-GCM encryption, live acoustic broadcast (audible or ultrasonic), and direct **"Save key.wav"** export for out-of-band file delivery.
   - **Receiver**: Microphone listener with Goertzel algorithm and an **"Upload key.wav"** offline dropzone to decode recorded audio files instantly.
2. **Sonic Beam Transmitter (`/beam.html`)**:
   - Fullscreen broadcast projector with carrier band selector (Near-Ultrasonic vs. Audible Lab), waveform selector (Sine, Triangle, Square, Sawtooth), and real-time audio visualization.
3. **Sensor & Waveform Lab (`/sensor.html`)**:
   - **Tab 1 (Real-Time Sensor)**: Goertzel DFT binning bars, dual-frequency FSK spectrogram, Manchester bitstream inspector, SNR meter, and WAV file drag-and-drop decoder.
   - **Tab 2 (Phase 1: Waveform Lab)**: Interactive oscilloscope, harmonic spectrum bars (H1..H7), live audio synthesizer with mute/play test tone, and THD gauge.
   - **Tab 3 (Phase 2: Modem Test)**: Loopback testing tool verifying 0.00% BER and CRC integrity.
