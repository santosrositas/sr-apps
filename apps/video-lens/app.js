/* ==========================================================================
   AP.P.S · Video Lens — Client Controller
   Multimodal video understanding (vision + audio) via Gemini API & optional
   yt-dlp extraction backend for Instagram Reels, TikTok, Facebook, X, etc.
   ========================================================================== */

(function () {
  'use strict';

  const SETTINGS_KEY = 'vlens_settings_v1';
  const HISTORY_KEY = 'vlens_history_v1';
  const GEMINI_BASE = 'https://generativelanguage.googleapis.com';
  const MAX_DIRECT_FILE_MB = 18;
  const MAX_SERVER_FILE_MB = 150;

  const esc = window.APPS.escapeHtml;
  const toast = window.APPS.toast;
  const haptic = window.APPS.haptic;

  // -------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------
  const state = {
    sourceTab: 'link', // 'link' | 'file'
    mode: 'summary',   // 'summary' | 'detailed' | 'transcript'
    selectedFile: null,
    selectedFileUrl: null,
    settings: loadSettings(),
    serverHealth: null, // null | { ok, yt_dlp, ffmpeg, server_key_configured, ... }
    abortController: null,
    currentReport: null, // { title, platform, mode, model, sourceUrl, youtubeId, analysis, session, inlineFile, historyTurns }
    history: loadHistory(),
  };

  // -------------------------------------------------------------------------
  // DOM Elements
  // -------------------------------------------------------------------------
  const el = {
    statusChip: document.getElementById('statusChip'),
    statusDot: document.getElementById('statusDot'),
    statusLabel: document.getElementById('statusLabel'),
    openSettingsBtn: document.getElementById('openSettingsBtn'),

    setupBanner: document.getElementById('setupBanner'),
    bannerConfigBtn: document.getElementById('bannerConfigBtn'),

    tabLink: document.getElementById('tabLink'),
    tabFile: document.getElementById('tabFile'),
    panelLink: document.getElementById('panelLink'),
    panelFile: document.getElementById('panelFile'),

    videoUrlInput: document.getElementById('videoUrlInput'),
    clearUrlBtn: document.getElementById('clearUrlBtn'),
    pasteUrlBtn: document.getElementById('pasteUrlBtn'),
    platformRow: document.getElementById('platformRow'),
    platformPill: document.getElementById('platformPill'),
    platformHint: document.getElementById('platformHint'),
    serverRequiredCallout: document.getElementById('serverRequiredCallout'),
    calloutConfigServerBtn: document.getElementById('calloutConfigServerBtn'),
    calloutSwitchFileBtn: document.getElementById('calloutSwitchFileBtn'),

    dropzone: document.getElementById('dropzone'),
    videoFileInput: document.getElementById('videoFileInput'),
    fileLimitHint: document.getElementById('fileLimitHint'),
    filePreviewBox: document.getElementById('filePreviewBox'),
    filePreviewVideo: document.getElementById('filePreviewVideo'),
    filePreviewName: document.getElementById('filePreviewName'),
    filePreviewSize: document.getElementById('filePreviewSize'),
    removeFileBtn: document.getElementById('removeFileBtn'),

    modeChips: Array.from(document.querySelectorAll('.mode-chip')),
    customQuestionInput: document.getElementById('customQuestionInput'),
    analyzeBtn: document.getElementById('analyzeBtn'),

    progressCard: document.getElementById('progressCard'),
    progressText: document.getElementById('progressText'),
    progressSub: document.getElementById('progressSub'),
    cancelBtn: document.getElementById('cancelBtn'),

    errorCard: document.getElementById('errorCard'),
    errorText: document.getElementById('errorText'),

    resultCard: document.getElementById('resultCard'),
    resultThumb: document.getElementById('resultThumb'),
    resultPlatform: document.getElementById('resultPlatform'),
    resultModeBadge: document.getElementById('resultModeBadge'),
    resultModelBadge: document.getElementById('resultModelBadge'),
    resultTitle: document.getElementById('resultTitle'),
    resultSub: document.getElementById('resultSub'),
    reportBody: document.getElementById('reportBody'),
    copyReportBtn: document.getElementById('copyReportBtn'),
    shareReportBtn: document.getElementById('shareReportBtn'),
    newAnalysisBtn: document.getElementById('newAnalysisBtn'),

    followupBox: document.getElementById('followupBox'),
    followupLog: document.getElementById('followupLog'),
    followupForm: document.getElementById('followupForm'),
    followupInput: document.getElementById('followupInput'),
    followupSendBtn: document.getElementById('followupSendBtn'),

    historySection: document.getElementById('historySection'),
    historyList: document.getElementById('historyList'),
    clearHistoryBtn: document.getElementById('clearHistoryBtn'),

    settingsBackdrop: document.getElementById('settingsBackdrop'),
    closeSettingsBtn: document.getElementById('closeSettingsBtn'),
    cancelSettingsBtn: document.getElementById('cancelSettingsBtn'),
    saveSettingsBtn: document.getElementById('saveSettingsBtn'),
    geminiKeyInput: document.getElementById('geminiKeyInput'),
    toggleKeyVisBtn: document.getElementById('toggleKeyVisBtn'),
    backendUrlInput: document.getElementById('backendUrlInput'),
    testServerBtn: document.getElementById('testServerBtn'),
    serverDiag: document.getElementById('serverDiag'),
    modelSelect: document.getElementById('modelSelect'),
  };

  // -------------------------------------------------------------------------
  // Storage
  // -------------------------------------------------------------------------
  function loadSettings() {
    const defaults = {
      geminiKey: '',
      backendUrl: '',
      model: 'gemini-2.5-flash',
    };
    try {
      const parsed = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
      return {
        geminiKey: String(parsed.geminiKey || '').trim(),
        backendUrl: normalizeBackendUrl(parsed.backendUrl || ''),
        model: parsed.model || defaults.model,
      };
    } catch (_) {
      return defaults;
    }
  }

  function saveSettingsToStorage(next) {
    state.settings = {
      geminiKey: String(next.geminiKey || '').trim(),
      backendUrl: normalizeBackendUrl(next.backendUrl || ''),
      model: next.model || 'gemini-2.5-flash',
    };
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings));
  }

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

  function normalizeBackendUrl(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return '';
    return trimmed.replace(/\/+$/, '');
  }

  // -------------------------------------------------------------------------
  // Platform Detection & YouTube Parsing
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
      return { key: 'invalid', label: 'Enlace inválido', directSupported: false, needsBackend: false };
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { key: 'invalid', label: 'Debe empezar con https://', directSupported: false, needsBackend: false };
    }

    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    const path = parsed.pathname.toLowerCase();

    const ytId = extractYoutubeId(cleaned);
    if (ytId) {
      return {
        key: 'youtube',
        label: path.includes('/shorts/') ? 'YouTube Shorts' : 'YouTube',
        youtubeId: ytId,
        canonicalUrl: `https://www.youtube.com/watch?v=${ytId}`,
        directSupported: true,
        needsBackend: false,
      };
    }

    if (/\.(mp4|mov|webm|m4v)(\?.*)?$/i.test(path)) {
      return {
        key: 'direct_video',
        label: 'Video directo',
        directSupported: true,
        needsBackend: false,
      };
    }

    if (host.includes('instagram.com') || host.includes('instagr.am')) {
      return {
        key: 'instagram',
        label: path.includes('/reel') ? 'Instagram Reels' : 'Instagram',
        directSupported: false,
        needsBackend: true,
      };
    }
    if (host.includes('tiktok.com')) {
      return { key: 'tiktok', label: 'TikTok', directSupported: false, needsBackend: true };
    }
    if (host.includes('facebook.com') || host.includes('fb.watch') || host === 'fb.com') {
      return { key: 'facebook', label: 'Facebook', directSupported: false, needsBackend: true };
    }
    if (host === 'x.com' || host === 'twitter.com' || host === 'mobile.twitter.com') {
      return { key: 'x', label: 'X (Twitter)', directSupported: false, needsBackend: true };
    }
    if (host.includes('vimeo.com')) {
      return { key: 'vimeo', label: 'Vimeo', directSupported: false, needsBackend: true };
    }
    if (host.includes('reddit.com') || host.includes('redd.it')) {
      return { key: 'reddit', label: 'Reddit', directSupported: false, needsBackend: true };
    }
    if (host.includes('twitch.tv')) {
      return { key: 'twitch', label: 'Twitch', directSupported: false, needsBackend: true };
    }

    return { key: 'web', label: host, directSupported: false, needsBackend: true };
  }

  // -------------------------------------------------------------------------
  // Prompt Builder (client direct mode mirrors backend prompt quality)
  // -------------------------------------------------------------------------
  function buildPrompt(mode, question) {
    const customBlock =
      question && question.trim()
        ? `\n\nPREGUNTA ESPECÍFICA DEL USUARIO (respóndela con prioridad):\n${question.trim()}`
        : '';

    const base =
      'Eres Video Lens, un analista audiovisual experto dentro de la suite AP.P.S. ' +
      'Tienes acceso real a las imágenes (video) y a la pista de audio (voz, música, sonidos). ' +
      'Responde siempre en español claro, directo y profesional, sin saludos ni relleno. ' +
      'No inventes detalles que no aparezcan en el video o el audio.';

    if (mode === 'detailed') {
      return (
        `${base}\n\n` +
        'Entrega un análisis completo usando exactamente estas secciones en Markdown:\n' +
        '## De qué trata\nResumen claro en 2 a 4 líneas con la idea central.\n\n' +
        '## Lo que se ve (Visual)\nEscenas principales, personas/objetos, entorno, texto en pantalla y lenguaje visual.\n\n' +
        '## Lo que se escucha (Audio)\nQué se dice, tono de voz, idioma original, música o sonidos relevantes.\n\n' +
        '## Cronología clave\nLista cronológica con marcas de tiempo en formato `[MM:SS]` explicando los momentos clave.\n\n' +
        '## Conclusión y contexto\nMensaje final, intención del creador y puntos accionables si aplican.' +
        customBlock
      );
    }

    if (mode === 'transcript') {
      return (
        `${base}\n\n` +
        'Entrega una transcripción estructurada usando estas secciones en Markdown:\n' +
        '## Resumen rápido\nEn 2 líneas, de qué trata el video.\n\n' +
        '## Texto visible en pantalla\nTítulos, subtítulos, cifras, marcas o textos importantes que aparezcan visualmente.\n\n' +
        '## Transcripción con tiempos\nTranscripción fiel de lo hablado con marcas `[MM:SS]` (si está en otro idioma, incluye traducción natural al español).\n\n' +
        '## Puntos clave mencionados\nLista breve de ideas, datos, nombres o recomendaciones citadas.' +
        customBlock
      );
    }

    return (
      `${base}\n\n` +
      'Analiza lo que se ve y lo que se escucha y entrega un reporte claro y escaneable con estas secciones en Markdown:\n' +
      '## De qué trata\nExplicación directa en 2 a 3 frases sobre el tema principal del video.\n\n' +
      '## Puntos clave\nEntre 3 y 6 viñetas concretas combinando lo que se muestra y lo que se dice (incluye `[MM:SS]` cuando ayude).\n\n' +
      '## Visual y Audio\n- **Visual:** qué aparece en escena y textos relevantes en pantalla.\n- **Audio:** quién habla, tono, mensaje principal o música de fondo.\n\n' +
      '## En una frase\nLa conclusión o aprendizaje esencial.' +
      customBlock
    );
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

  // -------------------------------------------------------------------------
  // Safe Markdown Renderer with Timestamp Chips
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
      // Inline code
      s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
      // Bold
      s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
      // Italic
      s = s.replace(/(^|[^*])\*([^*]+)\*(?!\*)/g, '$1<em>$2</em>');
      // Timestamps like [01:25] or [1:02:15]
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

  function timestampToSeconds(ts) {
    const parts = ts.split(':').map((n) => parseInt(n, 10) || 0);
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    return 0;
  }

  // -------------------------------------------------------------------------
  // UI Status & Sync
  // -------------------------------------------------------------------------
  function updateConnectionUI() {
    const hasKey = Boolean(state.settings.geminiKey);
    const hasServer = Boolean(state.settings.backendUrl);
    const serverReady = Boolean(state.serverHealth && state.serverHealth.ok);
    const serverHasKey = Boolean(state.serverHealth && state.serverHealth.server_key_configured);

    el.statusDot.classList.remove('warn', 'muted');

    if (hasServer && serverReady && (hasKey || serverHasKey)) {
      el.statusLabel.textContent = 'Motor total';
      el.setupBanner.classList.add('hidden');
    } else if (hasServer && (hasKey || serverHasKey)) {
      el.statusLabel.textContent = 'Motor activo';
      el.setupBanner.classList.add('hidden');
    } else if (hasKey) {
      el.statusDot.classList.add('warn');
      el.statusLabel.textContent = 'YouTube + Archivo';
      el.setupBanner.classList.add('hidden');
    } else {
      el.statusDot.classList.add('muted');
      el.statusLabel.textContent = 'Configurar';
      el.setupBanner.classList.remove('hidden');
    }

    el.fileLimitHint.textContent = hasServer
      ? `Hasta ${MAX_SERVER_FILE_MB} MB con tu motor conectado (MP4, MOV, WEBM)`
      : `Hasta ${MAX_DIRECT_FILE_MB} MB directo en navegador (o ${MAX_SERVER_FILE_MB} MB con motor conectado)`;

    updateUrlPreviewState();
  }

  function updateUrlPreviewState() {
    const val = el.videoUrlInput.value.trim();
    el.clearUrlBtn.classList.toggle('hidden', !val);

    if (!val) {
      el.platformRow.classList.add('hidden');
      el.serverRequiredCallout.classList.add('hidden');
      return;
    }

    const info = detectPlatform(val);
    el.platformRow.classList.remove('hidden');
    el.platformPill.classList.remove('ok', 'warn');

    const hasServer = Boolean(state.settings.backendUrl);

    if (!info || info.key === 'invalid') {
      el.platformPill.textContent = info ? info.label : 'Enlace inválido';
      el.platformPill.classList.add('warn');
      el.platformHint.textContent = '';
      el.serverRequiredCallout.classList.add('hidden');
      return;
    }

    if (info.directSupported) {
      el.platformPill.textContent = info.label;
      el.platformPill.classList.add('ok');
      el.platformHint.textContent = hasServer ? 'Vía motor o directo' : 'Listo directo con Gemini';
      el.serverRequiredCallout.classList.add('hidden');
    } else if (hasServer) {
      el.platformPill.textContent = info.label;
      el.platformPill.classList.add('ok');
      el.platformHint.textContent = 'Extracción vía motor conectado';
      el.serverRequiredCallout.classList.add('hidden');
    } else {
      el.platformPill.textContent = info.label;
      el.platformPill.classList.add('warn');
      el.platformHint.textContent = 'Requiere motor o subir archivo';
      el.serverRequiredCallout.classList.remove('hidden');
    }
  }

  function switchTab(tab) {
    state.sourceTab = tab;
    const isLink = tab === 'link';
    el.tabLink.classList.toggle('active', isLink);
    el.tabLink.setAttribute('aria-selected', String(isLink));
    el.tabFile.classList.toggle('active', !isLink);
    el.tabFile.setAttribute('aria-selected', String(!isLink));
    el.panelLink.classList.toggle('hidden', !isLink);
    el.panelFile.classList.toggle('hidden', isLink);
    haptic(10);
  }

  function setLoading(loading, stepText, subText) {
    el.analyzeBtn.disabled = loading;
    el.progressCard.classList.toggle('hidden', !loading);
    if (loading) {
      el.errorCard.classList.add('hidden');
      el.progressText.textContent = stepText || 'Analizando video...';
      if (subText) el.progressSub.textContent = subText;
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
  // File Selection Handling
  // -------------------------------------------------------------------------
  function handleFileSelected(file) {
    if (!file) return;
    const hasServer = Boolean(state.settings.backendUrl);
    const maxMb = hasServer ? MAX_SERVER_FILE_MB : MAX_DIRECT_FILE_MB;
    if (file.size > maxMb * 1024 * 1024) {
      showError(
        `El archivo pesa ${formatBytes(file.size)} y supera el límite actual de ${maxMb} MB. ` +
        (hasServer ? 'Recorta el video o comprímelo.' : 'Conecta el motor Video Lens Server para analizar archivos de hasta 150 MB.')
      );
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

  function fileToBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const res = String(reader.result || '');
        const idx = res.indexOf(',');
        resolve(idx >= 0 ? res.slice(idx + 1) : res);
      };
      reader.onerror = () => reject(new Error('No se pudo leer el archivo de video.'));
      reader.readAsDataURL(file);
    });
  }

  // -------------------------------------------------------------------------
  // Gemini Direct API Calls (Browser-only for YouTube / MP4 / File <= 18MB)
  // -------------------------------------------------------------------------
  async function callGeminiDirect(contents, signal) {
    const key = state.settings.geminiKey;
    if (!key) {
      throw new Error('Configura tu API Key de Gemini en Ajustes para analizar videos.');
    }
    const model = state.settings.model || 'gemini-2.5-flash';
    const resp = await fetch(`${GEMINI_BASE}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': key,
      },
      body: JSON.stringify({
        contents,
        generationConfig: { temperature: 0.35 },
      }),
      signal,
    });

    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const msg = data?.error?.message || `Error de Gemini API (HTTP ${resp.status}).`;
      throw new Error(msg);
    }

    const parts = data?.candidates?.[0]?.content?.parts || [];
    const text = parts.map((p) => p.text || '').join('\n').trim();
    if (!text) {
      const reason = data?.promptFeedback?.blockReason;
      throw new Error(reason ? `Análisis bloqueado por política (${reason}).` : 'Gemini no devolvió contenido.');
    }
    return text;
  }

  async function fetchYoutubeOEmbed(canonicalUrl) {
    try {
      const r = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(canonicalUrl)}&format=json`);
      if (!r.ok) return {};
      const data = await r.json();
      return {
        title: data.title || '',
        author: data.author_name || '',
        thumbnail: data.thumbnail_url || '',
      };
    } catch (_) {
      return {};
    }
  }

  // -------------------------------------------------------------------------
  // Main Analyze Flow
  // -------------------------------------------------------------------------
  async function runAnalysis() {
    hideError();
    haptic(14);

    const mode = state.mode;
    const question = el.customQuestionInput.value.trim();
    const model = state.settings.model || 'gemini-2.5-flash';
    const backendUrl = state.settings.backendUrl;
    const apiKey = state.settings.geminiKey;

    if (!apiKey && !backendUrl) {
      openSettings();
      toast('Primero conecta tu API Key de Gemini o tu motor');
      return;
    }

    const controller = new AbortController();
    state.abortController = controller;

    try {
      if (state.sourceTab === 'file') {
        await analyzeFileFlow({ mode, question, model, backendUrl, apiKey, signal: controller.signal });
      } else {
        await analyzeLinkFlow({ mode, question, model, backendUrl, apiKey, signal: controller.signal });
      }
    } catch (err) {
      if (err && err.name === 'AbortError') {
        toast('Análisis cancelado');
      } else {
        showError(err?.message || 'Ocurrió un error inesperado al analizar el video.');
      }
    } finally {
      state.abortController = null;
      setLoading(false);
    }
  }

  async function analyzeLinkFlow({ mode, question, model, backendUrl, apiKey, signal }) {
    const rawUrl = el.videoUrlInput.value.trim();
    if (!rawUrl) {
      throw new Error('Pega el enlace de un video antes de analizar.');
    }

    const info = detectPlatform(rawUrl);
    if (!info || info.key === 'invalid') {
      throw new Error('Ese enlace no parece válido. Asegúrate de incluir https://...');
    }

    // If non-YouTube social platform and no backend configured
    if (info.needsBackend && !backendUrl) {
      el.serverRequiredCallout.classList.remove('hidden');
      throw new Error(
        `${info.label} requiere el motor Video Lens Server para descargar el video y el audio. Conéctalo en Ajustes (gratis en 2 min) o sube el clip en la pestaña Archivo.`
      );
    }

    // Route 1: Use Backend Server when configured (handles Reels, TikTok, FB, X, Reddit, Vimeo, AND YouTube with metadata + fallback!)
    // Exception: if YouTube and backend failed health check previously while user has direct API key, still prefer backend if configured unless unreachable.
    if (backendUrl && (info.needsBackend || !apiKey || (state.serverHealth && state.serverHealth.ok))) {
      setLoading(
        true,
        `Extrayendo video y audio de ${info.label}...`,
        'El motor está obteniendo el clip y enviando fotogramas + pista de audio a Gemini. En Render gratuito el primer arranque puede tardar ~25 segundos.'
      );

      const headers = { 'Content-Type': 'application/json' };
      if (apiKey) headers['X-Gemini-Key'] = apiKey;

      let resp;
      try {
        resp = await fetch(`${backendUrl}/api/analyze`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ url: rawUrl, mode, question: question || null, model }),
          signal,
        });
      } catch (netErr) {
        if (netErr.name === 'AbortError') throw netErr;
        // Graceful fallback to direct YouTube if user has local Gemini Key
        if (info.key === 'youtube' && apiKey) {
          toast('Motor sin respuesta — usando modo directo de YouTube');
          return await analyzeYoutubeDirect({ info, mode, question, model, signal });
        }
        throw new Error(
          'No se pudo conectar con tu motor Video Lens Server. Verifica la URL en Ajustes o espera unos segundos si el servidor gratuito estaba despertando.'
        );
      }

      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data.ok) {
        throw new Error(data?.detail || `Error del servidor (HTTP ${resp.status}).`);
      }

      const report = {
        id: Date.now(),
        title: data.metadata?.title || `${data.platform} — Video analizado`,
        author: data.metadata?.author || '',
        duration: data.metadata?.duration || null,
        thumbnail: data.metadata?.thumbnail || (info.youtubeId ? `https://i.ytimg.com/vi/${info.youtubeId}/hqdefault.jpg` : ''),
        platform: data.platform || info.label,
        sourceUrl: data.source_url || rawUrl,
        youtubeId: info.youtubeId || null,
        mode,
        model: data.model || model,
        analysis: data.analysis,
        session: data.session || null,
        inlineFile: null,
        viaBackend: true,
        createdAt: new Date().toISOString(),
        historyTurns: [],
      };

      presentReport(report, true);
      return;
    }

    // Route 2: Direct YouTube in browser
    if (info.key === 'youtube') {
      await analyzeYoutubeDirect({ info, mode, question, model, signal });
      return;
    }

    // Route 3: Direct MP4/MOV/WEBM public URL in browser
    if (info.key === 'direct_video') {
      setLoading(
        true,
        'Analizando video directo con Gemini...',
        'Procesando imagen y audio desde el enlace directo.'
      );
      const ext = rawUrl.split('?')[0].split('.').pop().toLowerCase();
      const mimeMap = { mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', m4v: 'video/mp4' };
      const mimeType = mimeMap[ext] || 'video/mp4';

      const prompt = buildPrompt(mode, question);
      const analysis = await callGeminiDirect(
        [
          {
            role: 'user',
            parts: [
              { file_data: { mime_type: mimeType, file_uri: rawUrl } },
              { text: prompt },
            ],
          },
        ],
        signal
      );

      presentReport(
        {
          id: Date.now(),
          title: decodeURIComponent(rawUrl.split('?')[0].split('/').pop() || 'Video directo'),
          author: '',
          duration: null,
          thumbnail: '',
          platform: 'Video directo',
          sourceUrl: rawUrl,
          youtubeId: null,
          mode,
          model,
          analysis,
          session: { kind: 'gemini_file', file_uri: rawUrl, mime_type: mimeType },
          inlineFile: null,
          viaBackend: false,
          createdAt: new Date().toISOString(),
          historyTurns: [],
        },
        true
      );
    }
  }

  async function analyzeYoutubeDirect({ info, mode, question, model, signal }) {
    setLoading(
      true,
      `Viendo y escuchando ${info.label}...`,
      'Gemini está analizando los fotogramas y el audio del video de YouTube.'
    );

    const [meta, analysis] = await Promise.all([
      fetchYoutubeOEmbed(info.canonicalUrl),
      callGeminiDirect(
        [
          {
            role: 'user',
            parts: [
              { file_data: { file_uri: info.canonicalUrl } },
              { text: buildPrompt(mode, question) },
            ],
          },
        ],
        signal
      ),
    ]);

    const report = {
      id: Date.now(),
      title: meta.title || 'Video de YouTube',
      author: meta.author || '',
      duration: null,
      thumbnail: meta.thumbnail || `https://i.ytimg.com/vi/${info.youtubeId}/hqdefault.jpg`,
      platform: info.label,
      sourceUrl: info.canonicalUrl,
      youtubeId: info.youtubeId,
      mode,
      model,
      analysis,
      session: { kind: 'youtube', file_uri: info.canonicalUrl, mime_type: 'video/*' },
      inlineFile: null,
      viaBackend: false,
      createdAt: new Date().toISOString(),
      historyTurns: [],
    };

    presentReport(report, true);
  }

  async function analyzeFileFlow({ mode, question, model, backendUrl, apiKey, signal }) {
    const file = state.selectedFile;
    if (!file) {
      throw new Error('Selecciona un video desde Fotos o Archivos antes de analizar.');
    }

    // Prefer backend for large files (> 12 MB) or when user doesn't have local key
    if (backendUrl && (file.size > 12 * 1024 * 1024 || !apiKey)) {
      setLoading(
        true,
        'Subiendo video al motor...',
        'Enviando el archivo a Gemini Files API para analizar imagen y audio.'
      );
      const fd = new FormData();
      fd.append('file', file);
      fd.append('mode', mode);
      if (question) fd.append('question', question);
      fd.append('model', model);

      const headers = {};
      if (apiKey) headers['X-Gemini-Key'] = apiKey;

      const resp = await fetch(`${backendUrl}/api/upload-analyze`, {
        method: 'POST',
        headers,
        body: fd,
        signal,
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data.ok) {
        throw new Error(data?.detail || `Error al procesar archivo (HTTP ${resp.status}).`);
      }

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
          model: data.model || model,
          analysis: data.analysis,
          session: data.session || null,
          inlineFile: null,
          viaBackend: true,
          createdAt: new Date().toISOString(),
          historyTurns: [],
        },
        true
      );
      return;
    }

    // Direct browser inline upload (<= 18 MB)
    if (file.size > MAX_DIRECT_FILE_MB * 1024 * 1024) {
      throw new Error(`El archivo supera ${MAX_DIRECT_FILE_MB} MB. Conecta tu motor en Ajustes para subir videos de hasta ${MAX_SERVER_FILE_MB} MB.`);
    }

    setLoading(
      true,
      'Codificando video y audio...',
      'Preparando el clip local para envío multimodal a Gemini.'
    );
    const b64 = await fileToBase64(file);
    const mimeType = file.type && (file.type.startsWith('video/') || file.type.startsWith('audio/'))
      ? file.type
      : 'video/mp4';

    setLoading(
      true,
      'Analizando fotogramas y pista de audio...',
      'Gemini está viendo y escuchando tu video.'
    );

    const analysis = await callGeminiDirect(
      [
        {
          role: 'user',
          parts: [
            { inline_data: { mime_type: mimeType, data: b64 } },
            { text: buildPrompt(mode, question) },
          ],
        },
      ],
      signal
    );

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
        model,
        analysis,
        session: null,
        inlineFile: { mime_type: mimeType, data: b64 },
        viaBackend: false,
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
    el.resultModelBadge.textContent = (report.model || 'gemini-2.5-flash').replace('gemini-', '');
    el.resultTitle.textContent = report.title || 'Video analizado';

    const subBits = [];
    if (report.author) subBits.push(`<span>${esc(report.author)}</span>`);
    if (report.duration) subBits.push(`<span>${esc(formatDuration(report.duration))}</span>`);
    if (report.sourceUrl) {
      subBits.push(`<a href="${esc(report.sourceUrl)}" target="_blank" rel="noopener noreferrer">Abrir original ↗</a>`);
    }
    el.resultSub.innerHTML = subBits.join('<span>·</span>');

    el.reportBody.innerHTML = renderMarkdown(report.analysis, report.youtubeId);
    el.resultCard.classList.remove('hidden');

    // Follow-up chat available when we have a live session or inline file
    const canFollowUp = Boolean(report.session || report.inlineFile);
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
        session: report.youtubeId ? report.session : null, // YouTube URLs stay valid indefinitely
        createdAt: report.createdAt,
      };
      const filtered = state.history.filter((h) => h.id !== compactItem.id);
      saveHistory([compactItem, ...filtered]);
    }

    el.resultCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  async function handleFollowupSubmit(e) {
    e.preventDefault();
    const q = el.followupInput.value.trim();
    const report = state.currentReport;
    if (!q || !report) return;

    el.followupInput.value = '';
    el.followupSendBtn.disabled = true;
    appendChatBubble('user', q);

    const pendingEl = appendChatBubble('model', 'Analizando respuesta...');

    try {
      let answer = '';
      const historyTurns = report.historyTurns || [];

      if (report.viaBackend && state.settings.backendUrl && report.session) {
        const headers = { 'Content-Type': 'application/json' };
        if (state.settings.geminiKey) headers['X-Gemini-Key'] = state.settings.geminiKey;

        const resp = await fetch(`${state.settings.backendUrl}/api/chat`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            session: report.session,
            question: q,
            history: historyTurns,
            model: report.model || state.settings.model,
          }),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data.ok) {
          throw new Error(data?.detail || 'No se pudo responder la pregunta.');
        }
        answer = data.answer;
      } else {
        // Direct Gemini follow-up using YouTube URI or inline file bytes
        let mediaPart = null;
        if (report.session && report.session.file_uri) {
          mediaPart = {
            file_data:
              report.session.kind === 'youtube'
                ? { file_uri: report.session.file_uri }
                : { file_uri: report.session.file_uri, mime_type: report.session.mime_type || 'video/mp4' },
          };
        } else if (report.inlineFile) {
          mediaPart = { inline_data: report.inlineFile };
        }
        if (!mediaPart) throw new Error('Esta sesión histórica no tiene el video activo. Analízalo de nuevo para hacer preguntas.');

        const contents = [
          {
            role: 'user',
            parts: [
              mediaPart,
              {
                text:
                  'Usa este video (imagen y audio) como referencia para responder en español claro, directo y preciso. Incluye marcas [MM:SS] cuando ayude.',
              },
            ],
          },
          { role: 'model', parts: [{ text: report.analysis }] },
          ...historyTurns.slice(-8).map((t) => ({ role: t.role, parts: [{ text: t.text }] })),
          { role: 'user', parts: [{ text: q }] },
        ];
        answer = await callGeminiDirect(contents);
      }

      pendingEl.innerHTML = renderMarkdown(answer, report.youtubeId);
      report.historyTurns = [...historyTurns, { role: 'user', text: q }, { role: 'model', text: answer }];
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
          ? new Date(item.createdAt).toLocaleDateString('es-MX', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })
          : '';
        return `
          <button class="history-item" type="button" data-hid="${esc(item.id)}">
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
  // Settings Modal & Server Health Check
  // -------------------------------------------------------------------------
  function openSettings() {
    el.geminiKeyInput.value = state.settings.geminiKey;
    el.geminiKeyInput.type = 'password';
    el.toggleKeyVisBtn.textContent = 'Ver';
    el.backendUrlInput.value = state.settings.backendUrl;
    el.modelSelect.value = state.settings.model || 'gemini-2.5-flash';
    el.serverDiag.classList.add('hidden');
    el.settingsBackdrop.classList.add('open');
    haptic(10);
  }

  function closeSettings() {
    el.settingsBackdrop.classList.remove('open');
  }

  async function probeServerHealth(url, showDiag) {
    const clean = normalizeBackendUrl(url);
    if (!clean) {
      state.serverHealth = null;
      if (showDiag) {
        el.serverDiag.className = 'server-diag err';
        el.serverDiag.textContent = 'Escribe primero la URL de tu servidor (ej. https://apps-video-lens-api.onrender.com).';
        el.serverDiag.classList.remove('hidden');
      }
      updateConnectionUI();
      return false;
    }

    if (showDiag) {
      el.serverDiag.className = 'server-diag';
      el.serverDiag.textContent = 'Conectando con /health...';
      el.serverDiag.classList.remove('hidden');
    }

    try {
      const resp = await fetch(`${clean}/health`, { method: 'GET' });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      state.serverHealth = data;
      if (showDiag) {
        el.serverDiag.className = 'server-diag ok';
        el.serverDiag.textContent =
          `Conectado · yt-dlp ${data.yt_dlp || 'ok'} · ffmpeg ${data.ffmpeg ? 'ok' : 'no'} · ` +
          `clave en servidor: ${data.server_key_configured ? 'sí' : 'no (usa la clave local)'}`;
      }
      updateConnectionUI();
      return true;
    } catch (err) {
      state.serverHealth = null;
      if (showDiag) {
        el.serverDiag.className = 'server-diag err';
        el.serverDiag.textContent = `No respondió (${err.message || 'error de red'}). Si está en Render Free, vuelve a intentar en 20 s mientras despierta.`;
      }
      updateConnectionUI();
      return false;
    }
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

  el.calloutConfigServerBtn.addEventListener('click', openSettings);
  el.calloutSwitchFileBtn.addEventListener('click', () => switchTab('file'));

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

  el.modeChips.forEach((chip) => {
    chip.addEventListener('click', () => {
      state.mode = chip.dataset.mode || 'summary';
      el.modeChips.forEach((c) => {
        const active = c === chip;
        c.classList.toggle('active', active);
        c.setAttribute('aria-checked', String(active));
      });
      haptic(10);
    });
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
        /* user cancelled */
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

  el.followupForm.addEventListener('submit', handleFollowupSubmit);

  el.historyList.addEventListener('click', (e) => {
    const btn = e.target.closest('.history-item');
    if (!btn) return;
    const id = Number(btn.dataset.hid);
    const item = state.history.find((h) => h.id === id);
    if (item) {
      presentReport({ ...item, historyTurns: [], viaBackend: false, inlineFile: null }, false);
    }
  });

  el.clearHistoryBtn.addEventListener('click', () => {
    saveHistory([]);
    toast('Historial limpiado');
  });

  // Settings Modal Controls
  el.statusChip.addEventListener('click', openSettings);
  el.openSettingsBtn.addEventListener('click', openSettings);
  el.bannerConfigBtn.addEventListener('click', openSettings);
  el.closeSettingsBtn.addEventListener('click', closeSettings);
  el.cancelSettingsBtn.addEventListener('click', closeSettings);
  el.settingsBackdrop.addEventListener('click', (e) => {
    if (e.target === el.settingsBackdrop) closeSettings();
  });

  el.toggleKeyVisBtn.addEventListener('click', () => {
    const hidden = el.geminiKeyInput.type === 'password';
    el.geminiKeyInput.type = hidden ? 'text' : 'password';
    el.toggleKeyVisBtn.textContent = hidden ? 'Ocultar' : 'Ver';
  });

  el.testServerBtn.addEventListener('click', () => {
    probeServerHealth(el.backendUrlInput.value, true);
  });

  el.saveSettingsBtn.addEventListener('click', async () => {
    saveSettingsToStorage({
      geminiKey: el.geminiKeyInput.value,
      backendUrl: el.backendUrlInput.value,
      model: el.modelSelect.value,
    });
    closeSettings();
    updateConnectionUI();
    toast('Ajustes guardados');
    if (state.settings.backendUrl) {
      probeServerHealth(state.settings.backendUrl, false);
    }
  });

  // -------------------------------------------------------------------------
  // Init (support ?url=... deep link for iOS Shortcuts!)
  // -------------------------------------------------------------------------
  renderHistory();
  updateConnectionUI();

  if (state.settings.backendUrl) {
    probeServerHealth(state.settings.backendUrl, false);
  }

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
