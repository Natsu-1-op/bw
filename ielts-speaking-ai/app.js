'use strict';

(() => {
  const el = id => document.getElementById(id);

  // 轻量提示条：用于模型/录音等在当前视图看不到状态栏时的一次性反馈
  let toastTimer = null;
  function showToast(message, tone = 'info') {
    const text = String(message || '').trim();
    if (!text) return;
    let box = el('app-toast');
    if (!box) {
      box = document.createElement('div');
      box.id = 'app-toast';
      box.className = 'toast';
      box.setAttribute('role', 'status');
      box.setAttribute('aria-live', 'polite');
      document.body.appendChild(box);
    }
    box.textContent = text;
    const toneClass = tone === 'error' ? ' toast--error' : '';
    // 已经在显示时保持 show，避免重复触发时闪一下
    box.className = 'toast' + toneClass + (box.classList.contains('show') ? ' show' : '');
    requestAnimationFrame(() => box.classList.add('show'));
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => box.classList.remove('show'), 3200);
  }

  // 模型返回的数组可能混入 null / 非对象，统一过滤后再渲染
  const safeList = value => (Array.isArray(value) ? value.filter(item => item && typeof item === 'object') : []);

  const KEY_SESSION = 'ielts_speaking_gemini_key';
  const KEY_LOCAL = 'ielts_speaking_gemini_key_local';
  const MODEL_STORAGE = 'ielts_speaking_gemini_model';
  const DATA_STORAGE = 'ielts_speaking_ai_data_v1';
  const ACTIVE_STUDIO_STORAGE = 'ielts_speaking_active_studio_v1';
  // 考场台首录草稿：中途退回首页后可继续没录完的那一轮
  const EXAM_DRAFT_STORAGE = 'ielts_speaking_exam_draft_v1';
  const CUSTOM_TOPICS_STORAGE = 'ielts_speaking_custom_topics_v1';
  const IDB_NAME = 'ielts-speaking-ai-recordings';
  const IDB_STORE = 'blobs';
  const MAX_SESSIONS = 15;
  const MAX_FACTS = 12;
  const MAX_PATTERNS = 12;
  const MAX_AUDIO_BLOBS = 40;
  const MAX_AUDIO_AGE_MS = 7 * 24 * 60 * 60 * 1000;
  // 复习日志只留最近 120 天，避免 localStorage 无限膨胀
  const MAX_REVIEW_DAYS = 120;
  const MAX_CHUNKS = 60;

  const state = {
    dailyPack: null,
    sourceMode: 'pack', // 'pack' | 'custom'
    currentView: 'home', // 'home' | 'warmup' | 'exam' | 'studio'
    examMode: 'part1',
    examTitle: '',
    queue: [], // [{ qIndex, part, topic, question, bullets, targetSec, warnSec, isFollowUp, blob, mimeType, audioUrl, audioKey, durationSec, p2Notes }]
    currentIdx: 0,
    blindRevealed: false,
    recordingTarget: null, // { type: 'exam'|'ab'|'transfer'|'warmup'|'chunk'|'sos', idx }
    recorder: null,
    mediaStream: null,
    audioCtx: null,
    analyser: null,
    volRafId: null,
    chunks: [],
    recStartMs: 0,
    recTimerId: null,
    p2PrepTimerId: null,
    p2PrepRemain: 60,
    busy: false,
    objectUrls: [],
    historyObjectUrls: [],
    diagnosis: null,
    drillCounts: {}, // fixIdx -> 0..3
    abTargets: [], // 本次二录锁定的目标 fix key，最多 2 个
    onlyTargets: false, // 精修清单只看已锁定目标
    abTakes: {}, // qIndex -> { blob, mimeType, audioUrl, audioKey, durationSec, targetSec, activeTrack: 'A'|'B', verify: { passed, transcript, tip } }
    abOverallSummary: '', // 二录对比整体进步摘要（存状态而非只读 DOM，归档/导出才不丢）
    transferPrompts: [],
    transferTakes: {}, // tIdx -> { audioKey, audioUrl, durationSec }
    activeSessionId: null,
    activeTab: 'phrases',
    fixFilter: 'all', // 'all' | 'must' | 'good'
    wuIndex: 0,
    wuTimerId: null,
    wuRemain: 0,
    wuAudioUrl: '',
    deckItems: [], // 闭卷复习队列：[{ kind:'chunk', card } | { kind:'warmup', item }]
    deckResults: [],
    wuReveal: { keyword: false, full: false },
    wuUsedHint: false, // 本轮是否点过「卡住了，给个提示」
    homeStep: 1, // 首页手风琴当前展开的步骤：1 复习 / 2 小词块 / 3 主练
    studioStep: 1, // 精修台当前分段：1 选目标 / 2 二录 / 3 收尾
    abOnlyTargets: true, // 二录区默认只看锁定了目标的题
    abShowEn: false, // 焦点条英文改写默认遮住
    tomorrowDraft: null, // 明日卡预览草稿
    chunkDrill: { packId: '', active: false, done: [], takes: {} }
  };

  // IndexedDB helpers
  const audioDbPromise = (() => {
    if (typeof indexedDB === 'undefined') return Promise.resolve(null);
    return new Promise(resolve => {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    });
  })();

  async function saveAudioBlob(key, blob) {
    const db = await audioDbPromise;
    if (!db || !blob) return false;
    return new Promise(resolve => {
      try {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put({ key, blob, createdAt: Date.now() });
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      } catch (e) {
        resolve(false);
      }
    });
  }

  async function loadAudioBlob(key) {
    const db = await audioDbPromise;
    if (!db || !key) return null;
    return new Promise(resolve => {
      try {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const req = tx.objectStore(IDB_STORE).get(key);
        req.onsuccess = () => resolve(req.result?.blob || null);
        req.onerror = () => resolve(null);
      } catch (e) {
        resolve(null);
      }
    });
  }

  async function pruneAudioBlobs() {
    const db = await audioDbPromise;
    if (!db) return;
    try {
      const items = await new Promise(resolve => {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const req = tx.objectStore(IDB_STORE).getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => resolve([]);
      });
      if (!items.length) return;
      const cutoff = Date.now() - MAX_AUDIO_AGE_MS;
      items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      const toDelete = items
        .filter((item, idx) => idx >= MAX_AUDIO_BLOBS || (item.createdAt || 0) < cutoff)
        .map(item => item.key);
      if (!toDelete.length) return;
      const tx = db.transaction(IDB_STORE, 'readwrite');
      const store = tx.objectStore(IDB_STORE);
      for (const key of toDelete) store.delete(key);
    } catch (e) {}
  }

  async function clearAllAudioBlobs() {
    const db = await audioDbPromise;
    if (!db) return;
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).clear();
    } catch (e) {}
  }

  // LocalStorage data
  function loadData() {
    const fallback = {
      stats: { rounds: 0, answers: 0, answered: 0, durationSec: 0, unclearCount: 0 },
      phrases: [],
      profile: { facts: [], errorPatterns: [] },
      warmupProgress: {},
      practiceDates: [],
      chunks: [],
      reviewLog: {},
      sessions: []
    };
    try {
      const raw = localStorage.getItem(DATA_STORAGE);
      if (!raw) return fallback;
      const p = JSON.parse(raw);
      return {
        stats: {
          rounds: Number(p?.stats?.rounds) || 0,
          answers: Number(p?.stats?.answers) || 0,
          answered: Number(p?.stats?.answered) || 0,
          durationSec: Number(p?.stats?.durationSec) || 0,
          unclearCount: Number(p?.stats?.unclearCount) || 0
        },
        phrases: Array.isArray(p?.phrases) ? p.phrases : [],
        profile: {
          facts: Array.isArray(p?.profile?.facts) ? p.profile.facts : [],
          errorPatterns: Array.isArray(p?.profile?.errorPatterns) ? p.profile.errorPatterns : []
        },
        warmupProgress: (p?.warmupProgress && typeof p.warmupProgress === 'object') ? p.warmupProgress : {},
        practiceDates: Array.isArray(p?.practiceDates) ? p.practiceDates.filter(d => typeof d === 'string') : [],
        chunks: Array.isArray(p?.chunks) ? p.chunks.map(normalizeChunkCard).filter(Boolean) : [],
        reviewLog: (p?.reviewLog && typeof p.reviewLog === 'object') ? p.reviewLog : {},
        sessions: Array.isArray(p?.sessions) ? p.sessions : []
      };
    } catch (e) {
      return fallback;
    }
  }

  function saveData(data) {
    try {
      localStorage.setItem(DATA_STORAGE, JSON.stringify(data));
    } catch (e) {}
  }

  // 练习台账：用本地日期，避免 UTC 跨天把「今天」算到昨天
  function localDateKey(ts = Date.now()) {
    const d = new Date(ts);
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function addDaysKey(days, baseTs = Date.now()) {
    const d = new Date(baseTs);
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() + Number(days || 0));
    return localDateKey(d.getTime());
  }

  // ---- 1 / 2 / 4 / 8 天小词块队列 ----
  const CHUNK_STAGE_SHORT = ['', '入库', '情景回忆', '换场景', '整题'];
  const CHUNK_RESULTS = ['independent', 'hinted', 'stuck'];

  function normalizeChunkCard(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const chunk = String(raw.chunk || '').trim();
    if (!chunk) return null;
    const stage = Math.min(4, Math.max(1, Number(raw.stage) || 1));
    const contexts = Array.isArray(raw.contexts) ? raw.contexts.map(t => String(t || '').trim()).filter(Boolean) : [];
    return {
      id: String(raw.id || `chunk_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`),
      chunk,
      exampleEn: String(raw.exampleEn || '').trim(),
      tipZh: String(raw.tipZh || '').trim(),
      stage,
      nextReviewDate: /^\d{4}-\d{2}-\d{2}$/.test(String(raw.nextReviewDate || '')) ? String(raw.nextReviewDate) : localDateKey(),
      history: Array.isArray(raw.history)
        ? raw.history.filter(h => h && h.date).slice(-40).map(h => ({
          date: String(h.date),
          result: CHUNK_RESULTS.includes(h.result) ? h.result : 'hinted'
        }))
        : [],
      graduated: Boolean(raw.graduated),
      contexts,
      simpler: Boolean(raw.simpler),
      createdAt: Number(raw.createdAt) || Date.now(),
      source: String(raw.source || 'custom')
    };
  }

  // 到期队列：创建当天（stage 1）的卡第二天到期时自动视作 stage 2
  function getDueChunks(data = loadData()) {
    const today = localDateKey();
    return (data.chunks || [])
      .map(c => ({ ...c, contexts: Array.isArray(c.contexts) ? c.contexts.slice() : [] }))
      .filter(c => !c.graduated && String(c.nextReviewDate || '') <= today)
      .map(c => {
        if (c.stage <= 1) c.stage = 2;
        return c;
      })
      .sort((a, b) => String(a.nextReviewDate).localeCompare(String(b.nextReviewDate)) || a.stage - b.stage);
  }

  function chunkQueueStats(data = loadData()) {
    const today = localDateKey();
    const all = data.chunks || [];
    const active = all.filter(c => !c.graduated);
    const due = active.filter(c => String(c.nextReviewDate || '') <= today);
    const upcoming = active
      .filter(c => String(c.nextReviewDate || '') > today)
      .sort((a, b) => String(a.nextReviewDate).localeCompare(String(b.nextReviewDate)))[0] || null;
    return {
      total: all.length,
      active: active.length,
      due: due.length,
      graduated: all.filter(c => c.graduated).length,
      next: upcoming
    };
  }

  // 四阶推进：严格按揭提示前的表现决定下次复习日
  function applyChunkResult(cardId, result) {
    const data = loadData();
    const card = (data.chunks || []).find(c => c.id === cardId);
    if (!card) return null;
    if (card.stage <= 1) card.stage = 2;
    const today = localDateKey();
    if (!Array.isArray(card.history)) card.history = [];
    card.history.push({ date: today, result });
    card.history = card.history.slice(-40);
    card.simpler = false;

    let note = '';
    if (card.stage === 2) {
      if (result === 'independent') {
        card.stage = 3;
        card.nextReviewDate = addDaysKey(2);
        note = `${card.nextReviewDate} 第 3 阶 · 换场景`;
      } else {
        card.nextReviewDate = addDaysKey(1);
        note = `${card.nextReviewDate} 再练一次情景回忆`;
      }
    } else if (card.stage === 3) {
      if (result === 'independent') {
        card.stage = 4;
        card.nextReviewDate = addDaysKey(4);
        note = `${card.nextReviewDate} 第 4 阶 · 放回整题`;
      } else {
        card.nextReviewDate = addDaysKey(1);
        note = `${card.nextReviewDate} 再练一次换场景`;
      }
    } else if (result === 'independent') {
      card.graduated = true;
      card.nextReviewDate = addDaysKey(30);
      note = '已毕业，移出日常队列';
    } else {
      card.simpler = true;
      card.nextReviewDate = addDaysKey(1);
      note = `${card.nextReviewDate} 用更简单情景再练`;
    }
    saveData(data);
    return { note, card };
  }

  function addChunkCard({ chunk, exampleEn = '', tipZh = '', contexts = [], source = 'custom' }) {
    const text = String(chunk || '').trim();
    if (!text) return { ok: false, message: '小词块不能为空。' };
    const data = loadData();
    if (!Array.isArray(data.chunks)) data.chunks = [];
    const exists = data.chunks.find(c => !c.graduated && c.chunk.toLowerCase() === text.toLowerCase());
    if (exists) return { ok: false, message: '这张卡已经在复习队列里了。' };
    const card = normalizeChunkCard({
      id: `chunk_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      chunk: text,
      exampleEn,
      tipZh,
      contexts,
      stage: 1,
      nextReviewDate: addDaysKey(1),
      createdAt: Date.now(),
      source
    });
    data.chunks.push(card);
    data.chunks = data.chunks.slice(-MAX_CHUNKS);
    saveData(data);
    return { ok: true, card, due: card.nextReviewDate };
  }

  // 今日闭卷复习台账：导出 .md 与首页反馈共用
  function logReview(type, id, label, result) {
    const data = loadData();
    const today = localDateKey();
    if (!data.reviewLog || typeof data.reviewLog !== 'object') data.reviewLog = {};
    const list = Array.isArray(data.reviewLog[today]) ? data.reviewLog[today] : [];
    list.push({ type, id: String(id || ''), label: String(label || '').slice(0, 120), result, at: Date.now() });
    data.reviewLog[today] = list.slice(-40);
    const keys = Object.keys(data.reviewLog).sort();
    while (keys.length > MAX_REVIEW_DAYS) {
      delete data.reviewLog[keys.shift()];
    }
    saveData(data);
  }

  function reviewResultZh(result) {
    return result === 'independent' ? '独立说出' : result === 'stuck' ? '还卡' : '提示后说出';
  }


  function markPracticeToday() {
    const data = loadData();
    const key = localDateKey();
    if (!Array.isArray(data.practiceDates)) data.practiceDates = [];
    if (!data.practiceDates.includes(key)) {
      data.practiceDates.push(key);
      data.practiceDates = data.practiceDates.slice(-400);
      saveData(data);
    }
    renderPracticeLine();
  }

  // 录完一题就记一次：台账按「开口答过的题」算，不必等诊断完成
  function noteAnswerRecorded() {
    const data = loadData();
    const key = localDateKey();
    if (!Array.isArray(data.practiceDates)) data.practiceDates = [];
    if (!data.practiceDates.includes(key)) data.practiceDates.push(key);
    data.practiceDates = data.practiceDates.slice(-400);
    data.stats.answered = (Number(data.stats.answered) || 0) + 1;
    saveData(data);
    renderPracticeLine();
  }

  function countPracticeDaysThisWeek(dates) {
    if (!Array.isArray(dates) || !dates.length) return 0;
    const now = new Date();
    now.setHours(0, 0, 0, 0);
    // 周一为一周起点
    const offset = (now.getDay() + 6) % 7;
    const monday = new Date(now.getTime() - offset * 86400000);
    const set = new Set(dates);
    let count = 0;
    for (let i = 0; i < 7; i += 1) {
      const day = new Date(monday.getTime() + i * 86400000);
      if (set.has(localDateKey(day.getTime()))) count += 1;
    }
    return count;
  }

  function renderPracticeLine() {
    const line = el('practice-line');
    if (!line) return;
    const data = loadData();
    const week = countPracticeDaysThisWeek(data.practiceDates);
    // 老数据没有 answered 字段，退回已诊断题数
    const answers = Math.max(Number(data.stats?.answered) || 0, Number(data.stats?.answers) || 0);
    line.textContent = answers || week
      ? `本周已练 ${week} 天 · 累计 ${answers} 题`
      : '还没开过口，今天先来 3 关热身';
  }

  // Active Studio Persistence (Resume across refresh / reopen from history)
  function loadActiveStudio() {
    try {
      const raw = localStorage.getItem(ACTIVE_STUDIO_STORAGE);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || parsed.completed) return null;
      return parsed;
    } catch (e) {
      return null;
    }
  }

  // 精修台状态序列化：快照、归档、导出共用同一份，避免三处口径不一致
  function serializeStudioState() {
    const serializedAb = {};
    for (const [k, v] of Object.entries(state.abTakes || {})) {
      if (!v) continue;
      serializedAb[k] = {
        audioKey: v.audioKey || '',
        mimeType: v.mimeType || 'audio/mp4',
        durationSec: v.durationSec || 0,
        targetSec: v.targetSec || null,
        activeTrack: v.activeTrack || 'A',
        verify: v.verify || null
      };
    }
    const serializedTransfer = {};
    for (const [k, v] of Object.entries(state.transferTakes || {})) {
      if (!v) continue;
      serializedTransfer[k] = {
        audioKey: v.audioKey || '',
        durationSec: v.durationSec || 0
      };
    }
    return {
      drillCounts: state.drillCounts || {},
      abTargets: Array.isArray(state.abTargets) ? state.abTargets.slice(0, 2) : [],
      abTakes: serializedAb,
      abOverallSummary: state.abOverallSummary || (el('ab-overall-summary').hidden ? '' : el('ab-overall-summary').textContent || ''),
      transferPrompts: state.transferPrompts || [],
      transferTakes: serializedTransfer
    };
  }

  function saveActiveStudio() {
    if (!state.diagnosis) return;
    try {
      const studio = serializeStudioState();
      const snapshot = {
        version: 1,
        sessionId: state.activeSessionId || null,
        date: state.dailyPack?.date || new Date().toISOString().slice(0, 10),
        examMode: state.examMode,
        examTitle: state.examTitle,
        completed: false,
        updatedAt: Date.now(),
        queue: (state.queue || []).filter(q => q.blob || q.audioKey).map(q => ({
          qIndex: q.qIndex,
          part: q.part,
          topic: q.topic,
          question: q.question,
          bullets: q.bullets || [],
          targetSec: q.targetSec || [15, 25],
          warnSec: q.warnSec || 30,
          isFollowUp: Boolean(q.isFollowUp),
          durationSec: q.durationSec || 0,
          audioKey: q.audioKey || '',
          mimeType: q.mimeType || 'audio/mp4',
          p2Notes: q.p2Notes || ''
        })),
        diagnosis: state.diagnosis,
        drillCounts: studio.drillCounts,
        abTargets: studio.abTargets,
        abTakes: studio.abTakes,
        abOverallSummary: studio.abOverallSummary,
        transferPrompts: studio.transferPrompts,
        transferTakes: studio.transferTakes
      };
      localStorage.setItem(ACTIVE_STUDIO_STORAGE, JSON.stringify(snapshot));
      syncStudioToSession(studio);
    } catch (e) {}
  }

  // 把当前精修进度镜像回 sessions 记录：这样即使没点「归档」，历史里打开也是完整状态
  function syncStudioToSession(studio) {
    if (!state.activeSessionId) return;
    try {
      const data = loadData();
      const ses = data.sessions.find(s => s.id === state.activeSessionId);
      if (!ses) return;
      ses.studio = {
        drillCounts: studio.drillCounts || {},
        abTargets: Array.isArray(studio.abTargets) ? studio.abTargets.slice(0, 2) : [],
        abTakes: studio.abTakes || {},
        abOverallSummary: studio.abOverallSummary || '',
        transferPrompts: studio.transferPrompts || [],
        transferTakes: studio.transferTakes || {},
        updatedAt: Date.now()
      };
      saveData(data);
    } catch (e) {}
  }

  // 完成今日学习并归档：先把二录 / 验收 / 打卡 / 串题写回历史，再清空进行中的快照
  function archiveActiveStudio() {
    if (state.diagnosis) {
      syncStudioToSession(serializeStudioState());
    }
    clearActiveStudio();
  }

  function clearActiveStudio() {
    try {
      localStorage.removeItem(ACTIVE_STUDIO_STORAGE);
    } catch (e) {}
    renderResumeCard();
  }

  function renderResumeCard() {
    const snap = loadActiveStudio();
    const card = el('resume-card');
    if (!snap || !snap.diagnosis) {
      card.hidden = true;
      return;
    }
    const fixes = snap.diagnosis?.fixes || [];
    const drillDone = fixes.filter((fx, i) => (snap.drillCounts?.[fx.id || i] || snap.drillCounts?.[i] || 0) >= 3).length;
    const totalQ = (snap.queue || []).length;
    const abDone = Object.values(snap.abTakes || {}).filter(t => t && t.audioKey).length;

    el('resume-title').textContent = snap.examTitle || '未完成口语课程';
    el('resume-progress').textContent = `精修打卡 ${drillDone}/${fixes.length} · 二录 ${abDone}/${totalQ}`;
    el('resume-meta').textContent = `${snap.date || ''} · ${String(snap.examMode || '').toUpperCase()} · 上次停留在 ${formatDateTime(snap.updatedAt || Date.now())}`;
    card.hidden = false;
  }

  async function restoreStudioSnapshot(snap, persistAsActive = true) {
    if (!snap || !snap.diagnosis) return;
    stopSpeaking();
    stopWarmupTimer();
    stopP2PrepTimer();
    if (state.recorder) stopRecorder(true);
    clearRoundMemoryUrls();
    state.examMode = snap.examMode || 'part1';
    state.examTitle = snap.examTitle || '历史复盘';
    state.activeSessionId = snap.sessionId || null;
    state.diagnosis = snap.diagnosis;
    state.drillCounts = { ...(snap.drillCounts || {}) };
    state.abTargets = Array.isArray(snap.abTargets) ? snap.abTargets.slice(0, 2) : [];
    state.onlyTargets = false;
    state.transferPrompts = Array.isArray(snap.transferPrompts) && snap.transferPrompts.length
      ? snap.transferPrompts
      : (Array.isArray(state.dailyPack?.transfer) ? state.dailyPack.transfer : []);

    // Re-hydrate Take A queue from IndexedDB
    const restoredQueue = [];
    for (const q of snap.queue || []) {
      const item = { ...q, blob: null, audioUrl: '' };
      if (q.audioKey) {
        const blob = await loadAudioBlob(q.audioKey);
        if (blob) {
          item.blob = blob;
          item.audioUrl = URL.createObjectURL(blob);
          state.objectUrls.push(item.audioUrl);
        }
      }
      restoredQueue.push(item);
    }
    state.queue = restoredQueue;

    // Re-hydrate Take B recordings from IndexedDB
    const restoredAb = {};
    for (const [qIdxStr, ab] of Object.entries(snap.abTakes || {})) {
      const entry = { ...ab, blob: null, audioUrl: '' };
      if (ab.audioKey) {
        const blob = await loadAudioBlob(ab.audioKey);
        if (blob) {
          entry.blob = blob;
          entry.audioUrl = URL.createObjectURL(blob);
          state.objectUrls.push(entry.audioUrl);
        }
      }
      restoredAb[qIdxStr] = entry;
    }
    state.abTakes = restoredAb;

    // Re-hydrate Transfer recordings from IndexedDB
    const restoredTr = {};
    for (const [tIdxStr, tr] of Object.entries(snap.transferTakes || {})) {
      const entry = { ...tr, audioUrl: '' };
      if (tr.audioKey) {
        const blob = await loadAudioBlob(tr.audioKey);
        if (blob) {
          entry.audioUrl = URL.createObjectURL(blob);
          state.objectUrls.push(entry.audioUrl);
        }
      }
      restoredTr[tIdxStr] = entry;
    }
    state.transferTakes = restoredTr;

    if (snap.abOverallSummary) {
      state.abOverallSummary = snap.abOverallSummary;
      el('ab-overall-summary').textContent = snap.abOverallSummary;
      el('ab-overall-summary').hidden = false;
    } else {
      state.abOverallSummary = '';
      el('ab-overall-summary').hidden = true;
      el('ab-overall-summary').textContent = '';
    }

    if (persistAsActive) saveActiveStudio();
    renderStudioView();
    showView('studio');
  }

  // API Key & Model helpers
  function getApiKey() {
    return (sessionStorage.getItem(KEY_SESSION) || localStorage.getItem(KEY_LOCAL) || '').trim();
  }

  function getModel() {
    return el('model-select').value || localStorage.getItem(MODEL_STORAGE) || sessionStorage.getItem(MODEL_STORAGE) || 'gemini-3.5-flash-lite';
  }

  function refreshKeyUi() {
    const localKey = (localStorage.getItem(KEY_LOCAL) || '').trim();
    const key = getApiKey();
    const savedModel = localStorage.getItem(MODEL_STORAGE) || sessionStorage.getItem(MODEL_STORAGE);
    if (savedModel && el('model-select').querySelector(`option[value="${savedModel}"]`)) {
      el('model-select').value = savedModel;
    }
    el('remember-key-local').checked = Boolean(localKey);
    el('api-key').value = key;
    if (key) {
      el('api-dot').className = 'status-dot ok';
      el('api-pill-label').textContent = localKey ? '已记住 Key' : 'Key 已设';
    } else {
      el('api-dot').className = 'status-dot';
      el('api-pill-label').textContent = '未设 Key';
    }
  }

  // Custom Topics & Daily Pack
  function loadCustomTopics() {
    const empty = { part1: [], part2: [], part3: [] };
    try {
      const raw = localStorage.getItem(CUSTOM_TOPICS_STORAGE);
      if (!raw) return empty;
      const parsed = JSON.parse(raw);
      return {
        part1: Array.isArray(parsed?.part1) ? parsed.part1 : [],
        part2: Array.isArray(parsed?.part2) ? parsed.part2 : [],
        part3: Array.isArray(parsed?.part3) ? parsed.part3 : []
      };
    } catch (e) {
      return empty;
    }
  }

  function saveCustomTopics(obj) {
    try { localStorage.setItem(CUSTOM_TOPICS_STORAGE, JSON.stringify(obj)); } catch (e) {}
  }

  function getMergedTopics(part) {
    if (part === 'full_mock') {
      return [{ id: 'mock-auto', title: '自动从当前 Part 1 + 2 + 3 各抽一组连录' }];
    }
    const builtin = (window.SPEAKING_TOPICS && window.SPEAKING_TOPICS[part]) || [];
    const custom = (loadCustomTopics()[part] || []).map(item => ({ ...item, _isCustom: true }));
    return [...custom, ...builtin];
  }

  function updateCustomTopicsBadge() {
    const c = loadCustomTopics();
    const total = c.part1.length + c.part2.length + c.part3.length;
    const badge = el('custom-topic-badge');
    badge.textContent = total > 0 ? `已导入 ${total} 组真题` : '内置题库';
    badge.className = total > 0 ? 'badge ok' : 'badge';
  }

  function populateFreeTopics() {
    const part = el('free-part-select').value;
    const list = getMergedTopics(part);
    el('free-topic-select').replaceChildren(...list.map(t => new Option(t.title, t.id)));
  }

  function normalizeImportedTopics(rawObj) {
    if (!rawObj || typeof rawObj !== 'object') {
      throw new Error('JSON 格式错误：根结构必须是对象。');
    }
    // Support importing a daily-pack.json directly as well
    if (rawObj.tasks && (rawObj.tasks.part1 || rawObj.tasks.part2 || rawObj.tasks.part3)) {
      state.dailyPack = rawObj;
      renderHomeView();
      return 1;
    }

    const existing = loadCustomTopics();
    let added = 0;

    const mergeList = (partKey, validator) => {
      const arr = Array.isArray(rawObj[partKey]) ? rawObj[partKey] : [];
      const map = new Map(existing[partKey].map(item => [item.id, item]));
      for (const raw of arr) {
        const clean = validator(raw);
        if (!clean) continue;
        map.set(clean.id, clean);
        added += 1;
      }
      existing[partKey] = [...map.values()];
    };

    mergeList('part1', item => {
      if (!item || !item.title || !Array.isArray(item.questions) || !item.questions.length) return null;
      const qs = item.questions.map(q => String(q || '').trim()).filter(Boolean);
      if (!qs.length) return null;
      const id = String(item.id || `custom-p1-${item.title}`).trim();
      const source = String(item.source || '导入').trim();
      const title = item.title.includes(source) ? String(item.title).trim() : `[${source}] ${String(item.title).trim()}`;
      return { id, title, source, questions: qs };
    });

    mergeList('part2', item => {
      if (!item || !item.title || !item.cue) return null;
      const id = String(item.id || `custom-p2-${item.title}`).trim();
      const source = String(item.source || '导入').trim();
      const title = item.title.includes(source) ? String(item.title).trim() : `[${source}] ${String(item.title).trim()}`;
      const bullets = Array.isArray(item.bullets) ? item.bullets.map(b => String(b || '').trim()).filter(Boolean) : [];
      return { id, title, source, cue: String(item.cue).trim(), bullets, followUp: String(item.followUp || '').trim() };
    });

    mergeList('part3', item => {
      if (!item || !item.title || !Array.isArray(item.questions) || !item.questions.length) return null;
      const qs = item.questions.map(q => String(q || '').trim()).filter(Boolean);
      if (!qs.length) return null;
      const id = String(item.id || `custom-p3-${item.title}`).trim();
      const source = String(item.source || '导入').trim();
      const title = item.title.includes(source) ? String(item.title).trim() : `[${source}] ${String(item.title).trim()}`;
      return { id, title, source, questions: qs };
    });

    if (added === 0) throw new Error('未识别到有效话题，请核对 JSON 结构。');
    saveCustomTopics(existing);
    updateCustomTopicsBadge();
    populateFreeTopics();
    return added;
  }

  function downloadTopicsTemplate() {
    const tpl = {
      part1: [{ id: 'c18t1-p1', source: 'C18T1', title: 'Accommodation（住宿）', questions: ['Do you live in a house or an apartment?', 'What is your favourite room in your home?'] }],
      part2: [{ id: 'c18t1-p2', source: 'C18T1', title: 'A science subject', cue: 'Describe an area of science that you are interested in.', bullets: ['which area it is', 'how you knew it', 'and explain why you like it.'], followUp: 'Should science be compulsory at school?' }],
      part3: [{ id: 'c18t1-p3', source: 'C18T1', title: 'Science & Society', questions: ['Why do some children lose interest in science?'] }]
    };
    downloadBlob(new Blob([JSON.stringify(tpl, null, 2)], { type: 'application/json;charset=utf-8' }), 'ielts-speaking-topics-template.json');
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // Fetch daily-pack.json with fallback
  async function loadDailyPack() {
    try {
      const res = await fetch(`./daily-pack.json?t=${Date.now()}`, { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const pack = await res.json();
      if (pack && pack.tasks) {
        state.dailyPack = pack;
        renderHomeView();
        return;
      }
    } catch (e) {}
    state.dailyPack = buildFallbackPack();
    renderHomeView();
  }

  function buildFallbackPack() {
    const p1 = (window.SPEAKING_TOPICS?.part1 || [])[0];
    const p2 = (window.SPEAKING_TOPICS?.part2 || [])[0];
    const p3 = (window.SPEAKING_TOPICS?.part3 || [])[0];
    return {
      date: new Date().toISOString().slice(0, 10),
      packTitle: '内置备用练习包（未能拉取 daily-pack.json）',
      mode: 'part1',
      estimatedMinutes: 35,
      warmup: [],
      tasks: {
        part1: { topic: p1?.title || 'Part 1', questions: p1?.questions || [], targetSec: [15, 25], warnSec: 30 },
        part2: { title: p2?.title || 'Part 2', cue: p2?.cue || '', bullets: p2?.bullets || [], prepSec: 60, speakSec: 120, followUp: p2?.followUp || '' },
        part3: { topic: p3?.title || 'Part 3', seedQuestions: (p3?.questions || []).slice(0, 3), enableDynamicFollowUp: true }
      },
      transfer: []
    };
  }

  // View Switching
  function showView(name) {
    state.currentView = name;
    el('view-home').hidden = name !== 'home';
    el('view-warmup').hidden = name !== 'warmup';
    el('view-exam').hidden = name !== 'exam';
    el('view-studio').hidden = name !== 'studio';
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  // Speech & Audio Utilities
  function unlockSpeech() {
    if (!('speechSynthesis' in window)) return;
    try {
      window.speechSynthesis.resume();
      const u = new SpeechSynthesisUtterance(' ');
      u.volume = 0;
      u.rate = 1;
      window.speechSynthesis.speak(u);
    } catch (e) {}
  }

  function stopSpeaking() {
    if ('speechSynthesis' in window) {
      try { window.speechSynthesis.cancel(); } catch (e) {}
    }
  }

  function speakEnglish(text, force = false) {
    if (!text || !('speechSynthesis' in window)) return;
    if (!force && !el('auto-speak').checked) return;
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text);
      utter.lang = 'en-GB';
      utter.rate = Number(el('rate-select').value) || 1;
      const voices = window.speechSynthesis.getVoices();
      const gbVoice = voices.find(v => /^en[-_]GB/i.test(v.lang)) || voices.find(v => /^en/i.test(v.lang));
      if (gbVoice) utter.voice = gbVoice;
      window.speechSynthesis.speak(utter);
    } catch (e) {}
  }

  // 跟读 3 遍：链式 onend，保证一句读完再读下一句
  let repeatToken = 0;
  function speakRepeat(text, times = 3) {
    const sentence = String(text || '').trim();
    if (!sentence || !('speechSynthesis' in window)) return;
    stopSpeaking();
    const token = ++repeatToken;
    let left = Math.max(1, times);
    const baseRate = Number(el('rate-select').value) || 1;
    const say = () => {
      if (token !== repeatToken || left <= 0) return;
      left -= 1;
      try {
        const utter = new SpeechSynthesisUtterance(sentence);
        utter.lang = 'en-GB';
        utter.rate = Math.max(0.75, baseRate - 0.1);
        const voices = window.speechSynthesis.getVoices();
        const gbVoice = voices.find(v => /^en[-_]GB/i.test(v.lang)) || voices.find(v => /^en/i.test(v.lang));
        if (gbVoice) utter.voice = gbVoice;
        utter.onend = () => { if (token === repeatToken && left > 0) setTimeout(say, 420); };
        window.speechSynthesis.speak(utter);
      } catch (e) {}
    };
    say();
  }

  function formatSec(sec) {
    const s = Math.max(0, Math.round(sec));
    return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
  }

  function formatDateTime(ts) {
    const d = new Date(ts);
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  // 历史记录里 topicTitle 本身可能已带「PART1 · 」前缀，避免导出/列表重复拼接
  function sessionTitle(ses) {
    const mode = String(ses?.part || '').toUpperCase();
    const title = String(ses?.topicTitle || '').trim();
    if (!title) return mode;
    const compact = value => String(value || '').toUpperCase().replace(/\s+/g, '');
    return compact(title).startsWith(compact(mode)) ? title : `${mode} · ${title}`;
  }

  function pickMimeType() {
    if (typeof MediaRecorder === 'undefined') return '';
    const list = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/aac'];
    if (typeof MediaRecorder.isTypeSupported !== 'function') return '';
    return list.find(t => MediaRecorder.isTypeSupported(t)) || '';
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        const res = String(reader.result || '');
        const idx = res.indexOf(',');
        resolve(idx >= 0 ? res.slice(idx + 1) : res);
      };
      reader.onerror = () => reject(new Error('读取录音失败'));
      reader.readAsDataURL(blob);
    });
  }

  function extractJson(text) {
    const cleaned = String(text || '').trim()
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/\s*```$/, '')
      .trim();
    return JSON.parse(cleaned);
  }

  async function fetchWithTimeout(url, options, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } catch (err) {
      if (err && err.name === 'AbortError') {
        throw new Error('请求超时（未收到 Google 服务器响应），请检查代理/VPN 是否放行 googleapis.com 后重试。');
      }
      throw new Error('网络连接失败（Failed to fetch）：请检查当前代理/VPN 是否覆盖 generativelanguage.googleapis.com。');
    } finally {
      clearTimeout(timer);
    }
  }

  async function callGemini({ parts, systemInstruction, temperature = 0.25, timeoutMs = 90000 }) {
    const key = getApiKey();
    if (!key) throw new Error('请先点击右上角设置并保存 Gemini API Key。');
    const model = getModel();
    const aiStudioUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const vertexUrl = `https://aiplatform.googleapis.com/v1/publishers/google/models/${encodeURIComponent(model)}:generateContent`;
    const generationConfig = { temperature, responseMimeType: 'application/json' };
    if (model.startsWith('gemini-2.5')) generationConfig.thinkingConfig = { thinkingBudget: 0 };

    const body = { contents: [{ role: 'user', parts }], generationConfig };
    if (systemInstruction) body.systemInstruction = { parts: [{ text: systemInstruction }] };
    const reqOptions = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify(body)
    };

    let res = await fetchWithTimeout(aiStudioUrl, reqOptions, timeoutMs);
    let data = await res.json().catch(() => ({}));
    if (!res.ok && key.startsWith('AQ.') && res.status === 401) {
      const fb = await fetchWithTimeout(vertexUrl, reqOptions, timeoutMs);
      const fbData = await fb.json().catch(() => ({}));
      if (fb.ok) { res = fb; data = fbData; }
    }
    if (!res.ok) {
      const msg = data?.error?.message || `HTTP ${res.status}`;
      if ([400, 401, 403].includes(res.status)) throw new Error(`API 鉴权或参数失败：${msg}`);
      if (res.status === 429) throw new Error(`配额受限（429）：${msg}`);
      throw new Error(`模型调用失败：${msg}`);
    }
    const raw = (data?.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('\n').trim();
    if (!raw) throw new Error('模型未返回有效结果，请重试。');
    try {
      return extractJson(raw);
    } catch (e) {
      throw new Error('模型返回格式解析失败，请重试一次。');
    }
  }

  // View 1: Render Home (6-week program + 3-step path + Pack Card)
  function renderHomeView() {
    const pack = state.dailyPack;
    if (!pack) return;
    el('pack-date-badge').textContent = pack.date || '今日';
    el('pack-title').textContent = pack.packTitle || '每日口语深度学习';
    el('pack-time-badge').textContent = `约 ${pack.estimatedMinutes || 35} 分钟`;

    const modeSelect = el('pack-mode-select');
    if (pack.mode && modeSelect.querySelector(`option[value="${pack.mode}"]`)) {
      modeSelect.value = pack.mode;
    }
    renderProgramCard();
    updatePackTopicPreview();
    renderWarmupEntry();
    renderDailyChunk();
    renderChunkQueueMini();
    renderHomeSteps();
  }

  // ---- 首页 3 步手风琴：一屏只做一件事 ----
  const HOME_STEP_BODY = { 1: 'step1-body', 2: 'step2-body', 3: 'step3-body' };
  const HOME_STEP_CARD = { 1: 'warmup-entry-card', 2: 'chunk-card', 3: 'main-practice-card' };

  function renderHomeSteps() {
    let cur = Math.min(3, Math.max(1, Number(state.homeStep) || 1));
    // 当日没有小词块时，第 2 步直接让位给主练
    if (cur === 2 && !getDailyChunk()) {
      cur = 3;
      state.homeStep = 3;
    }
    for (const n of [1, 2, 3]) {
      const body = el(HOME_STEP_BODY[n]);
      const card = el(HOME_STEP_CARD[n]);
      const open = n === cur;
      if (body) body.hidden = !open;
      if (card) {
        card.classList.toggle('is-collapsed', !open);
        const toggle = card.querySelector('.step-toggle');
        if (toggle) toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      }
    }
    const step3Summary = el('step3-summary');
    if (step3Summary) step3Summary.textContent = '';
    // 折叠时英文词块必须收起，避免做第 1 步前先扫到答案
    renderDailyChunk();
    // 第 2 步的阶段徽章只在展开时显示，折叠行靠摘要说话，避免同一句话出现两遍
    const stageBadge = el('chunk-stage-badge');
    if (stageBadge) stageBadge.hidden = cur !== 2;
  }

  function openHomeStep(n, { scroll = false } = {}) {
    state.homeStep = Math.min(3, Math.max(1, Number(n) || 1));
    renderHomeSteps();
    if (scroll) {
      const card = el(HOME_STEP_CARD[state.homeStep]);
      if (card) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  // 6 周计划：紧凑单行卡，只报「第几周第几天 + 本周唯一验收标准」
  function renderProgramCard() {
    const card = el('program-card');
    if (!card) return;
    const prog = state.dailyPack?.program;
    if (!prog || typeof prog !== 'object') {
      card.hidden = true;
      return;
    }
    card.hidden = false;
    const week = Math.max(1, Number(prog.week) || 1);
    const day = Math.max(1, Number(prog.day) || 1);
    const totalWeeks = Math.max(1, Number(prog.totalWeeks) || 6);
    el('program-week').textContent = `第 ${week} 周 · Day ${day}`;
    el('program-phase').textContent = prog.phaseTitle || '';
    el('program-total').textContent = `${totalWeeks} 周计划`;
    el('program-goal').textContent = prog.weekGoal ? `本周唯一验收标准：${prog.weekGoal}` : '';
    el('program-baseline').textContent = prog.baselineNote || '';
    const doneDays = (week - 1) * 7 + day;
    const pct = Math.max(4, Math.min(100, (doneDays / (totalWeeks * 7)) * 100));
    el('program-fill').style.width = `${pct}%`;
  }

  function updatePackTopicPreview() {
    const pack = state.dailyPack;
    if (!pack) return;
    const mode = el('pack-mode-select').value;
    let label = '';
    if (mode === 'part1') label = pack.tasks?.part1?.topic || 'Part 1';
    else if (mode === 'part2') label = pack.tasks?.part2?.title || 'Part 2';
    else if (mode === 'part3') label = pack.tasks?.part3?.topic || 'Part 3';
    else label = `${pack.tasks?.part1?.topic || 'Part 1'} + Part 2 + Part 3`;
    el('pack-topic-name').textContent = label;
  }

  function getWarmupItems() {
    const items = Array.isArray(state.dailyPack?.warmup) ? state.dailyPack.warmup : [];
    return items;
  }

  // 第 1 步闭卷复习 = 今天到期的小词块卡 + 今日热身卡，最多 4 张
  function buildReviewDeck() {
    const data = loadData();
    const due = getDueChunks(data);
    const warmups = getWarmupItems().filter(w => !(data.warmupProgress?.[w.id]?.graduated));
    return [
      ...due.map(card => ({ kind: 'chunk', card })),
      ...warmups.map(item => ({ kind: 'warmup', item }))
    ].slice(0, 4);
  }

  function renderWarmupEntry() {
    const data = loadData();
    const items = buildReviewDeck();
    const stats = chunkQueueStats(data);
    const prog = data.warmupProgress || {};
    const warmupLeft = getWarmupItems().filter(w => !(prog[w.id]?.graduated)).length;
    const dotsEl = el('warmup-dots');
    const startBtn = el('start-warmup-btn');
    const summary = el('review-summary');

    el('warmup-progress-badge').textContent = items.length ? `${items.length} 张待复习` : '今日已清空';

    const dots = items.map(entry => {
      const dot = document.createElement('span');
      dot.className = 'wu-dot' + (entry.kind === 'chunk' ? ' chunk' : '');
      dot.title = entry.kind === 'chunk'
        ? `小词块：${entry.card.chunk}`
        : (entry.item.errorTag || '热身');
      return dot;
    });
    dotsEl.replaceChildren(...dots);

    if (startBtn) {
      startBtn.disabled = !items.length;
      startBtn.textContent = items.length ? `开始闭卷复习（${items.length} 张）` : '今日没有到期卡';
    }

    if (summary) {
      const totalDue = stats.due + warmupLeft;
      const parts = [totalDue > 4
        ? `今日可复习：小词块 ${stats.due} 张 · 热身 ${warmupLeft} 张（每轮最多 4 张）`
        : `今日到期：小词块 ${stats.due} 张 · 热身 ${warmupLeft} 张`];
      parts.push(`队列共 ${stats.active} 张进行中${stats.graduated ? ` · ${stats.graduated} 张已毕业` : ''}`);
      if (stats.next) {
        const nextStage = Math.min(4, Math.max(2, Number(stats.next.stage) || 2));
        parts.push(`下一张 ${stats.next.nextReviewDate} · ${CHUNK_STAGE_SHORT[nextStage]}`);
      }
      summary.textContent = `${parts.join('；')}。`;
    }
  }

  function stopWarmupTimer() {
    if (state.wuTimerId) {
      clearInterval(state.wuTimerId);
      state.wuTimerId = null;
    }
  }

  function startWarmupTimer(totalSec) {
    stopWarmupTimer();
    const limit = Math.max(5, Number(totalSec) || 10);
    state.wuRemain = limit;
    const render = () => {
      el('wu-timer-text').textContent = formatSec(state.wuRemain);
      el('wu-timer-fill').style.width = `${Math.max(0, Math.min(100, (state.wuRemain / limit) * 100))}%`;
    };
    render();
    state.wuTimerId = setInterval(() => {
      state.wuRemain -= 1;
      if (state.wuRemain <= 0) {
        state.wuRemain = 0;
        render();
        stopWarmupTimer();
        el('wu-timer-text').textContent = '时间到，点「说完了，核对」';
        return;
      }
      render();
    }, 1000);
  }

  function startWarmupDeck() {
    unlockSpeech();
    state.deckItems = buildReviewDeck();
    if (!state.deckItems.length) {
      showToast('今天没有到期卡，直接去第 2 步学新词块吧');
      return;
    }
    state.wuIndex = 0;
    state.deckResults = [];
    showView('warmup');
    renderWarmupCard();
  }

  function countEnWords(text) {
    return (String(text || '').match(/[A-Za-z][A-Za-z'-]*/g) || []).length;
  }

  function renderWarmupCard() {
    stopWarmupTimer();
    stopSpeaking();
    const items = state.deckItems || [];
    state.wuReveal = { keyword: false, full: false };
    state.wuUsedHint = false;

    if (state.wuIndex >= items.length) {
      el('wu-front-stage').hidden = true;
      el('wu-done-stage').hidden = false;
      el('wu-progress-fill').style.width = '100%';
      el('wu-step-text').textContent = `${items.length} / ${items.length}`;
      el('wu-type-badge').textContent = '复习完成';
      el('wu-type-badge').className = 'badge ok';
      el('wu-error-tag').textContent = '';
      const counts = { independent: 0, hinted: 0, stuck: 0 };
      for (const r of state.deckResults) counts[r.result] = (counts[r.result] || 0) + 1;
      const summary = el('wu-done-summary');
      if (summary) {
        summary.textContent = `独立说出 ${counts.independent} 张 · 提示后说出 ${counts.hinted} 张 · 还卡 ${counts.stuck} 张。已按表现自动排到明天 / 第 4 天 / 第 8 天。`;
      }
      const toChunk = el('wu-to-chunk-btn');
      if (toChunk) toChunk.hidden = !getDailyChunk();
      renderWarmupEntry();
      return;
    }

    const entry = items[state.wuIndex];
    el('wu-front-stage').hidden = false;
    el('wu-done-stage').hidden = true;
    el('wu-audio').hidden = true;
    el('wu-audio').removeAttribute('src');
    // 每张卡都从「作答态」开始：只有核对与提示两个入口，不提前露判定按钮
    el('wu-hint-word').textContent = '';
    el('wu-hint-word').hidden = true;
    el('wu-answer-inline').hidden = true;
    el('wu-actions').hidden = false;
    el('wu-judge-row').hidden = true;
    el('wu-judge-note').textContent = '';
    el('wu-hint-btn').textContent = '卡住了，给个提示';
    el('wu-hint-btn').disabled = false;
    el('wu-pass-btn').disabled = false;
    el('wu-pass-btn').hidden = false;
    el('wu-hinted-btn').disabled = false;
    el('wu-hinted-btn').className = '';

    const pct = Math.round(((state.wuIndex + 1) / Math.max(1, items.length)) * 100);
    el('wu-progress-fill').style.width = `${pct}%`;
    el('wu-step-text').textContent = `${state.wuIndex + 1} / ${items.length}`;

    if (entry.kind === 'chunk') renderChunkDeckFront(entry.card);
    else renderWarmupDeckFront(entry.item);
  }

  function chunkContextFor(card, stage) {
    const ctx = Array.isArray(card.contexts) ? card.contexts.filter(Boolean) : [];
    if (card.simpler) return ctx[0] || '用最简单的生活场景，把这个词块说一句。';
    if (stage === 2) return ctx[0] || '用这个词块说一句和今天有关的话。';
    if (stage === 3) return ctx[1] || ctx[0] || '换一个生活场景，把这个词块再说一遍。';
    return ctx[2] || '把这个词块自然塞进一句完整回答里（可结合今天的 Part 1 / Part 2 话题）。';
  }

  // 到期小词块：只给中文情景 + 词块长度，逼自己先想英文
  function renderChunkDeckFront(card) {
    const stage = Math.min(4, Math.max(2, Number(card.stage) || 2));
    el('wu-meter').hidden = true;
    el('wu-type-badge').textContent = '小词块复盘';
    el('wu-type-badge').className = 'badge accent';
    el('wu-error-tag').textContent = card.simpler ? '降级复习 · 更简单情景' : `第 ${stage} 阶 · ${CHUNK_STAGE_SHORT[stage]}`;
    el('wu-error-tag').className = card.simpler ? 'badge warn-badge' : 'badge';

    const box = el('wu-prompt-area');
    box.replaceChildren();

    const hint = document.createElement('p');
    hint.className = 'sub';
    hint.style.margin = '0';
    hint.textContent = stage === 2
      ? '闭卷回忆：先看中文情景，直接把这个词块用出来，不要先看英文。'
      : stage === 3
        ? '换场景：换一个生活场景，把这个词块重新说出来。'
        : '放回整题：把这个词块自然塞进一句完整回答里。';

    const scenario = document.createElement('p');
    scenario.className = 'question-text';
    scenario.textContent = chunkContextFor(card, stage);

    const scaffold = document.createElement('p');
    scaffold.className = 'chunk-scaffold';
    scaffold.textContent = `英文目标：${countEnWords(card.chunk)} 词小词块 · 先别说中文`;

    box.append(hint, scenario, scaffold);
  }

  function renderWarmupDeckFront(item) {
    el('wu-meter').hidden = false;
    el('wu-error-tag').className = 'badge warn-badge';
    el('wu-error-tag').textContent = item.errorTag || '旧错唤醒';

    const box = el('wu-prompt-area');
    box.replaceChildren();

    const kind = item.type || 'legacy';
    if (kind === 'repair') {
      el('wu-type-badge').textContent = '原错急救';
      el('wu-type-badge').className = 'badge err-badge';
      const hint = document.createElement('p');
      hint.className = 'sub';
      hint.style.margin = '0';
      hint.textContent = '8 秒内找出下面原句的病灶并脱口改对：';
      const brokenP = document.createElement('p');
      brokenP.className = 'question-text';
      const broken = String(item.brokenEn || '');
      const highlights = String(item.highlight || '').split('/').map(s => s.trim()).filter(Boolean);
      if (highlights.length) {
        const escaped = highlights.map(h => h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
        const parts = broken.split(new RegExp(`(${escaped})`, 'gi'));
        for (const pt of parts) {
          if (!pt) continue;
          if (highlights.some(h => h.toLowerCase() === pt.toLowerCase())) {
            const sp = document.createElement('span');
            sp.className = 'quote-highlight-inline';
            sp.textContent = pt;
            brokenP.appendChild(sp);
          } else {
            brokenP.appendChild(document.createTextNode(pt));
          }
        }
      } else {
        brokenP.textContent = broken;
      }
      box.append(hint, brokenP);
      startWarmupTimer(item.timeLimitSec || 8);
    } else if (kind === 'rapid_qa') {
      el('wu-type-badge').textContent = '15s 快问';
      el('wu-type-badge').className = 'badge accent';
      const hint = document.createElement('p');
      hint.className = 'sub';
      hint.style.margin = '0';
      hint.textContent = '盲听考官提问，前 3 秒正面回应并嵌入下方必用词块：';
      const chunkRow = document.createElement('div');
      chunkRow.className = 'row';
      const chunk = document.createElement('span');
      chunk.className = 'chunk-pill';
      chunk.textContent = `必用词块：${item.mustUseChunk || ''}`;
      const spBtn = document.createElement('button');
      spBtn.type = 'button';
      spBtn.textContent = '重听提问';
      spBtn.addEventListener('click', () => speakEnglish(item.questionEn, true));
      chunkRow.append(chunk, spBtn);

      const revQ = document.createElement('button');
      revQ.type = 'button';
      revQ.textContent = '显示英文题面';
      const qText = document.createElement('p');
      qText.className = 'question-text';
      qText.hidden = true;
      qText.textContent = item.questionEn || '';
      revQ.addEventListener('click', () => {
        qText.hidden = !qText.hidden;
        revQ.textContent = qText.hidden ? '显示英文题面' : '隐藏题面';
      });
      box.append(hint, chunkRow, revQ, qText);
      speakEnglish(item.questionEn, true);
      startWarmupTimer(item.timeLimitSec || 15);
    } else if (kind === 'paraphrase') {
      el('wu-type-badge').textContent = '绕述挑战';
      el('wu-type-badge').className = 'badge warn-badge';
      const hint = document.createElement('p');
      hint.className = 'sub';
      hint.style.margin = '0';
      hint.textContent = '10 秒内用最简单的高中英文解释下面意思，禁用红线词：';
      const zhP = document.createElement('p');
      zhP.className = 'question-text';
      zhP.textContent = item.conceptZh || '';
      const tabooRow = document.createElement('div');
      tabooRow.className = 'row';
      for (const tw of item.tabooWords || []) {
        const sp = document.createElement('span');
        sp.className = 'taboo-pill';
        sp.textContent = tw;
        tabooRow.appendChild(sp);
      }
      box.append(hint, zhP, tabooRow);
      startWarmupTimer(item.timeLimitSec || 10);
    } else {
      el('wu-type-badge').textContent = '旧错唤醒';
      el('wu-type-badge').className = 'badge';
      const zhP = document.createElement('p');
      zhP.className = 'question-text';
      zhP.textContent = item.promptZh || '';
      box.append(zhP);
      startWarmupTimer(item.timeLimitSec || 10);
    }
  }

  // 单卡答案：小词块卡与热身卡走同一套口径（安全句 + 可选升级句 + 一句中文提示）
  function deckAnswerFor(entry) {
    if (entry.kind === 'chunk') {
      const c = entry.card;
      return {
        safe: `安全句：${c.exampleEn || `用 ${c.chunk} 说一句完整回答`}`,
        upgrade: `词块原文：${c.chunk}`,
        upgradeLabel: '词块原文（按需展开）',
        note: c.tipZh || '',
        speakText: c.exampleEn || c.chunk
      };
    }
    const it = entry.item || {};
    return {
      safe: `6.0 安全句：${it.safeEn || ''}`,
      upgrade: `6.5+ 升级句：${it.upgradeEn || ''}`,
      upgradeLabel: '6.5+ 升级句（按需展开）',
      note: it.note || '',
      speakText: it.safeEn || it.upgradeEn || ''
    };
  }

  // 1 个提示：只给关键词 / 开头，绝不给整句
  function hintTextFor(entry) {
    if (entry.kind === 'chunk') {
      const words = String(entry.card.chunk || '').split(/\s+/).filter(Boolean);
      const idx = words.findIndex(w => !/^(a|an|the|to|from|and|of|in|on|with)$/i.test(w));
      const hint = words.slice(Math.max(0, idx), Math.max(1, idx) + 2).join(' ');
      return `提示词：${hint} …`;
    }
    const it = entry.item || {};
    if (it.type === 'rapid_qa' || it.type === 'paraphrase') {
      const head = String(it.safeEn || '').split(/\s+/).slice(0, 3).join(' ');
      return `开头提示：${head} …`;
    }
    // 只给规则，不把改好的动词直接端出来
    const rule = String(it.note || '').split(/[：:]/)[0].trim();
    return `提示：${rule || it.errorTag || '先找谓语动词，再看时态'}`;
  }

  // 第一次点「卡住了，给个提示」：原位给 1 个关键词，本轮不算独立说出
  function revealWarmupHint() {
    const entry = state.deckItems[state.wuIndex];
    if (!entry) return;
    if (!state.wuUsedHint) {
      state.wuUsedHint = true;
      state.wuReveal.keyword = true;
      const box = el('wu-hint-word');
      if (box) {
        box.textContent = hintTextFor(entry);
        box.hidden = false;
      }
      el('wu-hint-btn').textContent = '还不够，看完整参考';
      el('wu-pass-btn').disabled = true;
      el('wu-judge-note').textContent = '已看提示：本轮只能记「提示后说出」或「还卡」。';
      showToast('已给提示 → 本轮按「提示后说出」记录');
      return;
    }
    revealWarmupAnswer();
  }

  // 点「说完了，核对」：答案在题干正下方原位展开，底部按钮原地切换为判定
  function revealWarmupAnswer() {
    stopWarmupTimer();
    if (state.recorder && state.recordingTarget?.type === 'warmup') stopRecorder(false);
    const entry = state.deckItems[state.wuIndex];
    if (!entry) return;
    state.wuReveal.full = true;
    const ans = deckAnswerFor(entry);

    el('wu-safe-en').textContent = ans.safe;
    el('wu-upgrade-en').textContent = ans.upgrade;
    el('wu-upgrade-en').hidden = !ans.upgrade;
    el('wu-upgrade-details').hidden = !ans.upgrade;
    el('wu-upgrade-summary').textContent = ans.upgradeLabel;
    el('wu-note').textContent = ans.note;
    el('wu-note').hidden = !ans.note;
    el('wu-answer-inline').hidden = false;

    el('wu-actions').hidden = true;
    el('wu-judge-row').hidden = false;
    // 点过提示就不再给「独立说出」，把「提示后说出」升为唯一主按钮
    el('wu-pass-btn').disabled = state.wuUsedHint;
    el('wu-pass-btn').hidden = state.wuUsedHint;
    el('wu-hinted-btn').className = state.wuUsedHint ? 'primary big-start-btn' : '';
    el('wu-judge-note').textContent = state.wuUsedHint
      ? '点过提示：只能记「提示后说出」或「还卡」，下次明天再练。'
      : '自己说完才核对 → 可以记「独立说出」，系统按 1 / 2 / 4 / 8 天推进。';
  }

  // 热身卡沿用「连续 2 次独立说出才毕业」，提示后说出不清零也不加分
  function applyWarmupResult(item, result) {
    if (!item) return;
    const d = loadData();
    const cur = d.warmupProgress[item.id] || { streak: 0, graduated: false };
    if (result === 'independent') {
      cur.streak = (cur.streak || 0) + 1;
      if (cur.streak >= 2) cur.graduated = true;
      d.warmupProgress[item.id] = cur;
      saveData(d);
      markPracticeToday();
    } else if (result === 'stuck') {
      d.warmupProgress[item.id] = { streak: 0, graduated: false };
      saveData(d);
    } else {
      d.warmupProgress[item.id] = cur;
      saveData(d);
    }
    renderWarmupEntry();
  }

  // 3 档判定统一入口：小词块按 1/2/4/8 天推进，热身按 2 连击毕业
  function markDeckCard(result) {
    const entry = state.deckItems[state.wuIndex];
    if (!entry) return;
    if (entry.kind === 'chunk') {
      const res = applyChunkResult(entry.card.id, result);
      logReview('chunk', entry.card.id, entry.card.chunk, result);
      state.deckResults.push({ result, label: entry.card.chunk });
      if (res?.note) showToast(`${entry.card.chunk} → ${res.note}`);
    } else {
      applyWarmupResult(entry.item, result);
      logReview('warmup', entry.item.id, entry.item.errorTag || entry.item.brokenEn || '', result);
      state.deckResults.push({ result, label: entry.item.errorTag || '热身' });
    }
    state.wuIndex += 1;
    renderWarmupCard();
  }

  // ---- 第 2 步：今日 1 个小词块（0 Token 造句入库） ----
  function getDailyChunk() {
    const c = state.dailyPack?.dailyChunk;
    if (!c || typeof c !== 'object') return null;
    const chunk = String(c.chunk || '').trim();
    if (!chunk) return null;
    const scenarios = Array.isArray(c.scenarios)
      ? c.scenarios.map(s => String(s || '').trim()).filter(Boolean).slice(0, 3)
      : [];
    return {
      id: String(c.id || `daily_${chunk.slice(0, 16)}`),
      chunk,
      exampleEn: String(c.exampleEn || '').trim(),
      tipZh: String(c.tipZh || '').trim(),
      scenarios: scenarios.length ? scenarios : ['用这个词块说一句和今天有关的话。'],
      pronTips: Array.isArray(c.pronTips)
        ? c.pronTips.filter(p => p && p.word).map(p => ({ word: String(p.word).trim(), tipZh: String(p.tipZh || '').trim() })).slice(0, 4)
        : []
    };
  }

  function renderDailyChunk() {
    const card = el('chunk-card');
    if (!card) return;
    const dc = getDailyChunk();
    if (!dc) {
      card.hidden = true;
      return;
    }
    card.hidden = false;

    const drill = state.chunkDrill;
    if (drill.packId !== dc.id) {
      state.chunkDrill = { packId: dc.id, started: false, masked: false, done: dc.scenarios.map(() => false), takes: {} };
    }
    if (!Array.isArray(state.chunkDrill.done) || state.chunkDrill.done.length !== dc.scenarios.length) {
      state.chunkDrill.done = dc.scenarios.map((_, i) => Boolean(state.chunkDrill.done?.[i]));
    }

    el('chunk-target').textContent = dc.chunk;
    el('chunk-example').textContent = dc.exampleEn ? `示范：${dc.exampleEn}` : '';
    el('chunk-example').hidden = !dc.exampleEn;
    el('chunk-tip').textContent = dc.tipZh || '';
    el('chunk-tip').hidden = !dc.tipZh;

    const pron = el('chunk-pron');
    pron.replaceChildren(...dc.pronTips.map(p => {
      const sp = document.createElement('button');
      sp.type = 'button';
      sp.className = 'chunk-pron-item';
      sp.textContent = `${p.word}${p.tipZh ? ` ${p.tipZh}` : ''}`;
      sp.title = '点击朗读这个词';
      sp.addEventListener('click', () => speakEnglish(p.word, true));
      return sp;
    }));
    pron.hidden = !dc.pronTips.length;

    const masked = Boolean(state.chunkDrill.masked);
    const started = Boolean(state.chunkDrill.started);
    const stepOpen = Number(state.homeStep) === 2;
    // 未展开第 2 步、也没开始时，英文词块与例句一律不露
    const heroHidden = masked || (!stepOpen && !started);
    el('chunk-hero').hidden = heroHidden;
    el('chunk-drill').hidden = !started;
    el('chunk-speak-btn').hidden = heroHidden;
    el('chunk-mask-btn').textContent = started
      ? (masked ? '偷看英文' : '重新遮住英文')
      : '遮住英文，开始造 2 句';
    // 遮住后主按钮让位给「我开口说了」，展开英文只是逃生口
    el('chunk-mask-btn').classList.toggle('primary', !started);
    el('chunk-stage-badge').textContent = masked ? '闭卷造句' : (started ? '已展开英文' : '先遮后说');

    const queuedCard = (loadData().chunks || []).find(c => !c.graduated && c.chunk.toLowerCase() === dc.chunk.toLowerCase());
    if (queuedCard && !started) {
      el('chunk-status').textContent = `这个词块已在复习队列：下次 ${queuedCard.nextReviewDate} · 第 ${queuedCard.stage} 阶。`;
    }

    renderChunkScenarios();
    renderDailyChunkSummary();
  }

  // 折叠状态下的第 2 步摘要：只给中文进度，绝不露英文词块
  function renderDailyChunkSummary() {
    const box = el('step2-summary');
    if (!box) return;
    const dc = getDailyChunk();
    if (!dc) {
      box.textContent = '';
      return;
    }
    const inQueue = (loadData().chunks || []).some(c => !c.graduated && c.chunk.toLowerCase() === dc.chunk.toLowerCase());
    const total = dc.scenarios.length;
    const doneCount = dc.scenarios.filter((_, i) => state.chunkDrill.done?.[i]).length;
    box.textContent = inQueue
      ? '已入库'
      : state.chunkDrill.started
        ? `${doneCount} / ${total} 句`
        : '未开始';
  }

  function renderChunkScenarios() {
    const dc = getDailyChunk();
    const list = el('chunk-scenario-list');
    if (!dc || !list) return;

    const total = dc.scenarios.length;
    const firstUndone = dc.scenarios.findIndex((_, i) => !state.chunkDrill.done?.[i]);
    // 依次展示：每次只给当前这一句，说完自动换下一句
    const idx = firstUndone === -1 ? total - 1 : firstUndone;
    const done = Boolean(state.chunkDrill.done?.[idx]);

    const row = document.createElement('div');
    row.className = 'chunk-scenario' + (done ? ' is-done' : '');

    const head = document.createElement('div');
    head.className = 'row space-between';
    const step = document.createElement('span');
    step.className = 'chunk-scenario-step';
    step.textContent = `第 ${idx + 1} / ${total} 句`;
    const stateBadge = document.createElement('span');
    stateBadge.className = done ? 'badge ok' : 'badge accent';
    stateBadge.textContent = done ? '已开口' : '现在说这句';
    head.append(step, stateBadge);

    const p = document.createElement('p');
    p.className = 'chunk-scenario-text';
    p.textContent = dc.scenarios[idx];

    const row2 = document.createElement('div');
    row2.className = 'row';

    const okBtn = document.createElement('button');
    okBtn.type = 'button';
    okBtn.textContent = done ? '再说一遍（回到这句）' : '我开口说了';
    okBtn.className = done ? '' : 'primary';
    okBtn.addEventListener('click', () => {
      state.chunkDrill.done[idx] = !state.chunkDrill.done[idx];
      renderChunkScenarios();
    });

    const recBtn = document.createElement('button');
    recBtn.type = 'button';
    recBtn.dataset.chunkRec = String(idx);
    recBtn.textContent = state.chunkDrill.takes?.[idx] ? '重录一句' : '录一句（可选）';
    recBtn.addEventListener('click', () => {
      if (state.recorder && state.recordingTarget?.type === 'chunk') stopRecorder(false);
      else startRecorder({ type: 'chunk', idx });
    });

    row2.append(okBtn, recBtn);
    row.append(head, p, row2);

    const take = state.chunkDrill.takes?.[idx];
    if (take?.audioUrl) {
      const audio = document.createElement('audio');
      audio.controls = true;
      audio.src = take.audioUrl;
      row.appendChild(audio);
    }
    list.replaceChildren(row);
    syncChunkAddState();
  }

  function syncChunkAddState() {
    const dc = getDailyChunk();
    const btn = el('chunk-add-queue-btn');
    if (!dc || !btn) return;
    const total = dc.scenarios.length;
    const doneCount = dc.scenarios.filter((_, i) => state.chunkDrill.done?.[i]).length;
    const inQueue = (loadData().chunks || []).some(c => !c.graduated && c.chunk.toLowerCase() === dc.chunk.toLowerCase());
    const allDone = total > 0 && doneCount === total;

    btn.disabled = !allDone && !inQueue;
    btn.textContent = inQueue
      ? '去主练 ›'
      : allDone
        ? '说完，加入复习并去主练'
        : `先说满 ${total} 句（${doneCount}/${total}）`;

    const status = el('chunk-drill-status');
    if (status) {
      status.textContent = inQueue
        ? `已入库：明天 ${addDaysKey(1)} 第 2 阶先做情景回忆。`
        : allDone
          ? `两句都开口了：点上面按钮入库，明天第 2 阶先做情景回忆。`
          : '';
    }
    renderDailyChunkSummary();
  }

  function renderChunkQueueMini() {
    const box = el('chunk-queue-mini');
    if (!box) return;
    const data = loadData();
    const stats = chunkQueueStats(data);
    if (!stats.total) {
      box.replaceChildren();
      box.textContent = '';
      return;
    }
    const frag = document.createDocumentFragment();
    const head = document.createElement('strong');
    head.textContent = `复习队列：${stats.active} 张进行中`;
    frag.appendChild(head);
    const nextStage = stats.next ? Math.min(4, Math.max(2, Number(stats.next.stage) || 2)) : 0;
    const tail = document.createTextNode(
      ` · 今日到期 ${stats.due} 张 · 已毕业 ${stats.graduated} 张` +
      (stats.next ? ` · 下一张 ${stats.next.nextReviewDate}（第 ${nextStage} 阶 ${CHUNK_STAGE_SHORT[nextStage]}）` : '')
    );
    frag.appendChild(tail);
    box.replaceChildren(frag);
  }

  function toggleChunkMask() {
    const dc = getDailyChunk();
    if (!dc) return;
    if (!state.chunkDrill.started) {
      state.chunkDrill.started = true;
      state.chunkDrill.masked = true;
    } else {
      state.chunkDrill.masked = !state.chunkDrill.masked;
    }
    renderDailyChunk();
  }

  function clampWords(text, max = 14) {
    const words = String(text || '').trim().split(/\s+/).filter(Boolean);
    if (words.length <= max) return words.join(' ');
    return `${words.slice(0, max).join(' ')}…`;
  }

  // Build Question Queue (0 Token)
  const TOPIC_STOPWORDS = new Set('the and for with you your that this from have has are was were what which who how why when where about would could should describe explain talk about into over than then them they their there here just like also some more most very really thing things people person time times place places'.split(' '));

  function topicTokens(topic) {
    const text = [
      topic?.title,
      topic?.cue,
      topic?.topic,
      ...(Array.isArray(topic?.bullets) ? topic.bullets : []),
      ...(Array.isArray(topic?.questions) ? topic.questions : []),
      ...(Array.isArray(topic?.seedQuestions) ? topic.seedQuestions : [])
    ].filter(Boolean).join(' ')
      .replace(/[（(][^）)]*[）)]/g, ' ')
      .toLowerCase();
    const words = text.match(/[a-z][a-z'-]{2,}/g) || [];
    return new Set(words.filter(w => !TOPIC_STOPWORDS.has(w)));
  }

  // 历史里每道题都记了 topic，用它统计每个话题练过几次 / 最近一次时间
  function topicUsageMap() {
    const map = new Map();
    for (const ses of loadData().sessions || []) {
      const ts = Number(ses.createdAt) || 0;
      for (const turn of ses.turns || []) {
        const name = String(turn.topic || '').trim();
        if (!name) continue;
        const rec = map.get(name) || { count: 0, lastSeen: 0 };
        rec.count += 1;
        rec.lastSeen = Math.max(rec.lastSeen, ts);
        map.set(name, rec);
      }
    }
    return map;
  }

  // 优先没练过 / 最久没练过；同档内若有主题关联要求，取重叠词最多的一组
  function pickRotatingTopic(part, usage, affinity) {
    const topics = getMergedTopics(part);
    if (!topics.length) return null;
    const scored = topics.map(t => {
      const rec = usage.get(String(t.title || '').trim()) || { count: 0, lastSeen: 0 };
      let score = 0;
      if (affinity && affinity.size) {
        for (const word of topicTokens(t)) {
          if (affinity.has(word)) score += 1;
        }
      }
      return { topic: t, count: rec.count, lastSeen: rec.lastSeen, score };
    });
    scored.sort((a, b) => a.count - b.count || a.lastSeen - b.lastSeen);
    const minCount = scored[0].count;
    let pool = scored.filter(s => s.count === minCount);
    if (affinity && affinity.size) {
      const best = Math.max(...pool.map(s => s.score));
      pool = pool.filter(s => s.score === best);
    }
    return pool[Math.floor(Math.random() * pool.length)].topic;
  }

  function buildQuestionQueue() {
    const queue = [];
    let qIdx = 0;

    const pushPart1 = p1 => {
      if (!p1) return;
      const target = p1.targetSec || [15, 25];
      const warn = p1.warnSec || 30;
      for (const q of p1.questions || []) {
        qIdx += 1;
        queue.push({ qIndex: qIdx, part: 'part1', topic: p1.topic || p1.title, question: q, bullets: [], targetSec: target, warnSec: warn });
      }
    };

    const pushPart2 = p2 => {
      if (!p2) return;
      qIdx += 1;
      queue.push({
        qIndex: qIdx,
        part: 'part2',
        topic: p2.title || 'Part 2 Cue Card',
        question: p2.cue || '',
        bullets: p2.bullets || [],
        prepSec: p2.prepSec || 60,
        targetSec: [90, p2.speakSec || 120],
        warnSec: (p2.speakSec || 120) + 15,
        p2Notes: ''
      });
      if (p2.followUp) {
        qIdx += 1;
        queue.push({ qIndex: qIdx, part: 'part2', topic: p2.title, question: p2.followUp, bullets: [], isFollowUp: true, targetSec: [15, 25], warnSec: 30 });
      }
    };

    const pushPart3 = p3 => {
      if (!p3) return;
      const enableFollowUp = p3.enableDynamicFollowUp !== false;
      const seeds = Array.isArray(p3.seedQuestions) && p3.seedQuestions.length
        ? p3.seedQuestions
        : (Array.isArray(p3.trees) && p3.trees.length ? p3.trees.map(t => t.q) : (p3.questions || []));
      for (const q of seeds) {
        qIdx += 1;
        queue.push({
          qIndex: qIdx,
          part: 'part3',
          topic: p3.topic || p3.title,
          question: q,
          bullets: [],
          enableDynamicFollowUp: enableFollowUp,
          targetSec: [25, 45],
          warnSec: 60
        });
      }
    };

    if (state.sourceMode === 'pack' && state.dailyPack?.tasks) {
      const mode = el('pack-mode-select').value;
      state.examMode = mode;
      const tasks = state.dailyPack.tasks;
      if (mode === 'part1') {
        state.examTitle = `PART1 · ${tasks.part1?.topic || tasks.part1?.title || state.dailyPack.packTitle || 'Part 1'}`;
        pushPart1(tasks.part1);
      } else if (mode === 'part2') {
        state.examTitle = `PART2 · ${tasks.part2?.title || state.dailyPack.packTitle || 'Part 2'}`;
        pushPart2(tasks.part2);
      } else if (mode === 'part3') {
        state.examTitle = `PART3 · ${tasks.part3?.topic || tasks.part3?.title || state.dailyPack.packTitle || 'Part 3'}`;
        pushPart3(tasks.part3);
      } else {
        state.examTitle = `FULL_MOCK · ${state.dailyPack.packTitle || '全真模考'}`;
        pushPart1(tasks.part1);
        pushPart2(tasks.part2);
        pushPart3(tasks.part3);
      }
    } else {
      const part = el('free-part-select').value;
      state.examMode = part;
      if (part === 'full_mock') {
        // 轮换抽题：优先没练过 / 最久没练过的题组，并让 Part 3 尽量贴着 Part 2 的主题
        const usage = topicUsageMap();
        const p1 = pickRotatingTopic('part1', usage);
        const p2 = pickRotatingTopic('part2', usage);
        const p3 = p2 ? pickRotatingTopic('part3', usage, topicTokens(p2)) : pickRotatingTopic('part3', usage);
        state.examTitle = p2 ? `FULL_MOCK · ${p2.title}` : 'FULL_MOCK · 自选全真模考';
        pushPart1(p1);
        pushPart2(p2);
        pushPart3(p3);
      } else {
        const topicId = el('free-topic-select').value;
        const chosen = getMergedTopics(part).find(t => t.id === topicId) || getMergedTopics(part)[0];
        state.examTitle = `${part.toUpperCase()} · ${chosen?.title || '自选话题'}`;
        if (part === 'part1') pushPart1(chosen);
        else if (part === 'part2') pushPart2(chosen);
        else pushPart3(chosen);
      }
    }

    return queue;
  }

  function startExamSession() {
    unlockSpeech();
    stopWarmupTimer();
    stopSpeaking();
    if (state.recorder) stopRecorder(true);
    clearRoundMemoryUrls();
    const queue = buildQuestionQueue();
    if (!queue.length) {
      el('home-status').textContent = '当前题组没有可用题目，请检查题库设置。';
      return;
    }
    el('home-status').textContent = '';
    state.queue = queue;
    state.currentIdx = 0;
    state.diagnosis = null;
    state.drillCounts = {};
    state.abTakes = {};
    state.transferTakes = {};
    state.abOverallSummary = '';
    state.studioStep = 1;
    state.abOnlyTargets = true;
    state.abShowEn = false;
    el('ab-overall-summary').hidden = true;
    el('ab-overall-summary').textContent = '';
    // 开新课即视为放弃上一轮未完成的首录草稿
    clearExamDraft();

    el('exam-live-stage').hidden = false;
    el('exam-review-stage').hidden = true;
    showView('exam');
    renderCurrentQuestion();
  }

  function clearRoundMemoryUrls() {
    for (const url of state.objectUrls) {
      try { URL.revokeObjectURL(url); } catch (e) {}
    }
    state.objectUrls = [];
  }

  // ---- 首录草稿：每录完 1 题就落盘，中途退回首页也能接着录 ----
  // 保存「完整题组」（含还没录的题），否则只录 Q1 退出再恢复时 Q2–Q4 会丢
  function serializeExamQueue() {
    return (state.queue || []).map(q => ({
      qIndex: q.qIndex,
      part: q.part,
      topic: q.topic,
      question: q.question,
      bullets: q.bullets || [],
      prepSec: q.prepSec || 60,
      targetSec: q.targetSec || [15, 25],
      warnSec: q.warnSec || 30,
      isFollowUp: Boolean(q.isFollowUp),
      isDynamicFollowUp: Boolean(q.isDynamicFollowUp),
      parentSeedIdx: q.parentSeedIdx,
      enableDynamicFollowUp: q.enableDynamicFollowUp !== false,
      durationSec: q.durationSec || 0,
      audioKey: q.audioKey || '',
      mimeType: q.mimeType || 'audio/mp4',
      p2Notes: q.p2Notes || ''
    }));
  }

  function loadExamDraft() {
    try {
      const raw = localStorage.getItem(EXAM_DRAFT_STORAGE);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.queue) || !parsed.queue.length) return null;
      return parsed;
    } catch (e) {
      return null;
    }
  }

  function clearExamDraft() {
    try { localStorage.removeItem(EXAM_DRAFT_STORAGE); } catch (e) {}
    renderDraftCard();
  }

  function saveExamDraft() {
    try {
      const queue = serializeExamQueue();
      const recorded = queue.filter(q => q.audioKey).length;
      // 一题都没录就没有「续课」可言，不留草稿
      if (!queue.length || !recorded) {
        localStorage.removeItem(EXAM_DRAFT_STORAGE);
        renderDraftCard();
        return;
      }
      const nextIdx = queue.findIndex(q => !q.audioKey);
      localStorage.setItem(EXAM_DRAFT_STORAGE, JSON.stringify({
        version: 2,
        examMode: state.examMode,
        examTitle: state.examTitle,
        currentIdx: nextIdx === -1 ? queue.length - 1 : nextIdx,
        updatedAt: Date.now(),
        queue
      }));
      renderDraftCard();
    } catch (e) {}
  }

  function renderDraftCard() {
    const card = el('draft-card');
    if (!card) return;
    const snap = loadExamDraft();
    if (!snap) {
      card.hidden = true;
      return;
    }
    const total = snap.queue.length;
    const recorded = snap.queue.filter(q => q.audioKey).length;
    const nextIdx = snap.queue.findIndex(q => !q.audioKey);
    const resumeNo = nextIdx === -1 ? total : nextIdx + 1;
    el('draft-title').textContent = snap.examTitle || '未完成的脱稿首录';
    el('draft-progress').textContent = `已录 ${recorded} / ${total} 题`;
    el('draft-meta').textContent = nextIdx === -1
      ? `${formatDateTime(snap.updatedAt || Date.now())} · ${total} 题都录完了，继续去自听提交`
      : `继续第 ${resumeNo} / ${total} 题 · ${formatDateTime(snap.updatedAt || Date.now())} · 录音只存在本机`;
    el('draft-resume-btn').textContent = nextIdx === -1 ? '继续 → 自听提交' : `继续录制第 ${resumeNo} 题`;
    el('draft-recap-btn').textContent = `用已录的 ${recorded} 题开始复盘`;
    card.hidden = false;
  }

  async function restoreExamDraft(snap, mode = 'continue') {
    if (!snap || !Array.isArray(snap.queue) || !snap.queue.length) return;
    unlockSpeech();
    stopSpeaking();
    if (state.recorder) stopRecorder(true);
    clearRoundMemoryUrls();
    state.examMode = snap.examMode || 'part1';
    state.examTitle = snap.examTitle || '未完成的脱稿首录';
    state.diagnosis = null;
    state.drillCounts = {};
    state.abTakes = {};
    state.transferTakes = {};
    state.abOverallSummary = '';
    el('ab-overall-summary').hidden = true;
    el('ab-overall-summary').textContent = '';

    const queue = [];
    for (const q of snap.queue) {
      const item = { ...q, blob: null, audioUrl: '' };
      if (q.audioKey) {
        const blob = await loadAudioBlob(q.audioKey);
        if (blob) {
          item.blob = blob;
          item.audioUrl = URL.createObjectURL(blob);
          state.objectUrls.push(item.audioUrl);
        }
      }
      queue.push(item);
    }
    state.queue = queue;
    // 续课：直接定位到第一道还没录的题，而不是上次停下的索引
    const firstUnrecorded = queue.findIndex(q => !q.blob);
    const fallback = Math.min(Math.max(0, Number(snap.currentIdx) || 0), queue.length - 1);
    state.currentIdx = firstUnrecorded === -1 ? fallback : firstUnrecorded;
    el('exam-live-stage').hidden = false;
    el('exam-review-stage').hidden = true;
    showView('exam');
    renderCurrentQuestion();
    if (mode === 'recap' || firstUnrecorded === -1) showSelfListenStage();
  }

  // View 2: Exam Stage Rendering & Timers
  function stopP2PrepTimer() {
    if (state.p2PrepTimerId) {
      clearInterval(state.p2PrepTimerId);
      state.p2PrepTimerId = null;
    }
  }

  function startP2PrepTimer(sec) {
    stopP2PrepTimer();
    state.p2PrepRemain = sec;
    const render = () => {
      el('p2-timer-label').textContent = `Part 2 准备倒计时：${formatSec(state.p2PrepRemain)}`;
    };
    render();
    state.p2PrepTimerId = setInterval(() => {
      state.p2PrepRemain -= 1;
      if (state.p2PrepRemain <= 0) {
        stopP2PrepTimer();
        el('p2-timer-label').textContent = '准备时间到，请点下方开始录音独白！';
        return;
      }
      render();
    }, 1000);
  }

  function renderPaceMeter(sec, item) {
    el('rec-clock').textContent = formatSec(sec);
    const [minSec, maxSec] = item.targetSec || [15, 25];
    const warnSec = item.warnSec || 30;
    const scaleMax = Math.max(warnSec * 1.25, maxSec * 1.3);
    const fillPct = Math.min(100, (sec / scaleMax) * 100);
    const greenLeft = (minSec / scaleMax) * 100;
    const greenWidth = Math.max(8, ((maxSec - minSec) / scaleMax) * 100);

    el('pace-green-zone').style.left = `${greenLeft}%`;
    el('pace-green-zone').style.width = `${greenWidth}%`;
    const fill = el('pace-fill');
    fill.style.width = `${fillPct}%`;

    // 刻度标注：目标起步 / 目标上限 / 超时提醒
    const ticksEl = el('pace-ticks');
    if (ticksEl) {
      const marks = [...new Set([minSec, maxSec, warnSec])];
      ticksEl.replaceChildren(...marks.map(mark => {
        const sp = document.createElement('span');
        sp.className = 'pace-tick' + (mark === warnSec ? ' warn' : '');
        sp.style.left = `${Math.min(100, (mark / scaleMax) * 100)}%`;
        sp.textContent = `${mark}s`;
        return sp;
      }));
    }

    const hint = el('pace-hint');
    if (sec === 0) {
      fill.className = 'pace-fill';
      hint.className = 'pace-hint';
      hint.textContent = item.part === 'part2' && !item.isFollowUp
        ? `Part 2 目标 ${minSec}–${maxSec} 秒长答`
        : `${item.part.toUpperCase()} 目标 ${minSec}–${maxSec} 秒（绿区）`;
    } else if (sec > warnSec) {
      fill.className = 'pace-fill over';
      hint.className = 'pace-hint over';
      hint.textContent = `已超过 ${warnSec} 秒，建议收尾！`;
    } else if (sec >= minSec && sec <= maxSec) {
      fill.className = 'pace-fill good';
      hint.className = 'pace-hint good';
      hint.textContent = '节奏刚刚好（绿区）';
    } else if (sec < minSec) {
      fill.className = 'pace-fill';
      hint.className = 'pace-hint';
      hint.textContent = `继续展开（目标 ${minSec}–${maxSec} 秒）`;
    } else {
      fill.className = 'pace-fill';
      hint.className = 'pace-hint';
      hint.textContent = '可以准备自然收尾';
    }
  }

  function renderCurrentQuestion() {
    stopP2PrepTimer();
    const item = state.queue[state.currentIdx];
    if (!item) return;

    el('exam-step-badge').textContent = `第 ${state.currentIdx + 1} / ${state.queue.length} 题`;
    el('exam-part-title').textContent = `${item.part.toUpperCase()}${item.isFollowUp ? ' 追问' : ''} · ${item.topic || ''}`;

    const isP2Cue = item.part === 'part2' && !item.isFollowUp;
    state.blindRevealed = isP2Cue;
    el('blind-mask').hidden = isP2Cue;
    el('question-visible-box').hidden = !isP2Cue;
    el('exam-question-text').textContent = item.question;

    const ul = el('exam-cue-bullets');
    if (item.bullets && item.bullets.length) {
      ul.replaceChildren(...item.bullets.map(b => {
        const li = document.createElement('li');
        li.textContent = b;
        return li;
      }));
      ul.hidden = false;
    } else {
      ul.hidden = true;
      ul.replaceChildren();
    }

    el('p2-prep-box').hidden = !isP2Cue;
    if (isP2Cue) {
      el('p2-notes-input').value = item.p2Notes || '';
      el('p2-timer-label').textContent = `Part 2 准备倒计时：${formatSec(item.prepSec || 60)}`;
    }

    renderPaceMeter(item.durationSec || 0, item);
    el('vol-bar').style.width = '0%';

    renderExamControls();
    const isFullMock = state.examMode === 'full_mock';
    const hasAudio = Boolean(item.blob);
    el('exam-status').textContent = hasAudio
      ? (isFullMock
        ? `本题已录好（${(item.durationSec || 0).toFixed(1)} 秒），点「下一题」继续。`
        : `本题已录好（${(item.durationSec || 0).toFixed(1)} 秒），可点「下一题」，或先「重录本题」。`)
      : (isFullMock ? '全真模考模式（禁用重录与中文救急），听完请一次录完。' : '听完英文提问后，点「开始录音作答」（0 Token 本地录制）。');

    speakEnglish(item.question);
  }

  // 考场台底部主按钮：录前 → 录制中 → 录后（下一题），同一位置只留一个主按钮
  function renderExamControls() {
    const item = state.queue[state.currentIdx];
    if (!item) return;
    const isFullMock = state.examMode === 'full_mock';
    const recording = Boolean(state.recorder && state.recordingTarget?.type === 'exam' && Number(state.recordingTarget.idx) === state.currentIdx);
    const hasAudio = Boolean(item.blob);
    const recordedCount = state.queue.filter(q => q.blob).length;
    const isLast = state.currentIdx === state.queue.length - 1;

    const recBtn = el('exam-rec-btn');
    const nextBtn = el('exam-next-btn');
    const reBtn = el('exam-rerecord-btn');
    const recapBtn = el('exam-recap-btn');

    recBtn.hidden = hasAudio && !recording;
    recBtn.disabled = state.busy || (isFullMock && hasAudio);
    if (!recording) recBtn.textContent = '开始录音作答';

    nextBtn.hidden = !hasAudio || recording;
    nextBtn.disabled = !hasAudio || state.busy;
    nextBtn.textContent = isLast ? '完成全部录音 → 自听' : '下一题';

    reBtn.hidden = !hasAudio || recording || isFullMock;
    reBtn.disabled = Boolean(state.recorder) || state.busy;

    recapBtn.hidden = false;
    recapBtn.disabled = recordedCount === 0 || state.busy;
    recapBtn.textContent = `现在复盘（已录 ${recordedCount} 题）`;

    el('open-sos-btn').hidden = isFullMock;
  }

  function showSelfListenStage() {
    stopSpeaking();
    stopP2PrepTimer();
    const isFullMock = state.examMode === 'full_mock';
    el('exam-live-stage').hidden = true;
    el('exam-review-stage').hidden = false;
    el('back-to-questions-btn').hidden = isFullMock;

    // 只复盘已经录过的题：录 1 题也能立刻收工诊断
    const recorded = state.queue.map((item, idx) => ({ item, idx })).filter(x => x.item.blob || x.item.audioUrl);
    const noticeTitle = el('review-notice-title');
    if (noticeTitle) {
      noticeTitle.textContent = recorded.length >= state.queue.length
        ? '全部题目已录完'
        : `已录 ${recorded.length} / ${state.queue.length} 题，可以先复盘`;
    }

    const list = el('self-listen-list');
    list.replaceChildren();

    recorded.forEach(({ item, idx }) => {
      const box = document.createElement('div');
      box.className = 'self-listen-item';

      const head = document.createElement('div');
      head.className = 'row space-between';
      const title = document.createElement('strong');
      title.textContent = `Q${idx + 1}（${item.part.toUpperCase()} · ${(item.durationSec || 0).toFixed(1)} 秒）`;
      head.appendChild(title);
      if (!isFullMock) {
        const reBtn = document.createElement('button');
        reBtn.type = 'button';
        reBtn.textContent = '跳回重录';
        reBtn.addEventListener('click', () => {
          state.currentIdx = idx;
          el('exam-review-stage').hidden = true;
          el('exam-live-stage').hidden = false;
          renderCurrentQuestion();
        });
        head.appendChild(reBtn);
      }

      const qP = document.createElement('p');
      qP.className = 'sub';
      qP.style.margin = '0';
      qP.textContent = item.question;

      box.append(head, qP);
      if (item.audioUrl) {
        const audio = document.createElement('audio');
        audio.controls = true;
        audio.preload = 'metadata';
        audio.src = item.audioUrl;
        box.appendChild(audio);
      }
      list.appendChild(box);
    });
  }

  // Recording Engine (Exam, Take B AB, Transfer)
  function startVolumeMeter(stream) {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
        ctx.resume().catch(() => {});
      }
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      src.connect(analyser);
      state.audioCtx = ctx;
      state.analyser = analyser;
      const buf = new Uint8Array(analyser.frequencyBinCount);
      const tick = () => {
        if (!state.analyser) return;
        state.analyser.getByteFrequencyData(buf);
        const avg = buf.reduce((a, b) => a + b, 0) / buf.length;
        el('vol-bar').style.width = `${Math.min(100, Math.round((avg / 90) * 100))}%`;
        state.volRafId = requestAnimationFrame(tick);
      };
      tick();
    } catch (e) {}
  }

  function releaseMic() {
    if (state.recTimerId) {
      clearInterval(state.recTimerId);
      state.recTimerId = null;
    }
    if (state.volRafId) {
      cancelAnimationFrame(state.volRafId);
      state.volRafId = null;
    }
    if (state.audioCtx) {
      try { state.audioCtx.close(); } catch (e) {}
      state.audioCtx = null;
      state.analyser = null;
    }
    if (state.mediaStream) {
      state.mediaStream.getTracks().forEach(t => { try { t.stop(); } catch (e) {} });
      state.mediaStream = null;
    }
    state.recorder = null;
    el('vol-bar').style.width = '0%';
  }

  function reportRecError(target, message) {
    if (!message) return;
    if (target?.type === 'exam') el('exam-status').textContent = message;
    else if (target?.type === 'sos') el('sos-status').textContent = message;
    else showToast(message, 'error');
  }

  let recStarting = false;
  async function startRecorder(target) {
    if (state.busy || state.recorder || recStarting) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      alert('当前浏览器不支持录音，请在 Safari / Chrome 中通过 HTTPS 访问。');
      return;
    }
    stopSpeaking();
    stopP2PrepTimer();

    if (target.type === 'exam') {
      const curItem = state.queue[target.idx];
      if (curItem && curItem.part === 'part2' && !curItem.isFollowUp) {
        curItem.p2Notes = el('p2-notes-input').value.trim();
      }
      el('exam-status').textContent = '正在请求麦克风权限…';
    }

    recStarting = true;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeType = pickMimeType();
      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      state.mediaStream = stream;
      state.recorder = recorder;
      state.chunks = [];
      state.recordingTarget = target;
      state.recStartMs = Date.now();

      if (target.type === 'exam') startVolumeMeter(stream);

      recorder.ondataavailable = e => {
        if (e.data && e.data.size > 0) state.chunks.push(e.data);
      };

      recorder.onstop = async () => {
        const finishedTarget = state.recordingTarget;
        const durationSec = Math.max(0.5, (Date.now() - state.recStartMs) / 1000);
        const actualType = (recorder.mimeType || mimeType || 'audio/mp4').split(';')[0];
        const blob = new Blob(state.chunks, { type: actualType });
        state.recordingTarget = null;
        releaseMic();
        resetAllRecordingUIs();

        if (!blob.size || !finishedTarget || finishedTarget.cancelled) {
          if (finishedTarget?.type === 'exam') renderExamControls();
          return;
        }
        if (finishedTarget.type === 'sos') {
          await requestSosHelp({ blob, mimeType: actualType });
          return;
        }

        if (finishedTarget.type === 'warmup') {
          const audioUrl = URL.createObjectURL(blob);
          state.objectUrls.push(audioUrl);
          state.wuAudioUrl = audioUrl;
          const wuAudio = el('wu-audio');
          if (wuAudio) {
            wuAudio.src = audioUrl;
            wuAudio.hidden = false;
          }
          return;
        }

        if (finishedTarget.type === 'chunk') {
          const chunkUrl = URL.createObjectURL(blob);
          state.objectUrls.push(chunkUrl);
          if (!state.chunkDrill.takes) state.chunkDrill.takes = {};
          state.chunkDrill.takes[finishedTarget.idx] = { audioUrl: chunkUrl, durationSec };
          renderChunkScenarios();
          return;
        }

        const audioUrl = URL.createObjectURL(blob);
        state.objectUrls.push(audioUrl);
        const audioKey = `aud_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        saveAudioBlob(audioKey, blob);

        if (finishedTarget.type === 'exam') {
          const item = state.queue[finishedTarget.idx];
          item.blob = blob;
          item.mimeType = actualType;
          item.audioUrl = audioUrl;
          item.audioKey = audioKey;
          item.durationSec = durationSec;
          noteAnswerRecorded();
          saveExamDraft();
          renderCurrentQuestion();
          if (item.part === 'part3' && item.enableDynamicFollowUp && !item.isDynamicFollowUp && getApiKey()) {
            await generatePart3FollowUp(finishedTarget.idx);
          }
        } else if (finishedTarget.type === 'ab') {
          const prev = state.abTakes[finishedTarget.idx] || {};
          state.abTakes[finishedTarget.idx] = {
            ...prev,
            blob,
            mimeType: actualType,
            audioUrl,
            audioKey,
            durationSec,
            activeTrack: 'B',
            verify: null
          };
          saveActiveStudio();
          renderABSection();
        } else if (finishedTarget.type === 'transfer') {
          state.transferTakes[finishedTarget.idx] = { audioKey, audioUrl, durationSec };
          saveActiveStudio();
          renderTransferSection();
        }
      };

      recorder.start();
      applyRecordingUI(target);
    } catch (err) {
      releaseMic();
      resetAllRecordingUIs();
      reportRecError(target, '无法打开麦克风，请检查浏览器录音权限后重试。');
    } finally {
      recStarting = false;
    }
  }

  // API Call A: Part 3 Dynamic Follow-Up (on demand per seed question)
  async function generatePart3FollowUp(idx) {
    const item = state.queue[idx];
    if (!item || !item.blob) return;
    state.busy = true;
    renderExamControls();
    el('exam-status').textContent = 'Part 3 考官正在根据你的观点生成临场追问…';
    let fuCreated = false;
    try {
      const base64 = await blobToBase64(item.blob);
      const res = await callGemini({
        systemInstruction: 'You are a realistic IELTS Speaking Part 3 examiner. Ask 1 concise, analytical follow-up question directly challenging or probing the specific point or gap in what the candidate just said.',
        parts: [
          { text: `Part 3 Question: ${item.question}\nListen to the candidate audio and return ONLY JSON: {"transcript": "strictly verbatim brief transcript preserving errors", "followUpQuestion": "1 concise spoken IELTS Part 3 follow-up question ending with ?"}` },
          { inlineData: { mimeType: item.mimeType, data: base64 } }
        ],
        temperature: 0.35,
        timeoutMs: 25000
      });
      const fuText = String(res.followUpQuestion || '').trim();
      if (fuText) {
        const nextItem = state.queue[idx + 1];
        if (nextItem && nextItem.isDynamicFollowUp && nextItem.parentSeedIdx === idx) {
          nextItem.question = fuText;
          nextItem.blob = null;
          nextItem.audioUrl = '';
          nextItem.audioKey = '';
          nextItem.durationSec = 0;
        } else {
          state.queue.splice(idx + 1, 0, {
            qIndex: idx + 2,
            part: 'part3',
            topic: item.topic,
            question: fuText,
            bullets: [],
            isFollowUp: true,
            isDynamicFollowUp: true,
            parentSeedIdx: idx,
            targetSec: [25, 45],
            warnSec: 60
          });
          state.queue.forEach((q, i) => { q.qIndex = i + 1; });
        }
        el('exam-step-badge').textContent = `第 ${state.currentIdx + 1} / ${state.queue.length} 题`;
        fuCreated = true;
        el('exam-status').textContent = '已生成 Part 3 临场追问！点「下一题（临场追问）」直接作答。';
      } else {
        el('exam-status').textContent = '本题已录好，可点「下一题」。';
      }
    } catch (err) {
      el('exam-status').textContent = `临场追问生成跳过（${err.message}），可直接点「下一题」。`;
    } finally {
      state.busy = false;
      renderExamControls();
      if (fuCreated) el('exam-next-btn').textContent = '下一题（临场追问）';
    }
  }

  function applyRecordingUI(target) {
    if (target.type === 'exam') {
      // 录制中：主按钮原地变成「完成本题录音（计时）」
      renderExamControls();
      const btn = el('exam-rec-btn');
      btn.hidden = false;
      btn.disabled = false;
      btn.textContent = '完成本题录音（00:00）';
      btn.classList.add('recording');
      el('exam-status').textContent = '正在录音…停顿思考不会抢话，说完点「完成本题录音」。';
      const item = state.queue[target.idx];
      state.recTimerId = setInterval(() => {
        const sec = (Date.now() - state.recStartMs) / 1000;
        btn.textContent = `完成本题录音（${formatSec(sec)}）`;
        renderPaceMeter(sec, item);
      }, 250);
    } else if (target.type === 'ab') {
      const btn = document.querySelector(`[data-ab-rec="${target.idx}"]`);
      if (btn) {
        btn.textContent = '停止二录（00:00）';
        btn.classList.add('recording');
      }
      state.recTimerId = setInterval(() => {
        const sec = (Date.now() - state.recStartMs) / 1000;
        if (btn) btn.textContent = `停止二录（${formatSec(sec)}）`;
      }, 300);
    } else if (target.type === 'transfer') {
      const btn = document.querySelector(`[data-tr-rec="${target.idx}"]`);
      if (btn) {
        btn.textContent = '停止录音';
        btn.classList.add('recording');
      }
    } else if (target.type === 'warmup') {
      const btn = el('wu-rec-btn');
      if (btn) {
        btn.textContent = '停止试说';
        btn.classList.add('recording');
      }
    } else if (target.type === 'chunk') {
      const btn = document.querySelector(`[data-chunk-rec="${target.idx}"]`);
      if (btn) {
        btn.textContent = '停止录音';
        btn.classList.add('recording');
      }
      el('chunk-drill-status').textContent = '正在录这一句，说完点「停止录音」。';
    } else if (target.type === 'sos') {
      el('sos-rec-btn').textContent = '停止并求助';
      el('sos-rec-btn').classList.add('recording');
      el('sos-status').textContent = '正在录你的中文救急问题…';
    }
  }

  function resetAllRecordingUIs() {
    el('exam-rec-btn').classList.remove('recording');
    el('sos-rec-btn').textContent = '录一句中文';
    el('sos-rec-btn').classList.remove('recording');
    document.querySelectorAll('[data-ab-rec]').forEach(b => {
      b.textContent = b.dataset.hasB === '1' ? '重录二录 B' : '录制二录 B';
      b.classList.remove('recording');
    });
    document.querySelectorAll('[data-tr-rec]').forEach(b => {
      b.textContent = '录音自检';
      b.classList.remove('recording');
    });
    document.querySelectorAll('[data-chunk-rec]').forEach(b => {
      b.textContent = state.chunkDrill?.takes?.[Number(b.dataset.chunkRec)] ? '重录一句' : '录一句（可选）';
      b.classList.remove('recording');
    });
    const wuBtn = el('wu-rec-btn');
    if (wuBtn) {
      wuBtn.textContent = '试说录音（可选）';
      wuBtn.classList.remove('recording');
    }
  }

  function stopRecorder(cancel = false) {
    if (!state.recorder) return;
    if (cancel && state.recordingTarget) state.recordingTarget.cancelled = true;
    try {
      if (state.recorder.state !== 'inactive') state.recorder.stop();
    } catch (e) {
      releaseMic();
      resetAllRecordingUIs();
    }
  }

  // 逐题请求片段：题干 + Part 2 题卡提示点 + 关键词草稿（原文/无音频两条路都用同一份口径）
  function buildQuestionPart(item, { transcriptOnly = false, transcript = '' } = {}) {
    const partLabel = String(item.part || 'part1').toUpperCase();
    const dur = Number(item.durationSec || 0).toFixed(1);
    const audioNote = transcriptOnly ? ', NO AUDIO — evaluate from the verbatim transcript below' : '';
    const lines = [`Question #${item.qIndex} (${partLabel}, duration ${dur}s${audioNote}): ${item.question}`];
    if (Array.isArray(item.bullets) && item.bullets.length) {
      lines.push(`Cue card bullet points (check coverage & development): ${item.bullets.map((b, i) => `(${i + 1}) ${b}`).join(' ')}`);
    }
    if (item.p2Notes) lines.push(`Candidate keyword notes for Part 2: ${item.p2Notes}`);
    if (transcriptOnly) lines.push(`Verbatim Transcript: ${transcript || ''}`);
    return lines.join('\n');
  }

  function buildDiagnosisPrompt({ mode, title, knownFacts, existingErrors, hasPart2 }) {
    return [
      `IELTS Speaking Practice Batch Diagnostic (${String(mode || 'part1').toUpperCase()} - ${title || 'Practice'})`,
      'Candidate Target: Band 6.5.',
      knownFacts ? `Known candidate background facts: ${knownFacts}` : '',
      existingErrors ? `Previously observed error patterns: ${existingErrors}` : '',
      'Listen carefully to EACH question + audio/transcript below in order, and return ONLY a single JSON object with keys:',
      'For Part 2 answers, the cue card bullet points are provided with the question — explicitly check in "directAnswerNote" / "timingNote" whether every bullet was covered and how well it was developed (missing bullets count as lost marks).',
      '- "perQuestion": array matching each question in order: {"qIndex": integer, "question": string, "durationSec": number, "fillerCount": integer (count of uh/um/er/false-start stumbles), "transcript": STRICTLY VERBATIM transcription preserving ALL grammar mistakes, hesitations (um/uh), repetitions, incomplete sentences and [unclear] for genuinely unintelligible words — NEVER auto-correct their English, "answeredDirectly": boolean (true only if they directly answered what the question asked rather than drifting off-topic), "directAnswerNote": concise Chinese note, "timingNote": concise Chinese comment referencing actual duration}.',
      '- "bandSnapshot": {"fc": "Fluency & Coherence brief Band estimate + 1-line note", "lr": "Lexical Resource brief Band + 1-line note", "gra": "Grammatical Range & Accuracy brief Band + 1-line note", "p": "Pronunciation/clarity brief Band + 1-line note — ONLY from real audio; never invent a pronunciation score for answers that have no audio", "summary": "2-sentence concise Chinese summary calibrated to Band 6.5 goal"}.',
      '- "pronunciationWatch": array of 0-4 objects {"heardAs": "what it actually sounded like", "intended": "the word or chunk they meant", "tipZh": "1 short Chinese tip on the sound"}. ONLY list words the candidate clearly KNOWS but mispronounced so that it sounded like another word (e.g. share back → shared bikes, square lane → scrolling, traffic drum → traffic jam). Return [] when nothing stands out; never turn grammar errors into pronunciation items.',
      '- "fixes": UNLIMITED sentence-by-sentence array scanning EVERY sentence across ALL answers so NO Band <6.5 grammar error, off-topic/timing issue, or awkward expression is missed (no artificial 2-3 cap). Sort must_fix first, then upgrade. Each item: {"id": "f1", "qIndex": integer, "sentenceIndex": integer (1-based within that answer), "priority": "must_fix"|"upgrade", "category": "审题与节奏"|"基础语法 GRA"|"地道改述 LR"|"发音重音 P", "fullSentence": "complete sentence from transcript containing the issue", "originalQuote": "exact substring inside fullSentence", "problemZh": "1-2 concise Chinese sentences (no fluff)", "safeEn": "Band 6.0 safe natural spoken sentence", "upgradeEn": "Band 6.5+ idiomatic spoken sentence", "stressHint": "brief Chinese tip on sentence stress/pausing/pronunciation"}.',
      '- "keepGood": array of 1-4 genuinely natural or accurate expressions/sentences from the candidate\'s own answers worth keeping: {"qIndex": integer, "quote": string, "whyGoodZh": "1 concise Chinese sentence"}.',
      hasPart2
        ? '- "p2Outline": {"hook": "1-line opening keyword skeleton", "body": ["bullet 1 keywords", "bullet 2 keywords", "bullet 3 keywords"], "takeaway": "1-line closing reflection keywords"} AND "p2PolishedRef": "130-160 word natural Band 6.5 spoken Part 2 reference answer reusing the candidate\'s own facts/ideas where possible".'
        : '- "p2Outline": null, "p2PolishedRef": ""',
      '- "profileUpdates": {"newFacts": array of 0-2 concise Chinese personal facts not already listed above, "errorTags": array of 1-4 objects {"tag": "short canonical Chinese error tag like 动词不定式否定 (choose not to)", "example": "exact short quote from THIS round illustrating that tag"}}.'
    ].filter(Boolean).join('\n\n');
  }

  // API Call #1: Batch Whole-Round Diagnosis
  async function submitPackToGemini() {
    if (state.busy) return;
    if (!getApiKey()) {
      el('api-dialog').showModal();
      el('api-key').focus();
      el('submit-pack-status').textContent = '请先设置并保存 Gemini API Key。';
      return;
    }

    const recorded = state.queue.filter(q => q.blob);
    if (!recorded.length) {
      el('submit-pack-status').textContent = '请至少录制 1 道题再提交诊断。';
      return;
    }

    state.busy = true;
    el('submit-pack-btn').disabled = true;
    el('back-to-questions-btn').disabled = true;
    el('submit-pack-status').textContent = `正在打包 ${recorded.length} 段音频发送第 1 次诊断请求（约需几秒）…`;

    try {
      const data = loadData();
      const knownFacts = (data.profile.facts || []).join('；');
      const existingErrors = (data.profile.errorPatterns || []).map(p => p.label).join('、');
      const hasPart2 = recorded.some(item => item.part === 'part2' && !item.isFollowUp);

      const parts = [{
        text: buildDiagnosisPrompt({
          mode: state.examMode,
          title: state.examTitle,
          knownFacts,
          existingErrors,
          hasPart2
        })
      }];

      for (const item of recorded) {
        const b64 = await blobToBase64(item.blob);
        parts.push({ text: buildQuestionPart(item) });
        parts.push({ inlineData: { mimeType: item.mimeType, data: b64 } });
      }

      const diag = await callGemini({
        systemInstruction: 'You are an experienced IELTS Speaking examiner and strict verbatim transcriber. Rule #1: verbatim transcripts must NEVER silently fix mistakes. Rule #2: scan every sentence across all answers without omitting errors, while keeping Chinese explanations concise (1-2 sentences, zero fluff).',
        parts,
        temperature: 0.25,
        timeoutMs: 90000
      });

      // 先做一次原文核对，过滤模型幻觉出来的「不存在的错句」
      const verified = applyFixVerification(diag);
      state.diagnosis = verified;
      state.fixFilter = 'all';
      state.onlyTargets = false;
      state.drillCounts = {};
      state.abTargets = autoPickAbTargets(verified);
      state.transferPrompts = Array.isArray(state.dailyPack?.transfer) ? state.dailyPack.transfer : [];

      // Save to persistent learner profile & session history
      state.activeSessionId = saveBatchSession(data, recorded, verified);
      saveActiveStudio();
      clearExamDraft();
      renderResumeCard();
      pruneAudioBlobs();
      renderMemoryDrawer();

      renderStudioView();
      showView('studio');
      el('submit-pack-status').textContent = '';
    } catch (err) {
      el('submit-pack-status').textContent = err.message || '打包诊断失败，你的本地录音都还保留着，可直接重试。';
    } finally {
      state.busy = false;
      el('submit-pack-btn').disabled = false;
      el('back-to-questions-btn').disabled = false;
    }
  }

  // ---- 错因标签归一化：模型每次措辞都会漂移，不归并就会把同一个病灶拆成多条 ----
  const ERROR_LABEL_GROUPS = [
    ['动词不定式否定', '不定式否定', '不定式错误', '动词不定式错误', 'to不定式否定'],
    ['第三人称单数', '三单', '主谓一致', '主谓一致错误', '主语谓语不一致'],
    ['时态', '时态错误', '时态混用', '时态不一致', '过去时错误'],
    ['冠词', '冠词缺失', '冠词误用', '冠词漏用'],
    ['介词', '介词误用', '介词搭配', '介词缺失'],
    ['名词单复数', '单复数', '单复数错误', '可数不可数', '复数形式'],
    ['词性误用', '词性错误', '词性'],
    ['中式表达', '中式英语', '中文直译', '直译'],
    ['卡顿与填充', '卡顿', '停顿', '流利度', '卡壳'],
    ['重复用词', '词汇重复', '重复'],
    ['语序', '语序错误', '句子语序'],
    ['比较级', '比较级最高级', '比较级错误'],
    ['被动语态', '被动语态错误', '被动'],
    ['连词与从句', '从句', '连词误用', '从句结构']
  ];

  // 去空格、去中英标点、去括号补充说明（括号里常是例句，不是标签本体）
  function normalizeErrorLabel(raw) {
    return String(raw || '')
      .replace(/[（(][^）)]*[）)]/g, '')
      .replace(/[\s\u3000·・\-—_/、,，.。;；:：'"“”‘’`~!！?？|]+/g, '')
      .replace(/[\[\]【】<>《》]/g, '')
      .toLowerCase();
  }

  const ERROR_LABEL_ALIAS = (() => {
    const map = {};
    for (const group of ERROR_LABEL_GROUPS) {
      const canonical = normalizeErrorLabel(group[0]);
      for (const word of group) map[normalizeErrorLabel(word)] = canonical;
    }
    return map;
  })();

  function editDistance(a, b) {
    if (a === b) return 0;
    const m = a.length;
    const n = b.length;
    if (!m) return n;
    if (!n) return m;
    let prev = new Array(n + 1);
    let cur = new Array(n + 1);
    for (let j = 0; j <= n; j += 1) prev[j] = j;
    for (let i = 1; i <= m; i += 1) {
      cur[0] = i;
      for (let j = 1; j <= n; j += 1) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      }
      [prev, cur] = [cur, prev];
    }
    return prev[n];
  }

  function errorLabelKey(raw) {
    const norm = normalizeErrorLabel(raw);
    return ERROR_LABEL_ALIAS[norm] || norm;
  }

  function isSameErrorLabel(keyA, keyB) {
    if (!keyA || !keyB) return false;
    if (keyA === keyB) return true;
    const shorter = keyA.length <= keyB.length ? keyA : keyB;
    const longer = keyA.length <= keyB.length ? keyB : keyA;
    if (shorter.length >= 4 && longer.includes(shorter) && longer.length - shorter.length <= 3) return true;
    const dist = editDistance(keyA, keyB);
    return dist <= 2 && dist / Math.max(keyA.length, keyB.length) <= 0.34;
  }

  function findErrorPattern(patterns, label) {
    const key = errorLabelKey(label);
    return patterns.find(p => isSameErrorLabel(errorLabelKey(p.label || p.key || ''), key));
  }

  // 合并既有条目（老数据里可能已经漂移出好几条同义记录）
  function compactErrorPatterns(patterns) {
    const merged = [];
    for (const p of patterns || []) {
      if (!p) continue;
      const label = String(p.label || p.key || '').trim();
      if (!label) continue;
      const hit = findErrorPattern(merged, label);
      if (!hit) {
        merged.push({
          key: errorLabelKey(label),
          label,
          example: String(p.example || '').trim(),
          count: Number(p.count) || 1,
          lastSeen: Number(p.lastSeen) || 0
        });
        continue;
      }
      hit.count += Number(p.count) || 1;
      hit.lastSeen = Math.max(hit.lastSeen, Number(p.lastSeen) || 0);
      if ((Number(p.lastSeen) || 0) >= (hit.lastSeen || 0) && String(p.example || '').trim()) {
        hit.example = String(p.example).trim();
      } else if (!hit.example && String(p.example || '').trim()) {
        hit.example = String(p.example).trim();
      }
    }
    return merged.sort((a, b) => (b.count - a.count) || (b.lastSeen - a.lastSeen));
  }

  function mergeErrorPattern(patterns, label, example) {
    const hit = findErrorPattern(patterns, label);
    const cleanExample = String(example || '').trim();
    if (hit) {
      hit.count = (Number(hit.count) || 1) + 1;
      hit.lastSeen = Date.now();
      if (cleanExample) hit.example = cleanExample;
      // 同一病灶换了个更具体的说法时不改主标签，但记下别名方便排查
      if (!Array.isArray(hit.aliases)) hit.aliases = [];
      const raw = String(label || '').trim();
      if (raw && raw !== hit.label && !hit.aliases.includes(raw)) hit.aliases.push(raw);
      return hit;
    }
    // 存库前去掉括号里的举例说明，只留病灶本体
    const displayLabel = String(label || '')
      .replace(/[（(][^）)]*[）)]/g, '')
      .replace(/\s+/g, ' ')
      .trim() || String(label || '').trim();
    const entry = {
      key: errorLabelKey(displayLabel),
      label: displayLabel,
      example: cleanExample,
      count: 1,
      lastSeen: Date.now()
    };
    patterns.push(entry);
    return entry;
  }

  function saveBatchSession(data, recorded, diag) {
    const newFacts = Array.isArray(diag?.profileUpdates?.newFacts) ? diag.profileUpdates.newFacts : [];
    for (const raw of newFacts) {
      const f = String(raw || '').trim();
      if (f && !data.profile.facts.some(x => x === f || x.includes(f) || f.includes(x))) {
        data.profile.facts.push(f);
      }
    }
    data.profile.facts = data.profile.facts.slice(-MAX_FACTS);

    const errTags = Array.isArray(diag?.profileUpdates?.errorTags) ? diag.profileUpdates.errorTags : [];
    // 先归并历史里已经漂移的旧条目，再写入本轮标签
    data.profile.errorPatterns = compactErrorPatterns(data.profile.errorPatterns || []);
    for (const rawTag of errTags) {
      const isObj = rawTag && typeof rawTag === 'object';
      const label = String(isObj ? (rawTag.tag || rawTag.label || '') : (rawTag || '')).trim();
      if (!label) continue;
      let tagExample = isObj ? String(rawTag.example || '').trim() : '';
      if (!tagExample) {
        const matchedFix = (diag.fixes || []).find(fx => fx.problemZh?.includes(label) || fx.category?.includes(label));
        tagExample = matchedFix?.originalQuote || '';
      }
      mergeErrorPattern(data.profile.errorPatterns, label, tagExample);
    }
    data.profile.errorPatterns.sort((a, b) => (b.count - a.count) || (b.lastSeen - a.lastSeen));
    data.profile.errorPatterns = data.profile.errorPatterns.slice(0, MAX_PATTERNS);

    const perQ = safeList(diag?.perQuestion);
    const totalDur = recorded.reduce((acc, q) => acc + q.durationSec, 0);
    const unclearCount = perQ.reduce((acc, pq) => acc + (String(pq.transcript || '').match(/\[unclear\]/gi) || []).length, 0);

    data.stats.rounds += 1;
    data.stats.answers += recorded.length;
    data.stats.durationSec += totalDur;
    data.stats.unclearCount += unclearCount;

    // 练习台账：本周打卡天数 + 累计题数（stats.answers）
    const todayKey = localDateKey();
    if (!Array.isArray(data.practiceDates)) data.practiceDates = [];
    if (!data.practiceDates.includes(todayKey)) data.practiceDates.push(todayKey);
    data.practiceDates = data.practiceDates.slice(-400);

    const sessionId = `ses_${Date.now()}`;
    data.sessions.unshift({
      id: sessionId,
      createdAt: Date.now(),
      part: state.examMode,
      topicTitle: state.examTitle,
      turns: recorded.map(item => {
        const pq = perQ.find(x => Number(x.qIndex) === item.qIndex) || {};
        return {
          qIndex: item.qIndex,
          part: item.part,
          topic: item.topic || '',
          question: item.question,
          bullets: item.bullets || [],
          targetSec: item.targetSec || [15, 25],
          warnSec: item.warnSec || 30,
          isFollowUp: Boolean(item.isFollowUp),
          transcript: pq.transcript || '',
          fillerCount: Number(pq.fillerCount) || 0,
          durationSec: item.durationSec,
          answeredDirectly: pq.answeredDirectly !== false,
          directAnswerNote: pq.directAnswerNote || '',
          timingNote: pq.timingNote || '',
          audioKey: item.audioKey
        };
      }),
      fixes: safeList(diag?.fixes),
      fixesRejected: safeList(diag?.fixesRejected),
      keepGood: safeList(diag?.keepGood),
      pronunciationWatch: safeList(diag?.pronunciationWatch),
      p2Outline: diag?.p2Outline || null,
      p2PolishedRef: diag?.p2PolishedRef || '',
      bandSnapshot: diag?.bandSnapshot || {},
      transferPrompts: state.transferPrompts || []
    });
    data.sessions = data.sessions.slice(0, MAX_SESSIONS);
    saveData(data);
    return sessionId;
  }

  // ---- 防 AI 幻觉：originalQuote 必须真的出现在该题逐字稿里 ----
  function normalizeForMatch(text) {
    return String(text || '')
      .toLowerCase()
      .replace(/[’‘]/g, "'")
      .replace(/[“”]/g, '"')
      .replace(/\[unclear\]/gi, ' ')
      .replace(/[^a-z0-9'\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // 模型偶尔会报「I thinks」这类原文根本没有的错：核对不上就移入折叠区，不污染精修与错因
  function applyFixVerification(diag) {
    if (!diag || typeof diag !== 'object') return diag;
    const perQ = safeList(diag.perQuestion);
    const kept = [];
    const rejected = [];
    for (const fx of safeList(diag.fixes)) {
      const quote = String(fx.originalQuote || '').trim();
      const normQuote = normalizeForMatch(quote);
      const pq = perQ.find(p => Number(p.qIndex) === Number(fx.qIndex));
      const normTranscript = normalizeForMatch(pq?.transcript || '');
      if (!normQuote || normQuote.length < 2) {
        rejected.push({ ...fx, rejectReason: '引文为空' });
        continue;
      }
      // 拿不到逐字稿时不判断，宁可保留也不误删
      if (!normTranscript) { kept.push(fx); continue; }
      if (normTranscript.includes(normQuote)) { kept.push(fx); continue; }
      rejected.push({ ...fx, rejectReason: '逐字稿中没有该片段' });
    }
    diag.fixes = kept;
    diag.fixesRejected = rejected;
    return diag;
  }

  // 诊断完成后自动锁定前 1–2 条必改硬伤作为本次二录目标
  function autoPickAbTargets(diag) {
    const fixes = safeList(diag?.fixes).map((fx, i) => ({ key: String(fx.id || i), must: fx.priority === 'must_fix' }));
    const must = fixes.filter(f => f.must);
    const pool = must.length ? must : fixes;
    return pool.slice(0, 2).map(f => f.key);
  }

  // View 3: Studio Rendering
  function getSortedFixes() {
    const raw = safeList(state.diagnosis?.fixes);
    return raw
      .map((fx, origIdx) => ({ fx, origIdx, key: String(fx.id || origIdx) }))
      .sort((a, b) => {
        const pa = a.fx.priority === 'must_fix' ? 0 : 1;
        const pb = b.fx.priority === 'must_fix' ? 0 : 1;
        return pa - pb || a.origIdx - b.origIdx;
      });
  }

  function scrollToFixCard(fixKey) {
    if (state.fixFilter === 'good') {
      state.fixFilter = 'all';
      renderFixesSection();
    } else if (state.fixFilter === 'must') {
      const target = getSortedFixes().find(x => x.key === fixKey);
      if (target && target.fx.priority !== 'must_fix') {
        state.fixFilter = 'all';
        renderFixesSection();
      }
    }
    const card = el(`fix-card-${fixKey}`);
    if (!card) return;
    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    card.classList.remove('flash-highlight');
    void card.offsetWidth;
    card.classList.add('flash-highlight');
    setTimeout(() => card.classList.remove('flash-highlight'), 1600);
  }

  function renderHighlightedText(container, text, quote, anchorNum = null, fixKey = null) {
    container.textContent = '';
    const str = String(text || '');
    const q = String(quote || '').trim();
    if (!q) {
      container.textContent = str;
      return;
    }
    const idx = str.toLowerCase().indexOf(q.toLowerCase());
    if (idx === -1) {
      container.textContent = str;
      return;
    }
    if (idx > 0) container.appendChild(document.createTextNode(str.slice(0, idx)));
    const hl = document.createElement('span');
    hl.className = 'quote-highlight-inline';
    hl.textContent = str.slice(idx, idx + q.length);
    container.appendChild(hl);
    if (anchorNum !== null && fixKey !== null) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'quote-anchor-btn';
      btn.textContent = `#${anchorNum}`;
      btn.title = '跳到对应精修卡';
      btn.addEventListener('click', () => scrollToFixCard(fixKey));
      container.appendChild(btn);
    }
    const tail = str.slice(idx + q.length);
    if (tail) container.appendChild(document.createTextNode(tail));
  }

  function renderTranscriptWithUnclear(container, text, qFixes = []) {
    container.textContent = '';
    const str = String(text || '');
    const matches = [];
    for (const item of qFixes) {
      const q = String(item.fx.originalQuote || '').trim();
      if (!q) continue;
      const idx = str.toLowerCase().indexOf(q.toLowerCase());
      if (idx !== -1) {
        matches.push({ start: idx, end: idx + q.length, anchorNum: item.displayNum, fixKey: item.key });
      }
    }
    matches.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
    const nonOverlapping = [];
    let cursor = 0;
    for (const m of matches) {
      if (m.start >= cursor) {
        nonOverlapping.push(m);
        cursor = m.end;
      }
    }

    const appendUnclearAware = chunk => {
      const pieces = chunk.split(/(\[unclear\])/gi);
      for (const part of pieces) {
        if (!part) continue;
        if (/^\[unclear\]$/i.test(part)) {
          const span = document.createElement('span');
          span.className = 'unclear';
          span.textContent = '[unclear]';
          container.appendChild(span);
        } else {
          container.appendChild(document.createTextNode(part));
        }
      }
    };

    let pos = 0;
    for (const m of nonOverlapping) {
      if (m.start > pos) appendUnclearAware(str.slice(pos, m.start));
      const hl = document.createElement('span');
      hl.className = 'quote-highlight-inline';
      hl.textContent = str.slice(m.start, m.end);
      container.appendChild(hl);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'quote-anchor-btn';
      btn.textContent = `#${m.anchorNum}`;
      btn.title = '跳到对应精修卡';
      btn.addEventListener('click', () => scrollToFixCard(m.fixKey));
      container.appendChild(btn);
      pos = m.end;
    }
    if (pos < str.length) appendUnclearAware(str.slice(pos));
  }

  function renderStudioView() {
    const diag = state.diagnosis || {};
    const bs = diag.bandSnapshot || {};

    el('band-grid').replaceChildren(
      makeBandBox('流利与连贯 FC', bs.fc || '—'),
      makeBandBox('词汇资源 LR', bs.lr || '—'),
      makeBandBox('语法广度 GRA', bs.gra || '—'),
      makeBandBox('发音与清晰度 P', bs.p || '—')
    );
    el('band-summary').textContent = bs.summary || '';
    renderPronWatch();

    const sortedFixes = getSortedFixes().map((item, i) => ({ ...item, displayNum: i + 1 }));

    // Verbatim list
    const perQ = safeList(diag.perQuestion);
    let alertCount = 0;
    const activeItems = state.queue.filter(q => q.blob || q.audioKey || perQ.some(p => Number(p.qIndex) === q.qIndex));
    const vNodes = activeItems.map(item => {
      const pq = perQ.find(x => Number(x.qIndex) === item.qIndex) || {};
      const directOk = pq.answeredDirectly !== false;
      const isOver = (item.durationSec || 0) > (item.warnSec || 30);
      if (!directOk || isOver) alertCount += 1;

      const box = document.createElement('div');
      box.className = 'verbatim-item';

      const head = document.createElement('div');
      head.className = 'row space-between';
      const title = document.createElement('strong');
      title.textContent = `Q${item.qIndex} · ${(item.durationSec || 0).toFixed(1)}s`;
      const badges = document.createElement('div');
      badges.className = 'row';
      const dirBadge = document.createElement('span');
      dirBadge.className = directOk ? 'badge ok' : 'badge err-badge';
      dirBadge.textContent = directOk ? '正面回答' : '偏题未正面答';
      badges.appendChild(dirBadge);
      if (isOver) {
        const timeBadge = document.createElement('span');
        timeBadge.className = 'badge warn-badge';
        timeBadge.textContent = '超时偏长';
        badges.appendChild(timeBadge);
      }
      if ((Number(pq.fillerCount) || 0) > 0) {
        const fBadge = document.createElement('span');
        fBadge.className = 'badge warn-badge';
        fBadge.textContent = `卡顿 ${pq.fillerCount} 次`;
        badges.appendChild(fBadge);
      }
      head.append(title, badges);

      const qText = document.createElement('p');
      qText.className = 'sub';
      qText.style.margin = '0';
      qText.textContent = `问：${item.question}`;

      const tText = document.createElement('p');
      tText.style.margin = '0';
      const qFixes = sortedFixes.filter(f => Number(f.fx.qIndex) === Number(item.qIndex));
      renderTranscriptWithUnclear(tText, pq.transcript || '[无转写]', qFixes);

      const note = document.createElement('p');
      note.className = 'sub';
      note.style.margin = '0';
      note.textContent = [pq.directAnswerNote, pq.timingNote].filter(Boolean).join(' ｜ ');

      box.append(head, qText, tText);
      if (note.textContent) box.appendChild(note);
      if (item.audioUrl) {
        const audio = document.createElement('audio');
        audio.controls = true;
        audio.src = item.audioUrl;
        box.appendChild(audio);
      }
      return box;
    });
    el('transcript-alert-badge').textContent = alertCount > 0 ? `${alertCount} 处时长/审题提醒` : '全部正常';
    el('transcript-alert-badge').className = alertCount > 0 ? 'badge warn-badge' : 'badge ok';
    el('verbatim-list').replaceChildren(...vNodes);

    renderFixesSection();
    renderRejectedFixes();
    renderPart2Helper();
    renderABSection();
    renderTransferSection();
    renderTomorrowCard();
    showStudioStep(state.studioStep || 1);
  }

  // 精修三步分段：状态互通，随时可回点
  function showStudioStep(n) {
    const step = Math.min(3, Math.max(1, Number(n) || 1));
    state.studioStep = step;
    for (const i of [1, 2, 3]) {
      const panel = el(`studio-step-${i}`);
      const seg = el(`studio-seg-${i}`);
      if (panel) panel.hidden = i !== step;
      if (seg) {
        seg.classList.toggle('active', i === step);
        seg.setAttribute('aria-selected', i === step ? 'true' : 'false');
      }
    }
    const abNote = el('studio-to-ab-note');
    if (abNote) {
      abNote.textContent = state.abTargets.length
        ? `已锁定 ${state.abTargets.length} 个二录目标：二录时只盯这几件事。`
        : '还没锁定目标也能去二录，但建议先勾 1–2 条最扎眼的。';
    }
    if (step !== 1) window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  // 易听错发音：1 行胶囊条，点一下跟读 3 遍（0 额外 API）
  function renderPronWatch() {
    const box = el('pron-watch');
    if (!box) return;
    const list = safeList(state.diagnosis?.pronunciationWatch)
      .filter(p => p && (p.intended || p.heardAs))
      .slice(0, 4);
    if (!list.length) {
      box.hidden = true;
      box.replaceChildren();
      return;
    }
    box.hidden = false;
    const label = document.createElement('span');
    label.className = 'pron-watch-label';
    label.textContent = '易听错发音 · 点一下跟读 3 遍';
    const chips = list.map(p => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pron-chip';
      btn.title = p.tipZh || '点击跟读 3 遍';
      btn.textContent = `${p.heardAs || '?'} → ${p.intended || '?'}`;
      btn.addEventListener('click', () => speakRepeat(p.intended || p.heardAs, 3));
      return btn;
    });
    box.replaceChildren(label, ...chips);
  }

  // 幻觉误报折叠区
  function renderRejectedFixes() {
    const wrap = el('rejected-fixes');
    if (!wrap) return;
    const list = safeList(state.diagnosis?.fixesRejected);
    if (!list.length) {
      wrap.hidden = true;
      el('rejected-list').replaceChildren();
      el('rejected-count').textContent = '0 条';
      return;
    }
    wrap.hidden = false;
    el('rejected-count').textContent = `${list.length} 条`;
    const rows = list.slice(0, 8).map(fx => {
      const p = document.createElement('p');
      p.className = 'rejected-item';
      p.textContent = `Q${fx.qIndex || 1} · 「${fx.originalQuote || ''}」不在这一题的逐字稿里，已过滤（${fx.problemZh || '疑似误报'}）`;
      return p;
    });
    el('rejected-list').replaceChildren(...rows);
  }

  // 二录目标：最多 2 条，超出给轻提示
  function toggleAbTarget(key) {
    const idx = state.abTargets.indexOf(key);
    if (idx >= 0) {
      state.abTargets.splice(idx, 1);
    } else {
      if (state.abTargets.length >= 2) {
        showToast('最多锁定 2 个目标，先取消一个再选');
        return;
      }
      state.abTargets.push(key);
    }
    saveActiveStudio();
    renderFixesSection();
    renderABSection();
    showStudioStep(state.studioStep || 1);
  }

  function pruneAbTargets() {
    const keys = new Set(getSortedFixes().map(x => x.key));
    state.abTargets = (state.abTargets || []).filter(k => keys.has(k)).slice(0, 2);
    // 目标被清空时「只看目标」自动失效，避免精修清单变成空白
    if (!state.abTargets.length) state.onlyTargets = false;
  }

  function shortZhPoint(text, max = 30) {
    const clean = String(text || '').replace(/[（(][^）)]*[）)]/g, '').replace(/\s+/g, ' ').trim();
    if (clean.length <= max) return clean || '按本轮诊断改对这一句';
    const cut = clean.slice(0, max);
    return `${cut.slice(0, Math.max(0, cut.lastIndexOf('，')))}…`;
  }

  // 常驻焦点条：只显示锁定的 1–2 件中文要点，英文改写默认遮住（绝不在二录前糊在眼前）
  function renderAbFocusBar() {
    const bar = el('ab-focus-bar');
    if (!bar) return;
    pruneAbTargets();
    const sorted = getSortedFixes();
    const items = state.abTargets.map(key => sorted.find(x => x.key === key)).filter(Boolean);

    if (!items.length) {
      bar.hidden = true;
      el('ab-focus-list').replaceChildren();
      return;
    }
    bar.hidden = false;
    el('ab-focus-list').replaceChildren(...items.map(found => {
      const li = document.createElement('li');
      const strong = document.createElement('strong');
      strong.textContent = shortZhPoint(found.fx.problemZh);
      const span = document.createElement('span');
      const eng = String(found.fx.upgradeEn || found.fx.safeEn || '').trim();
      if (!state.abShowEn) {
        span.className = 'ab-focus-en-masked';
        span.textContent = '→ 英文改写已遮住，说顺了再点「偷看英文」';
      } else {
        span.className = '';
        span.textContent = eng ? `→ ${clampWords(eng, 18)}` : (found.fx.category || '按诊断改对');
      }
      li.append(strong, span);
      return li;
    }));
    const peek = el('ab-peek-en-btn');
    if (peek) peek.textContent = state.abShowEn ? '收起英文' : '偷看英文';
  }

  // 收尾：留 1–2 张明日复习卡（先出「明天你将看到的卡面」预览，再入库）
  function renderTomorrowCard() {
    const box = el('tomorrow-suggestions');
    if (!box) return;
    const candidates = [];
    for (const kg of safeList(state.diagnosis?.keepGood).slice(0, 3)) {
      if (kg.quote) candidates.push({ text: kg.quote, exampleEn: kg.quote, tipZh: kg.whyGoodZh || '今日好句', qIndex: kg.qIndex || 0 });
    }
    for (const fx of safeList(state.diagnosis?.fixes)) {
      const phrase = String(fx.upgradeEn || fx.safeEn || '').trim();
      if (phrase) candidates.push({ text: phrase, exampleEn: phrase, tipZh: fx.problemZh || '升级句', qIndex: fx.qIndex || 0, problemZh: fx.problemZh || '' });
      if (candidates.length >= 5) break;
    }
    const seen = new Set();
    const uniq = candidates.filter(c => {
      const k = c.text.toLowerCase();
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    }).slice(0, 4);

    if (!uniq.length) {
      const p = document.createElement('p');
      p.className = 'sub';
      p.style.margin = '0';
      p.textContent = '本轮没有可挑的句子，直接在下面手写一张也行。';
      box.replaceChildren(p);
      renderTomorrowPreview();
      return;
    }
    box.replaceChildren(...uniq.map(c => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'chunk-suggest';
      const span = document.createElement('span');
      span.textContent = clampWords(c.text, 16);
      const tag = document.createElement('em');
      tag.textContent = '生成卡面';
      btn.append(span, tag);
      btn.addEventListener('click', () => startTomorrowDraft(c));
      return btn;
    }));
    renderTomorrowPreview();
  }

  // 卡住时只提醒 1 个关键词（与闭卷复习同一套提取口径）
  function keywordFromChunk(chunk) {
    const words = String(chunk || '').split(/\s+/).filter(Boolean);
    const idx = words.findIndex(w => !/^(a|an|the|to|from|and|of|in|on|with)$/i.test(w));
    const hint = words.slice(Math.max(0, idx), Math.max(1, idx) + 2).join(' ');
    return hint || String(chunk || '').slice(0, 28);
  }

  function startTomorrowDraft({ text, exampleEn = '', tipZh = '', qIndex = 0, problemZh = '' }) {
    const chunk = String(text || '').trim();
    if (!chunk) return;
    const dc = getDailyChunk();
    const qItem = qIndex ? state.queue.find(q => Number(q.qIndex) === Number(qIndex)) : null;
    let contextZh = '';
    if (qItem?.question) {
      contextZh = `考官问「${qItem.question}」，用这个词块答一句。`;
    } else if (dc && dc.chunk.toLowerCase() === chunk.toLowerCase() && dc.scenarios[0]) {
      contextZh = dc.scenarios[0];
    } else if (problemZh) {
      contextZh = `${shortZhPoint(problemZh, 26)}：用这个词块改说一句。`;
    } else {
      // 兜底也要具体：直接给一句能在明天闭卷时开口的情景，绝不退化成「说一句和今天有关的话」
      contextZh = `朋友问你今天练过的「${clampWords(exampleEn || chunk, 10)}」怎么用，用这个词块答一句。`;
    }
    state.tomorrowDraft = {
      chunk,
      exampleEn: String(exampleEn || chunk).trim(),
      tipZh: String(tipZh || '').trim(),
      contextZh
    };
    renderTomorrowPreview();
  }

  function renderTomorrowPreview() {
    const box = el('tomorrow-preview');
    if (!box) return;
    const draft = state.tomorrowDraft;
    if (!draft) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    const input = el('tomorrow-context-input');
    if (input && input.value !== draft.contextZh) input.value = draft.contextZh;
    const kw = el('tomorrow-keyword');
    if (kw) {
      kw.textContent = `卡住时只提醒：${keywordFromChunk(draft.chunk)}`;
      kw.hidden = false;
    }
    const back = el('tomorrow-back');
    if (back) back.textContent = draft.exampleEn;
    const status = el('tomorrow-status');
    if (status) status.textContent = '确认正面情景够具体，再点「明天考我」写入 1/2/4/8 天队列。';
  }

  function saveTomorrowDraft() {
    const draft = state.tomorrowDraft;
    const status = el('tomorrow-status');
    if (!draft) {
      if (status) status.textContent = '先从上面挑一句或手写一个词块，生成卡面后再入库。';
      return;
    }
    const ctx = el('tomorrow-context-input').value.trim();
    if (!ctx) {
      if (status) status.textContent = '正面情景不能留空：写一句明天能直接答的中文问题。';
      return;
    }
    const res = addChunkCard({
      chunk: draft.chunk,
      exampleEn: draft.exampleEn,
      tipZh: draft.tipZh || `提示词：${keywordFromChunk(draft.chunk)}`,
      contexts: [ctx],
      source: 'studio'
    });
    if (status) {
      status.textContent = res.ok
        ? `已存「${res.card.chunk}」：明天 ${res.due} 第 1 步闭卷考「${ctx}」。`
        : res.message;
    }
    if (res.ok) {
      state.tomorrowDraft = null;
      renderChunkQueueMini();
      renderWarmupEntry();
      renderDailyChunkSummary();
      renderTomorrowPreview();
      showToast('已加入明日复习队列');
    }
  }

  function makeBandBox(label, value) {
    const div = document.createElement('div');
    div.className = 'band-box';
    const sp = document.createElement('span');
    sp.textContent = label;
    const st = document.createElement('strong');
    st.textContent = value;
    div.append(sp, st);
    return div;
  }

  function makeLadderLabel(text) {
    const sp = document.createElement('span');
    sp.className = 'ladder-label';
    sp.textContent = text;
    return sp;
  }

  function makeLadderText(text) {
    const p = document.createElement('p');
    p.className = 'ladder-text';
    p.textContent = text;
    return p;
  }

  function renderFixesSection() {
    pruneAbTargets();
    const sorted = getSortedFixes().map((item, i) => ({ ...item, displayNum: i + 1 }));
    const keepGood = safeList(state.diagnosis?.keepGood);
    const mustCount = sorted.filter(x => x.fx.priority === 'must_fix').length;

    el('filter-all-btn').textContent = `全部 (${sorted.length})`;
    el('filter-must-btn').textContent = `只看必改硬伤 (${mustCount})`;
    el('filter-good-btn').textContent = `好句留用 (${keepGood.length})`;
    const onlyBtn = el('only-targets-btn');
    if (onlyBtn) {
      onlyBtn.textContent = `只看目标 (${state.abTargets.length})`;
      onlyBtn.hidden = !state.abTargets.length;
      onlyBtn.classList.toggle('active', state.onlyTargets);
      onlyBtn.setAttribute('aria-selected', state.onlyTargets ? 'true' : 'false');
    }
    el('filter-all-btn').classList.toggle('active', state.fixFilter === 'all');
    el('filter-must-btn').classList.toggle('active', state.fixFilter === 'must');
    el('filter-good-btn').classList.toggle('active', state.fixFilter === 'good');
    el('filter-all-btn').setAttribute('aria-selected', state.fixFilter === 'all' ? 'true' : 'false');
    el('filter-must-btn').setAttribute('aria-selected', state.fixFilter === 'must' ? 'true' : 'false');
    el('filter-good-btn').setAttribute('aria-selected', state.fixFilter === 'good' ? 'true' : 'false');

    const list = el('fixes-list');
    const goodList = el('keepgood-list');

    if (state.fixFilter === 'good') {
      list.hidden = true;
      goodList.hidden = false;
      renderKeepGoodList(keepGood);
      return;
    }

    list.hidden = false;
    goodList.hidden = state.fixFilter !== 'all' || !keepGood.length;
    if (!goodList.hidden) renderKeepGoodList(keepGood);

    let visibleFixes = state.fixFilter === 'must'
      ? sorted.filter(x => x.fx.priority === 'must_fix')
      : sorted;

    if (state.onlyTargets) {
      visibleFixes = visibleFixes.filter(x => state.abTargets.includes(x.key));
    }

    if (!visibleFixes.length) {
      const empty = document.createElement('p');
      empty.className = 'sub';
      empty.textContent = state.onlyTargets
        ? '还没锁定二录目标：在下面任意精修卡右上角点「设为目标」，最多 2 条。'
        : sorted.length
          ? '本轮没有必改硬伤，可切到「全部」或「好句留用」继续看优化建议。'
          : '本轮整体表达很稳，没有明显拉分项！直接往下做二录对比或串题迁移吧。';
      list.replaceChildren(empty);
      return;
    }

    const cards = visibleFixes.map(({ fx, origIdx, key, displayNum }) => {
      const qItem = state.queue.find(q => Number(q.qIndex) === Number(fx.qIndex));
      const count = state.drillCounts[key] ?? state.drillCounts[origIdx] ?? 0;
      const isMust = fx.priority === 'must_fix';
      const isDone = count >= 3;

      const card = document.createElement('div');
      card.id = `fix-card-${key}`;
      const targetPos = state.abTargets.indexOf(key);
      card.className = `fix-card ${isMust ? 'must-fix' : 'upgrade-fix'}${isDone ? ' is-done' : ''}${targetPos >= 0 ? ' is-target' : ''}`;

      const head = document.createElement('div');
      head.className = 'row space-between';
      const title = document.createElement('strong');
      title.textContent = `#${displayNum} · 对应 Q${fx.qIndex || 1}`;
      const badges = document.createElement('div');
      badges.className = 'row';

      const priBadge = document.createElement('span');
      priBadge.className = `status-pill ${isMust ? 'must' : 'up'}`;
      const priDot = document.createElement('span');
      priDot.className = `dot-6 ${isMust ? 'must' : 'up'}`;
      priBadge.append(priDot, document.createTextNode(isMust ? '必改硬伤' : '建议升级'));

      const cat = document.createElement('span');
      cat.className = 'badge';
      cat.textContent = fx.category || '核心改进';

      // 右上角轻按钮：锁定为本次二录只盯的 1–2 件事
      const targetBtn = document.createElement('button');
      targetBtn.type = 'button';
      targetBtn.className = 'target-btn' + (targetPos >= 0 ? ' is-on' : '');
      targetBtn.textContent = targetPos >= 0 ? `二录目标 ${targetPos + 1}` : '设为二录目标';
      targetBtn.title = '锁定为本次二录只盯的 1–2 件事（上限 2 条）';
      targetBtn.addEventListener('click', () => toggleAbTarget(key));

      badges.append(priBadge, cat, targetBtn);
      head.append(title, badges);

      // 三层视觉阶梯：原句 → 6.0 → 6.5+
      const ladder = document.createElement('div');
      ladder.className = 'fix-ladder';

      const badStep = document.createElement('div');
      badStep.className = 'ladder-step bad';
      badStep.appendChild(makeLadderLabel('原句'));
      const badText = document.createElement('p');
      badText.className = 'ladder-text';
      if (fx.fullSentence) {
        renderHighlightedText(badText, fx.fullSentence, fx.originalQuote);
      } else {
        badText.textContent = fx.originalQuote || '（见逐字稿）';
      }
      badStep.appendChild(badText);
      const prob = document.createElement('p');
      prob.className = 'sub';
      prob.style.margin = '0';
      prob.textContent = `错因：${fx.problemZh || ''}`;
      badStep.appendChild(prob);

      const safeStep = document.createElement('div');
      safeStep.className = 'ladder-step safe';
      safeStep.append(makeLadderLabel('6.0 安全句'), makeLadderText(fx.safeEn || ''));

      const upStep = document.createElement('div');
      upStep.className = 'ladder-step up';
      upStep.append(makeLadderLabel('6.5+ 升级句'), makeLadderText(fx.upgradeEn || ''));

      ladder.append(badStep, safeStep, upStep);
      card.append(head, ladder);

      if (qItem?.audioUrl) {
        const audio = document.createElement('audio');
        audio.controls = true;
        audio.src = qItem.audioUrl;
        card.appendChild(audio);
      }

      if (fx.stressHint) {
        const stress = document.createElement('p');
        stress.className = 'sub';
        stress.style.margin = '0';
        stress.textContent = `重音/节奏提示：${fx.stressHint}`;
        card.appendChild(stress);
      }

      const actions = document.createElement('div');
      actions.className = 'row';
      const spSafe = document.createElement('button');
      spSafe.type = 'button';
      spSafe.textContent = '读安全句';
      spSafe.addEventListener('click', () => speakEnglish(fx.safeEn, true));

      const spUp = document.createElement('button');
      spUp.type = 'button';
      spUp.textContent = '读升级句';
      spUp.addEventListener('click', () => speakEnglish(fx.upgradeEn, true));

      // 3 颗可逐个点亮的圆形打卡点
      const drill = document.createElement('div');
      drill.className = 'drill-dots';
      drill.setAttribute('role', 'group');
      drill.setAttribute('aria-label', '口腔定型打卡');
      for (let i = 0; i < 3; i += 1) {
        const dot = document.createElement('button');
        dot.type = 'button';
        dot.className = 'drill-dot' + (i < count ? ' on' : '');
        dot.title = `第 ${i + 1} 次打卡`;
        dot.setAttribute('aria-label', `第 ${i + 1} 次口腔定型打卡`);
        dot.setAttribute('aria-pressed', i < count ? 'true' : 'false');
        dot.addEventListener('click', () => {
          state.drillCounts[key] = i + 1;
          saveActiveStudio();
          renderFixesSection();
        });
        drill.appendChild(dot);
      }
      const drillLabel = document.createElement('span');
      drillLabel.className = 'drill-label' + (isDone ? ' done' : '');
      drillLabel.textContent = isDone ? '已定型 3/3' : `口腔定型 ${count}/3`;
      drill.appendChild(drillLabel);

      const saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.disabled = Boolean(fx._saved);
      saveBtn.textContent = fx._saved ? '已存待复测' : '存待复测';
      saveBtn.addEventListener('click', () => {
        const d = loadData();
        d.phrases.push({
          zh: fx.problemZh || `${fx.category || '精修表达'}（Q${fx.qIndex}）`,
          keywords: fx.originalQuote || '',
          easySentence: fx.safeEn || '',
          nativeUpgrade: fx.upgradeEn || '',
          topicTitle: state.examTitle,
          status: 'guided',
          createdAt: Date.now()
        });
        fx._saved = true;
        saveData(d);
        saveActiveStudio();
        renderMemoryDrawer();
        renderFixesSection();
      });

      actions.append(spSafe, spUp, drill, saveBtn);
      card.appendChild(actions);
      return card;
    });

    list.replaceChildren(...cards);
  }

  function renderKeepGoodList(keepGood) {
    const goodList = el('keepgood-list');
    if (!keepGood.length) {
      const p = document.createElement('p');
      p.className = 'sub';
      p.textContent = '本轮暂无单独标出的好句，可在「按新标准重评」后查看。';
      goodList.replaceChildren(p);
      return;
    }
    const cards = keepGood.map((kg, idx) => {
      const card = document.createElement('div');
      card.className = 'good-card';
      const head = document.createElement('div');
      head.className = 'row space-between';
      const title = document.createElement('strong');
      title.textContent = `好句留用 ${idx + 1} · Q${kg.qIndex || 1}`;
      head.appendChild(title);
      const quote = document.createElement('p');
      quote.style.margin = '0';
      quote.style.fontWeight = '600';
      quote.textContent = kg.quote || '';
      const why = document.createElement('p');
      why.className = 'sub';
      why.style.margin = '0';
      why.textContent = kg.whyGoodZh || '';
      card.append(head, quote, why);
      return card;
    });
    goodList.replaceChildren(...cards);
  }

  function renderPart2Helper() {
    const outline = state.diagnosis?.p2Outline;
    const ref = String(state.diagnosis?.p2PolishedRef || '').trim();
    const box = el('p2-helper-box');
    if (!outline && !ref) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    const outlineBox = el('p2-outline-box');
    outlineBox.replaceChildren();
    if (outline) {
      const lines = [
        outline.hook ? `开篇点题：${outline.hook}` : '',
        ...(Array.isArray(outline.body) ? outline.body.map((b, i) => `展开 ${i + 1}：${b}`) : []),
        outline.takeaway ? `收尾感受：${outline.takeaway}` : ''
      ].filter(Boolean);
      for (const line of lines) {
        const p = document.createElement('p');
        p.style.margin = '4px 0';
        p.textContent = line;
        outlineBox.appendChild(p);
      }
    }
    el('p2-ref-details').hidden = !ref;
    el('p2-polished-ref').textContent = ref;
  }

  async function reEvaluateSession(sessionObj = null, isCurrentStudio = true) {
    if (state.busy) return;
    if (!getApiKey()) {
      el('api-dialog').showModal();
      el('api-key').focus();
      if (isCurrentStudio) el('studio-reeval-status').textContent = '请先设置并保存 Gemini API Key。';
      return;
    }

    const mode = sessionObj ? (sessionObj.part || 'part1') : state.examMode;
    const title = sessionObj ? (sessionObj.topicTitle || '历史复盘') : state.examTitle;
    const turns = sessionObj
      ? (sessionObj.turns || [])
      : state.queue.filter(q => q.blob || q.audioKey || (state.diagnosis?.perQuestion || []).some(p => Number(p.qIndex) === q.qIndex));

    if (!turns.length) return;
    state.busy = true;
    const statusEl = el('studio-reeval-status');
    if (statusEl) statusEl.textContent = '正在按新标准（逐句扫描 + 3 级分层 + 好句留用）重新诊断…';
    el('studio-reeval-btn').disabled = true;

    try {
      const data = loadData();
      const knownFacts = (data.profile.facts || []).join('；');
      const existingErrors = (data.profile.errorPatterns || []).map(p => p.label).join('、');
      const hasPart2 = turns.some(t => t.part === 'part2' && !t.isFollowUp);

      const parts = [{
        text: buildDiagnosisPrompt({ mode, title, knownFacts, existingErrors, hasPart2 })
      }];

      const oldPerQ = safeList(state.diagnosis?.perQuestion);
      const audioIdx = [];
      const textOnlyIdx = [];
      for (const t of turns) {
        let blob = t.blob || null;
        if (!blob && t.audioKey) {
          blob = await loadAudioBlob(t.audioKey);
        }
        const fallbackTranscript = t.transcript || (oldPerQ.find(p => Number(p.qIndex) === Number(t.qIndex))?.transcript) || '';
        if (blob) {
          const b64 = await blobToBase64(blob);
          parts.push({ text: buildQuestionPart(t) });
          parts.push({ inlineData: { mimeType: t.mimeType || blob.type || 'audio/mp4', data: b64 } });
          audioIdx.push(t.qIndex);
        } else {
          parts.push({ text: buildQuestionPart(t, { transcriptOnly: true, transcript: fallbackTranscript }) });
          textOnlyIdx.push(t.qIndex);
        }
      }

      // 纯文本降级重评：不能凭空给发音分
      if (textOnlyIdx.length) {
        parts[0].text += `\n\nAUDIO AVAILABILITY: Question(s) #${audioIdx.join(', ') || 'none'} still have audio; question(s) #${textOnlyIdx.join(', ')} are TRANSCRIPT ONLY (original audio was evicted). For transcript-only answers you MUST NOT estimate pronunciation at all — no invented accents, stress or clarity scores.` +
          (audioIdx.length
            ? ' Judge pronunciation only from the answers that still have audio, and note in the summary that some answers were re-scored from transcripts.'
            : ' Since NO audio is available for this round, set bandSnapshot.p to exactly "无音频（基于逐字稿重评）" and skip every pronunciation-related fix (category 发音重音 P).');
      }

      const diagResponse = await callGemini({
        systemInstruction: 'You are an experienced IELTS Speaking examiner and strict verbatim transcriber. Scan every sentence across all answers without omitting errors, while keeping Chinese explanations concise (1-2 sentences, zero fluff).',
        parts,
        temperature: 0.25,
        timeoutMs: 90000
      });
      let diag = diagResponse;

      // 模型偶尔仍会硬凑发音分：全轮无音频时兜底改写
      if (textOnlyIdx.length && !audioIdx.length) {
        diag.bandSnapshot = { ...(diag.bandSnapshot || {}), p: '无音频（基于逐字稿重评）' };
        diag.fixes = safeList(diag.fixes).filter(fx => !/发音/.test(String(fx.category || '')));
      }
      // 原文核对：重评同样过滤「逐字稿里根本没有」的幻觉错句
      diag = applyFixVerification(diag);

      if (sessionObj && !isCurrentStudio) {
        // Update saved session in localStorage and open it in View 3
        const freshData = loadData();
        const targetSes = freshData.sessions.find(s => s.id === sessionObj.id);
        if (targetSes) {
          const perQ = safeList(diag?.perQuestion);
          targetSes.turns = targetSes.turns.map(t => {
            const pq = perQ.find(x => Number(x.qIndex) === Number(t.qIndex)) || {};
            return {
              ...t,
              transcript: pq.transcript || t.transcript || '',
              fillerCount: Number(pq.fillerCount) || 0,
              answeredDirectly: pq.answeredDirectly !== false,
              directAnswerNote: pq.directAnswerNote || '',
              timingNote: pq.timingNote || ''
            };
          });
          targetSes.fixes = safeList(diag?.fixes);
          targetSes.fixesRejected = safeList(diag?.fixesRejected);
          targetSes.keepGood = safeList(diag?.keepGood);
          targetSes.pronunciationWatch = safeList(diag?.pronunciationWatch);
          targetSes.p2Outline = diag?.p2Outline || null;
          targetSes.p2PolishedRef = diag?.p2PolishedRef || '';
          targetSes.bandSnapshot = diag?.bandSnapshot || {};
          saveData(freshData);
          const archived = targetSes.studio || {};
          await restoreStudioSnapshot({
            version: 1,
            sessionId: targetSes.id,
            date: new Date(targetSes.createdAt).toISOString().slice(0, 10),
            examMode: targetSes.part,
            examTitle: targetSes.topicTitle,
            queue: targetSes.turns,
            diagnosis: diag,
            // 重评只换诊断结论，二录 / 验收 / 打卡 / 目标 / 串题必须原样保留
            drillCounts: archived.drillCounts || {},
            abTargets: Array.isArray(archived.abTargets) && archived.abTargets.length
              ? archived.abTargets
              : autoPickAbTargets(diag),
            abTakes: archived.abTakes || {},
            abOverallSummary: archived.abOverallSummary || '',
            transferPrompts: archived.transferPrompts || targetSes.transferPrompts || [],
            transferTakes: archived.transferTakes || {}
          }, true);
        }
      } else {
        state.diagnosis = diag;
        state.fixFilter = 'all';
        state.onlyTargets = false;
        state.drillCounts = {};
        state.abTargets = autoPickAbTargets(diag);
        if (state.activeSessionId) {
          const freshData = loadData();
          const targetSes = freshData.sessions.find(s => s.id === state.activeSessionId);
          if (targetSes) {
            targetSes.fixes = safeList(diag?.fixes);
            targetSes.fixesRejected = safeList(diag?.fixesRejected);
            targetSes.keepGood = safeList(diag?.keepGood);
            targetSes.pronunciationWatch = safeList(diag?.pronunciationWatch);
            targetSes.p2Outline = diag?.p2Outline || null;
            targetSes.p2PolishedRef = diag?.p2PolishedRef || '';
            targetSes.bandSnapshot = diag?.bandSnapshot || {};
            saveData(freshData);
          }
        }
        saveActiveStudio();
        renderResumeCard();
        renderStudioView();
      }
      renderMemoryDrawer();
      if (statusEl) statusEl.textContent = '已按新标准重评完成';
      if (!isCurrentStudio) showToast('已完成按新标准重评，正在打开精修台');
      return true;
    } catch (err) {
      if (statusEl) statusEl.textContent = `重评失败：${err.message}`;
      if (!isCurrentStudio) showToast(`重评失败：${err.message}`, 'error');
      return false;
    } finally {
      state.busy = false;
      el('studio-reeval-btn').disabled = false;
      // 重评期间 renderStudioView 里会把 AI 验收按钮按 busy 禁用，这里恢复真实可用状态
      renderABSection();
    }
  }

  function renderABSection() {
    const allRecorded = state.queue.filter(q => q.blob);
    const list = el('ab-list');
    renderAbFocusBar();

    // 默认只聚焦「勾了目标的题」，其余题用轻按钮切换
    const targetQ = new Set();
    for (const key of state.abTargets) {
      const found = getSortedFixes().find(x => x.key === key);
      if (found) targetQ.add(Number(found.fx.qIndex));
    }
    const useFocus = state.abOnlyTargets && targetQ.size > 0 && allRecorded.some(q => targetQ.has(Number(q.qIndex)));
    const recorded = useFocus ? allRecorded.filter(q => targetQ.has(Number(q.qIndex))) : allRecorded;

    const scopeBtn = el('ab-scope-btn');
    if (scopeBtn) {
      scopeBtn.hidden = !targetQ.size || allRecorded.length < 2;
      scopeBtn.textContent = useFocus ? '看本轮其他题' : '只看目标题';
    }
    const scopeBadge = el('ab-scope-badge');
    if (scopeBadge) {
      scopeBadge.textContent = useFocus
        ? `只看目标题（${recorded.length} / ${allRecorded.length}）`
        : `全部已录 ${allRecorded.length} 题`;
    }

    const cards = recorded.map(item => {
      const ab = state.abTakes[item.qIndex] || { activeTrack: 'A', targetSec: item.part === 'part2' && !item.isFollowUp ? 120 : null };
      const hasB = Boolean(ab.blob);

      const card = document.createElement('div');
      card.className = 'ab-card';

      const head = document.createElement('div');
      head.className = 'row space-between';
      const title = document.createElement('strong');
      title.textContent = `Q${item.qIndex} · ${item.question}`;
      head.appendChild(title);
      card.appendChild(head);

      if (item.part === 'part2' && !item.isFollowUp) {
        const lenRow = document.createElement('div');
        lenRow.className = 'row';
        const btn90 = document.createElement('button');
        btn90.type = 'button';
        btn90.className = ab.targetSec === 90 ? 'is-on' : '';
        btn90.textContent = ab.targetSec === 90 ? '90s 压缩版' : '切 90s 压缩版';
        btn90.addEventListener('click', () => {
          state.abTakes[item.qIndex] = { ...ab, targetSec: 90 };
          saveActiveStudio();
          renderABSection();
        });
        const btn120 = document.createElement('button');
        btn120.type = 'button';
        btn120.className = ab.targetSec !== 90 ? 'is-on' : '';
        btn120.textContent = ab.targetSec !== 90 ? '120s 完整版' : '切 120s 完整版';
        btn120.addEventListener('click', () => {
          state.abTakes[item.qIndex] = { ...ab, targetSec: 120 };
          saveActiveStudio();
          renderABSection();
        });
        lenRow.append(btn90, btn120);
        card.appendChild(lenRow);
      }

      const controls = document.createElement('div');
      controls.className = 'row';

      const recBtn = document.createElement('button');
      recBtn.type = 'button';
      recBtn.className = 'primary';
      recBtn.dataset.abRec = String(item.qIndex);
      recBtn.dataset.hasB = hasB ? '1' : '0';
      recBtn.textContent = hasB ? '重录二录 B' : '录制二录 B';
      recBtn.addEventListener('click', () => {
        if (state.recorder && state.recordingTarget?.type === 'ab') stopRecorder(false);
        else startRecorder({ type: 'ab', idx: item.qIndex });
      });

      const playA = document.createElement('button');
      playA.type = 'button';
      playA.textContent = ab.activeTrack !== 'B' ? '正在听首录 A' : '切听首录 A';
      playA.className = ab.activeTrack !== 'B' ? 'is-on' : '';
      playA.addEventListener('click', () => {
        state.abTakes[item.qIndex] = { ...ab, activeTrack: 'A' };
        saveActiveStudio();
        renderABSection();
      });

      controls.append(recBtn, playA);

      if (hasB) {
        const playB = document.createElement('button');
        playB.type = 'button';
        playB.textContent = ab.activeTrack === 'B' ? '正在听二录 B' : '切听二录 B';
        playB.className = ab.activeTrack === 'B' ? 'is-on' : '';
        playB.addEventListener('click', () => {
          state.abTakes[item.qIndex] = { ...ab, activeTrack: 'B' };
          saveActiveStudio();
          renderABSection();
        });
        controls.appendChild(playB);
      }

      card.appendChild(controls);

      const player = document.createElement('audio');
      player.controls = true;
      player.src = (ab.activeTrack === 'B' && hasB) ? ab.audioUrl : item.audioUrl;
      card.appendChild(player);

      if (ab.verify) {
        const vBox = document.createElement('p');
        vBox.className = ab.verify.passed ? 'quote-safe' : 'quote-up';
        vBox.textContent = `${ab.verify.passed ? '验收通过' : '可再微调'}：${ab.verify.tip || ''}${ab.verify.transcript ? `\n转写：${ab.verify.transcript}` : ''}`;
        vBox.style.whiteSpace = 'pre-line';
        card.appendChild(vBox);
      }

      return card;
    });

    if (cards.length) {
      list.replaceChildren(...cards);
    } else {
      const empty = document.createElement('p');
      empty.className = 'sub';
      empty.textContent = useFocus && allRecorded.length
        ? '你锁定的目标题暂时没有可回放的首录音频（超过 7 天或 40 条会自动清理），可点「看本轮其他题」或回考场台重录。'
        : allRecorded.length
          ? '本轮没有可回放的首录音频（本地录音超过 7 天或 40 条会自动清理），可回考场台重新录一轮再来做二录对比。'
          : '还没有本轮练习记录，先完成一轮脱稿首录吧。';
      list.replaceChildren(empty);
    }
    const hasAnyB = Object.values(state.abTakes).some(t => t.blob);
    el('ai-verify-b-btn').disabled = !hasAnyB || state.busy;
  }

  // API Call C: Batch Verify Take B Recordings
  async function verifyTakeBBatch() {
    const bEntries = Object.entries(state.abTakes).filter(([, t]) => t.blob);
    if (!bEntries.length || state.busy) return;
    if (!getApiKey()) {
      el('api-dialog').showModal();
      return;
    }

    state.busy = true;
    el('ai-verify-b-btn').disabled = true;
    el('ab-verify-status').textContent = `正在打包 ${bEntries.length} 段二录进行 AI 对比验收…`;

    try {
      const fixes = safeList(state.diagnosis?.fixes);
      const perQ = safeList(state.diagnosis?.perQuestion);
      const lockedTargets = state.abTargets
        .map(key => fixes.find((f, i) => String(f.id || i) === key))
        .filter(Boolean);
      const parts = [{
        text: [
          'Batch verification comparing candidate Take B re-recordings against Take A baseline.',
          lockedTargets.length
            ? `The candidate deliberately locked only these 1-2 self-correction targets for Take B:\n${lockedTargets.map((f, i) => `${i + 1}) Q${f.qIndex}: ${f.problemZh || ''} (was "${f.originalQuote || ''}")`).join('\n')}`
            : '',
          fixes.length ? `Target fixes to check:\n${fixes.map(f => `- Q${f.qIndex}: replace "${f.originalQuote}" with "${f.safeEn}"`).join('\n')}` : '',
          perQ.length ? `Take A transcripts:\n${perQ.map(p => `- Q${p.qIndex} (${Number(p.durationSec || 0).toFixed(1)}s): ${p.transcript}`).join('\n')}` : '',
          'PASS RULE: mark "passed": true as soon as the candidate fixes the original error IN THEIR OWN WORDS — any clear, grammatical rewording that still answers the question counts as a pass. Never require them to reproduce the suggested safeEn/upgradeEn sentence verbatim, and do not fail an answer for wording differences, added ideas or a different structure. Only mark false when the original error is still there or the meaning becomes unclear/wrong.',
          'Return ONLY a JSON object: {"overallProgress": "1-2 sentences in Chinese summarizing Take A -> Take B progress", "results": [{"qIndex": integer, "passed": boolean, "transcript": "strictly verbatim transcript of Take B", "tip": "1 concise Chinese sentence telling if old errors were fixed or what 1 minor tweak remains"}]}.'
        ].filter(Boolean).join('\n\n')
      }];

      for (const [qIdxStr, take] of bEntries) {
        const qItem = state.queue.find(q => q.qIndex === Number(qIdxStr));
        const b64 = await blobToBase64(take.blob);
        parts.push({ text: `Take B for Q${qIdxStr} (${take.durationSec.toFixed(1)}s): ${qItem?.question || ''}` });
        parts.push({ inlineData: { mimeType: take.mimeType, data: b64 } });
      }

      const res = await callGemini({
        systemInstruction: 'Strict verbatim transcriber and encouraging IELTS speaking coach.',
        parts,
        temperature: 0.2,
        timeoutMs: 90000
      });

      if (res.overallProgress) {
        state.abOverallSummary = `首录 → 二录进步摘要：${res.overallProgress}`;
        el('ab-overall-summary').textContent = state.abOverallSummary;
        el('ab-overall-summary').hidden = false;
      }

      for (const item of res.results || []) {
        const key = Number(item.qIndex);
        if (state.abTakes[key]) {
          state.abTakes[key].verify = {
            passed: Boolean(item.passed),
            transcript: item.transcript || '',
            tip: item.tip || ''
          };
        }
      }
      saveActiveStudio();
      renderABSection();
      el('ab-verify-status').textContent = '二录对比验收完成！';
    } catch (err) {
      el('ab-verify-status').textContent = err.message || '验收失败，可保留本地 AB 回听对比。';
    } finally {
      state.busy = false;
      el('ai-verify-b-btn').disabled = !Object.values(state.abTakes).some(t => t.blob);
    }
  }

  function renderTransferSection() {
    const transfers = Array.isArray(state.transferPrompts) && state.transferPrompts.length
      ? state.transferPrompts
      : (Array.isArray(state.dailyPack?.transfer) ? state.dailyPack.transfer : []);
    const list = el('transfer-list');
    if (!transfers.length) {
      const empty = document.createElement('p');
      empty.className = 'sub';
      empty.textContent = '当前题组未附带串题迁移题。';
      list.replaceChildren(empty);
      return;
    }

    const cards = transfers.map((tr, idx) => {
      const take = state.transferTakes[idx];
      const card = document.createElement('div');
      card.className = 'transfer-card';

      const head = document.createElement('div');
      head.className = 'row space-between';
      const badge = document.createElement('span');
      badge.className = 'badge accent';
      badge.textContent = `${String(tr.part || 'part1').toUpperCase()} 迁移题 ${idx + 1}`;
      head.appendChild(badge);

      const qP = document.createElement('p');
      qP.className = 'question-text';
      qP.textContent = tr.prompt || '';

      const hint = document.createElement('p');
      hint.className = 'sub';
      hint.style.margin = '0';
      hint.textContent = tr.hint || '';

      const row = document.createElement('div');
      row.className = 'row';
      const spBtn = document.createElement('button');
      spBtn.type = 'button';
      spBtn.textContent = '朗读题目';
      spBtn.addEventListener('click', () => speakEnglish(tr.prompt, true));

      const recBtn = document.createElement('button');
      recBtn.type = 'button';
      recBtn.className = 'primary';
      recBtn.dataset.trRec = String(idx);
      recBtn.textContent = take ? '重录自检' : '录音自检';
      recBtn.addEventListener('click', () => {
        if (state.recorder && state.recordingTarget?.type === 'transfer') stopRecorder(false);
        else startRecorder({ type: 'transfer', idx });
      });
      row.append(spBtn, recBtn);

      card.append(head, qP, hint, row);
      if (take?.audioUrl) {
        const audio = document.createElement('audio');
        audio.controls = true;
        audio.src = take.audioUrl;
        card.appendChild(audio);
      }
      return card;
    });
    list.replaceChildren(...cards);
  }

  // Memory Drawer Rendering & Export
  function switchTab(tabName) {
    state.activeTab = tabName;
    for (const name of ['phrases', 'profile', 'history']) {
      const active = name === tabName;
      el(`tab-${name}`).hidden = !active;
      const btn = el(`tab-${name}-btn`);
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    }
  }

  function makeMetric(val, label) {
    const div = document.createElement('div');
    div.className = 'metric';
    const st = document.createElement('strong');
    st.textContent = val;
    const sp = document.createElement('span');
    sp.textContent = label;
    div.append(st, sp);
    return div;
  }

  function renderMemoryDrawer() {
    const data = loadData();
    const s = data.stats;
    const avgSec = s.answers ? (s.durationSec / s.answers).toFixed(1) + 's' : '—';
    const indep = data.phrases.filter(p => p.status === 'independent').length;
    el('memory-pill-count').textContent = String(data.sessions.length);

    el('metrics-grid').replaceChildren(
      makeMetric(String(s.rounds), '累计完成轮次'),
      makeMetric(avgSec, '平均每答时长'),
      makeMetric(String(s.unclearCount), '听不清总次数'),
      makeMetric(`${indep}/${data.phrases.length}`, '已独立说出')
    );

    renderPhrasesTab(data);
    renderProfileTab(data);
    renderHistoryTab(data);
  }

  function renderPhrasesTab(data) {
    const listEl = el('phrase-list');
    if (!data.phrases.length) {
      const empty = document.createElement('p');
      empty.className = 'sub';
      empty.textContent = '暂无待复测表达。精修卡片里点「存待复测」即可收藏进来。';
      listEl.replaceChildren(empty);
      return;
    }

    const cards = data.phrases.slice().reverse().map((item, revIdx) => {
      const realIdx = data.phrases.length - 1 - revIdx;
      const card = document.createElement('div');
      card.className = 'phrase-card';

      const head = document.createElement('div');
      head.className = 'row space-between';
      const title = document.createElement('strong');
      title.textContent = item.zh || '待复测表达';
      const badge = document.createElement('span');
      badge.className = item.status === 'independent' ? 'badge ok' : 'badge accent';
      badge.textContent = item.status === 'independent' ? '已独立说出' : '待巩固';
      head.append(title, badge);

      const ans = document.createElement('div');
      ans.className = 'top-gap-sm';
      ans.hidden = true;
      ans.style.whiteSpace = 'pre-line';
      ans.textContent = [
        item.easySentence ? `安全句：${item.easySentence}` : '',
        item.nativeUpgrade ? `升级句：${item.nativeUpgrade}` : ''
      ].filter(Boolean).join('\n');

      const row = document.createElement('div');
      row.className = 'row top-gap-sm';
      const tBtn = document.createElement('button');
      tBtn.type = 'button';
      tBtn.textContent = '看英文';
      tBtn.addEventListener('click', () => {
        ans.hidden = !ans.hidden;
        tBtn.textContent = ans.hidden ? '看英文' : '收起';
      });
      const spBtn = document.createElement('button');
      spBtn.type = 'button';
      spBtn.textContent = '朗读';
      spBtn.addEventListener('click', () => speakEnglish(item.easySentence || item.nativeUpgrade, true));
      const mBtn = document.createElement('button');
      mBtn.type = 'button';
      mBtn.textContent = item.status === 'independent' ? '改回待巩固' : '独立说出';
      mBtn.addEventListener('click', () => {
        const d = loadData();
        if (d.phrases[realIdx]) {
          d.phrases[realIdx].status = d.phrases[realIdx].status === 'independent' ? 'guided' : 'independent';
          saveData(d);
          renderMemoryDrawer();
        }
      });
      const dBtn = document.createElement('button');
      dBtn.type = 'button';
      dBtn.textContent = '删除';
      dBtn.addEventListener('click', () => {
        const d = loadData();
        d.phrases.splice(realIdx, 1);
        saveData(d);
        renderMemoryDrawer();
      });
      row.append(tBtn, spBtn, mBtn, dBtn);
      card.append(head, ans, row);
      return card;
    });
    listEl.replaceChildren(...cards);
  }

  function renderProfileTab(data) {
    const panel = el('profile-panel');
    panel.replaceChildren();

    const factsBlock = document.createElement('div');
    factsBlock.className = 'profile-block';
    const fTitle = document.createElement('strong');
    fTitle.textContent = '个人背景事实（最多 12 条）';
    factsBlock.appendChild(fTitle);

    const facts = data.profile?.facts || [];
    if (facts.length) {
      const chips = document.createElement('div');
      chips.className = 'chip-list';
      facts.forEach((f, idx) => {
        const chip = document.createElement('span');
        chip.className = 'fact-chip';
        const sp = document.createElement('span');
        sp.textContent = f;
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.textContent = '移除';
        rm.addEventListener('click', () => {
          const d = loadData();
          d.profile.facts.splice(idx, 1);
          saveData(d);
          renderMemoryDrawer();
        });
        chip.append(sp, rm);
        chips.appendChild(chip);
      });
      factsBlock.appendChild(chips);
    }

    const addRow = document.createElement('div');
    addRow.className = 'row top-gap-sm';
    const inp = document.createElement('input');
    inp.type = 'text';
    inp.placeholder = '手动补一条背景（如：住宿舍没有厨房）';
    inp.style.flex = '1 1 200px';
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.textContent = '添加';
    addBtn.addEventListener('click', () => {
      const v = inp.value.trim();
      if (!v) return;
      const d = loadData();
      if (!d.profile.facts.includes(v)) {
        d.profile.facts.push(v);
        d.profile.facts = d.profile.facts.slice(-MAX_FACTS);
        saveData(d);
      }
      renderMemoryDrawer();
    });
    addRow.append(inp, addBtn);
    factsBlock.appendChild(addRow);

    const errBlock = document.createElement('div');
    errBlock.className = 'profile-block';
    const eTitle = document.createElement('strong');
    eTitle.textContent = '高频错因累计';
    errBlock.appendChild(eTitle);

    const patterns = data.profile?.errorPatterns || [];
    if (!patterns.length) {
      const em = document.createElement('p');
      em.className = 'sub';
      em.textContent = '提交一轮 AI 打包诊断后会自动累计错因次数。';
      errBlock.appendChild(em);
    } else {
      patterns.forEach((p, idx) => {
        const row = document.createElement('div');
        row.className = 'error-row';
        const left = document.createElement('div');
        const lb = document.createElement('strong');
        lb.textContent = p.label;
        const ex = document.createElement('p');
        ex.className = 'sub';
        ex.textContent = p.example ? `例句：${p.example}` : '';
        left.append(lb, ex);

        const right = document.createElement('div');
        right.className = 'row';
        const badge = document.createElement('span');
        badge.className = p.count >= 2 ? 'badge warn-badge' : 'badge';
        badge.textContent = `${p.count} 次`;
        const del = document.createElement('button');
        del.type = 'button';
        del.textContent = '清除';
        del.addEventListener('click', () => {
          const d = loadData();
          d.profile.errorPatterns.splice(idx, 1);
          saveData(d);
          renderMemoryDrawer();
        });
        right.append(badge, del);
        row.append(left, right);
        errBlock.appendChild(row);
      });
    }

    panel.append(factsBlock, errBlock);
  }

  function renderHistoryTab(data) {
    for (const url of state.historyObjectUrls) {
      try { URL.revokeObjectURL(url); } catch (e) {}
    }
    state.historyObjectUrls = [];

    const listEl = el('history-list');
    if (!data.sessions.length) {
      const empty = document.createElement('p');
      empty.className = 'sub';
      empty.textContent = '暂无已诊断轮次记录。完成一轮打包诊断后，逐字稿与本地原音会留在这里。';
      listEl.replaceChildren(empty);
      return;
    }

    const cards = data.sessions.map(ses => {
      const details = document.createElement('details');
      details.className = 'history-card';

      const sum = document.createElement('summary');
      sum.className = 'panel-summary';
      const left = document.createElement('span');
      left.textContent = `${formatDateTime(ses.createdAt)} · ${sessionTitle(ses)}`;
      const right = document.createElement('span');
      right.className = 'badge';
      right.textContent = `${(ses.turns || []).length} 题`;
      sum.append(left, right);
      details.appendChild(sum);

      const box = document.createElement('div');
      box.className = 'history-turns';

      if (ses.bandSnapshot?.summary) {
        const sb = document.createElement('div');
        sb.className = 'history-turn';
        sb.textContent = `总评：${ses.bandSnapshot.summary}`;
        box.appendChild(sb);
      }

      let loaded = false;
      for (const t of ses.turns || []) {
        const it = document.createElement('div');
        it.className = 'history-turn';
        const txt = document.createElement('div');
        txt.textContent = `Q${t.qIndex || ''}（${(t.durationSec || 0).toFixed(1)}s）：${t.question}\n答：${t.transcript || ''}`;
        txt.style.whiteSpace = 'pre-line';
        it.appendChild(txt);
        if (t.audioKey) {
          const slot = document.createElement('div');
          slot.dataset.audioKey = t.audioKey;
          it.appendChild(slot);
        }
        box.appendChild(it);
      }

      details.addEventListener('toggle', async () => {
        if (!details.open || loaded) return;
        loaded = true;
        for (const slot of details.querySelectorAll('[data-audio-key]')) {
          const blob = await loadAudioBlob(slot.dataset.audioKey);
          if (blob) {
            const url = URL.createObjectURL(blob);
            state.historyObjectUrls.push(url);
            const audio = document.createElement('audio');
            audio.controls = true;
            audio.preload = 'metadata';
            audio.src = url;
            slot.replaceChildren(audio);
          } else {
            const p = document.createElement('p');
            p.className = 'sub';
            p.textContent = '（原音已超过 7 天/40 条本地上限清理）';
            slot.replaceChildren(p);
          }
        }
      });

      const reopenRow = document.createElement('div');
      reopenRow.className = 'row top-gap-sm';
      const reopenBtn = document.createElement('button');
      reopenBtn.type = 'button';
      reopenBtn.className = 'primary';
      reopenBtn.textContent = '打开精修台继续练';
      reopenBtn.addEventListener('click', async () => {
        el('memory-dialog').close();
        const activeSnap = loadActiveStudio();
        if (activeSnap && activeSnap.sessionId && activeSnap.sessionId === ses.id) {
          await restoreStudioSnapshot(activeSnap, true);
          return;
        }
        const archived = ses.studio || {};
        const rebuiltSnap = {
          sessionId: ses.id,
          date: new Date(ses.createdAt || Date.now()).toISOString().slice(0, 10),
          examMode: ses.part || 'part1',
          examTitle: ses.topicTitle || '历史复盘',
          queue: (ses.turns || []).map((t, i) => ({
            qIndex: t.qIndex || (i + 1),
            part: t.part || ses.part || 'part1',
            topic: t.topic || ses.topicTitle || '',
            question: t.question || '',
            bullets: t.bullets || [],
            targetSec: t.targetSec || [15, 25],
            warnSec: t.warnSec || 30,
            isFollowUp: Boolean(t.isFollowUp),
            durationSec: t.durationSec || 0,
            audioKey: t.audioKey || ''
          })),
          diagnosis: {
            perQuestion: (ses.turns || []).map((t, i) => ({
              qIndex: t.qIndex || (i + 1),
              question: t.question || '',
              durationSec: t.durationSec || 0,
              fillerCount: t.fillerCount || 0,
              transcript: t.transcript || '',
              answeredDirectly: t.answeredDirectly !== false,
              directAnswerNote: t.directAnswerNote || '',
              timingNote: t.timingNote || ''
            })),
            bandSnapshot: ses.bandSnapshot || {},
            fixes: ses.fixes || [],
            fixesRejected: ses.fixesRejected || [],
            keepGood: ses.keepGood || [],
            pronunciationWatch: ses.pronunciationWatch || [],
            p2Outline: ses.p2Outline || null,
            p2PolishedRef: ses.p2PolishedRef || ''
          },
          // 归档时写回的二录 / AI 验收 / 打卡 / 目标 / 串题，重开时原样还原
          drillCounts: archived.drillCounts || {},
          abTargets: Array.isArray(archived.abTargets) && archived.abTargets.length
            ? archived.abTargets
            : autoPickAbTargets({ fixes: ses.fixes || [] }),
          abTakes: archived.abTakes || {},
          abOverallSummary: archived.abOverallSummary || '',
          transferPrompts: archived.transferPrompts || ses.transferPrompts || [],
          transferTakes: archived.transferTakes || {}
        };
        await restoreStudioSnapshot(rebuiltSnap, true);
        renderResumeCard();
      });

      const reevalBtn = document.createElement('button');
      reevalBtn.type = 'button';
      reevalBtn.textContent = '按新标准重评';
      reevalBtn.addEventListener('click', async () => {
        const original = reevalBtn.textContent;
        reevalBtn.disabled = true;
        reevalBtn.textContent = '重评中…';
        await reEvaluateSession(ses, false);
        reevalBtn.disabled = false;
        reevalBtn.textContent = original;
        // 无论成败都收起抽屉：成功会直接打开精修台，失败则由提示条给出原因
        el('memory-dialog').close();
      });

      reopenRow.append(reopenBtn, reevalBtn);
      box.appendChild(reopenRow);

      details.appendChild(box);
      return details;
    });
    listEl.replaceChildren(...cards);
  }

  function exportMinimalMarkdown() {
    const data = loadData();
    const today = localDateKey();
    const warmupItems = Array.isArray(state.dailyPack?.warmup) ? state.dailyPack.warmup : [];
    const pendingWarmups = warmupItems.filter(w => !(data.warmupProgress?.[w.id]?.graduated));

    const lines = [
      `# 雅思口语复盘记录（${today}）`,
      ''
    ];

    // 严格绑定「当前正在看的课次」：旧课导出绝不能混进最新一轮的首录/二录
    const activeId = state.activeSessionId;
    const target = (activeId ? data.sessions.find(s => s.id === activeId) : null) || data.sessions[0];
    if (target) {
      const isLive = Boolean(activeId) && activeId === target.id && Boolean(state.diagnosis);
      const studio = isLive ? serializeStudioState() : (target.studio || {});
      const abMap = studio.abTakes || {};
      lines.push(`## 本次练考：${sessionTitle(target)}`);
      lines.push(`- **课次**：${formatDateTime(target.createdAt || Date.now())}${isLive ? '' : '（历史课次）'}`);
      const bs = target.bandSnapshot || {};
      if (bs.fc || bs.lr || bs.gra || bs.p || bs.summary) {
        lines.push(
          `- **四维快照**：FC \`${bs.fc || '—'}\` ｜ LR \`${bs.lr || '—'}\` ｜ GRA \`${bs.gra || '—'}\` ｜ P \`${bs.p || '—'}\``
        );
        if (bs.summary) lines.push(`- **四维简评**：${bs.summary}`);
      }

      // 6 周进度（旧题包没有 program 时自动跳过）
      const prog = state.dailyPack?.program;
      if (prog) {
        lines.push(`- **6 周进度**：第 ${prog.week || 1} 周 · Day ${prog.day || 1} / ${prog.totalWeeks || 6} 周 ｜ ${prog.phaseTitle || ''}`);
        if (prog.weekGoal) lines.push(`- **本周验收标准**：${prog.weekGoal}`);
      }

      // 今日闭卷复习 3 档结果（没做也写明，便于回看当天有没有热身）
      const todayLog = Array.isArray(data.reviewLog?.[today]) ? data.reviewLog[today] : [];
      const revCnt = { independent: 0, hinted: 0, stuck: 0 };
      for (const r of todayLog) revCnt[r.result] = (revCnt[r.result] || 0) + 1;
      lines.push('', '### 今日闭卷复习（3 档结果）');
      if (todayLog.length) {
        lines.push(`- 独立说出 ${revCnt.independent} 张 ｜ 提示后说出 ${revCnt.hinted} 张 ｜ 还卡 ${revCnt.stuck} 张`);
        for (const r of todayLog.slice(0, 10)) {
          lines.push(`  - [${r.type === 'chunk' ? '小词块' : '热身'}] ${r.label || ''} — ${reviewResultZh(r.result)}`);
        }
      } else {
        lines.push('- 今日未做闭卷复习（跳过第 1 步）');
      }

      // 今日新学小词块（含从精修里留的明日卡）
      const newChunks = (data.chunks || []).filter(c => localDateKey(c.createdAt) === today);
      if (newChunks.length) {
        lines.push('', '### 今日新学小词块');
        for (const c of newChunks) {
          lines.push(`- \`${c.chunk}\`${c.exampleEn ? `（${c.exampleEn}）` : ''} → 下次复习 ${c.nextReviewDate} · 第 ${c.stage} 阶`);
        }
      }

      lines.push('', '### 逐题首录 / 二录对比与逐字稿');
      for (const t of target.turns || []) {
        const fillerTxt = (Number(t.fillerCount) || 0) > 0 ? ` · 卡顿 uh/um ${t.fillerCount} 次` : '';
        lines.push(`- **Q${t.qIndex}（首录 ${(t.durationSec || 0).toFixed(1)}s${t.answeredDirectly === false ? ' · 未正面答' : ''}${fillerTxt}）**：${t.question}`);
        lines.push(`  - 首录原话：\`${t.transcript || ''}\``);
        const ab = abMap[t.qIndex];
        if (ab && ab.audioKey) {
          lines.push(`  - 二录用时：${(ab.durationSec || 0).toFixed(1)}s${ab.verify ? `（${ab.verify.passed ? '已过关' : '需微调'}：${ab.verify.tip || ''}）` : ''}`);
          if (ab.verify?.transcript) {
            lines.push(`  - 二录原话：\`${ab.verify.transcript}\``);
          }
        }
      }
      if (studio.abOverallSummary) {
        lines.push('', `- **${studio.abOverallSummary}**`);
      }
      // 二录锁定的 1–2 个目标 + 改善情况
      const targetKeys = Array.isArray(studio.abTargets) ? studio.abTargets : [];
      const fixPool = safeList(target.fixes);
      if (targetKeys.length) {
        lines.push('', '### 二录锁定的目标与改善');
        targetKeys.forEach((key, i) => {
          const fx = fixPool.find((f, idx) => String(f.id || idx) === key);
          if (!fx) return;
          const ab = abMap[fx.qIndex];
          const verdict = ab?.verify ? (ab.verify.passed ? '已改对' : '仍需微调') : '未验收';
          lines.push(`- 目标 ${i + 1}：${fx.problemZh || ''} ｜ ${verdict}${ab?.verify?.tip ? `（${ab.verify.tip}）` : ''}`);
        });
      }
      // 易听错发音词
      const pronList = safeList(target.pronunciationWatch);
      if (pronList.length) {
        lines.push('', '### 易听错发音词');
        for (const p of pronList) {
          lines.push(`- ${p.heardAs || '?'} → ${p.intended || '?'}${p.tipZh ? `（${p.tipZh}）` : ''}`);
        }
      }
      if (safeList(target.fixes).length) {
        lines.push('', '### 逐句精修清单');
        for (const fx of safeList(target.fixes)) {
          const pri = fx.priority === 'must_fix' ? '必改硬伤' : '建议升级';
          lines.push(`- **[${pri}] ${fx.category}**（Q${fx.qIndex}）：\`${fx.originalQuote}\` → 6.0 \`${fx.safeEn}\` / 6.5+ \`${fx.upgradeEn || ''}\`（${fx.problemZh}）`);
        }
      }
      if (safeList(target.keepGood).length) {
        lines.push('', '### 好句留用');
        for (const kg of safeList(target.keepGood)) {
          lines.push(`- **Q${kg.qIndex || 1}**：\`${kg.quote}\`（${kg.whyGoodZh}）`);
        }
      }
      if (target.p2Outline || target.p2PolishedRef) {
        lines.push('', '### Part 2 逻辑骨架与参考范文');
        if (target.p2Outline?.hook) lines.push(`- 开篇：${target.p2Outline.hook}`);
        if (Array.isArray(target.p2Outline?.body)) {
          target.p2Outline.body.forEach((b, i) => lines.push(`- 展开 ${i + 1}：${b}`));
        }
        if (target.p2Outline?.takeaway) lines.push(`- 收尾：${target.p2Outline.takeaway}`);
        if (target.p2PolishedRef) lines.push(`- Band 6.5 参考：${target.p2PolishedRef}`);
      }
    }

    lines.push('', '### 未过关热身项');
    if (pendingWarmups.length) {
      for (const w of pendingWarmups) {
        const st = data.warmupProgress?.[w.id]?.streak || 0;
        const promptLabel = w.brokenEn || w.questionEn || w.conceptZh || w.promptZh || '';
        lines.push(`- [${st}/2] ${w.errorTag}：${promptLabel} → \`${w.safeEn}\``);
      }
    } else {
      lines.push('- 今日热身全部过关');
    }

    lines.push('', '### 累计个人背景与高频错因');
    for (const f of data.profile.facts || []) lines.push(`- 背景：${f}`);
    for (const p of (data.profile.errorPatterns || []).slice(0, 5)) {
      lines.push(`- 错因（${p.count} 次）：${p.label}（例：\`${p.example || ''}\`）`);
    }

    downloadBlob(new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' }), `ielts-speaking-recap-${today}.md`);
  }

  // ---- 纯静态数据备份：只搬 localStorage 里的学习资产，不搬音频，保持轻量 ----
  function exportDataBackup() {
    const status = el('backup-status');
    try {
      const data = loadData();
      const payload = {
        app: 'ielts-speaking-ai',
        version: 1,
        exportedAt: new Date().toISOString(),
        data
      };
      downloadBlob(
        new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' }),
        `ielts-speaking-backup-${localDateKey()}.json`
      );
      if (status) status.textContent = `已导出：${data.sessions.length} 次课次 · ${data.phrases.length} 条待复测表达 · ${(data.chunks || []).length} 张小词块卡（不含音频）。`;
    } catch (e) {
      if (status) status.textContent = '导出失败，请重试。';
    }
  }

  function mergeBackupData(current, incoming) {
    if (!incoming || typeof incoming !== 'object') return current;
    const merged = current;

    // 背景事实：去重合并
    const facts = new Set([...(current.profile.facts || [])]);
    for (const f of (incoming.profile?.facts || [])) {
      const text = String(f || '').trim();
      if (text) facts.add(text);
    }
    merged.profile.facts = [...facts].slice(-MAX_FACTS);

    // 错因：先各自归并，再按标签合并，计数取较大值避免来回同步翻倍
    const patterns = compactErrorPatterns(current.profile.errorPatterns || []);
    for (const raw of compactErrorPatterns(incoming.profile?.errorPatterns || [])) {
      const hit = findErrorPattern(patterns, raw.label);
      if (!hit) {
        patterns.push(raw);
        continue;
      }
      hit.count = Math.max(Number(hit.count) || 1, Number(raw.count) || 1);
      hit.lastSeen = Math.max(Number(hit.lastSeen) || 0, Number(raw.lastSeen) || 0);
      if (!hit.example && raw.example) hit.example = raw.example;
    }
    merged.profile.errorPatterns = patterns.sort((a, b) => (b.count - a.count) || (b.lastSeen - a.lastSeen)).slice(0, MAX_PATTERNS);

    // 待复测表达：按「中文 + 句子 + 创建时间」去重
    const phraseKey = p => `${String(p.zh || '').trim()}|${String(p.easySentence || p.nativeUpgrade || '').trim()}|${Number(p.createdAt) || 0}`;
    const phraseKeys = new Set((current.phrases || []).map(phraseKey));
    for (const p of (incoming.phrases || [])) {
      if (!p || typeof p !== 'object') continue;
      const key = phraseKey(p);
      if (phraseKeys.has(key)) continue;
      phraseKeys.add(key);
      merged.phrases.push(p);
    }

    // 热身进度：取更靠后的进度
    const progress = { ...(current.warmupProgress || {}) };
    for (const [id, rec] of Object.entries(incoming.warmupProgress || {})) {
      const local = progress[id];
      if (!local) {
        progress[id] = rec;
        continue;
      }
      progress[id] = {
        streak: Math.max(Number(local.streak) || 0, Number(rec?.streak) || 0),
        graduated: Boolean(local.graduated || rec?.graduated)
      };
    }
    merged.warmupProgress = progress;

    // 练习日期：并集
    merged.practiceDates = [...new Set([...(current.practiceDates || []), ...(incoming.practiceDates || [])])]
      .filter(d => typeof d === 'string')
      .sort()
      .slice(-400);

    // 课次：按 id 去重，同一 id 取精修进度更新的那份
    const sessionWeight = ses => Math.max(Number(ses?.studio?.updatedAt) || 0, Number(ses?.createdAt) || 0);
    const byId = new Map((current.sessions || []).map(s => [s.id, s]));
    for (const ses of (incoming.sessions || [])) {
      if (!ses || !ses.id) continue;
      const exist = byId.get(ses.id);
      if (!exist || sessionWeight(ses) > sessionWeight(exist)) byId.set(ses.id, ses);
    }
    merged.sessions = [...byId.values()]
      .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0))
      .slice(0, MAX_SESSIONS);

    // 1/2/4/8 天小词块队列：按 id 合并，取更靠后的阶段，history 取并集
    const chunkMap = new Map((current.chunks || []).map(c => [c.id, c]));
    for (const raw of (incoming.chunks || [])) {
      const inc = normalizeChunkCard(raw);
      if (!inc) continue;
      const local = chunkMap.get(inc.id);
      if (!local) {
        chunkMap.set(inc.id, inc);
        continue;
      }
      const incBetter = (Number(inc.stage) || 1) > (Number(local.stage) || 1)
        || (Boolean(inc.graduated) && !local.graduated)
        || String(inc.nextReviewDate) > String(local.nextReviewDate);
      const base = incBetter ? inc : local;
      const history = [...(local.history || [])];
      const seenH = new Set(history.map(h => `${h.date}|${h.result}`));
      for (const h of inc.history || []) {
        const k = `${h.date}|${h.result}`;
        if (!seenH.has(k)) { seenH.add(k); history.push(h); }
      }
      history.sort((a, b) => String(a.date).localeCompare(String(b.date)));
      chunkMap.set(inc.id, {
        ...base,
        history: history.slice(-40),
        contexts: base.contexts?.length ? base.contexts : (local.contexts || [])
      });
    }
    merged.chunks = [...chunkMap.values()].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0)).slice(-MAX_CHUNKS);

    // 复习日志：按日期并集去重
    const reviewLog = { ...(current.reviewLog || {}) };
    for (const [date, entries] of Object.entries(incoming.reviewLog || {})) {
      const arr = Array.isArray(reviewLog[date]) ? reviewLog[date].slice() : [];
      const seenE = new Set(arr.map(e => `${e.type}|${e.id}|${e.result}|${e.at || ''}`));
      for (const e of (Array.isArray(entries) ? entries : [])) {
        if (!e) continue;
        const k = `${e.type}|${e.id}|${e.result}|${e.at || ''}`;
        if (seenE.has(k)) continue;
        seenE.add(k);
        arr.push(e);
      }
      reviewLog[date] = arr.slice(-40);
    }
    merged.reviewLog = reviewLog;

    // 统计：不累加，取较大值，避免反复导入把轮次刷爆
    merged.stats = {
      rounds: Math.max(Number(current.stats?.rounds) || 0, Number(incoming.stats?.rounds) || 0),
      answers: Math.max(Number(current.stats?.answers) || 0, Number(incoming.stats?.answers) || 0),
      answered: Math.max(Number(current.stats?.answered) || 0, Number(incoming.stats?.answered) || 0),
      durationSec: Math.max(Number(current.stats?.durationSec) || 0, Number(incoming.stats?.durationSec) || 0),
      unclearCount: Math.max(Number(current.stats?.unclearCount) || 0, Number(incoming.stats?.unclearCount) || 0)
    };
    return merged;
  }

  async function importDataBackup(file) {
    const status = el('backup-status');
    try {
      const payload = JSON.parse(await file.text());
      const incoming = payload?.data && typeof payload.data === 'object' ? payload.data : payload;
      if (!incoming || (!Array.isArray(incoming.sessions) && !Array.isArray(incoming.phrases))) {
        throw new Error('这不是本应用导出的备份文件');
      }
      const merged = mergeBackupData(loadData(), incoming);
      saveData(merged);
      renderMemoryDrawer();
      renderPracticeLine();
      renderResumeCard();
      renderWarmupEntry();
      renderChunkQueueMini();
      if (status) status.textContent = `已合并：${merged.sessions.length} 次课次 · ${merged.phrases.length} 条待复测表达 · ${(merged.chunks || []).length} 张小词块卡 · ${merged.profile.errorPatterns.length} 类错因。`;
      showToast('备份已合并到本机');
    } catch (err) {
      if (status) status.textContent = `导入失败：${err.message}`;
    }
  }

  // Event Bindings
  el('open-api-btn').addEventListener('click', () => el('api-dialog').showModal());
  el('close-api-btn').addEventListener('click', () => el('api-dialog').close());
  el('open-memory-btn').addEventListener('click', () => {
    renderMemoryDrawer();
    el('memory-dialog').showModal();
  });
  el('close-memory-btn').addEventListener('click', () => el('memory-dialog').close());

  el('save-key-btn').addEventListener('click', () => {
    const val = el('api-key').value.trim();
    if (!val) {
      el('key-status').textContent = '请先粘贴有效 API Key。';
      return;
    }
    sessionStorage.setItem(KEY_SESSION, val);
    if (el('remember-key-local').checked) localStorage.setItem(KEY_LOCAL, val);
    else localStorage.removeItem(KEY_LOCAL);
    const model = el('model-select').value;
    sessionStorage.setItem(MODEL_STORAGE, model);
    localStorage.setItem(MODEL_STORAGE, model);
    refreshKeyUi();
    el('key-status').textContent = el('remember-key-local').checked
      ? '已保存并记住在本机 localStorage。'
      : '已保存在当前标签页 sessionStorage。';
  });

  el('clear-key-btn').addEventListener('click', () => {
    sessionStorage.removeItem(KEY_SESSION);
    localStorage.removeItem(KEY_LOCAL);
    refreshKeyUi();
    el('key-status').textContent = '已清除所有本地保存的 Key。';
  });

  el('test-key-btn').addEventListener('click', async () => {
    const val = el('api-key').value.trim();
    if (val) {
      sessionStorage.setItem(KEY_SESSION, val);
      if (el('remember-key-local').checked) localStorage.setItem(KEY_LOCAL, val);
    }
    localStorage.setItem(MODEL_STORAGE, el('model-select').value);
    refreshKeyUi();
    const btn = el('test-key-btn');
    btn.disabled = true;
    btn.textContent = '测试中…';
    el('key-status').textContent = '正在测试连接 Gemini API…';
    try {
      const res = await callGemini({
        parts: [{ text: 'Reply strictly with JSON {"ok":true}' }],
        temperature: 0,
        timeoutMs: 15000
      });
      el('key-status').textContent = res?.ok ? `连接成功（${getModel()}）。` : '已收到响应，可开始练习。';
    } catch (err) {
      el('key-status').textContent = err.message;
    } finally {
      btn.disabled = false;
      btn.textContent = '测试连接';
    }
  });

  el('refresh-models-btn').addEventListener('click', async () => {
    const val = el('api-key').value.trim();
    if (val) sessionStorage.setItem(KEY_SESSION, val);
    const key = getApiKey();
    if (!key) {
      el('key-status').textContent = '请先填写 API Key。';
      return;
    }
    const btn = el('refresh-models-btn');
    btn.disabled = true;
    btn.textContent = '获取中…';
    try {
      const res = await fetchWithTimeout('https://generativelanguage.googleapis.com/v1beta/models', {
        headers: { 'x-goog-api-key': key }
      }, 15000);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
      const list = (data.models || [])
        .filter(m => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
        .map(m => String(m.name || '').replace(/^models\//, ''))
        .filter(name => /gemini/i.test(name) && !/embedding|imagen|veo|tts|live/i.test(name));
      if (!list.length) {
        el('key-status').textContent = '未发现可用模型。';
        return;
      }
      const cur = getModel();
      const select = el('model-select');
      select.replaceChildren(...list.map(n => new Option(n, n)));
      if (list.includes(cur)) select.value = cur;
      else if (list.includes('gemini-3.5-flash-lite')) select.value = 'gemini-3.5-flash-lite';
      localStorage.setItem(MODEL_STORAGE, select.value);
      el('key-status').textContent = `已刷新 ${list.length} 个可用模型，当前选中：${select.value}`;
    } catch (err) {
      el('key-status').textContent = `刷新失败：${err.message}`;
    } finally {
      btn.disabled = false;
      btn.textContent = '刷新模型';
    }
  });

  // Topic import
  el('import-topic-file-btn').addEventListener('click', () => el('topic-file-input').click());
  el('topic-file-input').addEventListener('change', async e => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const count = normalizeImportedTopics(JSON.parse(await file.text()));
      el('topic-import-status').textContent = `成功导入 ${count} 项题库内容。`;
    } catch (err) {
      el('topic-import-status').textContent = `导入失败：${err.message}`;
    } finally {
      e.target.value = '';
    }
  });
  el('import-topic-text-btn').addEventListener('click', () => {
    const txt = el('topic-json-input').value.trim();
    if (!txt) return;
    try {
      const count = normalizeImportedTopics(JSON.parse(txt));
      el('topic-json-input').value = '';
      el('topic-import-status').textContent = `成功导入 ${count} 项题库内容。`;
    } catch (err) {
      el('topic-import-status').textContent = `导入失败：${err.message}`;
    }
  });
  el('download-template-btn').addEventListener('click', downloadTopicsTemplate);
  el('clear-topics-btn').addEventListener('click', () => {
    if (!confirm('确定清空本机导入的自定义题库吗？')) return;
    localStorage.removeItem(CUSTOM_TOPICS_STORAGE);
    updateCustomTopicsBadge();
    populateFreeTopics();
    el('topic-import-status').textContent = '已清空自定义题库。';
  });

  // View 1 events
  el('src-pack-btn').addEventListener('click', () => {
    state.sourceMode = 'pack';
    el('src-pack-btn').classList.add('active');
    el('src-custom-btn').classList.remove('active');
    el('pack-summary-box').hidden = false;
    el('custom-picker-box').hidden = true;
  });
  el('src-custom-btn').addEventListener('click', () => {
    state.sourceMode = 'custom';
    el('src-custom-btn').classList.add('active');
    el('src-pack-btn').classList.remove('active');
    el('pack-summary-box').hidden = true;
    el('custom-picker-box').hidden = false;
  });
  el('pack-mode-select').addEventListener('change', updatePackTopicPreview);
  el('free-part-select').addEventListener('change', populateFreeTopics);
  el('start-exam-btn').addEventListener('click', startExamSession);

  // View 2 events
  el('exam-exit-btn').addEventListener('click', () => {
    stopRecorder(true);
    stopSpeaking();
    stopP2PrepTimer();
    // 已录的题先落盘，首页会出现「继续首录」入口，不用一口气录完
    saveExamDraft();
    renderHomeView();
    showView('home');
  });
  el('exam-replay-btn').addEventListener('click', () => {
    const item = state.queue[state.currentIdx];
    if (item) speakEnglish(item.question, true);
  });
  el('reveal-q-btn').addEventListener('click', () => {
    state.blindRevealed = true;
    el('blind-mask').hidden = true;
    el('question-visible-box').hidden = false;
  });
  el('p2-start-prep-btn').addEventListener('click', () => {
    const item = state.queue[state.currentIdx];
    startP2PrepTimer(item?.prepSec || 60);
  });
  el('p2-skip-prep-btn').addEventListener('click', () => {
    stopP2PrepTimer();
    el('p2-timer-label').textContent = '准备结束，请开始录音独白！';
  });
  el('p2-notes-input').addEventListener('input', () => {
    const item = state.queue[state.currentIdx];
    if (item && item.part === 'part2' && !item.isFollowUp) {
      item.p2Notes = el('p2-notes-input').value;
    }
  });

  el('exam-rec-btn').addEventListener('click', () => {
    if (state.recorder && state.recordingTarget?.type === 'exam') stopRecorder(false);
    else startRecorder({ type: 'exam', idx: state.currentIdx });
  });
  el('exam-rerecord-btn').addEventListener('click', () => {
    if (state.recorder) return;
    startRecorder({ type: 'exam', idx: state.currentIdx });
  });
  el('exam-next-btn').addEventListener('click', () => {
    if (state.currentIdx < state.queue.length - 1) {
      state.currentIdx += 1;
      renderCurrentQuestion();
    } else {
      showSelfListenStage();
    }
  });
  el('exam-recap-btn').addEventListener('click', () => {
    if (state.recorder) stopRecorder(true);
    const recordedCount = state.queue.filter(q => q.blob || q.audioUrl).length;
    if (!recordedCount) return;
    saveExamDraft();
    showSelfListenStage();
  });
  el('back-to-questions-btn').addEventListener('click', () => {
    el('exam-review-stage').hidden = true;
    el('exam-live-stage').hidden = false;
    renderCurrentQuestion();
  });
  el('submit-pack-btn').addEventListener('click', submitPackToGemini);

  // View 1 Resume events
  el('resume-studio-btn').addEventListener('click', async () => {
    unlockSpeech();
    const snap = loadActiveStudio();
    if (snap) await restoreStudioSnapshot(snap, false);
  });
  el('discard-studio-btn').addEventListener('click', () => {
    if (!confirm('确定放弃未完成的精修与二录进度吗？')) return;
    clearActiveStudio();
  });

  // 未完成首录的草稿入口
  el('draft-resume-btn').addEventListener('click', async () => {
    const snap = loadExamDraft();
    if (snap) await restoreExamDraft(snap, 'continue');
  });
  el('draft-recap-btn').addEventListener('click', async () => {
    const snap = loadExamDraft();
    if (snap) await restoreExamDraft(snap, 'recap');
  });
  el('draft-discard-btn').addEventListener('click', () => {
    if (!confirm('确定放弃这份未完成的首录草稿吗？（已录的本地音频会一并清掉入口）')) return;
    clearExamDraft();
  });

  // View 1 Warmup & Exam start events
  el('start-warmup-btn').addEventListener('click', () => {
    unlockSpeech();
    startWarmupDeck();
  });
  // 跳过这步 = 只折起第 1 步并顺滑展开下一步，绝不直接跳进考场
  el('skip-warmup-btn').addEventListener('click', () => {
    unlockSpeech();
    const next = getDailyChunk() ? 2 : 3;
    openHomeStep(next, { scroll: true });
    showToast(next === 2 ? '已跳过闭卷复习 → 第 2 步今日小词块' : '已跳过闭卷复习 → 今日主练');
  });
  for (const btn of document.querySelectorAll('.step-toggle')) {
    btn.addEventListener('click', () => openHomeStep(Number(btn.dataset.step) || 1));
  }
  el('wu-exit-btn').addEventListener('click', () => {
    stopWarmupTimer();
    if (state.recorder) stopRecorder(true);
    stopSpeaking();
    renderWarmupEntry();
    showView('home');
  });
  el('wu-speak-safe-btn').addEventListener('click', () => {
    const entry = state.deckItems[state.wuIndex];
    if (!entry) return;
    const ans = deckAnswerFor(entry);
    if (ans.speakText) speakEnglish(ans.speakText, true);
  });
  el('wu-speak-up-btn').addEventListener('click', () => {
    const entry = state.deckItems[state.wuIndex];
    if (!entry) return;
    if (entry.kind === 'chunk') speakEnglish(entry.card.chunk, true);
    else if (entry.item?.upgradeEn) speakEnglish(entry.item.upgradeEn, true);
  });
  el('wu-rec-btn').addEventListener('click', () => {
    if (state.recorder) stopRecorder(false);
    else startRecorder({ type: 'warmup' });
  });
  el('wu-check-btn').addEventListener('click', revealWarmupAnswer);
  el('wu-hint-btn').addEventListener('click', revealWarmupHint);
  el('wu-fail-btn').addEventListener('click', () => markDeckCard('stuck'));
  el('wu-hinted-btn').addEventListener('click', () => markDeckCard('hinted'));
  el('wu-pass-btn').addEventListener('click', () => markDeckCard('independent'));
  el('wu-to-exam-btn').addEventListener('click', () => {
    unlockSpeech();
    startExamSession();
  });
  el('wu-to-chunk-btn').addEventListener('click', () => {
    showView('home');
    renderHomeView();
    openHomeStep(2, { scroll: true });
  });
  el('wu-replay-btn').addEventListener('click', () => {
    unlockSpeech();
    startWarmupDeck();
  });

  // 第 2 步：今日小词块
  el('chunk-speak-btn').addEventListener('click', () => {
    const dc = getDailyChunk();
    if (dc) speakEnglish(dc.exampleEn || dc.chunk, true);
  });
  el('chunk-mask-btn').addEventListener('click', toggleChunkMask);
  el('chunk-add-queue-btn').addEventListener('click', () => {
    const dc = getDailyChunk();
    if (!dc) return;
    const inQueue = (loadData().chunks || []).some(c => !c.graduated && c.chunk.toLowerCase() === dc.chunk.toLowerCase());
    if (inQueue) {
      openHomeStep(3, { scroll: true });
      return;
    }
    const res = addChunkCard({
      chunk: dc.chunk,
      exampleEn: dc.exampleEn,
      tipZh: dc.tipZh,
      contexts: dc.scenarios,
      source: 'daily'
    });
    el('chunk-status').textContent = res.ok
      ? `已入库：明天 ${res.due} 第 2 阶先做情景回忆，第 4 天换场景，第 8 天放回整题。`
      : res.message;
    if (res.ok) {
      state.chunkDrill.started = false;
      state.chunkDrill.masked = false;
      renderDailyChunk();
      renderChunkQueueMini();
      renderWarmupEntry();
      showToast('已加入 1/2/4/8 天复习队列，去主练');
      openHomeStep(3, { scroll: true });
    }
  });

  // View 3 events
  el('studio-home-btn').addEventListener('click', () => {
    saveActiveStudio();
    renderHomeView();
    renderResumeCard();
    showView('home');
  });
  el('studio-complete-btn').addEventListener('click', () => {
    // 归档前把二录 / 验收 / 打卡 / 串题写回历史记录，重开精修台才不会只剩首录
    archiveActiveStudio();
    renderHomeView();
    renderPracticeLine();
    showView('home');
  });
  el('studio-reeval-btn').addEventListener('click', () => reEvaluateSession(null, true));
  el('filter-all-btn').addEventListener('click', () => {
    state.fixFilter = 'all';
    renderFixesSection();
  });
  el('filter-must-btn').addEventListener('click', () => {
    state.fixFilter = 'must';
    renderFixesSection();
  });
  el('filter-good-btn').addEventListener('click', () => {
    state.fixFilter = 'good';
    renderFixesSection();
  });
  el('p2-speak-ref-btn').addEventListener('click', () => {
    const ref = state.diagnosis?.p2PolishedRef;
    if (ref) speakEnglish(ref, true);
  });
  el('studio-export-btn').addEventListener('click', exportMinimalMarkdown);
  el('ai-verify-b-btn').addEventListener('click', verifyTakeBBatch);
  // 二录焦点条：英文改写默认遮住，需要时才偷看
  el('ab-peek-en-btn').addEventListener('click', () => {
    state.abShowEn = !state.abShowEn;
    renderAbFocusBar();
  });
  el('ab-scope-btn').addEventListener('click', () => {
    state.abOnlyTargets = !state.abOnlyTargets;
    renderABSection();
  });
  el('only-targets-btn').addEventListener('click', () => {
    state.onlyTargets = !state.onlyTargets;
    state.fixFilter = 'all';
    renderFixesSection();
  });
  el('ab-focus-clear-btn').addEventListener('click', () => {
    state.abTargets = [];
    state.onlyTargets = false;
    saveActiveStudio();
    renderFixesSection();
    renderABSection();
    showStudioStep(1);
  });
  for (const seg of document.querySelectorAll('.studio-seg')) {
    seg.addEventListener('click', () => showStudioStep(Number(seg.dataset.studioStep) || 1));
  }
  el('studio-to-ab-btn').addEventListener('click', () => showStudioStep(2));
  el('studio-to-finish-btn').addEventListener('click', () => showStudioStep(3));
  el('tomorrow-add-btn').addEventListener('click', () => {
    const input = el('tomorrow-input');
    const text = input.value.trim();
    if (!text) {
      el('tomorrow-status').textContent = '先写一个 4–6 词的词块或一句英文，再生成卡面。';
      return;
    }
    startTomorrowDraft({ text, exampleEn: text, tipZh: '' });
    input.value = '';
  });
  el('tomorrow-save-btn').addEventListener('click', saveTomorrowDraft);
  el('tomorrow-cancel-btn').addEventListener('click', () => {
    state.tomorrowDraft = null;
    renderTomorrowPreview();
    el('tomorrow-status').textContent = '已取消，可再挑一句。';
  });

  // Memory drawer events
  el('tab-phrases-btn').addEventListener('click', () => switchTab('phrases'));
  el('tab-profile-btn').addEventListener('click', () => switchTab('profile'));
  el('tab-history-btn').addEventListener('click', () => switchTab('history'));
  el('export-md-btn').addEventListener('click', exportMinimalMarkdown);
  el('export-backup-btn').addEventListener('click', exportDataBackup);
  el('import-backup-btn').addEventListener('click', () => el('backup-file-input').click());
  el('backup-file-input').addEventListener('change', async e => {
    const file = e.target.files?.[0];
    if (!file) return;
    await importDataBackup(file);
    e.target.value = '';
  });
  el('clear-stats-btn').addEventListener('click', async () => {
    if (!confirm('确定清空本机保存的表达、学习画像、历史记录和录音缓存吗？')) return;
    localStorage.removeItem(DATA_STORAGE);
    localStorage.removeItem(ACTIVE_STUDIO_STORAGE);
    await clearAllAudioBlobs();
    state.chunkDrill = { packId: '', started: false, masked: false, done: [], takes: {} };
    renderMemoryDrawer();
    renderWarmupEntry();
    renderResumeCard();
    renderChunkQueueMini();
    renderDailyChunk();
  });

  // API Call D: Bottom SOS Drawer (Paraphrase-first Chinese help)
  let sosData = null;
  let sosLevel = 1;
  let sosQIdx = null;

  function resetSosPanel() {
    sosData = null;
    sosLevel = 1;
    el('sos-result').hidden = true;
    el('sos-status').textContent = '';
    el('sos-text').value = '';
    el('sos-l1').textContent = '';
    el('sos-l2').textContent = '';
    el('sos-l3-safe').textContent = '';
    el('sos-l3-up').textContent = '';
    el('sos-l2-box').hidden = true;
    el('sos-l3-box').hidden = true;
    el('sos-unlock-l2-btn').hidden = false;
    el('sos-unlock-l3-btn').hidden = true;
    el('sos-save-btn').disabled = false;
    el('sos-save-btn').textContent = '存为待复测表达';
  }

  function openSosDialog() {
    if (sosQIdx !== state.currentIdx) {
      resetSosPanel();
      sosQIdx = state.currentIdx;
    }
    el('sos-dialog').showModal();
    // 手机端不主动聚焦，避免一打开抽屉就弹起键盘挡住内容
    if (window.matchMedia('(min-width: 601px)').matches) el('sos-text').focus();
  }

  function renderSosLevels() {
    if (!sosData) return;
    el('sos-l1').textContent = `${sosData.paraphraseKeywords || ''}${sosData.zhUnderstood ? `（${sosData.zhUnderstood}）` : ''}`;
    el('sos-l2').textContent = sosData.starter || '';
    el('sos-l3-safe').textContent = `6.0 安全句：${sosData.safeEn || ''}`;
    el('sos-l3-up').textContent = `6.5+ 升级句：${sosData.upgradeEn || ''}`;

    el('sos-l2-box').hidden = sosLevel < 2;
    el('sos-l3-box').hidden = sosLevel < 3;
    el('sos-unlock-l2-btn').hidden = sosLevel >= 2;
    el('sos-unlock-l3-btn').hidden = sosLevel !== 2;
    el('sos-result').hidden = false;
  }

  async function requestSosHelp({ chineseText = '', blob = null, mimeType = '' }) {
    if (!getApiKey()) {
      el('sos-status').textContent = '请先在右上角保存 Gemini API Key。';
      return;
    }
    el('sos-send-btn').disabled = true;
    el('sos-rec-btn').disabled = true;
    el('sos-status').textContent = '正在生成 Paraphrase 救急提示…';
    try {
      const curItem = state.queue[state.currentIdx];
      const parts = [{
        text: [
          `Current IELTS question: ${curItem?.question || ''}`,
          chineseText ? `Candidate Chinese request: ${chineseText}` : 'Listen to the candidate Chinese request in the attached audio.',
          'Return ONLY a JSON object focusing on simple Paraphrase (explaining the idea with easy everyday English words first):',
          '- "zhUnderstood": concise Chinese summary of what they want to say.',
          '- "paraphraseKeywords": 2-4 simple everyday English paraphrase chunks separated by " / " (avoid rare big words; teach how to talk around the gap).',
          '- "starter": short sentence starter ending with "...".',
          '- "safeEn": one natural Band 6.0 safe spoken sentence.',
          '- "upgradeEn": one concise Band 6.5+ spoken upgrade.'
        ].join('\n\n')
      }];
      if (blob) {
        parts.push({ inlineData: { mimeType, data: await blobToBase64(blob) } });
      }
      sosData = await callGemini({
        systemInstruction: 'You are an IELTS speaking Paraphrase coach. Help Chinese learners express complex thoughts using simple everyday English first.',
        parts,
        temperature: 0.3,
        timeoutMs: 25000
      });
      sosLevel = 1;
      el('sos-save-btn').disabled = false;
      el('sos-save-btn').textContent = '存为待复测表达';
      renderSosLevels();
      el('sos-status').textContent = '先看第 1 级绕述关键词，试着用简单词自己接下去；还卡再点展开。';
    } catch (err) {
      el('sos-status').textContent = `救急请求失败：${err.message}`;
    } finally {
      el('sos-send-btn').disabled = false;
      el('sos-rec-btn').disabled = false;
    }
  }

  el('open-sos-btn').addEventListener('click', openSosDialog);
  el('close-sos-btn').addEventListener('click', () => el('sos-dialog').close());
  el('sos-rec-btn').addEventListener('click', () => {
    if (state.recorder && state.recordingTarget?.type === 'sos') stopRecorder(false);
    else startRecorder({ type: 'sos', idx: state.currentIdx });
  });
  el('sos-send-btn').addEventListener('click', () => {
    const txt = el('sos-text').value.trim();
    if (!txt) {
      el('sos-status').textContent = '请输入中文或点击「录一句中文」。';
      return;
    }
    requestSosHelp({ chineseText: txt });
  });
  el('sos-unlock-l2-btn').addEventListener('click', () => { sosLevel = 2; renderSosLevels(); });
  el('sos-unlock-l3-btn').addEventListener('click', () => { sosLevel = 3; renderSosLevels(); });
  el('sos-speak-safe-btn').addEventListener('click', () => { if (sosData?.safeEn) speakEnglish(sosData.safeEn, true); });
  el('sos-speak-up-btn').addEventListener('click', () => { if (sosData?.upgradeEn) speakEnglish(sosData.upgradeEn, true); });
  el('sos-save-btn').addEventListener('click', () => {
    if (!sosData) return;
    const d = loadData();
    d.phrases.push({
      zh: sosData.zhUnderstood || el('sos-text').value.trim() || '中文救急表达',
      keywords: sosData.paraphraseKeywords || '',
      easySentence: sosData.safeEn || '',
      nativeUpgrade: sosData.upgradeEn || '',
      topicTitle: state.examTitle || '口语练习',
      status: 'guided',
      createdAt: Date.now()
    });
    saveData(d);
    renderMemoryDrawer();
    el('sos-save-btn').disabled = true;
    el('sos-save-btn').textContent = '已存待复测';
  });

  if ('speechSynthesis' in window && typeof window.speechSynthesis.addEventListener === 'function') {
    window.speechSynthesis.addEventListener('voiceschanged', () => {});
  }

  // 点击遮罩（dialog 自身区域）即可关闭弹窗，手机上比找「关闭」更顺手
  for (const dlg of document.querySelectorAll('dialog.modal-dialog')) {
    dlg.addEventListener('click', event => {
      if (event.target === dlg) dlg.close();
    });
  }

  // 桌面端快捷键：Space 开始/停止录音、Enter 下一题、Esc 关闭弹窗（输入框聚焦时不拦截）
  document.addEventListener('keydown', event => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target;
    const tag = target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return;

    if (event.key === 'Escape') {
      const openDialogs = [...document.querySelectorAll('dialog[open]')];
      const top = openDialogs[openDialogs.length - 1];
      if (top) {
        event.preventDefault();
        top.close();
      }
      return;
    }

    const inLiveStage = state.currentView === 'exam' && !el('exam-live-stage').hidden;
    if (!inLiveStage) return;
    if (document.querySelector('dialog[open]')) return;

    if (event.key === ' ' || event.code === 'Space') {
      event.preventDefault();
      if (state.busy) return;
      if (state.recorder && state.recordingTarget?.type === 'exam') stopRecorder(false);
      else if (!state.recorder) startRecorder({ type: 'exam', idx: state.currentIdx });
      return;
    }

    if (event.key === 'Enter') {
      const nextBtn = el('exam-next-btn');
      if (nextBtn && !nextBtn.disabled && !nextBtn.hidden) {
        event.preventDefault();
        nextBtn.click();
      }
    }
  });

  refreshKeyUi();
  updateCustomTopicsBadge();
  populateFreeTopics();
  renderMemoryDrawer();
  renderResumeCard();
  renderDraftCard();
  renderPracticeLine();
  loadDailyPack();
})();
