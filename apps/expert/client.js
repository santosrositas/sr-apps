/* ==========================================================================
   Apps by SR · Expert v2 — Live-Grounded Dynamic Dashboard Controller
   Async 2-Stage Job Engine (Google Search -> Polymorphic Dashboard Widgets)
   ========================================================================== */

(function () {
  'use strict';

  const API_BASE = 'https://apps-video-lens-api.onrender.com';
  const DEFAULT_MODEL = 'gemini-3.6-flash';
  const HISTORY_KEY = 'sr_expert_history_v3';
  const DEPTH_KEY = 'sr_expert_depth_v1';
  const RING_CIRCUMFERENCE = 2 * Math.PI * 52; // r=52 => 326.73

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
      widgetState: {}, // { [secIndex]: { group: 'all', view: 'carousel' } }
      activeVocabIndex: 0,
      showAllVocab: false,
      navObserver: null,
      current: null,
      history: loadHistory(),
    };

    const el = {
      openPrefsBtn: document.getElementById('openPrefsBtn'),
      prefsBackdrop: document.getElementById('prefsBackdrop'),
      closePrefsBtn: document.getElementById('closePrefsBtn'),
      prefOptions: Array.from(document.querySelectorAll('.pref-option')),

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
      dashPulseGrid: document.getElementById('dashPulseGrid'),
      copyDossierBtn: document.getElementById('copyDossierBtn'),
      shareDossierBtn: document.getElementById('shareDossierBtn'),
      newTopicBtn: document.getElementById('newTopicBtn'),

      dashNav: document.getElementById('dashNav'),
      dynamicSections: document.getElementById('dynamicSections'),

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

      el.lStep1.className = 'l-step ' + (clamped >= 58 ? 'done' : 'active');
      el.lStep2.className = 'l-step ' + (clamped >= 94 ? 'done' : clamped >= 55 ? 'active' : '');
      el.lStep3.className = 'l-step ' + (clamped >= 100 ? 'done' : clamped >= 92 ? 'active' : '');
    }

    function updateLoaderStage(serverPct, title, sub) {
      if (typeof serverPct === 'number' && serverPct > state.serverFloorPct) {
        state.serverFloorPct = serverPct;
        // Let the visual smoothly crawl between real server milestones
        const ceiling = serverPct < 55 ? 54 : serverPct < 95 ? 95 : 100;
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
      state.stageCeiling = 54;
      paintLoader(4);

      clearInterval(state.loaderTimer);
      state.loaderTimer = setInterval(() => {
        // Slowly glide toward current stage ceiling while waiting for server stage jump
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
        await sleep(340);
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

    function scoreStatusLabel(status) {
      const s = String(status || '').toLowerCase();
      if (s === 'live') return 'EN VIVO';
      if (s === 'upcoming') return 'PRÓXIMO';
      return 'FINAL';
    }

    function renderChatMarkdown(md) {
      const lines = String(md || '').replace(/\r\n/g, '\n').split('\n');
      let html = '';
      let inUl = false;
      const closeUl = () => { if (inUl) { html += '</ul>'; inUl = false; } };
      const inline = (t) =>
        esc(t)
          .replace(/`([^`]+)`/g, '<code>$1</code>')
          .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
          .replace(/(^|[^*])\*([^*]+)\*(?!\*)/g, '$1<em>$2</em>');

      for (const raw of lines) {
        const line = raw.trim();
        if (!line) { closeUl(); continue; }
        if (/^[-*•]\s+/.test(line)) {
          if (!inUl) { html += '<ul>'; inUl = true; }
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
    // Polymorphic Widget Renderers (with Posters, Club Crests & Portraits)
    // -----------------------------------------------------------------------
    function renderReleasesWidget(sec) {
      const items = Array.isArray(sec.items) ? sec.items : [];
      return `
        <div class="releases-grid">
          ${items
            .map((it) => {
              const hasImg = Boolean(it.image);
              const fitCls = it.image_fit === 'contain' ? 'fit-contain' : '';
              return `
                <article class="release-card ${statusClass(it.status)} ${hasImg ? 'has-poster' : ''}">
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

    function renderTableWidget(sec) {
      const cols = Array.isArray(sec.columns) ? sec.columns : [];
      const rows = Array.isArray(sec.rows) ? sec.rows : [];
      const rowImages = Array.isArray(sec.row_images) ? sec.row_images : [];
      const isLogoFit = sec.row_image_fit === 'contain';
      const numSet = new Set(Array.isArray(sec.numeric_cols) ? sec.numeric_cols : []);
      const highlightTop = Number(sec.highlight_top || 0);
      const isRankFirst = cols.length > 0 && /^#|^pos|^rank/i.test(String(cols[0]).trim());
      const lastColIdx = cols.length - 1;

      return `
        <div class="table-shell">
          <div class="table-scroll">
            <table class="data-table">
              <thead>
                <tr>
                  ${cols
                    .map((c, idx) => `<th class="${numSet.has(idx) && !(isRankFirst && idx === 0) ? 'num' : ''}">${esc(c)}</th>`)
                    .join('')}
                </tr>
              </thead>
              <tbody>
                ${rows
                  .map((row, rIdx) => {
                    const cells = Array.isArray(row) ? row : [];
                    const trClass =
                      rIdx === 0 && highlightTop > 0
                        ? 'rank-1'
                        : rIdx < highlightTop
                        ? 'top-zone'
                        : '';
                    const thumbUrl = rowImages[rIdx] || '';
                    return `
                      <tr class="${trClass}">
                        ${cells
                          .map((val, cIdx) => {
                            if (isRankFirst && cIdx === 0) {
                              const badgeCls = rIdx === 0 ? 'r1' : rIdx === 1 ? 'r2' : rIdx === 2 ? 'r3' : '';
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
                            return `<td class="${cls}">${esc(val)}</td>`;
                          })
                          .join('')}
                      </tr>
                    `;
                  })
                  .join('')}
              </tbody>
            </table>
          </div>
        </div>
      `;
    }

    function renderCarouselBody(sec, secIdx) {
      const items = Array.isArray(sec.items) ? sec.items : [];
      const groups = Array.from(new Set(items.map((it) => it.group).filter(Boolean)));
      const ws = state.widgetState[secIdx] || { group: 'all', view: 'carousel' };
      const filtered = ws.group === 'all' ? items : items.filter((it) => it.group === ws.group);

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

      if (ws.view === 'list') {
        return `
          ${filterHtml}
          <div class="catalog-list">
            ${filtered
              .map((it, i) => {
                const pCls = groups.length ? groupColorClass(it.group, groups) : 'p-2';
                const num = it.num || String(i + 1).padStart(2, '0');
                const thumbCls = it.image_fit === 'contain' ? 'catalog-list-thumb fit-contain' : 'catalog-list-thumb';
                return `
                  <div class="catalog-list-row ${pCls}">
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
        <div class="h-carousel">
          ${filtered
            .map((it, i) => {
              const pCls = groups.length ? groupColorClass(it.group, groups) : 'p-2';
              const num = it.num || String(i + 1).padStart(2, '0');
              const fitCls = it.image_fit === 'contain' ? 'fit-contain' : '';

              if (it.image) {
                return `
                  <article class="catalog-card has-poster ${pCls}">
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
                <article class="catalog-card ${pCls}">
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
      `;
    }

    function renderRosterBody(sec, secIdx) {
      const items = Array.isArray(sec.items) ? sec.items : [];
      const groups = Array.from(new Set(items.map((it) => it.group).filter(Boolean)));
      const ws = state.widgetState[secIdx] || { group: 'all' };
      const filtered = ws.group === 'all' ? items : items.filter((it) => it.group === ws.group);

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

      return `
        ${filterHtml}
        <div class="roster-grid">
          ${filtered
            .map((it) => {
              const pCls = groups.length ? groupColorClass(it.group, groups) : 'p-2';
              const fitCls = it.image_fit === 'contain' ? 'fit-contain' : '';
              return `
                <article class="roster-card ${pCls}">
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

    function renderSpotlightsWidget(sec) {
      const items = Array.isArray(sec.items) ? sec.items : [];
      return `
        <div class="spotlights-grid">
          ${items
            .map((it) => {
              const thumbCls = it.image_fit === 'contain' ? 'spot-thumb fit-contain' : 'spot-thumb';
              return `
                <article class="spot-card">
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

    function renderGuideWidget(sec) {
      const groups = Array.isArray(sec.groups) ? sec.groups : [];
      return `
        <div class="guide-grid">
          ${groups
            .map(
              (g) => `
              <article class="guide-card">
                <h4 class="guide-card-title">${esc(g.title)}</h4>
                <div class="guide-items">
                  ${(Array.isArray(g.items) ? g.items : [])
                    .map(
                      (it) => `
                      <div>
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
      const ws = state.widgetState[secIdx] || { group: 'all', view: 'carousel' };
      const rightControl =
        type === 'carousel'
          ? `
            <div class="widget-head-right">
              <button class="btn btn-ghost btn-sm" type="button" data-wview="${secIdx}">
                ${ws.view === 'list' ? 'Vista carrusel' : 'Ver lista'}
              </button>
            </div>
          `
          : type === 'table' && Array.isArray(sec.rows)
          ? `<span class="mono-tag">${sec.rows.length}</span>`
          : '';

      let bodyHtml = '';
      if (type === 'releases') bodyHtml = renderReleasesWidget(sec);
      else if (type === 'scoreboard') bodyHtml = renderScoreboardWidget(sec);
      else if (type === 'table') bodyHtml = renderTableWidget(sec);
      else if (type === 'carousel') bodyHtml = renderCarouselBody(sec, secIdx);
      else if (type === 'roster') bodyHtml = renderRosterBody(sec, secIdx);
      else if (type === 'spotlights') bodyHtml = renderSpotlightsWidget(sec);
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

    function rerenderSection(secIdx) {
      const sections = state.current?.briefing?.sections || [];
      const sec = sections[secIdx];
      const node = document.getElementById(`dynSec_${secIdx}`);
      if (!sec || !node) return;
      node.innerHTML = renderSectionInner(sec, secIdx);
    }

    // -----------------------------------------------------------------------
    // Unified Dynamic Dashboard Renderer
    // -----------------------------------------------------------------------
    function renderDashboard(record, saveToRecents) {
      const b = record.briefing || {};
      state.current = { ...record, chatHistory: [] };
      state.widgetState = {};
      state.activeVocabIndex = 0;
      state.showAllVocab = false;

      document.body.classList.add('has-dashboard');

      // 1. Live Hero + Pulse Bento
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

      const pulseCards = Array.isArray(b.pulse_cards) ? b.pulse_cards : [];
      el.dashPulseGrid.classList.toggle('hidden', !pulseCards.length);
      el.dashPulseGrid.innerHTML = pulseCards
        .slice(0, 6)
        .map(
          (p) => `
          <div class="pulse-card ${statusClass(p.status)}">
            <span class="pulse-label">${esc(p.label)}</span>
            <span class="pulse-value">${esc(p.value)}</span>
            ${p.sub ? `<span class="pulse-sub">${esc(p.sub)}</span>` : ''}
          </div>
        `
        )
        .join('');

      // 2. Dynamic Sections + Band Dividers + Jump Nav
      const sections = Array.isArray(b.sections) ? b.sections : [];
      const navItems = [];
      let lastBand = '';
      const chunks = [];

      sections.forEach((sec, idx) => {
        state.widgetState[idx] = { group: 'all', view: 'carousel' };
        const band = String(sec.band || '').toUpperCase();
        if (band && band !== lastBand) {
          lastBand = band;
          chunks.push(`
            <div class="band-divider ${bandClass(band)}">
              <span class="band-dot" aria-hidden="true"></span>
              <span class="band-label">${esc(band)}</span>
              <span class="band-line" aria-hidden="true"></span>
            </div>
          `);
        }
        const domId = `dynSec_${idx}`;
        navItems.push({ id: domId, label: sec.nav_label || sec.title });
        chunks.push(`
          <section id="${domId}" class="widget-block" data-nav-section="${domId}">
            ${renderSectionInner(sec, idx)}
          </section>
        `);
      });

      el.dynamicSections.innerHTML = chunks.join('');

      // 3. Vocabulary
      const vocab = Array.isArray(b.vocabulary) ? b.vocabulary : [];
      el.secVocab.classList.toggle('hidden', !vocab.length);
      if (vocab.length) {
        navItems.push({ id: 'secVocab', label: 'Glosario' });
        renderVocabulary(vocab);
      }

      // 4. Icebreakers
      const icebreakers = Array.isArray(b.icebreakers) ? b.icebreakers : [];
      el.secIce.classList.toggle('hidden', !icebreakers.length);
      if (icebreakers.length) {
        navItems.push({ id: 'secIce', label: 'Rompe-hielo' });
      }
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

      // Build Sticky Jump Nav
      el.dashNav.classList.toggle('hidden', navItems.length < 2);
      el.dashNav.innerHTML = navItems
        .map(
          (n, i) =>
            `<button class="nav-pill ${i === 0 ? 'active' : ''}" type="button" data-jump="${esc(n.id)}">${esc(n.label)}</button>`
        )
        .join('');
      setupNavObserver(navItems);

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
        { rootMargin: '-120px 0px -65% 0px', threshold: 0.05 }
      );

      navItems.forEach((n) => {
        const target = document.getElementById(n.id);
        if (target) state.navObserver.observe(target);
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

      if (b.pulse_cards?.length) {
        lines.push('— PULSO ACTUAL —');
        b.pulse_cards.forEach((p) => lines.push(`• ${p.label}: ${p.value}${p.sub ? ` (${p.sub})` : ''}`));
        lines.push('');
      }

      (b.sections || []).forEach((sec) => {
        lines.push(`— ${(sec.title || '').toUpperCase()} —`);
        if (sec.type === 'releases') {
          (sec.items || []).forEach((it) => lines.push(`• ${it.slot}: ${it.title} (${it.date || ''})`));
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
    // Async 2-Stage Live-Grounded Briefing Generation + Follow-up Coach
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
        // 1. Start async job on Render so iOS Safari never hits 60s timeout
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

        // 2. Poll real server progress every 850ms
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

    async function handleCoachSubmit(e) {
      e.preventDefault();
      const q = el.coachInput.value.trim();
      if (!q || !state.current) return;

      el.coachInput.value = '';
      el.coachSendBtn.disabled = true;

      const userBubble = document.createElement('div');
      userBubble.className = 'chat-msg user';
      userBubble.textContent = q;
      el.coachLog.appendChild(userBubble);

      const modelBubble = document.createElement('div');
      modelBubble.className = 'chat-msg model';
      modelBubble.textContent = 'Buscando dato actualizado...';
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
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && el.prefsBackdrop.classList.contains('open')) {
        el.prefsBackdrop.classList.remove('open');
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

    // Delegated interactive controls inside polymorphic dynamic widgets
    el.dynamicSections.addEventListener('click', (e) => {
      const groupBtn = e.target.closest('[data-wgroup]');
      if (groupBtn) {
        const secIdx = Number(groupBtn.dataset.wsec);
        const ws = state.widgetState[secIdx] || { group: 'all', view: 'carousel' };
        ws.group = groupBtn.dataset.wgroup || 'all';
        state.widgetState[secIdx] = ws;
        rerenderSection(secIdx);
        haptic(8);
        return;
      }

      const viewBtn = e.target.closest('[data-wview]');
      if (viewBtn) {
        const secIdx = Number(viewBtn.dataset.wview);
        const ws = state.widgetState[secIdx] || { group: 'all', view: 'carousel' };
        ws.view = ws.view === 'list' ? 'carousel' : 'list';
        state.widgetState[secIdx] = ws;
        rerenderSection(secIdx);
        haptic(8);
      }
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
        setTimeout(() => { btn.textContent = 'Copiar'; }, 1400);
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
        setTimeout(() => { el.copyDossierBtn.textContent = prev; }, 1600);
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
        const posterWrap = img.closest('.release-poster, .cat-poster-wrap, .dash-hero-visual');
        if (posterWrap) {
          posterWrap.classList.add('hidden');
        } else {
          img.classList.add('hidden');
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
