/* Master 94 Game Room — dice-style video panel for the normal games (TEST builds only).
   Ported from dice-test/index.html: one VIDEO button, both cameras side by side in the page
   while the game stays visible, front camera by default, FRONT/BACK switch, MIC ON, CAM ON,
   END, and LEAVE that refreshes the game cleanly.
   Signaling rides its own MQTT-over-WebSocket relay connection (same public brokers as the dice game),
   on a topic scoped to this game + video room, so games never cross. */
(function () {
'use strict';
if (window.__M94_GAME_VIDEO__) return;
window.__M94_GAME_VIDEO__ = true;

const GAME_ID = (function () {
    const parts = location.pathname.split('/').filter(Boolean);
    let last = parts[parts.length - 1] || '';
    if (/\.html?$/i.test(last)) last = parts[parts.length - 2] || '';
    return (last || 'game').toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'game';
})();
const IS_KINGS_DICE = GAME_ID === 'kings-dice';

const LIVE_RELAY_BROKERS = ['wss://broker.hivemq.com:8884/mqtt', 'wss://broker.emqx.io:8084/mqtt'];
const LIVE_ICE_SERVERS = [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
    { urls: 'stun:stun.cloudflare.com:3478' },
    {
        urls: ['turn:eu-0.turn.peerjs.com:3478', 'turn:us-0.turn.peerjs.com:3478', 'turn:eu-0.turn.peerjs.com:3478?transport=tcp', 'turn:us-0.turn.peerjs.com:3478?transport=tcp'],
        username: 'peerjs',
        credential: 'peerjsp'
    },
    {
        urls: ['turn:openrelay.metered.ca:80', 'turn:openrelay.metered.ca:443', 'turn:openrelay.metered.ca:443?transport=tcp', 'turns:openrelay.metered.ca:443?transport=tcp'],
        username: 'openrelayproject',
        credential: 'openrelayproject'
    }
];

function makeLiveSelfId() {
    try {
        const a = new Uint32Array(2);
        crypto.getRandomValues(a);
        return (a[0].toString(36) + a[1].toString(36)).slice(0, 12);
    } catch (_) {
        return Math.random().toString(36).slice(2, 12);
    }
}
const liveSelfId = (function () {
    try {
        const saved = sessionStorage.getItem('m94gv_self_v1');
        if (saved) return saved;
    } catch (_) {}
    const fresh = makeLiveSelfId();
    try { sessionStorage.setItem('m94gv_self_v1', fresh); } catch (_) {}
    return fresh;
})();

function triggerHaptic(kind) {
    try {
        const tg = window.Telegram && window.Telegram.WebApp;
        if (tg && tg.HapticFeedback) tg.HapticFeedback.impactOccurred(kind === 'medium' ? 'medium' : 'light');
    } catch (_) {}
}

function cleanRoom(v) {
    return String(v || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24);
}
function makeRoomCode() {
    const abc = 'abcdefghjkmnpqrstuvwxyz23456789';
    let s = '';
    try {
        const a = new Uint8Array(6);
        crypto.getRandomValues(a);
        for (let i = 0; i < 6; i++) s += abc[a[i] % abc.length];
    } catch (_) {
        for (let i = 0; i < 6; i++) s += abc[Math.floor(Math.random() * abc.length)];
    }
    return s;
}

// ---------- video room ----------
// King's Dice: the video follows the game's own room code (invite links carry ?room=).
// Other games: the video room rides in the link as ?vroom=. The first player to tap VIDEO
// creates it; "Invite friend" shares that link, and a friend who opens it joins the same video.
let videoRoom = '';
let roomFromLink = false;
const ROOM_STORE = 'm94gv_room_' + GAME_ID;

function urlRoomParam() {
    try {
        const sp = new URLSearchParams(location.search);
        if (IS_KINGS_DICE) return cleanRoom(sp.get('room') || sp.get('join') || sp.get('vroom') || '');
        return cleanRoom(sp.get('vroom') || '');
    } catch (_) { return ''; }
}
function kingsDiceRoom() {
    const input = document.getElementById('room-code-input');
    return input ? cleanRoom(input.value) : '';
}
function detectRoom() {
    const fromUrl = urlRoomParam();
    if (fromUrl) { roomFromLink = true; return fromUrl; }
    if (IS_KINGS_DICE) {
        const r = kingsDiceRoom();
        if (r) return r;
    }
    try {
        const saved = cleanRoom(sessionStorage.getItem(ROOM_STORE) || '');
        if (saved) return saved;
    } catch (_) {}
    return '';
}
function rememberRoom(room) {
    try { if (room) sessionStorage.setItem(ROOM_STORE, room); } catch (_) {}
}
function putRoomInUrl(room) {
    if (IS_KINGS_DICE || !room || !/^https?:$/.test(location.protocol)) return;
    try {
        const u = new URL(location.href);
        if (u.searchParams.get('vroom') === room) return;
        u.searchParams.set('vroom', room);
        history.replaceState(history.state, '', u.pathname + u.search + u.hash);
    } catch (_) {}
}
function videoInviteUrl() {
    try {
        const u = new URL(location.href);
        if (IS_KINGS_DICE) {
            if (!u.searchParams.get('room') && videoRoom) u.searchParams.set('room', videoRoom);
        } else if (videoRoom) {
            u.searchParams.set('vroom', videoRoom);
        }
        return u.href;
    } catch (_) { return location.href; }
}

// ---------- relay (public MQTT broker over secure WebSocket) ----------
let liveRelayWs = null;
let liveRelayPingTimer = null;
let liveRelayBrokerIdx = 0;
let liveRelayPacketId = 0;
let liveRelayOpen = false;
let liveRelayRetryTimer = null;
let liveRelayRoom = '';
let relayWanted = false;

function mqttRemainingLength(n) {
    const out = [];
    do {
        let d = n % 128;
        n = Math.floor(n / 128);
        if (n > 0) d |= 128;
        out.push(d);
    } while (n > 0);
    return out;
}
function mqttString(s) {
    const b = new TextEncoder().encode(s);
    return [b.length >> 8, b.length & 255, ...b];
}
function mqttPacket(type, body) {
    return new Uint8Array([type, ...mqttRemainingLength(body.length), ...body]);
}

function stopLiveRelay() {
    if (liveRelayRetryTimer) { clearTimeout(liveRelayRetryTimer); liveRelayRetryTimer = null; }
    if (liveRelayPingTimer) { clearInterval(liveRelayPingTimer); liveRelayPingTimer = null; }
    const ws = liveRelayWs;
    liveRelayWs = null;
    try { if (ws) { ws.onclose = null; ws.close(); } } catch (_) {}
    liveRelayOpen = false;
    liveRelayRoom = '';
}
function scheduleLiveRelayReconnect(room) {
    if (liveRelayRetryTimer || !relayWanted) return;
    liveRelayRetryTimer = setTimeout(() => {
        liveRelayRetryTimer = null;
        if (relayWanted && room === videoRoom) startLiveRelay(room);
    }, 3000);
}
function startLiveRelay(room) {
    stopLiveRelay();
    if (!room || typeof WebSocket !== 'function' || !/^https?:$/.test(window.location.protocol)) return;
    relayWanted = true;
    liveRelayRoom = room;
    const url = LIVE_RELAY_BROKERS[liveRelayBrokerIdx % LIVE_RELAY_BROKERS.length];
    let ws;
    try {
        ws = new WebSocket(url, 'mqtt');
    } catch (_) {
        liveRelayBrokerIdx += 1;
        scheduleLiveRelayReconnect(room);
        return;
    }
    ws.binaryType = 'arraybuffer';
    liveRelayWs = ws;
    let rx = new Uint8Array(0);
    const connectTimeout = setTimeout(() => {
        if (ws === liveRelayWs && !liveRelayOpen) { try { ws.close(); } catch (_) {} }
    }, 8000);
    ws.onopen = () => {
        if (ws !== liveRelayWs) return;
        const clientId = 'm94g-' + liveSelfId.slice(0, 16) + Math.random().toString(36).slice(2, 6);
        ws.send(mqttPacket(0x10, [...mqttString('MQTT'), 4, 0x02, 0, 30, ...mqttString(clientId)]));
    };
    ws.onmessage = (ev) => {
        if (ws !== liveRelayWs) return;
        const chunk = new Uint8Array(ev.data);
        const merged = new Uint8Array(rx.length + chunk.length);
        merged.set(rx, 0); merged.set(chunk, rx.length);
        rx = merged;
        while (rx.length >= 2) {
            let i = 1, mult = 1, len = 0, b;
            do {
                if (i >= rx.length) return;
                b = rx[i++];
                len += (b & 127) * mult;
                mult *= 128;
            } while ((b & 128) !== 0 && i < 5);
            if (rx.length < i + len) return;
            const type = rx[0] >> 4;
            const body = rx.slice(i, i + len);
            rx = rx.slice(i + len);
            if (type === 2) {
                if (body[1] === 0) {
                    liveRelayPacketId = (liveRelayPacketId % 60000) + 1;
                    ws.send(mqttPacket(0x82, [liveRelayPacketId >> 8, liveRelayPacketId & 255, ...mqttString(videoTopic(room)), 0]));
                } else {
                    try { ws.close(); } catch (_) {}
                }
            } else if (type === 9) {
                if (liveRelayOpen) return;
                clearTimeout(connectTimeout);
                liveRelayOpen = true;
                videoOnRelayReady();
                videoMaybeConnect();
                liveRelayPingTimer = setInterval(() => {
                    if (ws === liveRelayWs && ws.readyState === 1) { try { ws.send(new Uint8Array([0xC0, 0])); } catch (_) {} }
                }, 15000);
            } else if (type === 3) {
                const tl = (body[0] << 8) | body[1];
                const topic = new TextDecoder().decode(body.slice(2, 2 + tl));
                let off = 2 + tl;
                if (((rx[0] >> 1) & 3) > 0) off += 2;
                try {
                    const parsed = JSON.parse(new TextDecoder().decode(body.slice(off)));
                    if (topic === videoTopic(room)) handleVideoMsg(parsed);
                } catch (_) {}
            }
        }
    };
    ws.onclose = () => {
        clearTimeout(connectTimeout);
        if (ws !== liveRelayWs) return;
        const wasOpen = liveRelayOpen;
        liveRelayOpen = false;
        liveRelayWs = null;
        if (!wasOpen) liveRelayBrokerIdx += 1;
        if (room === videoRoom) scheduleLiveRelayReconnect(room);
    };
    ws.onerror = () => {};
}

function setVideoRoom(room) {
    room = cleanRoom(room);
    if (!room || room === videoRoom) return;
    const wasOn = videoOn;
    if (wasOn) { try { videoPublish({ t: 'vleave' }); } catch (_) {} }
    videoRoom = room;
    rememberRoom(room);
    videoKnownPeers.clear();
    videoLeftIds.clear();
    if (wasOn) { videoRelayClear(); videoClosePeer(false); }
    startLiveRelay(room);
}

// Partners: anyone else in this video room who recently said they have video on.
const videoKnownPeers = new Map(); // id -> last seen ms
const VIDEO_PEER_STALE_MS = 14000;
function noteVideoPeer(id) {
    if (!id || id === liveSelfId) return;
    videoKnownPeers.set(id, Date.now());
}
setInterval(() => {
    const now = Date.now();
    let dropped = false;
    videoKnownPeers.forEach((seen, id) => {
        if (now - seen > VIDEO_PEER_STALE_MS) {
            videoKnownPeers.delete(id);
            if (videoOn && id === videoPeerId && !videoRelayShowing()) {
                dropped = true;
            }
        }
    });
    if (dropped) {
        videoRelayClear();
        videoClosePeer(false);
        setVideoStatus('Your friend left video.');
    }
}, 3000);

// Signaling (offer/answer/ICE) rides the dice room's relay connection on a separate topic.
let videoOn = false;
let videoPc = null;
let videoLocalStream = null;
let videoRemoteStream = null;
let videoPeerId = '';
let videoMakingOffer = false;
let videoCallStartedAt = 0;
let videoPendingIce = [];
let videoHelloTimer = null;
let videoMonitorTimer = null;
let videoCamOn = true;
let videoMicOn = true;
let videoFacingMode = 'user';
let videoSwitchingCam = false;
let videoMsgQueue = Promise.resolve();
let videoLocalRecoveryCount = 0;
let videoLocalRecovering = false;
let videoLocalAttachedAt = 0;
let videoLastResetSentAt = 0;
let videoLastResetHandledAt = 0;
let videoRemoteAutoMuted = false;
const videoLeftIds = new Set();        // friends who tapped END; don't call them until they tap VIDEO again

function videoTopic(room) {
    return 'm94games/video/' + GAME_ID + '/' + String(room).toLowerCase().replace(/[^a-z0-9_-]/g, '');
}

function videoEl(id) { return document.getElementById(id); }

function setVideoStatus(text) {
    const el = videoEl('dice-video-status');
    if (!el) return;
    if (text !== 'Video connected' && typeof videoRelayShowing === 'function' && videoRelayShowing() && !videoDirectLive()
        && /Connecting|Retrying|Reconnecting|lost|Calling|Still/.test(text)) return;
    el.textContent = text;
}

function videoSyncButtons() {
    const mic = videoEl('dice-video-mic');
    if (mic) {
        mic.textContent = videoMicOn ? 'MIC ON' : 'MIC OFF';
        mic.classList.toggle('is-off', !videoMicOn);
    }
    const cam = videoEl('dice-video-cam');
    if (cam) {
        cam.textContent = videoCamOn ? 'CAM ON' : 'CAM OFF';
        cam.classList.toggle('is-off', !videoCamOn);
    }
    const flip = videoEl('dice-video-flip');
    if (flip) {
        const isRear = videoFacingMode === 'environment';
        flip.textContent = isRear ? 'BACK' : 'FRONT';
        flip.classList.toggle('is-rear', isRear);
        flip.setAttribute('aria-label', isRear ? 'Switch to Front Camera' : 'Switch to Back Camera');
        flip.setAttribute('title', isRear ? 'Using Back Camera — tap for Front' : 'Using Front Camera — tap for Back');
    }
    const localWrap = videoEl('dice-video-local-wrap');
    if (localWrap) localWrap.classList.toggle('is-rear', videoFacingMode === 'environment');
    const localLbl = videoEl('dice-video-local-label');
    if (localLbl) localLbl.textContent = videoFacingMode === 'environment' ? 'YOU • BACK' : 'YOU';
}

function videoPublish(msg) {
    const ws = liveRelayWs;
    if (!ws || !liveRelayOpen || ws.readyState !== 1 || !liveRelayRoom) return false;
    msg.id = liveSelfId;
    try {
        ws.send(mqttPacket(0x30, [...mqttString(videoTopic(liveRelayRoom)), ...new TextEncoder().encode(JSON.stringify(msg))]));
        return true;
    } catch (_) {
        return false;
    }
}

let videoNegotiated = false;
let videoAnsweredAt = 0;
let videoRetryCount = 0;
let videoMediaReady = false;

function videoRemoteHasFrames() {
    const v = videoEl('dice-video-remote');
    return Boolean(v && v.srcObject && v.videoWidth > 0 && v.readyState >= 2);
}

function videoLocalHasFrames() {
    const v = videoEl('dice-video-local');
    return Boolean(v && v.srcObject && v.videoWidth > 0 && v.readyState >= 2);
}

function videoSetRemoteState(state) {
    const wrap = videoEl('dice-video-remote-wrap');
    if (wrap) wrap.setAttribute('data-state', state);
}

function videoMarkConnected() {
    const wrap = videoEl('dice-video-remote-wrap');
    if (wrap) wrap.classList.add('has-video');
    const panel = videoEl('dice-video-panel');
    if (panel) panel.classList.add('is-connected');
    videoSetRemoteState('live');
    videoRetryCount = 0;
    setVideoStatus(videoRemoteAutoMuted ? 'Live HD • tap friend for sound' : 'Live HD');
}

function videoWaitForIce(pc, ms) {
    // Wait briefly for initial ICE gathering so candidates ride inside the SDP,
    // while trickle ICE also delivers any later candidates.
    if (!pc || pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise((resolve) => {
        const done = () => { clearTimeout(timer); pc.removeEventListener('icegatheringstatechange', check); resolve(); };
        const check = () => { if (pc.iceGatheringState === 'complete') done(); };
        const timer = setTimeout(done, ms);
        pc.addEventListener('icegatheringstatechange', check);
    });
}

function videoPartnerId() {
    // The other person in this video room who has video on (prefer the current partner)
    const now = Date.now();
    if (videoPeerId && videoKnownPeers.has(videoPeerId) && now - videoKnownPeers.get(videoPeerId) <= VIDEO_PEER_STALE_MS) return videoPeerId;
    let best = '';
    videoKnownPeers.forEach((seen, id) => { if (!best && now - seen <= VIDEO_PEER_STALE_MS) best = id; });
    return best;
}

function videoShowPanel(show) {
    const panel = videoEl('dice-video-panel');
    if (panel) panel.classList.toggle('open', Boolean(show));
    const shell = document.getElementById('arcade-shell');
    if (shell) shell.classList.toggle('dice-video-live', Boolean(show));
    const btn = videoEl('dice-video-btn');
    if (btn) btn.classList.toggle('is-on', Boolean(show));
}

function videoEnsurePlay(el, isRemote) {
    if (!el || !el.srcObject) return;
    try {
        const p = el.play && el.play();
        if (p && p.catch) {
            p.catch(() => {
                if (isRemote && !el.muted) {
                    // Autoplay policy blocked unmuted remote playback; fall back to muted so the video shows immediately
                    videoRemoteAutoMuted = true;
                    el.muted = true;
                    const p2 = el.play && el.play();
                    if (p2 && p2.catch) p2.catch(() => {});
                }
            });
        }
    } catch (_) {}
}

function videoAttach(el, stream, muted) {
    if (!el) return;
    try {
        el.playsInline = true;
        el.setAttribute('playsinline', '');
        el.setAttribute('webkit-playsinline', '');
        el.muted = Boolean(muted);
        if (el.srcObject !== (stream || null)) {
            el.srcObject = stream || null;
        }
        if (stream) {
            if (muted) videoLocalAttachedAt = Date.now();
            else videoRemoteAutoMuted = false;
            videoEnsurePlay(el, !muted);
        }
    } catch (_) {}
}

function videoWithTimeout(promise, ms) {
    return Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve('timeout'), ms))]);
}

async function videoGetMedia(facing) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return null;
    const mode = facing || videoFacingMode || 'user';
    const audioCfg = { echoCancellation: true, noiseSuppression: true, autoGainControl: true, sampleRate: 48000 };
    const first = await videoWithTimeout(navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 1280, max: 1280 }, height: { ideal: 720, max: 1280 }, frameRate: { ideal: 30, max: 30 }, facingMode: { ideal: mode } },
        audio: audioCfg
    }).catch(() => null), 10000);
    if (first && first !== 'timeout') return first;
    if (first === 'timeout') return null;
    try {
        return await navigator.mediaDevices.getUserMedia({
            video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30, max: 30 }, facingMode: { ideal: mode } },
            audio: audioCfg
        });
    } catch (_) {
        try {
            return await navigator.mediaDevices.getUserMedia({ video: { facingMode: mode }, audio: true });
        } catch (__) {
            try {
                return await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
            } catch (___) {
                try {
                    return await navigator.mediaDevices.getUserMedia({ video: false, audio: true });
                } catch (____) {
                    return null;
                }
            }
        }
    }
}

function videoTuneLocalTracks(stream) {
    // Favor smooth frame rate for live face video on mobile networks
    try { if (stream) stream.getVideoTracks().forEach((t) => { try { t.contentHint = 'motion'; } catch (_) {} }); } catch (_) {}
}

function videoTuneSender(pc) {
    try {
        if (!pc || pc.signalingState === 'closed') return;
        pc.getSenders().forEach((sender) => {
            if (!sender.track || typeof sender.getParameters !== 'function') return;
            try {
                const params = sender.getParameters() || {};
                if (!params.encodings || !params.encodings.length) params.encodings = [{}];
                if (sender.track.kind === 'video') {
                    params.encodings[0].maxBitrate = 2500000;
                    params.encodings[0].maxFramerate = 30;
                    params.encodings[0].scaleResolutionDownBy = 1;
                    params.encodings[0].networkPriority = 'high';
                    params.degradationPreference = 'maintain-framerate';
                } else if (sender.track.kind === 'audio') {
                    params.encodings[0].maxBitrate = 64000;
                    params.encodings[0].networkPriority = 'high';
                }
                const r = sender.setParameters(params);
                if (r && r.catch) r.catch(() => {});
            } catch (_) {}
        });
    } catch (_) {}
}

function videoBindLocalTrackHealth(stream) {
    if (!stream) return;
    stream.getVideoTracks().forEach((track) => {
        track.addEventListener('ended', () => {
            if (videoOn && videoCamOn) videoRecoverLocalCamera();
        });
    });
}

async function videoRecoverLocalCamera() {
    if (!videoOn || !videoCamOn || videoLocalRecovering || videoLocalRecoveryCount >= 2) return;
    videoLocalRecovering = true;
    videoLocalRecoveryCount += 1;
    try {
        const fresh = await videoGetMedia();
        if (!videoOn) {
            if (fresh) fresh.getTracks().forEach((t) => { try { t.stop(); } catch (_) {} });
            return;
        }
        if (!fresh || !fresh.getVideoTracks().length) {
            if (fresh) fresh.getTracks().forEach((t) => { try { t.stop(); } catch (_) {} });
            return;
        }
        const oldStream = videoLocalStream;
        videoLocalStream = fresh;
        fresh.getAudioTracks().forEach((t) => { t.enabled = videoMicOn; });
        fresh.getVideoTracks().forEach((t) => { t.enabled = videoCamOn; });
        videoBindLocalTrackHealth(fresh);
        videoAttach(videoEl('dice-video-local'), fresh, true);
        if (videoPc && videoPc.connectionState !== 'closed') {
            const senders = videoPc.getSenders();
            let needRenegotiate = false;
            for (const kind of ['video', 'audio']) {
                const newTrack = fresh.getTracks().find((t) => t.kind === kind);
                if (!newTrack) continue;
                const sender = senders.find((s) => s.track && s.track.kind === kind) || senders.find((s) => !s.track);
                if (sender && typeof sender.replaceTrack === 'function') {
                    try { await sender.replaceTrack(newTrack); } catch (_) { needRenegotiate = true; }
                } else {
                    videoPc.addTrack(newTrack, fresh);
                    needRenegotiate = true;
                }
            }
            if (needRenegotiate && videoPeerId) {
                if (liveSelfId < videoPeerId) videoCallPartner(videoPeerId, true);
                else videoPublish({ t: 'vreset', to: videoPeerId });
            }
        }
        if (oldStream && oldStream !== fresh) {
            oldStream.getTracks().forEach((t) => { try { t.stop(); } catch (_) {} });
        }
    } catch (_) {
    } finally {
        videoLocalRecovering = false;
    }
}

function videoClosePeer(keepIceForId) {
    try { if (videoPc) videoPc.close(); } catch (_) {}
    videoPc = null;
    videoPeerId = '';
    if (keepIceForId) {
        videoPendingIce = videoPendingIce.filter((item) => item && item.from === keepIceForId);
    } else {
        videoPendingIce = [];
    }
    videoRemoteStream = null;
    videoNegotiated = false;
    videoAnsweredAt = 0;
    videoRemoteAutoMuted = false;
    videoAttach(videoEl('dice-video-remote'), null, false);
    const remoteBox = videoEl('dice-video-remote-wrap');
    if (remoteBox) remoteBox.classList.remove('has-video');
    videoSetRemoteState(videoOn ? 'waiting' : 'off');
}

function videoAttachLocalTracks(pc) {
    if (!pc || !videoLocalStream) return false;
    const liveTracks = videoLocalStream.getTracks().filter((t) => t.readyState === 'live');
    const senders = pc.getSenders();
    const haveTracks = new Set(senders.map((s) => s.track).filter(Boolean));
    const haveKinds = new Set(senders.map((s) => s.track && s.track.kind).filter(Boolean));
    let added = false;
    liveTracks.forEach((t) => {
        if (!haveTracks.has(t) && !haveKinds.has(t.kind)) {
            pc.addTrack(t, videoLocalStream);
            added = true;
        }
    });
    return added;
}

function videoCreatePeer(partnerId, keepIce) {
    videoClosePeer(keepIce ? partnerId : '');
    videoPeerId = partnerId;
    videoCallStartedAt = Date.now();
    let pc;
    try {
        pc = new RTCPeerConnection({ iceServers: LIVE_ICE_SERVERS, iceCandidatePoolSize: 6, bundlePolicy: 'max-bundle', rtcpMuxPolicy: 'require' });
    } catch (_) {
        // Direct video is unavailable here; the relay video fallback still runs
        videoPc = null;
        videoPeerId = partnerId;
        if (!videoCallStartedAt) videoCallStartedAt = Date.now();
        return null;
    }
    videoPc = pc;
    videoAttachLocalTracks(pc);
    const pcRemoteStream = new MediaStream();
    videoRemoteStream = pcRemoteStream;
    pc.onicecandidate = (ev) => {
        if (ev.candidate && pc === videoPc) {
            videoPublish({ t: 'ice', to: partnerId, c: ev.candidate.toJSON ? ev.candidate.toJSON() : ev.candidate });
        }
    };
    pc.ontrack = (ev) => {
        if (pc !== videoPc) return;
        if (ev.streams && ev.streams[0]) {
            ev.streams[0].getTracks().forEach((t) => {
                if (!pcRemoteStream.getTracks().some((x) => x.id === t.id)) pcRemoteStream.addTrack(t);
            });
        }
        if (ev.track && !pcRemoteStream.getTracks().some((x) => x.id === ev.track.id)) {
            pcRemoteStream.addTrack(ev.track);
        }
        const remote = videoEl('dice-video-remote');
        videoAttach(remote, pcRemoteStream, false);
        if (remote && ev.track && ev.track.kind === 'video') {
            const check = () => {
                if (pc !== videoPc) return;
                if (remote.paused && remote.srcObject) videoEnsurePlay(remote, true);
                if (videoRemoteHasFrames()) videoMarkConnected();
            };
            ev.track.addEventListener('unmute', check);
            check();
        }
    };
    pc.oniceconnectionstatechange = () => {
        if (pc !== videoPc) return;
        const ice = pc.iceConnectionState;
        if ((ice === 'connected' || ice === 'completed') && videoRemoteHasFrames()) videoMarkConnected();
    };
    pc.onconnectionstatechange = () => {
        if (pc !== videoPc) return;
        const st = pc.connectionState;
        if (st === 'connected') {
            videoTuneSender(pc);
            const remoteAudioOnly = videoRemoteStream && !videoRemoteStream.getVideoTracks().length && videoRemoteStream.getAudioTracks().length;
            if (videoRemoteHasFrames() || remoteAudioOnly) videoMarkConnected();
            else setVideoStatus('Connecting video...');
        } else if (st === 'connecting') setVideoStatus('Connecting video...');
        else if (st === 'failed' || st === 'disconnected') setVideoStatus('Video connection lost. Retrying...');
        if (st === 'failed') { try { pc.restartIce && pc.restartIce(); } catch (_) {} }
    };
    return pc;
}

async function videoCallPartner(partnerId, force) {
    if (!videoOn || !videoMediaReady || !partnerId || typeof RTCPeerConnection !== 'function') return;
    // The device with the smaller id makes the offer, so both sides never offer at once
    if (liveSelfId > partnerId) {
        if (force) {
            const now = Date.now();
            if (now - videoLastResetSentAt >= 6000) {
                videoLastResetSentAt = now;
                videoCreatePeer(partnerId, false);
                videoSetRemoteState('connecting');
                setVideoStatus('Reconnecting video...');
                videoPublish({ t: 'vreset', to: partnerId });
            }
            return;
        }
        if (!videoPc || videoPeerId !== partnerId) {
            videoCreatePeer(partnerId, true);
            videoSetRemoteState('connecting');
            setVideoStatus('Connecting video...');
        }
        videoPublish({ t: 'vhello', to: partnerId });
        return;
    }
    if (!force && videoPc && videoPeerId === partnerId && videoPc.connectionState === 'connected' && videoRemoteHasFrames()) return;
    if (videoMakingOffer) return;
    videoMakingOffer = true;
    try {
        const pc = videoCreatePeer(partnerId, false);
        videoAttachLocalTracks(pc);
        const offer = await pc.createOffer({ offerToReceiveAudio: true, offerToReceiveVideo: true });
        await pc.setLocalDescription(offer);
        await videoWaitForIce(pc, 350);
        if (pc !== videoPc || !videoOn || !pc.localDescription) return;
        videoPublish({ t: 'offer', to: partnerId, sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp } });
        videoSetRemoteState('connecting');
        setVideoStatus(videoRetryCount ? 'Reconnecting video...' : 'Calling your friend...');
    } catch (_) {
    } finally {
        videoMakingOffer = false;
    }
}

function videoRunHealthCheck() {
    if (!videoOn || !videoMediaReady) return;
    const local = videoEl('dice-video-local');
    if (local && local.srcObject) {
        if (local.paused) videoEnsurePlay(local, false);
        if (videoCamOn && videoLocalStream) {
            const vt = videoLocalStream.getVideoTracks()[0];
            const dead = !vt || vt.readyState === 'ended';
            const stalled = !dead && videoLocalAttachedAt && (Date.now() - videoLocalAttachedAt > 4000) && !videoLocalHasFrames();
            if (dead || stalled) videoRecoverLocalCamera();
        }
    }
    const remote = videoEl('dice-video-remote');
    if (remote && remote.srcObject) {
        if (remote.paused) videoEnsurePlay(remote, true);
        if (videoPc && videoRemoteHasFrames()) {
            const wrap = videoEl('dice-video-remote-wrap');
            if (wrap && !wrap.classList.contains('has-video')) videoMarkConnected();
        }
    }
}

function videoMaybeConnect() {
    if (!videoOn || !videoMediaReady) return;
    const partner = videoPartnerId();
    if (!partner) {
        setVideoStatus(liveRelayOpen ? 'Waiting for your friend to tap VIDEO...' : 'Connecting...');
        return;
    }
    if (videoLeftIds.has(partner) && !(videoPc && videoPeerId === partner && videoPc.connectionState === 'connected')) {
        setVideoStatus('Your friend turned video off.');
        return;
    }
    if (videoRelayShowing() && !videoDirectLive()) {
        const st = videoEl('dice-video-status');
        if (st && st.textContent !== 'Video connected') setVideoStatus('Video connected');
        return;
    }
    if (videoPc && videoPeerId === partner && videoPc.connectionState !== 'closed') {
        const pc = videoPc;
        if (pc.connectionState === 'connected') {
            if (videoRemoteHasFrames()) {
                const wrap = videoEl('dice-video-remote-wrap');
                if (wrap && !wrap.classList.contains('has-video')) videoMarkConnected();
                return;
            }
            const remoteAudioOnly = videoRemoteStream && !videoRemoteStream.getVideoTracks().length && videoRemoteStream.getAudioTracks().length;
            if (remoteAudioOnly) {
                videoMarkConnected();
                return;
            }
            const remote = videoEl('dice-video-remote');
            if (remote && remote.srcObject && remote.paused) videoEnsurePlay(remote, true);
            const sinceLive = Date.now() - (videoAnsweredAt || videoCallStartedAt);
            if (sinceLive < 8000) return;
            videoRetryCount += 1;
            setVideoStatus('Reconnecting video...');
            videoCallPartner(partner, true);
            return;
        } else if (pc.connectionState === 'connecting') {
            const sinceConn = Date.now() - (videoAnsweredAt || videoCallStartedAt);
            if (sinceConn < 18000) return;
            videoRetryCount += 1;
            setVideoStatus('Reconnecting video...');
            videoCallPartner(partner, true);
            return;
        }
        if (pc.connectionState === 'failed') {
            videoRetryCount += 1;
            videoCallPartner(partner, true);
            return;
        } else if (!videoNegotiated) {
            // Offer sent, still waiting for the answer: resend the same offer, never rebuild the call
            if (Date.now() - videoCallStartedAt < 5000) return;
            if (pc.localDescription && pc.signalingState === 'have-local-offer') {
                videoCallStartedAt = Date.now();
                videoPublish({ t: 'offer', to: partner, sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp } });
                return;
            }
            if (liveSelfId > partner) {
                videoCallStartedAt = Date.now();
                videoPublish({ t: 'vhello', to: partner });
                return;
            }
            return;
        } else {
            // Offer and answer are exchanged; give the media path time before rebuilding
            const since = Date.now() - (videoAnsweredAt || videoCallStartedAt);
            if (since < 20000) {
                if (since > 10000) setVideoStatus('Still connecting video...');
                return;
            }
            videoRetryCount += 1;
            if (videoRetryCount >= 2) setVideoStatus('Video could not connect on this network. Retrying...');
            videoCallPartner(partner, true);
            return;
        }
    }
    videoCallPartner(partner, false);
}


// ---------- Relay video fallback ----------
// WebRTC video needs a direct or TURN media path. When that path cannot be made
// (strict NAT, or a network that blocks UDP/TURN), small camera frames are sent
// over the same secure relay connection the room already uses for live play.
let videoRelayTimer = null;
let videoRelaySending = false;
let videoRelayLastRx = 0;
let videoRelayCanvas = null;
let videoRelaySeq = 0;
let videoRelayLastSentSeq = 0;
let videoRelaySince = 0;          // when this video session first had a partner; retries do not reset it
const VIDEO_RELAY_AFTER_MS = 7000;
const VIDEO_RELAY_STALE_MS = 5000;

function videoRelayImg() { return videoEl('dice-video-relay'); }

function videoRelayShowing() {
    const wrap = videoEl('dice-video-remote-wrap');
    return Boolean(wrap && wrap.classList.contains('relay-video') && videoRelayLastRx && Date.now() - videoRelayLastRx < VIDEO_RELAY_STALE_MS);
}

function videoDirectLive() {
    return Boolean(videoPc && videoPc.connectionState === 'connected' && videoRemoteHasFrames());
}

function videoRelayClear() {
    const wrap = videoEl('dice-video-remote-wrap');
    if (wrap) wrap.classList.remove('relay-video');
    const img = videoRelayImg();
    if (img) img.removeAttribute('src');
    videoRelayLastRx = 0;
}

function videoRelayCapture() {
    const v = videoEl('dice-video-local');
    if (!v || !videoCamOn || !v.videoWidth || v.readyState < 2) return '';
    if (!videoRelayCanvas) videoRelayCanvas = document.createElement('canvas');
    const targetH = 180;
    const scale = Math.min(1, targetH / v.videoHeight);
    const w = Math.max(2, Math.round(v.videoWidth * scale));
    const h = Math.max(2, Math.round(v.videoHeight * scale));
    if (videoRelayCanvas.width !== w || videoRelayCanvas.height !== h) {
        videoRelayCanvas.width = w;
        videoRelayCanvas.height = h;
    }
    const ctx = videoRelayCanvas.getContext('2d');
    if (!ctx) return '';
    ctx.drawImage(v, 0, 0, w, h);
    let q = 0.48;
    let url = videoRelayCanvas.toDataURL('image/jpeg', q);
    while (url.length > 18000 && q > 0.25) {
        q -= 0.08;
        url = videoRelayCanvas.toDataURL('image/jpeg', q);
    }
    return url.length > 40000 ? '' : url;
}

function videoRelayTick() {
    if (!videoOn || !videoMediaReady) return;
    if (videoDirectLive()) {
        if (videoRelaySending) videoRelaySending = false;
        const wrap = videoEl('dice-video-remote-wrap');
        if (wrap && wrap.classList.contains('relay-video')) videoRelayClear();
        return;
    }
    const partner = videoPartnerId();
    if (!partner || videoLeftIds.has(partner)) {
        if (videoRelayShowing() === false && videoRelayLastRx && Date.now() - videoRelayLastRx >= VIDEO_RELAY_STALE_MS) videoRelayClear();
        return;
    }
    // Count from the first moment a partner was present in this video session. Call retries
    // rebuild the connection and reset videoCallStartedAt, which used to keep pushing the
    // fallback back so the backup pictures never started.
    if (!videoRelaySince) videoRelaySince = Date.now();
    const waited = Date.now() - videoRelaySince;
    if (!videoRelaySending && waited >= VIDEO_RELAY_AFTER_MS) videoRelaySending = true;
    if (videoRelaySending && (!liveRelayWs || liveRelayWs.bufferedAmount < 65536)) {
        try {
            const img = videoRelayCapture();
            if (img) {
                videoRelaySeq += 1;
                videoPublish({ t: 'vf', to: partner, d: img, n: videoRelaySeq });
            } else {
                videoPublish({ t: 'vf', to: partner, d: '', n: ++videoRelaySeq });
            }
        } catch (_) {}
    }
    if (videoRelayLastRx && Date.now() - videoRelayLastRx >= VIDEO_RELAY_STALE_MS) {
        videoRelayClear();
    }
}

function videoRelayReceive(msg) {
    if (!videoOn || typeof msg.d !== 'string') return;
    if (videoDirectLive()) return;
    if (!msg.d) return;
    if (msg.d.slice(0, 23) !== 'data:image/jpeg;base64,') return;
    const img = videoRelayImg();
    const wrap = videoEl('dice-video-remote-wrap');
    if (!img || !wrap) return;
    img.src = msg.d;
    videoRelayLastRx = Date.now();
    wrap.classList.add('relay-video');
    videoSetRemoteState('live');
    videoRetryCount = 0;
    setVideoStatus(videoRemoteAutoMuted ? 'Video connected' : 'Video connected');
    // Seeing the friend over the relay: send our own frames back right away
    if (!videoRelaySending) videoRelaySending = true;
}

function videoRelayStart() {
    if (videoRelayTimer) clearInterval(videoRelayTimer);
    videoRelaySince = 0;
    videoRelaySending = false;
    videoRelayTimer = setInterval(videoRelayTick, 100);
}

function videoRelayStop() {
    if (videoRelayTimer) { clearInterval(videoRelayTimer); videoRelayTimer = null; }
    videoRelaySince = 0;
    videoRelaySending = false;
    videoRelayClear();
}

async function startDiceVideo() {
    if (videoOn) { stopDiceVideo(); return; }
    videoOn = true;
    videoMediaReady = false;
    videoLocalRecoveryCount = 0;
    videoLocalRecovering = false;
    videoRetryCount = 0;
    videoCamOn = true;
    videoMicOn = true;
    videoSyncButtons();
    videoShowPanel(true);
    ensureVideoRoom();
    setVideoStatus('Starting camera...');
    const stream = await videoGetMedia();
    if (!videoOn) {
        if (stream) stream.getTracks().forEach((t) => { try { t.stop(); } catch (_) {} });
        return;
    }
    videoLocalStream = stream;
    videoMediaReady = true;
    if (videoLocalStream) {
        videoCamOn = videoLocalStream.getVideoTracks().length > 0;
        videoMicOn = videoLocalStream.getAudioTracks().length > 0;
        videoSyncButtons();
        videoBindLocalTrackHealth(videoLocalStream);
        videoTuneLocalTracks(videoLocalStream);
        videoAttach(videoEl('dice-video-local'), videoLocalStream, true);
        if (!videoCamOn) setVideoStatus('Camera unavailable. Audio only.');
    } else {
        videoCamOn = false;
        videoMicOn = false;
        videoSyncButtons();
        setVideoStatus('Camera and microphone permission denied.');
    }
    videoPublish({ t: 'vjoin' });
    videoRelayStart();
    videoMaybeConnect();
    if (videoHelloTimer) clearInterval(videoHelloTimer);
    videoHelloTimer = setInterval(() => {
        if (!videoOn) return;
        videoPublish({ t: 'vjoin' });
        videoMaybeConnect();
    }, 4000);
    if (videoMonitorTimer) clearInterval(videoMonitorTimer);
    videoMonitorTimer = setInterval(videoRunHealthCheck, 500);
}

function stopDiceVideo() {
    videoOn = false;
    videoMediaReady = false;
    if (videoHelloTimer) { clearInterval(videoHelloTimer); videoHelloTimer = null; }
    if (videoMonitorTimer) { clearInterval(videoMonitorTimer); videoMonitorTimer = null; }
    videoPublish({ t: 'vleave' });
    videoRelayStop();
    videoClosePeer(false);
    try { if (videoLocalStream) videoLocalStream.getTracks().forEach((t) => t.stop()); } catch (_) {}
    videoLocalStream = null;
    videoLocalAttachedAt = 0;
    videoAttach(videoEl('dice-video-local'), null, true);
    videoFacingMode = 'user';
    videoSwitchingCam = false;
    const pnl = videoEl('dice-video-panel');
    if (pnl) pnl.classList.remove('is-connected');
    videoShowPanel(false);
}

function videoOnRelayReady() {
    if (videoOn && videoMediaReady) videoPublish({ t: 'vjoin' });
}

function videoOnPresence() {
    if (videoOn && videoMediaReady) videoMaybeConnect();
}

function videoOnPeerLeft(id) {
    if (videoOn && id === videoPeerId) {
        videoRelayClear();
        videoClosePeer(false);
        setVideoStatus('Your friend left video.');
    }
}

function handleVideoMsg(msg) {
    videoMsgQueue = videoMsgQueue.then(() => videoProcessMsg(msg)).catch(() => {});
}

async function videoProcessMsg(msg) {
    if (!msg || typeof msg !== 'object' || !msg.id || msg.id === liveSelfId) return;
    if (msg.to && msg.to !== liveSelfId) return;
    if (msg.t === 'vleave') videoKnownPeers.delete(msg.id);
    else if (msg.t !== 'vbye') noteVideoPeer(msg.id);
    if (!videoOn || !videoMediaReady) {
        if (msg.t === 'vjoin') {
            videoLeftIds.delete(msg.id);
            const btn = videoEl('dice-video-btn');
            if (btn) btn.classList.add('friend-waiting');
            const note = videoEl('dice-video-btn');
            if (note) note.setAttribute('title', 'Your friend started video. Tap VIDEO to join.');
        }
        return;
    }
    try {
        if (msg.t === 'vf') {
            videoRelayReceive(msg);
        } else if (msg.t === 'vjoin') {
            videoLeftIds.delete(msg.id);
            const btn = videoEl('dice-video-btn');
            if (btn) btn.classList.remove('friend-waiting');
            videoMaybeConnect();
        } else if (msg.t === 'vreset') {
            if (liveSelfId < msg.id) {
                const now = Date.now();
                if (now - videoLastResetHandledAt >= 5000) {
                    videoLastResetHandledAt = now;
                    videoCallPartner(msg.id, true);
                }
            }
        } else if (msg.t === 'vhello') {
            // partner asks the caller to (re)send an offer
            if (liveSelfId < msg.id) {
                const busy = videoPc && videoPeerId === msg.id && videoPc.connectionState !== 'closed' && videoPc.connectionState !== 'failed'
                    && (videoPc.signalingState !== 'stable' || videoNegotiated || Date.now() - videoCallStartedAt < 10000);
                if (!busy) {
                    if (videoPc && videoPeerId === msg.id) videoClosePeer(false);
                    videoCallPartner(msg.id, false);
                } else if (videoPc.localDescription && videoPc.signalingState === 'have-local-offer') {
                    videoPublish({ t: 'offer', to: msg.id, sdp: { type: videoPc.localDescription.type, sdp: videoPc.localDescription.sdp } });
                }
            }
        } else if (msg.t === 'offer') {
            if (!videoPc || videoPeerId !== msg.id) videoCreatePeer(msg.id, true);
            else videoAttachLocalTracks(videoPc);
            // A resent copy of the offer we already answered: send the same answer again
            if (videoPc.remoteDescription && videoPc.remoteDescription.sdp === msg.sdp.sdp && videoPc.localDescription && videoPc.signalingState === 'stable') {
                videoPublish({ t: 'answer', to: msg.id, sdp: { type: videoPc.localDescription.type, sdp: videoPc.localDescription.sdp } });
                return;
            }
            // A new offer (different ICE credentials) means the caller rebuilt the call: answer on a fresh connection
            const ufrag = (sdp) => ((String(sdp || '').match(/a=ice-ufrag:(\S+)/) || [])[1] || '');
            const oldUfrag = videoPc.remoteDescription ? ufrag(videoPc.remoteDescription.sdp) : '';
            const newUfrag = ufrag(msg.sdp.sdp);
            if (videoPc.signalingState !== 'stable' || (oldUfrag && newUfrag && oldUfrag !== newUfrag)) {
                videoCreatePeer(msg.id, true);
            }
            videoAttachLocalTracks(videoPc);
            const answeringPc = videoPc;
            await answeringPc.setRemoteDescription(msg.sdp);
            if (answeringPc !== videoPc || !videoOn) return;
            const queued = videoPendingIce.filter((item) => item && item.from === msg.id);
            videoPendingIce = videoPendingIce.filter((item) => item && item.from !== msg.id);
            for (const item of queued) { try { await answeringPc.addIceCandidate(item.c); } catch (_) {} }
            const answer = await answeringPc.createAnswer();
            if (answeringPc !== videoPc || !videoOn) return;
            await answeringPc.setLocalDescription(answer);
            await videoWaitForIce(answeringPc, 350);
            if (answeringPc !== videoPc || !videoOn || !answeringPc.localDescription) return;
            videoPublish({ t: 'answer', to: msg.id, sdp: { type: answeringPc.localDescription.type, sdp: answeringPc.localDescription.sdp } });
            videoNegotiated = true;
            videoAnsweredAt = Date.now();
            if (answeringPc.connectionState !== 'connected') { videoSetRemoteState('connecting'); setVideoStatus('Connecting video...'); }
        } else if (msg.t === 'answer') {
            if (videoPc && videoPeerId === msg.id && videoPc.signalingState === 'have-local-offer') {
                const pc = videoPc;
                await pc.setRemoteDescription(msg.sdp);
                if (pc !== videoPc || !videoOn) return;
                videoNegotiated = true;
                videoAnsweredAt = Date.now();
                if (pc.connectionState !== 'connected') { videoSetRemoteState('connecting'); setVideoStatus('Connecting video...'); }
                const queued = videoPendingIce.filter((item) => item && item.from === msg.id);
                videoPendingIce = videoPendingIce.filter((item) => item && item.from !== msg.id);
                for (const item of queued) { try { await pc.addIceCandidate(item.c); } catch (_) {} }
            }
        } else if (msg.t === 'ice') {
            if (videoPc && videoPeerId === msg.id && videoPc.remoteDescription) {
                try { await videoPc.addIceCandidate(msg.c); } catch (_) {}
            } else if (msg.c) {
                videoPendingIce.push({ from: msg.id, c: msg.c });
            }
        } else if (msg.t === 'vleave') {
            videoLeftIds.add(msg.id);
            if (msg.id === videoPeerId || !videoPeerId) {
                videoClosePeer(false);
                setVideoStatus('Your friend turned video off.');
            }
        }
    } catch (_) {}
}

function toggleDiceVideoMic() {
    videoMicOn = !videoMicOn;
    if (videoLocalStream) videoLocalStream.getAudioTracks().forEach((t) => { t.enabled = videoMicOn; });
    videoSyncButtons();
}

function toggleDiceVideoCam() {
    videoCamOn = !videoCamOn;
    if (videoLocalStream) videoLocalStream.getVideoTracks().forEach((t) => { t.enabled = videoCamOn; });
    videoSyncButtons();
}

async function switchDiceVideoCamera() {
    if (!videoOn || videoSwitchingCam || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return;
    videoSwitchingCam = true;
    const prevMode = videoFacingMode;
    const nextMode = prevMode === 'user' ? 'environment' : 'user';
    const flipBtn = videoEl('dice-video-flip');
    if (flipBtn) flipBtn.disabled = true;
    try {
        const keptAudio = videoLocalStream ? videoLocalStream.getAudioTracks().filter((t) => t.readyState === 'live') : [];
        if (videoLocalStream) {
            videoLocalStream.getVideoTracks().forEach((t) => { try { t.stop(); } catch (_) {} });
        }
        let got = null;
        try {
            got = await videoWithTimeout(navigator.mediaDevices.getUserMedia({
                video: { width: { ideal: 1280, max: 1280 }, height: { ideal: 720, max: 1280 }, frameRate: { ideal: 30, max: 30 }, facingMode: { exact: nextMode } },
                audio: false
            }), 6000);
        } catch (_) { got = null; }
        if (!got || got === 'timeout') {
            try {
                got = await videoWithTimeout(navigator.mediaDevices.getUserMedia({
                    video: { width: { ideal: 1280, max: 1280 }, height: { ideal: 720, max: 1280 }, frameRate: { ideal: 30, max: 30 }, facingMode: { ideal: nextMode } },
                    audio: false
                }), 6000);
            } catch (_) { got = null; }
        }
        if (!got || got === 'timeout') {
            try {
                got = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
            } catch (_) { got = null; }
        }
        if (!videoOn) {
            if (got && got.getTracks) got.getTracks().forEach((t) => { try { t.stop(); } catch (_) {} });
            return;
        }
        if (!got || !got.getVideoTracks || !got.getVideoTracks().length) {
            setVideoStatus('Could not switch camera');
            return;
        }
        const newVideoTrack = got.getVideoTracks()[0];
        videoFacingMode = nextMode;
        videoCamOn = true;
        newVideoTrack.enabled = true;
        const combined = new MediaStream([newVideoTrack, ...keptAudio]);
        keptAudio.forEach((t) => { t.enabled = videoMicOn; });
        videoLocalStream = combined;
        videoTuneLocalTracks(combined);
        videoBindLocalTrackHealth(combined);
        videoAttach(videoEl('dice-video-local'), combined, true);
        if (videoPc && videoPc.signalingState !== 'closed') {
            const sender = videoPc.getSenders().find((s) => s.track && s.track.kind === 'video')
                || videoPc.getSenders().find((s) => !s.track);
            if (sender && typeof sender.replaceTrack === 'function') {
                try { await sender.replaceTrack(newVideoTrack); } catch (_) {}
            } else {
                try { videoPc.addTrack(newVideoTrack, combined); } catch (_) {}
            }
            videoTuneSender(videoPc);
        }
        videoSyncButtons();
        triggerHaptic('light');
    } finally {
        videoSwitchingCam = false;
        if (flipBtn) flipBtn.disabled = false;
    }
}


function ensureVideoRoom() {
    if (videoRoom) {
        if (!liveRelayWs) startLiveRelay(videoRoom);
        return videoRoom;
    }
    let room = detectRoom();
    if (!room) room = makeRoomCode();
    videoRoom = room;
    rememberRoom(room);
    putRoomInUrl(room);
    startLiveRelay(room);
    return room;
}

// King's Dice can change rooms from its SYNC sheet; follow the game's room code.
if (IS_KINGS_DICE) {
    setInterval(() => {
        if (urlRoomParam()) return;
        const r = kingsDiceRoom();
        if (r && videoRoom && r !== videoRoom) setVideoRoom(r);
    }, 1500);
}

// ---------- Invite link (only for games without their own invite) ----------
function copyText(text, cb) {
    try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(() => cb(true), () => fallbackCopy(text, cb));
            return;
        }
    } catch (_) {}
    fallbackCopy(text, cb);
}
function fallbackCopy(text, cb) {
    try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        cb(Boolean(ok));
    } catch (_) { cb(false); }
}
let inviteNoteTimer = null;
function shareVideoInvite() {
    ensureVideoRoom();
    const url = videoInviteUrl();
    const done = (ok) => {
        const st = videoEl('dice-video-status');
        if (!st) return;
        const prev = st.textContent;
        st.textContent = ok ? 'Invite link copied. Send it to your friend.' : url;
        if (inviteNoteTimer) clearTimeout(inviteNoteTimer);
        inviteNoteTimer = setTimeout(() => { inviteNoteTimer = null; videoMaybeConnect(); if (!videoPartnerId() && videoOn) setVideoStatus(liveRelayOpen ? 'Waiting for your friend to tap VIDEO...' : 'Connecting...'); }, 2600);
    };
    copyText(url, done);
    triggerHaptic('light');
}

// ---------- Leave: refresh the game cleanly ----------
function leaveAndRefreshGame() {
    try { if (videoOn) stopDiceVideo(); } catch (_) {}
    try { videoPublish({ t: 'vleave' }); } catch (_) {}
    relayWanted = false;
    stopLiveRelay();
    try {
        const keepRe = /mute|sound|audio/i;
        for (let i = localStorage.length - 1; i >= 0; i--) {
            const k = localStorage.key(i);
            if (k && !keepRe.test(k)) localStorage.removeItem(k);
        }
    } catch (_) {}
    try { sessionStorage.clear(); } catch (_) {}
    triggerHaptic('medium');
    const cleanUrl = window.location.origin + window.location.pathname;
    setTimeout(() => {
        if (window.location.href === cleanUrl) window.location.reload();
        else window.location.replace(cleanUrl);
    }, 60);
}
window.__M94_LEAVE_GAME__ = leaveAndRefreshGame;

// ---------- UI ----------
function injectStyles() {
    if (document.getElementById('m94-gv-css')) return;
    const css = `
#m94-comms-root, #m94-comms-root .m94c-pill { display: none !important; pointer-events: none !important; }
.dice-video-btn.is-on { box-shadow: inset 0 0 0 2px #3FE0D0, 0 0 10px rgba(63, 224, 208, 0.55) !important; }
.dice-video-btn.friend-waiting { animation: diceVideoPulse 1.2s ease-in-out infinite; }
@keyframes diceVideoPulse { 0%, 100% { filter: none; } 50% { filter: brightness(1.45); } }
#dice-video-btn.icon-btn, #m94-leave-game-btn.icon-btn { width: auto; padding: 0 8px; font-size: 0.7rem; font-weight: 900; letter-spacing: 0.03em; white-space: nowrap; }
#m94-leave-game-btn.icon-btn { color: #FFD6D6; border-color: rgba(255, 118, 118, 0.6); }
#dice-video-btn.hud-btn, #m94-leave-game-btn.hud-btn { font-weight: 900; }
#m94-leave-game-btn.hud-btn { color: #FFD6D6; }
#dice-video-panel {
    position: relative; flex: 0 0 auto; display: none;
    width: 100%; z-index: 26; padding: 6px 10px calc(6px + env(safe-area-inset-bottom, 0px));
    background: linear-gradient(180deg, rgba(24, 12, 48, 0.98) 0%, rgba(12, 7, 24, 0.99) 100%);
    border-top: 2px solid rgba(242, 193, 78, 0.62);
    box-shadow: 0 -8px 22px rgba(0, 0, 0, 0.45);
    box-sizing: border-box;
}
#dice-video-panel.open { display: block; }
#dice-video-panel .dice-video-tiles { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; max-width: 520px; margin: 0 auto; }
#dice-video-panel .dice-video-tile { position: relative; width: 100%; height: clamp(96px, 18dvh, 170px); border-radius: 14px; overflow: hidden; background: radial-gradient(120% 90% at 50% 20%, #2a1858 0%, #150b30 70%); border: 1.5px solid rgba(242, 193, 78, 0.38); box-shadow: 0 4px 16px rgba(0, 0, 0, 0.45), inset 0 0 0 1px rgba(255, 255, 255, 0.06); box-sizing: border-box; }
#dice-video-panel .dice-video-placeholder { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 6px; text-align: center; padding: 8px; pointer-events: none; }
#dice-video-panel .dice-video-placeholder i { width: 46px; height: 46px; border-radius: 50%; background: linear-gradient(180deg, #3a2570, #241548); box-shadow: inset 0 0 0 2px rgba(242,193,78,0.55); position: relative; }
#dice-video-panel .dice-video-placeholder i::before { content: ""; position: absolute; left: 50%; top: 11px; width: 14px; height: 14px; margin-left: -7px; border-radius: 50%; background: #F2C14E; opacity: 0.85; }
#dice-video-panel .dice-video-placeholder i::after { content: ""; position: absolute; left: 50%; bottom: 7px; width: 26px; height: 13px; margin-left: -13px; border-radius: 13px 13px 4px 4px; background: #F2C14E; opacity: 0.85; }
#dice-video-panel .dice-video-placeholder b { font: 800 12px/1 system-ui, sans-serif; letter-spacing: 0.1em; color: #FFF3B0; }
#dice-video-panel .dice-video-placeholder em { font: 600 11px/1.25 system-ui, sans-serif; font-style: normal; color: #cbb8ff; }
#dice-video-panel .dice-video-placeholder em::before { content: "Waiting for your friend"; }
#dice-video-remote-wrap[data-state="connecting"] .dice-video-placeholder em::before { content: "Connecting..."; }
#dice-video-remote-wrap[data-state="connecting"] .dice-video-placeholder i { animation: diceVideoPulse 1.4s ease-in-out infinite; }
#dice-video-remote-wrap.has-video .dice-video-placeholder { display: none; }
#dice-video-remote-wrap .dice-video-label { display: none; }
#dice-video-remote-wrap.has-video .dice-video-label { display: block; }
#dice-video-remote-wrap.has-video, #dice-video-remote-wrap.relay-video { border-color: rgba(63, 224, 208, 0.68); }
#dice-video-relay { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; display: none; background: #150b30; }
#dice-video-remote-wrap.relay-video #dice-video-relay { display: block; }
#dice-video-remote-wrap.relay-video .dice-video-placeholder { display: none; }
#dice-video-remote-wrap.relay-video .dice-video-label { display: block; }
#dice-video-panel .dice-video-tile video { width: 100%; height: 100%; object-fit: cover; display: block; background: #150b30; transform: translateZ(0); backface-visibility: hidden; }
#dice-video-panel .dice-video-tile.local video { transform: scaleX(-1) translateZ(0); }
#dice-video-panel .dice-video-tile.local.is-rear video { transform: scaleX(1) translateZ(0); }
#dice-video-panel .dice-video-label { position: absolute; left: 8px; bottom: 7px; font: 800 10px/1 system-ui, sans-serif; letter-spacing: 0.08em; color: #FFF3B0; background: rgba(0,0,0,0.58); padding: 3px 8px; border-radius: 999px; backdrop-filter: blur(6px); -webkit-backdrop-filter: blur(6px); border: 1px solid rgba(242, 193, 78, 0.28); }
#dice-video-panel .dice-video-bar { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 5px; margin: 6px auto 0; max-width: 520px; }
#dice-video-status { flex: 1 1 100%; min-width: 0; display: flex; justify-content: center; align-items: center; gap: 6px; font: 700 11px/1.2 system-ui, sans-serif; color: #F2C14E; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#dice-video-panel.is-connected #dice-video-status::before { content: ""; width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; background: #3FE0D0; box-shadow: 0 0 8px rgba(63, 224, 208, 0.85); }
#dice-video-panel .dice-video-bar button { border: 0; border-radius: 999px; min-height: 29px; padding: 5px 9px; font: 800 10.5px/1 system-ui, sans-serif; letter-spacing: 0.03em; white-space: nowrap; flex-shrink: 0; cursor: pointer; color: #24103F; background: linear-gradient(180deg, #FFF3B0, #F2C14E); transition: transform 0.08s ease, filter 0.12s ease; }
#dice-video-panel .dice-video-bar button:active { transform: scale(0.95); }
#dice-video-panel .dice-video-bar button.is-off { background: linear-gradient(180deg, #4b3869, #2b1d42); color: #d8c8f0; box-shadow: inset 0 0 0 1px rgba(242,193,78,0.4); }
#dice-video-end { background: linear-gradient(180deg, #FF8A80, #D32F2F) !important; color: #fff !important; }
#dice-video-flip { background: linear-gradient(180deg, #6CECE0 0%, #2CB5A8 100%) !important; color: #062825 !important; }
#dice-video-flip.is-rear { background: linear-gradient(180deg, #C79CFF 0%, #8A52E0 100%) !important; color: #fff !important; }
#dice-video-invite { background: linear-gradient(180deg, #FFFFFF, #D9D2C5) !important; color: #1a1206 !important; }
#dice-video-panel .dice-video-invite-row { display: none; max-width: 520px; margin: 6px auto 0; }
#dice-video-panel.needs-invite .dice-video-invite-row { display: flex; }
#dice-video-panel .dice-video-invite-row button { width: 100%; border: 0; border-radius: 10px; min-height: 28px; font: 800 11px/1 system-ui, sans-serif; letter-spacing: 0.04em; cursor: pointer; color: #1a1206; background: linear-gradient(180deg, #FFF3B0, #F2C14E); }
@media (max-height: 700px) {
    #dice-video-panel { padding-top: 5px; }
    #dice-video-panel .dice-video-tile { height: clamp(64px, 11.5dvh, 84px); }
    #dice-video-panel .dice-video-placeholder i { width: 34px; height: 34px; }
    #dice-video-panel .dice-video-placeholder i::before { top: 8px; width: 10px; height: 10px; margin-left: -5px; }
    #dice-video-panel .dice-video-placeholder i::after { bottom: 5px; width: 20px; height: 10px; margin-left: -10px; }
    #dice-video-panel .dice-video-bar button { min-height: 26px; padding: 4px 8px; }
    #dice-video-panel .dice-video-bar { margin-top: 5px; }
}
@media (max-height: 560px) { #dice-video-panel .dice-video-tile { height: 22dvh; } }
/* Keep the small top label fully readable next to the extra buttons */
.tg-user-bar.m94-gv-wrap { flex-wrap: wrap; row-gap: 6px; }
.tg-user-bar.m94-gv-wrap .tg-user-greeting { flex: 1 1 100%; }
.tg-user-bar.m94-gv-wrap .hud-btns { margin-left: auto; }
@media (max-width: 380px) { #dice-video-panel .dice-video-bar button { padding: 5px 7px; font-size: 10px; } #dice-video-btn.icon-btn, #m94-leave-game-btn.icon-btn { padding: 0 6px; font-size: 0.66rem; } }
`;
    const st = document.createElement('style');
    st.id = 'm94-gv-css';
    st.textContent = css;
    document.head.appendChild(st);
}

function themeForGame() {
    // Panel colors follow each game's own palette.
    const T = {
        'black-card':       { bg: 'linear-gradient(180deg, #0B0D11 0%, #030405 100%)', line: 'rgba(226,190,98,0.62)', tile: 'radial-gradient(120% 90% at 50% 20%, #1b2027 0%, #07080B 70%)', accent: '#E2BE62', label: '#F6E2A4' },
        'mystery-box':      { bg: 'linear-gradient(180deg, #07140F 0%, #030806 100%)', line: 'rgba(226,190,98,0.62)', tile: 'radial-gradient(120% 90% at 50% 20%, #0E3A2A 0%, #04100B 70%)', accent: '#E2BE62', label: '#F6E2A4' },
        'higher-lower':     { bg: 'linear-gradient(180deg, #0A1020 0%, #03050A 100%)', line: 'rgba(226,190,98,0.62)', tile: 'radial-gradient(120% 90% at 50% 20%, #16213d 0%, #06080F 70%)', accent: '#E2BE62', label: '#F6E2A4' },
        'slots':            { bg: 'linear-gradient(180deg, #0E1628 0%, #05070A 100%)', line: 'rgba(226,190,98,0.62)', tile: 'radial-gradient(120% 90% at 50% 20%, #1a2744 0%, #070B14 70%)', accent: '#E2BE62', label: '#F6E2A4' },
        'kingopoly':        { bg: 'linear-gradient(180deg, #2A1358 0%, #170A36 100%)', line: 'rgba(255,201,60,0.66)', tile: 'radial-gradient(120% 90% at 50% 20%, #4a2386 0%, #1d0e40 70%)', accent: '#FFC93C', label: '#FFE37A' },
        'poppers-roulette': { bg: 'linear-gradient(180deg, #0A1030 0%, #04060F 100%)', line: 'rgba(46,230,255,0.6)', tile: 'radial-gradient(120% 90% at 50% 20%, #14205a 0%, #060a22 70%)', accent: '#2EE6FF', label: '#DCE8FF' },
        'kings-dice':       { bg: 'linear-gradient(180deg, #1A1416 0%, #0B0B0D 100%)', line: 'rgba(255,213,74,0.62)', tile: 'radial-gradient(120% 90% at 50% 20%, #3a2328 0%, #140d0f 70%)', accent: '#FFD54A', label: '#FFE680' }
    };
    return T[GAME_ID] || null;
}
function applyTheme() {
    const t = themeForGame();
    const panel = videoEl('dice-video-panel');
    if (!t || !panel) return;
    panel.style.background = t.bg;
    panel.style.borderTopColor = t.line;
    panel.querySelectorAll('.dice-video-tile').forEach((el) => { el.style.background = t.tile; });
    const st = videoEl('dice-video-status');
    if (st) st.style.color = t.accent;
    panel.querySelectorAll('.dice-video-label').forEach((el) => { el.style.color = t.label; });
}

function mountDiceVideoUi() {
    injectStyles();
    if (videoEl('dice-video-btn')) return;
    const hud = document.querySelector('.hud-btns') || document.querySelector('.hud-actions');
    if (hud && hud.classList.contains('hud-btns') && hud.parentElement && hud.parentElement.classList.contains('tg-user-bar')) {
        hud.parentElement.classList.add('m94-gv-wrap');
    }
    const sample = hud ? hud.querySelector('button') : null;
    const baseClass = sample ? Array.from(sample.classList).filter((c) => c === 'icon-btn' || c === 'hud-btn').join(' ') : 'hud-btn';
    if (hud) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = (baseClass + ' dice-video-btn').trim();
        btn.id = 'dice-video-btn';
        btn.textContent = 'VIDEO';
        btn.title = 'Live video chat with your friend';
        btn.setAttribute('aria-label', 'Video chat');
        btn.addEventListener('click', () => { triggerHaptic('light'); if (videoOn) stopDiceVideo(); else startDiceVideo(); });
        hud.insertBefore(btn, hud.firstChild);

        if (!document.getElementById('leave-game-btn') && !document.getElementById('m94-leave-game-btn')) {
            const leave = document.createElement('button');
            leave.type = 'button';
            leave.id = 'm94-leave-game-btn';
            leave.className = (baseClass + ' m94-leave-game-btn').trim();
            leave.textContent = 'LEAVE';
            leave.title = 'Leave and refresh the game cleanly';
            leave.setAttribute('aria-label', 'Leave Game');
            leave.addEventListener('click', leaveAndRefreshGame);
            const resetEl = document.getElementById('btn-reset') || document.getElementById('btn-top-reset') || document.getElementById('reset-game-btn');
            if (resetEl && resetEl.parentNode === hud) hud.insertBefore(leave, resetEl.nextSibling);
            else hud.appendChild(leave);
        }
    }
    const leaveExisting = document.getElementById('leave-game-btn');
    if (leaveExisting && !leaveExisting.dataset.gvBound) {
        leaveExisting.dataset.gvBound = '1';
        leaveExisting.addEventListener('click', leaveAndRefreshGame);
    }

    const panel = document.createElement('div');
    panel.id = 'dice-video-panel';
    panel.setAttribute('aria-label', 'Live video chat');
    const showInvite = !IS_KINGS_DICE;
    panel.innerHTML =
        '<div class="dice-video-tiles">' +
          '<div class="dice-video-tile" id="dice-video-remote-wrap" data-state="waiting"><video id="dice-video-remote" playsinline webkit-playsinline autoplay></video><img id="dice-video-relay" alt="Friend video"><div class="dice-video-placeholder"><i></i><b>FRIEND</b><em></em></div><span class="dice-video-label">FRIEND</span></div>' +
          '<div class="dice-video-tile local" id="dice-video-local-wrap"><video id="dice-video-local" playsinline webkit-playsinline autoplay muted></video><span class="dice-video-label" id="dice-video-local-label">YOU</span></div>' +
        '</div>' +
        '<div class="dice-video-bar"><span id="dice-video-status">Starting...</span>' +
          '<button type="button" id="dice-video-mic">MIC ON</button>' +
          '<button type="button" id="dice-video-cam">CAM ON</button>' +
          '<button type="button" id="dice-video-flip" title="Switch Front / Back Camera">FRONT</button>' +
          '<button type="button" id="dice-video-end">END</button></div>' +
        (showInvite ? '<div class="dice-video-invite-row"><button type="button" id="dice-video-invite">INVITE FRIEND TO VIDEO</button></div>' : '');
    const shell = document.getElementById('arcade-shell');
    if (shell) shell.appendChild(panel);
    else document.body.appendChild(panel);
    applyTheme();
    videoEl('dice-video-mic').addEventListener('click', toggleDiceVideoMic);
    videoEl('dice-video-cam').addEventListener('click', toggleDiceVideoCam);
    videoEl('dice-video-flip').addEventListener('click', switchDiceVideoCamera);
    videoEl('dice-video-end').addEventListener('click', stopDiceVideo);
    const inv = videoEl('dice-video-invite');
    if (inv) inv.addEventListener('click', shareVideoInvite);
    const remoteTap = videoEl('dice-video-remote');
    if (remoteTap) remoteTap.addEventListener('click', () => {
        if (videoRemoteAutoMuted) {
            videoRemoteAutoMuted = false;
            remoteTap.muted = false;
            if (videoRemoteHasFrames()) setVideoStatus('Video connected');
        }
        remoteTap.play && remoteTap.play().catch(() => {});
    });
}

// Show the invite row while the friend has not joined yet (games without their own room invite).
setInterval(() => {
    const panel = videoEl('dice-video-panel');
    if (!panel || IS_KINGS_DICE) return;
    const waiting = videoOn && !videoPartnerId() && !videoRelayShowing();
    panel.classList.toggle('needs-invite', Boolean(waiting));
}, 800);

function bootVideoPanel() {
    mountDiceVideoUi();
    const room = detectRoom();
    if (room) {
        videoRoom = room;
        rememberRoom(room);
        // Listen right away so the VIDEO button can pulse when a friend starts video.
        startLiveRelay(room);
    }
    window.addEventListener('pagehide', () => {
        try { if (videoOn) videoPublish({ t: 'vleave' }); } catch (_) {}
    });
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bootVideoPanel, { once: true });
else bootVideoPanel();
})();
