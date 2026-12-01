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
  const linkInput = $("linkInput");
  const muteBtn = $("muteBtn");
  const cameraBtn = $("cameraBtn");
  const flipBtn = $("flipBtn");
  const speakerBtn = $("speakerBtn");
  const videoCallBtn = $("videoCallBtn");
  const voiceCallBtn = $("voiceCallBtn");
  const joinForm = $("joinForm");
  const newCallBtn = $("newCallBtn");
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
  let linkRoom = new URLSearchParams(location.search).get("room");
  let soundOn = true;
  let outputs = [];
  let outputIndex = 0;
  let hintTimer = null;

  const meterBars = Array.from(document.querySelectorAll("#meter i"));
  const routeEl = $("route");
  let statsTimer = null;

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

  function setStatus(text, ledState) {
    statusEl.textContent = text;
    led.className = "led" + (ledState ? " " + ledState : "");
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
    linkInput.value = `${location.origin}${location.pathname}?room=${roomId}`;
  }

  // Opened from Cookie's link, the big buttons join that call as Biscuit.
  // Otherwise they start a new call as Cookie.
  function setLobbyMode() {
    const joining = !!linkRoom;
    setKey(videoCallBtn, joining ? "Join with video" : "Start video call");
    setKey(voiceCallBtn, joining ? "Join with voice" : "Start voice call");
    joinForm.hidden = joining;
    newCallBtn.hidden = !joining;
    channelEl.textContent = joining ? channelFor(linkRoom) : "--";
    peerNameEl.textContent = joining ? "HI BISCUIT" : "READY";
    setStatus(joining ? `${CALLER} is calling` : "Pick a call", joining ? "wait" : "");
  }

  function showLobby() {
    callView.hidden = true;
    lobby.hidden = false;
    linkRoom = null;
    setHint("");
    history.replaceState(null, "", location.pathname);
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
    timerEl.textContent = "00:00";
  }

  function randomRoom() {
    const bytes = crypto.getRandomValues(new Uint8Array(9));
    return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_");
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
    signal({ type: "video", on: !!camTrack });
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
    signal({ type: "video", on: !!camTrack });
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
    const bars = rtt == null ? 3 : rtt < 0.15 ? 4 : rtt < 0.3 ? 3 : rtt < 0.6 ? 2 : 1;
    setMeter(bars, (relayed ? "RELAY" : "DIRECT") + (rtt == null ? "" : ` ${Math.round(rtt * 1000)}MS`));
  }

  function startStats() {
    clearInterval(statsTimer);
    pollStats();
    statsTimer = setInterval(pollStats, 2000);
  }

  function stopStats() {
    clearInterval(statsTimer);
    statsTimer = null;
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

    ws.onopen = () => signal({ type: "join", room: roomId });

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
        closePeerConnection();
        waitingForPeer();
        setStatus(`${peerName()} left`, "wait");
        break;
      case "room-full":
        leave();
        setStatus("Channel busy", "err");
        setHint("This call already has two people in it.");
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
        remoteAudio.play().catch(() => { playBtn.hidden = false; });
      } else {
        updateRemoteView();
      }
    };

    pc.onconnectionstatechange = () => {
      if (!pc) return;
      switch (pc.connectionState) {
        case "connected":
          clearTimeout(connectTimer);
          setStatus("On air", "on");
          startStats();
          setHint("");
          startTimer();
          signal({ type: "video", on: !!camTrack });
          break;
        case "disconnected":
          setStatus("Weak signal", "wait");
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
    stopStats();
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

  // ---------- Call lifecycle ----------
  async function start(room, withVideo, name) {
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
    leaving = false;
    setStatus("Mic check", "wait");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      micTrack = stream.getAudioTracks()[0];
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

    history.replaceState(null, "", `?room=${roomId}`);
    showCall();
    updateLocalView();
    setStatus("Tuning in", "wait");
    connectSignaling();
  }

  function leave() {
    leaving = true;
    signal({ type: "hangup" });
    closePeerConnection();
    if (ws) { ws.onclose = null; ws.close(); ws = null; }
    for (const t of [micTrack, camTrack]) if (t) t.stop();
    micTrack = camTrack = null;
    updateLocalView();
    setKey(muteBtn, "Mute", "i-mic", false);
    resetSpeaker();
    showLobby();
  }

  // ---------- Events ----------
  function startFromLobby(withVideo) {
    if (linkRoom) start(linkRoom, withVideo, JOINER);
    else start(randomRoom(), withVideo, CALLER);
  }
  videoCallBtn.addEventListener("click", () => startFromLobby(true));
  voiceCallBtn.addEventListener("click", () => startFromLobby(false));
  newCallBtn.addEventListener("click", () => {
    linkRoom = null;
    history.replaceState(null, "", location.pathname);
    setLobbyMode();
  });

  $("joinForm").addEventListener("submit", (e) => {
    e.preventDefault();
    let value = $("roomInput").value.trim();
    try { value = new URL(value).searchParams.get("room") || value; } catch { /* bare code */ }
    if (/^[A-Za-z0-9_-]{1,64}$/.test(value)) start(value, $("joinCamera").checked, JOINER);
    else setStatus("Bad code", "err");
  });

  $("copyBtn").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(linkInput.value);
    } catch {
      linkInput.select();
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
  $("hangupBtn").addEventListener("click", leave);

  playBtn.addEventListener("click", () => {
    remoteAudio.play().then(() => { playBtn.hidden = true; }).catch(() => {});
  });

  if (linkRoom && !/^[A-Za-z0-9_-]{1,64}$/.test(linkRoom)) linkRoom = null;
  setLobbyMode();
})();
