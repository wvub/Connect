// Connect: 1:1 peer-to-peer voice and video calls over WebRTC.
//
// Negotiation: uses the "perfect negotiation" pattern. The first peer in the
// room (impolite) creates one audio and one video transceiver up front; the
// second peer attaches its tracks to the transceivers created by that offer.
// Turning the camera on/off then only swaps the sender's track with
// replaceTrack(), so it never needs renegotiation and works the same in
// Chrome, Firefox and Safari.
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const card = $("card");
  const lobby = $("lobby");
  const callView = $("call");
  const statusEl = $("status");
  const timerEl = $("timer");
  const avatar = $("avatar");
  const placeholder = $("placeholder");
  const share = $("share");
  const linkInput = $("linkInput");
  const muteBtn = $("muteBtn");
  const cameraBtn = $("cameraBtn");
  const flipBtn = $("flipBtn");
  const playBtn = $("playBtn");
  const remoteAudio = $("remoteAudio");
  const remoteVideo = $("remoteVideo");
  const localVideo = $("localVideo");

  let ws = null;
  let pc = null;
  let micTrack = null;
  let camTrack = null;
  let facingMode = "user";
  let polite = false;
  let makingOffer = false;
  let ignoreOffer = false;
  let tracksAttached = false;
  let remoteVideoOn = false;
  let roomId = null;
  let iceServers = [{ urls: "stun:stun.l.google.com:19302" }];
  let timerId = null;
  let callStart = 0;
  let leaving = false;

  const remoteAudioStream = new MediaStream();
  const remoteVideoStream = new MediaStream();

  // ---------- UI helpers ----------
  function setStatus(text) { statusEl.textContent = text; }

  function showCall() {
    lobby.hidden = true;
    callView.hidden = false;
    card.classList.add("in-call");
    linkInput.value = `${location.origin}${location.pathname}?room=${roomId}`;
  }

  function showLobby() {
    callView.hidden = true;
    lobby.hidden = false;
    card.classList.remove("in-call");
    history.replaceState(null, "", location.pathname);
  }

  function updateRemoteView() {
    const connected = pc && pc.connectionState === "connected";
    const showVideo = connected && remoteVideoOn;
    remoteVideo.hidden = !showVideo;
    placeholder.hidden = showVideo;
    if (showVideo) remoteVideo.play().catch(() => {});
  }

  function updateLocalView() {
    localVideo.hidden = !camTrack;
    localVideo.srcObject = camTrack ? new MediaStream([camTrack]) : null;
    localVideo.classList.toggle("mirror", facingMode === "user");
    cameraBtn.textContent = camTrack ? "Camera off" : "Camera on";
    cameraBtn.setAttribute("aria-pressed", String(!camTrack));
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

  // ---------- Media ----------
  let hasMultipleCameras = false;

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
        alert("Couldn't turn on the camera. Check that it's connected and allowed.");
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
    const old = camTrack;
    old.stop(); // Some phones can't open two cameras at once.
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

  // ---------- Signaling ----------
  function signal(msg) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }

  function connectSignaling() {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    ws = new WebSocket(`${proto}//${location.host}`);

    ws.onopen = () => signal({ type: "join", room: roomId });

    ws.onmessage = async ({ data }) => {
      const msg = JSON.parse(data);
      switch (msg.type) {
        case "joined":
          closePeerConnection();
          polite = msg.polite;
          if (msg.peers > 0) {
            share.hidden = true;
            setStatus("Calling…");
            createPeerConnection();
          } else {
            share.hidden = false;
            setStatus("Waiting for someone to join…");
          }
          break;
        case "peer-joined":
          closePeerConnection();
          polite = false;
          share.hidden = true;
          setStatus("Calling…");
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
          share.hidden = false;
          setStatus("The other person left. Waiting…");
          break;
        case "room-full":
          alert("This call already has two people in it.");
          leave();
          break;
      }
    };

    ws.onclose = () => {
      if (leaving) return;
      setStatus("Connection lost. Reconnecting…");
      setTimeout(() => { if (!leaving) connectSignaling(); }, 2000);
    };
  }

  // ---------- WebRTC ----------
  function createPeerConnection() {
    if (pc) return pc;
    pc = new RTCPeerConnection({ iceServers });
    makingOffer = false;
    ignoreOffer = false;
    tracksAttached = false;

    if (!polite) {
      // Offerer defines the m-lines: one audio, one video, both send+receive.
      pc.addTransceiver(micTrack, { direction: "sendrecv" });
      pc.addTransceiver(camTrack || "video", { direction: "sendrecv" });
      tracksAttached = true;
    }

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
      if (track.kind === "audio") {
        remoteAudio.play().catch(() => { playBtn.hidden = false; });
      } else {
        updateRemoteView();
      }
    };

    pc.onconnectionstatechange = () => {
      if (!pc) return;
      switch (pc.connectionState) {
        case "connected":
          setStatus("Connected");
          avatar.classList.add("connected");
          startTimer();
          // Tell the other side whether to show our video.
          signal({ type: "video", on: !!camTrack });
          break;
        case "disconnected":
          setStatus("Reconnecting…");
          avatar.classList.remove("connected");
          break;
        case "failed":
          setStatus("Connection failed. Retrying…");
          avatar.classList.remove("connected");
          pc.restartIce();
          break;
      }
      updateRemoteView();
    };

    return pc;
  }

  // Answerer: plug our mic/camera into the transceivers the offer created.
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
    if (pc) {
      pc.ontrack = pc.onicecandidate = pc.onnegotiationneeded = pc.onconnectionstatechange = null;
      pc.close();
      pc = null;
    }
    for (const s of [remoteAudioStream, remoteVideoStream]) {
      for (const t of s.getTracks()) s.removeTrack(t);
    }
    remoteVideoOn = false;
    avatar.classList.remove("connected");
    playBtn.hidden = true;
    stopTimer();
    updateRemoteView();
  }

  // ---------- Call lifecycle ----------
  async function start(room, withVideo) {
    if (!navigator.mediaDevices || !window.RTCPeerConnection) {
      alert("This browser can't make calls. Please use an up-to-date Chrome, Firefox, Safari or Edge.");
      return;
    }
    if (!window.isSecureContext) {
      alert("Calls need a secure (https://) connection.");
      return;
    }

    roomId = room;
    leaving = false;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      micTrack = stream.getAudioTracks()[0];
    } catch {
      alert("Microphone access is needed to make a call.");
      return;
    }

    if (withVideo) {
      try {
        camTrack = await getCamera();
      } catch {
        camTrack = null; // No camera or permission denied: continue as a voice call.
      }
    }
    await detectCameras();

    try {
      const res = await fetch("config.json", { cache: "no-store" });
      if (res.ok) iceServers = (await res.json()).iceServers;
    } catch { /* keep default STUN */ }

    history.replaceState(null, "", `?room=${roomId}`);
    showCall();
    updateLocalView();
    setStatus("Connecting…");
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
    muteBtn.setAttribute("aria-pressed", "false");
    muteBtn.textContent = "Mute";
    showLobby();
  }

  // ---------- Events ----------
  $("videoCallBtn").addEventListener("click", () => start(randomRoom(), true));
  $("voiceCallBtn").addEventListener("click", () => start(randomRoom(), false));

  $("joinForm").addEventListener("submit", (e) => {
    e.preventDefault();
    let value = $("roomInput").value.trim();
    // Accept a full link as well as a bare code.
    try { value = new URL(value).searchParams.get("room") || value; } catch { /* bare code */ }
    if (/^[A-Za-z0-9_-]{1,64}$/.test(value)) start(value, $("joinCamera").checked);
    else alert("That room code isn't valid.");
  });

  $("copyBtn").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(linkInput.value);
    } catch {
      linkInput.select();
      document.execCommand("copy");
    }
    $("copyBtn").textContent = "Copied";
    setTimeout(() => ($("copyBtn").textContent = "Copy"), 1500);
  });

  muteBtn.addEventListener("click", () => {
    if (!micTrack) return;
    micTrack.enabled = !micTrack.enabled;
    muteBtn.setAttribute("aria-pressed", String(!micTrack.enabled));
    muteBtn.textContent = micTrack.enabled ? "Mute" : "Unmute";
  });

  cameraBtn.addEventListener("click", () => setCamera(!camTrack));
  flipBtn.addEventListener("click", flipCamera);
  $("hangupBtn").addEventListener("click", leave);

  playBtn.addEventListener("click", () => {
    remoteAudio.play().then(() => { playBtn.hidden = true; }).catch(() => {});
  });

  window.addEventListener("pagehide", () => signal({ type: "hangup" }));

  // Opened from a shared link: prefill the code so one tap joins.
  const linkRoom = new URLSearchParams(location.search).get("room");
  if (linkRoom) $("roomInput").value = linkRoom;
})();
