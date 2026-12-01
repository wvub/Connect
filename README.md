# Connect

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

1. Click **Start video call** (or **Start voice call**) and allow microphone and camera access.
2. Send the link to the other person (Biscuit). They open it and tap **Join with video**
   or **Join with voice**.
3. During the call you can mute, turn the camera on or off at any time, switch the sound
   output with **Speaker** (on iPhone, where the system picks the output, it turns the other
   person's sound off and on), and on phones flip between front and back camera.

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

  Recommended: **Cloudflare TURN**. It has relays in 300+ cities, so a call from the USA to
  anywhere uses a nearby one, and the first 1,000 GB a month are free.

  1. Sign up at dash.cloudflare.com (free).
  2. Go to **Realtime → TURN Server** (may be listed as *Calls* or *Realtime*), click
     **Create**, give it a name, and copy the **Turn Token ID** and **API Token**.
  3. In Render, open the service → **Environment**, add `CLOUDFLARE_TURN_KEY_ID` and
     `CLOUDFLARE_TURN_API_TOKEN`, then save. Render redeploys by itself.
  4. Check `https://<your-site>/config.json` shows `"relay":true`.

  Any other TURN server with fixed credentials also works: set `TURN_URL`
  (comma-separated `turn:`/`turns:` URLs), `TURN_USERNAME` and `TURN_CREDENTIAL`.

- `PORT` sets the listen port (default `3000`).

## How it works

- `server.js`: static file server plus WebSocket signaling. A room holds two people
  and is deleted from memory when it empties.
- `public/app.js`: microphone and camera capture, `RTCPeerConnection` using the
  [perfect negotiation](https://developer.mozilla.org/en-US/docs/Web/API/WebRTC_API/Perfect_negotiation)
  pattern, ICE restart on failure, automatic reconnection to the signaling server, mute and hang up.
  The caller sets up one audio slot and one video slot at the start. Turning the camera on or off
  (or flipping it) swaps the track with `replaceTrack()`, so the call never has to renegotiate.
