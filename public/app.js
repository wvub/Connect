// Connect: 1:1 peer-to-peer voice calls over WebRTC.
// Uses the "perfect negotiation" pattern so either side can start the call.
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const lobby = $("lobby");
  const callView = $("call");
  const statusEl = $("status");
  const timerEl = $("timer");
  const avatar = $("avatar");
  const share = $("share");
  const linkInput = $("linkInput");
  const muteBtn = $("muteBtn");
  const playBtn = $("playBtn");
  const remoteAudio = $("remoteAudio");

  let ws = null;
  let pc = null;
  let localStream = null;
  let polite = false;
  let makingOffer = false;
  let ignoreOffer = false;
  let roomId = null;
  let iceServers = [{ urls: "stun:stun.l.google.com:19302" }];
  let timerId = null;
  let callStart = 0;
  let leaving = false;

  // ---------- UI helpers ----------
  function setStatus(text) { statusEl.textContent = text; }

  function showCall() {
    lobby.hidden = true;
    callView.hidden = false;
    linkInput.value = `${location.origin}${location.pathname}?room=${roomId}`;
  }

  function showLobby() {
    callView.hidden = true;
    lobby.hidden = false;
    history.replaceState(null, "", location.pathname);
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

    for (const track of localStream.getTracks()) pc.addTrack(track, localStream);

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

    pc.ontrack = ({ streams, track }) => {
      remoteAudio.srcObject = streams[0] || new MediaStream([track]);
      remoteAudio.play().catch(() => { playBtn.hidden = false; });
    };

    pc.onconnectionstatechange = () => {
      if (!pc) return;
      switch (pc.connectionState) {
        case "connected":
          setStatus("Connected");
          avatar.classList.add("connected");
          startTimer();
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
    };

    return pc;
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
    remoteAudio.srcObject = null;
    avatar.classList.remove("connected");
    playBtn.hidden = true;
    stopTimer();
  }

  // ---------- Call lifecycle ----------
  async function start(room) {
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
      localStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false,
      });
    } catch (err) {
      alert("Microphone access is needed to make a call.");
      return;
    }

    try {
      const res = await fetch("config.json", { cache: "no-store" });
      if (res.ok) iceServers = (await res.json()).iceServers;
    } catch { /* keep default STUN */ }

    history.replaceState(null, "", `?room=${roomId}`);
    showCall();
    setStatus("Connecting…");
    connectSignaling();
  }

  function leave() {
    leaving = true;
    signal({ type: "hangup" });
    closePeerConnection();
    if (ws) { ws.onclose = null; ws.close(); ws = null; }
    if (localStream) { localStream.getTracks().forEach((t) => t.stop()); localStream = null; }
    muteBtn.setAttribute("aria-pressed", "false");
    muteBtn.textContent = "Mute";
    showLobby();
  }

  // ---------- Events ----------
  $("createBtn").addEventListener("click", () => start(randomRoom()));

  $("joinForm").addEventListener("submit", (e) => {
    e.preventDefault();
    let value = $("roomInput").value.trim();
    // Accept a full link as well as a bare code.
    try { value = new URL(value).searchParams.get("room") || value; } catch { /* bare code */ }
    if (/^[A-Za-z0-9_-]{1,64}$/.test(value)) start(value);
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
    const track = localStream && localStream.getAudioTracks()[0];
    if (!track) return;
    track.enabled = !track.enabled;
    muteBtn.setAttribute("aria-pressed", String(!track.enabled));
    muteBtn.textContent = track.enabled ? "Mute" : "Unmute";
  });

  $("hangupBtn").addEventListener("click", leave);

  playBtn.addEventListener("click", () => {
    remoteAudio.play().then(() => { playBtn.hidden = true; }).catch(() => {});
  });

  window.addEventListener("pagehide", () => signal({ type: "hangup" }));

  // Opened from a shared link: prefill the code so one tap joins.
  const linkRoom = new URLSearchParams(location.search).get("room");
  if (linkRoom) $("roomInput").value = linkRoom;
})();
