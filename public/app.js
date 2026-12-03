// Connect T-2: 1:1 peer-to-peer voice and video calls over WebRTC.
//
// Negotiation: "perfect negotiation". The first peer in the room (impolite)
// creates one audio and one video transceiver up front; the second peer
// attaches its tracks to the transceivers that offer created. Camera on/off
// only swaps the sender's track with replaceTrack(), so it never renegotiates.
//
// Names: whoever starts the call is Cookie, whoever joins is Biscuit.
(() => {
  "use strict";

  const CALLER = "Cookie";
  const JOINER = "Biscuit";
  const CONNECT_TIMEOUT_MS = 20000;

  const $ = (id) => document.getElementById(id);
  const lobby = $("lobby");
  const callView = $("call");
  const statusEl = $("status");
  const timerEl = $("timer");
  const peerNameEl = $("peerName");
  const channelEl = $("channel");
  const led = $("led");
  const hint = $("hint");
  const placeholder = $("placeholder");
  const liveTag = $("liveTag");
  const share = $("share");
  const callCodeEl = $("callCode");
  const muteBtn = $("muteBtn");
  const cameraBtn = $("cameraBtn");
  const flipBtn = $("flipBtn");
  const speakerBtn = $("speakerBtn");
  const videoCallBtn = $("videoCallBtn");
  const voiceCallBtn = $("voiceCallBtn");
  const roomInput = $("roomInput");
  const playBtn = $("playBtn");
  const remoteAudio = $("remoteAudio");
  const remoteVideo = $("remoteVideo");
  const localVideo = $("localVideo");

  let ws = null;
  let pc = null;
  let micTrack = null;
  let camTrack = null;
  let facingMode = "user";
  let hasMultipleCameras = false;
  let polite = false;
  let makingOffer = false;
  let ignoreOffer = false;
  let tracksAttached = false;
  let remoteVideoOn = false;
  let roomId = null;
  let myName = CALLER;
  let iceServers = [{ urls: "stun:stun.l.google.com:19302" }];
  let relayAvailable = false;
  let timerId = null;
  let connectTimer = null;
  let callStart = 0;
  let leaving = false;
  let joinMode = "create"; // how the next signaling connect joins: create | join | rejoin
  let soundOn = true;
  let outputs = [];
  let outputIndex = 0;
  let hintTimer = null;

  const meterBars = Array.from(document.querySelectorAll("#meter i"));
  const routeEl = $("route");
  let statsTimer = null;
  let restartTimer = null;

  const remoteAudioStream = new MediaStream();
  const remoteVideoStream = new MediaStream();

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

  const peerName = () => (myName === CALLER ? JOINER : CALLER);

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

  function channelFor(id) {
    let h = 0;
    for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    return String((h % 99) + 1).padStart(2, "0");
  }

  function showCall() {
    lobby.hidden = true;
    callView.hidden = false;
    channelEl.textContent = channelFor(roomId);
    peerNameEl.textContent = peerName();
    callCodeEl.textContent = formatCode(roomId);
  }

  function setLobbyMode() {
    channelEl.textContent = "--";
    peerNameEl.textContent = "READY";
    setStatus("Pick a call");
  }

  function showLobby() {
    callView.hidden = true;
    lobby.hidden = false;
    setHint("");
    setLobbyMode();
  }

  function updateRemoteView() {
    const connected = pc && pc.connectionState === "connected";
    const showVideo = connected && remoteVideoOn;
    remoteVideo.hidden = !showVideo;
    liveTag.hidden = !showVideo;
    placeholder.hidden = showVideo;
    placeholder.classList.toggle("talking", !!connected && !showVideo);
    if (showVideo) remoteVideo.play().catch(() => {});
  }

  function updateLocalView() {
    localVideo.hidden = !camTrack;
    localVideo.srcObject = camTrack ? new MediaStream([camTrack]) : null;
    localVideo.classList.toggle("mirror", facingMode === "user");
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
    return code.length > 3 ? code.slice(0, 3) + "-" + code.slice(3) : code;
  }

  function waitingForPeer() {
    share.hidden = myName !== CALLER;
    setStatus(`Waiting for ${peerName()}`, "wait");
    setHint(myName === CALLER ? "" : `${peerName()} isn't here yet. Keep this page open.`);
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

  function transceiverOf(kind) {
    if (!pc) return null;
    return pc.getTransceivers().find(
      (t) => t.receiver && t.receiver.track && t.receiver.track.kind === kind
    ) || null;
  }

  async function sendVideoTrack(track) {
    const t = transceiverOf("video");
    if (t && tracksAttached) await t.sender.replaceTrack(track);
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
    await sendVideoTrack(camTrack);
    announceVideo();
    updateLocalView();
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
    await sendVideoTrack(camTrack);
    announceVideo();
    updateLocalView();
  }

  // ---------- Signal meter ----------
  // Reads the active connection from getStats(): DIRECT (peer to peer) or
  // RELAY (through TURN), plus round-trip time for the signal bars.
  function setMeter(bars, route) {
    meterBars.forEach((b, i) => b.classList.toggle("on", i < bars));
    routeEl.textContent = route;
  }

  async function pollStats() {
    if (!pc) return;
    let stats;
    try { stats = await pc.getStats(); } catch { return; }
    let pair = null;
    stats.forEach((r) => {
      if (r.type === "transport" && r.selectedCandidatePairId) pair = stats.get(r.selectedCandidatePairId);
    });
    if (!pair) {
      stats.forEach((r) => {
        if (r.type === "candidate-pair" && r.nominated && r.state === "succeeded") pair = r;
      });
    }
    if (!pair) return;
    const local = stats.get(pair.localCandidateId);
    const remote = stats.get(pair.remoteCandidateId);
    const relayed = (local && local.candidateType === "relay") || (remote && remote.candidateType === "relay");
    const rtt = pair.currentRoundTripTime;
    let loss = 0;
    stats.forEach((r) => {
      if (r.type === "remote-inbound-rtp" && r.kind === "audio" && r.fractionLost != null) loss = r.fractionLost;
    });
    const bars = voiceOnly ? 1 : rtt == null ? 3 : rtt < 0.15 ? 4 : rtt < 0.3 ? 3 : rtt < 0.6 ? 2 : 1;
    setMeter(bars, (relayed ? "RELAY" : "DIRECT") + (rtt == null ? "" : ` ${Math.round(rtt * 1000)}MS`));
    adaptQuality({ avail: pair.availableOutgoingBitrate, rtt, loss, relayed });

    let audioIn = null, audioOut = null, lostIn = 0;
    stats.forEach((r) => {
      if (r.type === "inbound-rtp" && r.kind === "audio") { audioIn = r.packetsReceived; lostIn = r.packetsLost || 0; }
      if (r.type === "outbound-rtp" && r.kind === "audio") audioOut = r.packetsSent;
    });
    soundWatchdog(audioIn, audioOut);
    if (diagOn) {
      const inRate = diag.lastIn != null && audioIn != null ? Math.round((audioIn - diag.lastIn) / 2) : "–";
      const outRate = diag.lastOut != null && audioOut != null ? Math.round((audioOut - diag.lastOut) / 2) : "–";
      const lossPct = audioIn ? ((lostIn / (audioIn + lostIn)) * 100).toFixed(1) : "0";
      const proto = local ? (local.candidateType + "/" + (local.relayProtocol || local.protocol || "?")) : "?";
      setHint(
        `Voice out ${outRate}/s · in ${inRate}/s · lost ${lossPct}%\n` +
        `Mic ${micTrack ? (micTrack.readyState === "live" ? (micTrack.muted ? "interrupted" : micTrack.enabled ? "on" : "muted") : "ended") : "none"}` +
        ` · speaker ${remoteAudio.paused ? "PAUSED (tap)" : remoteAudio.muted ? "off" : "playing"}` +
        ` · ${proto} · ${rtt == null ? "?" : Math.round(rtt * 1000) + "ms"}`
      );
    }
    diag.lastIn = audioIn;
    diag.lastOut = audioOut;
  }

  // ---------- Diagnostics (tap the LCD) ----------
  let diagOn = false;
  const diag = { lastIn: null, lastOut: null };
  document.querySelector(".lcd").addEventListener("click", () => {
    if (!pc) return;
    diagOn = !diagOn;
    setHint(diagOn ? "Reading call details…" : "");
  });

  // ---------- Sound watchdog ----------
  // Voice can stop while the call still says "connected": a phone's mic
  // gets interrupted (screen lock, another app, headphones), or the path
  // stalls. Each side checks voice is arriving; if not, it asks the other
  // side to restart its mic, and repairs the connection if voice has
  // stopped both ways.
  let stallIn = 0, stallOut = 0, lastWatchIn = null, lastWatchOut = null, lastRepair = 0, soundAlert = false;

  function soundWatchdog(audioIn, audioOut) {
    if (!pc || pc.connectionState !== "connected") { lastWatchIn = lastWatchOut = null; return; }
    stallIn = lastWatchIn != null && audioIn != null && audioIn <= lastWatchIn ? stallIn + 1 : 0;
    stallOut = lastWatchOut != null && audioOut != null && audioOut <= lastWatchOut ? stallOut + 1 : 0;
    lastWatchIn = audioIn;
    lastWatchOut = audioOut;

    if (stallOut >= 2 && micTrack && micTrack.enabled) recoverMic("not sending");

    if (stallIn >= 2) {
      if (!soundAlert) {
        soundAlert = true;
        setStatus(`No sound from ${peerName()}`, "wait");
      }
      if (chatReady() && stallIn % 2 === 0) chatChannel.send(JSON.stringify({ t: "nosound" }));
      if (stallOut >= 2 && Date.now() - lastRepair > 10000) {
        lastRepair = Date.now();
        pc.restartIce();
      }
    } else if (soundAlert) {
      soundAlert = false;
      setStatus(voiceOnly ? "Voice only · weak net" : "On air", voiceOnly ? "wait" : "on");
    }
  }

  function resetWatchdog() {
    stallIn = stallOut = 0;
    lastWatchIn = lastWatchOut = null;
    soundAlert = false;
    diagOn = false;
    diag.lastIn = diag.lastOut = null;
  }

  // ---------- Microphone guard ----------
  async function getMic() {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    return stream.getAudioTracks()[0];
  }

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
      const sender = senderOf("audio");
      if (sender && tracksAttached) await sender.replaceTrack(fresh);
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

  // ---------- Voice-first quality ----------
  // Voice always wins: audio is sent at high network priority, video is
  // capped to fit the connection, and on a weak connection video pauses
  // by itself ("voice only") until the connection has been good for ~10 s.
  const VIDEO_MAX_BPS = 1_500_000;
  const VIDEO_RELAY_BPS = 350_000; // saves relay quota; plenty for the porthole
  const VIDEO_MIN_BPS = 150_000;
  let voiceOnly = false;
  let poorCount = 0;
  let goodCount = 0;
  let lastVideoCap = 0;
  let resumeAfter = 5;      // good polls (x2 s) needed before video resumes
  let resumedAt = 0;

  function senderOf(kind) {
    const t = transceiverOf(kind);
    return t ? t.sender : null;
  }

  // setParameters() rejects if another change lands between its
  // getParameters() and setParameters(), so changes run one at a time.
  let senderQueue = Promise.resolve();
  function updateSender(sender, change) {
    if (!sender) return senderQueue;
    senderQueue = senderQueue.then(async () => {
      try {
        const params = sender.getParameters();
        if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
        change(params.encodings[0], params);
        await sender.setParameters(params);
      } catch { /* not supported in this browser, or not negotiated yet */ }
    });
    return senderQueue;
  }

  function prioritiseVoice() {
    updateSender(senderOf("audio"), (enc) => {
      enc.priority = "high";
      enc.networkPriority = "high";
      enc.maxBitrate = 64000;
    });
    updateSender(senderOf("video"), (enc) => {
      enc.priority = "low";
      enc.networkPriority = "low";
    });
  }

  function videoSending() {
    return !!camTrack && !voiceOnly;
  }

  function announceVideo() {
    signal({ type: "video", on: videoSending() });
  }

  function setVoiceOnly(on) {
    if (voiceOnly === on) return;
    voiceOnly = on;
    if (on) {
      // Fell back again soon after resuming: wait longer next time (max ~60 s).
      resumeAfter = Date.now() - resumedAt < 30000 ? Math.min(resumeAfter * 2, 30) : 5;
    } else {
      resumedAt = Date.now();
    }
    updateSender(senderOf("video"), (enc) => { enc.active = !on; });
    announceVideo();
    if (pc && pc.connectionState === "connected") {
      setStatus(on ? "Voice only · weak net" : "On air", on ? "wait" : "on");
    }
    if (on && camTrack) setHint("Weak connection: video paused to keep your voice clear. It comes back by itself.", 5000);
  }

  function adaptQuality({ avail, rtt, loss, relayed }) {
    // Cap video to what the connection can carry, leaving room for voice.
    let cap = relayed ? VIDEO_RELAY_BPS : VIDEO_MAX_BPS;
    if (avail) cap = Math.min(cap, Math.max(VIDEO_MIN_BPS, avail * 0.8 - 64000));
    if (Math.abs(cap - lastVideoCap) / (lastVideoCap || 1) > 0.15) {
      lastVideoCap = cap;
      updateSender(senderOf("video"), (enc) => { enc.maxBitrate = Math.round(cap); enc.active = !voiceOnly; });
    }

    const poor = (avail != null && avail < 200000) || loss > 0.1 || (rtt != null && rtt > 0.8);
    // While video is paused the browser only measures enough bandwidth for
    // voice, so recovery is judged on loss and delay, not on bandwidth.
    const good = voiceOnly
      ? loss < 0.02 && (rtt == null || rtt < 0.4)
      : (avail == null || avail > 450000) && loss < 0.03 && (rtt == null || rtt < 0.5);
    poorCount = poor ? poorCount + 1 : 0;
    goodCount = good ? goodCount + 1 : 0;
    if (!voiceOnly && poorCount >= 2) setVoiceOnly(true);                 // ~4 s of bad
    else if (voiceOnly && goodCount >= resumeAfter) setVoiceOnly(false);  // ~10 s+ of good
  }

  function resetQuality() {
    if (voiceOnly) updateSender(senderOf("video"), (enc) => { enc.active = true; });
    voiceOnly = false;
    poorCount = goodCount = 0;
    lastVideoCap = 0;
    resumeAfter = 5;
    resumedAt = 0;
  }

  function startStats() {
    clearInterval(statsTimer);
    pollStats();
    statsTimer = setInterval(pollStats, 2000);
  }

  function stopStats() {
    clearInterval(statsTimer);
    statsTimer = null;
    resetQuality();
    setMeter(0, "P2P ENC");
  }

  // ---------- Speaker ----------
  // Where the browser lets a page pick the audio output (Chrome, Edge,
  // Firefox on desktop and some Android phones), SPEAKER cycles through the
  // outputs. Elsewhere (iPhone) the system picks the output, so SPEAKER
  // turns the other person's sound on and off.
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

  async function onSpeaker() {
    if (outputs.length > 1) {
      outputIndex = (outputIndex + 1) % outputs.length;
      const out = outputs[outputIndex];
      try {
        await remoteAudio.setSinkId(out.deviceId);
        setHint(`Sound now plays on: ${out.label || "output " + (outputIndex + 1)}`, 3000);
      } catch {
        setHint("Couldn't switch the sound output.", 3000);
      }
      return;
    }
    soundOn = !soundOn;
    remoteAudio.muted = !soundOn;
    setKey(speakerBtn, soundOn ? "Speaker" : "Sound off", soundOn ? "i-speaker" : "i-speaker-off", !soundOn);
  }

  function resetSpeaker() {
    soundOn = true;
    remoteAudio.muted = false;
    setKey(speakerBtn, "Speaker", "i-speaker", false);
  }

  // ---------- Signaling ----------
  function signal(msg) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }

  function connectSignaling() {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    ws = new WebSocket(`${proto}//${location.host}`);

    ws.onopen = () => signal({ type: "join", room: roomId, mode: joinMode });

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
      // Only show the problem if the call itself isn't up: media is P2P and
      // keeps flowing even while the signaling socket reconnects.
      if (!pc || pc.connectionState !== "connected") {
        setStatus("No signal · retrying", "err");
      }
      setTimeout(() => { if (!leaving) connectSignaling(); }, 2000);
    };
  }

  async function handleSignal(msg) {
    switch (msg.type) {
      case "joined":
        joinMode = "rejoin";
        closePeerConnection();
        polite = msg.polite;
        if (msg.peers > 0) {
          share.hidden = true;
          setStatus(`Calling ${peerName()}`, "wait");
          createPeerConnection();
        } else {
          waitingForPeer();
        }
        break;
      case "peer-joined":
        closePeerConnection();
        polite = false;
        share.hidden = true;
        setStatus(`Calling ${peerName()}`, "wait");
        createPeerConnection();
        break;
      case "description":
        await onDescription(msg.description);
        break;
      case "candidate":
        await onCandidate(msg.candidate);
        break;
      case "video":
        remoteVideoOn = !!msg.on;
        updateRemoteView();
        break;
      case "peer-left":
      case "hangup":
        if (pc) buzz([200, 100, 200]); // once, even if both messages arrive
        exitEarMode();
        closePeerConnection();
        waitingForPeer();
        setStatus(`${peerName()} left`, "wait");
        break;
      case "room-full":
        leave();
        setStatus("Channel busy", "err");
        setHint("This call already has two people in it.");
        break;
      case "no-room": {
        const code = roomId;
        leave();
        setStatus("Wrong code", "err");
        setHint(`No call found with code ${formatCode(code)}. Check the code with ${CALLER} and try again.`);
        roomInput.value = formatCode(code);
        roomInput.focus();
        break;
      }
      case "too-many":
        leave();
        setStatus("Too many tries", "err");
        setHint("Too many wrong codes. Wait 10 minutes and try again.");
        break;
      case "code-taken":
        // Someone already uses this code (very rare): pick another one.
        roomId = newCode();
        showCall();
        signal({ type: "join", room: roomId, mode: "create" });
        break;
    }
  }

  // ---------- WebRTC ----------
  function createPeerConnection() {
    if (pc) return pc;
    pc = new RTCPeerConnection({ iceServers });
    makingOffer = false;
    ignoreOffer = false;
    tracksAttached = false;
    setHint("");

    if (!polite) {
      pc.addTransceiver(micTrack, { direction: "sendrecv" });
      pc.addTransceiver(camTrack || "video", { direction: "sendrecv" });
      openChatChannel();
      tracksAttached = true;
    }

    clearTimeout(connectTimer);
    connectTimer = setTimeout(() => {
      if (pc && pc.connectionState !== "connected") {
        setStatus("Can't connect", "err");
        setHint(relayAvailable
          ? "Still trying to connect. One of the networks may block calls entirely (some " +
            "workplaces do). Try switching that phone between Wi-Fi and mobile data."
          : "The two devices can't reach each other directly, which is common on mobile data " +
            "and office Wi-Fi. The site needs a TURN relay to fix this (see README).");
      }
    }, CONNECT_TIMEOUT_MS);

    pc.onnegotiationneeded = async () => {
      try {
        makingOffer = true;
        await pc.setLocalDescription();
        signal({ type: "description", description: pc.localDescription });
      } catch (err) {
        console.error(err);
      } finally {
        makingOffer = false;
      }
    };

    pc.onicecandidate = ({ candidate }) => {
      if (candidate) signal({ type: "candidate", candidate });
    };

    pc.ontrack = ({ track }) => {
      const isAudio = track.kind === "audio";
      const stream = isAudio ? remoteAudioStream : remoteVideoStream;
      const el = isAudio ? remoteAudio : remoteVideo;
      for (const old of stream.getTracks()) stream.removeTrack(old);
      stream.addTrack(track);
      if (el.srcObject !== stream) el.srcObject = stream;
      if (isAudio) {
        remoteAudio.play().catch(() => {
          playBtn.hidden = false;
          setHint(`Tap anywhere to hear ${peerName()}`, 6000);
        });
      } else {
        updateRemoteView();
      }
    };

    pc.onconnectionstatechange = () => {
      if (!pc) return;
      switch (pc.connectionState) {
        case "connected":
          clearTimeout(connectTimer);
          setStatus(voiceOnly ? "Voice only · weak net" : "On air", voiceOnly ? "wait" : "on");
          clearTimeout(restartTimer);
          if (!callStart) buzz(40);
          keepAwake();
          prioritiseVoice();
          startStats();
          setHint("");
          startTimer();
          announceVideo();
          break;
        case "disconnected":
          setStatus("Weak signal · reconnecting", "wait");
          // Don't wait for "failed" (can take 30 s): nudge a new path quickly.
          clearTimeout(restartTimer);
          restartTimer = setTimeout(() => {
            if (pc && pc.connectionState === "disconnected") pc.restartIce();
          }, 5000);
          break;
        case "failed":
          setStatus("Lost · retrying", "err");
          pc.restartIce();
          break;
      }
      updateRemoteView();
    };

    return pc;
  }

  async function attachTracksToOffer() {
    if (tracksAttached) return;
    for (const t of pc.getTransceivers()) {
      const kind = t.receiver.track.kind;
      if (kind === "audio") await t.sender.replaceTrack(micTrack);
      if (kind === "video") await t.sender.replaceTrack(camTrack);
      t.direction = "sendrecv";
    }
    openChatChannel();
    tracksAttached = true;
  }

  async function onDescription(description) {
    createPeerConnection();
    const offerCollision =
      description.type === "offer" &&
      (makingOffer || pc.signalingState !== "stable");
    ignoreOffer = !polite && offerCollision;
    if (ignoreOffer) return;

    await pc.setRemoteDescription(description);
    if (description.type === "offer") {
      await attachTracksToOffer();
      await pc.setLocalDescription();
      signal({ type: "description", description: pc.localDescription });
    }
  }

  async function onCandidate(candidate) {
    if (!pc) return;
    try {
      await pc.addIceCandidate(candidate);
    } catch (err) {
      if (!ignoreOffer) console.error(err);
    }
  }

  function closePeerConnection() {
    clearTimeout(connectTimer);
    resetWatchdog();
    clearTimeout(restartTimer);
    stopStats();
    closeChatChannel();
    if (pc) {
      pc.ontrack = pc.onicecandidate = pc.onnegotiationneeded = pc.onconnectionstatechange = null;
      pc.close();
      pc = null;
    }
    for (const s of [remoteAudioStream, remoteVideoStream]) {
      for (const t of s.getTracks()) s.removeTrack(t);
    }
    remoteVideoOn = false;
    playBtn.hidden = true;
    stopTimer();
    updateRemoteView();
  }

  // ---------- Chat ----------
  // Messages travel over an RTCDataChannel: peer to peer, DTLS-encrypted,
  // never through the server. Both sides create the same pre-negotiated
  // channel (id 0), so it needs no extra negotiation. Nothing is stored.
  const chatBtn = $("chatBtn");
  const chatBadge = $("chatBadge");
  const chatSheet = $("chatSheet");
  const chatLog = $("chatLog");
  const chatEmpty = $("chatEmpty");
  const chatForm = $("chatForm");
  const chatInput = $("chatInput");
  const chatSend = $("chatSend");
  const typingEl = $("typing");
  const MAX_CHAT = 1000;
  let chatChannel = null;
  let unread = 0;
  let typingTimer = null;
  let lastTypingSent = 0;

  function openChatChannel() {
    if (chatChannel || !pc) return;
    const ch = pc.createDataChannel("chat", { negotiated: true, id: 0 });
    chatChannel = ch;
    ch.onopen = updateChatInput;
    ch.onclose = updateChatInput;
    ch.onmessage = ({ data }) => {
      let msg;
      try { msg = JSON.parse(data); } catch { return; }
      if (msg.t === "chat" && typeof msg.text === "string") {
        receiveChat(msg.text.slice(0, MAX_CHAT));
      } else if (msg.t === "typing") {
        showTyping();
      } else if (msg.t === "nosound") {
        if (micTrack && !micTrack.enabled) {
          flashStatus(`${peerName()} can't hear you: you're muted`, 4000);
        } else {
          flashStatus(`${peerName()} can't hear you · fixing`, 3000);
          recoverMic("peer can't hear");
        }
      }
    };
  }

  function closeChatChannel() {
    if (chatChannel) {
      chatChannel.onopen = chatChannel.onclose = chatChannel.onmessage = null;
      try { chatChannel.close(); } catch { /* already closed */ }
    }
    chatChannel = null;
    hideTyping();
    updateChatInput();
  }

  function chatReady() {
    return !!chatChannel && chatChannel.readyState === "open";
  }

  function updateChatInput() {
    const ready = chatReady();
    chatInput.disabled = !ready;
    chatSend.disabled = !ready;
    chatInput.placeholder = ready ? `Message ${peerName()}` : `Chat opens when ${peerName()} is connected`;
  }

  function timeNow() {
    const d = new Date();
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }

  function addMessage(text, mine) {
    const li = document.createElement("li");
    li.className = "msg " + (mine ? "mine" : "theirs");
    const who = document.createElement("span");
    who.className = "who";
    who.textContent = `${mine ? myName : peerName()} · ${timeNow()}`;
    const body = document.createElement("span");
    body.className = "text";
    body.textContent = text; // Always text, never HTML.
    li.append(who, body);
    chatLog.append(li);
    chatEmpty.hidden = true;
    chatLog.parentElement.scrollTop = chatLog.parentElement.scrollHeight;
    return li;
  }

  function receiveChat(text) {
    hideTyping();
    addMessage(text, false);
    if (chatSheet.hidden) {
      unread += 1;
      chatBadge.textContent = unread > 9 ? "9+" : String(unread);
      chatBadge.hidden = false;
      flashStatus(`${peerName()}: ${text}`, 4000);
      buzz([60, 40, 60]);
    }
  }

  function sendChat(text) {
    const payload = JSON.stringify({ t: "chat", text });
    const li = addMessage(text, true);
    if (chatReady()) {
      chatChannel.send(payload);
    } else {
      li.classList.add("failed");
      li.title = "Not sent: not connected";
    }
  }

  function showTyping() {
    typingEl.textContent = `${peerName()} is typing…`;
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
      $("chatPeer").textContent = peerName();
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
    if (chatReady() && now - lastTypingSent > 2000) {
      lastTypingSent = now;
      chatChannel.send(JSON.stringify({ t: "typing" }));
    }
  });

  // ---------- Call lifecycle ----------
  async function start(room, withVideo, name, mode) {
    if (!navigator.mediaDevices || !window.RTCPeerConnection) {
      setStatus("Not supported", "err");
      setHint("This browser can't make calls. Use an up-to-date Chrome, Firefox, Safari or Edge.");
      return;
    }
    if (!window.isSecureContext) {
      setStatus("Needs https", "err");
      return;
    }

    roomId = room;
    myName = name;
    joinMode = mode;
    leaving = false;
    setStatus("Mic check", "wait");
    try {
      micTrack = await getMic();
      watchMic(micTrack);
    } catch {
      setStatus("No mic access", "err");
      return;
    }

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

    showCall();
    updateLocalView();
    setStatus("Tuning in", "wait");
    connectSignaling();
  }

  function leave() {
    exitEarMode();
    releaseAwake();
    leaving = true;
    signal({ type: "hangup" });
    closePeerConnection();
    if (ws) { ws.onclose = null; ws.close(); ws = null; }
    for (const t of [micTrack, camTrack]) if (t) { t.onended = t.onmute = t.onunmute = null; t.stop(); }
    micTrack = camTrack = null;
    updateLocalView();
    setKey(muteBtn, "Mute", "i-mic", false);
    resetSpeaker();
    resetChat();
    showLobby();
  }

  // Network switched (Wi-Fi <-> mobile data) or came back: find a new path now.
  function onNetworkChange() {
    // (The signaling socket reconnects by itself in its onclose handler.)
    if (pc && pc.connectionState !== "new" && pc.connectionState !== "closed") pc.restartIce();
  }
  window.addEventListener("online", onNetworkChange);
  if (navigator.connection && navigator.connection.addEventListener) {
    navigator.connection.addEventListener("change", onNetworkChange);
  }

  // ---------- Events ----------
  videoCallBtn.addEventListener("click", () => start(newCode(), true, CALLER, "create"));
  voiceCallBtn.addEventListener("click", () => start(newCode(), false, CALLER, "create"));

  $("joinForm").addEventListener("submit", (e) => {
    e.preventDefault();
    // Accepts the code in any style (abc 234, ABC-234) or a pasted link.
    let text = roomInput.value.trim();
    try { text = new URL(text).searchParams.get("room") || text; } catch { /* not a link */ }
    const code = cleanCode(text);
    if (CODE_RE.test(code)) {
      setHint("");
      start(code, $("joinCamera").checked, JOINER, "join");
    } else if (/[01OI]/.test(code)) {
      setStatus("Check the code", "err");
      setHint("Codes never contain 0, O, 1 or I. Check the code with Cookie.");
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
  });

  cameraBtn.addEventListener("click", () => setCamera(!camTrack));
  flipBtn.addEventListener("click", flipCamera);
  speakerBtn.addEventListener("click", onSpeaker);
  $("hangupBtn").addEventListener("click", () => {
    buzz([80, 60, 80]); // in the tap itself, so iPhone allows its haptic
    leave();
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
  // The browser drops the wake lock when the page is hidden; take it again.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && pc && pc.connectionState === "connected") keepAwake();
  });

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

  function unlockAudio() {
    if (remoteAudio.srcObject && remoteAudio.paused) {
      remoteAudio.play().then(() => { playBtn.hidden = true; }).catch(() => {});
    }
  }
  playBtn.addEventListener("click", unlockAudio);
  // iPhones may block or pause sound until the person touches the page:
  // any tap anywhere turns it on.
  document.addEventListener("pointerdown", unlockAudio, true);
  remoteAudio.addEventListener("pause", () => {
    if (pc && remoteAudio.srcObject) playBtn.hidden = false;
  });
  remoteAudio.addEventListener("playing", () => { playBtn.hidden = true; });
  // Coming back to the page (after locking the phone or switching apps):
  // resume sound and make sure the mic still works.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible" || !pc) return;
    unlockAudio();
    if (micTrack && (micTrack.readyState === "ended" || micTrack.muted)) recoverMic("back to page");
  });

  // Old links (?room=...) no longer join anything: keep the address clean.
  if (location.search) history.replaceState(null, "", location.pathname);
  setLobbyMode();
})();
