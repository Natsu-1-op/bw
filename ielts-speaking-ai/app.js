'use strict';

/* =========================================================================
   雅思口语 · 逐题即时过关
   结构：常量 → 存储 → 语音 → 录音 → 模型调用 → 题库与会话 → 练习台
        → 热身 → 收尾与战报 → 抽屉 → 初始化
   ========================================================================= */

(() => {
  const $ = id => document.getElementById(id);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));

  /* ---------------- 常量 ---------------- */
  const KEY_SESSION = 'ielts_speaking_gemini_key';
  const KEY_LOCAL = 'ielts_speaking_gemini_key_local';
  const MODEL_STORAGE = 'ielts_speaking_gemini_model';
  const TTS_MODE_KEY = 'ielts_speaking_tts_mode';
  const TTS_VOICE_KEY = 'ielts_speaking_tts_voice';
  const HIST_KEY = 'ielts_speaking_v2_history';
  const WEAK_KEY = 'ielts_speaking_v2_weakpoints';
  const PRACTICED_KEY = 'ielts_speaking_v2_practiced';
  const SET_KEY = 'ielts_speaking_v2_set';
  const DRAFT_KEY = 'ielts_speaking_v2_draft';
  const IDB_NAME = 'ielts-speaking-ai-recordings';
  const IDB_STORE = 'blobs';
  const DEFAULT_MODEL = 'gemini-3.6-flash';
  const TTS_MODEL = 'gemini-3.8-flash-lite-tts';
  const TTS_VOICES = ['Kore', 'Puck', 'Aoede'];
  const KNOWN_MODELS = ['gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.8-flash'];
  const DEPRECATED_MODEL_MAP = {
    'gemini-2.5-flash': 'gemini-3.6-flash',
    'gemini-2.5-flash-lite': 'gemini-3.5-flash-lite',
    'gemini-2.5-pro': 'gemini-3.8-flash',
  };
  const MAX_HISTORY = 30;
  const MAX_WEAK = 2;
  const MAX_AUDIO = 20;
  const TAG_LABEL = { S1: 'S1 时态', S2: 'S2 语法搭配', S3: 'S3 控时切题', S4: 'S4 发音' };

  /* ---------------- 状态 ---------------- */
  const state = {
    sets: [],
    set: null,
    session: null,
    idx: 0,
    item: null,
    phase: 'idle',        // idle | prep | recording | busy | feedback
    results: [],
    feedback: null,
    firstExposed: null,
    attempt: 0,
    lastTake: null,
    errTake: null,
    timers: [],
    showQ: false,
    pendingFollowUp: null,
    mockBands: null,
    mockSummary: '',
    mockTopFixes: [],
    warmupPoints: [],
  };

  /* ---------------- 小工具 ---------------- */
  function toast(msg, tone = 'info') {
    const box = $('toast');
    box.textContent = String(msg || '');
    box.className = 'toast show' + (tone === 'error' ? ' error' : '');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { box.className = 'toast'; }, 3400);
  }

  const pad = n => String(n).padStart(2, '0');
  const fmtSec = s => pad(Math.floor(Math.max(0, s) / 60)) + ':' + pad(Math.floor(Math.max(0, s) % 60));
  const todayStr = () => {
    const d = new Date();
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  const uniq = arr => Array.from(new Set(arr.filter(Boolean)));
  const after = (ms, fn) => { const t = setTimeout(fn, ms); state.timers.push(t); return t; };
  const clearTimers = () => { state.timers.forEach(clearTimeout); state.timers = []; };

  const store = {
    get(key, fallback) {
      try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; }
      catch (e) { return fallback; }
    },
    set(key, value) {
      try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) {}
    },
    string(key, value) {
      try { localStorage.setItem(key, value); } catch (e) {}
    },
  };

  /* ---------------- Key 与模型 ---------------- */
  // 隐私模式 / 禁用存储的 WebView 里 getItem 会抛 SecurityError，不能让它把整页带崩
  function safeGet(fn, fallback = '') {
    try { return fn() || fallback; } catch (e) { return fallback; }
  }
  const getKey = () => safeGet(() => sessionStorage.getItem(KEY_SESSION)) || safeGet(() => localStorage.getItem(KEY_LOCAL)) || '';
  function getModel() {
    const saved = safeGet(() => localStorage.getItem(MODEL_STORAGE));
    if (!saved) return DEFAULT_MODEL;
    if (DEPRECATED_MODEL_MAP[saved]) {
      const next = DEPRECATED_MODEL_MAP[saved];
      store.string(MODEL_STORAGE, next);
      return next;
    }
    return saved;
  }

  const getTtsMode = () => (safeGet(() => localStorage.getItem(TTS_MODE_KEY)) === 'browser' ? 'browser' : 'ai');
  const getTtsVoice = () => {
    const v = safeGet(() => localStorage.getItem(TTS_VOICE_KEY));
    return TTS_VOICES.includes(v) ? v : 'Kore';
  };

  function refreshStatus() {
    const key = getKey();
    $('key-dot').className = 'dot' + (key ? ' ok' : '');
    $('key-label').textContent = key ? '已配置 API Key' : '未配置 API Key';
    $('model-label').textContent = getModel();
  }

  /* ---------------- 语音 ---------------- */
  let voiceCache = [];
  let audioUrls = [];
  const ttsCache = new Map();
  let ttsAudio = null;
  let ttsUnlocked = false;
  let speakSeq = 0;
  let activeSpeakResolve = null;

  const BAD_VOICE_RE = /Albert|Bad News|Bahh|Bells|Boing|Bubbles|Cellos|Good News|Jester|Organ|Superstar|Trinoids|Whisper|Wobble|Zarvox|Eddy|Flo|Grandma|Grandpa|Reed|Rocko|Sandy|Shelley/i;
  const GOOD_VOICE_RE = /Google UK English|Microsoft (?:Libby|Sonia|Ryan|Maisie)|Serena|Daniel|Martha|Arthur|Kate|Oliver|Stephanie/i;

  function loadVoices() {
    if (!('speechSynthesis' in window)) return;
    voiceCache = window.speechSynthesis.getVoices() || [];
  }

  function voiceScore(v) {
    if (!v || !/^en/i.test(v.lang || '')) return -999;
    const name = v.name || '';
    if (BAD_VOICE_RE.test(name)) return -500;
    let s = 0;
    if (GOOD_VOICE_RE.test(name)) s += 100;
    if (/natural|neural|enhanced|premium|online|google/i.test(name)) s += 40;
    if (/^en[-_]GB/i.test(v.lang)) s += 30;
    else if (/^en[-_]AU/i.test(v.lang)) s += 15;
    else if (/^en[-_]US/i.test(v.lang)) s += 10;
    if (/compact/i.test(name)) s -= 20;
    if (v.localService === false) s += 10;
    return s;
  }

  function pickVoice() {
    if (!voiceCache.length) loadVoices();
    const candidates = voiceCache
      .map(v => ({ v, s: voiceScore(v) }))
      .filter(x => x.s > -200)
      .sort((a, b) => b.s - a.s);
    if (candidates.length) return candidates[0].v;
    return voiceCache.find(v => /^en[-_]GB/i.test(v.lang)) || voiceCache.find(v => /^en/i.test(v.lang)) || null;
  }

  function settleActiveSpeak() {
    if (activeSpeakResolve) {
      const fn = activeSpeakResolve;
      activeSpeakResolve = null;
      fn();
    }
  }

  function stopSpeak() {
    speakSeq += 1;
    if (ttsAudio) {
      try { ttsAudio.pause(); ttsAudio.onended = null; ttsAudio.onerror = null; } catch (e) {}
    }
    if ('speechSynthesis' in window) { try { window.speechSynthesis.cancel(); } catch (e) {} }
    settleActiveSpeak();
  }

  function unlockSpeech() {
    if ('speechSynthesis' in window) {
      try {
        const u = new SpeechSynthesisUtterance(' ');
        u.volume = 0;
        window.speechSynthesis.speak(u);
      } catch (e) {}
    }
    if (!ttsUnlocked && typeof Audio !== 'undefined') {
      try {
        if (!ttsAudio) ttsAudio = new Audio();
        // 极短静音 WAV，确保 iOS Safari 在用户手势后允许异步播放 AI 考官音频
        ttsAudio.src = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';
        ttsAudio.volume = 0;
        const p = ttsAudio.play();
        if (p && p.then) {
          p.then(() => {
            ttsUnlocked = true;
            ttsAudio.pause();
            ttsAudio.volume = 1;
          }).catch(() => { ttsAudio.volume = 1; });
        } else {
          ttsUnlocked = true;
          ttsAudio.volume = 1;
        }
      } catch (e) {}
    }
  }

  function b64ToBytes(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  function audioToBlobUrl(b64, mimeType) {
    const raw = b64ToBytes(b64);
    const lower = String(mimeType || '').toLowerCase();
    if (!lower || lower.includes('pcm') || lower.includes('l16')) {
      const m = lower.match(/rate=(\d+)/);
      const sampleRate = m ? Number(m[1]) : 24000;
      const buf = new ArrayBuffer(44 + raw.length);
      const view = new DataView(buf);
      const writeStr = (off, s) => { for (let i = 0; i < s.length; i += 1) view.setUint8(off + i, s.charCodeAt(i)); };
      writeStr(0, 'RIFF');
      view.setUint32(4, 36 + raw.length, true);
      writeStr(8, 'WAVE');
      writeStr(12, 'fmt ');
      view.setUint32(16, 16, true);
      view.setUint16(20, 1, true);
      view.setUint16(22, 1, true);
      view.setUint32(24, sampleRate, true);
      view.setUint32(28, sampleRate * 2, true);
      view.setUint16(32, 2, true);
      view.setUint16(34, 16, true);
      writeStr(36, 'data');
      view.setUint32(40, raw.length, true);
      new Uint8Array(buf, 44).set(raw);
      return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
    }
    return URL.createObjectURL(new Blob([raw], { type: mimeType.split(';')[0] }));
  }

  async function fetchTtsUrl(text, voice, keyOverride = '') {
    const cacheKey = `${voice}::${text}`;
    if (ttsCache.has(cacheKey)) return ttsCache.get(cacheKey);
    const key = keyOverride || getKey();
    if (!key) throw new Error('未填写 API Key');
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(TTS_MODEL)}:generateContent`;
    const body = {
      contents: [{ role: 'user', parts: [{ text }] }],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
      },
    };
    const { res, data } = await postOnce({ url, key, body, timeoutMs: 15000 });
    if (!res.ok) {
      const msg = (data && data.error && data.error.message) || ('HTTP ' + res.status);
      throw new Error(msg);
    }
    const parts = ((data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || []);
    const inline = parts.find(p => p && p.inlineData && p.inlineData.data);
    if (!inline) throw new Error('模型未返回音频');
    const blobUrl = audioToBlobUrl(inline.inlineData.data, inline.inlineData.mimeType || 'audio/L16;rate=24000');
    if (ttsCache.size >= 40) {
      const firstKey = ttsCache.keys().next().value;
      const oldUrl = ttsCache.get(firstKey);
      ttsCache.delete(firstKey);
      try { URL.revokeObjectURL(oldUrl); } catch (e) {}
    }
    ttsCache.set(cacheKey, blobUrl);
    return blobUrl;
  }

  function speakBrowser(text, { rate = 0.96, seq = speakSeq } = {}) {
    const body = String(text || '').trim();
    if (!body || !('speechSynthesis' in window)) return Promise.resolve();
    return new Promise(resolve => {
      if (seq !== speakSeq) { resolve(); return; }
      let done = false;
      const fin = () => {
        if (!done) {
          done = true;
          if (activeSpeakResolve === fin) activeSpeakResolve = null;
          resolve();
        }
      };
      activeSpeakResolve = fin;
      try {
        window.speechSynthesis.cancel();
        const u = new SpeechSynthesisUtterance(body);
        u.lang = 'en-GB';
        u.rate = rate;
        const v = pickVoice();
        if (v) u.voice = v;
        u.onend = fin;
        u.onerror = fin;
        // Chrome 偶尔不触发 onend，按字数兜底，避免录音永远不开始
        setTimeout(fin, Math.min(24000, 1400 + body.length * 95));
        window.speechSynthesis.speak(u);
      } catch (e) { fin(); }
    });
  }

  async function speakAi(text, { rate = 1, voice = getTtsVoice(), key = '', seq = speakSeq } = {}) {
    const audioUrl = await fetchTtsUrl(text, voice, key);
    if (seq !== speakSeq) return;
    if (!ttsAudio) ttsAudio = new Audio();
    return new Promise((resolve, reject) => {
      let done = false;
      const fin = (err) => {
        if (done) return;
        done = true;
        clearTimeout(guard);
        ttsAudio.onended = null;
        ttsAudio.onerror = null;
        if (activeSpeakResolve === resolveOk) activeSpeakResolve = null;
        if (err) reject(err);
        else resolve();
      };
      const resolveOk = () => fin(null);
      activeSpeakResolve = resolveOk;
      const guard = setTimeout(() => fin(null), Math.min(26000, 2000 + text.length * 105));
      ttsAudio.pause();
      ttsAudio.src = audioUrl;
      ttsAudio.volume = 1;
      ttsAudio.playbackRate = Math.max(0.85, Math.min(1.15, Number(rate) || 1));
      ttsAudio.onended = () => fin(null);
      ttsAudio.onerror = () => fin(new Error('音频播放失败'));
      const p = ttsAudio.play();
      if (p && p.catch) p.catch(e => fin(e || new Error('自动播放受限')));
    });
  }

  function speak(text, { rate = 0.96, mode = '', voice = '', key = '', onFallback = null } = {}) {
    const body = String(text || '').trim();
    if (!body) return Promise.resolve();
    stopSpeak();
    const mySeq = speakSeq;
    const useMode = mode || getTtsMode();
    const useKey = key || getKey();
    if (useMode === 'ai' && useKey) {
      return speakAi(body, { rate: rate < 0.95 ? 0.95 : 1, voice: voice || getTtsVoice(), key: useKey, seq: mySeq }).catch(err => {
        if (mySeq !== speakSeq) return;
        if (typeof onFallback === 'function') onFallback(err);
        return speakBrowser(body, { rate, seq: mySeq });
      });
    }
    return speakBrowser(body, { rate, seq: mySeq });
  }

  /* ---------------- 录音 ---------------- */
  let micStream = null;
  let micPending = null;
  let micClosed = false;
  let rec = null;

  function pickMime() {
    if (typeof MediaRecorder === 'undefined') return '';
    const list = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4', 'audio/aac'];
    if (typeof MediaRecorder.isTypeSupported !== 'function') return '';
    return list.find(t => MediaRecorder.isTypeSupported(t)) || '';
  }

  async function ensureStream() {
    if (micStream && micStream.getTracks().some(t => t.readyState === 'live')) return micStream;
    // 预授权和真正开录可能同时发生，必须共用同一个 getUserMedia，否则会多留一条活着的麦克风轨道
    if (micPending) return micPending;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('当前浏览器不支持录音，请用 Safari 或 Chrome 打开。');
    }
    micClosed = false;
    micPending = (async () => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
        // 等待授权期间用户可能已经退出，别把麦克风留亮
        if (micClosed) {
          stream.getTracks().forEach(t => t.stop());
          throw new Error('麦克风已关闭。');
        }
        micStream = stream;
        return stream;
      } catch (e) {
        if (e && e.message === '麦克风已关闭。') throw e;
        throw new Error('无法使用麦克风：请在浏览器里允许录音权限（iOS 建议用 Safari）。');
      } finally {
        micPending = null;
      }
    })();
    return micPending;
  }

  function stopMic() {
    micClosed = true;
    if (micStream) { micStream.getTracks().forEach(t => t.stop()); micStream = null; }
  }

  function recordOnce({ onTick = null, maxSec = 0 } = {}) {
    return (async () => {
      if (rec) throw new Error('上一次录音还没结束');
      const stream = await ensureStream();
      const mime = pickMime();
      // 语音 48kbps 足够，Full Mock 8 段音频能少一个数量级的体积；
      // 个别浏览器不认这个参数会抛错，逐级降级。
      let recorder;
      try {
        recorder = new MediaRecorder(stream, Object.assign({ audioBitsPerSecond: 48000 }, mime ? { mimeType: mime } : {}));
      } catch (e) {
        try {
          recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
        } catch (e2) {
          throw new Error('当前浏览器不支持录音格式，请换 Safari 或 Chrome。');
        }
      }
      const chunks = [];
      const startAt = Date.now();
      const st = { recorder, startAt, stopping: false, discarded: false, ticker: null, onTick };
      st.done = new Promise((resolve, reject) => {
        recorder.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
        recorder.onerror = () => reject(new Error('录音出错，请重试。'));
        recorder.onstop = () => {
          clearInterval(st.ticker);
          const durationSec = Math.max(0, Math.round((Date.now() - startAt) / 1000));
          const type = (recorder.mimeType || mime || 'audio/mp4').split(';')[0];
          const blob = new Blob(chunks, { type });
          if (rec === st) rec = null;
          resolve({ blob, mimeType: type, durationSec, discarded: !!st.discarded });
        };
      });
      rec = st;
      recorder.start(250);
      st.ticker = setInterval(() => {
        const sec = (Date.now() - startAt) / 1000;
        if (typeof onTick === 'function') onTick(sec);
        if (maxSec && sec >= maxSec && !st.stopping) requestStop();
      }, 100);
      return st.done;
    })();
  }

  function requestStop() {
    if (!rec || rec.stopping) return;
    rec.stopping = true;
    try { rec.recorder.stop(); } catch (e) {}
  }
  function discardRecording() {
    if (!rec) return;
    rec.discarded = true;
    requestStop();
  }
  const isRecording = () => !!(rec && rec.recorder && rec.recorder.state === 'recording');

  async function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        const s = String(reader.result || '');
        const i = s.indexOf(',');
        resolve(i >= 0 ? s.slice(i + 1) : s);
      };
      reader.onerror = () => reject(new Error('读取录音失败'));
      reader.readAsDataURL(blob);
    });
  }

  /* ---------------- IndexedDB 录音库 ---------------- */
  let dbPromise = null;
  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(resolve => {
      if (typeof indexedDB === 'undefined') return resolve(null);
      let req;
      try { req = indexedDB.open(IDB_NAME); } catch (e) { return resolve(null); }
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE, { keyPath: 'key' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    });
    return dbPromise;
  }

  async function saveAudio(blob) {
    const db = await openDb();
    if (!db || !blob) return '';
    const key = 'r-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put({ key, blob, createdAt: Date.now() });
        tx.oncomplete = resolve;
        tx.onerror = reject;
      });
      const all = await listAudio(999);
      all.slice(MAX_AUDIO).forEach(item => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).delete(item.key);
      });
      return key;
    } catch (e) { return ''; }
  }

  async function getAudio(key) {
    const db = await openDb();
    if (!db || !key) return null;
    try {
      return await new Promise(resolve => {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const req = tx.objectStore(IDB_STORE).get(key);
        req.onsuccess = () => resolve(req.result && req.result.blob ? req.result.blob : null);
        req.onerror = () => resolve(null);
      });
    } catch (e) { return null; }
  }

  async function listAudio(limit = MAX_AUDIO) {
    const db = await openDb();
    if (!db) return [];
    try {
      return await new Promise(resolve => {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const req = tx.objectStore(IDB_STORE).getAll();
        req.onsuccess = () => {
          const rows = (req.result || []).filter(r => r && r.blob);
          rows.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
          resolve(rows.slice(0, limit));
        };
        req.onerror = () => resolve([]);
      });
    } catch (e) { return []; }
  }

  /* ---------------- 模型调用 ---------------- */
  function parseJson(raw) {
    let text = String(raw || '').trim();
    text = text.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
    try { return JSON.parse(text); } catch (e) {}
    const i = text.indexOf('{');
    const j = text.lastIndexOf('}');
    if (i >= 0 && j > i) {
      try { return JSON.parse(text.slice(i, j + 1)); } catch (e) {}
    }
    throw new Error('模型返回的 JSON 解析失败，请重试一次。');
  }

  function buildBody(parts, system, temperature, thinkingConfig) {
    const generationConfig = { temperature, responseMimeType: 'application/json' };
    if (thinkingConfig) generationConfig.thinkingConfig = thinkingConfig;
    const body = { contents: [{ role: 'user', parts }], generationConfig };
    if (system) body.systemInstruction = { parts: [{ text: system }] };
    return body;
  }

  async function postOnce({ url, key, body, timeoutMs }) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify(body),
        signal: ac.signal,
      });
      const data = await res.json().catch(() => ({}));
      return { res, data };
    } catch (e) {
      throw new Error(e && e.name === 'AbortError'
        ? '请求超时：模型没回应，检查代理后重试。'
        : '网络失败：请确认代理/VPN 覆盖 generativelanguage.googleapis.com。');
    } finally {
      clearTimeout(timer);
    }
  }

  async function callGemini({ parts, system = '', temperature = 0.25, timeoutMs = 90000, model = '' }) {
    const key = getKey();
    if (!key) throw new Error('请先在设置里填入 Gemini API Key。');
    const m = model || getModel();
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m)}:generateContent`;

    // Gemini 3 flash 系列默认用低思考提速；不支持或自定义模型报 400 时自动去掉 thinkingConfig 重试。
    const preferLowThinking = m.startsWith('gemini-3.') && m.includes('flash') && !m.includes('lite');
    const plan = preferLowThinking ? [{ thinkingLevel: 'LOW' }, null] : [null];

    let lastErr = null;
    for (let i = 0; i < plan.length; i += 1) {
      const thinkingConfig = plan[i];
      const { res, data } = await postOnce({
        url, key, timeoutMs,
        body: buildBody(parts, system, temperature, thinkingConfig),
      });
      if (res.ok) {
        const raw = ((data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [])
          .map(p => p.text || '').join('').trim();
        if (!raw) throw new Error('模型没有返回内容，请重试。');
        return parseJson(raw);
      }
      const msg = (data && data.error && data.error.message) || ('HTTP ' + res.status);
      lastErr = new Error(`模型调用失败（${res.status}）：${msg}`);
      const retryable = res.status === 400 && !!thinkingConfig;
      if (!retryable) throw lastErr;
    }
    throw lastErr;
  }

  /* ---------------- 提示词 ---------------- */
  const EXAMINER_SYSTEM = [
    '你是雅思口语考官兼教练，服务于一位四维都是 6.0、目标 6.5 的中国考生。',
    '你听到的是一段真实录音（不是转写文本），发音判断必须基于你听到的声音。',
    '',
    '【硬性要求】',
    '1. transcript 逐字转写你听到的内容：保留 uh / um / 重复 / 自我更正 / 半截句；不得补全、不得改写、不得替考生纠错；实在听不清写 [unclear]。',
    '2. 把本段录音里所有会影响 6.5 的真实硬伤全部找出来，不设条数上限，按严重程度从高到低排入数组；每条只写 1 句核心错因，不凑数也不漏抓；没有硬伤则返回空数组 []。',
    '3. evidence 必须是 transcript 里逐字出现的原话片段（3–12 个词），不得改写；fix 是改对后的安全句，保留考生原来的意思和细节。',
    '4. natural65 是考生能一口说出来的口语升级句：8–16 词，沿用考生原话的人称和内容，不用书面长难句、不用生僻词、不堆从句。',
    '5. pronTip 只在一个实词被听成另一个词时给出，写清「哪个词 → 应读成 /音/」；正常中国口音不记。',
    '6. 只输出一个 JSON 对象，不要 markdown 代码块，不要多余文字。中文只出现在 issue 与点评里。',
    '',
    '【标签定义】',
    'S1 时态滑坡：讲日常习惯、普遍事实时滑成过去时（-ed），或讲过去经历时漏过去式。',
    'S2 语法与基础搭配：情态动词后接过去式、漏介词、泛指多加 the、比较级最高级错、主谓一致错。',
    'S3 控时与切题：Part 1 超过 30 秒、首句没直接回答题干，或卡顿成串语义反复。',
    'S4 发音清晰度：实词因重音或吞音被听成另一个词。',
  ].join('\n');

  function singlePrompt(item, followUp) {
    const lines = [];
    if (item.part === 2) {
      lines.push('【Part 2 题卡】' + item.question);
      if (item.bullets && item.bullets.length) lines.push('要点：' + item.bullets.join(' / '));
    } else {
      lines.push(`【Part ${item.part}】题目：${item.question}`);
    }
    if (item.stage === 'followup') {
      lines.push(item.parentQuestion
        ? `上一题你问的是：${item.parentQuestion}；考生答完你追问了：${item.question}。这一条是对追问的回答。`
        : '这一条是考生对你上一句追问的回答。');
    }
    lines.push(
      '请听完这段录音后返回：',
      '{',
      '  "transcript": "逐字稿",',
      '  "fillerCount": 0,',
      '  "answeredDirectly": true,',
      '  "mustFix": [{"tag": "S1|S2|S3|S4", "issue": "中文一句话说清错在哪", "evidence": "原话里的错误片段", "fix": "改对后的安全句"}]（不限条数，全部真实硬伤按严重度排序；没有则返回 []）,',
      '  "natural65": "一句 6.5 地道替换",',
      '  "pronTip": "一个词 + 读音提醒" 或 null,',
      followUp ? '  "followUpQuestion": "顺着考生刚才原话里的一个具体观点或漏洞追问一句（英文，不超过 12 词，像真人聊天）",' : '',
      '  "passed": true 或 false',
      '}'
    );
    return lines.filter(Boolean).join('\n');
  }

  function p2Prompt(item) {
    return [
      '【Part 2 题卡】' + item.question,
      item.bullets && item.bullets.length ? '要点：' + item.bullets.join(' / ') : '',
      '请听完这段独白后返回：',
      '{',
      '  "transcript": "逐字稿",',
      '  "fillerCount": 0,',
      '  "mustFix": [{"tag":"S1|S2|S3|S4","issue":"中文一句话说清错在哪","evidence":"原话片段","fix":"改对后的安全句"}]（不限条数，全部真实硬伤按严重度排序；没有则返回 []）,',
      '  "missingBullet": "哪一个要点没展开（英文原句）+ 一句中文提示" 或 null,',
      '  "bridgeSentence": "一句自然的串联句（英文，可用来连接两个要点）",',
      '  "pronTip": "一个词 + 读音提醒" 或 null',
      '}',
    ].filter(Boolean).join('\n');
  }

  function mockPrompt() {
    return [
      '这是一场完整的雅思口语模考录音，按顺序包含 Part 1 四问、Part 2 独白、Part 3 三问。',
      '请逐题听，然后返回：',
      '{',
      '  "bands": {"FC": 6.0, "LR": 6.0, "GRA": 6.0, "P": 6.0},',
      '  "summary": "两句中文总评（先说最该改的一件事）",',
      '  "items": [{"qIndex": 1, "transcript": "逐字稿", "fillerCount": 0, "mustFix": [{"tag":"S1|S2|S3|S4","issue":"中文一句话","evidence":"原话片段","fix":"改对后的安全句"}]}]（mustFix 不限条数，无硬伤给 []）,',
      '  "topFixes": ["这一场最该改的两件事（中文，各一句）"],',
      '  "natural65": ["两句可以直接拿去用的地道替换"]',
      '}',
    ].join('\n');
  }

  function warmupPrompt(points) {
    return [
      '考生正在做旧错热身。他需要改掉下面这些旧错：',
      ...points.map((p, i) => `${i + 1}. ${p.text}`),
      '请听他这段纠正录音，只判断是否真的改对了，返回：',
      '{',
      '  "passed": true 或 false,',
      '  "note": "一句话中文判定（改对了就说对了哪一点；没改对就点出错在哪）",',
      '  "safeSentence": "如果没改对，给一句他能直接照着说的安全句（英文）"',
      '}',
    ].join('\n');
  }

  function sosPrompt(item) {
    return [
      `考生卡壳了，题目是：${item.question}`,
      item.part === 2 && item.bullets ? '要点：' + item.bullets.join(' / ') : '',
      '只给三样东西，帮他开口，不要给整篇稿子：',
      '{',
      '  "keywords": ["3 个英文关键词或短语"],',
      '  "opener": "一句安全的英文开头句（不超过 12 词）",',
      '  "direction": "一句中文提示，告诉他接下来往哪说"',
      '}',
    ].filter(Boolean).join('\n');
  }

  function fixSentencePrompt(f) {
    return [
      '考生正在逐句纠正刚才口语回答里的一处硬伤。',
      `问题类别：${TAG_LABEL[f.tag] || f.tag}`,
      `具体问题：${f.issue}`,
      f.evidence ? `原话错误片段：${f.evidence}` : '',
      f.fix ? `参考安全改法：${f.fix}` : '',
      '请听他重说这一句的录音。只要他把该语法/搭配/发音错误真正改对了、表达自然通顺就算过关（不要求逐字照背参考句）。返回 JSON：',
      '{',
      '  "transcript": "逐字转写他重说的这一句",',
      '  "passed": true 或 false,',
      '  "note": "一句话中文反馈（过关了肯定改对了哪里；没过关点出还差在哪、怎么微调）"',
      '}',
    ].filter(Boolean).join('\n');
  }

  /* ---------------- 诊断调用 ---------------- */
  function normFix(f) {
    if (!f || typeof f !== 'object') return null;
    const raw = String(f.tag || '').toUpperCase();
    const m = raw.match(/S[1-4]/);
    return {
      tag: m ? m[0] : 'S2',
      issue: String(f.issue || '').trim() || '这一处需要改',
      evidence: String(f.evidence || '').trim(),
      fix: String(f.fix || '').trim(),
    };
  }

  function normMustFix(value, max = 0) {
    if (!value) return [];
    const list = Array.isArray(value) ? value : [value];
    const out = list.map(normFix).filter(Boolean);
    return max > 0 ? out.slice(0, max) : out;
  }

  async function callSingle(item, take, { followUp = false } = {}) {
    const b64 = await blobToBase64(take.blob);
    const raw = await callGemini({
      system: EXAMINER_SYSTEM,
      parts: [
        { text: singlePrompt(item, followUp) + `\n（录音实际时长约 ${take.durationSec} 秒）` },
        { inlineData: { mimeType: take.mimeType, data: b64 } },
      ],
    });
    const fixes = normMustFix(raw.mustFix);
    return {
      transcript: String(raw.transcript || '').trim(),
      durationSec: Math.max(take.durationSec, Number(raw.durationSec) || 0),
      fillerCount: Number(raw.fillerCount || 0) || 0,
      answeredDirectly: raw.answeredDirectly !== false,
      fixes,
      natural65: String(raw.natural65 || '').trim(),
      pronTip: raw.pronTip ? String(raw.pronTip).trim() : '',
      followUp: raw.followUpQuestion ? String(raw.followUpQuestion).trim() : '',
      passed: fixes.length === 0,
    };
  }

  async function callP2(item, take) {
    const b64 = await blobToBase64(take.blob);
    const raw = await callGemini({
      system: EXAMINER_SYSTEM,
      parts: [
        { text: p2Prompt(item) + `\n（录音实际时长约 ${take.durationSec} 秒）` },
        { inlineData: { mimeType: take.mimeType, data: b64 } },
      ],
      timeoutMs: 110000,
    });
    const fixes = normMustFix(raw.mustFix);
    return {
      transcript: String(raw.transcript || '').trim(),
      durationSec: Math.max(take.durationSec, Number(raw.durationSec) || 0),
      fillerCount: Number(raw.fillerCount || 0) || 0,
      answeredDirectly: true,
      fixes,
      natural65: String(raw.bridgeSentence || '').trim(),
      pronTip: raw.pronTip ? String(raw.pronTip).trim() : '',
      missingBullet: raw.missingBullet ? String(raw.missingBullet).trim() : '',
      bridge: String(raw.bridgeSentence || '').trim(),
      followUp: '',
      passed: fixes.length === 0,
    };
  }

  async function callMock(results) {
    const parts = [{ text: mockPrompt() }];
    for (const r of results) {
      parts.push({ text: `第 ${r.qIndex} 题（Part ${r.part}）：${r.question}（时长约 ${r.durationSec} 秒）` });
      if (r.blob) {
        const b64 = await blobToBase64(r.blob);
        parts.push({ inlineData: { mimeType: r.mimeType, data: b64 } });
      }
    }
    return callGemini({ system: EXAMINER_SYSTEM, parts, timeoutMs: 180000 });
  }

  /* ---------------- 题库与会话 ---------------- */
  function practicedMap() {
    const m = store.get(PRACTICED_KEY, {});
    return m && typeof m === 'object' ? m : {};
  }

  function markPracticed(setId, mode) {
    const all = practicedMap();
    const row = all[setId] && typeof all[setId] === 'object' ? all[setId] : {};
    row[mode] = todayStr();
    all[setId] = row;
    store.set(PRACTICED_KEY, all);
  }

  function applySet(id) {
    const set = state.sets.find(s => s.id === id) || state.sets[0];
    if (!set) return;
    state.set = set;
    store.string(SET_KEY, set.id);
    $('set-title').textContent = set.id;
    $('set-sub').textContent = `${set.part1.topic} · Part 2: ${set.part2.title}`;
    const done = practicedMap()[set.id] || {};
    const chips = [
      done.p1 ? 'Part 1 ✓' : 'Part 1',
      done.p23 ? 'Part 2+3 ✓' : 'Part 2+3',
      done.mock ? 'Mock ✓' : 'Mock',
    ].map(t => `<span class="mini-badge${t.includes('✓') ? ' done' : ''}">${esc(t)}</span>`);
    $('set-chips').innerHTML = chips.join('');
  }

  function renderSetsSheet() {
    const practiced = practicedMap();
    const groups = {};
    state.sets.forEach(s => { (groups[s.book] = groups[s.book] || []).push(s); });
    const html = Object.keys(groups).sort().map(book => {
      const rows = groups[book].map(s => {
        const done = practiced[s.id] || {};
        const badges = [
          done.p1 ? '<span class="mini-badge done">P1 ✓</span>' : '',
          done.p23 ? '<span class="mini-badge done">P2+3 ✓</span>' : '',
          done.mock ? '<span class="mini-badge done">Mock ✓</span>' : '',
        ].join('');
        return `<button class="set-row" type="button" data-set="${esc(s.id)}" aria-current="${s.id === (state.set && state.set.id)}">
          <span class="sid">${esc(s.id)}</span>
          <span class="stopics">${esc(s.part1.topic)}</span>
          <span class="sbadges">${badges || '<span class="mini-badge">未练</span>'}</span>
        </button>`;
      }).join('');
      return `<p class="group-title">剑桥 ${esc(String(book).replace(/\D/g, ''))}</p>${rows}`;
    }).join('');
    $('sets-body').innerHTML = html + `
      <p class="group-title">自定义</p>
      <textarea id="custom-input" rows="4" placeholder="每行一道题，最多 4 行（按 Part 1 逐题过关练）"></textarea>
      <button id="btn-custom-start" class="ghost small" type="button">用这些题开练</button>`;
  }

  function buildSession(mode) {
    const set = state.set;
    if (!set) throw new Error('题库还没加载好，刷新页面重试。');
    if (mode === 'p1') {
      const qs = (set.part1.questions || []).slice(0, 4);
      return {
        mode,
        setId: set.id,
        setLabel: `${set.id} Part 1 (${set.part1.topic})`,
        items: qs.map((q, i) => ({ part: 1, qIndex: i + 1, question: q, stage: 'main' })),
      };
    }
    if (mode === 'p23') {
      const items = [{
        part: 2,
        qIndex: 1,
        question: set.part2.title,
        bullets: set.part2.bullets || [],
        stage: 'p2',
        needsPrep: true,
        keywords: ['', '', '', ''],
      }];
      (set.part3 || []).slice(0, 2).forEach((t, i) => {
        items.push({
          part: 3,
          qIndex: i + 1,
          question: (t.questions || [])[0] || '',
          topic: t.topic,
          stage: 'seed',
        });
      });
      return { mode, setId: set.id, setLabel: `${set.id} Part 2+3 (${set.part2.title})`, items };
    }
    const items = [];
    (set.part1.questions || []).slice(0, 4).forEach((q, i) => {
      items.push({ part: 1, qIndex: i + 1, question: q, stage: 'main' });
    });
    items.push({
      part: 2,
      qIndex: 5,
      question: set.part2.title,
      bullets: set.part2.bullets || [],
      stage: 'p2',
      needsPrep: true,
    });
    const p3 = [
      (set.part3[0].questions || [])[0],
      (set.part3[1].questions || [])[0],
      (set.part3[0].questions || [])[1] || (set.part3[1].questions || [])[1],
    ].filter(Boolean).slice(0, 3);
    p3.forEach((q, i) => {
      items.push({ part: 3, qIndex: 6 + i, question: q, stage: 'main' });
    });
    return { mode, setId: set.id, setLabel: `${set.id} Full Mock`, items };
  }

  function saveDraft() {
    if (!state.session || $('view-practice').hidden) return;
    const draft = {
      ts: Date.now(),
      session: state.session,
      idx: state.idx,
      results: (state.results || []).map(r => Object.assign({}, r, { blob: undefined })),
      attempt: state.attempt,
      firstExposed: state.firstExposed,
      feedback: state.feedback,
      pendingFollowUp: state.pendingFollowUp,
    };
    store.set(DRAFT_KEY, draft);
  }

  function clearDraft() {
    try { localStorage.removeItem(DRAFT_KEY); } catch (e) {}
    renderResumeCard();
  }

  function renderResumeCard() {
    const box = $('resume-card');
    if (!box) return;
    const draft = store.get(DRAFT_KEY, null);
    if (!draft || !draft.session || !Array.isArray(draft.session.items) || !draft.session.items.length) {
      box.hidden = true;
      return;
    }
    const s = draft.session;
    const total = s.items.length;
    const cur = Math.min(total, (Number(draft.idx) || 0) + 1);
    const done = Array.isArray(draft.results) ? draft.results.length : 0;
    const modeTag = s.mode === 'mock' ? 'Full Mock' : (s.mode === 'p23' ? 'Part 2+3' : 'Part 1');
    $('resume-title').textContent = s.setLabel || s.setId || '上次未完成练习';
    $('resume-sub').textContent = `${modeTag} · 第 ${cur}/${total} 题 · 已答 ${done} 题`;
    box.hidden = false;
  }

  function resumeDraft() {
    const draft = store.get(DRAFT_KEY, null);
    if (!draft || !draft.session || !Array.isArray(draft.session.items) || !draft.session.items.length) {
      clearDraft();
      return;
    }
    if (!getKey()) {
      toast('先填 API Key 才能继续诊断。', 'error');
      openSettings();
      return;
    }
    clearTimers();
    stopSpeak();
    unlockSpeech();
    state.session = draft.session;
    state.idx = Math.max(0, Math.min(draft.session.items.length - 1, Number(draft.idx) || 0));
    state.results = Array.isArray(draft.results) ? draft.results : [];
    state.mockBands = null;
    state.mockSummary = '';
    state.mockTopFixes = [];
    if (draft.session.setId && state.sets.some(x => x.id === draft.session.setId)) {
      applySet(draft.session.setId);
    }
    showView('practice');
    ensureStream().catch(() => {});
    if (draft.feedback && draft.session.mode !== 'mock') {
      const item = state.session.items[state.idx];
      if (item) {
        state.item = item;
        state.attempt = Number(draft.attempt) || 1;
        state.firstExposed = Array.isArray(draft.firstExposed) ? draft.firstExposed : null;
        state.lastTake = null;
        state.errTake = null;
        updateHead();
        renderQuestion(item);
        resetTimer(draft.feedback.durationSec ? `本遍 ${draft.feedback.durationSec} 秒` : '');
        $('prep-box').hidden = true;
        $('record-area').hidden = false;
        $('btn-sos').hidden = false;
        setPhase('idle');
        presentFeedback(item, draft.feedback, null);
        if (draft.pendingFollowUp) state.pendingFollowUp = draft.pendingFollowUp;
        return;
      }
    }
    enterItem();
  }

  function startSession(mode) {
    if (!state.set) { toast('题库还没加载好，稍等或刷新页面。', 'error'); return; }
    if (!getKey()) {
      toast('先填 API Key 才能听音诊断。', 'error');
      openSettings();
      return;
    }
    clearDraft();
    clearTimers();
    stopSpeak();
    unlockSpeech();
    state.session = buildSession(mode);
    state.idx = 0;
    state.results = [];
    state.mockBands = null;
    state.mockSummary = '';
    state.mockTopFixes = [];
    showView('practice');
    // iOS 上把 getUserMedia 提前到点击手势里，避免模考连录时才开始要权限
    ensureStream().catch(() => {});
    enterItem();
  }

  /* ---------------- 练习台 ---------------- */
  function showView(name) {
    ['home', 'practice', 'summary'].forEach(v => { $('view-' + v).hidden = v !== name; });
    window.scrollTo(0, 0);
  }

  function speechText(item) {
    // 题干里的 [Why?] 是提示，不是要念的括号；去掉方括号，TTS 才会自然地说 "Why?"
    const spoken = s => String(s || '').replace(/[[\]]/g, '');
    if (item.part === 2 && item.bullets && item.bullets.length) {
      return `${spoken(item.question)} You should say: ${item.bullets.map(spoken).join(' ')}`;
    }
    return spoken(item.question);
  }

  function metaFor(item) {
    if (item.part === 1) return '盲听；15–25 秒说完（超 30 秒温和提醒收尾）';
    if (item.part === 2) return '先准备，再说 90–120 秒；4 个要点都要碰到';
    if (item.stage === 'followup') return '顺着追问答 15–30 秒，像聊天一样';
    return '20–40 秒；答完会顺着你的原话追问一句';
  }

  function updateHead() {
    const s = state.session;
    const item = state.item;
    const mains = s.items.filter(i => i.part === item.part && i.stage !== 'followup');
    const pos = mains.indexOf(item) + 1;
    const label = s.mode === 'mock'
      ? `MOCK · ${state.idx + 1}/${s.items.length}`
      : (item.stage === 'followup'
        ? `Part 3 · 追问 · ${s.setId}`
        : `Part ${item.part} · ${pos}/${mains.length} · ${s.setId}`);
    $('practice-progress').textContent = label;
    $('practice-chip').textContent = item.part === 2 ? 'PART 2' : `PART ${item.part}`;
  }

  function renderQuestion(item) {
    const noTts = !('speechSynthesis' in window);
    // 没语音合成的浏览器（部分安卓 WebView）在模考里必须能看题面，否则整场无从作答；Part 2 题卡直接展示
    $('q-text').textContent = item.question;
    state.showQ = item.part === 2 || (state.session.mode === 'mock' && noTts);
    $('q-text').hidden = !state.showQ;
    $('btn-toggle-q').textContent = state.showQ ? '隐藏题面' : '显示题面';
    $('btn-toggle-q').hidden = item.part === 2 || (state.session.mode === 'mock' && !noTts);
    $('q-meta').textContent = metaFor(item);
    $('q-bullets').innerHTML = (item.bullets || []).map(b => `<li>${esc(b)}</li>`).join('');
  }

  function setPhase(phase) {
    state.phase = phase;
    const btn = $('btn-record');
    const label = $('record-label');
    const discardBtn = $('btn-discard');
    const sosBtn = $('btn-sos');
    const mock = state.session && state.session.mode === 'mock';
    if (phase === 'idle') {
      btn.dataset.state = 'idle';
      btn.disabled = false;
      label.textContent = '开始录音';
      $('record-area').hidden = false;
      if (discardBtn) discardBtn.hidden = true;
      if (sosBtn) sosBtn.hidden = !!mock;
    } else if (phase === 'recording') {
      btn.dataset.state = mock ? 'mock' : 'recording';
      btn.disabled = false;
      label.textContent = mock ? '答完，下一题' : '结束录音';
      $('record-area').hidden = false;
      if (discardBtn) discardBtn.hidden = !!mock;
      if (sosBtn) sosBtn.hidden = true;
    } else if (phase === 'busy') {
      btn.dataset.state = 'busy';
      btn.disabled = true;
      label.textContent = '诊断中…';
      if (discardBtn) discardBtn.hidden = true;
      if (sosBtn) sosBtn.hidden = true;
    } else if (phase === 'feedback') {
      btn.dataset.state = 'idle';
      btn.disabled = false;
      label.textContent = '开始录音';
      $('record-area').hidden = true;
      $('prep-box').hidden = true;
      if (discardBtn) discardBtn.hidden = true;
      if (sosBtn) sosBtn.hidden = true;
    }
  }

  function paintTimer(sec, item) {
    const limit = limitFor(item);
    const { cls, note } = timerStyle(sec, item);
    const t = $('timer');
    t.textContent = fmtSec(sec);
    t.className = 'timer' + (cls ? ' ' + cls : '');
    $('timer-fill').className = 'timer-fill' + (cls ? ' ' + cls : '');
    $('timer-fill').style.width = Math.min(100, (sec / limit) * 100) + '%';
    $('timer-note').textContent = note;
    $('timer-note').className = 'timer-note' + (cls === 'amber' ? ' amber' : '');
  }

  function resetTimer(note) {
    $('timer').textContent = '00:00';
    $('timer').className = 'timer';
    $('timer-fill').style.width = '0%';
    $('timer-fill').className = 'timer-fill';
    $('timer-note').textContent = note || '点下面按钮开始录音';
    $('timer-note').className = 'timer-note';
  }

  function timerStyle(sec, item) {
    if (item.part === 1 && item.stage !== 'followup') {
      if (sec > 30) return { cls: 'amber', note: '够详细了，可以收尾' };
      if (sec >= 15) return { cls: 'green', note: '达标区间，可以停了' };
      if (sec > 0) return { cls: 'rec', note: '再多说一个细节或原因' };
      return { cls: '', note: '点下面按钮开始录音' };
    }
    if (item.part === 2) {
      if (sec >= 90) return { cls: 'green', note: '够长了，可以收尾' };
      if (sec >= 60) return { cls: 'rec', note: '再撑一会儿，目标 90–120 秒' };
      return { cls: 'rec', note: '说满 90 秒才稳，先讲完 4 个要点' };
    }
    if (sec >= 15) return { cls: sec > 60 ? 'amber' : 'green', note: sec > 60 ? '够详细了，可以收尾' : '可以收尾了' };
    return { cls: 'rec', note: '再补一句原因或例子' };
  }

  function limitFor(item) {
    const mock = state.session && state.session.mode === 'mock';
    if (item.part === 2) return 120;
    if (item.part === 1) return mock ? 45 : 60;
    return mock ? 75 : 60;
  }

  /* ---------------- 进入一题 ---------------- */
  function enterItem() {
    clearTimers();
    if (state.prepTimer) { clearInterval(state.prepTimer); state.prepTimer = null; }
    hideFeedback();
    hideSos();
    state.pendingFollowUp = null;
    state.firstExposed = null;
    state.lastTake = null;
    state.errTake = null;
    state.feedback = null;
    state.attempt = 0;

    const item = state.session.items[state.idx];
    if (!item) { finishSession(); return; }
    state.item = item;
    updateHead();
    renderQuestion(item);
    resetTimer();
    $('prep-box').hidden = true;
    $('record-area').hidden = state.session.mode === 'mock' ? true : false;
    $('btn-sos').hidden = state.session.mode === 'mock';

    if (!item.question) { state.idx++; enterItem(); return; }
    saveDraft();

    if (item.part === 2 && item.needsPrep) {
      startPrep(item);
      return;
    }
    if (state.session.mode === 'mock') {
      setPhase('busy');
      $('record-label').textContent = '听题…';
      speak(speechText(item)).then(() => after(700, () => beginAnswer(item)));
      return;
    }
    setPhase('idle');
    speak(speechText(item));
  }

  /* ---------------- Part 2 准备 ---------------- */
  function renderPrepInputs(item, { speaking = false } = {}) {
    const box = $('prep-box');
    const title = box.querySelector('.eyebrow');
    const mock = state.session && state.session.mode === 'mock';
    box.hidden = false;
    if (title) {
      title.textContent = speaking ? '关键词提示（边看边说）' : '1 分钟准备 · 只写关键词';
    }
    if (mock) {
      $('prep-inputs').innerHTML = '<p class="sub">准备 60 秒：在纸上写关键词，不要写整句。</p>';
    } else {
      $('prep-inputs').innerHTML = ['一', '二', '三', '四']
        .map((n, i) => `<input type="text" data-kw="${i}" placeholder="要点${n}关键词" value="${esc((item.keywords || [])[i] || '')}">`)
        .join('');
      $('prep-inputs').oninput = e => {
        const i = e.target && e.target.dataset ? e.target.dataset.kw : null;
        if (i != null) {
          item.keywords = item.keywords || [];
          item.keywords[Number(i)] = e.target.value;
          saveDraft();
        }
      };
    }
    const btn = $('btn-start-early');
    btn.hidden = speaking;
    if (!speaking) btn.textContent = mock ? '跳过准备，直接说' : '提前开始说';
    return btn;
  }

  function startPrep(item) {
    setPhase('idle');
    state.phase = 'prep';
    $('record-area').hidden = true;
    const mock = state.session.mode === 'mock';
    const btn = renderPrepInputs(item, { speaking: false });

    const total = 60;
    let left = total;
    paintPrep(left, total);

    let tick = null;
    const go = () => {
      if (tick) { clearInterval(tick); tick = null; }
      if (state.prepTimer) { clearInterval(state.prepTimer); state.prepTimer = null; }
      stopSpeak();
      beginAnswer(item);
    };
    btn.onclick = go;

    speak(speechText(item)).then(() => {
      if (state.phase !== 'prep') return;
      tick = setInterval(() => {
        left -= 1;
        paintPrep(left, total);
        if (left <= 0) go();
      }, 1000);
      state.prepTimer = tick;
    });
  }

  function paintPrep(left, total) {
    $('timer').textContent = fmtSec(left);
    $('timer').className = 'timer' + (left <= 10 ? ' amber' : '');
    $('timer-fill').className = 'timer-fill' + (left <= 10 ? ' amber' : '');
    $('timer-fill').style.width = Math.min(100, ((total - left) / total) * 100) + '%';
    $('timer-note').textContent = left > 0 ? `准备中 · 还剩 ${left} 秒` : '时间到，开始说';
    $('timer-note').className = 'timer-note' + (left <= 10 ? ' amber' : '');
  }

  /* ---------------- 录音与诊断 ---------------- */
  function beginAnswer(item) {
    if (state.prepTimer) { clearInterval(state.prepTimer); state.prepTimer = null; }
    const mock = state.session && state.session.mode === 'mock';
    if (item.part === 2 && !mock) {
      renderPrepInputs(item, { speaking: true });
    } else {
      $('prep-box').hidden = true;
    }
    if (mock) $('record-area').hidden = false;
    hideFeedback();
    state.feedback = null;
    resetTimer();
    setPhase('recording');
    const takePromise = recordOnce({ onTick: sec => paintTimer(sec, item), maxSec: limitFor(item) });
    takePromise.then(take => handleTake(item, take)).catch(err => {
      setPhase('idle');
      toast(err.message || '录音失败', 'error');
    });
  }

  async function handleTake(item, take) {
    if (!take || take.discarded) {
      setPhase('idle');
      if (!$('view-practice').hidden) resetTimer('已放弃本遍，点下面重说');
      return;
    }
    state.lastTake = take;
    paintTimer(take.durationSec, item);
    $('timer-note').textContent = `本遍 ${take.durationSec} 秒`;

    if (state.session.mode === 'mock') {
      const audioKey = await saveAudio(take.blob);
      state.results.push({
        key: item.qIndex, part: item.part, qIndex: item.qIndex, question: item.question,
        durationSec: take.durationSec, fillerCount: 0, exposed: [], remaining: [],
        natural65: '', transcript: '', pronTip: '', skipped: false,
        blob: take.blob, mimeType: take.mimeType, audioKey,
      });
      state.idx += 1;
      if (state.idx >= state.session.items.length) finishSession();
      else enterItem();
      return;
    }
    if (take.durationSec < 1 || !take.blob || take.blob.size < 800) {
      setPhase('idle');
      resetTimer('录音太短，请再说一遍');
      toast('录音太短，请再说一遍。', 'error');
      return;
    }
    saveAudio(take.blob);

    setPhase('busy');
    const followUp = item.part === 3 && item.stage === 'seed';
    try {
      const fb = item.part === 2
        ? await callP2(item, take)
        : await callSingle(item, take, { followUp });
      state.attempt += 1;
      presentFeedback(item, fb, take);
    } catch (err) {
      showDiagError(item, take, err);
    }
  }

  function showDiagError(item, take, err) {
    // 这一遍没拿到有效诊断，清掉上一题/上一遍的 feedback，
    // 否则点「先跳过」会把旧题的内容写进这一题的战报。
    state.feedback = null;
    state.errTake = take;
    const box = $('feedback');
    box.hidden = false;
    const mimeHint = /（400）/.test(String(err.message || '')) && /mp4/i.test(take && take.mimeType || '')
      ? '这像是 Safari 的 audio/mp4 没被接收，换 Chrome 或安卓浏览器录同一题试试。'
      : '录音已经留着，可以直接重试，不用重说。';
    $('fb-fix').className = 'fb-fix';
    $('fb-fix').innerHTML = `<div class="fix-head"><span class="tag s3">诊断失败</span></div>
      <p class="fix-issue">${esc(err.message || '调用模型失败')}</p>
      <p class="sub">${esc(mimeHint)}</p>`;
    $('fb-natural').hidden = true;
    $('fb-note').innerHTML = '';
    $('fb-transcript').textContent = '';
    $('fb-fix').parentElement.querySelector('.transcript').hidden = true;
    const actions = document.querySelector('.fb-actions');
    actions.querySelectorAll('#btn-rediag').forEach(n => n.remove());
    const redo = document.createElement('button');
    redo.id = 'btn-rediag';
    redo.className = 'primary';
    redo.type = 'button';
    redo.textContent = '重试诊断这次录音';
    redo.onclick = () => { hideFeedback(); setPhase('busy'); retryDiagnose(item, take); };
    actions.prepend(redo);
    $('btn-retry').hidden = false;
    $('btn-retry').textContent = '重新录一遍';
    $('btn-next').hidden = true;
    $('btn-skip').hidden = false;
    $('btn-skip').textContent = '先跳过';
    $('btn-skip').onclick = () => { if (isRecording()) discardRecording(); commitResult({ skipped: true }); advance(); };
    setPhase('feedback');
  }

  async function retryDiagnose(item, take) {
    setPhase('busy');
    const followUp = item.part === 3 && item.stage === 'seed';
    try {
      const fb = item.part === 2 ? await callP2(item, take) : await callSingle(item, take, { followUp });
      state.attempt += 1;
      presentFeedback(item, fb, take);
    } catch (err) {
      showDiagError(item, take, err);
    }
  }

  function renderFixList(fb) {
    const fixBox = $('fb-fix');
    if (!fixBox || !fb) return;
    if (!fb.fixes.length) {
      fixBox.className = 'fb-fix ok';
      fixBox.innerHTML = `<div class="fix-head"><span class="tag" style="background:#d1fae5;color:#047857">✓ 过关</span>
        <span class="sub">这一遍没有够格的硬伤</span></div>`;
      return;
    }
    const fixedCount = fb.fixes.filter(x => x.fixed).length;
    fixBox.className = 'fb-fix';
    fixBox.innerHTML = `<div class="fix-summary-bar">
        <span>共 ${fb.fixes.length} 处硬伤 · 已逐句改对 ${fixedCount}/${fb.fixes.length}</span>
        <span class="sub">先逐句改对，再整段重说</span>
      </div>`
      + fb.fixes.map((f, idx) => `
        <div class="fix-item${f.fixed ? ' fixed' : ''}">
          <div class="fix-head">
            <span class="tag ${f.tag.toLowerCase()}">${TAG_LABEL[f.tag]}</span>
            <span class="sub">第 ${idx + 1}/${fb.fixes.length} 处硬伤</span>
            ${f.fixed ? '<span class="tag ok-tag">✓ 已改对</span>' : ''}
          </div>
          <p class="fix-issue">${esc(f.issue)}</p>
          ${f.fix ? `<p class="fix-pair"><span class="wrong">${esc(f.evidence || '')}</span>${f.evidence ? ' → ' : ''}<span class="right">${esc(f.fix)}</span></p>` : ''}
          <div class="fix-tools">
            ${f.fix ? `<button class="pill small" type="button" data-speak="${esc(f.fix)}">听示范</button>` : ''}
            <button class="rec-small fix-rec" type="button" data-fix-rec="${idx}">${f.fixed ? '再练一次' : '开口改这句'}</button>
          </div>
          ${f.verdict ? `<div class="fix-verdict ${f.fixed ? 'ok' : 'no'}">
            <p>${f.fixed ? '✅ ' : '⚠️ '}${esc(f.verdict)}</p>
            ${f.lastTranscript ? `<p class="sub" style="margin-top:4px">刚才听到：${esc(f.lastTranscript)}</p>` : ''}
          </div>` : ''}
        </div>`).join('');
  }

  let activeFixIdx = null;
  let fixBusy = false;

  async function practiceFix(idx, btn) {
    const fb = state.feedback;
    if (!fb || !fb.fixes || !fb.fixes[idx]) return;
    if (btn && btn.dataset.recording === '1') {
      requestStop();
      return;
    }
    if (fixBusy) {
      toast('上一句还在判定中，稍等一下。');
      return;
    }
    if (isRecording()) {
      toast('先点一下刚才那句结束录音。', 'error');
      return;
    }
    const f = fb.fixes[idx];
    activeFixIdx = idx;
    if (btn) {
      btn.dataset.recording = '1';
      btn.textContent = '结束 0s';
    }
    try {
      const take = await recordOnce({
        maxSec: 20,
        onTick: sec => {
          if (btn && btn.dataset.recording === '1') {
            btn.textContent = `结束 ${Math.floor(sec)}s`;
          }
        },
      });
      if (btn) {
        btn.dataset.recording = '0';
        btn.textContent = f.fixed ? '再练一次' : '开口改这句';
      }
      if (!take || take.discarded || state.phase !== 'feedback' || state.feedback !== fb) {
        activeFixIdx = null;
        return;
      }
      if (take.durationSec < 1 || !take.blob || take.blob.size < 600) {
        activeFixIdx = null;
        toast('这句录得太短了，再试一次。', 'error');
        return;
      }
      fixBusy = true;
      if (btn) {
        btn.disabled = true;
        btn.textContent = '判定中…';
      }
      const b64 = await blobToBase64(take.blob);
      const raw = await callGemini({
        system: EXAMINER_SYSTEM,
        parts: [
          { text: fixSentencePrompt(f) },
          { inlineData: { mimeType: take.mimeType, data: b64 } },
        ],
        temperature: 0.2,
      });
      if (state.feedback === fb && fb.fixes[idx]) {
        fb.fixes[idx].fixed = !!raw.passed;
        fb.fixes[idx].verdict = String(raw.note || (raw.passed ? '这句改对了 ✓' : '还差一点，对照安全句再试一次')).trim();
        fb.fixes[idx].lastTranscript = String(raw.transcript || '').trim();
        saveDraft();
        renderFixList(fb);
      }
    } catch (err) {
      toast(err.message || '单句判定失败', 'error');
      if (state.feedback === fb) renderFixList(fb);
    } finally {
      fixBusy = false;
      activeFixIdx = null;
    }
  }

  function presentFeedback(item, fb, take) {
    state.feedback = fb;
    if (!state.firstExposed) state.firstExposed = fb.fixes.slice();

    const box = $('feedback');
    box.hidden = false;
    document.querySelectorAll('#btn-rediag').forEach(n => n.remove());
    document.querySelector('.transcript').hidden = false;

    renderFixList(fb);

    const natural = $('fb-natural');
    const naturalLabel = natural.querySelector('.eyebrow');
    if (naturalLabel) naturalLabel.textContent = item.part === 2 ? '🟢 自然串联句' : '🟢 6.5 地道替换';
    if (fb.natural65) {
      natural.hidden = false;
      $('fb-natural-text').textContent = fb.natural65;
      $('fb-natural-text').setAttribute('data-speak', fb.natural65);
    } else {
      natural.hidden = true;
    }

    const notes = [];
    if (fb.missingBullet) notes.push(`<div class="note-line">未展开的要点：${esc(fb.missingBullet)}</div>`);
    if (fb.bridge && fb.bridge !== fb.natural65) {
      notes.push(`<div class="note-line">串联句：<span class="en">${esc(fb.bridge)}</span> <button class="pill small" type="button" data-speak="${esc(fb.bridge)}">读</button></div>`);
    }
    if (fb.pronTip) notes.push(`<div class="note-line">发音：${esc(fb.pronTip)}</div>`);
    if (fb.answeredDirectly === false) notes.push('<div class="note-line">这一答没直接回应题干，下一遍先给结论再补理由。</div>');
    if (fb.followUp) {
      notes.push(`<div class="followup"><p class="eyebrow">🗣 追问（马上答这一句）</p>
        <p class="en">${esc(fb.followUp)}</p>
        <button class="pill small" type="button" data-speak="${esc(fb.followUp)}">重听</button></div>`);
    }
    $('fb-note').innerHTML = notes.join('');

    $('fb-transcript').textContent = fb.transcript || '（模型没给出逐字稿）';
    document.querySelector('.transcript').hidden = !fb.transcript;

    const labels = item.part === 2
      ? { retry: '再说一遍定型', next: state.session.mode === 'p23' ? '进入 Part 3' : '下一题' }
      : { retry: '重说一遍过关', next: '过关，下一题' };

    const canRetry = state.attempt < 3;
    const capped = !canRetry && fb.fixes.length > 0;
    $('btn-retry').hidden = !(fb.fixes.length && canRetry);
    $('btn-retry').textContent = labels.retry;
    $('btn-next').hidden = fb.fixes.length > 0 && canRetry;
    $('btn-next').textContent = capped ? '仍然没改对，先继续' : labels.next;
    $('btn-skip').hidden = !fb.fixes.length || capped;
    $('btn-skip').textContent = state.attempt >= 2 ? '练得差不多了，下一题' : '先跳过';

    state.pendingFollowUp = fb.followUp
      ? { part: 3, qIndex: item.qIndex, question: fb.followUp, parentQuestion: item.question, stage: 'followup', topic: item.topic }
      : null;

    setPhase('feedback');
    saveDraft();
    if (fb.followUp && !fb.fixes.length) after(900, () => speak(fb.followUp));
  }

  function hideFeedback() {
    $('feedback').hidden = true;
    $('fb-fix').innerHTML = '';
    $('fb-note').innerHTML = '';
    $('fb-natural').hidden = false;
    document.querySelectorAll('#btn-rediag').forEach(n => n.remove());
  }

  function hideSos() {
    const p = $('sos-panel');
    p.hidden = true;
    p.innerHTML = '';
  }

  function commitResult({ skipped = false } = {}) {
    const item = state.item;
    if (!item) return;
    const fb = state.feedback;
    state.results.push({
      key: item.qIndex + '-' + (item.stage || 'main'),
      part: item.part,
      qIndex: item.qIndex,
      question: item.question,
      durationSec: fb ? fb.durationSec : (state.lastTake ? state.lastTake.durationSec : 0),
      fillerCount: fb ? fb.fillerCount : 0,
      exposed: (state.firstExposed || []).slice(),
      remaining: fb ? fb.fixes.slice() : [],
      natural65: fb ? fb.natural65 : '',
      transcript: fb ? fb.transcript : '',
      pronTip: fb ? fb.pronTip : '',
      skipped,
    });
  }

  function advance() {
    clearTimers();
    stopSpeak();
    hideFeedback();
    const item = state.item;
    const pending = state.pendingFollowUp;
    state.pendingFollowUp = null;
    if (pending && item && item.part === 3 && item.stage === 'seed') {
      const exists = state.session.items.some(i => i.stage === 'followup' && i.parentKey === item.qIndex);
      if (!exists) {
        pending.parentKey = item.qIndex;
        state.session.items.splice(state.idx + 1, 0, pending);
      }
    }
    state.idx += 1;
    if (!state.session || state.idx >= state.session.items.length) finishSession();
    else enterItem();
  }

  /* ---------------- 救急 ---------------- */
  async function askSos() {
    const item = state.item;
    if (!item || state.phase === 'recording' || state.phase === 'busy') return;
    if (!getKey()) { toast('先填 API Key。', 'error'); openSettings(); return; }
    const panel = $('sos-panel');
    panel.hidden = false;
    panel.innerHTML = '<p class="sub">正在想三个关键词…</p>';
    try {
      const raw = await callGemini({ parts: [{ text: sosPrompt(item) }], temperature: 0.4, timeoutMs: 45000 });
      const kws = Array.isArray(raw.keywords) ? raw.keywords.slice(0, 3).map(String) : [];
      panel.innerHTML = `
        <p class="eyebrow">关键词（先照着说，别背稿）</p>
        <p class="en">${kws.map(k => esc(k)).join(' · ') || '—'}</p>
        <p class="eyebrow" style="margin-top:8px">安全开头句</p>
        <p class="sos-en en">${esc(raw.opener || '')}</p>
        <p class="sub" style="margin-top:8px">${esc(raw.direction || '')}</p>
        <button class="pill small" type="button" data-speak="${esc(raw.opener || '')}">读一遍</button>`;
    } catch (err) {
      panel.innerHTML = `<p class="sub">${esc(err.message || '救急失败')}</p>`;
    }
  }

  /* ---------------- 收尾与战报 ---------------- */
  function summarize() {
    const results = state.results;
    const answered = results.filter(r => r.durationSec > 0);
    const total = answered.reduce((a, r) => a + r.durationSec, 0);
    const avg = answered.length ? Math.round(total / answered.length) : 0;
    const fillers = results.reduce((a, r) => a + (r.fillerCount || 0), 0);
    const counts = { S1: 0, S2: 0, S3: 0, S4: 0 };
    const pairs = [];
    results.forEach(r => (r.exposed || []).forEach(f => {
      if (counts[f.tag] != null) counts[f.tag] += 1;
      if (f.evidence && f.fix) pairs.push(`${f.evidence} -> ${f.fix}`);
    }));
    const chunks = uniq(results.map(r => r.natural65));
    return { counts, avg, fillers, total, pairs: uniq(pairs), chunks, answered: answered.length, count: results.length };
  }

  function buildReport(st) {
    const s = state.session;
    const modeName = s.mode === 'p1' ? '逐题过关' : (s.mode === 'p23' ? '逐题过关 · P2+P3' : 'Full Mock');
    const totalText = st.total >= 60 ? `${Math.floor(st.total / 60)} 分 ${st.total % 60} 秒` : `${st.total} 秒`;
    const l1 = `- 日期与题号：${todayStr()} | ${s.setLabel}`;
    const l2 = s.mode === 'mock'
      ? `- 模式与用时：${modeName} | ${st.count} 问共 ${totalText}（卡顿 ${st.fillers} 次）`
      : `- 模式与用时：${modeName} | ${st.count} 问均长 ${st.avg}s（卡顿 ${st.fillers} 次）`;
    const l3 = `- 硬伤计数：S1时态=${st.counts.S1}, S2语法搭配=${st.counts.S2}, S3控时切题=${st.counts.S3}, S4发音=${st.counts.S4}`;
    const l4 = `- 暴露旧错/待盯：${st.pairs.slice(0, 6).join('；') || '无（本轮没暴露够格的硬伤）'}`;
    const l5 = `- 新收词块/素材：${st.chunks.slice(0, 2).join('；') || '无（本轮没有新的替换句）'}`;
    return [l1, l2, l3, l4, l5].join('\n');
  }

  async function finishSession() {
    clearTimers();
    stopSpeak();
    stopMic();
    const s = state.session;
    if (!s) return;

    if (s.mode === 'mock' && !state.mockBands) {
      for (const r of state.results) {
        if (r && !r.blob && r.audioKey) {
          r.blob = await getAudio(r.audioKey);
        }
      }
    }

    if (s.mode === 'mock' && state.results.some(r => r.blob) && !state.mockBands) {
      setPhase('busy');
      $('practice-progress').textContent = '整场总评中…';
      try {
        const raw = await callMock(state.results);
        state.mockBands = raw.bands && typeof raw.bands === 'object' ? raw.bands : null;
        const items = Array.isArray(raw.items) ? raw.items : [];
        state.results.forEach(r => {
          const hit = items.find(i => Number(i.qIndex) === Number(r.qIndex));
          if (!hit) return;
          r.transcript = String(hit.transcript || r.transcript || '');
          r.fillerCount = Number(hit.fillerCount || 0) || 0;
          const fixes = normMustFix(hit.mustFix);
          r.exposed = fixes;
          r.remaining = fixes;
        });
        if (Array.isArray(raw.natural65)) {
          state.results.forEach((r, i) => {
            if (!r.natural65 && raw.natural65[i % raw.natural65.length]) r.natural65 = String(raw.natural65[i % raw.natural65.length]);
          });
        }
        state.mockSummary = String(raw.summary || '');
        state.mockTopFixes = Array.isArray(raw.topFixes) ? raw.topFixes.map(String).slice(0, 2) : [];
      } catch (err) {
        toast(err.message || '总评失败，先看单题时长。', 'error');
      }
    }

    // 模考的音频已经在 IndexedDB 里留了副本，释放内存里的 blob（8 段可能十几 MB）
    state.results.forEach(r => { if (r && r.blob) r.blob = null; });

    const st = summarize();
    const report = buildReport(st);

    const history = store.get(HIST_KEY, []);
    const list = Array.isArray(history) ? history : [];
    list.unshift({
      ts: Date.now(),
      date: todayStr(),
      label: s.setLabel,
      mode: s.mode,
      report,
      avg: st.avg,
      count: st.count,
      counts: st.counts,
    });
    store.set(HIST_KEY, list.slice(0, MAX_HISTORY));

    updateWeakpoints();
    markPracticed(s.setId, s.mode);
    clearDraft();
    renderSummary(st, report);
    showView('summary');
    setPhase('idle');
  }

  function updateWeakpoints() {
    const fresh = [];
    state.results.forEach(r => (r.exposed || []).forEach(f => {
      if (f.evidence && f.fix) fresh.push({ text: `${f.evidence} -> ${f.fix}`, tag: f.tag });
    }));
    const old = state.warmupPoints || [];
    const seen = new Set();
    const merged = [];
    fresh.concat(old).forEach(p => {
      const t = String(p.text || '').trim();
      if (!t || seen.has(t)) return;
      seen.add(t);
      merged.push({ text: t, tag: p.tag || 'S1' });
    });
    state.warmupPoints = merged.slice(0, MAX_WEAK);
    store.set(WEAK_KEY, state.warmupPoints);
    renderWarmup();
  }

  function renderSummary(st, report) {
    const s = state.session;
    $('sum-title').textContent = s.setLabel;
    const chips = [
      `<dl class="stat"><dt>题数</dt><dd>${st.count} 问</dd></dl>`,
      `<dl class="stat"><dt>${s.mode === 'mock' ? '总时长' : '均长'}</dt><dd>${s.mode === 'mock' ? (st.total >= 60 ? Math.round(st.total / 60) + ' 分钟' : st.total + ' 秒') : st.avg + ' 秒'}</dd></dl>`,
      `<dl class="stat"><dt>卡顿</dt><dd>${st.fillers} 次</dd></dl>`,
      `<dl class="stat"><dt>硬伤</dt><dd>S1 ${st.counts.S1} · S2 ${st.counts.S2} · S3 ${st.counts.S3} · S4 ${st.counts.S4}</dd></dl>`,
    ];
    if (state.mockBands) {
      const band = k => (state.mockBands[k] == null || state.mockBands[k] === '') ? '—' : esc(state.mockBands[k]);
      chips.push(`<dl class="stat" style="grid-column:1/-1"><dt>四维</dt><dd>FC ${band('FC')} · LR ${band('LR')} · GRA ${band('GRA')} · P ${band('P')}</dd></dl>`);
    }
    $('sum-stats').innerHTML = chips.join('');
    const mockBox = $('sum-mock');
    if (mockBox) {
      const summary = s.mode === 'mock' ? String(state.mockSummary || '').trim() : '';
      const fixes = s.mode === 'mock' && Array.isArray(state.mockTopFixes) ? state.mockTopFixes : [];
      if (summary || fixes.length) {
        mockBox.hidden = false;
        $('sum-mock-text').textContent = summary || '（模型没给出总评文字）';
        $('sum-topfixes').innerHTML = fixes.length
          ? `<p class="eyebrow" style="margin:12px 0 6px">最要紧的 ${fixes.length} 处</p>
             <ol class="topfix">${fixes.map(f => `<li>${esc(f)}</li>`).join('')}</ol>`
          : '';
      } else {
        mockBox.hidden = true;
        $('sum-mock-text').textContent = '';
        $('sum-topfixes').innerHTML = '';
      }
    }
    $('report-text').textContent = report;
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (e) {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch (err) {}
      ta.remove();
      return ok;
    }
  }

  /* ---------------- 热身 ---------------- */
  function loadWarmup() {
    const arr = store.get(WEAK_KEY, []);
    state.warmupPoints = Array.isArray(arr)
      ? arr.filter(x => x && x.text).slice(0, MAX_WEAK).map(x => ({ text: String(x.text), tag: x.tag || 'S1' }))
      : [];
  }

  function renderWarmup() {
    const points = state.warmupPoints || [];
    const list = $('warmup-list');
    const input = $('warm-input');
    // 手动编辑框始终和当前 2 条对齐，避免「看起来是空的，一保存就覆盖掉」
    if (input && document.activeElement !== input) input.value = points.map(p => p.text).join('\n');
    if (!points.length) {
      list.innerHTML = '<li class="sub">本机还没有旧错记录：练完一轮会自动写入 2 条；也可以手动粘贴。</li>';
      $('btn-warmup-record').disabled = true;
      $('warmup-note').textContent = '先练一轮，或手动填';
      return;
    }
    list.innerHTML = points.map(p => `<li><span class="tag ${String(p.tag).toLowerCase()}">${TAG_LABEL[p.tag] || '旧错'}</span><span>${esc(p.text)}</span></li>`).join('');
    $('btn-warmup-record').disabled = false;
    $('warmup-note').textContent = '说一句纠正版即可';
  }

  async function warmupRecord() {
    const points = state.warmupPoints || [];
    if (!points.length || !getKey()) {
      if (!getKey()) { toast('先填 API Key。', 'error'); openSettings(); }
      return;
    }
    const btn = $('btn-warmup-record');
    if (btn.dataset.recording === '1') { requestStop(); return; }
    btn.dataset.recording = '1';
    btn.textContent = '结束';
    $('warmup-note').textContent = '说一句纠正版';
    const result = $('warmup-result');
    result.hidden = true;
    try {
      const take = await recordOnce({
        maxSec: 30,
        onTick: sec => { $('warmup-note').textContent = `录音中 ${Math.floor(sec)}s（30s 自动停）`; },
      });
      stopMic();
      btn.dataset.recording = '0';
      btn.textContent = '开口纠正';
      if (!take || take.discarded) return;
      const b64 = await blobToBase64(take.blob);
      const raw = await callGemini({
        system: EXAMINER_SYSTEM,
        parts: [
          { text: warmupPrompt(points) },
          { inlineData: { mimeType: take.mimeType, data: b64 } },
        ],
        temperature: 0.2,
      });
      result.hidden = false;
      result.className = 'warm-result ' + (raw.passed ? 'ok' : 'no');
      result.innerHTML = `<p>${raw.passed ? '✅ ' : '⚠️ '}${esc(raw.note || (raw.passed ? '过关' : '再改一次'))}</p>`
        + (!raw.passed && raw.safeSentence ? `<p class="en" style="margin-top:6px">${esc(raw.safeSentence)}</p>
            <button class="pill small" type="button" data-speak="${esc(raw.safeSentence)}">读一遍</button>` : '');
      $('warmup-note').textContent = raw.passed ? '过关，可以开练' : '照着上面再说一遍';
    } catch (err) {
      stopMic();
      btn.dataset.recording = '0';
      btn.textContent = '开口纠正';
      toast(err.message || '热身失败', 'error');
    }
  }

  /* ---------------- 抽屉 ---------------- */
  function openSheet(id) {
    closeSheets();
    $('mask').hidden = false;
    $(id).hidden = false;
  }
  function closeSheets() {
    ['sheet-settings', 'sheet-sets', 'sheet-history'].forEach(i => { $(i).hidden = true; });
    $('mask').hidden = true;
  }

  function openSettings() {
    $('input-key').value = getKey();
    $('chk-remember').checked = !!safeGet(() => localStorage.getItem(KEY_LOCAL));
    syncModelSelect();
    const ttsMode = getTtsMode();
    $('select-tts-mode').value = ttsMode;
    $('select-tts-voice').value = getTtsVoice();
    $('tts-voice-field').hidden = ttsMode !== 'ai';
    $('settings-note').textContent = '';
    openSheet('sheet-settings');
  }

  function syncModelSelect() {
    const m = getModel();
    const sel = $('select-model');
    if (KNOWN_MODELS.includes(m)) {
      sel.value = m;
      $('custom-model-field').hidden = true;
    } else {
      sel.value = '__custom';
      $('input-model-custom').value = m;
      $('custom-model-field').hidden = false;
    }
  }

  function renderHistory() {
    const list = store.get(HIST_KEY, []);
    const rows = Array.isArray(list) ? list.slice(0, 12) : [];
    const histHtml = rows.length
      ? rows.map((h, i) => `
        <div class="hist-row">
          <button class="hist-head" type="button" data-hist="${i}">
            <span class="hdate">${esc(h.date)} · ${esc(h.label)}</span>
            <span class="hmeta">${h.count || 0} 问 · 均 ${h.avg || 0}s</span>
          </button>
          <pre id="hist-pre-${i}" hidden>${esc(h.report || '')}</pre>
        </div>`).join('')
      : '<p class="sub">还没有历史记录。练完一轮会自动存一条，含完整 5 行战报。</p>';

    $('history-body').innerHTML = `<p class="group-title">最近练习</p>${histHtml}
      <p class="group-title">录音回听（最近 20 条）</p>
      <div id="audio-list"><p class="sub">读取中…</p></div>`;

    listAudio(MAX_AUDIO).then(items => {
      audioUrls.forEach(u => { try { URL.revokeObjectURL(u); } catch (e) {} });
      audioUrls = [];
      const box = $('audio-list');
      if (!box) return;
      if (!items.length) { box.innerHTML = '<p class="sub">本机还没有录音。</p>'; return; }
      box.innerHTML = items.map(it => {
        const url = URL.createObjectURL(it.blob);
        audioUrls.push(url);
        const d = new Date(it.createdAt || Date.now());
        return `<div class="audio-row"><span class="sub">${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}</span>
          <audio controls preload="none" src="${url}"></audio></div>`;
      }).join('');
    });
  }

  /* ---------------- 初始化 ---------------- */
  async function loadSets() {
    try {
      const res = await fetch('./cambridge-speaking.json', { cache: 'no-cache' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      if (!Array.isArray(data) || !data.length) throw new Error('题库为空');
      state.sets = data;
      const lastId = safeGet(() => localStorage.getItem(SET_KEY));
      applySet(data.some(s => s.id === lastId) ? lastId : data[0].id);
      renderSetsSheet();
      renderHistory();
    } catch (e) {
      $('set-title').textContent = '题库加载失败';
      $('set-sub').textContent = '请刷新页面，或检查 cambridge-speaking.json 是否在同一目录。';
      ['mode-p1', 'mode-p23', 'mode-mock', 'btn-random'].forEach(id => { $(id).disabled = true; });
    }
  }

  function bind() {
    $('btn-settings').onclick = openSettings;
    $('btn-sets').onclick = () => { renderSetsSheet(); openSheet('sheet-sets'); };
    $('btn-history').onclick = () => { renderHistory(); openSheet('sheet-history'); };
    $('mask').onclick = closeSheets;
    document.querySelectorAll('[data-close]').forEach(b => { b.onclick = closeSheets; });

    $('mode-p1').onclick = () => startSession('p1');
    $('mode-p23').onclick = () => startSession('p23');
    $('mode-mock').onclick = () => startSession('mock');
    $('btn-resume').onclick = resumeDraft;
    $('btn-resume-drop').onclick = () => {
      clearDraft();
      toast('已放弃上次未完成的练习。');
    };

    $('btn-random').onclick = () => {
      if (!state.sets.length) return;
      const practiced = practicedMap();
      const fresh = state.sets.filter(s => !practiced[s.id]);
      const pool = fresh.length ? fresh : state.sets;
      const pick = pool[Math.floor(Math.random() * pool.length)];
      applySet(pick.id);
      toast('已换到 ' + pick.id + '，开练。');
    };

    $('btn-back').onclick = () => {
      if (isRecording()) discardRecording();
      saveDraft();
      clearTimers();
      stopSpeak();
      stopMic();
      renderResumeCard();
      showView('home');
    };

    $('btn-toggle-q').onclick = () => {
      state.showQ = !state.showQ;
      $('q-text').hidden = !state.showQ;
      $('btn-toggle-q').textContent = state.showQ ? '隐藏题面' : '显示题面';
    };

    $('btn-replay').onclick = () => {
      if (!state.item || state.phase === 'recording' || state.phase === 'busy') return;
      speak(speechText(state.item));
    };

    $('btn-record').onclick = () => {
      if (state.phase === 'recording') { requestStop(); return; }
      if (state.phase === 'idle' && state.item) beginAnswer(state.item);
    };

    $('btn-discard').onclick = () => {
      if (isRecording()) discardRecording();
    };

    $('btn-retry').onclick = () => {
      if (state.phase !== 'feedback') return;
      if (isRecording()) discardRecording();
      const item = state.item;
      hideFeedback();
      state.pendingFollowUp = null;
      beginAnswer(item);
    };

    $('btn-next').onclick = () => {
      if (isRecording()) discardRecording();
      commitResult();
      advance();
    };

    $('btn-skip').onclick = () => {
      if (isRecording()) discardRecording();
      commitResult({ skipped: true });
      advance();
    };

    $('fb-fix').addEventListener('click', e => {
      const b = e.target.closest('[data-fix-rec]');
      if (!b) return;
      practiceFix(Number(b.dataset.fixRec), b);
    });

    $('btn-sos').onclick = askSos;

    $('btn-speak-natural').onclick = () => {
      const text = $('fb-natural-text').textContent;
      if (text) speak(text, { rate: 0.92 });
    };

    $('btn-copy').onclick = async () => {
      const ok = await copyText($('report-text').textContent);
      toast(ok ? '已复制，粘回私库即可。' : '复制失败，长按上面的文字手动复制。', ok ? 'info' : 'error');
    };

    $('btn-again').onclick = () => {
      // 回首页时刷新已练标记，别让刚练完的那套还显示「未练」
      if (state.set && state.set.id !== 'CUSTOM') applySet(state.set.id);
      else if (state.set) {
        $('set-title').textContent = '自定义题目';
        $('set-sub').textContent = '本轮用你粘贴的题目';
        $('set-chips').innerHTML = '<span class="mini-badge">自定义</span>';
      }
      renderResumeCard();
      showView('home');
    };

    $('btn-warmup-record').onclick = warmupRecord;
    $('btn-warmup-skip').onclick = () => { $('warmup-card').hidden = true; };

    $('btn-warm-save').onclick = () => {
      const lines = String($('warm-input').value || '').split('\n').map(s => s.trim()).filter(Boolean).slice(0, MAX_WEAK);
      if (!lines.length) { toast('至少写一条，例如 enjoy -> enjoy。', 'error'); return; }
      state.warmupPoints = lines.map(t => ({ text: t, tag: 'S1' }));
      store.set(WEAK_KEY, state.warmupPoints);
      renderWarmup();
      toast('已更新本机旧错。');
    };

    // 设置
    $('select-model').onchange = () => {
      const custom = $('select-model').value === '__custom';
      $('custom-model-field').hidden = !custom;
      if (custom) $('input-model-custom').focus();
    };

    $('select-tts-mode').onchange = () => {
      $('tts-voice-field').hidden = $('select-tts-mode').value !== 'ai';
    };

    $('btn-save-settings').onclick = () => {
      const key = String($('input-key').value || '').trim();
      const remember = $('chk-remember').checked;
      try {
        if (remember) {
          localStorage.setItem(KEY_LOCAL, key);
          sessionStorage.removeItem(KEY_SESSION);
        } else {
          sessionStorage.setItem(KEY_SESSION, key);
          localStorage.removeItem(KEY_LOCAL);
        }
      } catch (e) { toast('浏览器不允许保存 Key，请检查隐私设置。', 'error'); }

      let model = $('select-model').value;
      if (model === '__custom') model = String($('input-model-custom').value || '').trim();
      if (!model) model = DEFAULT_MODEL;
      store.string(MODEL_STORAGE, model);
      store.string(TTS_MODE_KEY, $('select-tts-mode').value === 'browser' ? 'browser' : 'ai');
      store.string(TTS_VOICE_KEY, $('select-tts-voice').value || 'Kore');
      refreshStatus();
      closeSheets();
      toast(key ? '已保存，可以开练。' : '已清空 Key。');
    };

    $('btn-test-key').onclick = async () => {
      const key = String($('input-key').value || '').trim() || getKey();
      if (!key) { $('settings-note').textContent = '先填入 Key。'; return; }
      $('settings-note').textContent = '正在测试…';
      try {
        const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1', {
          headers: { 'x-goog-api-key': key },
        });
        $('settings-note').textContent = res.ok ? '连接正常 ✓' : `失败 HTTP ${res.status}`;
      } catch (e) {
        $('settings-note').textContent = '连不上：检查代理/VPN 是否覆盖 generativelanguage.googleapis.com';
      }
    };

    $('btn-test-tts').onclick = async () => {
      const mode = $('select-tts-mode').value === 'browser' ? 'browser' : 'ai';
      const voice = $('select-tts-voice').value || 'Kore';
      const key = String($('input-key').value || '').trim() || getKey();
      if (mode === 'ai' && !key) {
        $('settings-note').textContent = '试听 AI 考官语音需要先填入 Key，或先切到「浏览器语音」。';
        return;
      }
      $('settings-note').textContent = mode === 'ai' ? `正在试听 AI 语音（${voice}）…` : '正在试听浏览器语音…';
      let fellBack = null;
      await speak('Good morning. Could you tell me a little about where you live?', {
        mode,
        voice,
        key,
        onFallback: err => { fellBack = err; },
      });
      if (fellBack) {
        $('settings-note').textContent = `AI 语音暂不可用（${fellBack.message}），已自动切到浏览器语音`;
      } else {
        $('settings-note').textContent = mode === 'ai' ? `AI 语音试听正常 ✓（${voice}）` : '浏览器语音试听完成 ✓';
      }
    };

    // 题库抽屉里的选择与自定义
    $('sets-body').addEventListener('click', e => {
      const btn = e.target.closest('[data-set]');
      if (btn) { applySet(btn.dataset.set); closeSheets(); toast('已选 ' + btn.dataset.set); return; }
      if (e.target.id === 'btn-custom-start') {
        const lines = String(($('custom-input') || {}).value || '').split('\n').map(s => s.trim()).filter(Boolean).slice(0, 4);
        if (!lines.length) { toast('先粘题目，每行一道。', 'error'); return; }
        state.set = {
          id: 'CUSTOM',
          part1: { topic: '自定义题目', questions: lines },
          part2: { title: '自定义题卡', bullets: [] },
          part3: [{ topic: '自定义', questions: [] }, { topic: '自定义', questions: [] }],
        };
        $('set-title').textContent = '自定义题目';
        $('set-sub').textContent = '本轮用你粘贴的题目';
        $('set-chips').innerHTML = '<span class="mini-badge">自定义</span>';
        closeSheets();
        startSession('p1');
      }
    });

    $('history-body').addEventListener('click', e => {
      const btn = e.target.closest('[data-hist]');
      if (!btn) return;
      const pre = $('hist-pre-' + btn.dataset.hist);
      if (pre) pre.hidden = !pre.hidden;
    });

    document.addEventListener('click', e => {
      const b = e.target.closest('[data-speak]');
      if (b) {
        const text = b.getAttribute('data-speak');
        if (text) speak(text, { rate: 0.92 });
      }
    });

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        saveDraft();
        if (isRecording()) requestStop();
      }
    });

    window.addEventListener('beforeunload', () => {
      saveDraft();
      if (isRecording()) discardRecording();
      stopMic();
    });

    document.addEventListener('pointerdown', function once() {
      unlockSpeech();
      document.removeEventListener('pointerdown', once);
    }, { passive: true });

    if ('speechSynthesis' in window) {
      window.speechSynthesis.addEventListener('voiceschanged', loadVoices);
    }
  }

  function init() {
    loadVoices();
    bind();
    loadWarmup();
    renderWarmup();
    renderResumeCard();
    refreshStatus();
    loadSets();
  }

  init();
})();
