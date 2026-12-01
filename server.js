// Static file server + WebSocket signaling for 1:1 voice calls.
// Media never passes through here: it flows browser-to-browser.
const http = require("http");
const fs = require("fs");
const path = require("path");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, "public");
const MAX_PEERS = 2;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
};

// ICE servers handed to the browser. STUN works for most networks; set
// TURN_URL / TURN_USERNAME / TURN_CREDENTIAL to relay calls through strict NATs.
function iceServers() {
  const list = [{ urls: "stun:stun.l.google.com:19302" }];
  if (process.env.TURN_URL) {
    list.push({
      urls: process.env.TURN_URL.split(","),
      username: process.env.TURN_USERNAME,
      credential: process.env.TURN_CREDENTIAL,
    });
  }
  return list;
}

const server = http.createServer((req, res) => {
  let urlPath;
  try {
    urlPath = decodeURIComponent(new URL(req.url, "http://x").pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (urlPath === "/config.json") {
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ iceServers: iceServers() }));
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
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(full)] || "application/octet-stream",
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
  for (const peer of room) send(peer, { type: "peer-left" });
  if (room.size === 0) rooms.delete(ws.roomId);
  ws.roomId = null;
}

wss.on("connection", (ws) => {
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
      const roomId = String(msg.room || "").slice(0, 64);
      if (!/^[A-Za-z0-9_-]+$/.test(roomId)) return;
      leave(ws);
      const room = rooms.get(roomId) || new Set();
      if (room.size >= MAX_PEERS) {
        send(ws, { type: "room-full" });
        return;
      }
      room.add(ws);
      rooms.set(roomId, room);
      ws.roomId = roomId;
      // The second peer to arrive is "polite" in perfect negotiation.
      send(ws, { type: "joined", polite: room.size > 1, peers: room.size - 1 });
      for (const peer of room) if (peer !== ws) send(peer, { type: "peer-joined" });
      return;
    }

    // Relay everything else (description / candidate / video state / hangup) to the other peer.
    if (["description", "candidate", "video", "hangup"].includes(msg.type)) {
      const room = rooms.get(ws.roomId);
      if (!room) return;
      for (const peer of room) if (peer !== ws) send(peer, msg);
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
