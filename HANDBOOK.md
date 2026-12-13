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

## 5. Choosing how to deliver the sound

The sender picks one of three options in Step 3. The app chooses the right frequency automatically.

| Option | When to use it | Sound | Tips |
| :--- | :--- | :--- | :--- |
| **Next to me** | Both people are in the same room | **Silent** (18.5 kHz) | Keep devices within about 1 m in a quiet room. Turn the volume up. |
| **On a call** | Phone or video call | **Soft beeps** (1 kHz) | Calls remove silent frequencies, so beeps are used. Use speakerphone and turn off noise cancellation if your call app has it. |
| **Send a recording** | You can't be together or on a call | **Soft beeps** (1 kHz) | Record a voice note while the sound plays, or press **Download sound file instead**. Send it **through a different app** from the link. |

**Why not just send a `.wav` file?** Many chat apps don't handle `.wav` files well, so a normal voice note works instead. Tested: a voice note compressed down to 12 kbps still unlocks the message. The *silent* sound does **not** survive voice-note compression, which is why recordings always use soft beeps.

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
| Where messages are stored | Only in **this browser** | Firebase (encrypted text only) |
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

**Use it across two devices (Cloud mode):**
1. Copy `.env.example` to `.env.local` and fill in your Firebase web-app settings.
2. In the Firebase console, enable **Anonymous Authentication** and create a **Firestore** database.
3. Deploy the backend: `npm run deploy` (Firestore rules and Cloud Functions; needs the Firebase Blaze plan).
4. Deploy the website over HTTPS: `npm run deploy:web` (Firebase Hosting).
5. Open the Hosting URL on both devices and switch to **Cloud mode**.

**Testing without speakers:** on the receiver side, open **Advanced & testing**, then press **Run loopback self-test**.

---

## 10. Advanced settings (optional)

You don't need these for normal use.

- **Sender, Advanced settings:** signal type (Morse or Binary FSK), frequency, speed (Fast / Normal / Slow & sure), volume, repeat, *Show unlock code (testing only)*, fullscreen beam page.
- **Receiver, Advanced & testing:** signal type, live signal graph, loopback self-test, manual code entry for testing, and the raw message ID and key fields.

For how the sound is built (Morse frame, CRC-8, detector), see the README section *Ultrasonic Morse Mode*.
