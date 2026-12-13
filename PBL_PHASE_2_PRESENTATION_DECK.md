# PBL PHASE-2 PRESENTATION SLIDE DECK & SCRIPT GUIDE
## **Sonic-LOCK: Out-of-Band Acoustic Key Transport & Cryptographic Proximity Verification System**
**Evaluation Deadline:** 10th October 2026 | **Time Allotted:** ~20 Minutes Total (~5 Mins / Member)

---

## SLIDE 1: TITLE SLIDE (Joint Presentation)
- **Project Title**: Sonic-LOCK: Out-of-Band Acoustic Key Transport & Proximity Verification
- **Domain**: Cryptography, Digital Signal Processing (DSP) & Full-Stack Systems
- **Team**:
  - **Shivam (Team Lead)**: Cryptography & System Architecture
  - **Team Member 2**: Digital Signal Processing (DSP) & Acoustic Modem
  - **Team Member 3**: Data Communications & Protocol Framing
  - **Manasvi**: Full-Stack Web & Real-Time Sensor Diagnostics
- **Allotted Mentor**: [Mentor Name], Department of Computer Science & Engineering

---

## SLIDE 2: PROBLEM STATEMENT & MOTIVATION (Speaker: Shivam)
- **The Core Flaw**: In standard TLS/HTTPS, both the ciphertext and key exchange travel over the *same network channel*.
- **The Vulnerabilities**:
  1. Man-in-the-Middle (MitM) and network interception.
  2. Zero physical proximity guarantee (a hacker 5,000 miles away has identical network access to the server).
- **Architectural Evolution**: Originally designed as **Opti-LOCK** using optical camera flash/Morse strobe pulses. Testing revealed that camera frame rates ($30\text{–}60\text{ fps}$) capped speeds to $<3\text{ bps}$, required rigid optical line-of-sight, and suffered from glare/flicker. We pivoted to **Sonic-LOCK** (sound-based acoustic transmission), leveraging $48\text{ kHz}$ audio sampling ($800\times$ higher resolution), omnidirectional non-line-of-sight propagation, and silent near-ultrasound ($19.5\text{–}20.5\text{ kHz}$).
- **The Core Question**: *Can we turn commodity laptop & smartphone speakers/microphones into an impenetrable out-of-band cryptographic physical proximity gate?*

---

## SLIDE 3: TWO-CHANNEL ARCHITECTURE (Speaker: Shivam)
- **Channel A (High-Bandwidth Cloud/Network)**: Transmits large encrypted files/messages via AES-256-GCM.
- **Channel B (Localized Acoustic Air-Gap)**: Transmits the challenge key via Continuous-Phase BFSK sound waves.
- **Physical Law of Sound**: Acoustic sound waves attenuate rapidly with distance and cannot penetrate concrete walls, guaranteeing physical presence in the room.
- **Passphrase Key-Wrapping Upgrade**: PBKDF2-HMAC-SHA256 (100,000 iterations) wraps the AES key so an audio eavesdropper records zero usable plaintext.

---

## SLIDE 4: SUBJECT INTEGRATION (Joint / Member 2)
- **Computer Networks & Data Communication (CN)**:
  - Manchester Biphase-L clock recovery.
  - Start-of-Frame Delimiter (SFD) violation framing.
  - CRC-8 checksum verification & 1-bit Forward Error Correction (FEC).
- **Digital Signal Processing (DSP)**:
  - Continuous Phase FSK (CPFSK) synthesis.
  - Mathematical Harmonic Analysis (THD % comparison).
  - Goertzel single-bin DFT detection vs FFT.
- **Cryptography & Information Security (CIS)**:
  - AES-256-GCM authenticated encryption (AEAD).
  - PBKDF2 key-wrap multi-factor protection.
- **Full-Stack Web Technologies (FSW)**:
  - React 18, HTML5 Web Audio API, 60-FPS Dual-Deck Canvas.

---

## SLIDE 5: WAVEFORM LAB & DSP MODULATION (Speaker: Member 2)
- **Waveform Selection Rationale**:
  - **Sine Wave ($0.0\%$ THD)**: Optimal carrier. Single fundamental frequency; zero out-of-band splatter or aliasing.
  - **Square Wave ($41.8\%$ THD)**: Unacceptable sideband harmonic folding near Nyquist ($24\text{ kHz}$).
  - **Sawtooth Wave ($71.5\%$ THD)**: Maximum harmonic distortion.
- **Dual-Band Carrier Support**:
  - *Audible Band ($1.0\text{ kHz} / 2.0\text{ kHz}$)*: 100% hardware compatibility for testing and debugging.
  - *Near-Ultrasonic Band ($19.5\text{ kHz} / 20.5\text{ kHz}$)*: Silent, inaudible proximity gating.

---

## SLIDE 6: PROTOCOL FRAMING & ERROR CONTROL (Speaker: Member 3)
- **Packet Structure (40 Bits / 5 Bytes Data)**:
  `[ Preamble (8 chips) ] + [ SFD Delimiter (Violation) ] + [ 32-Bit Payload ] + [ 8-Bit CRC ]`
- **Clock Synchronization**:
  - Manchester encoding enforces a bit transition in the exact center of every symbol chip.
  - Receiver uses sliding matched filter to lock onto the SFD violation pattern (`1-1-0-0`).
- **1-Bit Forward Error Correction (FEC)**:
  - CRC-8 (`0x07` polynomial) checks frame integrity.
  - If 1 bit is flipped by room noise, syndrome decoding identifies and repairs the bit without retransmission.

---

## SLIDE 7: REAL-TIME SENSOR & TELEMETRY LAB (Speaker: Manasvi)
- **Live React Web Prototype (`/sensor.html`)**:
  - **FSK Discriminator Needle**: Real-time gauge $D = \frac{M - S}{M + S}$ deflecting toward Mark (1) or Space (0).
  - **Dual-Deck Canvas**: Top deck showing $0\text{–}24\text{ kHz}$ wideband FFT spectrum; bottom deck showing temporal energy traces and dynamic noise floor.
  - **6-Metric Telemetry Matrix**: SNR in dB, EMA Noise Floor, AGC Gain, SFD Sync %, Carrier Band, Modem Speed.
  - **5-Byte Shift Register**: Visual cards with per-bit confidence level micro-bars.
  - **In-Tab Loopback Simulator**: 1-click test tool for instant software verification without hardware dependencies.

---

## SLIDE 8: TESTING & BENCHMARKING RESULTS (Joint Presentation)
- **Noise Robustness (AWGN Benchmarking via `sonic_key.py`)**:
  - **$+30\text{ dB}$ (Studio quiet)**: $100\%$ Bit Accuracy, $0.00\%$ BER.
  - **$+15\text{ dB}$ (Office noise)**: $100\%$ Bit Accuracy, $0.00\%$ BER.
  - **$+6\text{ dB}$ (Loud room)**: $98.2\%$ Raw Bit Accuracy $\rightarrow$ **$100.0\%$ with 1-Bit FEC**.
  - **Pure Noise Rejection**: $0.00\%$ False positives.
- **End-to-End Self-Test**: 100% pass across Python and React environments.

---

## SLIDE 9: PHASE-3 ROADMAP & FUTURE WORK (Joint Presentation)
1. **Zero-Knowledge Proof Proximity Attestation (NIZKP)**: Prevent token interception or replay.
2. **Progressive Web App (PWA)**: Mobile native deployment for iOS and Android with background audio services.
3. **Adaptive LMS Echo Cancellation**: Multi-path reverberation cancellation in large auditoriums.
4. **4-FSK Quadrature Modulation**: Double baud rate to $40\text{ Baud}$.

---

## SLIDE 10: CONCLUSION & DEMO TRANSITION (Shivam)
- **Summary**: Sonic-LOCK combines mathematics, physics, and cryptography to deliver true physical proximity security using hardware users already own.
- **Ready for Live Demonstration**:
  - Terminal reference engine (`python sonic_key.py selftest`)
  - Live Web Transmitter (`/beam.html`)
  - Live Real-Time Sensor & Spectrogram (`/sensor.html`)
- **Open for Questions (Viva Voce Defense)**
