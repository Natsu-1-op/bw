'use strict';

(() => {
  const el = id => document.getElementById(id);
  const KEY_STORAGE = 'ielts_speaking_gemini_key';
  const MODEL_STORAGE = 'ielts_speaking_gemini_model';
  const DATA_STORAGE = 'ielts_speaking_ai_data_v1';
  const CUSTOM_TOPICS_STORAGE = 'ielts_speaking_custom_topics_v1';
  const IDB_NAME = 'ielts-speaking-ai-recordings';
  const IDB_STORE = 'blobs';
  const MAX_SESSIONS = 15;
  const MAX_FACTS = 12;
  const MAX_PATTERNS = 12;
  const MAX_AUDIO_BLOBS = 30;
  const MAX_AUDIO_AGE_MS = 7 * 24 * 60 * 60 * 1000;

  const state = {
    part: 'part1',
    topic: null,
    questionIndex: 0,
    currentQuestion: '',
    turns: [],
    helpCountInRound: 0,
    helpLevelSumInRound: 0,
    currentHelp: null,
    currentHelpLevel: 1,
    activeMode: null, // 'answer' | 'help' | 'drill'
    activeDrillIdx: -1,
    recorder: null,
    mediaStream: null,
    chunks: [],
    recStartMs: 0,
    recTimerId: null,
    p2TimerId: null,
    p2RemainSec: 0,
    busy: false,
    objectUrls: [],
    historyObjectUrls: [],
    reviewData: null,
    impIndex: 0,
    drillStates: {},
    roundSaved: false,
    activeTab: 'phrases',
    activeStep: 'recap'
  };

  // IndexedDB helpers for local audio persistence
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

  function loadData() {
    const fallback = {
      stats: { rounds: 0, answers: 0, durationSec: 0, helpCalls: 0, helpLevelSum: 0, unclearCount: 0 },
      phrases: [],
      profile: { facts: [], errorPatterns: [] },
      sessions: []
    };
    try {
      const raw = localStorage.getItem(DATA_STORAGE);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      return {
        stats: {
          rounds: Number(parsed?.stats?.rounds) || 0,
          answers: Number(parsed?.stats?.answers) || 0,
          durationSec: Number(parsed?.stats?.durationSec) || 0,
          helpCalls: Number(parsed?.stats?.helpCalls) || 0,
          helpLevelSum: Number(parsed?.stats?.helpLevelSum) || 0,
          unclearCount: Number(parsed?.stats?.unclearCount) || 0
        },
        phrases: Array.isArray(parsed?.phrases) ? parsed.phrases : [],
        profile: {
          facts: Array.isArray(parsed?.profile?.facts) ? parsed.profile.facts : [],
          errorPatterns: Array.isArray(parsed?.profile?.errorPatterns) ? parsed.profile.errorPatterns : []
        },
        sessions: Array.isArray(parsed?.sessions) ? parsed.sessions : []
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

  // Custom imported Cambridge / IELTS topics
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

  function saveCustomTopics(topicsObj) {
    try {
      localStorage.setItem(CUSTOM_TOPICS_STORAGE, JSON.stringify(topicsObj));
    } catch (e) {}
  }

  function getMergedTopics(part) {
    const builtin = (window.SPEAKING_TOPICS && window.SPEAKING_TOPICS[part]) || [];
    const custom = (loadCustomTopics()[part] || []).map(item => ({ ...item, _isCustom: true }));
    return [...custom, ...builtin];
  }

  function updateCustomTopicsBadge() {
    const custom = loadCustomTopics();
    const total = custom.part1.length + custom.part2.length + custom.part3.length;
    const badge = el('custom-topic-badge');
    if (total > 0) {
      badge.textContent = `已导入 ${total} 组真题`;
      badge.className = 'badge ok';
    } else {
      badge.textContent = '内置题库';
      badge.className = 'badge';
    }
  }

  function normalizeImportedTopics(rawObj) {
    if (!rawObj || typeof rawObj !== 'object') {
      throw new Error('JSON 根结构必须是对象（包含 part1 / part2 / part3 数组）。');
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
      return {
        id,
        title,
        source,
        cue: String(item.cue).trim(),
        bullets,
        followUp: String(item.followUp || '').trim()
      };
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

    if (added === 0) {
      throw new Error('没有识别到有效题目，请按标准模板格式提供 part1 / part2 / part3。');
    }
    saveCustomTopics(existing);
    updateCustomTopicsBadge();
    populateTopics();
    return added;
  }

  function downloadTopicsTemplate() {
    const template = {
      part1: [
        {
          id: 'c18t1-p1-home',
          source: 'C18T1',
          title: 'Accommodation（住宿）',
          questions: [
            'Do you live in a house or an apartment?',
            'What is your favourite room in your home?',
            'Would you like to move to a different home in the future?'
          ]
        }
      ],
      part2: [
        {
          id: 'c18t1-p2-science',
          source: 'C18T1',
          title: 'A science subject you are interested in',
          cue: 'Describe an area of science (biology, robotics, etc.) that you are interested in and would like to learn more about.',
          bullets: [
            'which area it is',
            'when and where you came to know this area',
            'how you get information about this area',
            'and explain why you are interested in this area.'
          ],
          followUp: 'Do you think science should be compulsory for all school students?'
        }
      ],
      part3: [
        {
          id: 'c18t1-p3-science',
          source: 'C18T1',
          title: 'Science & Society',
          questions: [
            'Why do some children lose interest in science as they grow older?',
            'How can museums or media make scientific topics easier to understand?',
            'Should governments spend more public money on basic research?'
          ]
        }
      ]
    };
    const blob = new Blob([JSON.stringify(template, null, 2)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'ielts-speaking-topics-template.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function getApiKey() {
    return (sessionStorage.getItem(KEY_STORAGE) || '').trim();
  }

  function getModel() {
    return el('model-select').value || sessionStorage.getItem(MODEL_STORAGE) || 'gemini-3.5-flash-lite';
  }

  function refreshKeyUi(autoCollapse = true) {
    const key = getApiKey();
    const savedModel = sessionStorage.getItem(MODEL_STORAGE);
    if (savedModel && el('model-select').querySelector(`option[value="${savedModel}"]`)) {
      el('model-select').value = savedModel;
    } else {
      sessionStorage.setItem(MODEL_STORAGE, el('model-select').value || 'gemini-3.5-flash-lite');
    }
    if (key) {
      el('api-key').value = key;
      el('key-badge').textContent = '已保存（仅本标签页）';
      el('key-badge').className = 'badge ok';
      if (autoCollapse) el('key-panel').open = false;
    } else {
      el('api-key').value = '';
      el('key-badge').textContent = '未填写 Key';
      el('key-badge').className = 'badge';
      el('key-panel').open = true;
    }
  }

  function populateTopics() {
    const part = el('part-select').value;
    state.part = part;
    const list = getMergedTopics(part);
    el('topic-select').replaceChildren(...list.map(t => new Option(t.title, t.id)));
  }

  function formatSec(sec) {
    const s = Math.max(0, Math.round(sec));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return String(m).padStart(2, '0') + ':' + String(r).padStart(2, '0');
  }

  function formatDateTime(ts) {
    const d = new Date(ts);
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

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

  function pickMimeType() {
    if (typeof MediaRecorder === 'undefined') return '';
    const candidates = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/aac'];
    if (typeof MediaRecorder.isTypeSupported !== 'function') return '';
    return candidates.find(type => MediaRecorder.isTypeSupported(type)) || '';
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        const result = String(reader.result || '');
        const comma = result.indexOf(',');
        resolve(comma >= 0 ? result.slice(comma + 1) : result);
      };
      reader.onerror = () => reject(new Error('读取录音数据失败'));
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
      throw new Error('网络连接失败（Failed to fetch）：请检查当前代理/VPN 是否覆盖 generativelanguage.googleapis.com，或是否给 Key 设了不匹配的网站域名限制。');
    } finally {
      clearTimeout(timer);
    }
  }

  async function callGemini({ parts, systemInstruction, temperature = 0.3, timeoutMs = 45000 }) {
    const key = getApiKey();
    if (!key) throw new Error('请先在上方填写并保存 Gemini API Key。');
    const model = getModel();
    const aiStudioUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const vertexUrl = `https://aiplatform.googleapis.com/v1/publishers/google/models/${encodeURIComponent(model)}:generateContent`;
    const generationConfig = {
      temperature,
      responseMimeType: 'application/json'
    };
    if (model.startsWith('gemini-2.5')) {
      generationConfig.thinkingConfig = { thinkingBudget: 0 };
    }
    const body = {
      contents: [{ role: 'user', parts }],
      generationConfig
    };
    if (systemInstruction) {
      body.systemInstruction = { parts: [{ text: systemInstruction }] };
    }
    const reqOptions = {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': key
      },
      body: JSON.stringify(body)
    };

    let res = await fetchWithTimeout(aiStudioUrl, reqOptions, timeoutMs);
    let data = await res.json().catch(() => ({}));
    if (!res.ok && key.startsWith('AQ.') && res.status === 401) {
      const fallbackRes = await fetchWithTimeout(vertexUrl, reqOptions, timeoutMs);
      const fallbackData = await fallbackRes.json().catch(() => ({}));
      if (fallbackRes.ok) {
        res = fallbackRes;
        data = fallbackData;
      }
    }

    if (!res.ok) {
      const msg = data?.error?.message || `HTTP ${res.status}`;
      if (res.status === 400 || res.status === 401 || res.status === 403) {
        throw new Error(`API 鉴权或参数失败：${msg}`);
      }
      if (res.status === 429) {
        throw new Error(`请求过于频繁或配额受限（429）：${msg}`);
      }
      throw new Error(`模型调用失败：${msg}`);
    }
    const rawText = (data?.candidates?.[0]?.content?.parts || [])
      .map(p => p.text || '')
      .join('\n')
      .trim();
    if (!rawText) throw new Error('模型未返回有效文本，请重试。');
    try {
      return extractJson(rawText);
    } catch (e) {
      throw new Error('模型返回格式解析失败，请重试一次。');
    }
  }

  function renderTranscriptWithUnclear(container, text) {
    container.textContent = '';
    const pieces = String(text || '').split(/(\[unclear\])/gi);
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
  }

  function updateTurnBadge() {
    const count = state.turns.filter(t => t.role === 'candidate').length;
    const badge = el('round-turn-badge');
    if (state.part === 'part2') {
      badge.textContent = `已答 ${count} 轮`;
      badge.className = 'badge';
    } else {
      badge.textContent = `${count} / 4 答`;
      badge.className = count >= 4 ? 'badge ok' : 'badge';
    }
    const finishBtn = el('finish-round-btn');
    if (count >= 4 && state.part !== 'part2') finishBtn.classList.add('ready-finish');
    else finishBtn.classList.remove('ready-finish');
  }

  function appendExaminerTurn(text) {
    state.turns.push({ role: 'examiner', text });
    const card = document.createElement('div');
    card.className = 'turn examiner';

    const meta = document.createElement('div');
    meta.className = 'turn-meta';
    const label = document.createElement('span');
    label.textContent = '考官提问';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = '重听';
    btn.addEventListener('click', () => speakEnglish(text, true));
    meta.append(label, btn);

    const p = document.createElement('p');
    p.textContent = text;

    card.append(meta, p);
    el('timeline').appendChild(card);
    card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function appendCandidateTurn({ audioUrl, audioKey, durationSec, transcript, unclearCount }) {
    const candIdx = state.turns.filter(t => t.role === 'candidate').length + 1;
    state.turns.push({ role: 'candidate', durationSec, transcript, unclearCount, audioUrl, audioKey });
    updateTurnBadge();

    const card = document.createElement('div');
    card.className = 'turn candidate';

    const meta = document.createElement('div');
    meta.className = 'turn-meta';
    const left = document.createElement('span');
    left.textContent = `第 ${candIdx} 答（逐字转写 · ${durationSec.toFixed(1)} 秒）`;
    const right = document.createElement('span');
    right.textContent = unclearCount > 0 ? `含 ${unclearCount} 处听不清` : '语音清晰';
    meta.append(left, right);

    const p = document.createElement('p');
    renderTranscriptWithUnclear(p, transcript || '[无语音内容]');

    const audio = document.createElement('audio');
    audio.controls = true;
    audio.preload = 'metadata';
    audio.src = audioUrl;

    card.append(meta, p, audio);

    if (state.part === 'part1' && durationSec > 30) {
      const tip = document.createElement('span');
      tip.className = 'duration-tip';
      tip.textContent = `用时 ${durationSec.toFixed(0)} 秒：Part 1 建议控制在 15–25 秒，观点 + 1 句细节即可，避免跑题。`;
      card.appendChild(tip);
    }

    el('timeline').appendChild(card);
    card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function setBusy(isBusy, statusText = '') {
    state.busy = isBusy;
    el('record-btn').disabled = isBusy;
    el('open-help-btn').disabled = isBusy;
    el('help-send-btn').disabled = isBusy;
    el('help-rec-btn').disabled = isBusy;
    el('finish-round-btn').disabled = isBusy || !state.turns.some(t => t.role === 'candidate');
    el('next-q-btn').disabled = isBusy;
    if (statusText !== null) el('session-status').textContent = statusText;
  }

  function releaseMic() {
    if (state.recTimerId) {
      clearInterval(state.recTimerId);
      state.recTimerId = null;
    }
    if (state.mediaStream) {
      state.mediaStream.getTracks().forEach(track => {
        try { track.stop(); } catch (e) {}
      });
      state.mediaStream = null;
    }
    state.recorder = null;
  }

  function stopP2Timer() {
    if (state.p2TimerId) {
      clearInterval(state.p2TimerId);
      state.p2TimerId = null;
    }
    el('timer-label').textContent = 'Part 2 计时：已停止';
  }

  function startP2Timer(seconds, labelPrefix) {
    stopP2Timer();
    state.p2RemainSec = seconds;
    const render = () => {
      el('timer-label').textContent = `${labelPrefix}：剩余 ${formatSec(state.p2RemainSec)}`;
    };
    render();
    state.p2TimerId = setInterval(() => {
      state.p2RemainSec -= 1;
      if (state.p2RemainSec <= 0) {
        stopP2Timer();
        el('timer-label').textContent = `${labelPrefix}结束`;
        return;
      }
      render();
    }, 1000);
  }

  function setPromptDisplay(questionText, bullets = []) {
    state.currentQuestion = questionText;
    el('current-question').textContent = questionText;
    const ul = el('cue-bullets');
    if (bullets && bullets.length) {
      ul.replaceChildren(...bullets.map(b => {
        const li = document.createElement('li');
        li.textContent = b;
        return li;
      }));
      ul.hidden = false;
    } else {
      ul.hidden = true;
      ul.replaceChildren();
    }
  }

  function resetRound({ part, topic, customQuestion }) {
    releaseMic();
    stopSpeaking();
    stopP2Timer();
    for (const url of state.objectUrls) {
      try { URL.revokeObjectURL(url); } catch (e) {}
    }
    state.objectUrls = [];
    state.turns = [];
    state.helpCountInRound = 0;
    state.helpLevelSumInRound = 0;
    state.currentHelp = null;
    state.reviewData = null;
    state.impIndex = 0;
    state.drillStates = {};
    state.roundSaved = false;

    state.part = part;
    state.topic = topic;
    state.questionIndex = 0;

    el('timeline').replaceChildren();
    el('help-panel').hidden = true;
    el('help-result').hidden = true;
    el('help-text').value = '';
    el('help-status').textContent = '';
    el('review-card').hidden = true;
    el('improvement-pager').hidden = true;
    switchReviewStep('recap');

    const partLabel = part === 'part1' ? 'Part 1' : part === 'part2' ? 'Part 2' : 'Part 3';
    el('session-badge').textContent = partLabel;
    el('session-topic').textContent = customQuestion ? '脱稿复测' : (topic ? topic.title : '');
    el('p2-timer').hidden = part !== 'part2';
    updateTurnBadge();

    let firstQuestion = customQuestion || '';
    let bullets = [];
    if (!firstQuestion && topic) {
      if (part === 'part2') {
        firstQuestion = topic.cue;
        bullets = topic.bullets || [];
      } else {
        firstQuestion = topic.questions[0];
      }
    }

    setPromptDisplay(firstQuestion, bullets);
    el('session-card').hidden = false;
    appendExaminerTurn(firstQuestion);
    speakEnglish(firstQuestion);
    setBusy(false, '点击「开始回答」开始录音；思考停顿不会被打断。');
    el('session-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  async function startRecording(mode, drillIdx = -1) {
    if (state.busy || state.recorder) return;
    if (!getApiKey()) {
      el('key-panel').open = true;
      el('api-key').focus();
      el('session-status').textContent = '请先粘贴并保存 Gemini API Key。';
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      el('session-status').textContent = '当前浏览器不支持录音，请在 Safari / Chrome 中使用 HTTPS 访问。';
      return;
    }
    stopSpeaking();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeType = pickMimeType();
      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      state.mediaStream = stream;
      state.recorder = recorder;
      state.chunks = [];
      state.activeMode = mode;
      state.activeDrillIdx = drillIdx;
      state.recStartMs = Date.now();

      recorder.ondataavailable = e => {
        if (e.data && e.data.size > 0) state.chunks.push(e.data);
      };
      recorder.onstop = async () => {
        const finishedMode = state.activeMode;
        const finishedDrillIdx = state.activeDrillIdx;
        const durationSec = Math.max(0.5, (Date.now() - state.recStartMs) / 1000);
        const actualType = (recorder.mimeType || mimeType || 'audio/mp4').split(';')[0];
        const blob = new Blob(state.chunks, { type: actualType });
        state.activeMode = null;
        state.activeDrillIdx = -1;
        releaseMic();
        resetRecordingButtons();

        if (!blob.size || finishedMode === 'cancelled') return;
        if (finishedMode === 'answer') await handleCandidateAudio(blob, actualType, durationSec);
        else if (finishedMode === 'help') await handleHelpAudio(blob, actualType);
        else if (finishedMode === 'drill') await handleDrillAudio(blob, actualType, durationSec, finishedDrillIdx);
      };

      recorder.start();
      updateRecordingButtons(mode, drillIdx);
    } catch (err) {
      releaseMic();
      resetRecordingButtons();
      el('session-status').textContent = '无法打开麦克风：请检查浏览器麦克风权限。';
    }
  }

  function updateRecordingButtons(mode, drillIdx = -1) {
    if (mode === 'answer') {
      el('record-btn').textContent = '我说完了（00:00）';
      el('record-btn').classList.add('recording');
      el('cancel-rec-btn').hidden = false;
      el('open-help-btn').disabled = true;
      el('finish-round-btn').disabled = true;
      el('session-status').textContent = '正在录音…停顿思考不会抢话，说完后点「我说完了」。';
      state.recTimerId = setInterval(() => {
        const sec = (Date.now() - state.recStartMs) / 1000;
        el('record-btn').textContent = `我说完了（${formatSec(sec)}）`;
      }, 400);
    } else if (mode === 'help') {
      el('help-rec-btn').textContent = '停止并发送中文';
      el('help-rec-btn').classList.add('recording');
      el('help-status').textContent = '正在录你的中文求助…';
    } else if (mode === 'drill' && drillIdx >= 0) {
      const btn = document.querySelector(`[data-drill-rec="${drillIdx}"]`);
      if (btn) {
        btn.textContent = '停止并提交核对';
        btn.classList.add('recording');
      }
      const statusEl = document.querySelector(`[data-drill-status="${drillIdx}"]`);
      if (statusEl) statusEl.textContent = '正在录制这处的改进版…';
    }
  }

  function resetRecordingButtons() {
    el('record-btn').textContent = '开始回答';
    el('record-btn').classList.remove('recording');
    el('cancel-rec-btn').hidden = true;
    el('help-rec-btn').textContent = '录一句中文';
    el('help-rec-btn').classList.remove('recording');
    el('open-help-btn').disabled = state.busy;
    el('finish-round-btn').disabled = state.busy || !state.turns.some(t => t.role === 'candidate');
    document.querySelectorAll('[data-drill-rec]').forEach(btn => {
      btn.textContent = '重说这处';
      btn.classList.remove('recording');
    });
  }

  function stopRecording(cancel = false) {
    if (!state.recorder) return;
    if (cancel) state.activeMode = 'cancelled';
    try {
      if (state.recorder.state !== 'inactive') state.recorder.stop();
    } catch (e) {
      releaseMic();
      resetRecordingButtons();
    }
  }

  function buildProfileContext(data) {
    const facts = (data.profile?.facts || []).slice(0, MAX_FACTS);
    const duePhrases = (data.phrases || [])
      .filter(p => p.status !== 'independent')
      .slice(-3)
      .map(p => `${p.zh} -> ${p.easySentence || p.keywords}`);
    return {
      factsText: facts.length ? `Known candidate background facts (do NOT re-ask basics you already know; build on them naturally):\n- ${facts.join('\n- ')}` : '',
      phrasesText: duePhrases.length ? `Expressions the candidate recently learned (gently steer follow-ups so they can reuse them if natural):\n- ${duePhrases.join('\n- ')}` : ''
    };
  }

  async function handleCandidateAudio(blob, mimeType, durationSec) {
    const audioUrl = URL.createObjectURL(blob);
    state.objectUrls.push(audioUrl);
    const audioKey = `aud_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    saveAudioBlob(audioKey, blob);

    setBusy(true, '正在上传语音并由 Gemini 逐字识别与生成追问…');
    try {
      const base64 = await blobToBase64(blob);
      const data = loadData();
      const { factsText, phrasesText } = buildProfileContext(data);
      const candidateCount = state.turns.filter(t => t.role === 'candidate').length + 1;
      const remainingQuestions = state.topic?.questions
        ? state.topic.questions.filter(q => q !== state.currentQuestion && !state.turns.some(t => t.text === q))
        : (state.topic?.followUp ? [state.topic.followUp] : []);
      const historyText = state.turns
        .map(t => (t.role === 'examiner' ? `Examiner: ${t.text}` : `Candidate: ${t.transcript}`))
        .join('\n');

      const prompt = [
        `Current IELTS Speaking (${state.part.toUpperCase()}) prompt shown to candidate:`,
        state.currentQuestion,
        state.part === 'part2' && state.topic?.bullets ? `Cue bullets: ${state.topic.bullets.join('; ')}` : '',
        factsText,
        phrasesText,
        historyText ? `Previous conversation:\n${historyText}` : '',
        remainingQuestions.length ? `Unused topic questions for natural transition:\n- ${remainingQuestions.join('\n- ')}` : '',
        `Candidate answer number in this round: ${candidateCount}.`,
        'Listen to the attached candidate audio and respond ONLY with a JSON object with keys:',
        '- "transcript": STRICTLY VERBATIM transcription of the candidate audio. Preserve ALL grammar errors, incomplete sentences, false starts, repetitions, filler words (um, uh), and any Chinese words spoken. NEVER fix or polish their English. Mark genuinely unintelligible segments as [unclear].',
        '- "unclear_count": integer count of [unclear] markers in transcript.',
        '- "examiner_reply": You MUST ask the candidate a clear question ending with a question mark ("?"). Never respond with only a statement or acknowledgement. Either acknowledge briefly (max 4 words) and ask 1 specific follow-up question reacting to what they just said, OR after 2 turns on the same point smoothly ask the next unused topic question.'
      ].filter(Boolean).join('\n\n');

      const result = await callGemini({
        systemInstruction: 'You are a supportive yet realistic IELTS Speaking examiner and strict verbatim transcriber. Accuracy of verbatim transcription is critical: never silently correct candidate mistakes. Your examiner_reply MUST ALWAYS end with an explicit question ("?").',
        parts: [
          { text: prompt },
          { inlineData: { mimeType, data: base64 } }
        ],
        temperature: 0.35
      });

      const transcript = String(result.transcript || '').trim();
      const unclearCount = Number(result.unclear_count) || (transcript.match(/\[unclear\]/gi) || []).length;
      let reply = String(result.examiner_reply || '').trim();
      if (!reply) {
        reply = remainingQuestions[0] || 'Could you tell me a little more about that?';
      } else if (!reply.includes('?')) {
        const nextPrompt = remainingQuestions[0] || 'Could you give me an example or explain why?';
        reply = `${reply} ${nextPrompt}`;
      }

      appendCandidateTurn({ audioUrl, audioKey, durationSec, transcript, unclearCount });
      state.currentQuestion = reply;
      el('current-question').textContent = reply;
      el('cue-bullets').hidden = true;
      appendExaminerTurn(reply);
      speakEnglish(reply);

      const newCount = state.turns.filter(t => t.role === 'candidate').length;
      const doneMsg = newCount >= 4 && state.part !== 'part2'
        ? '已答满 4 轮，建议点「结束本轮并复盘」进入完整复盘与提升闭环。'
        : '可以点击「开始回答」继续作答，或随时点「结束本轮并复盘」。';
      setBusy(false, doneMsg);
    } catch (err) {
      setBusy(false, err.message || '处理录音失败，请检查 Key 或网络后重试。');
    }
  }

  function renderHelpLevels() {
    if (!state.currentHelp) return;
    const h = state.currentHelp;
    el('help-l1').textContent = `${h.level1_keywords || ''}${h.zh_understood ? `（理解你想说：${h.zh_understood}）` : ''}`;
    el('help-l2').textContent = h.level2_starter || '';
    el('help-l3-easy').textContent = h.level3_easy || '';
    el('help-l3-native').textContent = h.level3_native ? `更地道：${h.level3_native}` : '';

    el('help-l2-box').hidden = state.currentHelpLevel < 2;
    el('help-l3-box').hidden = state.currentHelpLevel < 3;
    el('unlock-l2-btn').hidden = state.currentHelpLevel >= 2;
    el('unlock-l3-btn').hidden = state.currentHelpLevel !== 2;
    el('help-result').hidden = false;
  }

  async function requestChineseHelp({ chineseText = '', blob = null, mimeType = '' }) {
    if (!getApiKey()) {
      el('help-status').textContent = '请先填写并保存 Gemini API Key。';
      return;
    }
    setBusy(true, null);
    el('help-status').textContent = '正在根据当前题目生成 3 级表达提示…';
    try {
      const lastCandidate = [...state.turns].reverse().find(t => t.role === 'candidate');
      const parts = [{
        text: [
          `Current IELTS question: ${state.currentQuestion}`,
          lastCandidate ? `What the candidate already said earlier: ${lastCandidate.transcript}` : '',
          chineseText ? `Candidate's Chinese request (text): ${chineseText}` : 'Listen to the candidate’s Chinese voice request in the attached audio.',
          'Return ONLY a JSON object with keys:',
          '- "zh_understood": concise Chinese summary of what the candidate wants to express.',
          '- "level1_keywords": 2-4 useful English keywords/phrases separated by " / " (so they can try forming the sentence themselves).',
          '- "level2_starter": a short English sentence starter ending with "..." (e.g. "If I get home late, I can...") matching their previous context.',
          '- "level3_easy": one complete, natural, easy-to-speak English sentence (Band 6-6.5 level) conveying their exact meaning.',
          '- "level3_native": one concise, more idiomatic spoken alternative (Band 7+ level).'
        ].filter(Boolean).join('\n\n')
      }];
      if (blob) {
        const base64 = await blobToBase64(blob);
        parts.push({ inlineData: { mimeType, data: base64 } });
      }
      const res = await callGemini({
        systemInstruction: 'You are a bilingual Chinese-English IELTS speaking coach. Give practical spoken English, never stiff written essay phrasing.',
        parts,
        temperature: 0.3
      });

      state.currentHelp = res;
      state.currentHelpLevel = 1;
      state.helpCountInRound += 1;
      state.helpLevelSumInRound += 1;
      renderHelpLevels();
      el('help-status').textContent = '已生成第 1 级关键词，先试试自己连成句；接不上再点下面展开。';
      el('save-phrase-btn').disabled = false;
      el('save-phrase-btn').textContent = '存为待复测表达';
      setBusy(false, null);
    } catch (err) {
      el('help-status').textContent = err.message || '求助请求失败，请重试。';
      setBusy(false, null);
    }
  }

  async function handleHelpAudio(blob, mimeType) {
    await requestChineseHelp({ blob, mimeType });
  }

  function mergeProfileUpdates(data, review) {
    const facts = data.profile.facts || [];
    const incomingFacts = Array.isArray(review.new_facts) ? review.new_facts : [];
    for (const raw of incomingFacts) {
      const clean = String(raw || '').trim();
      if (!clean) continue;
      if (!facts.some(f => f === clean || f.includes(clean) || clean.includes(f))) {
        facts.push(clean);
      }
    }
    data.profile.facts = facts.slice(-MAX_FACTS);

    const patternCounts = {};
    const patternsList = Array.isArray(review.error_patterns)
      ? review.error_patterns
      : (review.error_pattern ? [review.error_pattern] : []);
    const stored = data.profile.errorPatterns || [];

    for (const ep of patternsList) {
      if (!ep || (!ep.label && !ep.key)) continue;
      const key = String(ep.key || ep.label).trim().toLowerCase();
      const label = String(ep.label || ep.key).trim();
      const example = String(ep.example || '').trim();
      const existing = stored.find(p => p.key === key || p.label === label);
      if (existing) {
        existing.count = (Number(existing.count) || 1) + 1;
        existing.lastSeen = Date.now();
        if (example) existing.example = example;
        patternCounts[key] = existing.count;
      } else {
        stored.push({ key, label, example, count: 1, lastSeen: Date.now() });
        patternCounts[key] = 1;
      }
    }
    stored.sort((a, b) => (b.count - a.count) || (b.lastSeen - a.lastSeen));
    data.profile.errorPatterns = stored.slice(0, MAX_PATTERNS);
    return patternCounts;
  }

  async function finishRoundAndReview() {
    const candidateTurns = state.turns.filter(t => t.role === 'candidate');
    if (!candidateTurns.length) return;
    setBusy(true, '正在生成本轮完整复盘、多处改动清单与提升训练…');
    try {
      const data = loadData();
      let candSeq = 0;
      const dialogue = state.turns
        .map(t => {
          if (t.role === 'examiner') return `[Examiner] ${t.text}`;
          candSeq += 1;
          return `[Candidate Answer #${candSeq}, ${t.durationSec.toFixed(1)}s] ${t.transcript}`;
        })
        .join('\n');

      const existingFacts = (data.profile.facts || []).join('；');
      const existingPatterns = (data.profile.errorPatterns || [])
        .map(p => `${p.key}: ${p.label}`)
        .join(' | ');

      const prompt = [
        `IELTS Speaking Practice (${state.part.toUpperCase()} - ${state.topic ? state.topic.title : 'Retest'})`,
        `Dialogue:\n${dialogue}`,
        existingFacts ? `Already known personal facts (do NOT repeat these in new_facts): ${existingFacts}` : '',
        existingPatterns ? `Existing error pattern keys (reuse a matching key if the same mistake category happens again): ${existingPatterns}` : '',
        'Return ONLY a JSON object for structured end-of-round recap & targeted drills (NO numeric band scores):',
        '- "round_summary": 1-2 sentences in Chinese summarizing overall performance in this round.',
        '- "strength": 1 specific good thing the candidate already did well (based on verbatim evidence).',
        '- "answered_directly": {"ok": boolean, "note": concise Chinese check of whether every answer directly addressed the examiner question instead of drifting off-topic}.',
        '- "clarity_summary": brief Chinese note on speech clarity based objectively on [unclear] markers or hesitations.',
        `- "improvements": array of 2 to 4 concrete, high-value improvements covering different answers from this round (currently ${candidateTurns.length} candidate answers). Each item MUST be an object:`,
        '  {"turn_index": integer (1-based candidate answer number), "category": short Chinese tag like "语法搭配" / "正面审题" / "地道词汇" / "细节精简", "pattern_key": short snake_case key matching error_patterns if applicable, "original_excerpt": exact verbatim quote from that answer, "issue_reason": 1-2 concise Chinese sentences explaining the issue, "improved_sentence": natural Band 6.5 spoken sentence they can easily say aloud, "native_upgrade": optional Band 7.5 more idiomatic alternative, "zh_meaning": concise Chinese meaning of the improved expression}.',
        '- "error_patterns": array of 1 to 3 distinct error patterns observed in this round: {"key": snake_case key, "label": concise Chinese label, "example": short verbatim excerpt}.',
        '- "new_facts": array of 0-2 very short Chinese personal facts about the candidate worth remembering (empty [] if nothing new).',
        '- "retest_questions": array of 2 fresh IELTS speaking questions on related angles so the candidate can test speaking independently without hints.'
      ].filter(Boolean).join('\n\n');

      const review = await callGemini({
        systemInstruction: 'You are a meticulous, encouraging IELTS speaking coach. Give thorough multi-point diagnostics organized cleanly item by item so the student can inspect one change at a time and drill each improvement aloud. Never invent errors absent from verbatim transcripts.',
        parts: [{ text: prompt }],
        temperature: 0.35
      });

      const patternCounts = mergeProfileUpdates(data, review);
      review._patternCounts = patternCounts;
      if (!Array.isArray(review.improvements) || !review.improvements.length) {
        review.improvements = [{
          turn_index: 1,
          category: '核心优化',
          original_excerpt: candidateTurns[0].transcript,
          issue_reason: review.clarity_summary || '可以把句子结构说得更紧扣问题、更精简自然。',
          improved_sentence: 'Actually, I usually eat near my dorm because it saves me a lot of time.',
          native_upgrade: '',
          zh_meaning: '表达习惯与原因'
        }];
      }
      state.reviewData = review;
      state.impIndex = 0;
      state.drillStates = {};
      renderReviewSection(review, candidateTurns);

      if (!state.roundSaved) {
        const totalDur = candidateTurns.reduce((acc, t) => acc + t.durationSec, 0);
        const totalUnclear = candidateTurns.reduce((acc, t) => acc + (t.unclearCount || 0), 0);
        data.stats.rounds += 1;
        data.stats.answers += candidateTurns.length;
        data.stats.durationSec += totalDur;
        data.stats.helpCalls += state.helpCountInRound;
        data.stats.helpLevelSum += state.helpLevelSumInRound;
        data.stats.unclearCount += totalUnclear;

        data.sessions.unshift({
          id: `ses_${Date.now()}`,
          createdAt: Date.now(),
          part: state.part,
          topicTitle: state.topic ? state.topic.title : '脱稿复测',
          turns: state.turns.map(t => ({
            role: t.role,
            text: t.text || '',
            transcript: t.transcript || '',
            durationSec: t.durationSec || 0,
            unclearCount: t.unclearCount || 0,
            audioKey: t.audioKey || ''
          })),
          review
        });
        data.sessions = data.sessions.slice(0, MAX_SESSIONS);
        state.roundSaved = true;
      }

      saveData(data);
      pruneAudioBlobs();
      renderMemoryHub();

      setBusy(false, '复盘已生成！按上面三步「复盘 → 重说提升 → 脱稿复测」走完本轮。');
    } catch (err) {
      setBusy(false, err.message || '生成复盘失败，请重试。');
    }
  }

  function switchReviewStep(step) {
    state.activeStep = step;
    for (const name of ['recap', 'drill', 'retest']) {
      const active = name === step;
      el(`step-${name}`).hidden = !active;
      const btn = el(`step-${name}-btn`);
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    }
  }

  function renderReviewSection(review, candidateTurns = []) {
    // Step 1: Recap summary + paged improvements
    const summaryEl = el('recap-summary');
    summaryEl.replaceChildren();

    const makeBlock = (title, contentText, tone = '') => {
      const div = document.createElement('div');
      div.className = 'review-item' + (tone ? ' ' + tone : '');
      const strong = document.createElement('strong');
      strong.textContent = title;
      const p = document.createElement('p');
      p.textContent = contentText || '—';
      div.append(strong, p);
      return div;
    };

    const totalDur = candidateTurns.reduce((s, t) => s + t.durationSec, 0);
    const avgDur = candidateTurns.length ? (totalDur / candidateTurns.length).toFixed(1) : '0';
    const directOk = review.answered_directly?.ok !== false;
    const directText = review.answered_directly?.note || (directOk ? '已正面回应问题。' : '部分回答偏离了问题的核心焦点。');

    summaryEl.append(
      makeBlock(`本轮总评（${candidateTurns.length} 答 · 平均 ${avgDur}s/答）`,
        `${review.round_summary || ''}${review.strength ? `\n亮点：${review.strength}` : ''}`, 'highlight'),
      makeBlock(directOk ? '是否正面回答问题：是' : '是否正面回答问题：有偏题', directText, directOk ? 'ok-box' : 'warn-box'),
      makeBlock('客观可懂度检查', review.clarity_summary)
    );

    renderImprovementPager();
    renderDrillList();
    renderRetestList();

    switchReviewStep('recap');
    el('review-card').hidden = false;
    el('review-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function renderImprovementPager() {
    const imps = state.reviewData?.improvements || [];
    if (!imps.length) {
      el('improvement-pager').hidden = true;
      return;
    }
    el('improvement-pager').hidden = false;
    const idx = Math.max(0, Math.min(state.impIndex, imps.length - 1));
    state.impIndex = idx;
    const item = imps[idx];

    el('imp-counter').textContent = `${idx + 1} / ${imps.length}`;
    el('imp-prev-btn').disabled = idx === 0;
    el('imp-next-btn').disabled = idx === imps.length - 1;

    const card = el('imp-card');
    card.className = 'imp-detail';
    card.replaceChildren();

    const head = document.createElement('div');
    head.className = 'row space-between';
    const leftBadge = document.createElement('span');
    leftBadge.className = 'badge accent';
    leftBadge.textContent = `第 ${item.turn_index || 1} 答 · ${item.category || '改进点'}`;
    head.appendChild(leftBadge);

    const pKey = String(item.pattern_key || '').trim().toLowerCase();
    const repeatCount = pKey && state.reviewData?._patternCounts?.[pKey];
    if (repeatCount > 1) {
      const warnBadge = document.createElement('span');
      warnBadge.className = 'badge warn-badge';
      warnBadge.textContent = `同类错因已累计 ${repeatCount} 次`;
      head.appendChild(warnBadge);
    }

    const quote = document.createElement('p');
    quote.className = 'imp-quote';
    quote.textContent = `原话：${item.original_excerpt || '（见上方转写）'}`;

    const reason = document.createElement('p');
    reason.style.margin = '0';
    reason.textContent = `为什么改：${item.issue_reason || ''}`;

    const betterRow = document.createElement('div');
    betterRow.className = 'row space-between';
    const better = document.createElement('p');
    better.className = 'imp-better';
    better.style.flex = '1 1 240px';
    better.textContent = `顺口改法：${item.improved_sentence || ''}`;
    const speakBtn = document.createElement('button');
    speakBtn.type = 'button';
    speakBtn.textContent = '朗读示范';
    speakBtn.addEventListener('click', () => speakEnglish(item.improved_sentence, true));
    betterRow.append(better, speakBtn);

    card.append(head, quote, reason, betterRow);

    if (item.native_upgrade) {
      const upRow = document.createElement('div');
      upRow.className = 'row space-between';
      const upTxt = document.createElement('p');
      upTxt.className = 'sub';
      upTxt.style.margin = '0';
      upTxt.style.flex = '1 1 240px';
      upTxt.textContent = `地道升级：${item.native_upgrade}`;
      const upBtn = document.createElement('button');
      upBtn.type = 'button';
      upBtn.textContent = '朗读升级版';
      upBtn.addEventListener('click', () => speakEnglish(item.native_upgrade, true));
      upRow.append(upTxt, upBtn);
      card.appendChild(upRow);
    }

    const saveBtn = el('imp-save-btn');
    saveBtn.disabled = Boolean(item._saved);
    saveBtn.textContent = item._saved ? '已存入待复测表达' : '存为待复测表达';
  }

  function updateDrillProgressLabel() {
    const imps = state.reviewData?.improvements || [];
    const passed = imps.filter((_, i) => state.drillStates[i]?.passed).length;
    el('drill-progress').textContent = `本轮提升进度：已完成 ${passed} / ${imps.length} 处重说打卡`;
    el('step-drill-btn').textContent = `2. 针对性提升 (${passed}/${imps.length})`;
  }

  function renderDrillList() {
    const imps = state.reviewData?.improvements || [];
    const list = el('drill-list');
    list.replaceChildren();

    imps.forEach((item, idx) => {
      const dState = state.drillStates[idx] || {};
      const card = document.createElement('div');
      card.className = 'drill-card' + (dState.passed ? ' passed' : '');

      const head = document.createElement('div');
      head.className = 'row space-between';
      const title = document.createElement('strong');
      title.textContent = `提升 ${idx + 1}（第 ${item.turn_index || 1} 答 · ${item.category || '表达改进'}）`;
      const badge = document.createElement('span');
      badge.className = dState.passed ? 'badge ok' : 'badge';
      badge.textContent = dState.passed ? '已过关 ✓' : '待重说';
      head.append(title, badge);

      const targetP = document.createElement('p');
      targetP.className = 'imp-better';
      targetP.textContent = `目标改法：${item.improved_sentence || ''}`;

      const btns = document.createElement('div');
      btns.className = 'row';
      const speakBtn = document.createElement('button');
      speakBtn.type = 'button';
      speakBtn.textContent = '先听示范';
      speakBtn.addEventListener('click', () => speakEnglish(item.improved_sentence, true));

      const recBtn = document.createElement('button');
      recBtn.type = 'button';
      recBtn.className = 'primary';
      recBtn.dataset.drillRec = String(idx);
      recBtn.textContent = dState.passed ? '再录一次' : '重说这处';
      recBtn.addEventListener('click', () => {
        if (state.recorder && state.activeMode === 'drill') stopRecording(false);
        else startRecording('drill', idx);
      });
      btns.append(speakBtn, recBtn);

      const status = document.createElement('p');
      status.className = 'sub';
      status.dataset.drillStatus = String(idx);
      status.textContent = dState.feedback
        ? `${dState.feedback}${dState.transcript ? `（转写：${dState.transcript}）` : ''}`
        : `对应原话：${item.original_excerpt || ''}`;

      card.append(head, targetP, btns, status);

      if (dState.audioUrl) {
        const audio = document.createElement('audio');
        audio.controls = true;
        audio.src = dState.audioUrl;
        card.appendChild(audio);
      }

      list.appendChild(card);
    });

    updateDrillProgressLabel();
  }

  async function handleDrillAudio(blob, mimeType, durationSec, drillIdx) {
    const imps = state.reviewData?.improvements || [];
    const target = imps[drillIdx];
    if (!target) return;

    const url = URL.createObjectURL(blob);
    state.objectUrls.push(url);
    const statusEl = document.querySelector(`[data-drill-status="${drillIdx}"]`);
    if (statusEl) statusEl.textContent = `已录 ${durationSec.toFixed(1)} 秒，正在由考官核对是否改正…`;

    try {
      const base64 = await blobToBase64(blob);
      const prompt = [
        `Target improvement category: ${target.category}`,
        `Original error excerpt: ${target.original_excerpt}`,
        `Target improved sentence: ${target.improved_sentence}`,
        target.native_upgrade ? `Alternative upgrade: ${target.native_upgrade}` : '',
        'Listen to the candidate’s retry recording and return ONLY a JSON object:',
        '- "transcript": STRICTLY VERBATIM transcription of their retry audio (preserve mistakes and [unclear] if any).',
        '- "passed": boolean — true if they successfully fixed the target issue or conveyed the improved meaning clearly without repeating the old error (exact wording match is NOT required, natural paraphrase is fine).',
        '- "feedback": 1 short encouraging Chinese sentence telling them either what they nailed, or specifically what still needs one quick tweak.'
      ].filter(Boolean).join('\n\n');

      const res = await callGemini({
        systemInstruction: 'Strict verbatim transcriber and encouraging IELTS speaking drill coach.',
        parts: [
          { text: prompt },
          { inlineData: { mimeType, data: base64 } }
        ],
        temperature: 0.2
      });

      state.drillStates[drillIdx] = {
        audioUrl: url,
        transcript: String(res.transcript || '').trim(),
        passed: Boolean(res.passed),
        feedback: String(res.feedback || '').trim()
      };
      renderDrillList();
    } catch (err) {
      state.drillStates[drillIdx] = {
        audioUrl: url,
        transcript: '',
        passed: false,
        feedback: `录音已保存可回放（核对失败：${err.message}）`
      };
      renderDrillList();
    }
  }

  function renderRetestList() {
    const qs = Array.isArray(state.reviewData?.retest_questions) && state.reviewData.retest_questions.length
      ? state.reviewData.retest_questions
      : (state.reviewData?.retest_question ? [state.reviewData.retest_question] : []);
    const list = el('retest-list');
    list.replaceChildren();

    if (!qs.length) {
      const empty = document.createElement('p');
      empty.className = 'sub';
      empty.textContent = '暂无推荐复测题，可直接点击右上角「再练一轮新题」。';
      list.appendChild(empty);
      return;
    }

    qs.forEach((q, idx) => {
      const card = document.createElement('div');
      card.className = 'retest-card';
      const title = document.createElement('strong');
      title.textContent = `复测题 ${idx + 1}`;
      const p = document.createElement('p');
      p.className = 'question-text';
      p.textContent = q;

      const row = document.createElement('div');
      row.className = 'row';
      const speakBtn = document.createElement('button');
      speakBtn.type = 'button';
      speakBtn.textContent = '朗读题目';
      speakBtn.addEventListener('click', () => speakEnglish(q, true));

      const goBtn = document.createElement('button');
      goBtn.type = 'button';
      goBtn.className = 'primary';
      goBtn.textContent = '直接用这题开练';
      goBtn.addEventListener('click', () => {
        unlockSpeech();
        resetRound({ part: state.part, topic: state.topic, customQuestion: q });
      });
      row.append(speakBtn, goBtn);
      card.append(title, p, row);
      list.appendChild(card);
    });
  }

  function switchTab(tabName) {
    state.activeTab = tabName;
    const tabs = ['phrases', 'profile', 'history'];
    for (const name of tabs) {
      const active = name === tabName;
      el(`tab-${name}`).hidden = !active;
      const btn = el(`tab-${name}-btn`);
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    }
  }

  function makeMetric(value, label) {
    const div = document.createElement('div');
    div.className = 'metric';
    const strong = document.createElement('strong');
    strong.textContent = value;
    const span = document.createElement('span');
    span.textContent = label;
    div.append(strong, span);
    return div;
  }

  function renderMemoryHub() {
    const data = loadData();
    const s = data.stats;
    const avgSec = s.answers ? (s.durationSec / s.answers).toFixed(1) + 's' : '—';
    const avgHelpLvl = s.helpCalls ? (s.helpLevelSum / s.helpCalls).toFixed(1) + ' 级' : '—';
    const indepCount = data.phrases.filter(p => p.status === 'independent').length;
    const indepRate = data.phrases.length ? Math.round((indepCount / data.phrases.length) * 100) + '%' : '—';

    el('metrics-grid').replaceChildren(
      makeMetric(String(s.rounds), '累计练习轮次'),
      makeMetric(avgSec, '平均每答时长'),
      makeMetric(avgHelpLvl, '平均求助级别'),
      makeMetric(indepRate, `独立说出 (${indepCount}/${data.phrases.length})`)
    );

    el('queue-count').textContent = `${data.phrases.length} 条表达 · ${data.sessions.length} 轮记录`;
    renderPhrasesTab(data);
    renderProfileTab(data);
    renderHistoryTab(data);
  }

  function renderPhrasesTab(data) {
    const listEl = el('phrase-list');
    if (!data.phrases.length) {
      const empty = document.createElement('p');
      empty.className = 'sub';
      empty.textContent = '还没有保存过待复测表达。可以在「用中文求助」或「本次复盘」里把想练的表达一键存进来。';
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
      title.textContent = item.zh || '未命名中文意思';
      const badge = document.createElement('span');
      badge.className = item.status === 'independent' ? 'badge ok' : 'badge accent';
      badge.textContent = item.status === 'independent' ? '已独立说出' : `待巩固（${item.helpLevelUsed || 1} 级）`;
      head.append(title, badge);

      const meta = document.createElement('p');
      meta.className = 'sub';
      meta.textContent = `话题：${item.topicTitle || '口语练习'}`;

      const answerBox = document.createElement('div');
      answerBox.className = 'top-gap-sm';
      answerBox.hidden = true;
      answerBox.textContent = [
        item.keywords ? `关键词：${item.keywords}` : '',
        item.easySentence ? `顺口句：${item.easySentence}` : '',
        item.nativeUpgrade ? `地道版：${item.nativeUpgrade}` : ''
      ].filter(Boolean).join('\n');
      answerBox.style.whiteSpace = 'pre-line';

      const actions = document.createElement('div');
      actions.className = 'row';
      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.textContent = '看英文提示';
      toggleBtn.addEventListener('click', () => {
        answerBox.hidden = !answerBox.hidden;
        toggleBtn.textContent = answerBox.hidden ? '看英文提示' : '收起英文';
      });

      const speakBtn = document.createElement('button');
      speakBtn.type = 'button';
      speakBtn.textContent = '朗读';
      speakBtn.addEventListener('click', () => speakEnglish(item.easySentence || item.keywords, true));

      const masterBtn = document.createElement('button');
      masterBtn.type = 'button';
      masterBtn.textContent = item.status === 'independent' ? '改回待巩固' : '我能独立说出了';
      masterBtn.addEventListener('click', () => {
        const d = loadData();
        const target = d.phrases[realIdx];
        if (target) {
          target.status = target.status === 'independent' ? 'guided' : 'independent';
          saveData(d);
          renderMemoryHub();
        }
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.textContent = '删除';
      delBtn.addEventListener('click', () => {
        const d = loadData();
        d.phrases.splice(realIdx, 1);
        saveData(d);
        renderMemoryHub();
      });

      actions.append(toggleBtn, speakBtn, masterBtn, delBtn);
      card.append(head, meta, answerBox, actions);
      return card;
    });
    listEl.replaceChildren(...cards);
  }

  function renderProfileTab(data) {
    const panel = el('profile-panel');
    panel.replaceChildren();

    const factsBlock = document.createElement('div');
    factsBlock.className = 'profile-block';
    const factsTitle = document.createElement('strong');
    factsTitle.textContent = '考官已记住的个人背景（避免重复盘问，最多 12 条）';
    factsBlock.appendChild(factsTitle);

    const facts = data.profile?.facts || [];
    if (facts.length) {
      const chips = document.createElement('div');
      chips.className = 'chip-list';
      facts.forEach((fact, idx) => {
        const chip = document.createElement('span');
        chip.className = 'fact-chip';
        const txt = document.createElement('span');
        txt.textContent = fact;
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.title = '删除这条背景';
        rm.textContent = '×';
        rm.addEventListener('click', () => {
          const d = loadData();
          d.profile.facts.splice(idx, 1);
          saveData(d);
          renderMemoryHub();
        });
        chip.append(txt, rm);
        chips.appendChild(chip);
      });
      factsBlock.appendChild(chips);
    } else {
      const empty = document.createElement('p');
      empty.className = 'sub';
      empty.textContent = '每轮结束复盘后会自动提炼你的个人背景，也可以手动补一条。';
      factsBlock.appendChild(empty);
    }

    const addRow = document.createElement('div');
    addRow.className = 'row top-gap-sm';
    const factInput = document.createElement('input');
    factInput.type = 'text';
    factInput.placeholder = '手动记一条背景，例如：住宿舍没有厨具、喜欢安徽面';
    factInput.style.flex = '1 1 220px';
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.textContent = '添加';
    addBtn.addEventListener('click', () => {
      const val = factInput.value.trim();
      if (!val) return;
      const d = loadData();
      if (!d.profile.facts.includes(val)) {
        d.profile.facts.push(val);
        d.profile.facts = d.profile.facts.slice(-MAX_FACTS);
        saveData(d);
      }
      renderMemoryHub();
    });
    addRow.append(factInput, addBtn);
    factsBlock.appendChild(addRow);

    const errBlock = document.createElement('div');
    errBlock.className = 'profile-block';
    const errTitle = document.createElement('strong');
    errTitle.textContent = '高频错因累计';
    errBlock.appendChild(errTitle);

    const patterns = data.profile?.errorPatterns || [];
    if (!patterns.length) {
      const emptyErr = document.createElement('p');
      emptyErr.className = 'sub';
      emptyErr.textContent = '每轮点击「结束本轮并复盘」后，会在这里累计你反复出现的语法/搭配习惯。';
      errBlock.appendChild(emptyErr);
    } else {
      patterns.forEach((p, idx) => {
        const row = document.createElement('div');
        row.className = 'error-row';
        const left = document.createElement('div');
        const label = document.createElement('strong');
        label.textContent = p.label;
        const ex = document.createElement('p');
        ex.className = 'sub';
        ex.textContent = p.example ? `例句：${p.example}` : '';
        left.append(label, ex);

        const right = document.createElement('div');
        right.className = 'row';
        const countBadge = document.createElement('span');
        countBadge.className = p.count >= 2 ? 'badge warn-badge' : 'badge';
        countBadge.textContent = `${p.count} 次`;
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.textContent = '清除';
        delBtn.addEventListener('click', () => {
          const d = loadData();
          d.profile.errorPatterns.splice(idx, 1);
          saveData(d);
          renderMemoryHub();
        });
        right.append(countBadge, delBtn);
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
      empty.textContent = '还没有已结束并复盘的轮次。练完一轮点击「结束本轮并复盘」，逐字稿、改动点和原音就会留在这里（刷新不丢失）。';
      listEl.replaceChildren(empty);
      return;
    }

    const cards = data.sessions.map(session => {
      const details = document.createElement('details');
      details.className = 'history-card';

      const summary = document.createElement('summary');
      summary.className = 'panel-summary';
      const left = document.createElement('span');
      left.textContent = `${formatDateTime(session.createdAt)} · ${session.part.toUpperCase()} · ${session.topicTitle}`;
      const right = document.createElement('span');
      right.className = 'badge';
      const candTurns = (session.turns || []).filter(t => t.role === 'candidate');
      right.textContent = `${candTurns.length} 答`;
      summary.append(left, right);
      details.appendChild(summary);

      const container = document.createElement('div');
      container.className = 'history-turns';

      const imps = session.review?.improvements || [];
      if (imps.length) {
        const revBox = document.createElement('div');
        revBox.className = 'history-turn';
        revBox.style.whiteSpace = 'pre-line';
        revBox.textContent = imps
          .map((it, i) => `${i + 1}. [${it.category}] ${it.original_excerpt} → ${it.improved_sentence}`)
          .join('\n');
        container.appendChild(revBox);
      }

      let loadedAudio = false;
      for (const turn of session.turns || []) {
        const item = document.createElement('div');
        item.className = 'history-turn';
        if (turn.role === 'examiner') {
          item.textContent = `考官：${turn.text}`;
        } else {
          const txt = document.createElement('div');
          txt.textContent = `回答（${(turn.durationSec || 0).toFixed(1)}s）：${turn.transcript || ''}`;
          item.appendChild(txt);
          if (turn.audioKey) {
            const audioSlot = document.createElement('div');
            audioSlot.dataset.audioKey = turn.audioKey;
            item.appendChild(audioSlot);
          }
        }
        container.appendChild(item);
      }

      details.addEventListener('toggle', async () => {
        if (!details.open || loadedAudio) return;
        loadedAudio = true;
        const slots = details.querySelectorAll('[data-audio-key]');
        for (const slot of slots) {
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
            const expired = document.createElement('p');
            expired.className = 'sub';
            expired.textContent = '（原音已超过本地 7 天/30 条缓存上限清理，逐字稿已保留）';
            slot.replaceChildren(expired);
          }
        }
      });

      details.appendChild(container);
      return details;
    });

    listEl.replaceChildren(...cards);
  }

  function exportWeeklyMarkdown() {
    const data = loadData();
    const s = data.stats;
    const avgSec = s.answers ? (s.durationSec / s.answers).toFixed(1) + 's' : '—';
    const avgHelp = s.helpCalls ? (s.helpLevelSum / s.helpCalls).toFixed(1) : '—';
    const today = new Date().toISOString().slice(0, 10);

    const lines = [
      `# 雅思口语训练记录导出（${today}）`,
      '',
      '## 一、客观统计指标',
      `- 累计完成轮次：${s.rounds}`,
      `- 累计回答次数：${s.answers}`,
      `- 平均每答时长：${avgSec}`,
      `- 累计中文求助：${s.helpCalls} 次（平均求助级别：${avgHelp}）`,
      `- 累计听不清标记：${s.unclearCount} 处`,
      '',
      '## 二、学习者画像',
      '### 个人背景事实',
      ...(data.profile.facts.length ? data.profile.facts.map(f => `- ${f}`) : ['- （暂无）']),
      '',
      '### 高频错因累计',
      ...(data.profile.errorPatterns.length
        ? data.profile.errorPatterns.map(p => `- **${p.label}**（累计 ${p.count} 次）｜例句：\`${p.example || ''}\``)
        : ['- （暂无）']),
      '',
      '## 三、待复测表达队列',
      ...(data.phrases.length
        ? data.phrases.map(p => `- [${p.status === 'independent' ? 'x' : ' '}] ${p.zh} → \`${p.easySentence || p.keywords}\`${p.nativeUpgrade ? `（升级：\`${p.nativeUpgrade}\`）` : ''}（${p.topicTitle || ''}）`)
        : ['- （暂无）']),
      '',
      '## 四、最近练习轮次（含逐字稿与多处复盘）'
    ];

    for (const ses of data.sessions) {
      lines.push('', `### ${formatDateTime(ses.createdAt)} · ${ses.part.toUpperCase()} · ${ses.topicTitle}`);
      for (const t of ses.turns || []) {
        if (t.role === 'examiner') lines.push(`- **考官**：${t.text}`);
        else lines.push(`- **考生（${(t.durationSec || 0).toFixed(1)}s）**：${t.transcript}`);
      }
      if (ses.review) {
        lines.push(`- **是否正面回答**：${ses.review.answered_directly?.ok === false ? '有偏题' : '是'}（${ses.review.answered_directly?.note || ''}）`);
        for (const it of ses.review.improvements || []) {
          lines.push(`- **改法（第 ${it.turn_index || 1} 答 · ${it.category || ''}）**：\`${it.original_excerpt || ''}\` → \`${it.improved_sentence || ''}\``);
        }
      }
    }

    const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `ielts-speaking-${today}.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // Event bindings
  el('save-key-btn').addEventListener('click', () => {
    const val = el('api-key').value.trim();
    if (!val) {
      el('key-status').textContent = '请先粘贴有效 API Key。';
      return;
    }
    sessionStorage.setItem(KEY_STORAGE, val);
    sessionStorage.setItem(MODEL_STORAGE, el('model-select').value);
    refreshKeyUi();
    el('key-status').textContent = 'Key 已保存在当前标签页 sessionStorage。';
  });

  el('clear-key-btn').addEventListener('click', () => {
    sessionStorage.removeItem(KEY_STORAGE);
    refreshKeyUi();
    el('key-status').textContent = '已清除当前标签页保存的 Key。';
  });

  el('test-key-btn').addEventListener('click', async () => {
    const val = el('api-key').value.trim();
    if (val) sessionStorage.setItem(KEY_STORAGE, val);
    sessionStorage.setItem(MODEL_STORAGE, el('model-select').value);
    refreshKeyUi(false);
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
      el('key-status').textContent = res?.ok ? `连接成功（当前模型：${getModel()}）。` : '已收到响应，可开始练习。';
    } catch (err) {
      el('key-status').textContent = err.message;
    } finally {
      btn.disabled = false;
      btn.textContent = '测试连接';
    }
  });

  el('refresh-models-btn').addEventListener('click', async () => {
    const val = el('api-key').value.trim();
    if (val) sessionStorage.setItem(KEY_STORAGE, val);
    const key = getApiKey();
    if (!key) {
      el('key-status').textContent = '请先填写并保存 API Key 再刷新模型列表。';
      return;
    }
    const btn = el('refresh-models-btn');
    btn.disabled = true;
    btn.textContent = '获取中…';
    el('key-status').textContent = '正在获取当前 Key 可用的模型列表…';
    try {
      const res = await fetchWithTimeout(
        'https://generativelanguage.googleapis.com/v1beta/models',
        { headers: { 'x-goog-api-key': key } },
        15000
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error?.message || `HTTP ${res.status}`);
      }
      const list = (data.models || [])
        .filter(m => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
        .map(m => String(m.name || '').replace(/^models\//, ''))
        .filter(name => /gemini/i.test(name) && !/embedding|imagen|veo|tts|live/i.test(name));
      if (!list.length) {
        el('key-status').textContent = '未获取到可用的 Gemini generateContent 模型，请保持默认列表。';
        return;
      }
      const current = getModel();
      const select = el('model-select');
      select.replaceChildren(...list.map(name => new Option(name, name)));
      if (list.includes(current)) select.value = current;
      else if (list.includes('gemini-3.5-flash-lite')) select.value = 'gemini-3.5-flash-lite';
      sessionStorage.setItem(MODEL_STORAGE, select.value);
      el('key-status').textContent = `已刷新，共发现 ${list.length} 个可用模型，当前选中：${select.value}。`;
    } catch (err) {
      el('key-status').textContent = `获取模型列表失败：${err.message}`;
    } finally {
      btn.disabled = false;
      btn.textContent = '刷新模型列表';
    }
  });

  // Topic import events
  el('import-topic-file-btn').addEventListener('click', () => el('topic-file-input').click());
  el('topic-file-input').addEventListener('change', async e => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const count = normalizeImportedTopics(JSON.parse(text));
      el('topic-import-status').textContent = `成功导入 ${count} 组话题（已合并到上方「真题话题」下拉框）。`;
    } catch (err) {
      el('topic-import-status').textContent = `导入失败：${err.message}`;
    } finally {
      e.target.value = '';
    }
  });

  el('import-topic-text-btn').addEventListener('click', () => {
    const txt = el('topic-json-input').value.trim();
    if (!txt) {
      el('topic-import-status').textContent = '请先粘贴 JSON 题库内容。';
      return;
    }
    try {
      const count = normalizeImportedTopics(JSON.parse(txt));
      el('topic-json-input').value = '';
      el('topic-import-status').textContent = `成功导入 ${count} 组话题（已合并到上方「真题话题」下拉框）。`;
    } catch (err) {
      el('topic-import-status').textContent = `导入失败：${err.message}`;
    }
  });

  el('download-template-btn').addEventListener('click', downloadTopicsTemplate);

  el('clear-topics-btn').addEventListener('click', () => {
    if (!confirm('确定清空本机导入的自定义剑雅题库吗？（内置题库仍保留）')) return;
    localStorage.removeItem(CUSTOM_TOPICS_STORAGE);
    updateCustomTopicsBadge();
    populateTopics();
    el('topic-import-status').textContent = '已清空自定义导入题库。';
  });

  el('part-select').addEventListener('change', populateTopics);

  el('start-btn').addEventListener('click', () => {
    unlockSpeech();
    if (!getApiKey()) {
      el('key-panel').open = true;
      el('api-key').focus();
      el('setup-status').textContent = '请先在上方保存 Gemini API Key 再开始。';
      return;
    }
    el('setup-status').textContent = '';
    const part = el('part-select').value;
    const topicId = el('topic-select').value;
    const topic = getMergedTopics(part).find(t => t.id === topicId) || null;
    resetRound({ part, topic });
  });

  el('replay-q-btn').addEventListener('click', () => speakEnglish(state.currentQuestion, true));

  el('next-q-btn').addEventListener('click', () => {
    if (!state.topic || state.part === 'part2') {
      const followUp = state.topic?.followUp || 'What made you choose that topic?';
      setPromptDisplay(followUp);
      appendExaminerTurn(followUp);
      speakEnglish(followUp);
      return;
    }
    const qs = state.topic.questions || [];
    state.questionIndex = (state.questionIndex + 1) % qs.length;
    const q = qs[state.questionIndex];
    setPromptDisplay(q);
    appendExaminerTurn(q);
    speakEnglish(q);
  });

  el('prep-timer-btn').addEventListener('click', () => startP2Timer(60, '准备时间'));
  el('talk-timer-btn').addEventListener('click', () => startP2Timer(120, '陈述时间'));
  el('stop-timer-btn').addEventListener('click', stopP2Timer);

  el('record-btn').addEventListener('click', () => {
    if (state.recorder && state.activeMode === 'answer') stopRecording(false);
    else startRecording('answer');
  });

  el('cancel-rec-btn').addEventListener('click', () => stopRecording(true));

  el('open-help-btn').addEventListener('click', () => {
    el('help-panel').hidden = !el('help-panel').hidden;
    if (!el('help-panel').hidden) el('help-text').focus();
  });

  el('close-help-btn').addEventListener('click', () => {
    el('help-panel').hidden = true;
  });

  el('help-rec-btn').addEventListener('click', () => {
    if (state.recorder && state.activeMode === 'help') stopRecording(false);
    else startRecording('help');
  });

  el('help-send-btn').addEventListener('click', () => {
    const txt = el('help-text').value.trim();
    if (!txt) {
      el('help-status').textContent = '请先输入你想表达的中文，或点击「录一句中文」。';
      return;
    }
    requestChineseHelp({ chineseText: txt });
  });

  el('unlock-l2-btn').addEventListener('click', () => {
    state.currentHelpLevel = 2;
    state.helpLevelSumInRound += 1;
    renderHelpLevels();
  });

  el('unlock-l3-btn').addEventListener('click', () => {
    state.currentHelpLevel = 3;
    state.helpLevelSumInRound += 1;
    renderHelpLevels();
  });

  el('speak-easy-btn').addEventListener('click', () => {
    if (state.currentHelp?.level3_easy) speakEnglish(state.currentHelp.level3_easy, true);
  });

  el('speak-native-btn').addEventListener('click', () => {
    if (state.currentHelp?.level3_native) speakEnglish(state.currentHelp.level3_native, true);
  });

  el('save-phrase-btn').addEventListener('click', () => {
    if (!state.currentHelp) return;
    const data = loadData();
    data.phrases.push({
      zh: state.currentHelp.zh_understood || el('help-text').value.trim() || '中文求助表达',
      keywords: state.currentHelp.level1_keywords || '',
      starter: state.currentHelp.level2_starter || '',
      easySentence: state.currentHelp.level3_easy || '',
      nativeUpgrade: state.currentHelp.level3_native || '',
      topicTitle: state.topic ? state.topic.title : '口语练习',
      helpLevelUsed: state.currentHelpLevel,
      status: 'guided',
      createdAt: Date.now()
    });
    saveData(data);
    renderMemoryHub();
    el('save-phrase-btn').disabled = true;
    el('save-phrase-btn').textContent = '已存入待复测表达';
  });

  el('finish-round-btn').addEventListener('click', finishRoundAndReview);

  // 3-step review card controls
  el('step-recap-btn').addEventListener('click', () => switchReviewStep('recap'));
  el('step-drill-btn').addEventListener('click', () => switchReviewStep('drill'));
  el('step-retest-btn').addEventListener('click', () => switchReviewStep('retest'));
  el('goto-drill-btn').addEventListener('click', () => switchReviewStep('drill'));
  el('goto-retest-btn').addEventListener('click', () => switchReviewStep('retest'));

  el('imp-prev-btn').addEventListener('click', () => {
    state.impIndex = Math.max(0, state.impIndex - 1);
    renderImprovementPager();
  });

  el('imp-next-btn').addEventListener('click', () => {
    const len = state.reviewData?.improvements?.length || 1;
    state.impIndex = Math.min(len - 1, state.impIndex + 1);
    renderImprovementPager();
  });

  el('imp-save-btn').addEventListener('click', () => {
    const item = state.reviewData?.improvements?.[state.impIndex];
    if (!item || item._saved) return;
    const data = loadData();
    data.phrases.push({
      zh: item.zh_meaning || `${item.category || '改进表达'}（第 ${item.turn_index || 1} 答）`,
      keywords: item.original_excerpt || '',
      starter: '',
      easySentence: item.improved_sentence || '',
      nativeUpgrade: item.native_upgrade || '',
      topicTitle: state.topic ? state.topic.title : '口语练习',
      helpLevelUsed: 1,
      status: 'guided',
      createdAt: Date.now()
    });
    item._saved = true;
    saveData(data);
    renderMemoryHub();
    renderImprovementPager();
  });

  el('new-round-btn').addEventListener('click', () => {
    unlockSpeech();
    el('start-btn').click();
  });

  el('tab-phrases-btn').addEventListener('click', () => switchTab('phrases'));
  el('tab-profile-btn').addEventListener('click', () => switchTab('profile'));
  el('tab-history-btn').addEventListener('click', () => switchTab('history'));
  el('export-md-btn').addEventListener('click', exportWeeklyMarkdown);

  el('clear-stats-btn').addEventListener('click', async () => {
    if (!confirm('确定要清空本机浏览器保存的表达、学习画像、练习记录和录音缓存吗？')) return;
    localStorage.removeItem(DATA_STORAGE);
    await clearAllAudioBlobs();
    renderMemoryHub();
  });

  if ('speechSynthesis' in window && typeof window.speechSynthesis.addEventListener === 'function') {
    window.speechSynthesis.addEventListener('voiceschanged', () => {});
  }

  refreshKeyUi();
  updateCustomTopicsBadge();
  populateTopics();
  renderMemoryHub();
})();
