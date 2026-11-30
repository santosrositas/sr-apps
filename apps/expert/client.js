/* ==========================================================================
   Apps by SR · Expert — Dynamic Dashboard Client Controller
   Default depth: A fondo (configurable via gear icon)
   Single-screen dashboard: KPIs · Carousels · Tables · Interactive Chips · % Loader
   ========================================================================== */

(function () {
  'use strict';

  const API_BASE = 'https://apps-video-lens-api.onrender.com';
  const DEFAULT_MODEL = 'gemini-3.6-flash';
  const HISTORY_KEY = 'sr_expert_history_v1';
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
      loaderPct: 0,
      activeRankFilter: 'all',
      activeVocabIndex: 0,
      showAllVocab: false,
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
      cancelBtn: document.getElementById('cancelBtn'),

      dashboard: document.getElementById('dashboard'),
      dashCat: document.getElementById('dashCat'),
      dashDepthTag: document.getElementById('dashDepthTag'),
      dashTitle: document.getElementById('dashTitle'),
      dashPitch: document.getElementById('dashPitch'),
      dashHighlights: document.getElementById('dashHighlights'),
      copyDossierBtn: document.getElementById('copyDossierBtn'),
      shareDossierBtn: document.getElementById('shareDossierBtn'),
      newTopicBtn: document.getElementById('newTopicBtn'),

      secIce: document.getElementById('secIce'),
      iceCarousel: document.getElementById('iceCarousel'),
      iceDots: document.getElementById('iceDots'),

      secQuestions: document.getElementById('secQuestions'),
      questionsList: document.getElementById('questionsList'),
      secPulse: document.getElementById('secPulse'),
      pulseList: document.getElementById('pulseList'),

      secRankings: document.getElementById('secRankings'),
      rankFilterRail: document.getElementById('rankFilterRail'),
      rankingsWrap: document.getElementById('rankingsWrap'),

      secFundamentals: document.getElementById('secFundamentals'),
      fundamentalsGrid: document.getElementById('fundamentalsGrid'),

      secVocab: document.getElementById('secVocab'),
      toggleAllVocabBtn: document.getElementById('toggleAllVocabBtn'),
      vocabChips: document.getElementById('vocabChips'),
      vocabActiveCard: document.getElementById('vocabActiveCard'),
      vocabFullGrid: document.getElementById('vocabFullGrid'),

      secDebates: document.getElementById('secDebates'),
      debatesCarousel: document.getElementById('debatesCarousel'),

      secAvoid: document.getElementById('secAvoid'),
      avoidList: document.getElementById('avoidList'),

      coachLog: document.getElementById('coachLog'),
      coachForm: document.getElementById('coachForm'),
      coachInput: document.getElementById('coachInput'),
      coachSendBtn: document.getElementById('coachSendBtn'),

      historySection: document.getElementById('historySection'),
      historyList: document.getElementById('historyList'),
      clearHistoryBtn: document.getElementById('clearHistoryBtn'),
    };

    // -----------------------------------------------------------------------
    // Storage & Preferences (default: A fondo)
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
    // Percentage Loading Screen Controller (0% -> 100%)
    // -----------------------------------------------------------------------
    function setLoaderVisual(pct) {
      const clamped = Math.max(0, Math.min(100, Math.round(pct)));
      state.loaderPct = clamped;
      el.loaderPct.textContent = String(clamped);
      el.loaderBarFill.style.width = `${clamped}%`;
      const offset = RING_CIRCUMFERENCE * (1 - clamped / 100);
      el.loaderRingFill.style.strokeDashoffset = String(offset);

      if (clamped < 26) {
        el.loaderStageTitle.textContent = 'Analizando el dominio...';
        el.loaderStageSub.textContent = 'Identificando referentes clave y contexto actual.';
      } else if (clamped < 58) {
        el.loaderStageTitle.textContent = 'Compilando rankings y tablas...';
        el.loaderStageSub.textContent = 'Ordenando los nombres, obras y datos que todo experto maneja.';
      } else if (clamped < 85) {
        el.loaderStageTitle.textContent = 'Diseñando rompe-hielo y glosario...';
        el.loaderStageSub.textContent = 'Redactando frases listas para decir, reglas y debates.';
      } else if (clamped < 100) {
        el.loaderStageTitle.textContent = 'Armando tu dashboard...';
        el.loaderStageSub.textContent = 'Últimos detalles para dejarlo claro y escaneable.';
      } else {
        el.loaderStageTitle.textContent = 'Briefing listo';
        el.loaderStageSub.textContent = 'Mostrando tu dashboard interactivo.';
      }
    }

    function startLoader(topic) {
      el.errorCard.classList.add('hidden');
      el.generateBtn.disabled = true;
      el.loaderTopicTag.textContent = topic;
      el.loadingOverlay.classList.remove('hidden');
      setLoaderVisual(4);

      clearInterval(state.loaderTimer);
      const started = Date.now();
      // Smooth asymptotic curve approaching 95% over ~16s (fast initial momentum, smooth glide)
      state.loaderTimer = setInterval(() => {
        const elapsed = (Date.now() - started) / 1000;
        const target = Math.min(95, Math.round(96 * (1 - Math.exp(-elapsed / 6.2))));
        if (target > state.loaderPct) {
          setLoaderVisual(target);
        }
      }, 180);
    }

    async function finishLoader(success) {
      clearInterval(state.loaderTimer);
      state.loaderTimer = null;
      if (success) {
        setLoaderVisual(100);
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
    // Markdown-lite for Follow-up Coach
    // -----------------------------------------------------------------------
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
    // Unified Dynamic Dashboard Renderer
    // -----------------------------------------------------------------------
    function renderDashboard(record, saveToRecents) {
      const b = record.briefing || {};
      state.current = { ...record, chatHistory: [] };
      state.activeRankFilter = 'all';
      state.activeVocabIndex = 0;
      state.showAllVocab = false;

      // 1. Hero + KPI Highlights
      el.dashCat.textContent = b.category || 'Briefing de experto';
      el.dashDepthTag.textContent = depthLabel(record.depth);
      el.dashTitle.textContent = b.topic || record.topic;
      el.dashPitch.textContent = b.elevator_pitch || '';

      const highlights = Array.isArray(b.highlights) ? b.highlights : [];
      el.dashHighlights.classList.toggle('hidden', !highlights.length);
      el.dashHighlights.innerHTML = highlights
        .slice(0, 4)
        .map(
          (h) => `
          <div class="kpi-tile">
            <span class="kpi-label">${esc(h.label)}</span>
            <span class="kpi-value">${esc(h.value)}</span>
          </div>
        `
        )
        .join('');

      // 2. Icebreakers Carousel + Dots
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

      // 3. Smart Questions & Current Pulse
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

      const pulse = Array.isArray(b.current_pulse) ? b.current_pulse : [];
      el.secPulse.classList.toggle('hidden', !pulse.length);
      el.pulseList.innerHTML = pulse
        .map(
          (p) => `
          <div class="q-row">
            <span class="row-num">●</span>
            <span>${esc(p)}</span>
          </div>
        `
        )
        .join('');

      // 4. Structured Ranking Tables + Filter Chips
      const rankings = Array.isArray(b.rankings) ? b.rankings : [];
      el.secRankings.classList.toggle('hidden', !rankings.length);
      renderRankings(rankings);

      // 5. Fundamentals Bento
      const fundamentals = Array.isArray(b.fundamentals) ? b.fundamentals : [];
      el.secFundamentals.classList.toggle('hidden', !fundamentals.length);
      el.fundamentalsGrid.innerHTML = fundamentals
        .map(
          (sec) => `
          <div class="fund-card">
            <h4 class="fund-card-title">${esc(sec.title)}</h4>
            <div class="fund-items">
              ${(Array.isArray(sec.items) ? sec.items : [])
                .map(
                  (it) => `
                  <div class="fund-row">
                    <span class="fund-term">${esc(it.term)}</span>
                    <p class="fund-detail">${esc(it.detail)}</p>
                  </div>
                `
                )
                .join('')}
            </div>
          </div>
        `
        )
        .join('');

      // 6. Interactive Vocabulary Chips
      const vocab = Array.isArray(b.vocabulary) ? b.vocabulary : [];
      el.secVocab.classList.toggle('hidden', !vocab.length);
      renderVocabulary(vocab);

      // 7. Classic Debates Carousel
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

      // 8. Avoid / Rookie Traps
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

      el.coachLog.innerHTML = '';
      el.coachInput.value = '';
      el.dashboard.classList.remove('hidden');

      if (saveToRecents) {
        const filtered = state.history.filter(
          (h) => (h.briefing?.topic || h.topic || '').toLowerCase() !== (b.topic || record.topic).toLowerCase()
        );
        saveHistory([record, ...filtered]);
      }

      el.dashboard.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    function renderRankings(rankings) {
      if (rankings.length > 1) {
        el.rankFilterRail.classList.remove('hidden');
        el.rankFilterRail.innerHTML = [
          `<button class="filter-chip ${state.activeRankFilter === 'all' ? 'active' : ''}" type="button" data-rfilter="all">Todas (${rankings.length})</button>`,
          ...rankings.map(
            (g, i) =>
              `<button class="filter-chip ${state.activeRankFilter === String(i) ? 'active' : ''}" type="button" data-rfilter="${i}">${esc(g.group)}</button>`
          ),
        ].join('');
      } else {
        el.rankFilterRail.classList.add('hidden');
      }

      const visible =
        state.activeRankFilter === 'all'
          ? rankings
          : [rankings[Number(state.activeRankFilter)]].filter(Boolean);

      el.rankingsWrap.innerHTML = visible
        .map(
          (grp) => `
          <div class="table-card">
            <div class="table-card-head">
              <span class="table-card-title">${esc(grp.group)}</span>
              <span class="mono-tag">${(grp.items || []).length}</span>
            </div>
            <div class="table-scroll">
              <table class="data-table">
                <thead>
                  <tr>
                    <th>Categoría</th>
                    <th>Referente</th>
                    <th>Por qué importa</th>
                  </tr>
                </thead>
                <tbody>
                  ${(Array.isArray(grp.items) ? grp.items : [])
                    .map(
                      (r) => `
                      <tr>
                        <td class="td-label">${esc(r.label)}</td>
                        <td class="td-value">${esc(r.value)}</td>
                        <td class="td-note">${esc(r.note || '—')}</td>
                      </tr>
                    `
                    )
                    .join('')}
                </tbody>
              </table>
            </div>
          </div>
        `
        )
        .join('');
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
            <p class="fund-detail">${esc(v.meaning)}</p>
          </div>
        `
        )
        .join('');
    }

    function serializeDossierToText(record) {
      const b = record.briefing || {};
      const lines = [`EXPERT · ${b.topic || record.topic}`, '', b.elevator_pitch || '', ''];

      if (b.highlights?.length) {
        lines.push('— CLAVES —');
        b.highlights.forEach((h) => lines.push(`• ${h.label}: ${h.value}`));
        lines.push('');
      }
      if (b.icebreakers?.length) {
        lines.push('— ROMPER EL HIELO —');
        b.icebreakers.forEach((i) => lines.push(`• "${i.line}"`));
        lines.push('');
      }
      if (b.smart_questions?.length) {
        lines.push('— PREGUNTAS INTELIGENTES —');
        b.smart_questions.forEach((q) => lines.push(`• ${q}`));
        lines.push('');
      }
      if (b.rankings?.length) {
        b.rankings.forEach((g) => {
          lines.push(`— ${g.group.toUpperCase()} —`);
          (g.items || []).forEach((r) => lines.push(`• ${r.label}: ${r.value}${r.note ? ` (${r.note})` : ''}`));
          lines.push('');
        });
      }
      if (b.fundamentals?.length) {
        b.fundamentals.forEach((f) => {
          lines.push(`— ${f.title.toUpperCase()} —`);
          (f.items || []).forEach((it) => lines.push(`• ${it.term}: ${it.detail}`));
          lines.push('');
        });
      }
      if (b.vocabulary?.length) {
        lines.push('— VOCABULARIO —');
        b.vocabulary.forEach((v) => lines.push(`• ${v.term}: ${v.meaning}`));
      }
      return lines.join('\n').trim();
    }

    // -----------------------------------------------------------------------
    // Generate Briefing & Follow-up Coach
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
        const resp = await fetchWithRetry(
          `${API_BASE}/api/expert`,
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
            el.loaderStageTitle.textContent = 'Activando el servidor...';
            el.loaderStageSub.textContent = 'Despertando el motor en la nube. Reintentando automáticamente...';
          }
        );

        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data.ok || !data.briefing) {
          throw new Error(data?.detail || `No se pudo generar el briefing (HTTP ${resp.status}).`);
        }

        await finishLoader(true);
        renderDashboard(
          {
            id: Date.now(),
            topic,
            depth: state.depth,
            briefing: data.briefing,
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
      modelBubble.textContent = 'Pensando respuesta...';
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

    // Carousel scroll sync for pagination dots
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

    el.rankFilterRail.addEventListener('click', (e) => {
      const chip = e.target.closest('[data-rfilter]');
      if (!chip || !state.current) return;
      state.activeRankFilter = chip.dataset.rfilter || 'all';
      renderRankings(state.current.briefing?.rankings || []);
      haptic(8);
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
