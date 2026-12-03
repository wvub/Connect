# Connect T-2 Xynex

Walkie-talkie style peer-to-peer voice and video calls (Cookie calls Biscuit) that work in any modern browser: Chrome, Firefox, Safari and Edge, on desktop and mobile.

Audio and video go directly between the two browsers and is encrypted by WebRTC (DTLS-SRTP).
The server only serves the page and passes connection setup messages between the two sides.
It never touches the audio or video.

## Run locally

```bash
npm install
npm start
# open http://localhost:3000
```

1. Type your name (remembered on your phone; leave it empty to be Cookie, Biscuit or Cupcake),
   then click **Start video call** (or **Start voice call**). The radio shows a 6-character
   call code, like **K7P-4QX**.
2. Up to two more people open the home page, type the code into the **Link or room code** box
   and tap **Join**. Codes never contain 0, O, 1 or I, so they're easy to read out. After 10
   wrong codes in 10 minutes, a visitor has to wait before trying again.

**Two people** see the single porthole with their own camera in a bubble on its rim.
**Group calls (up to 3 people).** When a third person joins, the screen switches to *binoculars*: the other two people in the
lenses, you in the centre hub. Everyone has a seat colour (orange, blue, green) and a name tag;
whoever is talking glows and appears on the LCD as **NAME TALKING**; a crossed-out mic shows
who is muted. If someone leaves, it switches back to the porthole; when everyone else has
left, the call ends and you're taken back to the home page. Each phone connects directly to each of the others (a mesh), so calls stay
peer-to-peer and end-to-end encrypted. Through the relay, a 3-person call uses about twice the
data of a 2-person call.

3. Tap **Chat** to send messages. They go straight to the other phone over the call's
   encrypted connection, never through the server, and aren't stored. New messages flash on
   the radio's screen with an unread badge, and you'll see when the other person is typing.
4. During the call you can mute, turn the camera on or off at any time, switch the sound
   output with **Speaker** (on iPhone, where the system picks the output, it turns the other
   person's sound off and on), and on phones flip between front and back camera.

## Weak or changing internet

Voice comes first, automatically:

- Voice is sent at high network priority; video yields when bandwidth is tight.
- On a weak connection (high loss, long delay or very low bandwidth) video pauses by itself
  and the radio shows **VOICE ONLY · WEAK NET**. Video resumes once the connection has been
  good for about 10 seconds (longer if it keeps dropping).
- Video quality is capped to fit the connection, and to 350 kbit/s on the relay to save quota.
- If the network drops or switches (Wi-Fi ↔ mobile data), the call finds a new path within
  seconds instead of freezing.

## Holding the phone to your ear

- **Ear mode** (ear button next to End call): an all-black screen that ignores touches, so your
  cheek can't mute or hang up. Swipe up to unlock. Browsers can't use the proximity sensor,
  so this does its job by hand.
- The screen is kept awake during a call (Screen Wake Lock), so it doesn't lock by itself.
- iPhone: Safari pauses web pages when the screen is locked with the power button, so don't
  lock it mid-call; sound and mic recover by themselves when you unlock. Android Chrome keeps
  the call running with the screen off.

## Vibration

- Android: short buzz when the call connects, double buzz when the other person hangs up or a
  chat message arrives, and when you end the call.
- iPhone (iOS 18+): a haptic tap when you press End call or Ear mode. Apple only allows web
  pages to vibrate during a touch, so an iPhone can't buzz when the *other* person hangs up.

## Admin panel (hidden)

Type a secret **name** (12-20 characters) in **Your name** and a secret **6-digit number** in
the **Link or room code** box, then tap **Join**. The panel shows the calls happening right now
(code, people, how long) and lets you **end a call**, **remove a person**, **announce** a message
to everyone on a call, **end all calls**, and switch **maintenance mode**: no new calls can start
or be joined and the home page shows your message. When turning it on, choose **Keep calls going
(I'll end them)**, then end them yourself with End call / End all calls, or **End all calls now**.

Set it up in Render → Environment (never in the code: this repository is public):

- `ADMIN_NAME`: your secret name, 12-20 characters (not case-sensitive)
- `ADMIN_PIN`: your secret 6-digit number
- Optional: `MAINTENANCE=1` and `MAINTENANCE_MESSAGE` to start in maintenance mode

**Relay data meter** (in the admin panel): this billing cycle's Metered usage with a bar that
turns amber at 70% and red at 90%, who is using the relay right now and how fast, and a
DIRECT/RELAY label on each call. For the billing-cycle total, add in Render:

- `METERED_APP`: your Metered app name (the part before `.metered.live`, e.g. `connectcalls`)
- `METERED_SECRET_KEY`: your Metered secret key (keep it private; it never reaches the app)

A wrong attempt looks exactly like a wrong call code; after 5 wrong tries an address is blocked
for 15 minutes. Nothing is stored, and calls stay end-to-end encrypted: the panel knows who is in
which call, never what they say or show.

## Put it online (free, about 2 minutes)

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/wvub/Connect)

1. Click the button and sign in to Render with GitHub. The free plan is enough.
2. Click **Apply**. Render reads `render.yaml`, installs and starts the app.
3. Open the `https://connect-calls-xxxx.onrender.com` address it gives you and start a call.

On the free plan the app sleeps after about 15 minutes with nobody using it. The first
visit after that takes up to a minute to load.

## Deploying elsewhere

- **HTTPS is required.** Browsers only allow microphone access on `https://` sites (or `localhost`).
  Put the app behind a TLS proxy (Caddy, nginx), or use a host that provides HTTPS
  (Render, Railway, Fly.io). The proxy must support WebSockets.
- **TURN relay (needed for calls on every network, worldwide).** Without it, calls work
  on most home Wi-Fi but fail on many mobile networks and office Wi-Fi. The relay only
  forwards encrypted audio and video; it can't hear or see the call.

  **No card needed: Metered Open Relay** (metered.ca/tools/openrelay). Sign up with an email,
  open your TURN credentials, then in Render → **Environment** set:
  - `TURN_URL`: every `turn:`/`turns:` address shown, comma-separated, no spaces
  - `TURN_USERNAME` and `TURN_CREDENTIAL`: the username and password shown

  **Cloudflare TURN** (300+ cities, 1,000 GB/month free, asks for billing details): create a
  TURN key under Realtime → TURN Server, then set `CLOUDFLARE_TURN_KEY_ID` and
  `CLOUDFLARE_TURN_API_TOKEN` instead.

  Check `https://<your-site>/config.json` shows `"relay":true`. During a call the radio's
  screen shows **DIRECT** (peer to peer) or **RELAY** (through TURN) and the delay in ms.

- `PORT` sets the listen port (default `3000`).

## How it works

- `server.js`: static file server plus WebSocket signaling. A room holds two people
  and is deleted from memory when it empties.
- `public/app.js`: microphone and camera capture, `RTCPeerConnection` using the
  [perfect negotiation](https://developer.mozilla.org/en-US/docs/Web/API/WebRTC_API/Perfect_negotiation)
  pattern, ICE restart on failure, automatic reconnection to the signaling server, mute and hang up.
  The caller sets up one audio slot and one video slot at the start. Turning the camera on or off
  (or flipping it) swaps the track with `replaceTrack()`, so the call never has to renegotiate.
