/* ==========================================================================
   Apps by SR · Video Lens — Client Controller (Async Job Engine v2)
   Zero-timeout architecture for iOS Safari: starts background jobs on Render
   (<50ms) and polls real-time stages every 1.2s using Gemini 3.6 Flash.
   ========================================================================== */

(function () {
  'use strict';

  const API_BASE = 'https://apps-video-lens-api.onrender.com';
  const DEFAULT_MODEL = 'gemini-3.6-flash';
  const HISTORY_KEY = 'vlens_history_v1';
  const MAX_FILE_MB = 100;

  const esc = window.APPS.escapeHtml;
  const toast = window.APPS.toast;
  const haptic = window.APPS.haptic;

  // -------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------
  const state = {
    sourceTab: 'link',
    mode: 'summary',
    selectedFile: null,
    selectedFileUrl: null,
    abortController: null,
    currentReport: null,
    history: loadHistory(),
  };

  // -------------------------------------------------------------------------
  // DOM Elements
  // -------------------------------------------------------------------------
  const el = {
    segControl: document.getElementById('segControl'),
    tabLink: document.getElementById('tabLink'),
    tabFile: document.getElementById('tabFile'),
    panelLink: document.getElementById('panelLink'),
    panelFile: document.getElementById('panelFile'),

    videoUrlInput: document.getElementById('videoUrlInput'),
    clearUrlBtn: document.getElementById('clearUrlBtn'),
    pasteUrlBtn: document.getElementById('pasteUrlBtn'),
    platformPill: document.getElementById('platformPill'),
    platformHint: document.getElementById('platformHint'),

    dropzone: document.getElementById('dropzone'),
    videoFileInput: document.getElementById('videoFileInput'),
    filePreviewBox: document.getElementById('filePreviewBox'),
    filePreviewVideo: document.getElementById('filePreviewVideo'),
    filePreviewName: document.getElementById('filePreviewName'),
    filePreviewSize: document.getElementById('filePreviewSize'),
    removeFileBtn: document.getElementById('removeFileBtn'),

    modeCards: Array.from(document.querySelectorAll('.mode-card')),
    customQuestionInput: document.getElementById('customQuestionInput'),
    quickPromptChips: document.getElementById('quickPromptChips'),
    analyzeBtn: document.getElementById('analyzeBtn'),

    progressCard: document.getElementById('progressCard'),
    progressText: document.getElementById('progressText'),
    progressSub: document.getElementById('progressSub'),
    pSteps: [
      document.getElementById('pStep1'),
      document.getElementById('pStep2'),
      document.getElementById('pStep3'),
    ],
    cancelBtn: document.getElementById('cancelBtn'),

    errorCard: document.getElementById('errorCard'),
    errorText: document.getElementById('errorText'),

    resultCard: document.getElementById('resultCard'),
    resultThumb: document.getElementById('resultThumb'),
    resultPlatform: document.getElementById('resultPlatform'),
    resultModeBadge: document.getElementById('resultModeBadge'),
    resultTitle: document.getElementById('resultTitle'),
    resultSub: document.getElementById('resultSub'),
    reportBody: document.getElementById('reportBody'),
    copyReportBtn: document.getElementById('copyReportBtn'),
    shareReportBtn: document.getElementById('shareReportBtn'),
    newAnalysisBtn: document.getElementById('newAnalysisBtn'),

    followupBox: document.getElementById('followupBox'),
    followupLog: document.getElementById('followupLog'),
    followupChips: document.getElementById('followupChips'),
    followupForm: document.getElementById('followupForm'),
    followupInput: document.getElementById('followupInput'),
    followupSendBtn: document.getElementById('followupSendBtn'),

    historySection: document.getElementById('historySection'),
    historyList: document.getElementById('historyList'),
    clearHistoryBtn: document.getElementById('clearHistoryBtn'),
  };

  // -------------------------------------------------------------------------
  // Storage & Silent Server Wake-Up
  // -------------------------------------------------------------------------
  function loadHistory() {
    try {
      const list = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');
      return Array.isArray(list) ? list : [];
    } catch (_) {
      return [];
    }
  }

  function saveHistory(list) {
    state.history = list.slice(0, 15);
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(state.history));
    } catch (_) {
      /* ignore quota errors */
    }
    renderHistory();
  }

  function warmUpServer() {
    fetch(`${API_BASE}/health`, { method: 'GET', cache: 'no-store' }).catch(() => {});
  }

  function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      const id = setTimeout(resolve, ms);
      if (signal) {
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(id);
            reject(new DOMException('Aborted', 'AbortError'));
          },
          { once: true }
        );
      }
    });
  }

  async function fetchWithColdStartRetry(url, options, onWaking) {
    const maxAttempts = 5;
    let lastError = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const resp = await fetch(url, options);
        if ((resp.status === 502 || resp.status === 503 || resp.status === 504) && attempt < maxAttempts) {
          if (onWaking) onWaking(attempt);
          await sleep(4500, options.signal);
          continue;
        }
        return resp;
      } catch (err) {
        if (err && err.name === 'AbortError') throw err;
        lastError = err;
        if (attempt < maxAttempts) {
          if (onWaking) onWaking(attempt);
          await sleep(4000, options.signal);
        }
      }
    }

    throw lastError || new Error('El servidor está arrancando. Intenta de nuevo en unos segundos.');
  }

  async function pollJobUntilDone(jobId, signal) {
    const startedAt = Date.now();
    const maxDurationMs = 180000; // 3 minutes ceiling
    let consecutiveNetErrors = 0;

    while (Date.now() - startedAt < maxDurationMs) {
      await sleep(1200, signal);

      try {
        const resp = await fetch(`${API_BASE}/api/jobs/${encodeURIComponent(jobId)}`, {
          method: 'GET',
          cache: 'no-store',
          signal,
        });

        if (resp.status === 502 || resp.status === 503 || resp.status === 504) {
          consecutiveNetErrors += 1;
          if (consecutiveNetErrors >= 6) {
            throw new Error('El servidor se reinició mientras procesaba el video. Intenta de nuevo.');
          }
          continue;
        }

        const data = await resp.json().catch(() => ({}));
        if (!resp.ok) {
          throw new Error(data?.detail || `Error consultando estado (HTTP ${resp.status}).`);
        }

        consecutiveNetErrors = 0;

        if (typeof data.stage === 'number') {
          setProgressStage(data.stage);
        }
        if (data.stage_label) {
          el.progressText.textContent = data.stage_label;
        }

        if (data.status === 'done' && data.result) {
          return data.result;
        }
        if (data.status === 'error') {
          throw new Error(data.error || 'No se pudo procesar este video.');
        }
      } catch (err) {
        if (err && err.name === 'AbortError') throw err;
        // Tolerate brief mobile network hiccups while polling
        if (err instanceof TypeError || /load failed|failed to fetch|network/i.test(String(err?.message || ''))) {
          consecutiveNetErrors += 1;
          if (consecutiveNetErrors >= 6) {
            throw new Error('Se interrumpió la conexión de red en tu dispositivo. Intenta de nuevo.');
          }
          continue;
        }
        throw err;
      }
    }

    throw new Error('El video tardó demasiado en procesarse. Prueba con un clip más corto o súbelo en Archivo.');
  }

  // -------------------------------------------------------------------------
  // Platform Detection & Formatting
  // -------------------------------------------------------------------------
  function extractYoutubeId(rawUrl) {
    let parsed;
    try {
      parsed = new URL(rawUrl.trim());
    } catch (_) {
      return null;
    }
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (host === 'youtu.be') {
      const id = parsed.pathname.replace(/^\/+/, '').split('/')[0];
      return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
    }
    if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com') {
      if (parsed.pathname === '/watch') {
        const id = parsed.searchParams.get('v') || '';
        return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
      }
      for (const prefix of ['/shorts/', '/embed/', '/live/', '/v/']) {
        if (parsed.pathname.startsWith(prefix)) {
          const id = parsed.pathname.slice(prefix.length).split('/')[0];
          return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
        }
      }
    }
    return null;
  }

  function detectPlatform(rawUrl) {
    const cleaned = String(rawUrl || '').trim();
    if (!cleaned) return null;

    let parsed;
    try {
      parsed = new URL(cleaned);
    } catch (_) {
      return { key: 'invalid', label: 'Enlace inválido' };
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { key: 'invalid', label: 'Debe empezar con https://' };
    }

    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    const path = parsed.pathname.toLowerCase();

    const ytId = extractYoutubeId(cleaned);
    if (ytId) {
      return {
        key: 'youtube',
        label: path.includes('/shorts/') ? 'YouTube Shorts' : 'YouTube',
        youtubeId: ytId,
      };
    }
    if (host.includes('instagram.com') || host.includes('instagr.am')) {
      return { key: 'instagram', label: path.includes('/reel') ? 'Instagram Reels' : 'Instagram' };
    }
    if (host.includes('tiktok.com')) return { key: 'tiktok', label: 'TikTok' };
    if (host.includes('facebook.com') || host.includes('fb.watch') || host === 'fb.com') {
      return { key: 'facebook', label: 'Facebook' };
    }
    if (host === 'x.com' || host === 'twitter.com' || host === 'mobile.twitter.com') {
      return { key: 'x', label: 'X (Twitter)' };
    }
    if (host.includes('vimeo.com')) return { key: 'vimeo', label: 'Vimeo' };
    if (host.includes('reddit.com') || host.includes('redd.it')) return { key: 'reddit', label: 'Reddit' };
    if (host.includes('twitch.tv')) return { key: 'twitch', label: 'Twitch' };
    if (/\.(mp4|mov|webm|m4v)(\?.*)?$/i.test(path)) return { key: 'direct_video', label: 'Video directo' };

    return { key: 'web', label: host };
  }

  function modeLabel(mode) {
    if (mode === 'detailed') return 'Detallado';
    if (mode === 'transcript') return 'Transcripción';
    return 'Resumen';
  }

  function formatDuration(sec) {
    if (!Number.isFinite(sec) || sec <= 0) return '';
    const total = Math.round(sec);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
  }

  function formatBytes(bytes) {
    if (!bytes) return '0 MB';
    const mb = bytes / (1024 * 1024);
    return mb < 1 ? `${Math.round(bytes / 1024)} KB` : `${mb.toFixed(1)} MB`;
  }

  function timestampToSeconds(ts) {
    const parts = ts.split(':').map((n) => parseInt(n, 10) || 0);
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    return 0;
  }

  // -------------------------------------------------------------------------
  // Safe Markdown Renderer with Clickable Timestamp Chips
  // -------------------------------------------------------------------------
  function renderMarkdown(md, youtubeId) {
    const lines = String(md || '').replace(/\r\n/g, '\n').split('\n');
    let html = '';
    let inUl = false;
    let inOl = false;

    const closeLists = () => {
      if (inUl) { html += '</ul>'; inUl = false; }
      if (inOl) { html += '</ol>'; inOl = false; }
    };

    const formatInline = (text) => {
      let s = esc(text);
      s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
      s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
      s = s.replace(/(^|[^*])\*([^*]+)\*(?!\*)/g, '$1<em>$2</em>');
      s = s.replace(/\[(\d{1,2}:\d{2}(?::\d{2})?)\]/g, (_, ts) => {
        if (youtubeId) {
          const secs = timestampToSeconds(ts);
          return `<a class="ts-chip" href="https://www.youtube.com/watch?v=${esc(youtubeId)}&t=${secs}s" target="_blank" rel="noopener noreferrer">${esc(ts)}</a>`;
        }
        return `<span class="ts-chip">${esc(ts)}</span>`;
      });
      return s;
    };

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) {
        closeLists();
        continue;
      }
      if (line.startsWith('### ')) {
        closeLists();
        html += `<h3>${formatInline(line.slice(4))}</h3>`;
      } else if (line.startsWith('## ')) {
        closeLists();
        html += `<h2>${formatInline(line.slice(3))}</h2>`;
      } else if (line.startsWith('# ')) {
        closeLists();
        html += `<h2>${formatInline(line.slice(2))}</h2>`;
      } else if (/^[-*•]\s+/.test(line)) {
        if (inOl) { html += '</ol>'; inOl = false; }
        if (!inUl) { html += '<ul>'; inUl = true; }
        html += `<li>${formatInline(line.replace(/^[-*•]\s+/, ''))}</li>`;
      } else if (/^\d+\.\s+/.test(line)) {
        if (inUl) { html += '</ul>'; inUl = false; }
        if (!inOl) { html += '<ol>'; inOl = true; }
        html += `<li>${formatInline(line.replace(/^\d+\.\s+/, ''))}</li>`;
      } else {
        closeLists();
        html += `<p>${formatInline(line)}</p>`;
      }
    }
    closeLists();
    return html;
  }

  // -------------------------------------------------------------------------
  // UI State Helpers & Real-Time 3-Step Optical Progress
  // -------------------------------------------------------------------------
  function updateUrlPreviewState() {
    const val = el.videoUrlInput.value.trim();
    el.clearUrlBtn.classList.toggle('hidden', !val);

    if (!val) {
      el.platformPill.classList.add('hidden');
      el.platformHint.textContent = 'YouTube · Reels · TikTok · Facebook · X · Vimeo';
      return;
    }

    const info = detectPlatform(val);
    el.platformPill.classList.remove('hidden', 'ok', 'warn');

    if (!info || info.key === 'invalid') {
      el.platformPill.textContent = info ? info.label : 'Enlace inválido';
      el.platformPill.classList.add('warn');
      el.platformHint.textContent = '';
      return;
    }

    el.platformPill.textContent = info.label;
    el.platformPill.classList.add('ok');
    el.platformHint.textContent = 'Listo para analizar';
  }

  function switchTab(tab) {
    state.sourceTab = tab;
    const isLink = tab === 'link';
    el.segControl.setAttribute('data-active', tab);
    el.tabLink.classList.toggle('active', isLink);
    el.tabLink.setAttribute('aria-selected', String(isLink));
    el.tabFile.classList.toggle('active', !isLink);
    el.tabFile.setAttribute('aria-selected', String(!isLink));
    el.panelLink.classList.toggle('hidden', !isLink);
    el.panelFile.classList.toggle('hidden', isLink);
    haptic(10);
  }

  function setProgressStage(activeIndex) {
    el.pSteps.forEach((stepEl, idx) => {
      stepEl.classList.toggle('done', idx < activeIndex);
      stepEl.classList.toggle('active', idx === activeIndex);
    });
  }

  function setLoading(loading, stepText, subText) {
    el.analyzeBtn.disabled = loading;
    el.progressCard.classList.toggle('hidden', !loading);

    if (loading) {
      el.errorCard.classList.add('hidden');
      el.progressText.textContent = stepText || 'Analizando video...';
      if (subText) el.progressSub.textContent = subText;
      setProgressStage(0);
      el.progressCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }

  function showError(message) {
    el.errorText.textContent = message;
    el.errorCard.classList.remove('hidden');
    el.errorCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function hideError() {
    el.errorCard.classList.add('hidden');
  }

  // -------------------------------------------------------------------------
  // File Handling
  // -------------------------------------------------------------------------
  function handleFileSelected(file) {
    if (!file) return;
    if (file.size > MAX_FILE_MB * 1024 * 1024) {
      showError(`El archivo pesa ${formatBytes(file.size)} y supera el límite de ${MAX_FILE_MB} MB.`);
      return;
    }

    hideError();
    if (state.selectedFileUrl) URL.revokeObjectURL(state.selectedFileUrl);
    state.selectedFile = file;
    state.selectedFileUrl = URL.createObjectURL(file);

    el.filePreviewVideo.src = state.selectedFileUrl;
    el.filePreviewName.textContent = file.name;
    el.filePreviewSize.textContent = formatBytes(file.size);
    el.dropzone.classList.add('hidden');
    el.filePreviewBox.classList.remove('hidden');
  }

  function clearSelectedFile() {
    if (state.selectedFileUrl) URL.revokeObjectURL(state.selectedFileUrl);
    state.selectedFile = null;
    state.selectedFileUrl = null;
    el.videoFileInput.value = '';
    el.filePreviewVideo.removeAttribute('src');
    el.filePreviewBox.classList.add('hidden');
    el.dropzone.classList.remove('hidden');
  }

  // -------------------------------------------------------------------------
  // Main Async Job Flows
  // -------------------------------------------------------------------------
  async function runAnalysis() {
    hideError();
    haptic(14);

    const mode = state.mode;
    const question = el.customQuestionInput.value.trim();
    const controller = new AbortController();
    state.abortController = controller;

    try {
      if (state.sourceTab === 'file') {
        await analyzeFileFlow({ mode, question, signal: controller.signal });
      } else {
        await analyzeLinkFlow({ mode, question, signal: controller.signal });
      }
    } catch (err) {
      if (err && err.name === 'AbortError') {
        toast('Análisis cancelado');
      } else {
        showError(err?.message || 'No se pudo analizar el video. Intenta de nuevo en unos segundos.');
      }
    } finally {
      state.abortController = null;
      setLoading(false);
    }
  }

  async function analyzeLinkFlow({ mode, question, signal }) {
    const rawUrl = el.videoUrlInput.value.trim();
    if (!rawUrl) {
      throw new Error('Pega el enlace de un video antes de analizar.');
    }

    const info = detectPlatform(rawUrl);
    if (!info || info.key === 'invalid') {
      throw new Error('Ese enlace no parece válido. Asegúrate de incluir https://...');
    }

    setLoading(
      true,
      `Extrayendo ${info.label}...`,
      'Obteniendo el video y su pista de audio para análisis multimodal.'
    );

    const startResp = await fetchWithColdStartRetry(
      `${API_BASE}/api/jobs`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: rawUrl,
          mode,
          question: question || null,
          model: DEFAULT_MODEL,
        }),
        signal,
      },
      () => {
        el.progressText.textContent = 'Activando el servidor...';
        el.progressSub.textContent = 'Estaba en reposo y ya está arrancando. Reintentando automáticamente...';
      }
    );

    const startData = await startResp.json().catch(() => ({}));
    if (!startResp.ok || !startData.job_id) {
      throw new Error(startData?.detail || `No se pudo iniciar el análisis (HTTP ${startResp.status}).`);
    }

    const data = await pollJobUntilDone(startData.job_id, signal);

    presentReport(
      {
        id: Date.now(),
        title: data.metadata?.title || `${data.platform} — Video analizado`,
        author: data.metadata?.author || '',
        duration: data.metadata?.duration || null,
        thumbnail:
          data.metadata?.thumbnail ||
          (info.youtubeId ? `https://i.ytimg.com/vi/${info.youtubeId}/hqdefault.jpg` : ''),
        platform: data.platform || info.label,
        sourceUrl: data.source_url || rawUrl,
        youtubeId: info.youtubeId || null,
        mode,
        model: data.model || DEFAULT_MODEL,
        analysis: data.analysis,
        session: data.session || null,
        createdAt: new Date().toISOString(),
        historyTurns: [],
      },
      true
    );
  }

  async function analyzeFileFlow({ mode, question, signal }) {
    const file = state.selectedFile;
    if (!file) {
      throw new Error('Selecciona un video desde Fotos o Archivos antes de analizar.');
    }

    setLoading(
      true,
      'Subiendo clip...',
      'Enviando imagen y audio para análisis multimodal.'
    );

    const fd = new FormData();
    fd.append('file', file);
    fd.append('mode', mode);
    if (question) fd.append('question', question);
    fd.append('model', DEFAULT_MODEL);

    const startResp = await fetchWithColdStartRetry(
      `${API_BASE}/api/upload-jobs`,
      {
        method: 'POST',
        body: fd,
        signal,
      },
      () => {
        el.progressText.textContent = 'Activando el servidor...';
        el.progressSub.textContent = 'Estaba en reposo y ya está arrancando. Reintentando automáticamente...';
      }
    );

    const startData = await startResp.json().catch(() => ({}));
    if (!startResp.ok || !startData.job_id) {
      throw new Error(startData?.detail || `No se pudo subir el archivo (HTTP ${startResp.status}).`);
    }

    const data = await pollJobUntilDone(startData.job_id, signal);

    presentReport(
      {
        id: Date.now(),
        title: file.name,
        author: formatBytes(file.size),
        duration: null,
        thumbnail: '',
        platform: 'Archivo local',
        sourceUrl: null,
        youtubeId: null,
        mode,
        model: data.model || DEFAULT_MODEL,
        analysis: data.analysis,
        session: data.session || null,
        createdAt: new Date().toISOString(),
        historyTurns: [],
      },
      true
    );
  }

  // -------------------------------------------------------------------------
  // Render Report & Follow-Up Chat
  // -------------------------------------------------------------------------
  function presentReport(report, saveToRecents) {
    state.currentReport = report;

    if (report.thumbnail) {
      el.resultThumb.src = report.thumbnail;
      el.resultThumb.classList.remove('hidden');
      el.resultThumb.onerror = () => el.resultThumb.classList.add('hidden');
    } else {
      el.resultThumb.classList.add('hidden');
    }

    el.resultPlatform.textContent = report.platform || 'Video';
    el.resultModeBadge.textContent = modeLabel(report.mode);
    el.resultTitle.textContent = report.title || 'Video analizado';

    const subBits = [];
    if (report.author) subBits.push(`<span>${esc(report.author)}</span>`);
    if (report.duration) subBits.push(`<span>${esc(formatDuration(report.duration))}</span>`);
    if (report.sourceUrl) {
      subBits.push(`<a href="${esc(report.sourceUrl)}" target="_blank" rel="noopener noreferrer">Ver original ↗</a>`);
    }
    el.resultSub.innerHTML = subBits.join('<span>·</span>');

    el.reportBody.innerHTML = renderMarkdown(report.analysis, report.youtubeId);
    el.resultCard.classList.remove('hidden');

    const canFollowUp = Boolean(report.session);
    el.followupBox.classList.toggle('hidden', !canFollowUp);
    el.followupLog.innerHTML = '';
    el.followupInput.value = '';

    if (saveToRecents) {
      const compactItem = {
        id: report.id,
        title: report.title,
        author: report.author,
        duration: report.duration,
        thumbnail: report.thumbnail,
        platform: report.platform,
        sourceUrl: report.sourceUrl,
        youtubeId: report.youtubeId,
        mode: report.mode,
        model: report.model,
        analysis: report.analysis,
        session: report.youtubeId ? report.session : null,
        createdAt: report.createdAt,
      };
      const filtered = state.history.filter((h) => h.id !== compactItem.id);
      saveHistory([compactItem, ...filtered]);
    }

    el.resultCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  async function sendFollowupQuestion(questionText) {
    const q = String(questionText || '').trim();
    const report = state.currentReport;
    if (!q || !report || !report.session) return;

    el.followupInput.value = '';
    el.followupSendBtn.disabled = true;
    appendChatBubble('user', q);

    const pendingEl = appendChatBubble('model', 'Analizando respuesta...');

    try {
      const historyTurns = report.historyTurns || [];
      const resp = await fetchWithColdStartRetry(`${API_BASE}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          session: report.session,
          question: q,
          history: historyTurns,
          model: report.model || DEFAULT_MODEL,
        }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data.ok) {
        throw new Error(data?.detail || 'No se pudo responder la pregunta.');
      }

      pendingEl.innerHTML = renderMarkdown(data.answer, report.youtubeId);
      report.historyTurns = [...historyTurns, { role: 'user', text: q }, { role: 'model', text: data.answer }];
    } catch (err) {
      pendingEl.textContent = `Error: ${err?.message || 'No se pudo responder.'}`;
    } finally {
      el.followupSendBtn.disabled = false;
    }
  }

  function appendChatBubble(role, text) {
    const div = document.createElement('div');
    div.className = `chat-msg ${role}`;
    div.textContent = text;
    el.followupLog.appendChild(div);
    return div;
  }

  // -------------------------------------------------------------------------
  // History List
  // -------------------------------------------------------------------------
  function renderHistory() {
    if (!state.history.length) {
      el.historySection.classList.add('hidden');
      return;
    }
    el.historySection.classList.remove('hidden');
    el.historyList.innerHTML = state.history
      .map((item) => {
        const dt = item.createdAt
          ? new Date(item.createdAt).toLocaleDateString('es-MX', {
              day: '2-digit',
              month: 'short',
              hour: '2-digit',
              minute: '2-digit',
            })
          : '';
        const thumbMarkup = item.thumbnail
          ? `<img class="history-thumb" src="${esc(item.thumbnail)}" alt="" loading="lazy" />`
          : `<span class="history-thumb-fallback" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="m10 8.5 6 3.5-6 3.5v-7Z" fill="currentColor" stroke="none"/></svg></span>`;
        return `
          <button class="history-item" type="button" data-hid="${esc(item.id)}">
            ${thumbMarkup}
            <div class="history-item-main">
              <div class="history-item-title">${esc(item.title || 'Video analizado')}</div>
              <div class="history-item-sub">${esc(item.platform || 'Video')} · ${esc(modeLabel(item.mode))} · ${esc(dt)}</div>
            </div>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>
          </button>
        `;
      })
      .join('');
  }

  // -------------------------------------------------------------------------
  // Event Wiring
  // -------------------------------------------------------------------------
  el.tabLink.addEventListener('click', () => switchTab('link'));
  el.tabFile.addEventListener('click', () => switchTab('file'));

  el.videoUrlInput.addEventListener('input', updateUrlPreviewState);
  el.videoUrlInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      runAnalysis();
    }
  });

  el.clearUrlBtn.addEventListener('click', () => {
    el.videoUrlInput.value = '';
    updateUrlPreviewState();
    el.videoUrlInput.focus();
  });

  el.pasteUrlBtn.addEventListener('click', async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text && text.trim()) {
        el.videoUrlInput.value = text.trim();
        updateUrlPreviewState();
        haptic(12);
      } else {
        toast('El portapapeles está vacío');
      }
    } catch (_) {
      el.videoUrlInput.focus();
      toast('Mantén presionado el campo para pegar');
    }
  });

  el.videoFileInput.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) handleFileSelected(file);
  });

  el.dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    el.dropzone.classList.add('dragover');
  });
  el.dropzone.addEventListener('dragleave', () => el.dropzone.classList.remove('dragover'));
  el.dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    el.dropzone.classList.remove('dragover');
    const file = e.dataTransfer?.files?.[0];
    if (file) handleFileSelected(file);
  });
  el.removeFileBtn.addEventListener('click', clearSelectedFile);

  el.modeCards.forEach((card) => {
    card.addEventListener('click', () => {
      state.mode = card.dataset.mode || 'summary';
      el.modeCards.forEach((c) => {
        const active = c === card;
        c.classList.toggle('active', active);
        c.setAttribute('aria-checked', String(active));
      });
      haptic(10);
    });
  });

  el.quickPromptChips.addEventListener('click', (e) => {
    const chip = e.target.closest('.prompt-chip');
    if (!chip) return;
    el.customQuestionInput.value = chip.dataset.prompt || '';
    el.customQuestionInput.focus();
    haptic(10);
  });

  el.analyzeBtn.addEventListener('click', runAnalysis);
  el.cancelBtn.addEventListener('click', () => {
    if (state.abortController) state.abortController.abort();
  });

  el.copyReportBtn.addEventListener('click', async () => {
    if (!state.currentReport) return;
    const text = `${state.currentReport.title}\n\n${state.currentReport.analysis}`;
    try {
      await navigator.clipboard.writeText(text);
      const prev = el.copyReportBtn.textContent;
      el.copyReportBtn.textContent = 'Copiado ✓';
      setTimeout(() => { el.copyReportBtn.textContent = prev; }, 1600);
      toast('Análisis copiado');
    } catch (_) {
      toast('No se pudo copiar automáticamente');
    }
  });

  el.shareReportBtn.addEventListener('click', async () => {
    if (!state.currentReport) return;
    const text = `${state.currentReport.title}\n\n${state.currentReport.analysis}`;
    if (navigator.share) {
      try {
        await navigator.share({
          title: `Video Lens · ${state.currentReport.title}`,
          text,
          url: state.currentReport.sourceUrl || undefined,
        });
        return;
      } catch (_) {
        /* cancelled */
      }
    }
    try {
      await navigator.clipboard.writeText(text);
      toast('Copiado para compartir');
    } catch (_) {}
  });

  el.newAnalysisBtn.addEventListener('click', () => {
    el.resultCard.classList.add('hidden');
    el.videoUrlInput.value = '';
    el.customQuestionInput.value = '';
    clearSelectedFile();
    updateUrlPreviewState();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });

  el.followupForm.addEventListener('submit', (e) => {
    e.preventDefault();
    sendFollowupQuestion(el.followupInput.value);
  });

  el.followupChips.addEventListener('click', (e) => {
    const chip = e.target.closest('.prompt-chip');
    if (!chip) return;
    haptic(10);
    sendFollowupQuestion(chip.dataset.q);
  });

  el.historyList.addEventListener('click', (e) => {
    const btn = e.target.closest('.history-item');
    if (!btn) return;
    const id = Number(btn.dataset.hid);
    const item = state.history.find((h) => h.id === id);
    if (item) {
      presentReport({ ...item, historyTurns: [] }, false);
    }
  });

  el.clearHistoryBtn.addEventListener('click', () => {
    saveHistory([]);
    toast('Historial limpiado');
  });

  // -------------------------------------------------------------------------
  // Init
  // -------------------------------------------------------------------------
  renderHistory();
  updateUrlPreviewState();
  warmUpServer();

  const params = new URLSearchParams(window.location.search);
  const sharedUrl = params.get('url') || params.get('text');
  if (sharedUrl) {
    const match = sharedUrl.match(/https?:\/\/\S+/i);
    if (match) {
      el.videoUrlInput.value = match[0];
      updateUrlPreviewState();
    }
  }
})();
