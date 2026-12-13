# Sonic-LOCK User Handbook

Sonic-LOCK lets you send a private message that opens **only when the receiver's device hears your unlock sound**. The link alone is not enough. The receiver also needs to hear a short Morse-code sound that you play. By default the sound is on a frequency people can't hear.

---

## 1. In one minute

| Sender | Receiver |
| :--- | :--- |
| **1.** Write the message and press **Lock message** | **1.** Open the link you received |
| **2.** Copy the link and send it to the receiver (any chat app) | **2.** Press **Start listening** |
| **3.** Choose where the receiver is, then press **Play unlock sound** | **3.** The message appears on its own. It opens **once** |

---

## 2. What you need

- A modern browser (Chrome, Edge, Firefox or Safari) on a phone or laptop.
- **Sender:** working speakers.
- **Receiver:** a working microphone. Allow microphone access when the browser asks.
- The app must be opened over **https://** (or `localhost` when testing on one computer). Browsers block the microphone on plain `http://` pages.

---

## 3. Sending a message

1. Open Sonic-LOCK and select **I'm sending**.
2. **Step 1: Write & lock.** Type your message (up to 4,000 characters) and choose how long it should wait before it deletes itself (10 minutes to 24 hours). Press **Lock message**. The message is encrypted on your device before anything is uploaded.
3. **Step 2: Share the link.** Press **Copy link** and send it to the receiver by WhatsApp, email, SMS or any other app. Send the whole link, including the part after `#`, which holds the decryption key.
4. **Step 3: Play the unlock sound.** Pick where the receiver is (see section 5), then press **Play unlock sound**. The sound repeats until you press **Stop sound**. Keep it playing until the receiver tells you the message opened.

> In **Next to me** mode you hear nothing at all. That's normal: the sound is above human hearing.

---

## 4. Receiving a message

1. Open the link the sender gave you. It loads into the app and shows **Secure link loaded ✓**.
   *If you only have the link as text, select **I'm receiving** and paste it into the box.*
2. **Step 2: Hear the unlock sound.** Press **Start listening** and allow the microphone.
3. Keep your device close to the sender's speaker (or your call speaker). The status moves from *Listening…* to *Sound detected* to *Receiving…*.
4. When the sound is recognised, the message is decrypted and shown in the **Message vault**.

**Got a recording instead?** Press **Or upload a recording** and choose the voice note or audio file (`.ogg`, `.opus`, `.m4a`, `.mp3`, `.webm`, `.wav`). You can also just play the voice note out loud next to a device that is listening.

> A message can be opened **only once**, and it expires after the time the sender chose. Read it before you close the page.

---

## 4b. Pair nearby: talk over sound

Use this when the other person is **near you**. After pairing, messages and files travel **through the speakers and microphones** — no internet needed for the data.

1. Open Sonic-LOCK on both devices and select the **Pair nearby** tab.
2. **Choose the sound** (both devices the same):
   - **Silent** — inaudible 17.5–20 kHz. Best for being unnoticed; same room (roughly 1–5 m).
   - **Long range** — tones at 1–6 kHz, where phone speakers and microphones are strongest and air absorbs almost nothing. The **fastest and farthest** option; it sounds like a soft chirpy modem.
3. **Choose how to pair:**
   - **With sound** (no internet, ~20 s): on one device press **Broadcast**, on the other **Find nearby device**. Keep them close while pairing.
   - **With a code** (cloud, ~3 s): on one device press **Create code**, type the 8-character code on the other and press **Join**. The code works once, for 5 minutes.
   - Optional tick: **Also open a fast Wi-Fi/internet link** — if both devices can reach each other online, big files go that way and sound stays as the backup. Leave it off for **sound only**.
4. When both show **Paired**, check that **both screens show the same 6-digit safety code**. If they differ, disconnect.
5. Type messages (any length) or press 📎 to send a file. You can send several in a row; they queue up. Each shows **delivered** when the other device confirms it.

**Live decoder (bottom of the page).** Shows sound turning into data as it happens:
- **Waterfall** — what the microphone hears (time → right, pitch ↑). Tones show as bright dashes; a green line marks "packet found", an amber line "we are transmitting". The marks on the right edge show where each tone band sits.
- **Pipeline** — Sound → Preamble (lock-on, with % match) → Header (packet type, number, size) → Body → Repair (nibbles fixed by Reed–Solomon) → CRC → Decrypt → Message. A red step shows where a damaged packet was dropped (it is re-sent automatically).
- **Symbol tape** — every 40 ms column is one symbol: the tone heard on each carrier becomes one hex digit (4 bits). Amber = header, green = body; brighter = more certain.
- **Packet list** — each decoded packet with its raw (still encrypted) bytes.

**How the sound channel works**

| | |
| :--- | :--- |
| Two speeds, switched automatically | **Fast**: several tones at once — Long range 4 tones ≈ 185 bit/s (a one-line message in ≈ 2.3 s), Silent 3 tones ≈ 140 bit/s. **Robust**: 1 strong tone, ≈ 50 bit/s, keeps working when the signal is weak. The sender drops to robust when packets get lost and tries fast again later (waiting longer each time it fails). |
| Unlimited stream | No message-count or session limit. Data goes in bursts of 4 packets; the receiver confirms each burst once and only missing pieces are re-sent. Files up to 512 KB over sound (≈ 1 KB per minute — fine for notes, keys, small images). |
| Error repair | Reed–Solomon error correction inside every packet, CRC check, automatic re-send. |
| What limits speed and range | Physics. Air absorbs 18 kHz roughly 50× more than 2 kHz, and phone speakers are 10–20 dB weaker up there, so Silent is for the same room while Long range carries across a room or hall. Volume up and a clear line between the devices help most. |
| What the cloud sees | Only for **code** pairing or the optional fast link: two short **encrypted** blobs, deleted as soon as they are picked up (≈ 3 writes, a few reads). Messages sent over sound never touch any server. |
| Security | ECDH P-256 key agreement (over sound, or via the code), AES-256-GCM on every packet and every acknowledgement, safety code against a man in the middle. The pairing code is stretched with PBKDF2 and only locates the meeting point — the actual key is never sent anywhere. |

---

## 5. Choosing how to deliver the sound

The sender picks one of three options in Step 3. The app chooses the right frequency automatically.

| Option | When to use it | Sound | Tips |
| :--- | :--- | :--- | :--- |
| **Next to me** | Both people are in the same room | **Silent** (18.5 kHz) | Keep devices within about 1 m in a quiet room. Turn the volume up. |
| **On a call** | Phone or video call | **Soft beeps** (1 kHz) | Calls remove silent frequencies, so beeps are used. Use speakerphone and turn off noise cancellation if your call app has it. |
| **Send a recording** | You can't be together or on a call | **Soft beeps** (1 kHz) | Press **Share sound file (MP3)**: on a phone it opens the share menu (WhatsApp, Telegram, Gmail…); on a computer it downloads a ~100 KB `unlock-sound.mp3`. Or record a voice note while the sound plays. Send it **through a different app** from the link. |

**Why MP3 and not `.wav`?** WAV files are large (≈2.5 MB) and many chat apps refuse or won't play them. The app exports a ≈100 KB MP3 that every platform accepts; the code is played twice inside it. Tested: it unlocks directly and after being re-compressed to 16 kbps like WhatsApp does. Tested: a voice note compressed down to 12 kbps still unlocks the message. The *silent* sound does **not** survive voice-note compression, which is why recordings always use soft beeps.

---

## 6. Troubleshooting

| Problem | What to do |
| :--- | :--- |
| "Microphone access was blocked" | Click the lock or mic icon in the address bar, allow the microphone, then press **Start listening** again. |
| Stays on *Listening…* | Make sure the sender pressed **Play unlock sound**. Move the devices closer and turn the sender's volume up. |
| Silent mode never unlocks | Some phone and laptop speakers can't play 18.5 kHz. Ask the sender to choose **On a call** (soft beeps) and play again. |
| *Sound detected* but never finishes | Reduce background noise, hold the devices still, and let the sound repeat at least twice. In **Advanced settings** the sender can choose **Slow & sure** speed. |
| "No unlock sound found in that recording" | Record again closer to the speaker using **On a call / Send a recording**, then upload the new file. |
| "The link is incomplete" | The part after `#` is missing. Ask the sender to copy the full link again. |
| "This message has already been unlocked" | Each message opens once. Ask the sender to lock and send it again. |
| "This message has expired" | The time limit has passed. Ask the sender for a new message. |
| On a phone, nothing happens on `http://` | The page must be opened over **https://**. |
| Pairing never finishes | Both devices must pick the same sound, and only one presses **Broadcast**. Move closer, turn the volume up, and keep the room quiet. If silent mode fails, try **Noisy room / far apart** on both. |
| Pair nearby: "did not answer" | The other device stopped hearing you. Move closer and send again. Disconnect and reconnect if it keeps happening. |
| "Cloud backend is not reachable" | Cloud mode is on but the backend isn't deployed. Use Demo mode or follow section 9. |

---

## 7. Staying safe

- **Send the link and the sound separately.** For example, send the link by email and play the sound in person or on a call. Anyone who gets *both* the link and the sound could open the message first.
- **The silent sound proves the receiver is close by. It is not a secret on its own.** Anyone near enough to record it could capture it. Its job is to make sure the message is opened by someone who is physically present (or on your call), and only once.
- **The server never sees your message.** It stores only encrypted text and a fingerprint (hash) of the unlock code. The decryption key travels only inside the link, after `#`, which browsers never send to the server.
- Close or clear the message when you're done (**Clear from screen**).

---

## 8. Demo mode vs Cloud mode

The switch is at the top right of the page.

| | Demo mode (default) | Cloud mode |
| :--- | :--- | :--- |
| Where messages are stored | Only in **this browser** | Firestore via the Vercel backend (encrypted text only) |
| Sender and receiver | Must use the **same browser** | Any two devices |
| Setup needed | None | Firebase project (see below) |

Use **Demo mode** to try the app or to present it on one laptop. Use **Cloud mode** for real two-device use.

---

## 9. Setting it up (for the team and evaluators)

**Run it on one computer:**
```bash
npm install
npm run dev
```
Open the printed `http://localhost:5173` address. Demo mode works straight away.

**Automated tests:** `npm test` runs the Morse, Reed–Solomon, backend (including the pairing relay) and sound-file tests. `npm run sim` simulates two devices in a noisy, echoing room; `npm run sim -- '{"pair":true}'` runs the Broadcast / Find nearby pairing; add `"gain":0.006` (weak signal) or `"loss":0.2` (lost packets) to see the automatic speed fallback, `"file":1500` sets the size of the file streamed over sound.

**Pair nearby** pairs with no backend at all. The fast link uses `api/pair.js` (same Vercel + Firestore setup as below, nothing extra to configure) only to swap two sealed connection blobs.

**Locked messages across two devices (Cloud mode): 100% free (Vercel Hobby + Firebase Spark).**
The backend is two small Vercel serverless functions (`api/createMessage.js`, `api/unlockMessage.js`) that store data in Firestore. No Firebase Blaze plan or credit card is needed.

1. **Firebase console** (free Spark plan):
   - **Authentication → Sign-in method:** enable **Anonymous**.
   - **Authentication → Settings → Authorized domains:** add your Vercel domain (e.g. `your-app.vercel.app`).
   - **Firestore Database → Create database:** choose **production mode**. Its default rules already block direct browser access, and only the server can read or write.
   - **Project settings → Service accounts → Generate new private key.** This downloads a `.json` file. **Keep it secret, and never commit it** (`.gitignore` already blocks it).
2. **Vercel → Project → Settings → Environment Variables:**
   - `FIREBASE_SERVICE_ACCOUNT` = the **entire contents** of that `.json` file.
   - The six `VITE_FIREBASE_*` values from `.env.local`.
3. **Redeploy** on Vercel (Deployments → ⋯ → Redeploy). Vite only reads the variables during a build.
4. Open the Vercel URL on both devices and switch the top-right toggle to **Cloud mode**.

Server-side protections: only a hash of the unlock code is stored; a message opens once and the encrypted text is then wiped from the server; it self-destructs after **5 wrong unlock codes**; and it expires at the time the sender chose.

> The `/api` backend only runs on Vercel. When you run `npm run dev` locally, use Demo mode.

---

## 10. Advanced settings (optional)

You don't need these for normal use.

- **Sender, Advanced settings:** signal type (Morse or Binary FSK), frequency, speed (Fast / Normal / Slow & sure), volume, repeat, *Show unlock code (testing only)*, fullscreen beam page.
- **Receiver, Advanced & testing:** signal type, live signal graph, loopback self-test, manual code entry for testing, and the raw message ID and key fields.

For how the sound is built (Morse frame, CRC-8, detector), see the README section *Ultrasonic Morse Mode*.
