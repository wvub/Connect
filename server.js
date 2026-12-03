// Static file server + WebSocket signaling + TURN credentials for calls of up to 3 people.
// Media never passes through here: it flows browser-to-browser.
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, "public");
const MAX_PEERS = 3; // group calls: everyone connects directly to everyone (mesh)

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
};

// ICE servers handed to the browser.
//
// STUN alone connects most calls, but carrier-grade NAT (mobile data) and
// strict firewalls block direct paths. A TURN relay fixes that; the media
// stays DTLS-SRTP encrypted end to end, so the relay can't read it.
//
// Supported, in order of preference:
//  1. Cloudflare TURN (global anycast, free tier): set
//     CLOUDFLARE_TURN_KEY_ID and CLOUDFLARE_TURN_API_TOKEN. Short-lived
//     credentials are generated here and cached.
//  2. Any TURN server with static credentials: TURN_URL (comma-separated),
//     TURN_USERNAME, TURN_CREDENTIAL.
const STUN = { urls: ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"] };
const CF_TTL_SECONDS = 24 * 60 * 60;
let cfCache = { servers: null, expires: 0 };

async function cloudflareIceServers() {
  const keyId = process.env.CLOUDFLARE_TURN_KEY_ID;
  const token = process.env.CLOUDFLARE_TURN_API_TOKEN;
  if (!keyId || !token) return null;
  if (cfCache.servers && Date.now() < cfCache.expires) return cfCache.servers;
  try {
    const res = await fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ttl: CF_TTL_SECONDS }),
        signal: AbortSignal.timeout(5000),
      }
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    const servers = Array.isArray(body.iceServers) ? body.iceServers : [body.iceServers];
    // Hand out credentials with at least 12 hours left so calls outlive them.
    cfCache = { servers, expires: Date.now() + (CF_TTL_SECONDS / 2) * 1000 };
    return servers;
  } catch (err) {
    console.error("Cloudflare TURN credentials failed:", err.message);
    return cfCache.servers; // Stale but possibly still valid; else null.
  }
}

async function iceServers() {
  const list = [STUN];
  const cf = await cloudflareIceServers();
  if (cf) list.push(...cf);
  const staticTurn = parseStaticTurn();
  if (staticTurn) list.push(staticTurn);
  return list;
}

// TURN_URL normally holds comma-separated turn:/turns: URLs. Providers'
// dashboards (e.g. Metered) show a whole JavaScript snippet instead, and
// people paste that, so accept it too: pull out the TURN URLs, and the
// username/credential from it too (falling back to TURN_USERNAME / TURN_CREDENTIAL).
function parseStaticTurn() {
  const raw = process.env.TURN_URL;
  if (!raw) return null;
  const urls = [...new Set(raw.match(/turns?:[^\s"',}\]]+/g) || [])];
  if (urls.length === 0) {
    console.error("TURN_URL has no turn: or turns: address; relay disabled.");
    return null;
  }
  const pick = (key) => {
    const m = raw.match(new RegExp(key + "\\s*:\\s*[\"']([^\"']+)[\"']"));
    return m ? m[1] : undefined;
  };
  // Credentials inside a pasted snippet belong with its URLs, so they win.
  const username = pick("username") || (process.env.TURN_USERNAME || "").trim();
  const credential = pick("credential") || (process.env.TURN_CREDENTIAL || "").trim();
  if (!username || !credential) {
    console.error("TURN username or credential missing; relay disabled.");
    return null;
  }
  return { urls, username, credential };
}

const server = http.createServer(async (req, res) => {
  let urlPath;
  try {
    urlPath = decodeURIComponent(new URL(req.url, "http://x").pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (urlPath === "/config.json") {
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    const servers = await iceServers();
    res.end(JSON.stringify({ iceServers: servers, relay: servers.some((s) => [].concat(s.urls).some((u) => /^turns?:/.test(u))) }));
    return;
  }
  const file = urlPath === "/" ? "index.html" : urlPath.slice(1);
  const full = path.join(PUBLIC_DIR, file);
  if (!full.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403).end();
    return;
  }
  fs.readFile(full, (err, data) => {
    if (err) {
      res.writeHead(404).end("Not found");
      return;
    }
    // ETag + no-cache: browsers always check for a newer version (cheap 304
    // when unchanged), so a phone never keeps running an old copy of the app.
    const etag = '"' + crypto.createHash("sha1").update(data).digest("base64url").slice(0, 16) + '"';
    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304, { ETag: etag, "Cache-Control": "no-cache" }).end();
      return;
    }
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(full)] || "application/octet-stream",
      "Cache-Control": "no-cache",
      ETag: etag,
      "X-Content-Type-Options": "nosniff",
    });
    res.end(data);
  });
});

// room id -> Set of sockets
const rooms = new Map();
const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });

function send(ws, msg) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

function leave(ws) {
  const room = rooms.get(ws.roomId);
  if (!room) return;
  room.delete(ws);
  for (const peer of room) send(peer, { type: "peer-left", id: ws.id });
  if (room.size === 0) rooms.delete(ws.roomId);
  ws.roomId = null;
}

// Each person in a call has an id (to address messages), a seat 0-2 (which
// sets their colour and default name on every phone) and the name they typed.
function cleanName(name) {
  return String(name || "").replace(/[\u0000-\u001f\u007f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 20);
}

function freeSeat(room) {
  const taken = new Set([...room].map((p) => p.seat));
  for (let seat = 0; seat < MAX_PEERS; seat++) if (!taken.has(seat)) return seat;
  return -1;
}

const info = (ws) => ({ id: ws.id, name: ws.name, seat: ws.seat });

// Wrong-code limit: codes are short, so stop anyone guessing them.
const MISS_LIMIT = 10;
const MISS_WINDOW_MS = 10 * 60 * 1000;
const misses = new Map(); // ip -> { count, resetAt }

function tooManyMisses(ip) {
  const m = misses.get(ip);
  return !!m && Date.now() < m.resetAt && m.count >= MISS_LIMIT;
}

function recordMiss(ip) {
  const now = Date.now();
  const m = misses.get(ip);
  if (!m || now >= m.resetAt) misses.set(ip, { count: 1, resetAt: now + MISS_WINDOW_MS });
  else m.count += 1;
}

setInterval(() => {
  const now = Date.now();
  for (const [ip, m] of misses) if (now >= m.resetAt) misses.delete(ip);
}, MISS_WINDOW_MS).unref();

wss.on("connection", (ws, req) => {
  // Visitor address for the wrong-code limit. Render sits behind Cloudflare,
  // which sets CF-Connecting-IP itself (visitors can't fake it); otherwise
  // fall back to X-Forwarded-For, then the socket.
  ws.ip = String(
    req.headers["cf-connecting-ip"] || req.headers["x-forwarded-for"] || req.socket.remoteAddress || ""
  ).split(",")[0].trim();
  ws.id = crypto.randomBytes(6).toString("hex");
  ws.isAlive = true;
  ws.on("pong", () => (ws.isAlive = true));

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    if (msg.type === "join") {
      // Call codes: 6 characters, letters and digits without look-alikes.
      const roomId = String(msg.room || "").toUpperCase();
      if (!/^[A-HJ-NP-Z2-9]{6}$/.test(roomId)) {
        send(ws, { type: "no-room" });
        return;
      }
      // create: the caller starts a call under a fresh code.
      // join:   the other person types the code; the call must exist.
      // rejoin: either side reconnecting after a network blip.
      const mode = ["create", "join", "rejoin"].includes(msg.mode) ? msg.mode : "join";
      if (mode === "join" && tooManyMisses(ws.ip)) {
        send(ws, { type: "too-many" });
        return;
      }
      leave(ws);
      const existing = rooms.get(roomId);
      if (mode === "create" && existing && existing.size > 0) {
        send(ws, { type: "code-taken" });
        return;
      }
      if (mode === "join" && (!existing || existing.size === 0)) {
        recordMiss(ws.ip);
        send(ws, { type: "no-room" });
        return;
      }
      const room = existing || new Set();
      if (room.size >= MAX_PEERS) {
        send(ws, { type: "room-full" });
        return;
      }
      ws.name = cleanName(msg.name);
      ws.seat = freeSeat(room);
      room.add(ws);
      rooms.set(roomId, room);
      ws.roomId = roomId;
      // The newcomer is "polite" towards everyone already here (perfect
      // negotiation); the people already here make the offers.
      const others = [...room].filter((p) => p !== ws);
      send(ws, { type: "joined", id: ws.id, seat: ws.seat, peers: others.map(info) });
      for (const peer of others) send(peer, { type: "peer-joined", ...info(ws) });
      return;
    }

    // Relay connection setup to one person ("to"), or a hang-up to everyone.
    if (["description", "candidate", "video", "hangup"].includes(msg.type)) {
      const room = rooms.get(ws.roomId);
      if (!room) return;
      const out = { type: msg.type, from: ws.id };
      if (msg.description !== undefined) out.description = msg.description;
      if (msg.candidate !== undefined) out.candidate = msg.candidate;
      if (msg.on !== undefined) out.on = !!msg.on;
      for (const peer of room) {
        if (peer === ws) continue;
        if (msg.to && peer.id !== msg.to) continue;
        send(peer, out);
      }
    }
  });

  ws.on("close", () => leave(ws));
});

// Drop dead connections so rooms free up.
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000).unref();

server.listen(PORT, () => {
  console.log(`Connect running at http://localhost:${PORT}`);
});
