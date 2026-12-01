# Connect

Peer-to-peer voice calls that work in any modern browser: Chrome, Firefox, Safari and Edge, on desktop and mobile.

Audio goes directly between the two browsers and is encrypted by WebRTC (DTLS-SRTP).
The server only serves the page and passes connection setup messages between the two sides.
It never touches the audio.

## Run locally

```bash
npm install
npm start
# open http://localhost:3000
```

1. Click **Start a new call** and allow microphone access.
2. Send the link to the other person. They open it and click **Join**.

## Deploying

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
- `public/app.js`: microphone capture, `RTCPeerConnection` using the
  [perfect negotiation](https://developer.mozilla.org/en-US/docs/Web/API/WebRTC_API/Perfect_negotiation)
  pattern, ICE restart on failure, automatic reconnection to the signaling server, mute and hang up.
