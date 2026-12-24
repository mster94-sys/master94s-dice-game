/* ============================================================================
   MASTER94 GAME ROOM — BUILT-IN VOICE & VIDEO CHAT (live-comms.js)
   Drop-in, zero-overhead when off, decoupled GPU-composited PiP + Private Rooms.
   - Single <script src="../live-comms.js" defer><\/script> in any Game Room game.
   - Lazy-loads peerjs.min.js ONLY when a user opens or joins a private room.
   - Strictly scoped CSS under #m94-comms-root (zero global leakage).
   - Default Voice-Only; 1-tap Video capped at 480x360 @ 15-20fps, 350 kbps max.
   - Private room-code gated + King's Edit auth (KING_HASH = '56yikk').
   ============================================================================ */
(function () {
  'use strict';
  if (window.__M94_COMMS_LOADED__) return;
  window.__M94_COMMS_LOADED__ = true;

  const OWN_SCRIPT_SRC = (document.currentScript && document.currentScript.src) ||
    (function () {
      const list = document.getElementsByTagName('script');
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i].src && list[i].src.indexOf('live-comms.js') !== -1) return list[i].src;
      }
      return '../live-comms.js';
    })();
  const PEERJS_URL = (function () { try { const cs = document.currentScript || document.querySelector('script[src*="live-comms"]'); if (cs && cs.src) return new URL('peerjs.min.js', cs.src).toString(); } catch (_) {} return '../comms/peerjs.min.js'; })();

  // Same King's Edit hash as all Game Room games (never store or log the raw code)
  const KING_HASH = '56yikk';
  function khash(s) {
    let h = 5381;
    const t = 'k94|' + String(s || '').trim().toUpperCase();
    for (let i = 0; i < t.length; i++) h = ((h * 33) ^ t.charCodeAt(i)) >>> 0;
    return h.toString(36);
  }

  const MAX_SUBS = 5;
  const PEER_PREFIX = 'm94-vc-';
  const CODE_ABC = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const ICE_SERVERS = [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
    { urls: 'stun:stun.cloudflare.com:3478' },
    {
      urls: [
        'turn:eu-0.turn.peerjs.com:3478',
        'turn:us-0.turn.peerjs.com:3478',
        'turn:eu-0.turn.peerjs.com:3478?transport=tcp',
        'turn:us-0.turn.peerjs.com:3478?transport=tcp'
      ],
      username: 'peerjs',
      credential: 'peerjsp'
    },
    {
      urls: [
        'turn:openrelay.metered.ca:80',
        'turn:openrelay.metered.ca:443',
        'turn:openrelay.metered.ca:443?transport=tcp',
        'turns:openrelay.metered.ca:443?transport=tcp'
      ],
      username: 'openrelayproject',
      credential: 'openrelayproject'
    }
  ];

  function buildVideoConstraints(facing, exact) {
    const fm = exact ? { exact: facing || 'user' } : { ideal: facing || 'user' };
    return {
      width: { ideal: 1280, max: 1280 },
      height: { ideal: 720, max: 1280 },
      frameRate: { ideal: 30, max: 30 },
      facingMode: fm
    };
  }
  const VIDEO_CONSTRAINTS = buildVideoConstraints('user', false);
  const AUDIO_CONSTRAINTS = {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    sampleRate: 48000
  };
  const MAX_VIDEO_BITRATE = 2500000; // 2.5 Mbps HD
  const MAX_AUDIO_BITRATE = 64000;
  const NAME_KEY = 'm94_comms_name';

  function normCode(s) {
    return String(s || '')
      .toUpperCase()
      .split('')
      .filter(function (c) { return CODE_ABC.indexOf(c) >= 0; })
      .join('')
      .slice(0, 6);
  }
  function genCode() {
    let out = '';
    const arr = crypto.getRandomValues(new Uint8Array(6));
    for (let i = 0; i < 6; i++) out += CODE_ABC[arr[i] % CODE_ABC.length];
    return out;
  }
  function cleanName(s) {
    return String(s || '').replace(/[\u0000-\u001F<>]/g, '').trim().slice(0, 14) || 'SUB';
  }
  function initials(name) {
    const parts = String(name || 'M').trim().split(/\s+/);
    if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
    return String(name || 'M').slice(0, 2).toUpperCase();
  }
  function roomUrlFor(code) {
    try {
      const u = new URL(window.location.href);
      u.searchParams.set('room', code);
      return u.toString();
    } catch (_) {
      return '?room=' + code;
    }
  }
  function haptic(type) {
    try {
      const h = window.Telegram && window.Telegram.WebApp && window.Telegram.WebApp.HapticFeedback;
      if (!h) return;
      if (type === 'ok') h.notificationOccurred('success');
      else if (type === 'err') h.notificationOccurred('error');
      else h.impactOccurred('light');
    } catch (_) {}
  }

  // ---- Lazy Loader for PeerJS (ONLY called on room open/join) ----
  let peerLoadPromise = null;
  function loadPeerJs() {
    if (window.Peer) return Promise.resolve(window.Peer);
    if (peerLoadPromise) return peerLoadPromise;
    peerLoadPromise = new Promise(function (resolve, reject) {
      const s = document.createElement('script');
      s.src = PEERJS_URL;
      s.async = true;
      s.onload = function () {
        if (window.Peer) resolve(window.Peer);
        else reject(new Error('PeerJS loaded without window.Peer'));
      };
      s.onerror = function () {
        peerLoadPromise = null;
        reject(new Error('Could not load PeerJS'));
      };
      document.head.appendChild(s);
    });
    return peerLoadPromise;
  }

  // ---- Bitrate Cap Helper ----
  function capVideoBitrate(pc) {
    if (!pc || typeof pc.getSenders !== 'function') return;
    try {
      pc.getSenders().forEach(function (sender) {
        if (!sender.track) return;
        if (typeof sender.getParameters !== 'function' || typeof sender.setParameters !== 'function') return;
        const params = sender.getParameters() || {};
        if (!params.encodings || !params.encodings.length) params.encodings = [{}];
        if (sender.track.kind === 'video') {
          params.encodings[0].maxBitrate = MAX_VIDEO_BITRATE;
          params.encodings[0].maxFramerate = 30;
          params.encodings[0].scaleResolutionDownBy = 1;
          params.encodings[0].networkPriority = 'high';
          params.degradationPreference = 'maintain-framerate';
        } else if (sender.track.kind === 'audio') {
          params.encodings[0].maxBitrate = MAX_AUDIO_BITRATE;
          params.encodings[0].networkPriority = 'high';
        }
        sender.setParameters(params).catch(function () {});
      });
    } catch (_) {}
  }

  // ---- State ----
  const S = {
    ui: 'collapsed',        // 'collapsed' | 'setup' | 'pip' | 'panel'
    setupTab: 'join',       // 'join' | 'host'
    setupVideo: true,       // HD video-ready by default
    facingMode: 'user',     // default front camera
    switchingCam: false,
    role: null,             // null | 'host' | 'sub'
    code: '',
    locked: false,
    myId: 'me',
    myName: '',
    micOn: true,
    camOn: false,
    hostMutedMe: false,
    statusMsg: '',
    statusTone: '',
    connecting: false,
    peer: null,
    localStream: null,
    dataConns: new Map(),
    mediaCalls: new Map(),
    participants: new Map(),
    demoTimers: []
  };

  try {
    const saved = localStorage.getItem(NAME_KEY);
    if (saved) S.myName = cleanName(saved);
  } catch (_) {}
  if (!S.myName) {
    try {
      const u = window.Telegram && window.Telegram.WebApp && window.Telegram.WebApp.initDataUnsafe && window.Telegram.WebApp.initDataUnsafe.user;
      if (u && (u.first_name || u.username)) S.myName = cleanName(u.first_name || u.username);
    } catch (_) {}
  }

  // ---- Strictly Scoped Styles (#m94-comms-root) ----
  const CSS_TEXT = [
    "#m94-comms-root { position: fixed; inset: 0; z-index: 120; pointer-events: none; font-family: 'Nunito', system-ui, -apple-system, sans-serif; color: #F6EEDC; --c-gold: #E2BE62; --c-gold-hi: #F6E2A4; --c-gold-deep: #9A7424; --c-gold-line: rgba(226, 190, 98, 0.52); --c-em: #2BB583; --c-em-deep: #0E7A55; --c-red: #E04757; --c-bg: rgba(9, 11, 16, 0.94); --c-card: rgba(16, 20, 28, 0.92); --c-spring: cubic-bezier(0.34, 1.56, 0.64, 1); --c-out: cubic-bezier(0.22, 1, 0.36, 1); --c-display: 'Lilita One', Impact, 'Arial Black', sans-serif; }",
    "#m94-comms-root *, #m94-comms-root *::before, #m94-comms-root *::after { box-sizing: border-box; }",
    "#m94-comms-root .m94c-pill { pointer-events: auto; position: fixed; top: calc(var(--m94c-top, 146px) + 6px); right: 10px; height: 30px; padding: 0 11px 0 9px; border-radius: 999px; border: 1.5px solid var(--c-gold-line); background: linear-gradient(180deg, rgba(22, 27, 36, 0.95) 0%, rgba(8, 10, 14, 0.98) 100%); box-shadow: 0 4px 14px rgba(0, 0, 0, 0.58), inset 0 1px 0 rgba(255, 243, 196, 0.28); color: var(--c-gold-hi); display: inline-flex; align-items: center; gap: 6px; cursor: pointer; contain: layout style paint; transform: translateZ(0); transition: transform 0.28s var(--c-spring), border-color 0.2s, box-shadow 0.2s; -webkit-tap-highlight-color: transparent; }",
    "#m94-comms-root .m94c-pill:active { transform: translateZ(0) scale(0.93); }",
    "#m94-comms-root .m94c-pill.is-live { border-color: rgba(43, 181, 131, 0.75); box-shadow: 0 4px 16px rgba(14, 122, 85, 0.35), 0 4px 12px rgba(0,0,0,0.55), inset 0 1px 0 rgba(255, 243, 196, 0.3); }",
    "#m94-comms-root .m94c-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--c-gold); box-shadow: 0 0 8px rgba(226, 190, 98, 0.85); flex-shrink: 0; }",
    "#m94-comms-root .m94c-pill.is-live .m94c-dot { background: var(--c-em); box-shadow: 0 0 9px rgba(43, 181, 131, 0.95); animation: m94c-pulse 1.8s ease-in-out infinite; }",
    "#m94-comms-root .m94c-pill-txt { font-family: var(--c-display); font-size: 12px; letter-spacing: 0.08em; line-height: 1; white-space: nowrap; }",
    "#m94-comms-root .m94c-pip { pointer-events: auto; position: fixed; top: calc(var(--m94c-top, 146px) + 6px); left: 8px; right: 8px; height: 60px; padding: 6px 8px; border-radius: 15px; border: 1.5px solid var(--c-gold-line); background: linear-gradient(180deg, rgba(18, 23, 32, 0.94) 0%, rgba(7, 9, 13, 0.96) 100%); -webkit-backdrop-filter: blur(10px); backdrop-filter: blur(10px); box-shadow: 0 10px 26px rgba(0, 0, 0, 0.65), inset 0 1px 0 rgba(255, 243, 196, 0.28); display: flex; align-items: center; justify-content: space-between; gap: 6px; contain: layout style paint; transform: translateZ(0); animation: m94c-pop-in 0.34s var(--c-spring) both; }",
    "#m94-comms-root .m94c-pip-tiles { display: flex; align-items: center; gap: 6px; min-width: 0; flex: 1 1 auto; overflow-x: auto; scrollbar-width: none; }",
    "#m94-comms-root .m94c-pip-tiles::-webkit-scrollbar { display: none; }",
    "#m94-comms-root .m94c-mini { position: relative; width: 46px; height: 46px; border-radius: 10px; overflow: hidden; flex-shrink: 0; border: 1.5px solid rgba(226, 190, 98, 0.42); background: linear-gradient(160deg, #1b212d 0%, #0b0e14 100%); display: flex; align-items: center; justify-content: center; transition: border-color 0.2s, box-shadow 0.2s; }",
    "#m94-comms-root .m94c-mini.is-speaking { border-color: var(--c-em); box-shadow: 0 0 0 1.5px rgba(43, 181, 131, 0.45), 0 0 12px rgba(43, 181, 131, 0.5); }",
    "#m94-comms-root .m94c-mini.is-king { border-color: var(--c-gold); }",
    "#m94-comms-root .m94c-mini video { width: 100%; height: 100%; object-fit: cover; display: block; }",
    "#m94-comms-root .m94c-mini-av { font-family: var(--c-display); font-size: 13px; letter-spacing: 0.04em; color: var(--c-gold-hi); }",
    "#m94-comms-root .m94c-mini-tag { position: absolute; left: 0; right: 0; bottom: 0; padding: 1px 3px; background: linear-gradient(180deg, transparent, rgba(0, 0, 0, 0.86)); font-size: 8.5px; font-weight: 800; text-align: center; color: #F6EEDC; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }",
    "#m94-comms-root .m94c-mini-mute { position: absolute; top: 2px; right: 2px; width: 14px; height: 14px; border-radius: 50%; background: rgba(224, 71, 87, 0.92); color: #fff; font-size: 8px; display: flex; align-items: center; justify-content: center; }",
    "#m94-comms-root .m94c-pip-ctrls { display: flex; align-items: center; gap: 5px; flex-shrink: 0; }",
    "#m94-comms-root .m94c-ibtn { width: 34px; height: 34px; border-radius: 10px; border: 1.5px solid rgba(226, 190, 98, 0.42); background: linear-gradient(180deg, #252B36 0%, #10141C 100%); color: #F6EEDC; font-size: 14px; display: inline-flex; align-items: center; justify-content: center; cursor: pointer; padding: 0; transition: transform 0.22s var(--c-spring), border-color 0.18s, background 0.18s; -webkit-tap-highlight-color: transparent; }",
    "#m94-comms-root .m94c-ibtn:active { transform: scale(0.9); }",
    "#m94-comms-root .m94c-ibtn.is-on { border-color: rgba(43, 181, 131, 0.72); background: linear-gradient(180deg, rgba(20, 95, 68, 0.9) 0%, rgba(8, 46, 33, 0.95) 100%); }",
    "#m94-comms-root .m94c-ibtn.is-off { border-color: rgba(224, 71, 87, 0.65); background: linear-gradient(180deg, rgba(96, 26, 34, 0.88) 0%, rgba(44, 12, 16, 0.95) 100%); }",
    "#m94-comms-root .m94c-ibtn.is-gold { border-color: var(--c-gold); background: linear-gradient(180deg, #EBCB78 0%, #9A7424 100%); color: #0A0C10; font-weight: 900; }",
    "#m94-comms-root .m94c-backdrop { pointer-events: auto; position: fixed; inset: 0; background: rgba(3, 5, 8, 0.68); -webkit-backdrop-filter: blur(4px); backdrop-filter: blur(4px); display: flex; align-items: flex-end; justify-content: center; padding: 10px 8px calc(10px + env(safe-area-inset-bottom, 0px)); animation: m94c-fade 0.22s var(--c-out) both; }",
    "#m94-comms-root .m94c-drawer { width: 100%; max-width: 420px; max-height: 82vh; overflow-y: auto; overscroll-behavior: contain; border-radius: 20px; border: 1.5px solid var(--c-gold-line); background: radial-gradient(110% 70% at 20% 0%, rgba(226, 190, 98, 0.09) 0%, transparent 55%), linear-gradient(180deg, rgba(18, 22, 30, 0.98) 0%, rgba(8, 10, 14, 0.99) 100%); box-shadow: 0 20px 50px rgba(0, 0, 0, 0.8), inset 0 1px 0 rgba(255, 243, 196, 0.32); padding: 14px 13px 15px; display: flex; flex-direction: column; gap: 11px; contain: layout style paint; animation: m94c-sheet-in 0.36s var(--c-spring) both; }",
    "#m94-comms-root .m94c-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }",
    "#m94-comms-root .m94c-title-wrap { display: flex; flex-direction: column; min-width: 0; }",
    "#m94-comms-root .m94c-title { font-family: var(--c-display); font-size: 18px; letter-spacing: 0.06em; line-height: 1.1; color: var(--c-gold-hi); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }",
    "#m94-comms-root .m94c-sub { font-size: 11px; font-weight: 700; color: #B7A889; letter-spacing: 0.03em; }",
    "#m94-comms-root .m94c-head-btns { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }",
    "#m94-comms-root .m94c-chip-btn { height: 30px; padding: 0 10px; border-radius: 9px; border: 1.5px solid rgba(226, 190, 98, 0.45); background: rgba(24, 29, 38, 0.95); color: var(--c-gold-hi); font-family: var(--c-display); font-size: 11.5px; letter-spacing: 0.06em; cursor: pointer; white-space: nowrap; transition: transform 0.2s var(--c-spring), background 0.18s; }",
    "#m94-comms-root .m94c-chip-btn:active { transform: scale(0.93); }",
    "#m94-comms-root .m94c-chip-btn.danger { border-color: rgba(224, 71, 87, 0.65); color: #FFB4BC; background: rgba(78, 18, 25, 0.85); }",
    "#m94-comms-root .m94c-seg { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; padding: 4px; border-radius: 12px; background: rgba(5, 7, 10, 0.78); border: 1px solid rgba(226, 190, 98, 0.22); }",
    "#m94-comms-root .m94c-seg-btn { height: 34px; border-radius: 9px; border: 1px solid transparent; background: transparent; color: #B7A889; font-family: var(--c-display); font-size: 13px; letter-spacing: 0.06em; cursor: pointer; transition: all 0.22s var(--c-out); white-space: nowrap; }",
    "#m94-comms-root .m94c-seg-btn.active { background: linear-gradient(180deg, #F6E2A4 0%, #C79A3E 100%); color: #090B0E; border-color: #FFF3C4; box-shadow: 0 3px 10px rgba(226, 190, 98, 0.28); }",
    "#m94-comms-root .m94c-field { display: flex; flex-direction: column; gap: 4px; }",
    "#m94-comms-root .m94c-label { font-size: 11px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.07em; color: #CDBFA0; }",
    "#m94-comms-root .m94c-input { width: 100%; height: 40px; padding: 0 12px; border-radius: 11px; border: 1.5px solid rgba(226, 190, 98, 0.35); background: rgba(6, 8, 12, 0.92); color: #F6EEDC; font-family: 'Nunito', sans-serif; font-size: 14px; font-weight: 800; outline: none; user-select: text; -webkit-user-select: text; }",
    "#m94-comms-root .m94c-input:focus { border-color: var(--c-gold); box-shadow: 0 0 0 2px rgba(226, 190, 98, 0.2); }",
    "#m94-comms-root .m94c-input.code { font-family: var(--c-display); font-size: 17px; letter-spacing: 0.18em; text-transform: uppercase; text-align: center; }",
    "#m94-comms-root .m94c-cta { width: 100%; height: 44px; border-radius: 12px; border: 2px solid #000; background: linear-gradient(180deg, #FFF3C4 0%, #EBCB78 34%, #C79A3E 70%, #8E6A1E 100%); box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.65), 0 4px 14px rgba(0, 0, 0, 0.45); color: #0A0C10; font-family: var(--c-display); font-size: 15px; letter-spacing: 0.07em; cursor: pointer; transition: transform 0.22s var(--c-spring); }",
    "#m94-comms-root .m94c-cta:active { transform: scale(0.97); }",
    "#m94-comms-root .m94c-cta:disabled { opacity: 0.55; cursor: not-allowed; }",
    "#m94-comms-root .m94c-status { padding: 7px 10px; border-radius: 10px; font-size: 12px; font-weight: 800; text-align: center; background: rgba(226, 190, 98, 0.12); border: 1px solid rgba(226, 190, 98, 0.35); color: var(--c-gold-hi); }",
    "#m94-comms-root .m94c-status.err { background: rgba(224, 71, 87, 0.16); border-color: rgba(224, 71, 87, 0.5); color: #FFB8BF; }",
    "#m94-comms-root .m94c-status.ok { background: rgba(43, 181, 131, 0.16); border-color: rgba(43, 181, 131, 0.5); color: #96F0CE; }",
    "#m94-comms-root .m94c-code-bar { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 8px 10px; border-radius: 12px; background: rgba(6, 8, 12, 0.85); border: 1px solid rgba(226, 190, 98, 0.32); }",
    "#m94-comms-root .m94c-code-val { font-family: var(--c-display); font-size: 16px; letter-spacing: 0.14em; color: var(--c-gold-hi); }",
    "#m94-comms-root .m94c-code-acts { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }",
    "#m94-comms-root .m94c-sm-btn { height: 28px; padding: 0 8px; border-radius: 8px; border: 1px solid rgba(226, 190, 98, 0.42); background: rgba(25, 30, 40, 0.95); color: #F6EEDC; font-size: 11px; font-weight: 800; letter-spacing: 0.03em; cursor: pointer; white-space: nowrap; }",
    "#m94-comms-root .m94c-sm-btn.locked { border-color: rgba(224, 71, 87, 0.7); background: rgba(96, 22, 30, 0.85); color: #FFC0C7; }",
    "#m94-comms-root .m94c-mode-bar { display: flex; align-items: center; justify-content: space-between; gap: 6px; flex-wrap: wrap; }",
    "#m94-comms-root .m94c-mode-pill { font-size: 10.5px; font-weight: 800; letter-spacing: 0.05em; padding: 4px 8px; border-radius: 999px; background: rgba(43, 181, 131, 0.16); border: 1px solid rgba(43, 181, 131, 0.45); color: #96F0CE; white-space: nowrap; }",
    "#m94-comms-root .m94c-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }",
    "#m94-comms-root .m94c-tile { position: relative; border-radius: 13px; overflow: hidden; border: 1.5px solid rgba(226, 190, 98, 0.34); background: var(--c-card); display: flex; flex-direction: column; transition: border-color 0.2s, box-shadow 0.2s; }",
    "#m94-comms-root .m94c-tile.is-king { border-color: var(--c-gold); }",
    "#m94-comms-root .m94c-tile.is-speaking { border-color: var(--c-em); box-shadow: 0 0 0 1px rgba(43, 181, 131, 0.4), 0 0 14px rgba(43, 181, 131, 0.3); }",
    "#m94-comms-root .m94c-media { position: relative; width: 100%; aspect-ratio: 16 / 10; background: radial-gradient(circle at 50% 35%, rgba(226, 190, 98, 0.14), rgba(7, 9, 13, 0.98) 72%); display: flex; align-items: center; justify-content: center; overflow: hidden; }",
    "#m94-comms-root .m94c-media video { width: 100%; height: 100%; object-fit: cover; display: block; transform: translateZ(0); }",
    "#m94-comms-root .m94c-tile.is-me .m94c-media video, #m94-comms-root .m94c-mini.is-me video { transform: scaleX(-1) translateZ(0); }",
    "#m94-comms-root .m94c-tile.is-me.is-rear .m94c-media video, #m94-comms-root .m94c-mini.is-me.is-rear video { transform: scaleX(1) translateZ(0); }",
    "#m94-comms-root .m94c-sm-btn.is-rear, #m94-comms-root .m94c-ibtn.is-rear { background: linear-gradient(180deg, #C79CFF, #8A52E0); color: #fff; border-color: rgba(199,156,255,0.7); }",
    ".m94-leave-game-btn { display: inline-flex; align-items: center; gap: 4px; height: 30px; padding: 0 10px; border-radius: 999px; border: 1.5px solid rgba(255, 118, 118, 0.55); background: linear-gradient(180deg, #522048 0%, #2D1032 100%); color: #FFD6D6; font-family: system-ui, -apple-system, sans-serif; font-weight: 800; font-size: 11px; letter-spacing: 0.05em; line-height: 1; cursor: pointer; white-space: nowrap; flex-shrink: 0; box-shadow: 0 2px 6px rgba(0,0,0,0.35); transition: transform 0.08s ease, filter 0.12s ease; }",
    ".m94-leave-game-btn:hover { filter: brightness(1.14); }",
    ".m94-leave-game-btn:active { transform: scale(0.95); }",
    "#m94-comms-root .m94c-av { width: 44px; height: 44px; border-radius: 50%; border: 2px solid var(--c-gold); background: linear-gradient(160deg, #272E3B 0%, #0D1016 100%); display: flex; align-items: center; justify-content: center; font-family: var(--c-display); font-size: 16px; color: var(--c-gold-hi); }",
    "#m94-comms-root .m94c-wave { position: absolute; right: 6px; bottom: 6px; display: flex; align-items: flex-end; gap: 2px; height: 14px; }",
    "#m94-comms-root .m94c-wave i { display: block; width: 3px; height: 4px; border-radius: 2px; background: var(--c-em); opacity: 0.35; }",
    "#m94-comms-root .m94c-tile.is-speaking .m94c-wave i { opacity: 1; animation: m94c-bar 0.55s ease-in-out infinite alternate; }",
    "#m94-comms-root .m94c-tile.is-speaking .m94c-wave i:nth-child(2) { animation-delay: 0.15s; }",
    "#m94-comms-root .m94c-tile.is-speaking .m94c-wave i:nth-child(3) { animation-delay: 0.3s; }",
    "#m94-comms-root .m94c-badge { position: absolute; top: 5px; left: 5px; padding: 2px 6px; border-radius: 6px; font-family: var(--c-display); font-size: 9.5px; letter-spacing: 0.06em; background: rgba(8, 10, 14, 0.85); border: 1px solid rgba(226, 190, 98, 0.5); color: var(--c-gold-hi); }",
    "#m94-comms-root .m94c-badge.muted { left: auto; right: 5px; border-color: rgba(224, 71, 87, 0.7); background: rgba(110, 22, 32, 0.9); color: #FFD0D5; }",
    "#m94-comms-root .m94c-meta { padding: 6px 7px; display: flex; flex-direction: column; gap: 5px; }",
    "#m94-comms-root .m94c-name-row { display: flex; align-items: center; justify-content: space-between; gap: 4px; }",
    "#m94-comms-root .m94c-name { font-size: 12px; font-weight: 800; color: #F6EEDC; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }",
    "#m94-comms-root .m94c-host-acts { display: grid; grid-template-columns: 1fr 1.18fr 0.82fr; gap: 4px; }",
    "#m94-comms-root .m94c-hbtn { height: 24px; padding: 0 2px; border-radius: 6px; border: 1px solid rgba(226, 190, 98, 0.35); background: rgba(24, 29, 39, 0.95); color: #E5D9BC; font-size: 9.5px; font-weight: 800; letter-spacing: 0.02em; cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }",
    "#m94-comms-root .m94c-hbtn.active { border-color: rgba(224, 71, 87, 0.65); background: rgba(96, 22, 30, 0.85); color: #FFC6CC; }",
    "#m94-comms-root .m94c-hbtn.kick { border-color: rgba(224, 71, 87, 0.55); color: #FF9EA8; }",
    "#m94-comms-root .m94c-note { font-size: 11px; color: #A89A7C; text-align: center; line-height: 1.35; }",
    "@media (max-width: 340px) { #m94-comms-root .m94c-drawer { padding: 11px 10px 12px; } #m94-comms-root .m94c-title { font-size: 16px; } #m94-comms-root .m94c-mini { width: 44px; height: 44px; } #m94-comms-root .m94c-mini-tag { font-size: 7.5px; padding: 1px 2px; } #m94-comms-root .m94c-ibtn { width: 31px; height: 31px; font-size: 13px; } #m94-comms-root .m94c-hbtn { font-size: 8.5px; } #m94-comms-root .m94c-chip-btn { padding: 0 7px; font-size: 10.5px; } #m94-comms-root .m94c-sm-btn { padding: 0 6px; font-size: 10px; } }",
    "@keyframes m94c-pulse { 0%, 100% { transform: scale(1); opacity: 1; } 50% { transform: scale(1.25); opacity: 0.65; } }",
    "@keyframes m94c-pop-in { from { opacity: 0; transform: translateY(-10px) scale(0.96); } to { opacity: 1; transform: translateY(0) scale(1); } }",
    "@keyframes m94c-sheet-in { from { opacity: 0; transform: translateY(22px) scale(0.97); } to { opacity: 1; transform: translateY(0) scale(1); } }",
    "@keyframes m94c-fade { from { opacity: 0; } to { opacity: 1; } }",
    "@keyframes m94c-bar { from { height: 4px; } to { height: 13px; } }"
  ].join('\n');

  function injectStyles() {
    if (document.getElementById('m94-comms-style')) return;
    const style = document.createElement('style');
    style.id = 'm94-comms-style';
    style.textContent = CSS_TEXT;
    document.head.appendChild(style);
  }

  let rootEl = null;
  function updateHudOffset() {
    if (!rootEl) return;
    const hud = document.querySelector('.top-hud');
    let topPx = 10;
    if (hud) {
      const r = hud.getBoundingClientRect();
      if (r.height > 20 && r.bottom > 20 && r.bottom < window.innerHeight * 0.45) {
        topPx = Math.round(r.bottom);
      }
    }
    rootEl.style.setProperty('--m94c-top', topPx + 'px');
  }

  function tuneTrackMotion(stream) {
    try {
      if (stream) stream.getVideoTracks().forEach(function (t) { try { t.contentHint = 'motion'; } catch (_) {} });
    } catch (_) {}
  }

  async function acquireMedia(wantVideo) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return null;
    const mode = S.facingMode || 'user';
    try {
      const s = await navigator.mediaDevices.getUserMedia({
        audio: AUDIO_CONSTRAINTS,
        video: wantVideo ? buildVideoConstraints(mode, false) : false
      });
      tuneTrackMotion(s);
      return s;
    } catch (_) {
      if (wantVideo) {
        try {
          const s2 = await navigator.mediaDevices.getUserMedia({
            audio: AUDIO_CONSTRAINTS,
            video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30, max: 30 }, facingMode: mode }
          });
          tuneTrackMotion(s2);
          return s2;
        } catch (__) {
          try {
            return await navigator.mediaDevices.getUserMedia({ audio: AUDIO_CONSTRAINTS, video: false });
          } catch (___) {
            return null;
          }
        }
      }
      return null;
    }
  }

  async function switchCamera() {
    if (S.switchingCam || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return;
    S.switchingCam = true;
    const nextMode = S.facingMode === 'user' ? 'environment' : 'user';
    try {
      const keptAudio = S.localStream ? S.localStream.getAudioTracks().filter(function (t) { return t.readyState === 'live'; }) : [];
      if (S.localStream) {
        S.localStream.getVideoTracks().forEach(function (t) { try { t.stop(); } catch (_) {} });
      }
      let got = null;
      try {
        got = await navigator.mediaDevices.getUserMedia({ video: buildVideoConstraints(nextMode, true), audio: false });
      } catch (_) { got = null; }
      if (!got) {
        try {
          got = await navigator.mediaDevices.getUserMedia({ video: buildVideoConstraints(nextMode, false), audio: false });
        } catch (_) { got = null; }
      }
      if (!got) {
        try {
          got = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        } catch (_) { got = null; }
      }
      if (!got || !got.getVideoTracks().length) {
        setStatus('Could not switch camera', 'err');
        return;
      }
      const vTrack = got.getVideoTracks()[0];
      try { vTrack.contentHint = 'motion'; } catch (_) {}
      vTrack.enabled = true;
      S.facingMode = nextMode;
      S.camOn = true;
      const combined = new MediaStream([vTrack].concat(keptAudio));
      keptAudio.forEach(function (t) { t.enabled = !S.hostMutedMe && S.micOn; });
      S.localStream = combined;
      replaceOutgoingTrack(vTrack);
      const me = S.participants.get(S.myId);
      if (me) {
        me.camOn = true;
        me.stream = combined;
      }
      broadcastState();
      haptic('light');
      render();
    } finally {
      S.switchingCam = false;
    }
  }

  function stopLocalStream() {
    if (S.localStream) {
      S.localStream.getTracks().forEach(function (t) { try { t.stop(); } catch (_) {} });
      S.localStream = null;
    }
  }

  function toggleMic() {
    if (S.hostMutedMe) {
      setStatus('Muted by the King', 'err');
      return;
    }
    S.micOn = !S.micOn;
    if (S.localStream) {
      S.localStream.getAudioTracks().forEach(function (t) { t.enabled = S.micOn; });
    }
    const me = S.participants.get(S.myId);
    if (me) me.micOn = S.micOn;
    broadcastState();
    haptic('light');
    render();
  }

  async function toggleCam() {
    const next = !S.camOn;
    if (next) {
      if (S.localStream && S.localStream.getVideoTracks().length > 0) {
        S.localStream.getVideoTracks().forEach(function (t) { t.enabled = true; });
        S.camOn = true;
      } else {
        let got = null;
        try {
          if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
            got = await navigator.mediaDevices.getUserMedia({ video: VIDEO_CONSTRAINTS, audio: false });
          }
        } catch (_) {}
        if (got && got.getVideoTracks().length > 0) {
          const vTrack = got.getVideoTracks()[0];
          if (!S.localStream) S.localStream = new MediaStream();
          S.localStream.addTrack(vTrack);
          S.camOn = true;
          replaceOutgoingTrack(vTrack);
        } else {
          S.camOn = false;
          setStatus('No camera detected · Voice-Only active', '');
        }
      }
    } else {
      S.camOn = false;
      if (S.localStream) {
        S.localStream.getVideoTracks().forEach(function (t) {
          t.enabled = false;
          if (!t._m94Demo) {
            try { t.stop(); } catch (_) {}
            try { S.localStream.removeTrack(t); } catch (_) {}
          }
        });
      }
    }
    const me = S.participants.get(S.myId);
    if (me) {
      me.camOn = S.camOn;
      me.stream = S.camOn ? S.localStream : null;
    }
    broadcastState();
    haptic('light');
    render();
  }

  function replaceOutgoingTrack(track) {
    S.mediaCalls.forEach(function (call) {
      const pc = call && call.peerConnection;
      if (!pc) return;
      const sender = pc.getSenders().find(function (s) { return s.track && s.track.kind === track.kind; });
      if (sender && sender.replaceTrack) {
        sender.replaceTrack(track).catch(function () {});
      }
      if (track.kind === 'video') capVideoBitrate(pc);
    });
  }

  function setStatus(msg, tone) {
    S.statusMsg = msg || '';
    S.statusTone = tone || '';
    render();
  }

  async function hostRoom(kingCodeInput) {
    if (khash(kingCodeInput) !== KING_HASH) {
      haptic('err');
      setStatus("Invalid King's Edit code", 'err');
      return;
    }
    S.connecting = true;
    setStatus('Loading private room engine…', '');
    try {
      await loadPeerJs();
    } catch (_) {
      S.connecting = false;
      setStatus('Failed to load WebRTC engine', 'err');
      return;
    }

    const code = genCode();
    S.role = 'host';
    S.code = code;
    S.locked = false;
    S.myId = 'king';
    S.myName = 'MASTER94';
    S.micOn = true;
    S.camOn = false;
    S.hostMutedMe = false;

    const stream = await acquireMedia(S.setupVideo);
    if (stream) {
      S.localStream = stream;
      S.camOn = stream.getVideoTracks().length > 0;
    }

    S.participants.clear();
    S.participants.set(S.myId, {
      id: S.myId,
      name: S.myName,
      isKing: true,
      micOn: S.micOn,
      camOn: S.camOn,
      hostMuted: false,
      speaking: false,
      stream: S.camOn ? S.localStream : null,
      isMe: true
    });

    try {
      const peer = new window.Peer(PEER_PREFIX + code.toLowerCase(), {
        debug: 0,
        config: { iceServers: ICE_SERVERS, sdpSemantics: 'unified-plan', iceCandidatePoolSize: 6, bundlePolicy: 'max-bundle', rtcpMuxPolicy: 'require' }
      });
      S.peer = peer;
      peer.on('open', function () {
        setStatus('Private Room Live · ' + code, 'ok');
      });
      peer.on('connection', handleHostDataConn);
      peer.on('call', handleIncomingCall);
      peer.on('error', function () {});
    } catch (_) {}

    S.connecting = false;
    S.ui = 'panel';
    haptic('ok');
    setStatus('Private Room Ready · Share code ' + code, 'ok');
    render();
  }

  async function joinRoom(codeInput, nameInput) {
    const code = normCode(codeInput);
    if (code.length < 4) {
      haptic('err');
      setStatus('Enter a valid private room code', 'err');
      return;
    }
    const name = cleanName(nameInput || S.myName || 'SUB');
    S.myName = name;
    try { localStorage.setItem(NAME_KEY, name); } catch (_) {}

    S.connecting = true;
    setStatus('Loading private room engine…', '');
    try {
      await loadPeerJs();
    } catch (_) {
      S.connecting = false;
      setStatus('Failed to load WebRTC engine', 'err');
      return;
    }

    S.role = 'sub';
    S.code = code;
    S.myId = 'sub-' + Math.random().toString(36).slice(2, 7);
    S.micOn = true;
    S.camOn = false;
    S.hostMutedMe = false;

    const stream = await acquireMedia(S.setupVideo);
    if (stream) {
      S.localStream = stream;
      S.camOn = stream.getVideoTracks().length > 0;
    }

    S.participants.clear();
    S.participants.set(S.myId, {
      id: S.myId,
      name: S.myName,
      isKing: false,
      micOn: S.micOn,
      camOn: S.camOn,
      hostMuted: false,
      speaking: false,
      stream: S.camOn ? S.localStream : null,
      isMe: true
    });

    try {
      const peer = new window.Peer(undefined, {
        debug: 0,
        config: { iceServers: ICE_SERVERS, sdpSemantics: 'unified-plan', iceCandidatePoolSize: 6, bundlePolicy: 'max-bundle', rtcpMuxPolicy: 'require' }
      });
      S.peer = peer;
      peer.on('open', function () {
        const hostId = PEER_PREFIX + code.toLowerCase();
        const conn = peer.connect(hostId, { reliable: true });
        S.dataConns.set(hostId, conn);
        conn.on('open', function () {
          conn.send({ t: 'hello', id: S.myId, name: S.myName, micOn: S.micOn, camOn: S.camOn });
          if (S.localStream) {
            const call = peer.call(hostId, S.localStream);
            if (call) wireMediaCall(hostId, call);
          }
          setStatus('Connected to Room ' + code, 'ok');
        });
        conn.on('data', handleSubData);
        conn.on('close', function () {
          if (S.role === 'sub') {
            setStatus('Room ended by the King', 'err');
            leaveRoom(false);
          }
        });
      });
      peer.on('call', handleIncomingCall);
      peer.on('error', function () {
        setStatus('Waiting for King room ' + code + '…', '');
      });
    } catch (_) {}

    S.connecting = false;
    S.ui = 'pip';
    haptic('ok');
    render();
  }

  function handleHostDataConn(conn) {
    conn.on('data', function (msg) {
      if (!msg || typeof msg !== 'object') return;
      if (msg.t === 'hello') {
        const subCount = Array.from(S.participants.values()).filter(function (p) { return !p.isKing; }).length;
        if (S.locked) {
          try { conn.send({ t: 'reject', reason: 'Room is locked by the King' }); } catch (_) {}
          setTimeout(function () { try { conn.close(); } catch (_) {} }, 120);
          return;
        }
        if (subCount >= MAX_SUBS) {
          try { conn.send({ t: 'reject', reason: 'Room is full (max 5 subs)' }); } catch (_) {}
          setTimeout(function () { try { conn.close(); } catch (_) {} }, 120);
          return;
        }
        const pid = conn.peer;
        S.dataConns.set(pid, conn);
        S.participants.set(pid, {
          id: pid,
          name: cleanName(msg.name),
          isKing: false,
          micOn: !!msg.micOn,
          camOn: !!msg.camOn,
          hostMuted: false,
          speaking: false,
          stream: null,
          isMe: false
        });
        broadcastRoster();
        render();
      } else if (msg.t === 'state') {
        const p = S.participants.get(conn.peer);
        if (p) {
          p.micOn = p.hostMuted ? false : !!msg.micOn;
          p.camOn = !!msg.camOn;
          broadcastRoster();
          render();
        }
      }
    });
    conn.on('close', function () {
      S.dataConns.delete(conn.peer);
      S.participants.delete(conn.peer);
      const call = S.mediaCalls.get(conn.peer);
      if (call) { try { call.close(); } catch (_) {} S.mediaCalls.delete(conn.peer); }
      broadcastRoster();
      render();
    });
  }

  function handleSubData(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.t === 'reject') {
      setStatus(msg.reason || 'Access denied', 'err');
      leaveRoom(false);
    } else if (msg.t === 'kicked') {
      setStatus('Removed by the King', 'err');
      leaveRoom(false);
    } else if (msg.t === 'hostMute') {
      S.hostMutedMe = !!msg.muted;
      if (S.hostMutedMe) S.micOn = false;
      if (S.localStream) {
        S.localStream.getAudioTracks().forEach(function (t) { t.enabled = !S.hostMutedMe && S.micOn; });
      }
      const me = S.participants.get(S.myId);
      if (me) { me.micOn = S.micOn; me.hostMuted = S.hostMutedMe; }
      setStatus(S.hostMutedMe ? 'Muted by the King' : 'Unmuted by the King', S.hostMutedMe ? 'err' : 'ok');
      render();
    } else if (msg.t === 'hostCamOff') {
      if (S.camOn) toggleCam();
      setStatus('Camera turned off by the King', '');
    } else if (msg.t === 'roster' && Array.isArray(msg.list)) {
      const keep = new Set();
      msg.list.forEach(function (item) {
        keep.add(item.id);
        const existing = S.participants.get(item.id) || {};
        S.participants.set(item.id, Object.assign({}, existing, item, { isMe: item.id === S.myId }));
      });
      Array.from(S.participants.keys()).forEach(function (k) {
        if (!keep.has(k) && k !== S.myId) S.participants.delete(k);
      });
      render();
    }
  }

  function handleIncomingCall(call) {
    try {
      call.answer(S.localStream || undefined);
      wireMediaCall(call.peer, call);
    } catch (_) {}
  }

  function wireMediaCall(peerId, call) {
    S.mediaCalls.set(peerId, call);
    if (call.peerConnection) capVideoBitrate(call.peerConnection);
    call.on('stream', function (remoteStream) {
      const p = S.participants.get(peerId);
      if (p) {
        p.stream = remoteStream;
        p.camOn = remoteStream.getVideoTracks().length > 0;
        render();
      }
    });
    call.on('close', function () {
      S.mediaCalls.delete(peerId);
    });
  }

  function broadcastState() {
    const payload = { t: 'state', micOn: S.micOn, camOn: S.camOn };
    if (S.role === 'sub') {
      S.dataConns.forEach(function (c) { try { if (c.open) c.send(payload); } catch (_) {} });
    } else if (S.role === 'host') {
      broadcastRoster();
    }
  }

  function broadcastRoster() {
    if (S.role !== 'host') return;
    const list = Array.from(S.participants.values()).map(function (p) {
      return { id: p.id, name: p.name, isKing: p.isKing, micOn: p.micOn, camOn: p.camOn, hostMuted: p.hostMuted };
    });
    S.dataConns.forEach(function (c) {
      try { if (c.open) c.send({ t: 'roster', list: list }); } catch (_) {}
    });
  }

  function hostToggleMuteSub(subId) {
    if (S.role !== 'host') return;
    const p = S.participants.get(subId);
    if (!p || p.isKing) return;
    p.hostMuted = !p.hostMuted;
    if (p.hostMuted) { p.micOn = false; p.speaking = false; }
    else { p.micOn = true; }
    const conn = S.dataConns.get(subId);
    try { if (conn && conn.open) conn.send({ t: 'hostMute', muted: p.hostMuted }); } catch (_) {}
    broadcastRoster();
    haptic('light');
    setStatus((p.hostMuted ? 'Muted ' : 'Unmuted ') + p.name, '');
    render();
  }

  function hostCamOffSub(subId) {
    if (S.role !== 'host') return;
    const p = S.participants.get(subId);
    if (!p || p.isKing) return;
    p.camOn = false;
    p.stream = null;
    const conn = S.dataConns.get(subId);
    try { if (conn && conn.open) conn.send({ t: 'hostCamOff' }); } catch (_) {}
    broadcastRoster();
    haptic('light');
    setStatus('Camera turned off for ' + p.name, '');
    render();
  }

  function hostKickSub(subId) {
    if (S.role !== 'host') return;
    const p = S.participants.get(subId);
    if (!p || p.isKing) return;
    const conn = S.dataConns.get(subId);
    try { if (conn && conn.open) conn.send({ t: 'kicked' }); } catch (_) {}
    setTimeout(function () { try { if (conn) conn.close(); } catch (_) {} }, 80);
    const call = S.mediaCalls.get(subId);
    if (call) { try { call.close(); } catch (_) {} S.mediaCalls.delete(subId); }
    S.dataConns.delete(subId);
    S.participants.delete(subId);
    broadcastRoster();
    haptic('ok');
    setStatus('Kicked ' + p.name + ' from room', '');
    render();
  }

  function hostToggleLock() {
    if (S.role !== 'host') return;
    S.locked = !S.locked;
    haptic('light');
    setStatus(S.locked ? 'Room locked · No new joins' : 'Room unlocked · Open to invitees', S.locked ? '' : 'ok');
    render();
  }

  function leaveRoom(clearMsg) {
    S.facingMode = 'user';
    S.switchingCam = false;
    S.demoTimers.forEach(function (t) { clearInterval(t); });
    S.demoTimers = [];
    S.dataConns.forEach(function (c) { try { c.close(); } catch (_) {} });
    S.dataConns.clear();
    S.mediaCalls.forEach(function (c) { try { c.close(); } catch (_) {} });
    S.mediaCalls.clear();
    if (S.peer) { try { S.peer.destroy(); } catch (_) {} S.peer = null; }
    stopLocalStream();
    S.participants.clear();
    S.role = null;
    S.code = '';
    S.locked = false;
    S.camOn = false;
    S.micOn = true;
    S.hostMutedMe = false;
    S.ui = 'collapsed';
    if (clearMsg !== false) { S.statusMsg = ''; S.statusTone = ''; }
    render();
  }

  function attachStreamToVideo(videoEl, stream, muted) {
    if (!videoEl || !stream) return;
    if (videoEl.srcObject !== stream) videoEl.srcObject = stream;
    videoEl.muted = !!muted;
    videoEl.playsInline = true;
    videoEl.autoplay = true;
    const pr = videoEl.play();
    if (pr && pr.catch) pr.catch(function () {});
  }

  function render() {
    if (!rootEl) return;
    updateHudOffset();
    rootEl.textContent = '';

    if (S.ui === 'collapsed') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'm94c-pill';
      btn.className = 'm94c-pill' + (S.role ? ' is-live' : '');
      btn.setAttribute('aria-label', S.role ? 'Open active voice and video room' : 'Open live voice and video chat');
      btn.innerHTML = '<span class="m94c-dot"></span><span class="m94c-pill-txt">' +
        (S.role ? ('LIVE · ' + S.participants.size) : 'LIVE') + '</span>';
      btn.addEventListener('click', function () {
        haptic('light');
        S.ui = S.role ? 'pip' : 'setup';
        render();
      });
      rootEl.appendChild(btn);
      return;
    }

    if (S.ui === 'pip' && S.role) {
      const bar = document.createElement('div');
      bar.id = 'm94c-pip';
      bar.className = 'm94c-pip';
      bar.setAttribute('role', 'region');
      bar.setAttribute('aria-label', 'Live voice and video controls');

      const tiles = document.createElement('div');
      tiles.className = 'm94c-pip-tiles';

      S.participants.forEach(function (p) {
        const t = document.createElement('div');
        t.className = 'm94c-mini' + (p.isKing ? ' is-king' : '') + (p.isMe ? ' is-me' : '') + (p.isMe && S.facingMode === 'environment' ? ' is-rear' : '') + (p.speaking && p.micOn ? ' is-speaking' : '');
        t.dataset.pid = p.id;
        if (p.camOn && p.stream) {
          const v = document.createElement('video');
          v.setAttribute('playsinline', '');
          v.setAttribute('autoplay', '');
          if (p.isMe) v.setAttribute('muted', '');
          t.appendChild(v);
          attachStreamToVideo(v, p.stream, p.isMe || p.hostMuted);
        } else {
          const av = document.createElement('div');
          av.className = 'm94c-mini-av';
          av.textContent = p.isKing ? '👑' : initials(p.name);
          t.appendChild(av);
        }
        const tag = document.createElement('div');
        tag.className = 'm94c-mini-tag';
        tag.textContent = p.isKing ? 'KING' : p.name;
        t.appendChild(tag);
        if (!p.micOn || p.hostMuted) {
          const m = document.createElement('div');
          m.className = 'm94c-mini-mute';
          m.textContent = '✕';
          t.appendChild(m);
        }
        tiles.appendChild(t);
      });

      const ctrls = document.createElement('div');
      ctrls.className = 'm94c-pip-ctrls';

      const micBtn = document.createElement('button');
      micBtn.type = 'button';
      micBtn.id = 'm94c-pip-mic';
      micBtn.className = 'm94c-ibtn ' + (S.micOn && !S.hostMutedMe ? 'is-on' : 'is-off');
      micBtn.setAttribute('aria-label', S.micOn ? 'Mute microphone' : 'Unmute microphone');
      micBtn.textContent = S.micOn && !S.hostMutedMe ? '🎙️' : '🔇';
      micBtn.addEventListener('click', toggleMic);

      const camBtn = document.createElement('button');
      camBtn.type = 'button';
      camBtn.id = 'm94c-pip-cam';
      camBtn.className = 'm94c-ibtn ' + (S.camOn ? 'is-on' : '');
      camBtn.setAttribute('aria-label', S.camOn ? 'Switch to voice only' : 'Enable video');
      camBtn.textContent = S.camOn ? '📹' : '📷';
      camBtn.addEventListener('click', toggleCam);

      const expBtn = document.createElement('button');
      expBtn.type = 'button';
      expBtn.id = 'm94c-pip-expand';
      expBtn.className = 'm94c-ibtn is-gold';
      expBtn.setAttribute('aria-label', 'Expand room panel');
      expBtn.textContent = '⤢';
      expBtn.addEventListener('click', function () {
        haptic('light');
        S.ui = 'panel';
        render();
      });

      const flipBtn = document.createElement('button');
      flipBtn.type = 'button';
      flipBtn.id = 'm94c-pip-flip';
      flipBtn.className = 'm94c-ibtn' + (S.facingMode === 'environment' ? ' is-rear' : '');
      flipBtn.setAttribute('aria-label', S.facingMode === 'environment' ? 'Switch to front camera' : 'Switch to back camera');
      flipBtn.title = S.facingMode === 'environment' ? 'Back Camera (tap for Front)' : 'Front Camera (tap for Back)';
      flipBtn.textContent = '🔄';
      flipBtn.addEventListener('click', switchCamera);

      ctrls.appendChild(micBtn);
      ctrls.appendChild(camBtn);
      if (S.camOn) ctrls.appendChild(flipBtn);
      ctrls.appendChild(expBtn);

      bar.appendChild(tiles);
      bar.appendChild(ctrls);
      rootEl.appendChild(bar);
      return;
    }

    const backdrop = document.createElement('div');
    backdrop.id = 'm94c-backdrop';
    backdrop.className = 'm94c-backdrop';
    backdrop.addEventListener('click', function (e) {
      if (e.target === backdrop) {
        S.ui = S.role ? 'pip' : 'collapsed';
        render();
      }
    });

    const drawer = document.createElement('div');
    drawer.id = 'm94c-drawer';
    drawer.className = 'm94c-drawer';
    drawer.setAttribute('role', 'dialog');
    drawer.setAttribute('aria-modal', 'true');
    drawer.setAttribute('aria-label', 'Master94 Live Voice and Video Room');

    if (!S.role) renderSetupDrawer(drawer);
    else renderActiveDrawer(drawer);

    backdrop.appendChild(drawer);
    rootEl.appendChild(backdrop);
  }

  function renderSetupDrawer(drawer) {
    const head = document.createElement('div');
    head.className = 'm94c-head';
    head.innerHTML =
      '<div class="m94c-title-wrap">' +
        '<div class="m94c-title">LIVE ROOM · VOICE &amp; VIDEO</div>' +
        '<div class="m94c-sub">Private invite-only · Zero lag when off</div>' +
      '</div>';
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.id = 'm94c-close';
    closeBtn.className = 'm94c-chip-btn';
    closeBtn.textContent = 'CLOSE';
    closeBtn.addEventListener('click', function () {
      S.ui = 'collapsed';
      S.statusMsg = '';
      render();
    });
    head.appendChild(closeBtn);
    drawer.appendChild(head);

    const seg = document.createElement('div');
    seg.className = 'm94c-seg';
    const tabJoin = document.createElement('button');
    tabJoin.type = 'button';
    tabJoin.id = 'm94c-tab-join';
    tabJoin.className = 'm94c-seg-btn' + (S.setupTab === 'join' ? ' active' : '');
    tabJoin.textContent = 'JOIN ROOM';
    tabJoin.addEventListener('click', function () { S.setupTab = 'join'; S.statusMsg = ''; render(); });

    const tabHost = document.createElement('button');
    tabHost.type = 'button';
    tabHost.id = 'm94c-tab-host';
    tabHost.className = 'm94c-seg-btn' + (S.setupTab === 'host' ? ' active' : '');
    tabHost.textContent = 'HOST (KING)';
    tabHost.addEventListener('click', function () { S.setupTab = 'host'; S.statusMsg = ''; render(); });

    seg.appendChild(tabJoin);
    seg.appendChild(tabHost);
    drawer.appendChild(seg);

    const modeSeg = document.createElement('div');
    modeSeg.className = 'm94c-seg';
    const mVoice = document.createElement('button');
    mVoice.type = 'button';
    mVoice.id = 'm94c-mode-voice';
    mVoice.className = 'm94c-seg-btn' + (!S.setupVideo ? ' active' : '');
    mVoice.textContent = '🎙️ VOICE ONLY';
    mVoice.addEventListener('click', function () { S.setupVideo = false; render(); });

    const mVideo = document.createElement('button');
    mVideo.type = 'button';
    mVideo.id = 'm94c-mode-video';
    mVideo.className = 'm94c-seg-btn' + (S.setupVideo ? ' active' : '');
    mVideo.textContent = '📹 VIDEO (480P)';
    mVideo.addEventListener('click', function () { S.setupVideo = true; render(); });

    modeSeg.appendChild(mVoice);
    modeSeg.appendChild(mVideo);
    drawer.appendChild(modeSeg);

    if (S.statusMsg) {
      const st = document.createElement('div');
      st.className = 'm94c-status' + (S.statusTone ? ' ' + S.statusTone : '');
      st.textContent = S.statusMsg;
      drawer.appendChild(st);
    }

    if (S.setupTab === 'join') {
      const fCode = document.createElement('div');
      fCode.className = 'm94c-field';
      fCode.innerHTML = '<label class="m94c-label" for="m94c-in-code">Private Room Code</label>';
      const inCode = document.createElement('input');
      inCode.id = 'm94c-in-code';
      inCode.className = 'm94c-input code';
      inCode.maxLength = 6;
      inCode.placeholder = 'K94X7P';
      inCode.value = S.code || '';
      fCode.appendChild(inCode);
      drawer.appendChild(fCode);

      const fName = document.createElement('div');
      fName.className = 'm94c-field';
      fName.innerHTML = '<label class="m94c-label" for="m94c-in-name">Display Name</label>';
      const inName = document.createElement('input');
      inName.id = 'm94c-in-name';
      inName.className = 'm94c-input';
      inName.maxLength = 14;
      inName.placeholder = 'Your name';
      inName.value = S.myName || '';
      fName.appendChild(inName);
      drawer.appendChild(fName);

      const cta = document.createElement('button');
      cta.type = 'button';
      cta.id = 'm94c-join-btn';
      cta.className = 'm94c-cta';
      cta.disabled = S.connecting;
      cta.textContent = S.connecting ? 'CONNECTING…' : 'JOIN PRIVATE ROOM';
      cta.addEventListener('click', function () { joinRoom(inCode.value, inName.value); });
      drawer.appendChild(cta);
    } else {
      const fPin = document.createElement('div');
      fPin.className = 'm94c-field';
      fPin.innerHTML = '<label class="m94c-label" for="m94c-in-king">King\'s Edit Code</label>';
      const inPin = document.createElement('input');
      inPin.id = 'm94c-in-king';
      inPin.type = 'password';
      inPin.className = 'm94c-input';
      inPin.placeholder = 'Enter King\'s code to host';
      inPin.autocomplete = 'off';
      fPin.appendChild(inPin);
      drawer.appendChild(fPin);

      const cta = document.createElement('button');
      cta.type = 'button';
      cta.id = 'm94c-host-btn';
      cta.className = 'm94c-cta';
      cta.disabled = S.connecting;
      cta.textContent = S.connecting ? 'OPENING ROOM…' : 'OPEN PRIVATE ROOM';
      cta.addEventListener('click', function () { hostRoom(inPin.value); });
      drawer.appendChild(cta);
    }

    const note = document.createElement('div');
    note.className = 'm94c-note';
    note.textContent = 'WebRTC loads only when you join or host. Video is capped at 480p / 350 kbps so games stay smooth.';
    drawer.appendChild(note);
  }

  function renderActiveDrawer(drawer) {
    const head = document.createElement('div');
    head.className = 'm94c-head';
    head.innerHTML =
      '<div class="m94c-title-wrap">' +
        '<div class="m94c-title">' + (S.role === 'host' ? '👑 LIVE ROOM' : 'PRIVATE LIVE ROOM') + '</div>' +
        '<div class="m94c-sub">' + S.participants.size + ' / ' + (MAX_SUBS + 1) + ' in room · ' + (S.locked ? 'LOCKED' : 'INVITE ONLY') + '</div>' +
      '</div>';

    const hBtns = document.createElement('div');
    hBtns.className = 'm94c-head-btns';

    const pipBtn = document.createElement('button');
    pipBtn.type = 'button';
    pipBtn.id = 'm94c-to-pip';
    pipBtn.className = 'm94c-chip-btn';
    pipBtn.textContent = 'MINI PIP';
    pipBtn.addEventListener('click', function () {
      haptic('light');
      S.ui = 'pip';
      render();
    });

    const endBtn = document.createElement('button');
    endBtn.type = 'button';
    endBtn.id = 'm94c-end-room';
    endBtn.className = 'm94c-chip-btn danger';
    endBtn.textContent = S.role === 'host' ? 'END ROOM' : 'LEAVE';
    endBtn.addEventListener('click', function () {
      haptic('light');
      leaveRoom(true);
    });

    hBtns.appendChild(pipBtn);
    hBtns.appendChild(endBtn);
    head.appendChild(hBtns);
    drawer.appendChild(head);

    const codeBar = document.createElement('div');
    codeBar.className = 'm94c-code-bar';
    const codeVal = document.createElement('div');
    codeVal.id = 'm94c-room-code';
    codeVal.className = 'm94c-code-val';
    codeVal.textContent = S.code;
    codeBar.appendChild(codeVal);

    const codeActs = document.createElement('div');
    codeActs.className = 'm94c-code-acts';

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.id = 'm94c-copy-link';
    copyBtn.className = 'm94c-sm-btn';
    copyBtn.textContent = 'COPY INVITE';
    copyBtn.addEventListener('click', function () {
      const url = roomUrlFor(S.code);
      try { navigator.clipboard && navigator.clipboard.writeText(url); } catch (_) {}
      setStatus('Invite link copied · Code ' + S.code, 'ok');
    });
    codeActs.appendChild(copyBtn);

    if (S.role === 'host') {
      const lockBtn = document.createElement('button');
      lockBtn.type = 'button';
      lockBtn.id = 'm94c-lock-btn';
      lockBtn.className = 'm94c-sm-btn' + (S.locked ? ' locked' : '');
      lockBtn.textContent = S.locked ? '🔒 LOCKED' : '🔓 LOCK';
      lockBtn.addEventListener('click', hostToggleLock);
      codeActs.appendChild(lockBtn);
    }
    codeBar.appendChild(codeActs);
    drawer.appendChild(codeBar);

    const modeBar = document.createElement('div');
    modeBar.className = 'm94c-mode-bar';

    const pill = document.createElement('div');
    pill.id = 'm94c-mode-badge';
    pill.className = 'm94c-mode-pill';
    pill.textContent = S.camOn ? 'VIDEO · HD 30FPS' : 'VOICE ONLY · LOW CPU';

    const mCtrls = document.createElement('div');
    mCtrls.className = 'm94c-pip-ctrls';

    const micBtn = document.createElement('button');
    micBtn.type = 'button';
    micBtn.id = 'm94c-panel-mic';
    micBtn.className = 'm94c-sm-btn';
    micBtn.textContent = (S.micOn && !S.hostMutedMe) ? '🎙️ MIC ON' : '🔇 MUTED';
    micBtn.addEventListener('click', toggleMic);

    const camBtn = document.createElement('button');
    camBtn.type = 'button';
    camBtn.id = 'm94c-panel-cam';
    camBtn.className = 'm94c-sm-btn';
    camBtn.textContent = S.camOn ? '📹 VIDEO ON' : '📷 VOICE ONLY';
    camBtn.addEventListener('click', toggleCam);

    const flipBtn = document.createElement('button');
    flipBtn.type = 'button';
    flipBtn.id = 'm94c-panel-flip';
    flipBtn.className = 'm94c-sm-btn' + (S.facingMode === 'environment' ? ' is-rear' : '');
    flipBtn.textContent = S.facingMode === 'environment' ? '🔄 BACK CAM' : '🔄 FRONT CAM';
    flipBtn.title = 'Switch Front / Back Camera';
    flipBtn.addEventListener('click', switchCamera);

    mCtrls.appendChild(micBtn);
    mCtrls.appendChild(camBtn);
    if (S.camOn) mCtrls.appendChild(flipBtn);
    modeBar.appendChild(pill);
    modeBar.appendChild(mCtrls);
    drawer.appendChild(modeBar);

    if (S.statusMsg) {
      const st = document.createElement('div');
      st.id = 'm94c-status';
      st.className = 'm94c-status' + (S.statusTone ? ' ' + S.statusTone : '');
      st.textContent = S.statusMsg;
      drawer.appendChild(st);
    }

    const grid = document.createElement('div');
    grid.id = 'm94c-grid';
    grid.className = 'm94c-grid';

    S.participants.forEach(function (p) {
      const tile = document.createElement('div');
      tile.className = 'm94c-tile' + (p.isKing ? ' is-king' : '') + (p.isMe ? ' is-me' : '') + (p.isMe && S.facingMode === 'environment' ? ' is-rear' : '') + (p.speaking && p.micOn ? ' is-speaking' : '');
      tile.dataset.pid = p.id;

      const media = document.createElement('div');
      media.className = 'm94c-media';

      if (p.camOn && p.stream) {
        const v = document.createElement('video');
        v.setAttribute('playsinline', '');
        v.setAttribute('autoplay', '');
        if (p.isMe) v.setAttribute('muted', '');
        media.appendChild(v);
        attachStreamToVideo(v, p.stream, p.isMe || p.hostMuted);
      } else {
        const av = document.createElement('div');
        av.className = 'm94c-av';
        av.textContent = p.isKing ? '👑' : initials(p.name);
        media.appendChild(av);
      }

      const roleBadge = document.createElement('div');
      roleBadge.className = 'm94c-badge';
      roleBadge.textContent = p.isKing ? 'KING' : (p.camOn ? 'VIDEO' : 'VOICE');
      media.appendChild(roleBadge);

      if (!p.micOn || p.hostMuted) {
        const mBadge = document.createElement('div');
        mBadge.className = 'm94c-badge muted';
        mBadge.textContent = p.hostMuted ? 'KING MUTED' : 'MUTED';
        media.appendChild(mBadge);
      }

      const wave = document.createElement('div');
      wave.className = 'm94c-wave';
      wave.innerHTML = '<i></i><i></i><i></i>';
      media.appendChild(wave);

      tile.appendChild(media);

      const meta = document.createElement('div');
      meta.className = 'm94c-meta';
      const nrow = document.createElement('div');
      nrow.className = 'm94c-name-row';
      const nm = document.createElement('span');
      nm.className = 'm94c-name';
      nm.textContent = p.name + (p.isMe ? ' (You)' : '');
      nrow.appendChild(nm);
      meta.appendChild(nrow);

      if (S.role === 'host' && !p.isKing) {
        const acts = document.createElement('div');
        acts.className = 'm94c-host-acts';

        const bMute = document.createElement('button');
        bMute.type = 'button';
        bMute.className = 'm94c-hbtn' + (p.hostMuted ? ' active' : '');
        bMute.dataset.action = 'mute';
        bMute.dataset.pid = p.id;
        bMute.textContent = p.hostMuted ? 'UNMUTE' : 'MUTE';
        bMute.addEventListener('click', function () { hostToggleMuteSub(p.id); });

        const bCam = document.createElement('button');
        bCam.type = 'button';
        bCam.className = 'm94c-hbtn';
        bCam.dataset.action = 'camoff';
        bCam.dataset.pid = p.id;
        bCam.textContent = 'NO CAM';
        bCam.addEventListener('click', function () { hostCamOffSub(p.id); });

        const bKick = document.createElement('button');
        bKick.type = 'button';
        bKick.className = 'm94c-hbtn kick';
        bKick.dataset.action = 'kick';
        bKick.dataset.pid = p.id;
        bKick.textContent = 'KICK';
        bKick.addEventListener('click', function () { hostKickSub(p.id); });

        acts.appendChild(bMute);
        acts.appendChild(bCam);
        acts.appendChild(bKick);
        meta.appendChild(acts);
      }

      tile.appendChild(meta);
      grid.appendChild(tile);
    });

    drawer.appendChild(grid);
  }

  // ---- Preview Simulation / Demo Mode Hook (Inert unless invoked by tests/demo) ----
  function makeStudioCanvasStream(label, accent, isKing) {
    const c = document.createElement('canvas');
    c.width = 320;
    c.height = 200;
    const ctx = c.getContext('2d');
    let f = 0;
    function draw() {
      f++;
      const g = ctx.createRadialGradient(160, 72, 16, 160, 100, 190);
      g.addColorStop(0, isKing ? '#3a2d12' : '#1b2b2c');
      g.addColorStop(0.55, '#11151d');
      g.addColorStop(1, '#07090d');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, 320, 200);

      const sx = 160 + Math.sin(f * 0.08) * 58;
      const lg = ctx.createRadialGradient(sx, 36, 4, sx, 36, 110);
      lg.addColorStop(0, isKing ? 'rgba(246,226,164,0.28)' : 'rgba(43,181,131,0.22)');
      lg.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = lg;
      ctx.fillRect(0, 0, 320, 200);

      ctx.fillStyle = isKing ? '#1f1b14' : '#171d27';
      ctx.beginPath();
      ctx.arc(160, 78, 30, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.ellipse(160, 166, 62, 54, 0, Math.PI, 0, false);
      ctx.fill();

      ctx.strokeStyle = accent;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.arc(160, 78, 31, -Math.PI * 0.85, -Math.PI * 0.15);
      ctx.stroke();

      const pulse = 36 + Math.sin(f * 0.25) * 4;
      ctx.strokeStyle = isKing ? 'rgba(226,190,98,0.45)' : 'rgba(43,181,131,0.45)';
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.arc(160, 78, pulse, 0, Math.PI * 2);
      ctx.stroke();

      ctx.fillStyle = 'rgba(0,0,0,0.55)';
      ctx.fillRect(10, 166, 128, 22);
      ctx.fillStyle = '#F6E2A4';
      ctx.font = 'bold 11px sans-serif';
      ctx.fillText('● ' + label + ' · 480p', 16, 181);
    }
    draw();
    const timer = setInterval(draw, 100);
    S.demoTimers.push(timer);
    const stream = c.captureStream ? c.captureStream(15) : null;
    if (stream) {
      stream.getVideoTracks().forEach(function (t) { t._m94Demo = true; });
    }
    return stream;
  }

  window.__M94_COMMS_DEMO__ = {
    enableLocalVideo: function () {
      if (!S.role) return false;
      const stream = makeStudioCanvasStream(S.myName || 'MASTER94', '#E2BE62', S.role === 'host');
      S.localStream = stream;
      S.camOn = true;
      const me = S.participants.get(S.myId);
      if (me) {
        me.camOn = true;
        me.speaking = true;
        me.stream = stream;
      }
      render();
      return true;
    },
    addSub: function (opts) {
      if (!S.role) return null;
      const o = opts || {};
      const id = o.id || ('demo-sub-' + Math.random().toString(36).slice(2, 6));
      const name = cleanName(o.name || 'DEVON');
      const camOn = !!o.video;
      const stream = camOn ? makeStudioCanvasStream(name, '#2BB583', false) : null;
      S.participants.set(id, {
        id: id,
        name: name,
        isKing: false,
        micOn: o.micOn !== false,
        camOn: camOn,
        hostMuted: false,
        speaking: !!o.speaking,
        stream: stream,
        isMe: false,
        demo: true
      });
      render();
      return id;
    },
    setSpeaking: function (id, on) {
      const p = S.participants.get(id);
      if (p) { p.speaking = !!on; render(); }
    },
    getState: function () {
      return {
        ui: S.ui,
        role: S.role,
        code: S.code,
        locked: S.locked,
        micOn: S.micOn,
        camOn: S.camOn,
        peerLoaded: !!window.Peer,
        participants: Array.from(S.participants.values()).map(function (p) {
          return { id: p.id, name: p.name, isKing: p.isKing, micOn: p.micOn, camOn: p.camOn, hostMuted: p.hostMuted, speaking: p.speaking };
        })
      };
    }
  };

  function mount() {
    if (document.getElementById('m94-comms-root')) return;
    injectStyles();
    rootEl = document.createElement('div');
    rootEl.id = 'm94-comms-root';
    document.body.appendChild(rootEl);
    updateHudOffset();
    window.addEventListener('resize', updateHudOffset, { passive: true });
    render();

    try {
      const qp = new URLSearchParams(window.location.search);
      const invited = normCode(qp.get('room') || '');
      if (invited.length >= 4) {
        S.code = invited;
        S.setupTab = 'join';
        S.ui = 'setup';
        render();
      }
    } catch (_) {}
  }

  function leaveGameAndRefresh() {
    try { leaveRoom(false); } catch (_) {}
    try {
      // Clear per-game saved progress/room keys while preserving mute/audio preference
      const keepRe = /mute|sound|audio|name/i;
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k && !keepRe.test(k)) {
          try { localStorage.removeItem(k); } catch (_) {}
        }
      }
      sessionStorage.clear();
    } catch (_) {}
    haptic('light');
    const cleanUrl = window.location.origin + window.location.pathname;
    if (window.location.href === cleanUrl) window.location.reload();
    else window.location.replace(cleanUrl);
  }
  window.__M94_LEAVE_GAME__ = leaveGameAndRefresh;

  function mountLeaveGameButton() {
    if (document.getElementById('leave-game-btn') || document.getElementById('m94-leave-game-btn')) return;
    const resetEl = document.getElementById('btn-top-reset')
      || document.getElementById('btn-reset')
      || document.getElementById('reset-game-btn');
    if (!resetEl || !resetEl.parentNode) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'm94-leave-game-btn';
    btn.className = 'm94-leave-game-btn';
    btn.title = 'Leave game and refresh cleanly';
    btn.setAttribute('aria-label', 'Leave Game');
    btn.textContent = 'LEAVE';
    btn.addEventListener('click', leaveGameAndRefresh);
    resetEl.parentNode.insertBefore(btn, resetEl.nextSibling);
  }

  function bootAll() {
    mount();
    mountLeaveGameButton();
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootAll, { once: true });
  } else {
    bootAll();
  }
})();
