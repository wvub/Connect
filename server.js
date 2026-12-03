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

// ---------- Admin ----------
// The admin panel opens when someone types the secret name + 6-digit PIN
// into the normal home page boxes. Both live only in the server's
// environment (ADMIN_NAME, ADMIN_PIN), never in the app or the repo.
// The name must be at least 12 characters; otherwise the panel stays off.
// Forgiving comparison, so typing or pasting differences don't lock the
// owner out: quotes around the value, spaces, letter case and look-alike
// Unicode forms are ignored. The PIN keeps only its digits.
const normName = (s) => String(s || "").normalize("NFKC").replace(/["'`\u2018\u2019\u201c\u201d]/g, "").replace(/\s+/g, "").toLowerCase();
const normPin = (s) => String(s || "").normalize("NFKC").replace(/\D/g, "");
const ADMIN_NAME = normName(process.env.ADMIN_NAME);
const ADMIN_PIN = normPin(process.env.ADMIN_PIN);
const ADMIN_ENABLED = ADMIN_NAME.length >= 8 && ADMIN_PIN.length === 6;
if (ADMIN_ENABLED) {
  console.log(`Admin panel enabled (name: ${ADMIN_NAME.length} characters, PIN: 6 digits).`);
} else if (process.env.ADMIN_NAME || process.env.ADMIN_PIN) {
  console.error(`Admin panel disabled: ADMIN_NAME has ${ADMIN_NAME.length} characters (needs 8+), ADMIN_PIN has ${ADMIN_PIN.length} digits (needs exactly 6).`);
} else {
  console.log("Admin panel off: ADMIN_NAME and ADMIN_PIN are not set.");
}
const ADMIN_SESSION_MS = 2 * 60 * 60 * 1000;
const ADMIN_MISS_LIMIT = 5;
const ADMIN_MISS_WINDOW_MS = 15 * 60 * 1000;
const adminTokens = new Map(); // token -> expiresAt
const adminMisses = new Map(); // ip -> { count, resetAt }
const startedAt = Date.now();
// Maintenance mode: no new calls can start or be joined; the home page says
// so. Calls already running continue (reconnects are allowed). Switched from
// the admin panel; MAINTENANCE=1 (+ MAINTENANCE_MESSAGE) turns it on at boot.
const maintenance = {
  on: process.env.MAINTENANCE === "1",
  message: String(process.env.MAINTENANCE_MESSAGE || "").slice(0, 120),
};
// ---------- Relay data meter ----------
// 1. Live: phones report bytes through their own relay allocation.
// 2. Billing cycle total: read from Metered's API when METERED_APP (your
//    app name, e.g. "connectcalls") and METERED_SECRET_KEY are set.
const relayUsage = { sinceStart: 0 };
const METERED_APP = String(process.env.METERED_APP || "").trim().replace(/^https?:\/\//, "").replace(/\.metered\.live.*$/, "");
const METERED_SECRET_KEY = String(process.env.METERED_SECRET_KEY || "").trim();
let metered = { configured: !!(METERED_APP && METERED_SECRET_KEY), ok: false, usedGB: null, quotaGB: null, error: "", at: 0 };
let meteredLoading = false;

function pickNumber(obj, words) {
  for (const [k, v] of Object.entries(obj || {})) {
    const key = k.toLowerCase();
    if (words.every((w) => key.includes(w)) && Number.isFinite(Number(v))) return Number(v);
  }
  return null;
}

async function refreshMetered(force = false) {
  if (!metered.configured || meteredLoading) return;
  if (!force && Date.now() - metered.at < 5 * 60 * 1000) return;
  meteredLoading = true;
  try {
    const url = `https://${encodeURIComponent(METERED_APP)}.metered.live/api/v1/turn/current_usage?secretKey=${encodeURIComponent(METERED_SECRET_KEY)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Metered answered ${res.status}${body && body.message ? ": " + String(body.message).slice(0, 80) : ""}`);
    const usedGB = pickNumber(body, ["usage"]);
    const quotaGB = pickNumber(body, ["quota"]);
    if (usedGB == null) throw new Error("Metered's reply had no usage figure");
    metered = { ...metered, ok: true, usedGB, quotaGB, error: "", at: Date.now() };
  } catch (err) {
    // Never echo the URL (it contains the secret key).
    metered = { ...metered, ok: false, error: String(err.message || err).replace(METERED_SECRET_KEY, "***"), at: Date.now() };
  } finally {
    meteredLoading = false;
  }
}

const cleanText = (t) => String(t || "").replace(/[\u0000-\u001f\u007f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 120);

function clientIp(req) {
  // Render sits behind Cloudflare, which sets CF-Connecting-IP itself
  // (visitors can't fake it); otherwise fall back to X-Forwarded-For.
  return String(
    req.headers["cf-connecting-ip"] || req.headers["x-forwarded-for"] || req.socket.remoteAddress || ""
  ).split(",")[0].trim();
}

// Compare secrets in constant time (hash first so lengths always match).
function sameSecret(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function validAdminToken(token) {
  const exp = adminTokens.get(String(token || ""));
  if (!exp) return false;
  if (Date.now() > exp) { adminTokens.delete(token); return false; }
  return true;
}

function readJson(req, limit = 2048) {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
      if (body.length > limit) { resolve(null); req.destroy(); }
    });
    req.on("end", () => { try { resolve(JSON.parse(body)); } catch { resolve(null); } });
    req.on("error", () => resolve(null));
  });
}

async function adminLogin(req, res) {
  const reply = (code, obj) => {
    res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(obj));
  };
  const ip = clientIp(req);
  const m = adminMisses.get(ip);
  if (m && Date.now() < m.resetAt && m.count >= ADMIN_MISS_LIMIT) return reply(429, { ok: false });
  const body = await readJson(req);
  const name = normName(body && typeof body.name === "string" ? body.name.slice(0, 200) : "");
  const pin = normPin(body && typeof body.pin === "string" ? body.pin.slice(0, 50) : "");
  // Check both halves every time (no early exit), so timing reveals nothing.
  const nameOk = sameSecret(name, ADMIN_NAME);
  const pinOk = sameSecret(pin, ADMIN_PIN);
  if (!ADMIN_ENABLED || !nameOk || !pinOk) {
    const now = Date.now();
    if (!m || now >= m.resetAt) adminMisses.set(ip, { count: 1, resetAt: now + ADMIN_MISS_WINDOW_MS });
    else m.count += 1;
    return reply(403, { ok: false });
  }
  adminMisses.delete(ip);
  const token = crypto.randomBytes(32).toString("hex");
  adminTokens.set(token, Date.now() + ADMIN_SESSION_MS);
  console.log("Admin signed in");
  reply(200, { ok: true, token });
}

const server = http.createServer(async (req, res) => {
  let urlPath;
  try {
    urlPath = decodeURIComponent(new URL(req.url, "http://x").pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (urlPath === "/admin/login") {
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    adminLogin(req, res);
    return;
  }
  if (urlPath === "/status.json") {
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ maintenance: maintenance.on, message: maintenance.on ? maintenance.message : "" }));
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
  ws.ip = clientIp(req);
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
      if (maintenance.on && mode !== "rejoin") {
        send(ws, { type: "maintenance", message: maintenance.message });
        return;
      }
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
      ws.joinedAt = Date.now();
      if (!room.createdAt) room.createdAt = Date.now();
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

    if (msg.type === "usage") {
      if (!ws.roomId) return;
      const now = Date.now();
      const bytes = Math.min(Math.max(Number(msg.bytes) || 0, 0), 50e6); // sanity cap per report
      const dt = Math.max((now - (ws.usageAt || now - 2000)) / 1000, 0.5);
      ws.relayBps = (ws.relayBps || 0) * 0.5 + (bytes / dt) * 0.5; // bytes per second, smoothed
      ws.route = msg.route === "relay" || msg.route === "direct" ? msg.route : null;
      ws.usageAt = now;
      relayUsage.sinceStart += bytes;
      return;
    }

    if (typeof msg.type === "string" && msg.type.startsWith("admin-")) {
      handleAdmin(ws, msg);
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

// ---------- Admin: live view and actions ----------
// Shows what is happening right now; nothing is stored. Calls are
// end-to-end encrypted between phones, so the server can't see or hear them.
function liveRoute(ws, now) {
  return ws.route && now - (ws.usageAt || 0) < 10000 ? ws.route : null;
}

function relayNow(now) {
  let people = 0, bps = 0;
  for (const room of rooms.values()) {
    for (const p of room) {
      if (liveRoute(p, now) !== "relay") continue;
      people++;
      bps += p.relayBps || 0;
    }
  }
  return { people, bytesPerMin: Math.round(bps * 60) };
}

function adminSnapshot() {
  refreshMetered();
  const now = Date.now();
  const calls = [...rooms.entries()].map(([code, room]) => ({
    code,
    ageMs: now - (room.createdAt || now),
    people: [...room].map((p) => ({ id: p.id, name: p.name, seat: p.seat, ageMs: now - (p.joinedAt || now), route: liveRoute(p, now) })),
  })).sort((a, b) => b.ageMs - a.ageMs);
  let blocked = 0;
  for (const m of misses.values()) if (now < m.resetAt && m.count >= MISS_LIMIT) blocked++;
  return {
    type: "admin-state",
    calls,
    online: calls.reduce((n, c) => n + c.people.length, 0),
    uptimeMs: now - startedAt,
    relay: !!(process.env.TURN_URL || process.env.CLOUDFLARE_TURN_KEY_ID),
    relayNow: relayNow(now),
    relaySinceStart: relayUsage.sinceStart,
    metered: { configured: metered.configured, ok: metered.ok, usedGB: metered.usedGB, quotaGB: metered.quotaGB, error: metered.error, ageMs: metered.at ? now - metered.at : null },
    blocked,
    maintenance: maintenance.on,
    maintenanceMessage: maintenance.message,
  };
}

function pushAdminState() {
  const snap = adminSnapshot();
  for (const c of wss.clients) if (c.admin && validAdminToken(c.adminToken)) send(c, snap);
}

function handleAdmin(ws, msg) {
  if (msg.type === "admin-hello") {
    if (!ADMIN_ENABLED || !validAdminToken(msg.token)) { send(ws, { type: "admin-denied" }); return; }
    leave(ws); // an admin socket is never part of a call
    ws.admin = true;
    ws.adminToken = String(msg.token);
    send(ws, adminSnapshot());
    return;
  }
  if (!ws.admin || !validAdminToken(ws.adminToken)) { send(ws, { type: "admin-denied" }); return; }
  if (msg.type === "admin-end") {
    const room = rooms.get(String(msg.room || ""));
    // Tell everyone first, so nobody first sees "X left" instead.
    if (room) {
      const ppl = [...room];
      for (const p of ppl) send(p, { type: "ended-by-admin" });
      for (const p of ppl) leave(p);
    }
  } else if (msg.type === "admin-kick") {
    for (const room of rooms.values()) {
      for (const p of [...room]) if (p.id === msg.id) { send(p, { type: "removed-by-admin" }); leave(p); }
    }
  } else if (msg.type === "admin-announce") {
    const text = cleanText(msg.text);
    if (text) for (const room of rooms.values()) for (const p of room) send(p, { type: "announce", text });
  } else if (msg.type === "admin-maintenance") {
    maintenance.on = !!msg.on;
    maintenance.message = cleanText(msg.message);
    console.log("Maintenance mode", maintenance.on ? "on" : "off");
    const note = maintenance.on
      ? `Maintenance mode is on: no new calls for now${maintenance.message ? ". " + maintenance.message : "."}`
      : "Maintenance is over: calls are open again.";
    if (maintenance.on && msg.endCalls) {
      // "End all calls now": everyone goes to the home page, which shows maintenance.
      const ppl = [...rooms.values()].flatMap((room) => [...room]);
      for (const p of ppl) send(p, { type: "ended-maintenance", message: maintenance.message });
      for (const p of ppl) leave(p);
    } else {
      for (const room of rooms.values()) for (const p of room) send(p, { type: "announce", text: note });
    }
  } else if (msg.type === "admin-end-all") {
    const ppl = [...rooms.values()].flatMap((room) => [...room]);
    for (const p of ppl) send(p, { type: "ended-by-admin" });
    for (const p of ppl) leave(p);
  } else if (msg.type === "admin-refresh-usage") {
    refreshMetered(true).then(pushAdminState);
  } else if (msg.type === "admin-logout") {
    adminTokens.delete(ws.adminToken);
    ws.admin = false;
    return;
  }
  pushAdminState();
}

setInterval(pushAdminState, 2000).unref();
setInterval(() => {
  const now = Date.now();
  for (const [t, exp] of adminTokens) if (now > exp) adminTokens.delete(t);
  for (const [ip, m] of adminMisses) if (now >= m.resetAt) adminMisses.delete(ip);
}, 10 * 60 * 1000).unref();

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
