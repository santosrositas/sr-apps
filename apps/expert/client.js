/* ==========================================================================
   Apps by SR · Expert v3 — Live-Grounded Interactive Dashboard Controller
   Async 3-Stage Engine · 9 Polymorphic Widgets · Band Switcher · Sort/Search
   Item Inspector Sheet · Grounded Follow-Up Coach
   ========================================================================== */

(function () {
  'use strict';

  const API_BASE = 'https://apps-video-lens-api.onrender.com';
  const DEFAULT_MODEL = 'gemini-3.6-flash';
  const HISTORY_KEY = 'sr_expert_history_v4';
  const LEGACY_HISTORY_KEY = 'sr_expert_history_v3';
  const DEPTH_KEY = 'sr_expert_depth_v1';
  const RING_CIRCUMFERENCE = 2 * Math.PI * 52; // r=52 => 326.73

  const BAND_ORDER = ['ACTUALIDAD', 'CATÁLOGO', 'HISTÓRICO', 'GUÍA'];

  document.addEventListener('DOMContentLoaded', () => {
    const esc = window.SR.escapeHtml;
    const toast = window.SR.toast;
    const haptic = window.SR.haptic;

    const state = {
      depth: loadDepth(),
      abortController: null,
      loaderTimer: null,
      displayPct: 0,
      targetPct: 0,
      serverFloorPct: 0,
      stageCeiling: 54,
      activeBand: 'ALL',
      widgetState: {}, // { [secIdx]: { group, view, query, sortCol, sortDir, expanded } }
      activeVocabIndex: 0,
      showAllVocab: false,
      navObserver: null,
      inspectItem: null,
      current: null,
      history: loadHistory(),
    };

    const el = {
      openPrefsBtn: document.getElementById('openPrefsBtn'),
      prefsBackdrop: document.getElementById('prefsBackdrop'),
      closePrefsBtn: document.getElementById('closePrefsBtn'),
      prefOptions: Array.from(document.querySelectorAll('.pref-option')),

      detailBackdrop: document.getElementById('detailBackdrop'),
      closeDetailBtn: document.getElementById('closeDetailBtn'),
      detailEyebrow: document.getElementById('detailEyebrow'),
      detailVisual: document.getElementById('detailVisual'),
      detailBadges: document.getElementById('detailBadges'),
      detailTitle: document.getElementById('detailTitle'),
      detailSub: document.getElementById('detailSub'),
      detailBody: document.getElementById('detailBody'),
      detailFacts: document.getElementById('detailFacts'),
      detailAskBtn: document.getElementById('detailAskBtn'),
      detailCopyBtn: document.getElementById('detailCopyBtn'),

      topicInput: document.getElementById('topicInput'),
      clearTopicBtn: document.getElementById('clearTopicBtn'),
      starterRail: document.getElementById('starterRail'),
      generateBtn: document.getElementById('generateBtn'),

      errorCard: document.getElementById('errorCard'),
      errorText: document.getElementById('errorText'),

      loadingOverlay: document.getElementById('loadingOverlay'),
      loaderRingFill: document.getElementById('loaderRingFill'),
      loaderPct: document.getElementById('loaderPct'),
      loaderTopicTag: document.getElementById('loaderTopicTag'),
      loaderStageTitle: document.getElementById('loaderStageTitle'),
      loaderStageSub: document.getElementById('loaderStageSub'),
      loaderBarFill: document.getElementById('loaderBarFill'),
      lStep1: document.getElementById('lStep1'),
      lStep2: document.getElementById('lStep2'),
      lStep3: document.getElementById('lStep3'),
      cancelBtn: document.getElementById('cancelBtn'),

      dashboard: document.getElementById('dashboard'),
      dashLivePill: document.getElementById('dashLivePill'),
      dashAsOf: document.getElementById('dashAsOf'),
      dashCat: document.getElementById('dashCat'),
      dashDepthTag: document.getElementById('dashDepthTag'),
      dashTitle: document.getElementById('dashTitle'),
      dashPitch: document.getElementById('dashPitch'),
      dashHeroVisual: document.getElementById('dashHeroVisual'),
      dashTakeaways: document.getElementById('dashTakeaways'),
      dashPulseGrid: document.getElementById('dashPulseGrid'),
      copyDossierBtn: document.getElementById('copyDossierBtn'),
      shareDossierBtn: document.getElementById('shareDossierBtn'),
      newTopicBtn: document.getElementById('newTopicBtn'),

      dashNavShell: document.getElementById('dashNavShell'),
      bandTabs: document.getElementById('bandTabs'),
      dashNav: document.getElementById('dashNav'),
      dynamicSections: document.getElementById('dynamicSections'),

      talkBandWrap: document.getElementById('talkBandWrap'),
      secTalkBand: document.getElementById('secTalkBand'),
      secVocab: document.getElementById('secVocab'),
      toggleAllVocabBtn: document.getElementById('toggleAllVocabBtn'),
      vocabChips: document.getElementById('vocabChips'),
      vocabActiveCard: document.getElementById('vocabActiveCard'),
      vocabFullGrid: document.getElementById('vocabFullGrid'),

      secIce: document.getElementById('secIce'),
      iceCarousel: document.getElementById('iceCarousel'),
      iceDots: document.getElementById('iceDots'),

      secQuestions: document.getElementById('secQuestions'),
      questionsList: document.getElementById('questionsList'),

      secAvoid: document.getElementById('secAvoid'),
      avoidList: document.getElementById('avoidList'),

      secDebates: document.getElementById('secDebates'),
      debatesCarousel: document.getElementById('debatesCarousel'),

      secSources: document.getElementById('secSources'),
      sourcesList: document.getElementById('sourcesList'),

      secCoach: document.getElementById('secCoach'),
      coachQuickChips: document.getElementById('coachQuickChips'),
      coachLog: document.getElementById('coachLog'),
      coachForm: document.getElementById('coachForm'),
      coachInput: document.getElementById('coachInput'),
      coachSendBtn: document.getElementById('coachSendBtn'),

      historySection: document.getElementById('historySection'),
      historyList: document.getElementById('historyList'),
      clearHistoryBtn: document.getElementById('clearHistoryBtn'),
    };

    // -----------------------------------------------------------------------
    // Preferences & Storage (default: A fondo)
    // -----------------------------------------------------------------------
    function loadDepth() {
      const saved = localStorage.getItem(DEPTH_KEY);
      if (saved === 'quick' || saved === 'standard' || saved === 'deep') return saved;
      return 'deep';
    }

    function setDepth(next) {
      state.depth = next;
      localStorage.setItem(DEPTH_KEY, next);
      syncDepthUI();
    }

    function syncDepthUI() {
      el.prefOptions.forEach((btn) => {
        const active = btn.dataset.depth === state.depth;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-checked', String(active));
      });
    }

    function depthLabel(depth) {
      if (depth === 'quick') return 'Rápido';
      if (depth === 'standard') return 'Completo';
      return 'A fondo';
    }

    function loadHistory() {
      try {
        const raw = localStorage.getItem(HISTORY_KEY) || localStorage.getItem(LEGACY_HISTORY_KEY) || '[]';
        const list = JSON.parse(raw);
        return Array.isArray(list) ? list : [];
      } catch (_) {
        return [];
      }
    }

    function saveHistory(list) {
      state.history = list.slice(0, 15);
      try {
        localStorage.setItem(HISTORY_KEY, JSON.stringify(state.history));
      } catch (_) {}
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

    async function fetchWithRetry(url, options, onWaking) {
      const maxAttempts = 4;
      let lastErr = null;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          const resp = await fetch(url, options);
          if ((resp.status === 502 || resp.status === 503 || resp.status === 504) && attempt < maxAttempts) {
            if (onWaking) onWaking(attempt);
            await sleep(4000, options.signal);
            continue;
          }
          return resp;
        } catch (err) {
          if (err && err.name === 'AbortError') throw err;
          lastErr = err;
          if (attempt < maxAttempts) {
            if (onWaking) onWaking(attempt);
            await sleep(3500, options.signal);
          }
        }
      }
      throw lastErr || new Error('El servidor está arrancando. Intenta de nuevo en unos segundos.');
    }

    // -----------------------------------------------------------------------
    // Server-Driven Percentage Loading Controller (0% -> 100%)
    // -----------------------------------------------------------------------
    function paintLoader(pct) {
      const clamped = Math.max(0, Math.min(100, Math.round(pct)));
      state.displayPct = clamped;
      el.loaderPct.textContent = String(clamped);
      el.loaderBarFill.style.width = `${clamped}%`;
      el.loaderRingFill.style.strokeDashoffset = String(RING_CIRCUMFERENCE * (1 - clamped / 100));

      el.lStep1.className = 'l-step ' + (clamped >= 55 ? 'done' : 'active');
      el.lStep2.className = 'l-step ' + (clamped >= 86 ? 'done' : clamped >= 50 ? 'active' : '');
      el.lStep3.className = 'l-step ' + (clamped >= 100 ? 'done' : clamped >= 82 ? 'active' : '');
    }

    function updateLoaderStage(serverPct, title, sub) {
      if (typeof serverPct === 'number' && serverPct > state.serverFloorPct) {
        state.serverFloorPct = serverPct;
        const ceiling = serverPct < 52 ? 50 : serverPct < 82 ? 80 : serverPct < 98 ? 96 : 100;
        state.targetPct = Math.max(state.targetPct, serverPct);
        state.stageCeiling = ceiling;
      }
      if (title) el.loaderStageTitle.textContent = title;
      if (sub) el.loaderStageSub.textContent = sub;
    }

    function startLoader(topic) {
      el.errorCard.classList.add('hidden');
      el.generateBtn.disabled = true;
      el.loaderTopicTag.textContent = topic;
      el.loaderStageTitle.textContent = 'Buscando datos actuales en vivo...';
      el.loaderStageSub.textContent = 'Consultando fuentes web verificadas al día de hoy.';
      el.loadingOverlay.classList.remove('hidden');

      state.displayPct = 0;
      state.serverFloorPct = 8;
      state.targetPct = 12;
      state.stageCeiling = 50;
      paintLoader(4);

      clearInterval(state.loaderTimer);
      state.loaderTimer = setInterval(() => {
        if (state.targetPct < (state.stageCeiling || 95)) {
          const step = state.targetPct < 45 ? 1.1 : 0.7;
          state.targetPct = Math.min(state.stageCeiling || 95, state.targetPct + step);
        }
        if (state.displayPct < state.targetPct) {
          const next = state.displayPct + Math.max(1, (state.targetPct - state.displayPct) * 0.28);
          paintLoader(Math.min(state.targetPct, next));
        }
      }, 220);
    }

    async function finishLoader(success) {
      clearInterval(state.loaderTimer);
      state.loaderTimer = null;
      if (success) {
        el.loaderStageTitle.textContent = 'Briefing listo';
        el.loaderStageSub.textContent = 'Mostrando tu dashboard actualizado.';
        paintLoader(100);
        await sleep(320);
      }
      el.loadingOverlay.classList.add('hidden');
      el.generateBtn.disabled = false;
    }

    function showError(msg) {
      el.errorText.textContent = msg;
      el.errorCard.classList.remove('hidden');
      el.errorCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }

    // -----------------------------------------------------------------------
    // Helpers
    // -----------------------------------------------------------------------
    function initials(name) {
      const words = String(name || '').trim().split(/\s+/).filter(Boolean);
      if (!words.length) return 'SR';
      if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
      return (words[0][0] + words[1][0]).toUpperCase();
    }

    function normalizeBand(band) {
      const b = String(band || '').toUpperCase();
      if (b.includes('ACTUAL')) return 'ACTUALIDAD';
      if (b.includes('CAT')) return 'CATÁLOGO';
      if (b.includes('HIST')) return 'HISTÓRICO';
      if (b.includes('GU')) return 'GUÍA';
      return 'ACTUALIDAD';
    }

    function bandLabelShort(band) {
      if (band === 'ALL') return 'Todo';
      if (band === 'ACTUALIDAD') return 'Actualidad';
      if (band === 'CATÁLOGO') return 'Catálogo';
      if (band === 'HISTÓRICO') return 'Histórico';
      if (band === 'GUÍA') return 'Guía';
      if (band === 'CONVERSACIÓN') return 'Conversación';
      return band;
    }

    function bandClass(band) {
      const b = String(band || '').toUpperCase();
      if (b.includes('ACTUAL')) return 'band-actual';
      if (b.includes('CAT')) return 'band-catalog';
      if (b.includes('HIST')) return 'band-historic';
      if (b.includes('GU')) return 'band-guide';
      return 'band-talk';
    }

    function groupColorClass(groupName, groupList) {
      const idx = Math.max(0, groupList.indexOf(groupName));
      return `p-${idx % 6}`;
    }

    function statusClass(status) {
      const s = String(status || '').toLowerCase();
      if (s === 'live' || s === 'en_vivo') return 'st-live';
      if (s === 'upcoming' || s === 'proxima' || s === 'próxima') return 'st-upcoming';
      if (s === 'released' || s === 'estreno') return 'st-released';
      if (s === 'record') return 'st-record';
      return '';
    }

    function statusPillText(status) {
      const s = String(status || '').toLowerCase();
      if (s === 'live' || s === 'en_vivo') return 'EN VIVO';
      if (s === 'upcoming' || s === 'proxima' || s === 'próxima') return 'PRÓXIMO';
      if (s === 'released' || s === 'estreno') return 'RECIENTE';
      if (s === 'record') return 'RÉCORD';
      return '';
    }

    function scoreStatusLabel(status) {
      const s = String(status || '').toLowerCase();
      if (s === 'live') return 'EN VIVO';
      if (s === 'upcoming') return 'PRÓXIMO';
      return 'FINAL';
    }

    function parseMetricNumber(val) {
      const s = String(val ?? '').trim();
      if (!s) return NaN;
      // Handle billions/millions shorthand like "$2.79B", "1.4M", "+24", "42 pts"
      let mult = 1;
      if (/\d\s*b\b/i.test(s) || /mil\s+millones/i.test(s)) mult = 1e9;
      else if (/\d\s*m\b/i.test(s) || /millones/i.test(s)) mult = 1e6;
      else if (/\d\s*k\b/i.test(s)) mult = 1e3;
      const cleaned = s.replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
      if (!cleaned) return NaN;
      return parseFloat(cleaned[0]) * mult;
    }

    function normSearch(s) {
      return String(s || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase();
    }

    function getWidgetState(secIdx) {
      if (!state.widgetState[secIdx]) {
        state.widgetState[secIdx] = {
          group: 'all',
          view: 'carousel',
          query: '',
          sortCol: null,
          sortDir: 'desc',
          expanded: false,
        };
      }
      return state.widgetState[secIdx];
    }

    function renderChatMarkdown(md) {
      const lines = String(md || '').replace(/\r\n/g, '\n').split('\n');
      let html = '';
      let inUl = false;
      const closeUl = () => {
        if (inUl) {
          html += '</ul>';
          inUl = false;
        }
      };
      const inline = (t) =>
        esc(t)
          .replace(/`([^`]+)`/g, '<code>$1</code>')
          .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
          .replace(/(^|[^*])\*([^*]+)\*(?!\*)/g, '$1<em>$2</em>');

      for (const raw of lines) {
        const line = raw.trim();
        if (!line) {
          closeUl();
          continue;
        }
        if (/^[-*•]\s+/.test(line)) {
          if (!inUl) {
            html += '<ul>';
            inUl = true;
          }
          html += `<li>${inline(line.replace(/^[-*•]\s+/, ''))}</li>`;
        } else {
          closeUl();
          html += `<p>${inline(line)}</p>`;
        }
      }
      closeUl();
      return html;
    }

    // -----------------------------------------------------------------------
    // Interactive Item Inspector Modal
    // -----------------------------------------------------------------------
    function openInspector(payload) {
      if (!payload || !payload.title) return;
      state.inspectItem = payload;

      el.detailEyebrow.textContent = payload.eyebrow || 'Detalle del elemento';
      el.detailTitle.textContent = payload.title;

      if (payload.subtitle) {
        el.detailSub.textContent = payload.subtitle;
        el.detailSub.classList.remove('hidden');
      } else {
        el.detailSub.classList.add('hidden');
      }

      if (payload.image) {
        el.detailVisual.classList.remove('hidden');
        el.detailVisual.classList.toggle('fit-contain', payload.imageFit === 'contain');
        el.detailVisual.innerHTML = `<img src="${esc(payload.image)}" alt="${esc(payload.title)}" referrerpolicy="no-referrer" />`;
      } else {
        el.detailVisual.classList.add('hidden');
        el.detailVisual.innerHTML = '';
      }

      const badges = (payload.badges || []).filter(Boolean);
      el.detailBadges.innerHTML = badges
        .map((b) => `<span class="detail-badge">${esc(b)}</span>`)
        .join('');

      el.detailBody.textContent = payload.detail || '';
      el.detailBody.classList.toggle('hidden', !payload.detail);

      const facts = Array.isArray(payload.facts) ? payload.facts.filter((f) => f && f.value) : [];
      if (facts.length) {
        el.detailFacts.classList.remove('hidden');
        el.detailFacts.innerHTML = facts
          .map(
            (f) => `
            <div class="detail-fact">
              <span class="detail-fact-label">${esc(f.label)}</span>
              <span class="detail-fact-val">${esc(f.value)}</span>
            </div>
          `
          )
          .join('');
      } else {
        el.detailFacts.classList.add('hidden');
        el.detailFacts.innerHTML = '';
      }

      el.detailBackdrop.classList.add('open');
      haptic(10);
    }

    function closeInspector() {
      el.detailBackdrop.classList.remove('open');
    }

    function inspectFromSectionItem(secIdx, itemIdx) {
      const sec = state.current?.briefing?.sections?.[secIdx];
      if (!sec) return;
      const type = sec.type;

      if (type === 'table') {
        const cols = Array.isArray(sec.columns) ? sec.columns : [];
        const row = sec.rows?.[itemIdx];
        if (!Array.isArray(row)) return;
        const isRankFirst = cols.length > 0 && /^#|^pos|^rank/i.test(String(cols[0]).trim());
        const primaryIdx = isRankFirst && cols.length > 1 ? 1 : 0;
        const title = String(row[primaryIdx] || row[0] || '');
        const img = sec.row_images?.[itemIdx] || '';
        const facts = cols.map((c, idx) => ({ label: c, value: String(row[idx] ?? '') }));
        openInspector({
          eyebrow: sec.title,
          title,
          subtitle: isRankFirst ? `Posición #${row[0]} en ${sec.title}` : sec.subtitle || '',
          image: img,
          imageFit: sec.row_image_fit || '',
          badges: [sec.band, isRankFirst ? `#${row[0]}` : ''].filter(Boolean),
          detail: '',
          facts,
          askPrompt: `Dame contexto actualizado y datos clave de experto sobre ${title} dentro de ${state.current.briefing?.topic || state.current.topic}.`,
        });
        return;
      }

      const it = sec.items?.[itemIdx];
      if (!it) return;

      if (type === 'releases') {
        openInspector({
          eyebrow: sec.title,
          title: it.title,
          subtitle: it.date || '',
          image: it.image || '',
          imageFit: it.image_fit || '',
          badges: [it.slot, statusPillText(it.status)].filter(Boolean),
          detail: it.detail || '',
          askPrompt: `Cuéntame lo más actual e importante sobre "${it.title}" (${it.slot || ''}, ${it.date || ''}).`,
        });
      } else if (type === 'carousel') {
        openInspector({
          eyebrow: sec.title,
          title: it.title,
          subtitle: it.subtitle || '',
          image: it.image || '',
          imageFit: it.image_fit || '',
          badges: [it.group, it.year, it.badge].filter(Boolean),
          detail: it.detail || '',
          askPrompt: `¿Por qué es clave "${it.title}" en ${state.current.briefing?.topic || state.current.topic}? Dame 3 datos concretos.`,
        });
      } else if (type === 'roster') {
        openInspector({
          eyebrow: sec.title,
          title: it.name,
          subtitle: it.role || '',
          image: it.image || '',
          imageFit: it.image_fit || '',
          badges: [it.group, it.tag].filter(Boolean),
          detail: it.detail || '',
          askPrompt: `Dame los datos clave actuales e históricos sobre ${it.name} en ${state.current.briefing?.topic || state.current.topic}.`,
        });
      } else if (type === 'spotlights') {
        openInspector({
          eyebrow: it.label || sec.title,
          title: it.value,
          subtitle: it.meta || '',
          image: it.image || '',
          imageFit: it.image_fit || '',
          badges: [sec.band, it.label].filter(Boolean),
          detail: it.detail || '',
          askPrompt: `Explícame a fondo por qué destaca ${it.value} (${it.label || ''}) hoy en ${state.current.briefing?.topic || state.current.topic}.`,
        });
      } else if (type === 'timeline') {
        openInspector({
          eyebrow: sec.title,
          title: it.title,
          subtitle: it.era || '',
          image: it.image || '',
          imageFit: it.image_fit || '',
          badges: [it.year, it.badge].filter(Boolean),
          detail: it.detail || '',
          askPrompt: `Explícame por qué el hito "${it.title}" (${it.year || ''}) cambió la historia de ${state.current.briefing?.topic || state.current.topic}.`,
        });
      } else if (type === 'news') {
        openInspector({
          eyebrow: it.source || 'Radar en vivo',
          title: it.title,
          subtitle: it.date || '',
          image: '',
          badges: ['EN VIVO', it.tag].filter(Boolean),
          detail: it.summary || '',
          askPrompt: `Amplíame el contexto actual de esta noticia: "${it.title}".`,
        });
      }
    }

    // -----------------------------------------------------------------------
    // 9 Polymorphic Interactive Widget Renderers
    // -----------------------------------------------------------------------
    function renderReleasesWidget(sec, secIdx) {
      const items = Array.isArray(sec.items) ? sec.items : [];
      return `
        <div class="releases-grid">
          ${items
            .map((it, i) => {
              const hasImg = Boolean(it.image);
              const fitCls = it.image_fit === 'contain' ? 'fit-contain' : '';
              return `
                <article class="release-card is-tappable ${statusClass(it.status)} ${hasImg ? 'has-poster' : ''}" data-inspect-sec="${secIdx}" data-inspect-idx="${i}" tabindex="0" role="button">
                  ${
                    hasImg
                      ? `<div class="release-poster ${fitCls}"><img src="${esc(it.image)}" alt="${esc(it.title)}" loading="lazy" referrerpolicy="no-referrer" /></div>`
                      : ''
                  }
                  <div class="release-body">
                    <div class="release-top">
                      <span class="release-slot">${esc(it.slot || 'Estreno')}</span>
                      ${it.date ? `<span class="release-date">${esc(it.date)}</span>` : ''}
                    </div>
                    <h4 class="release-title">${esc(it.title)}</h4>
                    ${it.detail ? `<p class="release-detail">${esc(it.detail)}</p>` : ''}
                  </div>
                </article>
              `;
            })
            .join('')}
        </div>
      `;
    }

    function renderNewsWidget(sec, secIdx) {
      const items = Array.isArray(sec.items) ? sec.items : [];
      return `
        <div class="news-grid">
          ${items
            .map(
              (it, i) => `
              <article class="news-card is-tappable" data-inspect-sec="${secIdx}" data-inspect-idx="${i}" tabindex="0" role="button">
                <div class="news-top">
                  <span class="news-source">
                    <span class="news-dot" aria-hidden="true"></span>
                    ${esc(it.source || 'En vivo')}
                  </span>
                  <span class="news-meta-right">
                    ${it.tag ? `<span class="news-tag">${esc(it.tag)}</span>` : ''}
                    ${it.date ? `<span class="news-date">${esc(it.date)}</span>` : ''}
                  </span>
                </div>
                <h4 class="news-title">${esc(it.title)}</h4>
                ${it.summary ? `<p class="news-summary">${esc(it.summary)}</p>` : ''}
              </article>
            `
            )
            .join('')}
        </div>
      `;
    }

    function renderScoreboardWidget(sec) {
      const items = Array.isArray(sec.items) ? sec.items : [];
      return `
        <div class="score-grid">
          ${items
            .map(
              (it) => `
              <article class="score-card">
                <div class="score-top">
                  <span class="score-tag">${esc(it.tag || 'Resultado')}</span>
                  <span class="score-badge ${statusClass(it.status)}">${scoreStatusLabel(it.status)}</span>
                </div>
                <div class="score-match">
                  <span class="score-side">
                    ${it.left_logo ? `<img class="score-crest" src="${esc(it.left_logo)}" alt="" loading="lazy" referrerpolicy="no-referrer" />` : ''}
                    <span class="score-team">${esc(it.left)}</span>
                  </span>
                  <span class="score-pill">${esc(it.score || 'vs')}</span>
                  <span class="score-side right">
                    <span class="score-team right">${esc(it.right)}</span>
                    ${it.right_logo ? `<img class="score-crest" src="${esc(it.right_logo)}" alt="" loading="lazy" referrerpolicy="no-referrer" />` : ''}
                  </span>
                </div>
                ${it.note ? `<p class="score-note">${esc(it.note)}</p>` : ''}
              </article>
            `
            )
            .join('')}
        </div>
      `;
    }

    function renderTableWidget(sec, secIdx) {
      const cols = Array.isArray(sec.columns) ? sec.columns : [];
      const rawRows = Array.isArray(sec.rows) ? sec.rows : [];
      const rowImages = Array.isArray(sec.row_images) ? sec.row_images : [];
      const isLogoFit = sec.row_image_fit === 'contain';
      const numSet = new Set(Array.isArray(sec.numeric_cols) ? sec.numeric_cols : []);
      const highlightTop = Number(sec.highlight_top || 0);
      const isRankFirst = cols.length > 0 && /^#|^pos|^rank/i.test(String(cols[0]).trim());
      const lastColIdx = cols.length - 1;
      const ws = getWidgetState(secIdx);

      // Pair each row with its original index so image lookup & inspector stay accurate after sort/filter
      let indexed = rawRows.map((cells, origIdx) => ({
        cells: Array.isArray(cells) ? cells : [],
        origIdx,
        img: rowImages[origIdx] || '',
      }));

      // Filter by inline search query
      const q = normSearch(ws.query);
      if (q) {
        indexed = indexed.filter((r) => normSearch(r.cells.join(' ')).includes(q));
      }

      // Sort if user clicked a column header
      if (ws.sortCol !== null && ws.sortCol >= 0 && ws.sortCol < cols.length) {
        const sc = ws.sortCol;
        const dir = ws.sortDir === 'asc' ? 1 : -1;
        indexed = indexed.slice().sort((a, b) => {
          const av = a.cells[sc] ?? '';
          const bv = b.cells[sc] ?? '';
          const an = parseMetricNumber(av);
          const bn = parseMetricNumber(bv);
          if (!Number.isNaN(an) && !Number.isNaN(bn)) return (an - bn) * dir;
          return String(av).localeCompare(String(bv), 'es') * dir;
        });
      }

      // Compute max value for subtle visual progress bar on the last numeric column (if >= 3 positive values)
      let barCol = -1;
      let barMax = 0;
      if (numSet.has(lastColIdx) && !(isRankFirst && lastColIdx === 0) && rawRows.length >= 3) {
        const vals = rawRows.map((r) => parseMetricNumber(r?.[lastColIdx])).filter((n) => !Number.isNaN(n) && n > 0);
        if (vals.length >= Math.ceil(rawRows.length * 0.6)) {
          barCol = lastColIdx;
          barMax = Math.max(...vals);
        }
      }

      const isLongTable = indexed.length > 10 && !q && !ws.expanded;
      const visibleRows = isLongTable ? indexed.slice(0, 10) : indexed;

      const searchBarHtml =
        rawRows.length > 8
          ? `
            <div class="widget-search-bar">
              <svg class="w-search-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
              <input class="widget-search-input" type="search" value="${esc(ws.query)}" placeholder="Filtrar en esta tabla (${rawRows.length})..." data-wsearch="${secIdx}" aria-label="Filtrar tabla" />
              ${ws.query ? `<button class="w-search-clear" type="button" data-wsearch-clear="${secIdx}" aria-label="Limpiar filtro">✕</button>` : ''}
            </div>
          `
          : '';

      const expandBarHtml =
        indexed.length > 10 && !q
          ? `
            <div class="table-foot">
              <button class="table-expand-btn" type="button" data-wexpand="${secIdx}">
                ${ws.expanded ? 'Mostrar solo Top 10' : `Ver tabla completa (${indexed.length} filas) ↓`}
              </button>
            </div>
          `
          : '';

      return `
        ${searchBarHtml}
        <div class="table-shell">
          <div class="table-scroll">
            <table class="data-table">
              <thead>
                <tr>
                  ${cols
                    .map((c, idx) => {
                      const isNum = numSet.has(idx) && !(isRankFirst && idx === 0);
                      const isSorted = ws.sortCol === idx;
                      const arrow = isSorted ? (ws.sortDir === 'asc' ? ' ▲' : ' ▼') : '';
                      return `<th class="${isNum ? 'num' : ''} is-sortable ${isSorted ? 'sorted' : ''}" data-wsort-sec="${secIdx}" data-wsort-col="${idx}">${esc(c)}${arrow}</th>`;
                    })
                    .join('')}
                </tr>
              </thead>
              <tbody>
                ${
                  visibleRows.length
                    ? visibleRows
                        .map((item, vIdx) => {
                          const cells = item.cells;
                          const rankPos = ws.sortCol === null && !q ? item.origIdx : vIdx;
                          const trClass =
                            rankPos === 0 && highlightTop > 0
                              ? 'rank-1'
                              : rankPos < highlightTop
                              ? 'top-zone'
                              : '';
                          const thumbUrl = item.img;
                          return `
                            <tr class="${trClass} is-tappable-row" data-inspect-sec="${secIdx}" data-inspect-idx="${item.origIdx}">
                              ${cells
                                .map((val, cIdx) => {
                                  if (isRankFirst && cIdx === 0) {
                                    const badgeCls =
                                      item.origIdx === 0
                                        ? 'r1'
                                        : item.origIdx === 1
                                        ? 'r2'
                                        : item.origIdx === 2
                                        ? 'r3'
                                        : '';
                                    return `<td><span class="rank-badge ${badgeCls}">${esc(val)}</span></td>`;
                                  }
                                  const isPrimary = (isRankFirst && cIdx === 1) || (!isRankFirst && cIdx === 0);
                                  const isNum = numSet.has(cIdx);
                                  const cls = [
                                    isNum ? 'num' : '',
                                    isPrimary ? 'col-primary' : '',
                                    isNum && cIdx === lastColIdx ? 'col-last-num' : '',
                                  ]
                                    .filter(Boolean)
                                    .join(' ');
                                  if (isPrimary && thumbUrl) {
                                    const imgCls = isLogoFit ? 'tbl-thumb' : 'tbl-thumb poster';
                                    return `<td class="${cls}"><span class="tbl-entity"><img class="${imgCls}" src="${esc(thumbUrl)}" alt="" loading="lazy" referrerpolicy="no-referrer" /><span>${esc(val)}</span></span></td>`;
                                  }
                                  if (cIdx === barCol && barMax > 0) {
                                    const n = parseMetricNumber(val);
                                    const pct = !Number.isNaN(n) && n > 0 ? Math.max(6, Math.min(100, Math.round((n / barMax) * 100))) : 0;
                                    return `
                                      <td class="${cls}">
                                        <div class="tbl-metric-wrap">
                                          <span>${esc(val)}</span>
                                          ${pct > 0 ? `<progress class="tbl-bar" max="100" value="${pct}" aria-hidden="true"></progress>` : ''}
                                        </div>
                                      </td>
                                    `;
                                  }
                                  return `<td class="${cls}">${esc(val)}</td>`;
                                })
                                .join('')}
                            </tr>
                          `;
                        })
                        .join('')
                    : `<tr><td colspan="${Math.max(1, cols.length)}" class="table-empty">Sin coincidencias para "${esc(ws.query)}"</td></tr>`
                }
              </tbody>
            </table>
          </div>
          ${expandBarHtml}
        </div>
      `;
    }

    function renderCarouselBody(sec, secIdx) {
      const items = Array.isArray(sec.items) ? sec.items : [];
      const groups = Array.from(new Set(items.map((it) => it.group).filter(Boolean)));
      const ws = getWidgetState(secIdx);
      const q = normSearch(ws.query);

      const filtered = items
        .map((it, origIdx) => ({ it, origIdx }))
        .filter(({ it }) => (ws.group === 'all' ? true : it.group === ws.group))
        .filter(({ it }) => (!q ? true : normSearch([it.title, it.subtitle, it.group, it.year, it.detail].join(' ')).includes(q)));

      const filterHtml =
        groups.length > 1
          ? `
            <div class="filter-rail">
              <button class="filter-chip ${ws.group === 'all' ? 'active' : ''}" type="button" data-wsec="${secIdx}" data-wgroup="all">Todas (${items.length})</button>
              ${groups
                .map((g) => {
                  const count = items.filter((it) => it.group === g).length;
                  return `<button class="filter-chip ${ws.group === g ? 'active' : ''}" type="button" data-wsec="${secIdx}" data-wgroup="${esc(g)}">${esc(g)} (${count})</button>`;
                })
                .join('')}
            </div>
          `
          : '';

      const searchBarHtml =
        items.length > 8
          ? `
            <div class="widget-search-bar">
              <svg class="w-search-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
              <input class="widget-search-input" type="search" value="${esc(ws.query)}" placeholder="Buscar en ${esc(sec.title)}..." data-wsearch="${secIdx}" aria-label="Buscar en catálogo" />
              ${ws.query ? `<button class="w-search-clear" type="button" data-wsearch-clear="${secIdx}" aria-label="Limpiar filtro">✕</button>` : ''}
            </div>
          `
          : '';

      if (!filtered.length) {
        return `${filterHtml}${searchBarHtml}<div class="empty-filter-msg">Sin resultados para "${esc(ws.query)}".</div>`;
      }

      if (ws.view === 'list') {
        return `
          ${filterHtml}
          ${searchBarHtml}
          <div class="catalog-list">
            ${filtered
              .map(({ it, origIdx }, i) => {
                const pCls = groups.length ? groupColorClass(it.group, groups) : 'p-2';
                const num = it.num || String(i + 1).padStart(2, '0');
                const thumbCls = it.image_fit === 'contain' ? 'catalog-list-thumb fit-contain' : 'catalog-list-thumb';
                return `
                  <div class="catalog-list-row is-tappable ${pCls}" data-inspect-sec="${secIdx}" data-inspect-idx="${origIdx}" tabindex="0" role="button">
                    ${
                      it.image
                        ? `<img class="${thumbCls}" src="${esc(it.image)}" alt="${esc(it.title)}" loading="lazy" referrerpolicy="no-referrer" />`
                        : `<span class="cat-num">#${esc(num)}</span>`
                    }
                    <div class="catalog-list-main">
                      <div class="catalog-list-title">${esc(it.title)}</div>
                      <div class="catalog-list-sub">${esc([it.group, it.subtitle, it.detail].filter(Boolean).join(' · '))}</div>
                    </div>
                    ${it.year ? `<span class="cat-year">${esc(it.year)}</span>` : ''}
                  </div>
                `;
              })
              .join('')}
          </div>
        `;
      }

      return `
        ${filterHtml}
        ${searchBarHtml}
        <div class="carousel-stage">
          <button class="carousel-arrow prev" type="button" data-cscroll-sec="${secIdx}" data-cscroll-dir="-1" aria-label="Anterior">‹</button>
          <div class="h-carousel" data-crail="${secIdx}">
            ${filtered
              .map(({ it, origIdx }, i) => {
                const pCls = groups.length ? groupColorClass(it.group, groups) : 'p-2';
                const num = it.num || String(i + 1).padStart(2, '0');
                const fitCls = it.image_fit === 'contain' ? 'fit-contain' : '';

                if (it.image) {
                  return `
                    <article class="catalog-card has-poster is-tappable ${pCls}" data-inspect-sec="${secIdx}" data-inspect-idx="${origIdx}" tabindex="0" role="button">
                      <div class="cat-poster-wrap ${fitCls}">
                        <img class="cat-poster-img" src="${esc(it.image)}" alt="${esc(it.title)}" loading="lazy" referrerpolicy="no-referrer" />
                        <div class="cat-poster-overlay">
                          <span class="cat-poster-pill">#${esc(num)}${it.group ? ` · ${esc(it.group)}` : ''}</span>
                          ${it.year ? `<span class="cat-poster-pill">${esc(it.year)}</span>` : ''}
                        </div>
                      </div>
                      <div class="cat-card-body">
                        <div>
                          <h4 class="cat-title">${esc(it.title)}</h4>
                          ${it.subtitle ? `<p class="cat-sub">${esc(it.subtitle)}</p>` : ''}
                        </div>
                        ${it.detail ? `<p class="cat-detail">${esc(it.detail)}</p>` : ''}
                        ${it.badge ? `<span class="cat-badge">${esc(it.badge)}</span>` : ''}
                      </div>
                    </article>
                  `;
                }

                return `
                  <article class="catalog-card is-tappable ${pCls}" data-inspect-sec="${secIdx}" data-inspect-idx="${origIdx}" tabindex="0" role="button">
                    <div>
                      <div class="cat-top">
                        <span class="cat-meta-left">
                          <span class="cat-num">#${esc(num)}</span>
                          ${it.group ? `<span class="cat-group-pill">${esc(it.group)}</span>` : ''}
                        </span>
                        ${it.year ? `<span class="cat-year">${esc(it.year)}</span>` : ''}
                      </div>
                      <h4 class="cat-title">${esc(it.title)}</h4>
                      ${it.subtitle ? `<p class="cat-sub">${esc(it.subtitle)}</p>` : ''}
                    </div>
                    ${it.detail ? `<p class="cat-detail">${esc(it.detail)}</p>` : ''}
                    ${it.badge ? `<span class="cat-badge">${esc(it.badge)}</span>` : ''}
                  </article>
                `;
              })
              .join('')}
          </div>
          <button class="carousel-arrow next" type="button" data-cscroll-sec="${secIdx}" data-cscroll-dir="1" aria-label="Siguiente">›</button>
        </div>
      `;
    }

    function renderRosterBody(sec, secIdx) {
      const items = Array.isArray(sec.items) ? sec.items : [];
      const groups = Array.from(new Set(items.map((it) => it.group).filter(Boolean)));
      const ws = getWidgetState(secIdx);
      const q = normSearch(ws.query);

      const filtered = items
        .map((it, origIdx) => ({ it, origIdx }))
        .filter(({ it }) => (ws.group === 'all' ? true : it.group === ws.group))
        .filter(({ it }) => (!q ? true : normSearch([it.name, it.role, it.group, it.tag, it.detail].join(' ')).includes(q)));

      const filterHtml =
        groups.length > 1
          ? `
            <div class="filter-rail">
              <button class="filter-chip ${ws.group === 'all' ? 'active' : ''}" type="button" data-wsec="${secIdx}" data-wgroup="all">Todos (${items.length})</button>
              ${groups
                .map((g) => {
                  const count = items.filter((it) => it.group === g).length;
                  return `<button class="filter-chip ${ws.group === g ? 'active' : ''}" type="button" data-wsec="${secIdx}" data-wgroup="${esc(g)}">${esc(g)} (${count})</button>`;
                })
                .join('')}
            </div>
          `
          : '';

      const searchBarHtml =
        items.length > 8
          ? `
            <div class="widget-search-bar">
              <svg class="w-search-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
              <input class="widget-search-input" type="search" value="${esc(ws.query)}" placeholder="Buscar en directorio (${items.length})..." data-wsearch="${secIdx}" aria-label="Buscar en directorio" />
              ${ws.query ? `<button class="w-search-clear" type="button" data-wsearch-clear="${secIdx}" aria-label="Limpiar filtro">✕</button>` : ''}
            </div>
          `
          : '';

      if (!filtered.length) {
        return `${filterHtml}${searchBarHtml}<div class="empty-filter-msg">Sin resultados para "${esc(ws.query)}".</div>`;
      }

      return `
        ${filterHtml}
        ${searchBarHtml}
        <div class="roster-grid">
          ${filtered
            .map(({ it, origIdx }) => {
              const pCls = groups.length ? groupColorClass(it.group, groups) : 'p-2';
              const fitCls = it.image_fit === 'contain' ? 'fit-contain' : '';
              return `
                <article class="roster-card is-tappable ${pCls}" data-inspect-sec="${secIdx}" data-inspect-idx="${origIdx}" tabindex="0" role="button">
                  ${
                    it.image
                      ? `
                        <span class="roster-media ${fitCls}">
                          <span class="roster-fallback" aria-hidden="true">${esc(initials(it.name))}</span>
                          <img class="roster-photo" src="${esc(it.image)}" alt="${esc(it.name)}" loading="lazy" referrerpolicy="no-referrer" />
                        </span>
                      `
                      : `<span class="roster-avatar" aria-hidden="true">${esc(initials(it.name))}</span>`
                  }
                  <div class="roster-body">
                    <div class="roster-head">
                      <span class="roster-name">${esc(it.name)}</span>
                      ${it.tag ? `<span class="roster-tag">${esc(it.tag)}</span>` : ''}
                    </div>
                    ${it.role ? `<span class="roster-role">${esc(it.role)}</span>` : ''}
                    ${it.detail ? `<p class="roster-detail">${esc(it.detail)}</p>` : ''}
                  </div>
                </article>
              `;
            })
            .join('')}
        </div>
      `;
    }

    function renderSpotlightsWidget(sec, secIdx) {
      const items = Array.isArray(sec.items) ? sec.items : [];
      return `
        <div class="spotlights-grid">
          ${items
            .map((it, i) => {
              const thumbCls = it.image_fit === 'contain' ? 'spot-thumb fit-contain' : 'spot-thumb';
              return `
                <article class="spot-card is-tappable" data-inspect-sec="${secIdx}" data-inspect-idx="${i}" tabindex="0" role="button">
                  <div class="spot-head-row">
                    ${it.image ? `<img class="${thumbCls}" src="${esc(it.image)}" alt="${esc(it.value)}" loading="lazy" referrerpolicy="no-referrer" />` : ''}
                    <div class="spot-head-copy">
                      <div class="spot-top">
                        <span class="spot-label">${esc(it.label)}</span>
                        ${it.meta ? `<span class="spot-meta">${esc(it.meta)}</span>` : ''}
                      </div>
                      <div class="spot-value">${esc(it.value)}</div>
                    </div>
                  </div>
                  ${it.detail ? `<p class="spot-detail">${esc(it.detail)}</p>` : ''}
                </article>
              `;
            })
            .join('')}
        </div>
      `;
    }

    function renderTimelineWidget(sec, secIdx) {
      const items = Array.isArray(sec.items) ? sec.items : [];
      return `
        <div class="timeline-list">
          ${items
            .map((it, i) => {
              const thumbCls = it.image_fit === 'contain' ? 'tl-thumb fit-contain' : 'tl-thumb';
              return `
                <article class="tl-item is-tappable" data-inspect-sec="${secIdx}" data-inspect-idx="${i}" tabindex="0" role="button">
                  <div class="tl-rail" aria-hidden="true">
                    <span class="tl-node"></span>
                    <span class="tl-stem"></span>
                  </div>
                  <div class="tl-card">
                    <div class="tl-top">
                      <span class="tl-year">${esc(it.year || String(i + 1))}</span>
                      ${it.era ? `<span class="tl-era">${esc(it.era)}</span>` : ''}
                      ${it.badge ? `<span class="tl-badge">${esc(it.badge)}</span>` : ''}
                    </div>
                    <div class="tl-main">
                      <div class="tl-copy">
                        <h4 class="tl-title">${esc(it.title)}</h4>
                        ${it.detail ? `<p class="tl-detail">${esc(it.detail)}</p>` : ''}
                      </div>
                      ${it.image ? `<img class="${thumbCls}" src="${esc(it.image)}" alt="${esc(it.title)}" loading="lazy" referrerpolicy="no-referrer" />` : ''}
                    </div>
                  </div>
                </article>
              `;
            })
            .join('')}
        </div>
      `;
    }

    function renderGuideWidget(sec) {
      const groups = Array.isArray(sec.groups) ? sec.groups : [];
      return `
        <div class="guide-grid">
          ${groups
            .map(
              (g, gIdx) => `
              <article class="guide-card">
                <div class="guide-card-head">
                  <span class="guide-num">${String(gIdx + 1).padStart(2, '0')}</span>
                  <h4 class="guide-card-title">${esc(g.title)}</h4>
                </div>
                <div class="guide-items">
                  ${(Array.isArray(g.items) ? g.items : [])
                    .map(
                      (it) => `
                      <div class="guide-row">
                        <span class="guide-term">${esc(it.term)}</span>
                        <p class="guide-detail">${esc(it.detail)}</p>
                      </div>
                    `
                    )
                    .join('')}
                </div>
              </article>
            `
            )
            .join('')}
        </div>
      `;
    }

    function renderSectionInner(sec, secIdx) {
      const type = sec.type;
      const ws = getWidgetState(secIdx);
      const count =
        type === 'table'
          ? (sec.rows || []).length
          : type === 'guide'
          ? (sec.groups || []).length
          : (sec.items || []).length;

      let rightControl = '';
      if (type === 'carousel') {
        rightControl = `
          <div class="widget-head-right">
            <span class="mono-tag">${count}</span>
            <button class="btn btn-ghost btn-sm" type="button" data-wview="${secIdx}">
              ${ws.view === 'list' ? 'Vista carrusel' : 'Ver lista'}
            </button>
          </div>
        `;
      } else if (count > 0) {
        rightControl = `<span class="mono-tag">${count}</span>`;
      }

      let bodyHtml = '';
      if (type === 'releases') bodyHtml = renderReleasesWidget(sec, secIdx);
      else if (type === 'news') bodyHtml = renderNewsWidget(sec, secIdx);
      else if (type === 'scoreboard') bodyHtml = renderScoreboardWidget(sec);
      else if (type === 'table') bodyHtml = renderTableWidget(sec, secIdx);
      else if (type === 'carousel') bodyHtml = renderCarouselBody(sec, secIdx);
      else if (type === 'roster') bodyHtml = renderRosterBody(sec, secIdx);
      else if (type === 'spotlights') bodyHtml = renderSpotlightsWidget(sec, secIdx);
      else if (type === 'timeline') bodyHtml = renderTimelineWidget(sec, secIdx);
      else if (type === 'guide') bodyHtml = renderGuideWidget(sec);

      return `
        <div class="widget-head">
          <div>
            ${sec.band ? `<span class="widget-eyebrow">${esc(sec.band)}</span>` : ''}
            <h3 class="widget-title">${esc(sec.title)}</h3>
            ${sec.subtitle ? `<p class="widget-sub">${esc(sec.subtitle)}</p>` : ''}
          </div>
          ${rightControl}
        </div>
        ${bodyHtml}
      `;
    }

    function rerenderSection(secIdx, preserveFocus) {
      const sections = state.current?.briefing?.sections || [];
      const sec = sections[secIdx];
      const node = document.getElementById(`dynSec_${secIdx}`);
      if (!sec || !node) return;

      let focusSelStart = null;
      if (preserveFocus && document.activeElement?.matches(`[data-wsearch="${secIdx}"]`)) {
        focusSelStart = document.activeElement.selectionStart;
      }

      node.innerHTML = renderSectionInner(sec, secIdx);

      if (focusSelStart !== null) {
        const inp = node.querySelector(`[data-wsearch="${secIdx}"]`);
        if (inp) {
          inp.focus();
          try {
            inp.setSelectionRange(focusSelStart, focusSelStart);
          } catch (_) {}
        }
      }
    }

    // -----------------------------------------------------------------------
    // Interactive Band Filter + Quick-Jump Nav Controller
    // -----------------------------------------------------------------------
    function applyBandFilter(band) {
      state.activeBand = band || 'ALL';
      const sections = state.current?.briefing?.sections || [];

      // Update band tab active states
      el.bandTabs.querySelectorAll('.band-tab').forEach((btn) => {
        const active = btn.dataset.band === state.activeBand;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', String(active));
      });

      const showDynamic = state.activeBand !== 'CONVERSACIÓN';
      const showTalk = state.activeBand === 'ALL' || state.activeBand === 'CONVERSACIÓN';

      el.dynamicSections.classList.toggle('hidden', !showDynamic);
      el.talkBandWrap.classList.toggle('hidden', !showTalk);

      // Filter individual dynamic sections and band dividers
      const visibleNav = [];
      if (showDynamic) {
        el.dynamicSections.querySelectorAll('[data-band-owner]').forEach((node) => {
          const owner = node.dataset.bandOwner;
          const visible = state.activeBand === 'ALL' || owner === state.activeBand;
          node.classList.toggle('hidden', !visible);
        });

        sections.forEach((sec, idx) => {
          const owner = normalizeBand(sec.band);
          if (state.activeBand === 'ALL' || owner === state.activeBand) {
            visibleNav.push({ id: `dynSec_${idx}`, label: sec.nav_label || sec.title });
          }
        });
      }

      if (showTalk) {
        const b = state.current?.briefing || {};
        if (b.vocabulary?.length) visibleNav.push({ id: 'secVocab', label: 'Glosario' });
        if (b.icebreakers?.length) visibleNav.push({ id: 'secIce', label: 'Rompe-hielo' });
        if (b.smart_questions?.length) visibleNav.push({ id: 'secQuestions', label: 'Preguntas' });
        if (b.classic_debates?.length) visibleNav.push({ id: 'secDebates', label: 'Debates' });
        visibleNav.push({ id: 'secCoach', label: 'Asesor IA' });
      }

      // Rebuild quick-jump rail for the visible sections
      el.dashNav.classList.toggle('hidden', visibleNav.length < 2);
      el.dashNav.innerHTML = visibleNav
        .map(
          (n, i) =>
            `<button class="nav-pill ${i === 0 ? 'active' : ''}" type="button" data-jump="${esc(n.id)}">${esc(n.label)}</button>`
        )
        .join('');
      setupNavObserver(visibleNav);
    }

    function buildBandTabs(sections, b) {
      const counts = {
        ACTUALIDAD: 0,
        CATÁLOGO: 0,
        HISTÓRICO: 0,
        GUÍA: 0,
      };
      sections.forEach((sec) => {
        const key = normalizeBand(sec.band);
        counts[key] = (counts[key] || 0) + 1;
      });
      const talkCount =
        (b.vocabulary?.length ? 1 : 0) +
        (b.icebreakers?.length ? 1 : 0) +
        (b.smart_questions?.length ? 1 : 0) +
        (b.classic_debates?.length ? 1 : 0) +
        1; // + coach

      const tabs = [{ key: 'ALL', label: 'Todo', count: sections.length + talkCount, cls: '' }];
      BAND_ORDER.forEach((bk) => {
        if (counts[bk] > 0) {
          tabs.push({ key: bk, label: bandLabelShort(bk), count: counts[bk], cls: bandClass(bk) });
        }
      });
      tabs.push({ key: 'CONVERSACIÓN', label: 'Conversación', count: talkCount, cls: 'band-talk' });

      el.bandTabs.innerHTML = tabs
        .map(
          (t) => `
          <button class="band-tab ${t.cls} ${t.key === 'ALL' ? 'active' : ''}" type="button" role="tab" aria-selected="${t.key === 'ALL' ? 'true' : 'false'}" data-band="${esc(t.key)}">
            ${t.key !== 'ALL' ? '<span class="band-tab-dot" aria-hidden="true"></span>' : ''}
            <span>${esc(t.label)}</span>
            <span class="band-tab-count">${t.count}</span>
          </button>
        `
        )
        .join('');
    }

    // -----------------------------------------------------------------------
    // Unified Dynamic Dashboard Renderer
    // -----------------------------------------------------------------------
    function renderDashboard(record, saveToRecents) {
      const b = record.briefing || {};
      state.current = { ...record, chatHistory: [] };
      state.widgetState = {};
      state.activeBand = 'ALL';
      state.activeVocabIndex = 0;
      state.showAllVocab = false;

      document.body.classList.add('has-dashboard');

      // 1. Live Hero + Takeaways + Pulse Bento
      el.dashAsOf.textContent = b.as_of || 'En vivo';
      el.dashCat.textContent = b.category || 'Briefing de experto';
      el.dashDepthTag.textContent = depthLabel(record.depth);
      el.dashTitle.textContent = b.topic || record.topic;
      el.dashPitch.textContent = b.elevator_pitch || '';

      if (b.hero_image) {
        el.dashHeroVisual.classList.remove('hidden');
        el.dashHeroVisual.classList.toggle('fit-contain', b.hero_image_fit === 'contain');
        el.dashHeroVisual.innerHTML = `<img src="${esc(b.hero_image)}" alt="${esc(b.topic || record.topic)}" referrerpolicy="no-referrer" />`;
      } else {
        el.dashHeroVisual.classList.add('hidden');
        el.dashHeroVisual.innerHTML = '';
      }

      // Executive "En 30 segundos" Takeaways Strip
      const takeaways = Array.isArray(b.key_takeaways) ? b.key_takeaways.filter((t) => t && t.text) : [];
      el.dashTakeaways.classList.toggle('hidden', !takeaways.length);
      el.dashTakeaways.innerHTML = takeaways
        .slice(0, 3)
        .map(
          (t, i) => `
          <div class="takeaway-item tk-${i}">
            <span class="takeaway-label">${esc(t.label || (i === 0 ? 'Lo clave hoy' : i === 1 ? 'Dato clave' : 'Qué sigue'))}</span>
            <p class="takeaway-text">${esc(t.text)}</p>
          </div>
        `
        )
        .join('');

      const pulseCards = Array.isArray(b.pulse_cards) ? b.pulse_cards : [];
      el.dashPulseGrid.classList.toggle('hidden', !pulseCards.length);
      el.dashPulseGrid.innerHTML = pulseCards
        .slice(0, 6)
        .map((p) => {
          const pill = statusPillText(p.status);
          return `
            <div class="pulse-card ${statusClass(p.status)}">
              <div class="pulse-top">
                <span class="pulse-label">${esc(p.label)}</span>
                ${pill ? `<span class="pulse-status-dot" title="${esc(pill)}" aria-hidden="true"></span>` : ''}
              </div>
              <span class="pulse-value">${esc(p.value)}</span>
              ${p.sub ? `<span class="pulse-sub">${esc(p.sub)}</span>` : ''}
            </div>
          `;
        })
        .join('');

      // 2. Dynamic Sections ordered cleanly by band
      const rawSections = Array.isArray(b.sections) ? b.sections : [];
      const sections = rawSections.slice().sort((a, c) => {
        const ia = BAND_ORDER.indexOf(normalizeBand(a.band));
        const ic = BAND_ORDER.indexOf(normalizeBand(c.band));
        return (ia === -1 ? 99 : ia) - (ic === -1 ? 99 : ic);
      });
      b.sections = sections;

      let lastBand = '';
      const chunks = [];

      sections.forEach((sec, idx) => {
        getWidgetState(idx);
        const ownerBand = normalizeBand(sec.band);
        if (ownerBand !== lastBand) {
          lastBand = ownerBand;
          chunks.push(`
            <div class="band-divider ${bandClass(ownerBand)}" data-band-owner="${esc(ownerBand)}">
              <span class="band-dot" aria-hidden="true"></span>
              <span class="band-label">${esc(ownerBand)}</span>
              <span class="band-line" aria-hidden="true"></span>
            </div>
          `);
        }
        const domId = `dynSec_${idx}`;
        chunks.push(`
          <section id="${domId}" class="widget-block" data-nav-section="${domId}" data-band-owner="${esc(ownerBand)}">
            ${renderSectionInner(sec, idx)}
          </section>
        `);
      });

      el.dynamicSections.innerHTML = chunks.join('');

      // 3. Vocabulary
      const vocab = Array.isArray(b.vocabulary) ? b.vocabulary : [];
      el.secVocab.classList.toggle('hidden', !vocab.length);
      if (vocab.length) renderVocabulary(vocab);

      // 4. Icebreakers
      const icebreakers = Array.isArray(b.icebreakers) ? b.icebreakers : [];
      el.secIce.classList.toggle('hidden', !icebreakers.length);
      el.iceCarousel.innerHTML = icebreakers
        .map(
          (item, idx) => `
          <div class="ice-slide">
            <p class="ice-quote">“${esc(item.line)}”</p>
            <div class="ice-foot">
              <p class="ice-why">${esc(item.why || '')}</p>
              <button class="mini-copy-btn" type="button" data-copy-ice="${idx}">Copiar</button>
            </div>
          </div>
        `
        )
        .join('');
      el.iceDots.innerHTML = icebreakers
        .map((_, idx) => `<span class="c-dot ${idx === 0 ? 'active' : ''}"></span>`)
        .join('');

      // 5. Smart Questions & Avoid
      const questions = Array.isArray(b.smart_questions) ? b.smart_questions : [];
      el.secQuestions.classList.toggle('hidden', !questions.length);
      el.questionsList.innerHTML = questions
        .map(
          (q, i) => `
          <button class="q-row" type="button" data-copy-q="${i}" title="Toca para copiar">
            <span class="row-num">${String(i + 1).padStart(2, '0')}</span>
            <span>${esc(q)}</span>
          </button>
        `
        )
        .join('');

      const avoid = Array.isArray(b.avoid_saying) ? b.avoid_saying : [];
      el.secAvoid.classList.toggle('hidden', !avoid.length);
      el.avoidList.innerHTML = avoid
        .map(
          (a) => `
          <div class="avoid-item">
            <span class="avoid-x">✕</span>
            <span>${esc(a)}</span>
          </div>
        `
        )
        .join('');

      // 6. Debates
      const debates = Array.isArray(b.classic_debates) ? b.classic_debates : [];
      el.secDebates.classList.toggle('hidden', !debates.length);
      el.debatesCarousel.innerHTML = debates
        .map(
          (d) => `
          <div class="debate-slide">
            <h4 class="debate-title">${esc(d.debate)}</h4>
            <p class="debate-angle">${esc(d.angle)}</p>
          </div>
        `
        )
        .join('');

      // 7. Verified Live Sources
      const sources = Array.isArray(b.sources) ? b.sources : [];
      el.secSources.classList.toggle('hidden', !sources.length);
      el.sourcesList.innerHTML = sources
        .map(
          (s) =>
            `<a class="source-chip" href="${esc(s.url)}" target="_blank" rel="noopener noreferrer">${esc(s.title)}</a>`
        )
        .join('');

      // Build Band Tabs + Sticky Quick-Jump Nav
      buildBandTabs(sections, b);
      applyBandFilter('ALL');

      el.coachLog.innerHTML = '';
      el.coachInput.value = '';
      el.dashboard.classList.remove('hidden');

      if (saveToRecents) {
        const filtered = state.history.filter(
          (h) => (h.briefing?.topic || h.topic || '').toLowerCase() !== (b.topic || record.topic).toLowerCase()
        );
        saveHistory([record, ...filtered]);
      }

      window.scrollTo({ top: 0, behavior: 'smooth' });
    }

    function setupNavObserver(navItems) {
      if (state.navObserver) {
        state.navObserver.disconnect();
        state.navObserver = null;
      }
      if (!('IntersectionObserver' in window) || navItems.length < 2) return;

      state.navObserver = new IntersectionObserver(
        (entries) => {
          const visible = entries.find((e) => e.isIntersecting);
          if (!visible) return;
          const id = visible.target.id;
          el.dashNav.querySelectorAll('.nav-pill').forEach((btn) => {
            btn.classList.toggle('active', btn.dataset.jump === id);
          });
        },
        { rootMargin: '-150px 0px -60% 0px', threshold: 0.05 }
      );

      navItems.forEach((n) => {
        const target = document.getElementById(n.id);
        if (target && !target.classList.contains('hidden')) state.navObserver.observe(target);
      });
    }

    function renderVocabulary(vocab) {
      if (!vocab.length) return;
      el.toggleAllVocabBtn.textContent = state.showAllVocab ? 'Vista chips' : 'Ver todos';

      el.vocabChips.classList.toggle('hidden', state.showAllVocab);
      el.vocabActiveCard.classList.toggle('hidden', state.showAllVocab);
      el.vocabFullGrid.classList.toggle('hidden', !state.showAllVocab);

      el.vocabChips.innerHTML = vocab
        .map(
          (v, idx) =>
            `<button class="v-chip ${idx === state.activeVocabIndex ? 'active' : ''}" type="button" data-vidx="${idx}">${esc(v.term)}</button>`
        )
        .join('');

      const active = vocab[state.activeVocabIndex] || vocab[0];
      el.vocabActiveCard.innerHTML = `
        <span class="vocab-active-term">${esc(active.term)}</span>
        <p class="vocab-active-meaning">${esc(active.meaning)}</p>
      `;

      el.vocabFullGrid.innerHTML = vocab
        .map(
          (v) => `
          <div class="vocab-mini-card">
            <span class="vocab-active-term">${esc(v.term)}</span>
            <p class="guide-detail">${esc(v.meaning)}</p>
          </div>
        `
        )
        .join('');
    }

    function serializeDossierToText(record) {
      const b = record.briefing || {};
      const lines = [
        `EXPERT · ${b.topic || record.topic}`,
        b.as_of ? `(${b.as_of})` : '',
        '',
        b.elevator_pitch || '',
        '',
      ];

      if (b.key_takeaways?.length) {
        lines.push('— EN 30 SEGUNDOS —');
        b.key_takeaways.forEach((t) => lines.push(`• ${t.label}: ${t.text}`));
        lines.push('');
      }

      if (b.pulse_cards?.length) {
        lines.push('— PULSO ACTUAL —');
        b.pulse_cards.forEach((p) => lines.push(`• ${p.label}: ${p.value}${p.sub ? ` (${p.sub})` : ''}`));
        lines.push('');
      }

      (b.sections || []).forEach((sec) => {
        lines.push(`— ${(sec.title || '').toUpperCase()} —`);
        if (sec.type === 'releases') {
          (sec.items || []).forEach((it) => lines.push(`• ${it.slot}: ${it.title} (${it.date || ''})`));
        } else if (sec.type === 'news') {
          (sec.items || []).forEach((it) => lines.push(`• [${it.source || ''}] ${it.title} — ${it.summary || ''}`));
        } else if (sec.type === 'scoreboard') {
          (sec.items || []).forEach((it) => lines.push(`• ${it.left} ${it.score} ${it.right} (${it.tag || ''})`));
        } else if (sec.type === 'table') {
          if (sec.columns?.length) lines.push(sec.columns.join(' | '));
          (sec.rows || []).forEach((r) => lines.push((r || []).join(' | ')));
        } else if (sec.type === 'carousel') {
          (sec.items || []).forEach((it) => lines.push(`• [${it.group || ''} ${it.year || ''}] ${it.title} — ${it.detail || ''}`));
        } else if (sec.type === 'roster') {
          (sec.items || []).forEach((it) => lines.push(`• ${it.name} (${it.role || it.group || ''}): ${it.detail || ''}`));
        } else if (sec.type === 'spotlights') {
          (sec.items || []).forEach((it) => lines.push(`• ${it.label}: ${it.value} — ${it.detail || ''}`));
        } else if (sec.type === 'timeline') {
          (sec.items || []).forEach((it) => lines.push(`• ${it.year}: ${it.title} — ${it.detail || ''}`));
        } else if (sec.type === 'guide') {
          (sec.groups || []).forEach((g) => {
            lines.push(`  [${g.title}]`);
            (g.items || []).forEach((it) => lines.push(`  - ${it.term}: ${it.detail}`));
          });
        }
        lines.push('');
      });

      if (b.icebreakers?.length) {
        lines.push('— ROMPER EL HIELO —');
        b.icebreakers.forEach((i) => lines.push(`• "${i.line}"`));
      }
      return lines.join('\n').trim();
    }

    // -----------------------------------------------------------------------
    // Async 3-Stage Live-Grounded Briefing Generation + Follow-up Coach
    // -----------------------------------------------------------------------
    async function generateBriefing(overrideTopic) {
      if (typeof overrideTopic === 'string' && overrideTopic.trim()) {
        el.topicInput.value = overrideTopic.trim();
        el.clearTopicBtn.classList.remove('hidden');
      }

      const topic = el.topicInput.value.trim();
      if (topic.length < 2) {
        showError('Escribe un tema antes de generar el briefing.');
        el.topicInput.focus();
        return;
      }

      haptic(14);
      const controller = new AbortController();
      state.abortController = controller;
      startLoader(topic);

      try {
        const startResp = await fetchWithRetry(
          `${API_BASE}/api/expert/jobs`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              topic,
              depth: state.depth,
              model: DEFAULT_MODEL,
            }),
            signal: controller.signal,
          },
          () => {
            updateLoaderStage(
              10,
              'Activando el servidor...',
              'Despertando el motor en la nube. Reintentando automáticamente...'
            );
          }
        );

        const startData = await startResp.json().catch(() => ({}));
        if (!startResp.ok || !startData.ok || !startData.job_id) {
          throw new Error(startData?.detail || `No se pudo iniciar el briefing (HTTP ${startResp.status}).`);
        }

        const jobId = startData.job_id;
        let finalResult = null;

        for (let tick = 0; tick < 180; tick++) {
          await sleep(850, controller.signal);
          const pollResp = await fetchWithRetry(
            `${API_BASE}/api/expert/jobs/${encodeURIComponent(jobId)}`,
            { method: 'GET', cache: 'no-store', signal: controller.signal }
          );
          const pollData = await pollResp.json().catch(() => ({}));
          if (!pollResp.ok || !pollData.ok) {
            throw new Error(pollData?.detail || 'Se perdió la conexión con el trabajo.');
          }

          updateLoaderStage(pollData.progress, pollData.stage_title, pollData.stage_sub);

          if (pollData.status === 'done' && pollData.result?.briefing) {
            finalResult = pollData.result;
            break;
          }
          if (pollData.status === 'error') {
            throw new Error(pollData.error || 'No se pudo generar el briefing.');
          }
        }

        if (!finalResult) {
          throw new Error('El briefing tardó más de lo esperado. Intenta de nuevo.');
        }

        await finishLoader(true);
        renderDashboard(
          {
            id: Date.now(),
            topic,
            depth: state.depth,
            briefing: finalResult.briefing,
            createdAt: new Date().toISOString(),
          },
          true
        );
      } catch (err) {
        await finishLoader(false);
        if (err && err.name === 'AbortError') {
          toast('Generación cancelada');
        } else {
          showError(err?.message || 'No se pudo generar el briefing. Intenta de nuevo.');
        }
      } finally {
        state.abortController = null;
      }
    }

    async function askCoachQuestion(questionText) {
      const q = String(questionText || '').trim();
      if (!q || !state.current) return;

      if (state.activeBand !== 'ALL' && state.activeBand !== 'CONVERSACIÓN') {
        applyBandFilter('CONVERSACIÓN');
      }
      el.secCoach.scrollIntoView({ behavior: 'smooth', block: 'center' });

      el.coachInput.value = '';
      el.coachSendBtn.disabled = true;

      const userBubble = document.createElement('div');
      userBubble.className = 'chat-msg user';
      userBubble.textContent = q;
      el.coachLog.appendChild(userBubble);

      const modelBubble = document.createElement('div');
      modelBubble.className = 'chat-msg model';
      modelBubble.textContent = 'Buscando dato actualizado en vivo...';
      el.coachLog.appendChild(modelBubble);

      try {
        const resp = await fetchWithRetry(`${API_BASE}/api/expert/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            topic: state.current.briefing?.topic || state.current.topic,
            question: q,
            history: state.current.chatHistory || [],
            model: DEFAULT_MODEL,
          }),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data.ok) {
          throw new Error(data?.detail || 'No se pudo responder.');
        }
        modelBubble.innerHTML = renderChatMarkdown(data.answer);
        state.current.chatHistory = [
          ...(state.current.chatHistory || []),
          { role: 'user', text: q },
          { role: 'model', text: data.answer },
        ];
      } catch (err) {
        modelBubble.textContent = `Error: ${err?.message || 'No se pudo responder.'}`;
      } finally {
        el.coachSendBtn.disabled = false;
      }
    }

    async function handleCoachSubmit(e) {
      e.preventDefault();
      await askCoachQuestion(el.coachInput.value);
    }

    // -----------------------------------------------------------------------
    // History
    // -----------------------------------------------------------------------
    function renderHistory() {
      if (!state.history.length) {
        el.historySection.classList.add('hidden');
        return;
      }
      el.historySection.classList.remove('hidden');
      el.historyList.innerHTML = state.history
        .map((item) => {
          const title = item.briefing?.topic || item.topic || 'Tema';
          const cat = item.briefing?.category || 'Briefing';
          const dt = item.createdAt
            ? new Date(item.createdAt).toLocaleDateString('es-MX', { day: '2-digit', month: 'short' })
            : '';
          return `
            <button class="history-item" type="button" data-hid="${esc(item.id)}">
              <div class="history-item-main">
                <div class="history-item-title">${esc(title)}</div>
                <div class="history-item-sub">${esc(cat)} · ${esc(depthLabel(item.depth))} · ${esc(dt)}</div>
              </div>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>
            </button>
          `;
        })
        .join('');
    }

    // -----------------------------------------------------------------------
    // Events
    // -----------------------------------------------------------------------
    el.openPrefsBtn.addEventListener('click', () => {
      syncDepthUI();
      el.prefsBackdrop.classList.add('open');
      haptic(10);
    });

    el.closePrefsBtn.addEventListener('click', () => el.prefsBackdrop.classList.remove('open'));
    el.prefsBackdrop.addEventListener('click', (e) => {
      if (e.target === el.prefsBackdrop) el.prefsBackdrop.classList.remove('open');
    });

    el.closeDetailBtn.addEventListener('click', closeInspector);
    el.detailBackdrop.addEventListener('click', (e) => {
      if (e.target === el.detailBackdrop) closeInspector();
    });

    el.detailAskBtn.addEventListener('click', () => {
      const prompt = state.inspectItem?.askPrompt;
      closeInspector();
      if (prompt) askCoachQuestion(prompt);
    });

    el.detailCopyBtn.addEventListener('click', async () => {
      const it = state.inspectItem;
      if (!it) return;
      const lines = [it.title, it.subtitle, it.detail];
      if (it.facts?.length) {
        it.facts.forEach((f) => lines.push(`${f.label}: ${f.value}`));
      }
      try {
        await navigator.clipboard.writeText(lines.filter(Boolean).join('\n'));
        toast('Dato copiado');
      } catch (_) {}
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (el.detailBackdrop.classList.contains('open')) closeInspector();
        if (el.prefsBackdrop.classList.contains('open')) el.prefsBackdrop.classList.remove('open');
      }
    });

    el.prefOptions.forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.depth || 'deep';
        setDepth(next);
        el.prefsBackdrop.classList.remove('open');
        toast(`Nivel: ${depthLabel(next)}`);
        haptic(10);
      });
    });

    el.topicInput.addEventListener('input', () => {
      el.clearTopicBtn.classList.toggle('hidden', !el.topicInput.value.trim());
    });

    el.topicInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        generateBriefing();
      }
    });

    el.clearTopicBtn.addEventListener('click', () => {
      el.topicInput.value = '';
      el.clearTopicBtn.classList.add('hidden');
      el.topicInput.focus();
    });

    el.starterRail.addEventListener('click', (e) => {
      const chip = e.target.closest('.starter-chip');
      if (!chip) return;
      generateBriefing(chip.dataset.topic || chip.textContent);
    });

    el.generateBtn.addEventListener('click', () => generateBriefing());
    el.cancelBtn.addEventListener('click', () => {
      if (state.abortController) state.abortController.abort();
    });

    // Band Filter Tabs
    el.bandTabs.addEventListener('click', (e) => {
      const tab = e.target.closest('[data-band]');
      if (!tab) return;
      applyBandFilter(tab.dataset.band);
      haptic(8);
    });

    // Sticky Quick-Jump Navigation
    el.dashNav.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-jump]');
      if (!btn) return;
      const target = document.getElementById(btn.dataset.jump);
      if (target) {
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        el.dashNav.querySelectorAll('.nav-pill').forEach((p) => p.classList.toggle('active', p === btn));
        haptic(8);
      }
    });

    // Delegated Interactive Controls inside Dynamic Polymorphic Widgets
    el.dynamicSections.addEventListener('click', (e) => {
      // 1. Group filter chips
      const groupBtn = e.target.closest('[data-wgroup]');
      if (groupBtn) {
        const secIdx = Number(groupBtn.dataset.wsec);
        const ws = getWidgetState(secIdx);
        ws.group = groupBtn.dataset.wgroup || 'all';
        rerenderSection(secIdx, false);
        haptic(8);
        return;
      }

      // 2. Carousel/List view toggle
      const viewBtn = e.target.closest('[data-wview]');
      if (viewBtn) {
        const secIdx = Number(viewBtn.dataset.wview);
        const ws = getWidgetState(secIdx);
        ws.view = ws.view === 'list' ? 'carousel' : 'list';
        rerenderSection(secIdx, false);
        haptic(8);
        return;
      }

      // 3. Clear inline search
      const clearSearchBtn = e.target.closest('[data-wsearch-clear]');
      if (clearSearchBtn) {
        const secIdx = Number(clearSearchBtn.dataset.wsearchClear);
        getWidgetState(secIdx).query = '';
        rerenderSection(secIdx, false);
        return;
      }

      // 4. Table column sorting
      const sortTh = e.target.closest('[data-wsort-col]');
      if (sortTh) {
        const secIdx = Number(sortTh.dataset.wsortSec);
        const colIdx = Number(sortTh.dataset.wsortCol);
        const ws = getWidgetState(secIdx);
        if (ws.sortCol === colIdx) {
          ws.sortDir = ws.sortDir === 'desc' ? 'asc' : 'desc';
        } else {
          ws.sortCol = colIdx;
          ws.sortDir = colIdx === 0 ? 'asc' : 'desc';
        }
        rerenderSection(secIdx, false);
        haptic(8);
        return;
      }

      // 5. Table expand/collapse
      const expBtn = e.target.closest('[data-wexpand]');
      if (expBtn) {
        const secIdx = Number(expBtn.dataset.wexpand);
        const ws = getWidgetState(secIdx);
        ws.expanded = !ws.expanded;
        rerenderSection(secIdx, false);
        haptic(8);
        return;
      }

      // 6. Desktop carousel prev/next arrow scroll
      const arrowBtn = e.target.closest('[data-cscroll-sec]');
      if (arrowBtn) {
        const secIdx = arrowBtn.dataset.cscrollSec;
        const dir = Number(arrowBtn.dataset.cscrollDir || 1);
        const rail = el.dynamicSections.querySelector(`[data-crail="${secIdx}"]`);
        if (rail) {
          const step = Math.max(240, Math.round(rail.clientWidth * 0.72));
          rail.scrollBy({ left: dir * step, behavior: 'smooth' });
        }
        return;
      }

      // 7. Tap any card or table row -> Item Inspector Sheet
      const inspectTarget = e.target.closest('[data-inspect-sec]');
      if (inspectTarget) {
        inspectFromSectionItem(Number(inspectTarget.dataset.inspectSec), Number(inspectTarget.dataset.inspectIdx));
      }
    });

    // Keyboard Enter/Space on tappable cards
    el.dynamicSections.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const target = e.target.closest('[data-inspect-sec]');
      if (target && !target.matches('input, button')) {
        e.preventDefault();
        inspectFromSectionItem(Number(target.dataset.inspectSec), Number(target.dataset.inspectIdx));
      }
    });

    // Inline search inputs inside tables, carousels & rosters
    el.dynamicSections.addEventListener('input', (e) => {
      const inp = e.target.closest('[data-wsearch]');
      if (!inp) return;
      const secIdx = Number(inp.dataset.wsearch);
      getWidgetState(secIdx).query = inp.value;
      rerenderSection(secIdx, true);
    });

    // Coach quick-prompt chips
    el.coachQuickChips.addEventListener('click', (e) => {
      const chip = e.target.closest('[data-coach-q]');
      if (!chip || el.coachSendBtn.disabled) return;
      askCoachQuestion(chip.dataset.coachQ);
      haptic(10);
    });

    // Icebreakers carousel scroll dots & copy
    el.iceCarousel.addEventListener('scroll', () => {
      const slides = el.iceCarousel.children;
      if (!slides.length) return;
      const slideWidth = slides[0].getBoundingClientRect().width + 12;
      const idx = Math.round(el.iceCarousel.scrollLeft / Math.max(1, slideWidth));
      Array.from(el.iceDots.children).forEach((dot, i) => {
        dot.classList.toggle('active', i === idx);
      });
    });

    el.iceCarousel.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-copy-ice]');
      if (!btn || !state.current) return;
      const idx = Number(btn.dataset.copyIce);
      const line = state.current.briefing?.icebreakers?.[idx]?.line;
      if (!line) return;
      try {
        await navigator.clipboard.writeText(line);
        btn.textContent = 'Copiado ✓';
        setTimeout(() => {
          btn.textContent = 'Copiar';
        }, 1400);
        toast('Frase copiada');
      } catch (_) {}
    });

    el.questionsList.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-copy-q]');
      if (!btn || !state.current) return;
      const q = state.current.briefing?.smart_questions?.[Number(btn.dataset.copyQ)];
      if (!q) return;
      try {
        await navigator.clipboard.writeText(q);
        toast('Pregunta copiada');
      } catch (_) {}
    });

    el.vocabChips.addEventListener('click', (e) => {
      const chip = e.target.closest('[data-vidx]');
      if (!chip || !state.current) return;
      state.activeVocabIndex = Number(chip.dataset.vidx);
      renderVocabulary(state.current.briefing?.vocabulary || []);
      haptic(8);
    });

    el.toggleAllVocabBtn.addEventListener('click', () => {
      if (!state.current) return;
      state.showAllVocab = !state.showAllVocab;
      renderVocabulary(state.current.briefing?.vocabulary || []);
      haptic(8);
    });

    el.copyDossierBtn.addEventListener('click', async () => {
      if (!state.current) return;
      try {
        await navigator.clipboard.writeText(serializeDossierToText(state.current));
        const prev = el.copyDossierBtn.textContent;
        el.copyDossierBtn.textContent = 'Copiado ✓';
        setTimeout(() => {
          el.copyDossierBtn.textContent = prev;
        }, 1600);
        toast('Briefing copiado');
      } catch (_) {}
    });

    el.shareDossierBtn.addEventListener('click', async () => {
      if (!state.current) return;
      const text = serializeDossierToText(state.current);
      if (navigator.share) {
        try {
          await navigator.share({
            title: `Expert · ${state.current.briefing?.topic || state.current.topic}`,
            text,
          });
          return;
        } catch (_) {}
      }
      try {
        await navigator.clipboard.writeText(text);
        toast('Copiado para compartir');
      } catch (_) {}
    });

    el.newTopicBtn.addEventListener('click', () => {
      document.body.classList.remove('has-dashboard');
      el.dashboard.classList.add('hidden');
      el.topicInput.value = '';
      el.clearTopicBtn.classList.add('hidden');
      window.scrollTo({ top: 0, behavior: 'smooth' });
      el.topicInput.focus();
    });

    el.coachForm.addEventListener('submit', handleCoachSubmit);

    el.historyList.addEventListener('click', (e) => {
      const btn = e.target.closest('.history-item');
      if (!btn) return;
      const id = Number(btn.dataset.hid);
      const item = state.history.find((h) => h.id === id);
      if (item) renderDashboard(item, false);
    });

    el.clearHistoryBtn.addEventListener('click', () => {
      saveHistory([]);
      toast('Historial limpiado');
    });

    // CSP-safe graceful fallback if any external poster/logo fails to load
    el.dashboard.addEventListener(
      'error',
      (e) => {
        const img = e.target;
        if (!img || img.tagName !== 'IMG') return;
        const posterWrap = img.closest('.release-poster, .cat-poster-wrap, .dash-hero-visual, .detail-visual');
        if (posterWrap) {
          posterWrap.classList.add('hidden');
        } else {
          img.classList.add('hidden');
        }
      },
      true
    );

    el.detailBackdrop.addEventListener(
      'error',
      (e) => {
        const img = e.target;
        if (img && img.tagName === 'IMG') {
          const wrap = img.closest('.detail-visual');
          if (wrap) wrap.classList.add('hidden');
        }
      },
      true
    );

    // Init
    syncDepthUI();
    renderHistory();
    warmUpServer();

    const params = new URLSearchParams(window.location.search);
    const presetTopic = params.get('topic') || params.get('q');
    if (presetTopic) {
      el.topicInput.value = presetTopic.trim();
      el.clearTopicBtn.classList.remove('hidden');
    }
  });
})();
