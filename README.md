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
2. Send the link to the other person. They open it and click **Join**. They can untick
   *Join with camera on* to join with audio only.
3. During the call you can mute, turn the camera on or off at any time, and on phones
   switch between the front and back camera with **Flip**.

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
- **TURN (recommended).** STUN alone connects most calls. Some networks (strict NATs,
  corporate Wi-Fi, some mobile carriers) need a relay. Run [coturn](https://github.com/coturn/coturn)
  or use a hosted TURN service, then set:

  ```bash
  TURN_URL="turn:turn.example.com:3478,turns:turn.example.com:5349"
  TURN_USERNAME="user"
  TURN_CREDENTIAL="secret"
  ```

- `PORT` sets the listen port (default `3000`).

## How it works

- `server.js`: static file server plus WebSocket signaling. A room holds two people
  and is deleted from memory when it empties.
- `public/app.js`: microphone and camera capture, `RTCPeerConnection` using the
  [perfect negotiation](https://developer.mozilla.org/en-US/docs/Web/API/WebRTC_API/Perfect_negotiation)
  pattern, ICE restart on failure, automatic reconnection to the signaling server, mute and hang up.
  The caller sets up one audio slot and one video slot at the start. Turning the camera on or off
  (or flipping it) swaps the track with `replaceTrack()`, so the call never has to renegotiate.
