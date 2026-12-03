// Connect T-2: peer-to-peer voice and video calls for up to 3 people.
//
// Mesh: every pair of people has its own RTCPeerConnection, so audio, video
// and chat go straight between phones, end-to-end encrypted. The server only
// introduces people and relays connection-setup messages.
//
// Negotiation per pair ("perfect negotiation"): whoever was already in the
// call is impolite. It creates one audio and one video transceiver plus the
// chat data channel, and makes the offer. The newcomer is polite and attaches
// its tracks to the offered transceivers. Camera on/off swaps tracks with
// replaceTrack(), so it never renegotiates.
//
// Who is who: the server gives everyone a seat (0-2). The seat sets their
// colour and default name (Cookie, Biscuit, Cupcake) identically on every
// phone; a typed name replaces the default.
(() => {
  "use strict";

  const MAX_PEOPLE = 3;
  const DEFAULT_NAMES = ["Cookie", "Biscuit", "Cupcake"];
  const SEAT_COLORS = ["#ff8a3d", "#3fa9ff", "#3ddc84"];
  const CONNECT_TIMEOUT_MS = 20000;
  const NAME_KEY = "connect.name";

  const $ = (id) => document.getElementById(id);
  const lobby = $("lobby");
  const callView = $("call");
  const statusEl = $("status");
  const timerEl = $("timer");
  const peerNameEl = $("peerName");
  const channelEl = $("channel");
  const led = $("led");
  const hint = $("hint");
  const share = $("share");
  const callCodeEl = $("callCode");
  const muteBtn = $("muteBtn");
  const cameraBtn = $("cameraBtn");
  const flipBtn = $("flipBtn");
  const speakerBtn = $("speakerBtn");
  const videoCallBtn = $("videoCallBtn");
  const voiceCallBtn = $("voiceCallBtn");
  const roomInput = $("roomInput");
  const nameInput = $("nameInput");
  const playBtn = $("playBtn");
  const audios = $("audios");
  const localVideo = $("localVideo");
  const hub = $("hub");
  const hubInitial = $("hubInitial");
  const seatEls = [$("seatL"), $("seatR")];
  const stage = $("stage");
  const solo = $("solo");
  const soloVideo = $("soloVideo");
  const soloGrille = $("soloGrille");
  const liveTag = $("liveTag");
  const soloMuted = $("soloMuted");
  const localBubble = $("localBubble");

  let ws = null;
  let micTrack = null;
  let camTrack = null;
  let facingMode = "user";
  let hasMultipleCameras = false;
  let roomId = null;
  let myId = null;
  let mySeat = 0;
  let myName = "";
  let iceServers = [{ urls: "stun:stun.l.google.com:19302" }];
  let relayAvailable = false;
  let timerId = null;
  let callStart = 0;
  let leaving = false;
  let joinMode = "create"; // how the next signaling connect joins: create | join | rejoin
  let soundOn = true;
  let outputs = [];
  let outputIndex = -1;
  let hintTimer = null;
  let hadCompany = false; // someone connected during this call: when all leave, the call ends

  // id -> person in the call (see addPeer for the fields)
  const peers = new Map();

  const meterBars = Array.from(document.querySelectorAll("#meter i"));
  const routeEl = $("route");
  let statsTimer = null;

  // ---------- Names and people ----------
  function cleanName(text) {
    return String(text || "").replace(/[\u0000-\u001f\u007f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 20);
  }
  const nameOf = (p) => p.name || DEFAULT_NAMES[p.seat] || "Guest";
  const myDisplayName = () => myName || DEFAULT_NAMES[mySeat] || "You";
  const colorOf = (seat) => SEAT_COLORS[seat] || "#7a5a40";
  const people = () => [...peers.values()].sort((a, b) => a.seat - b.seat);
  const anyConnected = () => people().some((p) => p.connected);
  const namesOf = (list) => list.map(nameOf).join(" + ");

  try { myName = cleanName(localStorage.getItem(NAME_KEY)); } catch { myName = ""; }
  nameInput.value = myName;
  // The name is remembered when a call starts (not while typing), so the
  // secret admin name is never saved on the phone or shown on the LCD.
  function savedName() {
    try { return cleanName(localStorage.getItem(NAME_KEY)); } catch { return ""; }
  }
  nameInput.addEventListener("input", () => { myName = cleanName(nameInput.value); });

  // ---------- UI helpers ----------
  // Buttons hold an icon and a label: change them without wiping the markup.
  function setKey(btn, label, icon, pressed) {
    const lbl = btn.querySelector(".lbl");
    if (lbl) lbl.textContent = label;
    if (icon) {
      const use = btn.querySelector("use");
      if (use) use.setAttribute("href", "#" + icon);
    }
    if (pressed !== undefined) btn.setAttribute("aria-pressed", String(pressed));
  }

  let statusText = "";
  let flashTimer = null;

  function setStatus(text, ledState) {
    statusText = text;
    if (!flashTimer) statusEl.textContent = text;
    led.className = "led" + (ledState ? " " + ledState : "");
  }

  // Pager-style: briefly show a line on the LCD status row, then restore it.
  function flashStatus(text, ms) {
    clearTimeout(flashTimer);
    statusEl.textContent = text;
    flashTimer = setTimeout(() => {
      flashTimer = null;
      statusEl.textContent = statusText;
    }, ms);
  }

  function setHint(text, autoHideMs) {
    clearTimeout(hintTimer);
    hint.textContent = text || "";
    hint.hidden = !text;
    if (text && autoHideMs) hintTimer = setTimeout(() => setHint(""), autoHideMs);
  }

  // One place decides the status line from everyone's state.
  function refreshStatus() {
    if (!roomId) return;
    const list = people();
    if (list.length === 0) {
      setStatus("Waiting for others", "wait");
      return;
    }
    const cant = list.find((p) => p.cantConnect);
    const reconnecting = list.find((p) => p.everConnected && (p.state === "disconnected" || p.state === "failed"));
    const silent = list.find((p) => p.w.alert);
    const weak = list.find((p) => p.q.voiceOnly);
    if (cant) setStatus(`Can't reach ${nameOf(cant)}`, "err");
    else if (reconnecting) setStatus(`${nameOf(reconnecting)} reconnecting`, "wait");
    else if (silent) setStatus(`No sound from ${nameOf(silent)}`, "wait");
    else if (!anyConnected()) setStatus(`Connecting ${namesOf(list)}`, "wait");
    else if (weak) setStatus("Voice only · weak net", "wait");
    else setStatus("On air", "on");
  }

  // LCD top line and name line.
  let lastTalker = null;
  function refreshLcd() {
    if (!roomId) return;
    const list = people();
    const live = list.filter((p) => p.connected).length;
    channelEl.textContent = live ? `${formatCode(roomId)} · ${live + 1} ON AIR` : formatCode(roomId);
    const talker = list.find((p) => p.talking);
    lastTalker = talker ? talker.id : null;
    if (talker) peerNameEl.textContent = `${nameOf(talker)} talking`;
    else if (list.length) peerNameEl.textContent = list.map(nameOf).join(" · ");
    else peerNameEl.textContent = "Waiting";
  }

  // Two people: the original single porthole with your bubble on its rim.
  // Three people: binoculars, the other two in the lenses, you in the hub.
  function renderStage() {
    const list = people();
    const group = list.length >= 2;
    stage.hidden = !group;
    solo.hidden = group;
    if (!group) {
      const p = list[0];
      const showVideo = !!p && p.connected && p.videoOn;
      if (showVideo && soloVideo.srcObject !== p.videoStream) soloVideo.srcObject = p.videoStream;
      if (!showVideo && soloVideo.srcObject) soloVideo.srcObject = null;
      soloVideo.hidden = !showVideo;
      soloGrille.hidden = showVideo;
      liveTag.hidden = !showVideo;
      soloMuted.hidden = !p || !p.remoteMuted;
      solo.style.setProperty("--c", p ? colorOf(p.seat) : "#fff");
      solo.classList.toggle("talking", !!p && p.talking);
      soloGrille.classList.toggle("talking", !!p && p.connected && !showVideo);
      if (showVideo) soloVideo.play().catch(() => {});
    }
    seatEls.forEach((el, i) => {
      const p = list[i];
      const video = el.querySelector("video");
      const grille = el.querySelector(".grille");
      const nm = el.querySelector(".nm");
      const mic = el.querySelector(".mic");
      el.classList.toggle("empty", !p);
      el.classList.toggle("talking", !!p && p.talking);
      el.style.setProperty("--c", p ? colorOf(p.seat) : "#7a5a40");
      nm.textContent = p ? nameOf(p) : list.length ? "Free seat" : "Waiting";
      mic.hidden = !p || !p.remoteMuted;
      const showVideo = !!p && p.connected && p.videoOn;
      if (showVideo && video.srcObject !== p.videoStream) video.srcObject = p.videoStream;
      if (!showVideo && video.srcObject) video.srcObject = null;
      video.hidden = !showVideo;
      grille.hidden = showVideo;
      grille.classList.toggle("talking", !!p && p.connected && !showVideo && p.talking);
      if (showVideo) video.play().catch(() => {});
    });
    hub.style.setProperty("--c", colorOf(mySeat));
    callView.style.setProperty("--hub-c", colorOf(mySeat));
    hub.classList.toggle("talking", me.talking);
    hubInitial.textContent = myDisplayName().slice(0, 1);
    hubInitial.hidden = !!camTrack;
    share.hidden = list.length > 0;
  }

  function renderAll() {
    renderStage();
    refreshLcd();
    refreshStatus();
    updateChatInput();
  }

  function showCall() {
    lobby.hidden = true;
    callView.hidden = false;
    callCodeEl.textContent = formatCode(roomId);
    renderAll();
  }

  function setLobbyMode() {
    channelEl.textContent = "CH --";
    const greet = savedName();
    peerNameEl.textContent = greet ? `Hi ${greet}` : "Ready";
    setStatus("Pick a call");
  }

  function showLobby() {
    callView.hidden = true;
    lobby.hidden = false;
    setHint("");
    setLobbyMode();
    checkStatus(); // maintenance may have started meanwhile
  }

  function updateLocalView() {
    const stream = camTrack ? new MediaStream([camTrack]) : null;
    for (const v of [localVideo, localBubble]) {
      v.hidden = !camTrack;
      v.srcObject = stream;
      v.classList.toggle("mirror", facingMode === "user");
    }
    hubInitial.hidden = !!camTrack;
    setKey(cameraBtn, camTrack ? "Camera" : "Camera off", camTrack ? "i-cam" : "i-cam-off", !camTrack);
    flipBtn.hidden = !camTrack || !hasMultipleCameras;
  }

  function startTimer() {
    if (timerId) return;
    callStart = Date.now();
    timerId = setInterval(() => {
      const s = Math.floor((Date.now() - callStart) / 1000);
      timerEl.textContent = `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
    }, 1000);
  }

  function stopTimer() {
    clearInterval(timerId);
    timerId = null;
    callStart = 0;
    timerEl.textContent = "00:00";
  }

  // Call codes: 6 characters from an alphabet without look-alikes
  // (no 0/O, 1/I), easy to read out loud or type. Shown as ABC-123.
  const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  function newCode() {
    const bytes = crypto.getRandomValues(new Uint8Array(6));
    return Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
  }
  function cleanCode(text) {
    return String(text).toUpperCase().replace(/[^A-Z0-9]/g, "");
  }
  const CODE_RE = /^[A-HJ-NP-Z2-9]{6}$/;
  function formatCode(code) {
    return code && code.length > 3 ? code.slice(0, 3) + "-" + code.slice(3) : code || "";
  }

  // ---------- Media ----------
  async function detectCameras() {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      hasMultipleCameras = devices.filter((d) => d.kind === "videoinput").length > 1;
    } catch { hasMultipleCameras = false; }
  }

  async function getCamera() {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode, width: { ideal: 1280 }, height: { ideal: 720 } },
    });
    return stream.getVideoTracks()[0];
  }

  async function getMic() {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    return stream.getAudioTracks()[0];
  }

  function transceiverOf(p, kind) {
    if (!p.pc) return null;
    return p.pc.getTransceivers().find(
      (t) => t.receiver && t.receiver.track && t.receiver.track.kind === kind
    ) || null;
  }

  function senderOf(p, kind) {
    const t = transceiverOf(p, kind);
    return t && p.tracksAttached ? t.sender : null;
  }

  async function sendTrackToAll(kind, track) {
    await Promise.all(people().map(async (p) => {
      const s = senderOf(p, kind);
      if (s) await s.replaceTrack(track).catch(() => {});
    }));
  }

  async function setCamera(on) {
    if (on && !camTrack) {
      try {
        camTrack = await getCamera();
      } catch {
        setHint("Couldn't turn on the camera. Check it's connected and allowed for this site.");
        return;
      }
      await detectCameras();
    } else if (!on && camTrack) {
      camTrack.stop();
      camTrack = null;
    }
    await sendTrackToAll("video", camTrack);
    people().forEach(announceVideo);
    updateLocalView();
    renderStage();
  }

  async function flipCamera() {
    if (!camTrack) return;
    facingMode = facingMode === "user" ? "environment" : "user";
    camTrack.stop(); // Some phones can't open two cameras at once.
    try {
      camTrack = await getCamera();
    } catch {
      facingMode = facingMode === "user" ? "environment" : "user";
      camTrack = await getCamera().catch(() => null);
    }
    await sendTrackToAll("video", camTrack);
    people().forEach(announceVideo);
    updateLocalView();
  }

  // ---------- Who is talking ----------
  // A WebAudio analyser per voice (and one on your mic) drives the glow on
  // that person's lens and "NAME TALKING" on the LCD.
  let audioCtx = null;
  const me = { analyser: null, level: 0, talking: false };
  const TALK_LEVEL = 0.035;

  function ensureAudioCtx() {
    if (audioCtx) return;
    try { audioCtx = new (window.AudioContext || window.webkitAudioContext)(); } catch { audioCtx = null; }
  }

  function attachAnalyser(target, stream) {
    detachAnalyser(target);
    if (!audioCtx) return;
    try {
      const src = audioCtx.createMediaStreamSource(stream);
      const an = audioCtx.createAnalyser();
      an.fftSize = 512;
      src.connect(an);
      target.analyser = { src, an, buf: new Float32Array(an.fftSize) };
    } catch { target.analyser = null; }
  }

  function detachAnalyser(target) {
    if (target.analyser) {
      try { target.analyser.src.disconnect(); } catch { /* gone */ }
      target.analyser = null;
    }
  }

  function levelOf(a) {
    if (!a) return 0;
    a.an.getFloatTimeDomainData(a.buf);
    let sum = 0;
    for (const v of a.buf) sum += v * v;
    return Math.sqrt(sum / a.buf.length);
  }

  let talkTimer = null;
  function startTalkWatch() {
    clearInterval(talkTimer);
    talkTimer = setInterval(() => {
      let changed = false;
      for (const p of peers.values()) {
        p.level = Math.max(levelOf(p.analyser), p.level * 0.8);
        const t = p.connected && p.level > TALK_LEVEL;
        if (t !== p.talking) { p.talking = t; changed = true; }
      }
      me.level = Math.max(levelOf(me.analyser), me.level * 0.8);
      const mt = !!micTrack && micTrack.enabled && me.level > TALK_LEVEL;
      if (mt !== me.talking) { me.talking = mt; changed = true; }
      if (changed) { renderStage(); refreshLcd(); }
    }, 150);
  }

  function stopTalkWatch() {
    clearInterval(talkTimer);
    talkTimer = null;
    me.talking = false;
    detachAnalyser(me);
  }

  // ---------- Signal meter and per-person stats ----------
  // Reads each connection from getStats(): DIRECT (peer to peer) or RELAY
  // (through TURN), round-trip time, loss, voice packets in and out.
  function setMeter(bars, route) {
    meterBars.forEach((b, i) => b.classList.toggle("on", i < bars));
    routeEl.textContent = route;
  }

  async function pollPeer(p) {
    if (!p.pc) return null;
    let stats;
    try { stats = await p.pc.getStats(); } catch { return null; }
    let pair = null;
    stats.forEach((r) => {
      if (r.type === "transport" && r.selectedCandidatePairId) pair = stats.get(r.selectedCandidatePairId);
    });
    if (!pair) {
      stats.forEach((r) => {
        if (r.type === "candidate-pair" && r.nominated && r.state === "succeeded") pair = r;
      });
    }
    if (!pair) return null;
    const local = stats.get(pair.localCandidateId);
    const remote = stats.get(pair.remoteCandidateId);
    const relayed = (local && local.candidateType === "relay") || (remote && remote.candidateType === "relay");
    const rtt = pair.currentRoundTripTime;
    let loss = 0, audioIn = null, audioOut = null, lostIn = 0;
    stats.forEach((r) => {
      if (r.type === "remote-inbound-rtp" && r.kind === "audio" && r.fractionLost != null) loss = r.fractionLost;
      if (r.type === "inbound-rtp" && r.kind === "audio") { audioIn = r.packetsReceived; lostIn = r.packetsLost || 0; }
      if (r.type === "outbound-rtp" && r.kind === "audio") audioOut = r.packetsSent;
    });
    adaptQuality(p, { avail: pair.availableOutgoingBitrate, rtt, loss, relayed });
    soundWatchdog(p, audioIn, audioOut);

    const inRate = p.d.lastIn != null && audioIn != null ? Math.round((audioIn - p.d.lastIn) / 2) : "–";
    const outRate = p.d.lastOut != null && audioOut != null ? Math.round((audioOut - p.d.lastOut) / 2) : "–";
    p.d.lastIn = audioIn;
    p.d.lastOut = audioOut;
    const lossPct = audioIn ? ((lostIn / (audioIn + lostIn)) * 100).toFixed(1) : "0";
    const proto = local ? local.candidateType + "/" + (local.relayProtocol || local.protocol || "?") : "?";
    // Relay data: count only traffic through *this phone's own* relay
    // allocation, so a relayed call is never counted twice.
    const bytes = (pair.bytesSent || 0) + (pair.bytesReceived || 0);
    let relayBytes = 0;
    if (local && local.candidateType === "relay" && p.d.lastBytes != null && bytes >= p.d.lastBytes) relayBytes = bytes - p.d.lastBytes;
    p.d.lastBytes = bytes;
    return {
      relayed, rtt, relayBytes,
      line: `${nameOf(p)}: out ${outRate}/s · in ${inRate}/s · lost ${lossPct}% · ${proto} · ${rtt == null ? "?" : Math.round(rtt * 1000) + "ms"}`,
    };
  }

  async function pollAll() {
    const list = people().filter((p) => p.everConnected);
    const results = (await Promise.all(list.map(pollPeer))).filter(Boolean);
    // Tell the server how much went through the relay (for the admin's meter).
    if (results.length) {
      signal({
        type: "usage",
        bytes: results.reduce((n, r) => n + r.relayBytes, 0),
        route: results.some((r) => r.relayed) ? "relay" : "direct",
      });
    }
    if (results.length) {
      // The meter shows the weakest connection.
      const worst = results.reduce((a, b) => ((b.rtt || 0) > (a.rtt || 0) ? b : a));
      const anyWeak = list.some((p) => p.q.voiceOnly);
      const rtt = worst.rtt;
      const bars = anyWeak ? 1 : rtt == null ? 3 : rtt < 0.15 ? 4 : rtt < 0.3 ? 3 : rtt < 0.6 ? 2 : 1;
      setMeter(bars, (results.some((r) => r.relayed) ? "RELAY" : "DIRECT") + (rtt == null ? "" : ` ${Math.round(rtt * 1000)}MS`));
    }
    if (diagOn) {
      const mic = micTrack ? (micTrack.readyState === "live" ? (micTrack.muted ? "interrupted" : micTrack.enabled ? "on" : "muted") : "ended") : "none";
      const paused = people().filter((p) => p.audioEl.srcObject && p.audioEl.paused).length;
      setHint(results.map((r) => r.line).concat(`Mic ${mic} · speaker ${paused ? "PAUSED (tap)" : soundOn ? "playing" : "off"}`).join("\n"));
    }
  }

  function startStats() {
    if (statsTimer) return;
    pollAll();
    statsTimer = setInterval(pollAll, 2000);
  }

  function stopStats() {
    clearInterval(statsTimer);
    statsTimer = null;
    setMeter(0, "P2P ENC");
  }

  // ---------- Diagnostics (tap the LCD) ----------
  let diagOn = false;
  document.querySelector(".lcd").addEventListener("click", () => {
    if (!peers.size) return;
    diagOn = !diagOn;
    setHint(diagOn ? "Reading call details…" : "");
  });

  // ---------- Sound watchdog (per person) ----------
  // Voice can stop while a call still says "connected": a phone's mic gets
  // interrupted (screen lock, another app, headphones), or the path stalls.
  // If someone's voice stops arriving, ask their phone to restart its mic,
  // and repair the connection if voice has stopped both ways.
  function soundWatchdog(p, audioIn, audioOut) {
    const w = p.w;
    if (!p.connected) { w.lastIn = w.lastOut = null; return; }
    w.stallIn = w.lastIn != null && audioIn != null && audioIn <= w.lastIn ? w.stallIn + 1 : 0;
    w.stallOut = w.lastOut != null && audioOut != null && audioOut <= w.lastOut ? w.stallOut + 1 : 0;
    w.lastIn = audioIn;
    w.lastOut = audioOut;

    if (w.stallOut >= 2 && micTrack && micTrack.enabled) recoverMic("not sending");

    if (w.stallIn >= 2) {
      if (!w.alert) { w.alert = true; refreshStatus(); }
      if (chatOpen(p) && w.stallIn % 2 === 0) p.chat.send(JSON.stringify({ t: "nosound" }));
      if (w.stallOut >= 2 && Date.now() - w.lastRepair > 10000) {
        w.lastRepair = Date.now();
        p.pc.restartIce();
      }
    } else if (w.alert) {
      w.alert = false;
      refreshStatus();
    }
  }

  // ---------- Microphone guard ----------
  let muteTimer = null;
  function watchMic(track) {
    track.onended = () => recoverMic("ended");
    track.onmute = () => {
      clearTimeout(muteTimer);
      muteTimer = setTimeout(() => { if (track === micTrack && track.muted) recoverMic("interrupted"); }, 1500);
    };
    track.onunmute = () => clearTimeout(muteTimer);
  }

  let recovering = false;
  let lastMicRecover = 0;
  async function recoverMic(reason) {
    if (recovering || !roomId || leaving || Date.now() - lastMicRecover < 5000) return;
    recovering = true;
    lastMicRecover = Date.now();
    const wasEnabled = micTrack ? micTrack.enabled : true;
    try {
      const fresh = await getMic();
      fresh.enabled = wasEnabled;
      const old = micTrack;
      micTrack = fresh;
      watchMic(fresh);
      attachAnalyser(me, new MediaStream([fresh]));
      await sendTrackToAll("audio", fresh);
      if (old && old !== fresh) { old.onended = old.onmute = old.onunmute = null; old.stop(); }
      flashStatus("Mic restarted", 2500);
      console.info("Mic restarted:", reason);
    } catch (err) {
      setHint("Your microphone stopped and couldn't restart. Check no other app is using it, then tap the screen.");
      console.error("Mic restart failed:", reason, err);
    } finally {
      recovering = false;
    }
  }

  // ---------- Voice-first quality (per person) ----------
  // Voice always wins: audio is sent at high network priority, video is
  // capped to fit each connection, and on a weak connection video to that
  // person pauses by itself ("voice only") until it has been good for ~10 s.
  const VIDEO_MAX_BPS = 1_500_000;
  const VIDEO_RELAY_BPS = 350_000; // saves relay quota; plenty for a lens
  const VIDEO_MIN_BPS = 150_000;

  // setParameters() rejects if another change lands between its
  // getParameters() and setParameters(), so each person's changes queue.
  function updateSender(p, kind, change) {
    p.senderQueue = p.senderQueue.then(async () => {
      const sender = senderOf(p, kind);
      if (!sender) return;
      try {
        const params = sender.getParameters();
        if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
        change(params.encodings[0], params);
        await sender.setParameters(params);
      } catch { /* not supported in this browser, or not negotiated yet */ }
    });
    return p.senderQueue;
  }

  function prioritiseVoice(p) {
    updateSender(p, "audio", (enc) => {
      enc.priority = "high";
      enc.networkPriority = "high";
      enc.maxBitrate = 64000;
    });
    updateSender(p, "video", (enc) => {
      enc.priority = "low";
      enc.networkPriority = "low";
    });
  }

  function announceVideo(p) {
    signal({ type: "video", to: p.id, on: !!camTrack && !p.q.voiceOnly });
  }

  let weakHintShown = false;
  function setVoiceOnly(p, on) {
    const q = p.q;
    if (q.voiceOnly === on) return;
    q.voiceOnly = on;
    if (on) {
      // Fell back again soon after resuming: wait longer next time (max ~60 s).
      q.resumeAfter = Date.now() - q.resumedAt < 30000 ? Math.min(q.resumeAfter * 2, 30) : 5;
    } else {
      q.resumedAt = Date.now();
    }
    updateSender(p, "video", (enc) => { enc.active = !on; });
    announceVideo(p);
    refreshStatus();
    if (on && camTrack && !weakHintShown) {
      weakHintShown = true;
      setHint(`Weak connection to ${nameOf(p)}: video paused to keep voices clear. It comes back by itself.`, 5000);
    }
  }

  function adaptQuality(p, { avail, rtt, loss, relayed }) {
    const q = p.q;
    let cap = relayed ? VIDEO_RELAY_BPS : VIDEO_MAX_BPS;
    if (avail) cap = Math.min(cap, Math.max(VIDEO_MIN_BPS, avail * 0.8 - 64000));
    if (Math.abs(cap - q.lastCap) / (q.lastCap || 1) > 0.15) {
      q.lastCap = cap;
      updateSender(p, "video", (enc) => { enc.maxBitrate = Math.round(cap); enc.active = !q.voiceOnly; });
    }
    const poor = (avail != null && avail < 200000) || loss > 0.1 || (rtt != null && rtt > 0.8);
    // While video is paused the browser only measures enough bandwidth for
    // voice, so recovery is judged on loss and delay, not on bandwidth.
    const good = q.voiceOnly
      ? loss < 0.02 && (rtt == null || rtt < 0.4)
      : (avail == null || avail > 450000) && loss < 0.03 && (rtt == null || rtt < 0.5);
    q.poor = poor ? q.poor + 1 : 0;
    q.good = good ? q.good + 1 : 0;
    if (!q.voiceOnly && q.poor >= 2) setVoiceOnly(p, true);
    else if (q.voiceOnly && q.good >= q.resumeAfter) setVoiceOnly(p, false);
  }

  // ---------- Speaker ----------
  // Where the browser lets a page pick the audio output (Chrome, Edge,
  // Firefox on desktop and some Android phones), SPEAKER cycles through the
  // outputs. Elsewhere (iPhone) the system picks the output, so SPEAKER
  // turns everyone's sound on and off.
  async function loadOutputs() {
    outputs = [];
    if (!("setSinkId" in HTMLMediaElement.prototype)) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const seen = new Set();
      for (const d of devices) {
        if (d.kind !== "audiooutput" || seen.has(d.groupId)) continue;
        seen.add(d.groupId);
        outputs.push(d);
      }
    } catch { outputs = []; }
  }

  function applyOutput(el) {
    el.muted = !soundOn;
    if (outputIndex >= 0 && outputs[outputIndex] && el.setSinkId) {
      el.setSinkId(outputs[outputIndex].deviceId).catch(() => {});
    }
  }

  async function onSpeaker() {
    if (outputs.length > 1) {
      outputIndex = (outputIndex + 1) % outputs.length;
      const out = outputs[outputIndex];
      try {
        await Promise.all(people().map((p) => p.audioEl.setSinkId(out.deviceId)));
        setHint(`Sound now plays on: ${out.label || "output " + (outputIndex + 1)}`, 3000);
      } catch {
        setHint("Couldn't switch the sound output.", 3000);
      }
      return;
    }
    soundOn = !soundOn;
    people().forEach((p) => { p.audioEl.muted = !soundOn; });
    setKey(speakerBtn, soundOn ? "Speaker" : "Sound off", soundOn ? "i-speaker" : "i-speaker-off", !soundOn);
  }

  function resetSpeaker() {
    soundOn = true;
    outputIndex = -1;
    setKey(speakerBtn, "Speaker", "i-speaker", false);
  }

  // ---------- Signaling ----------
  function signal(msg) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }

  function connectSignaling() {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    ws = new WebSocket(`${proto}//${location.host}`);

    ws.onopen = () => signal({ type: "join", room: roomId, mode: joinMode, name: myName });

    ws.onmessage = async ({ data }) => {
      let msg;
      try { msg = JSON.parse(data); } catch { return; }
      try {
        await handleSignal(msg);
      } catch (err) {
        console.error("Signaling error", err);
      }
    };

    ws.onclose = () => {
      if (leaving) return;
      // Calls keep flowing peer to peer while the signaling socket reconnects.
      if (!anyConnected()) setStatus("No signal · retrying", "err");
      setTimeout(() => { if (!leaving) connectSignaling(); }, 2000);
    };
  }

  async function handleSignal(msg) {
    const p = msg.from ? peers.get(msg.from) : null;
    switch (msg.type) {
      case "joined":
        joinMode = "rejoin";
        closeAllPeers();
        myId = msg.id;
        mySeat = msg.seat;
        for (const info of msg.peers || []) addPeer(info, true);
        renderAll();
        break;
      case "peer-joined": {
        const old = peers.get(msg.id);
        if (old) removePeer(old);
        const np = addPeer(msg, false);
        flashStatus(`${nameOf(np)} joined`, 3000);
        break;
      }
      case "description":
        if (p) await onDescription(p, msg.description);
        break;
      case "candidate":
        if (p) await onCandidate(p, msg.candidate);
        break;
      case "video":
        if (p) { p.videoOn = !!msg.on; renderStage(); }
        break;
      case "peer-left":
      case "hangup": {
        const gone = peers.get(msg.id || msg.from);
        if (!gone) break; // already handled (both messages can arrive)
        buzz([200, 100, 200]);
        removePeer(gone);
        if (!peers.size && hadCompany) {
          // Everyone else has gone: the call is over, back to the home page.
          leave();
          peerNameEl.textContent = "Call ended";
          setStatus(`${nameOf(gone)} ended the call`);
          break;
        }
        flashStatus(`${nameOf(gone)} left`, 3000);
        if (!peers.size) exitEarMode();
        break;
      }
      case "room-full":
        leave();
        setStatus("Call is full", "err");
        setHint(`This call already has ${MAX_PEOPLE} people in it.`);
        break;
      case "no-room": {
        const code = roomId;
        leave();
        setStatus("Wrong code", "err");
        setHint(`No call found with code ${formatCode(code)}. Check the code and try again.`);
        roomInput.value = formatCode(code);
        roomInput.focus();
        break;
      }
      case "too-many":
        leave();
        setStatus("Too many tries", "err");
        setHint("Too many wrong codes. Wait 10 minutes and try again.");
        break;
      case "announce":
        flashStatus(`Admin: ${msg.text}`, 8000);
        setHint(`Announcement: ${msg.text}`, 10000);
        buzz([60, 40, 60]);
        break;
      case "ended-by-admin":
      case "removed-by-admin":
        leave();
        peerNameEl.textContent = "Call ended";
        setStatus(msg.type === "ended-by-admin" ? "Ended by admin" : "Removed by admin", "err");
        break;
      case "maintenance":
        leave();
        applyMaintenance(true, msg.message);
        break;
      case "ended-maintenance":
        buzz([200, 100, 200]);
        leave();
        applyMaintenance(true, msg.message);
        setStatus("Call ended · maintenance", "wait");
        break;
      case "code-taken":
        // Someone already uses this code (very rare): pick another one.
        roomId = newCode();
        showCall();
        signal({ type: "join", room: roomId, mode: "create", name: myName });
        break;
    }
  }

  // ---------- People and their connections ----------
  function addPeer(info, polite) {
    const audioEl = document.createElement("audio");
    audioEl.autoplay = true;
    audioEl.setAttribute("playsinline", "");
    applyOutput(audioEl);
    audioEl.addEventListener("pause", () => { if (audioEl.srcObject && peers.size) playBtn.hidden = false; });
    audioEl.addEventListener("playing", checkPlayback);
    audios.append(audioEl);

    const p = {
      id: info.id,
      name: cleanName(info.name),
      seat: info.seat,
      polite,
      pc: null,
      makingOffer: false,
      ignoreOffer: false,
      tracksAttached: false,
      chat: null,
      audioEl,
      audioStream: new MediaStream(),
      videoStream: new MediaStream(),
      videoOn: false,
      remoteMuted: false,
      connected: false,
      everConnected: false,
      cantConnect: false,
      state: "new",
      talking: false,
      level: 0,
      analyser: null,
      senderQueue: Promise.resolve(),
      connectTimer: null,
      restartTimer: null,
      typingTimer: null,
      q: { voiceOnly: false, poor: 0, good: 0, lastCap: 0, resumeAfter: 5, resumedAt: 0 },
      w: { stallIn: 0, stallOut: 0, lastIn: null, lastOut: null, lastRepair: 0, alert: false },
      d: { lastIn: null, lastOut: null },
    };
    peers.set(p.id, p);
    createPeerConnection(p);
    renderAll();
    return p;
  }

  function removePeer(p) {
    clearTimeout(p.connectTimer);
    clearTimeout(p.restartTimer);
    clearTimeout(p.typingTimer);
    closeChat(p);
    detachAnalyser(p);
    if (p.pc) {
      p.pc.ontrack = p.pc.onicecandidate = p.pc.onnegotiationneeded = p.pc.onconnectionstatechange = null;
      p.pc.close();
      p.pc = null;
    }
    p.audioEl.pause();
    p.audioEl.srcObject = null;
    p.audioEl.remove();
    peers.delete(p.id);
    if (!anyConnected()) {
      stopTimer();
      stopStats();
    }
    hideTyping();
    checkPlayback();
    renderAll();
  }

  function closeAllPeers() {
    for (const p of [...peers.values()]) removePeer(p);
  }

  function createPeerConnection(p) {
    const pc = new RTCPeerConnection({ iceServers });
    p.pc = pc;

    if (!p.polite) {
      pc.addTransceiver(micTrack, { direction: "sendrecv" });
      pc.addTransceiver(camTrack || "video", { direction: "sendrecv" });
      openChat(p);
      p.tracksAttached = true;
    }

    p.connectTimer = setTimeout(() => {
      if (p.pc && !p.connected) {
        p.cantConnect = true;
        refreshStatus();
        setHint(relayAvailable
          ? `Still trying to reach ${nameOf(p)}. One of the networks may block calls (some workplaces do). Try switching that phone between Wi-Fi and mobile data.`
          : `Can't reach ${nameOf(p)} directly, which is common on mobile data and office Wi-Fi. The site needs a TURN relay to fix this (see README).`);
      }
    }, CONNECT_TIMEOUT_MS);

    pc.onnegotiationneeded = async () => {
      try {
        p.makingOffer = true;
        await pc.setLocalDescription();
        signal({ type: "description", to: p.id, description: pc.localDescription });
      } catch (err) {
        console.error(err);
      } finally {
        p.makingOffer = false;
      }
    };

    pc.onicecandidate = ({ candidate }) => {
      if (candidate) signal({ type: "candidate", to: p.id, candidate });
    };

    pc.ontrack = ({ track }) => {
      const isAudio = track.kind === "audio";
      const stream = isAudio ? p.audioStream : p.videoStream;
      for (const old of stream.getTracks()) stream.removeTrack(old);
      stream.addTrack(track);
      if (isAudio) {
        if (p.audioEl.srcObject !== stream) p.audioEl.srcObject = stream;
        attachAnalyser(p, stream);
        p.audioEl.play().catch(() => {
          playBtn.hidden = false;
          setHint("Tap anywhere to hear the call", 6000);
        });
      } else {
        renderStage();
      }
    };

    pc.onconnectionstatechange = () => {
      if (p.pc !== pc) return;
      p.state = pc.connectionState;
      switch (pc.connectionState) {
        case "connected":
          clearTimeout(p.connectTimer);
          clearTimeout(p.restartTimer);
          p.connected = true;
          p.cantConnect = false;
          hadCompany = true;
          if (!p.everConnected) {
            p.everConnected = true;
            if (!callStart) buzz(40);
          }
          startTimer();
          keepAwake();
          prioritiseVoice(p);
          startStats();
          announceVideo(p);
          sendState(p);
          setHint("");
          break;
        case "disconnected":
          p.connected = false;
          // Don't wait for "failed" (can take 30 s): nudge a new path quickly.
          clearTimeout(p.restartTimer);
          p.restartTimer = setTimeout(() => {
            if (p.pc === pc && pc.connectionState === "disconnected") pc.restartIce();
          }, 5000);
          break;
        case "failed":
          p.connected = false;
          pc.restartIce();
          break;
      }
      renderAll();
    };
  }

  async function attachTracksToOffer(p) {
    if (p.tracksAttached) return;
    for (const t of p.pc.getTransceivers()) {
      const kind = t.receiver.track.kind;
      if (kind === "audio") await t.sender.replaceTrack(micTrack);
      if (kind === "video") await t.sender.replaceTrack(camTrack);
      t.direction = "sendrecv";
    }
    openChat(p);
    p.tracksAttached = true;
  }

  async function onDescription(p, description) {
    const pc = p.pc;
    const offerCollision =
      description.type === "offer" &&
      (p.makingOffer || pc.signalingState !== "stable");
    p.ignoreOffer = !p.polite && offerCollision;
    if (p.ignoreOffer) return;

    await pc.setRemoteDescription(description);
    if (description.type === "offer") {
      await attachTracksToOffer(p);
      await pc.setLocalDescription();
      signal({ type: "description", to: p.id, description: pc.localDescription });
    }
  }

  async function onCandidate(p, candidate) {
    try {
      await p.pc.addIceCandidate(candidate);
    } catch (err) {
      if (!p.ignoreOffer) console.error(err);
    }
  }

  // ---------- Chat ----------
  // Messages travel over one RTCDataChannel per person: peer to peer,
  // DTLS-encrypted, never through the server. Both sides of a pair create
  // the same pre-negotiated channel (id 0). Nothing is stored.
  const chatBtn = $("chatBtn");
  const chatBadge = $("chatBadge");
  const chatSheet = $("chatSheet");
  const chatTitle = $("chatTitle");
  const chatLog = $("chatLog");
  const chatEmpty = $("chatEmpty");
  const chatForm = $("chatForm");
  const chatInput = $("chatInput");
  const chatSend = $("chatSend");
  const typingEl = $("typing");
  const MAX_CHAT = 1000;
  let unread = 0;
  let lastTypingSent = 0;

  function openChat(p) {
    if (p.chat || !p.pc) return;
    const ch = p.pc.createDataChannel("chat", { negotiated: true, id: 0 });
    p.chat = ch;
    ch.onopen = () => { updateChatInput(); sendState(p); };
    ch.onclose = updateChatInput;
    ch.onmessage = ({ data }) => {
      let msg;
      try { msg = JSON.parse(data); } catch { return; }
      if (msg.t === "chat" && typeof msg.text === "string") {
        receiveChat(p, msg.text.slice(0, MAX_CHAT));
      } else if (msg.t === "typing") {
        showTyping(p);
      } else if (msg.t === "state") {
        p.remoteMuted = !!msg.muted;
        renderStage();
      } else if (msg.t === "nosound") {
        if (micTrack && !micTrack.enabled) {
          flashStatus(`${nameOf(p)} can't hear you: you're muted`, 4000);
        } else {
          flashStatus(`${nameOf(p)} can't hear you · fixing`, 3000);
          recoverMic("peer can't hear");
        }
      }
    };
  }

  function closeChat(p) {
    if (p.chat) {
      p.chat.onopen = p.chat.onclose = p.chat.onmessage = null;
      try { p.chat.close(); } catch { /* already closed */ }
    }
    p.chat = null;
  }

  const chatOpen = (p) => !!p.chat && p.chat.readyState === "open";
  const openChats = () => people().filter(chatOpen);

  function broadcast(obj) {
    const payload = JSON.stringify(obj);
    let sent = 0;
    for (const p of openChats()) { p.chat.send(payload); sent++; }
    return sent;
  }

  // Tell others whether you're muted (shown as a crossed-out mic on your tag).
  function sendState(p) {
    const state = JSON.stringify({ t: "state", muted: !!micTrack && !micTrack.enabled });
    if (p) { if (chatOpen(p)) p.chat.send(state); } else broadcast(JSON.parse(state));
  }

  function updateChatInput() {
    const list = people();
    const ready = openChats().length > 0;
    chatInput.disabled = !ready;
    chatSend.disabled = !ready;
    chatInput.placeholder = !ready
      ? "Chat opens when someone is connected"
      : list.length > 1 ? "Message everyone" : `Message ${nameOf(list[0])}`;
    chatTitle.textContent = list.length > 1 ? `Group chat · ${list.length + 1}` : list.length ? `Chat with ${nameOf(list[0])}` : "Chat";
  }

  function timeNow() {
    const d = new Date();
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }

  function addMessage(text, from) {
    const li = document.createElement("li");
    li.className = "msg " + (from ? "theirs" : "mine");
    const who = document.createElement("span");
    who.className = "who";
    if (from) {
      li.style.setProperty("--c", colorOf(from.seat));
      who.append(document.createElement("i"));
    }
    who.append(`${from ? nameOf(from) : myDisplayName()} · ${timeNow()}`);
    const body = document.createElement("span");
    body.className = "text";
    body.textContent = text; // Always text, never HTML.
    li.append(who, body);
    chatLog.append(li);
    chatEmpty.hidden = true;
    chatLog.parentElement.scrollTop = chatLog.parentElement.scrollHeight;
    return li;
  }

  function receiveChat(p, text) {
    hideTyping();
    addMessage(text, p);
    if (chatSheet.hidden) {
      unread += 1;
      chatBadge.textContent = unread > 9 ? "9+" : String(unread);
      chatBadge.hidden = false;
      flashStatus(`${nameOf(p)}: ${text}`, 4000);
      buzz([60, 40, 60]);
    }
  }

  function sendChat(text) {
    const li = addMessage(text, null);
    if (!broadcast({ t: "chat", text })) {
      li.classList.add("failed");
      li.title = "Not sent: nobody connected";
    }
  }

  let typingTimer = null;
  function showTyping(p) {
    typingEl.textContent = `${nameOf(p)} is typing…`;
    typingEl.hidden = false;
    clearTimeout(typingTimer);
    typingTimer = setTimeout(hideTyping, 3000);
  }

  function hideTyping() {
    clearTimeout(typingTimer);
    typingEl.hidden = true;
  }

  function setChatOpen(open) {
    chatSheet.hidden = !open;
    chatBtn.setAttribute("aria-expanded", String(open));
    if (open) {
      unread = 0;
      chatBadge.hidden = true;
      updateChatInput();
      chatLog.parentElement.scrollTop = chatLog.parentElement.scrollHeight;
      if (!chatInput.disabled) chatInput.focus();
    } else {
      chatBtn.focus();
    }
  }

  function resetChat() {
    setChatOpen(false);
    chatLog.replaceChildren();
    chatEmpty.hidden = false;
    unread = 0;
    chatBadge.hidden = true;
  }

  chatBtn.addEventListener("click", () => setChatOpen(chatSheet.hidden));
  $("chatClose").addEventListener("click", () => setChatOpen(false));
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !chatSheet.hidden) setChatOpen(false);
  });
  chatForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const text = chatInput.value.trim().slice(0, MAX_CHAT);
    if (!text) return;
    sendChat(text);
    chatInput.value = "";
    chatInput.focus();
  });
  chatInput.addEventListener("input", () => {
    const now = Date.now();
    if (now - lastTypingSent > 2000) {
      lastTypingSent = now;
      broadcast({ t: "typing" });
    }
  });

  // ---------- Call lifecycle ----------
  async function start(room, withVideo, mode) {
    if (!navigator.mediaDevices || !window.RTCPeerConnection) {
      setStatus("Not supported", "err");
      setHint("This browser can't make calls. Use an up-to-date Chrome, Firefox, Safari or Edge.");
      return;
    }
    if (!window.isSecureContext) {
      setStatus("Needs https", "err");
      return;
    }

    myName = cleanName(nameInput.value);
    try { localStorage.setItem(NAME_KEY, myName); } catch { /* private mode */ }
    joinMode = mode;
    hadCompany = false;
    leaving = false;
    weakHintShown = false;
    ensureAudioCtx(); // inside the tap, so iPhone allows it
    setStatus("Mic check", "wait");
    try {
      micTrack = await getMic();
      watchMic(micTrack);
    } catch {
      setStatus("No mic access", "err");
      return;
    }
    attachAnalyser(me, new MediaStream([micTrack]));

    if (withVideo) {
      try {
        camTrack = await getCamera();
      } catch {
        camTrack = null; // No camera or permission denied: carry on as a voice call.
      }
    }
    await detectCameras();
    await loadOutputs();

    try {
      const res = await fetch("config.json", { cache: "no-store" });
      if (res.ok) {
        const cfg = await res.json();
        iceServers = cfg.iceServers;
        relayAvailable = !!cfg.relay;
      }
    } catch { /* keep default STUN */ }

    roomId = room;
    mySeat = mode === "create" ? 0 : mySeat;
    showCall();
    updateLocalView();
    startTalkWatch();
    setStatus("Tuning in", "wait");
    connectSignaling();
  }

  function leave() {
    clearTimeout(flashTimer);
    flashTimer = null;
    callCodeEl.textContent = "";
    exitEarMode();
    releaseAwake();
    leaving = true;
    signal({ type: "hangup" });
    closeAllPeers();
    stopTalkWatch();
    if (ws) { ws.onclose = null; ws.close(); ws = null; }
    for (const t of [micTrack, camTrack]) if (t) { t.onended = t.onmute = t.onunmute = null; t.stop(); }
    micTrack = camTrack = null;
    if (audioCtx) { audioCtx.close().catch(() => {}); audioCtx = null; }
    roomId = null;
    myId = null;
    updateLocalView();
    setKey(muteBtn, "Mute", "i-mic", false);
    resetSpeaker();
    resetChat();
    showLobby();
  }

  // Network switched (Wi-Fi <-> mobile data) or came back: find new paths now.
  function onNetworkChange() {
    // (The signaling socket reconnects by itself in its onclose handler.)
    for (const p of peers.values()) {
      if (p.pc && p.pc.connectionState !== "new" && p.pc.connectionState !== "closed") p.pc.restartIce();
    }
  }
  window.addEventListener("online", onNetworkChange);
  if (navigator.connection && navigator.connection.addEventListener) {
    navigator.connection.addEventListener("change", onNetworkChange);
  }

  // ---------- Events ----------
  videoCallBtn.addEventListener("click", () => start(newCode(), true, "create"));
  voiceCallBtn.addEventListener("click", () => start(newCode(), false, "create"));

  $("joinForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    // Hidden admin door: a long name and a 6-digit number (spaces ignored).
    // The server checks both; a wrong guess looks like any wrong code.
    const rawName = nameInput.value.trim();
    const rawCode = roomInput.value.replace(/[\s-]/g, "");
    if (/^\d{6}$/.test(rawCode) && rawName.replace(/\s/g, "").length >= 8) {
      const token = await adminLogin(rawName, rawCode);
      if (token) { openAdmin(token); return; }
      // Not the admin: answer exactly like a wrong call code, without
      // starting anything or saving/showing the name that was typed.
      setStatus("Wrong code", "err");
      setHint(`No call found with code ${formatCode(rawCode)}. Check the code and try again.`);
      return;
    }
    if (maintenanceOn) { applyMaintenance(true, lastMaintMessage); return; }
    // Accepts the code in any style (abc 234, ABC-234) or a pasted link.
    let text = roomInput.value.trim();
    try { text = new URL(text).searchParams.get("room") || text; } catch { /* not a link */ }
    const code = cleanCode(text);
    if (CODE_RE.test(code)) {
      setHint("");
      start(code, $("joinCamera").checked, "join");
    } else if (/[01OI]/.test(code)) {
      setStatus("Check the code", "err");
      setHint("Codes never contain 0, O, 1 or I. Check the code and try again.");
    } else {
      setStatus("Check the code", "err");
      setHint("A call code has 6 letters and numbers, like ABC-234.");
    }
  });

  $("copyBtn").addEventListener("click", async () => {
    const text = formatCode(roomId || "");
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const range = document.createRange();
      range.selectNodeContents(callCodeEl);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand("copy");
    }
    setKey($("copyBtn"), "Copied");
    setTimeout(() => setKey($("copyBtn"), "Copy"), 1500);
  });

  muteBtn.addEventListener("click", () => {
    if (!micTrack) return;
    micTrack.enabled = !micTrack.enabled;
    setKey(muteBtn, micTrack.enabled ? "Mute" : "Unmute", micTrack.enabled ? "i-mic" : "i-mic-off", !micTrack.enabled);
    sendState();
  });

  cameraBtn.addEventListener("click", () => setCamera(!camTrack));
  flipBtn.addEventListener("click", flipCamera);
  speakerBtn.addEventListener("click", onSpeaker);
  $("hangupBtn").addEventListener("click", () => {
    buzz([80, 60, 80]); // in the tap itself, so iPhone allows its haptic
    leave();
  });

  // ---------- Admin panel ----------
  // Live view of calls happening right now and four actions: end a call,
  // remove a person, announce to everyone on a call, pause new calls.
  // Nothing is stored, and calls stay end-to-end encrypted: the panel only
  // knows who is in which call, never what they say or show.
  const adminEl = $("admin");
  let adminWs = null;
  let adminToken = null;
  let adminState = null;

  async function adminLogin(name, pin) {
    try {
      const res = await fetch("admin/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, pin }),
        cache: "no-store",
      });
      if (!res.ok) return null;
      const data = await res.json();
      return data && data.ok ? data.token : null;
    } catch { return null; }
  }

  function adminSend(msg) {
    if (adminWs && adminWs.readyState === WebSocket.OPEN) adminWs.send(JSON.stringify({ ...msg, token: adminToken }));
  }

  function openAdmin(token) {
    adminToken = token;
    // Forget the secret name and code: put back the normal saved name.
    nameInput.value = savedName();
    myName = nameInput.value;
    roomInput.value = "";
    lobby.hidden = true;
    callView.hidden = true;
    adminEl.hidden = false;
    setHint("");
    channelEl.textContent = "ADMIN";
    peerNameEl.textContent = "Admin panel";
    setStatus("Connecting", "wait");
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    adminWs = new WebSocket(`${proto}//${location.host}`);
    adminWs.onopen = () => adminSend({ type: "admin-hello" });
    adminWs.onmessage = ({ data }) => {
      let msg;
      try { msg = JSON.parse(data); } catch { return; }
      if (msg.type === "admin-state") { adminState = msg; renderAdmin(); }
      else if (msg.type === "admin-denied") {
        closeAdmin(false);
        setStatus("Admin session ended", "err");
        setHint("Your admin session has ended. Sign in again to continue.", 6000);
      }
    };
    adminWs.onclose = () => { if (adminToken) setStatus("Admin offline · reopen", "err"); };
  }

  function closeAdmin(logout = true) {
    if (logout) adminSend({ type: "admin-logout" });
    adminToken = null;
    if (adminWs) { adminWs.onclose = null; adminWs.close(); adminWs = null; }
    adminState = null;
    adminEl.hidden = true;
    showLobby();
  }

  function fmtAge(ms) {
    const s = Math.floor(ms / 1000);
    if (s < 3600) return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
    const h = Math.floor(s / 3600);
    return h < 48 ? `${h}h ${Math.floor((s % 3600) / 60)}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
  }

  function renderAdmin() {
    const st = adminState;
    if (!st) return;
    $("aCalls").textContent = String(st.calls.length);
    $("aOnline").textContent = String(st.online);
    $("aUptime").textContent = fmtAge(st.uptimeMs);
    $("aRelay").textContent = st.relay ? "On" : "Off";
    $("aBlocked").textContent = st.blocked ? `${st.blocked} blocked for wrong codes` : "";
    renderRelayMeter(st);
    const maint = $("aMaint");
    maint.setAttribute("aria-pressed", String(st.maintenance));
    maint.textContent = st.maintenance ? "Maintenance ON · tap to turn off" : "Turn on maintenance mode";
    const msgBox = $("aMaintMsg");
    if (document.activeElement !== msgBox && st.maintenance) msgBox.value = st.maintenanceMessage || "";
    $("aEndAll").disabled = st.calls.length === 0;
    // The choice only matters when turning maintenance on.
    $("aMaintChoice").hidden = st.maintenance;
    const endNow = !st.maintenance && document.querySelector('input[name="maintMode"]:checked').value === "end";
    $("aMaintNote").textContent = st.maintenance
      ? (st.calls.length ? "Maintenance is on. End the running calls whenever you're ready: End call on a call, or End all calls." : "Maintenance is on: no new calls can start or be joined.")
      : endNow
        ? "Every call ends now and everyone goes to the home page, which shows your message."
        : "No new calls can start or be joined. Running calls keep going until you end them below.";
    setStatus(`${st.calls.length} call${st.calls.length === 1 ? "" : "s"} · ${st.online} online${st.maintenance ? " · maintenance" : ""}`, st.maintenance ? "wait" : "on");
    $("aEmpty").hidden = st.calls.length > 0;
    const list = $("aCallList");
    list.replaceChildren(...st.calls.map((call) => {
      const li = document.createElement("li");
      li.className = "admin-call";
      const top = document.createElement("div");
      top.className = "admin-call-top";
      const code = document.createElement("b");
      code.textContent = formatCode(call.code);
      const meta = document.createElement("span");
      meta.textContent = `${call.people.length} ${call.people.length === 1 ? "person" : "people"} · ${fmtAge(call.ageMs)}`;
      const routes = call.people.map((x) => x.route);
      const route = routes.includes("relay") ? "relay" : routes.includes("direct") ? "direct" : null;
      if (route) {
        const badge = document.createElement("span");
        badge.className = "route " + route;
        badge.textContent = route === "relay" ? "RELAY" : "DIRECT";
        meta.append(badge);
      }
      top.append(code, meta);
      const ppl = document.createElement("div");
      ppl.className = "admin-people";
      for (const person of call.people) {
        const chip = document.createElement("span");
        chip.className = "person";
        chip.style.setProperty("--c", colorOf(person.seat));
        const dot = document.createElement("i");
        const nm = document.createElement("span");
        nm.textContent = person.name || DEFAULT_NAMES[person.seat] || "Guest";
        const kick = document.createElement("button");
        kick.type = "button";
        kick.setAttribute("aria-label", `Remove ${nm.textContent} from the call`);
        kick.innerHTML = '<svg><use href="#i-close"/></svg>';
        const kickKey = "kick:" + person.id;
        if (armed.has(kickKey)) kick.style.background = "var(--red)";
        kick.addEventListener("click", () => {
          if (confirmTap(kickKey)) adminSend({ type: "admin-kick", id: person.id });
        });
        chip.append(dot, nm, kick);
        ppl.append(chip);
      }
      const end = document.createElement("button");
      end.type = "button";
      end.className = "admin-end";
      const endKey = "end:" + call.code;
      end.textContent = armed.has(endKey) ? "Tap again to end" : "End call";
      end.addEventListener("click", () => {
        if (confirmTap(endKey)) adminSend({ type: "admin-end", room: call.code });
      });
      li.append(top, ppl, end);
      return li;
    }));
  }

  function fmtBytes(b) {
    if (b >= 1e9) return (b / 1e9).toFixed(2) + " GB";
    if (b >= 1e6) return (b / 1e6).toFixed(1) + " MB";
    if (b >= 1e3) return Math.round(b / 1e3) + " KB";
    return Math.round(b) + " B";
  }

  function renderRelayMeter(st) {
    const m = st.metered || {};
    const bar = $("rBar");
    const warn = $("rWarn");
    let pct = null;
    if (m.ok && m.quotaGB) pct = Math.min(100, (m.usedGB / m.quotaGB) * 100);
    bar.style.width = pct == null ? "0" : pct.toFixed(1) + "%";
    bar.className = pct >= 90 ? "red" : pct >= 70 ? "amber" : "";
    if (!m.configured) {
      $("rMain").textContent = "Monthly total: not connected";
    } else if (m.ok) {
      $("rMain").textContent = `${fmtBytes(m.usedGB * 1e9)} used` + (m.quotaGB ? ` of ${fmtBytes(m.quotaGB * 1e9)} (${pct.toFixed(0)}%)` : "");
    } else {
      $("rMain").textContent = "Monthly total: couldn't read";
    }
    const live = st.relayNow || { people: 0, bytesPerMin: 0 };
    const lines = [
      live.people
        ? `Right now: ${live.people} ${live.people === 1 ? "person" : "people"} through the relay · ${fmtBytes(live.bytesPerMin)}/min`
        : "Right now: nobody is using the relay",
      `Since the server started: ${fmtBytes(st.relaySinceStart || 0)}`,
    ];
    if (m.configured && m.ok && m.ageMs != null) lines.push(`Metered figure from ${Math.max(0, Math.round(m.ageMs / 60000))} min ago`);
    if (!m.configured) lines.push("Add METERED_APP and METERED_SECRET_KEY in Render to see this billing cycle's total.");
    else if (!m.ok && m.error) lines.push(m.error);
    $("rLive").textContent = lines.join("\n");
    warn.hidden = !(pct >= 70);
    warn.classList.toggle("red", pct >= 90);
    warn.textContent = pct >= 90
      ? "Almost out of relay data: calls that need the relay may stop connecting. Consider voice-only calls or maintenance mode."
      : "Over 70% of relay data used this cycle.";
  }

  // Destructive buttons need a second tap within 3 s (no pop-up dialogs).
  // The "armed" state is kept by action, so the panel's 2-second refresh
  // doesn't reset it between the two taps.
  const armed = new Map(); // action key -> timer
  function confirmTap(key) {
    if (armed.has(key)) {
      clearTimeout(armed.get(key));
      armed.delete(key);
      renderAdmin();
      return true;
    }
    armed.set(key, setTimeout(() => { armed.delete(key); renderAdmin(); renderEndAll(); }, 3000));
    renderAdmin();
    renderEndAll();
    return false;
  }
  function renderEndAll() {
    $("aEndAll").textContent = armed.has("end-all") ? "Tap again to end every call" : "End all calls";
  }

  $("aAnnounce").addEventListener("submit", (e) => {
    e.preventDefault();
    const text = $("aText").value.trim();
    if (!text) return;
    adminSend({ type: "admin-announce", text });
    $("aText").value = "";
    flashStatus("Announcement sent", 2500);
  });
  for (const r of document.querySelectorAll('input[name="maintMode"]')) r.addEventListener("change", renderAdmin);
  $("aMaint").addEventListener("click", () => {
    const turningOn = !(adminState && adminState.maintenance);
    const endCalls = turningOn && document.querySelector('input[name="maintMode"]:checked').value === "end";
    // Ending every call needs a second tap, like the other destructive buttons.
    if (endCalls && adminState && adminState.calls.length && !confirmTap("maint-end")) {
      $("aMaint").textContent = "Tap again: end all calls + maintenance";
      return;
    }
    adminSend({ type: "admin-maintenance", on: turningOn, endCalls, message: $("aMaintMsg").value.trim() });
  });
  $("aEndAll").addEventListener("click", () => {
    if (confirmTap("end-all")) { renderEndAll(); adminSend({ type: "admin-end-all" }); }
  });
  $("aExit").addEventListener("click", () => closeAdmin(true));
  $("rRefresh").addEventListener("click", () => {
    adminSend({ type: "admin-refresh-usage" });
    flashStatus("Refreshing relay data", 2000);
  });

  // ---------- Haptics ----------
  // Android: navigator.vibrate. iPhone Safari has no vibrate(), but toggling
  // a hidden <input type=checkbox switch> gives a haptic tap (iOS 18+), and
  // only during a touch, so remote events can't vibrate an iPhone.
  const hapticLabel = $("hapticLabel");
  function buzz(pattern) {
    try {
      if (navigator.vibrate) { navigator.vibrate(pattern); return; }
      hapticLabel.click();
    } catch { /* no haptics on this device */ }
  }

  // ---------- Keep the screen awake during a call ----------
  let wakeLock = null;
  async function keepAwake() {
    if (!("wakeLock" in navigator) || wakeLock) return;
    try {
      wakeLock = await navigator.wakeLock.request("screen");
      wakeLock.addEventListener("release", () => { wakeLock = null; });
    } catch { wakeLock = null; }
  }
  function releaseAwake() {
    if (wakeLock) wakeLock.release().catch(() => {});
    wakeLock = null;
  }

  // ---------- Ear mode ----------
  // A browser can't use the proximity sensor, so this does the same job by
  // hand: an all-black screen that ignores touches (your cheek), unlocked
  // only by a deliberate swipe up.
  const earMode = $("earMode");
  const earHint = earMode.querySelector(".ear-hint");
  let earStartY = null;
  let earTick = null;
  function enterEarMode() {
    earMode.hidden = false;
    $("earTimer").textContent = timerEl.textContent;
    earTick = setInterval(() => { $("earTimer").textContent = timerEl.textContent; }, 1000);
    keepAwake();
    buzz(30);
  }
  function exitEarMode() {
    earMode.hidden = true;
    clearInterval(earTick);
    earStartY = null;
    earHint.style.transform = "";
  }
  $("earBtn").addEventListener("click", enterEarMode);
  earMode.addEventListener("pointerdown", (e) => { earStartY = e.clientY; e.preventDefault(); });
  earMode.addEventListener("pointermove", (e) => {
    if (earStartY == null) return;
    const dy = Math.max(0, earStartY - e.clientY);
    earHint.style.transform = `translateY(${-Math.min(dy, 160) / 2}px)`;
    if (dy > 160) { exitEarMode(); buzz(30); }
  });
  for (const ev of ["pointerup", "pointercancel"]) {
    earMode.addEventListener(ev, () => { earStartY = null; earHint.style.transform = ""; });
  }
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !earMode.hidden) exitEarMode(); });

  // ---------- Sound unlock ----------
  // iPhones may block or pause sound until the person touches the page:
  // any tap anywhere turns everyone's sound on.
  function checkPlayback() {
    playBtn.hidden = !people().some((p) => p.audioEl.srcObject && p.audioEl.paused);
  }
  function unlockAudio() {
    if (audioCtx && audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
    for (const p of peers.values()) {
      if (p.audioEl.srcObject && p.audioEl.paused) p.audioEl.play().then(checkPlayback).catch(() => {});
    }
  }
  playBtn.addEventListener("click", unlockAudio);
  document.addEventListener("pointerdown", unlockAudio, true);
  // Coming back to the page (after locking the phone or switching apps):
  // resume sound, keep the screen awake and make sure the mic still works.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible" || !peers.size) return;
    unlockAudio();
    if (anyConnected()) keepAwake();
    if (micTrack && (micTrack.readyState === "ended" || micTrack.muted)) recoverMic("back to page");
  });

  // ---------- Maintenance mode (home page) ----------
  let maintenanceOn = false;
  let lastMaintMessage = "";
  function applyMaintenance(on, message) {
    maintenanceOn = on;
    lastMaintMessage = message || "";
    // Join stays usable: it's also the admin door (needed to turn this off).
    for (const b of [videoCallBtn, voiceCallBtn]) b.disabled = on;
    if (lobby.hidden) return;
    if (on) {
      channelEl.textContent = "CH --";
      peerNameEl.textContent = "Maintenance";
      setStatus("Calls are paused", "wait");
      setHint(`We're doing some maintenance, so calls are paused for now.${message ? " " + message : " Please try again a bit later."}`);
    } else {
      setLobbyMode();
      setHint("");
    }
  }
  async function checkStatus() {
    if (lobby.hidden) return;
    try {
      const res = await fetch("status.json", { cache: "no-store" });
      if (!res.ok) return;
      const st = await res.json();
      if (st.maintenance !== maintenanceOn || st.maintenance) applyMaintenance(!!st.maintenance, st.message || "");
    } catch { /* offline: leave as is */ }
  }
  checkStatus();
  setInterval(checkStatus, 20000);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") checkStatus(); });

  // Old links (?room=...) no longer join anything: keep the address clean.
  if (location.search) history.replaceState(null, "", location.pathname);
  setLobbyMode();
})();
