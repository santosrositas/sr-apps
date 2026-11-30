/* ==========================================================================
   Apps by SR · Expert — Modular Client Controller
   CSP-safe · Tabbed Intelligence Dossier · Follow-up Coach · Offline History
   ========================================================================== */

(function () {
  'use strict';

  const API_BASE = 'https://apps-video-lens-api.onrender.com';
  const DEFAULT_MODEL = 'gemini-3.6-flash';
  const HISTORY_KEY = 'sr_expert_history_v1';

  document.addEventListener('DOMContentLoaded', () => {
    const esc = window.SR.escapeHtml;
    const toast = window.SR.toast;
    const haptic = window.SR.haptic;

    const state = {
      depth: 'standard',
      activeTab: 'ice',
      abortController: null,
      current: null, // { id, topic, depth, briefing, createdAt, chatHistory }
      history: loadHistory(),
    };

    const el = {
      topicInput: document.getElementById('topicInput'),
      clearTopicBtn: document.getElementById('clearTopicBtn'),
      depthCards: Array.from(document.querySelectorAll('.depth-card')),
      contextInput: document.getElementById('contextInput'),
      generateBtn: document.getElementById('generateBtn'),

      loadingCard: document.getElementById('loadingCard'),
      loadingTitle: document.getElementById('loadingTitle'),
      loadingSub: document.getElementById('loadingSub'),
      cancelBtn: document.getElementById('cancelBtn'),

      errorCard: document.getElementById('errorCard'),
      errorText: document.getElementById('errorText'),

      dossierCard: document.getElementById('dossierCard'),
      dossierCat: document.getElementById('dossierCat'),
      dossierDepthTag: document.getElementById('dossierDepthTag'),
      dossierTitle: document.getElementById('dossierTitle'),
      dossierPitch: document.getElementById('dossierPitch'),

      tabs: Array.from(document.querySelectorAll('.d-tab')),
      panelIce: document.getElementById('panelIce'),
      panelRankings: document.getElementById('panelRankings'),
      panelRules: document.getElementById('panelRules'),
      panelVocab: document.getElementById('panelVocab'),

      copyDossierBtn: document.getElementById('copyDossierBtn'),
      shareDossierBtn: document.getElementById('shareDossierBtn'),
      newTopicBtn: document.getElementById('newTopicBtn'),

      coachLog: document.getElementById('coachLog'),
      coachForm: document.getElementById('coachForm'),
      coachInput: document.getElementById('coachInput'),
      coachSendBtn: document.getElementById('coachSendBtn'),

      historySection: document.getElementById('historySection'),
      historyList: document.getElementById('historyList'),
      clearHistoryBtn: document.getElementById('clearHistoryBtn'),
    };

    // -----------------------------------------------------------------------
    // Storage & Networking
    // -----------------------------------------------------------------------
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

    function depthLabel(depth) {
      if (depth === 'quick') return 'Rápido';
      if (depth === 'deep') return 'A fondo';
      return 'Completo';
    }

    // -----------------------------------------------------------------------
    // UI State
    // -----------------------------------------------------------------------
    function setLoading(loading, title, sub) {
      el.generateBtn.disabled = loading;
      el.loadingCard.classList.toggle('hidden', !loading);
      if (loading) {
        el.errorCard.classList.add('hidden');
        if (title) el.loadingTitle.textContent = title;
        if (sub) el.loadingSub.textContent = sub;
        el.loadingCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    }

    function showError(msg) {
      el.errorText.textContent = msg;
      el.errorCard.classList.remove('hidden');
      el.errorCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }

    function switchTab(tabKey) {
      state.activeTab = tabKey;
      el.tabs.forEach((btn) => {
        const active = btn.dataset.tab === tabKey;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', String(active));
      });
      el.panelIce.classList.toggle('hidden', tabKey !== 'ice');
      el.panelRankings.classList.toggle('hidden', tabKey !== 'rankings');
      el.panelRules.classList.toggle('hidden', tabKey !== 'rules');
      el.panelVocab.classList.toggle('hidden', tabKey !== 'vocab');
      haptic(8);
    }

    // -----------------------------------------------------------------------
    // Markdown-lite for Follow-up Chat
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
    // Dossier Rendering
    // -----------------------------------------------------------------------
    function renderDossier(record, saveToRecents) {
      const b = record.briefing || {};
      state.current = { ...record, chatHistory: [] };

      el.dossierCat.textContent = b.category || 'Briefing de experto';
      el.dossierDepthTag.textContent = depthLabel(record.depth);
      el.dossierTitle.textContent = b.topic || record.topic;
      el.dossierPitch.textContent = b.elevator_pitch || '';

      // 1. Panel: Romper el hielo
      const iceParts = [];
      const icebreakers = Array.isArray(b.icebreakers) ? b.icebreakers : [];
      if (icebreakers.length) {
        iceParts.push(`
          <div class="d-section">
            <h3 class="d-section-title">Frases listas para decir</h3>
            <div class="ice-list">
              ${icebreakers
                .map(
                  (item, idx) => `
                  <div class="ice-card">
                    <p class="ice-line">“${esc(item.line)}”</p>
                    <div class="ice-foot">
                      <p class="ice-why">${esc(item.why || '')}</p>
                      <button class="mini-copy-btn" type="button" data-copy-ice="${idx}">Copiar</button>
                    </div>
                  </div>
                `
                )
                .join('')}
            </div>
          </div>
        `);
      }

      const questions = Array.isArray(b.smart_questions) ? b.smart_questions : [];
      if (questions.length) {
        iceParts.push(`
          <div class="d-section">
            <h3 class="d-section-title">Preguntas inteligentes para lanzar</h3>
            <div class="clean-list">
              ${questions
                .map(
                  (q, i) => `
                  <div class="clean-row">
                    <span class="row-num">${String(i + 1).padStart(2, '0')}</span>
                    <span>${esc(q)}</span>
                  </div>
                `
                )
                .join('')}
            </div>
          </div>
        `);
      }

      const pulse = Array.isArray(b.current_pulse) ? b.current_pulse : [];
      if (pulse.length) {
        iceParts.push(`
          <div class="d-section">
            <h3 class="d-section-title">Lo que está pasando hoy</h3>
            <div class="clean-list">
              ${pulse
                .map(
                  (p) => `
                  <div class="clean-row">
                    <span class="row-num">●</span>
                    <span>${esc(p)}</span>
                  </div>
                `
                )
                .join('')}
            </div>
          </div>
        `);
      }

      const avoid = Array.isArray(b.avoid_saying) ? b.avoid_saying : [];
      if (avoid.length) {
        iceParts.push(`
          <div class="d-section">
            <h3 class="d-section-title">Evita decir esto</h3>
            <div class="clean-list">
              ${avoid
                .map(
                  (a) => `
                  <div class="clean-row avoid-row">
                    <span class="row-num">✕</span>
                    <span>${esc(a)}</span>
                  </div>
                `
                )
                .join('')}
            </div>
          </div>
        `);
      }
      el.panelIce.innerHTML = iceParts.join('');

      // 2. Panel: Rankings
      const rankings = Array.isArray(b.rankings) ? b.rankings : [];
      el.panelRankings.innerHTML = rankings.length
        ? rankings
            .map(
              (grp) => `
              <div class="rank-group">
                <div class="rank-group-head">${esc(grp.group)}</div>
                <div class="rank-rows">
                  ${(Array.isArray(grp.items) ? grp.items : [])
                    .map(
                      (r) => `
                      <div class="rank-row">
                        <div class="rank-row-top">
                          <span class="rank-label">${esc(r.label)}</span>
                          <span class="rank-value">${esc(r.value)}</span>
                        </div>
                        ${r.note ? `<p class="rank-note">${esc(r.note)}</p>` : ''}
                      </div>
                    `
                    )
                    .join('')}
                </div>
              </div>
            `
            )
            .join('')
        : '<p class="loading-sub">No se generaron rankings para este tema.</p>';

      // 3. Panel: Bases, Reglas y Debates
      const rulesParts = [];
      const fundamentals = Array.isArray(b.fundamentals) ? b.fundamentals : [];
      fundamentals.forEach((sec) => {
        rulesParts.push(`
          <div class="d-section">
            <h3 class="d-section-title">${esc(sec.title)}</h3>
            <div class="fund-grid">
              ${(Array.isArray(sec.items) ? sec.items : [])
                .map(
                  (it) => `
                  <div class="fund-item">
                    <div class="fund-term">${esc(it.term)}</div>
                    <p class="fund-detail">${esc(it.detail)}</p>
                  </div>
                `
                )
                .join('')}
            </div>
          </div>
        `);
      });

      const debates = Array.isArray(b.classic_debates) ? b.classic_debates : [];
      if (debates.length) {
        rulesParts.push(`
          <div class="d-section">
            <h3 class="d-section-title">Debates clásicos (cómo opinar bien)</h3>
            <div class="fund-grid">
              ${debates
                .map(
                  (d) => `
                  <div class="fund-item">
                    <div class="fund-term">${esc(d.debate)}</div>
                    <p class="fund-detail">${esc(d.angle)}</p>
                  </div>
                `
                )
                .join('')}
            </div>
          </div>
        `);
      }
      el.panelRules.innerHTML = rulesParts.join('') || '<p class="loading-sub">Sin apartados técnicos extra.</p>';

      // 4. Panel: Vocabulario
      const vocab = Array.isArray(b.vocabulary) ? b.vocabulary : [];
      el.panelVocab.innerHTML = vocab.length
        ? `
          <div class="d-section">
            <h3 class="d-section-title">Vocabulario clave</h3>
            <div class="vocab-grid">
              ${vocab
                .map(
                  (v) => `
                  <div class="vocab-card">
                    <div class="vocab-term">${esc(v.term)}</div>
                    <p class="vocab-meaning">${esc(v.meaning)}</p>
                  </div>
                `
                )
                .join('')}
            </div>
          </div>
        `
        : '<p class="loading-sub">Sin términos técnicos extra.</p>';

      el.coachLog.innerHTML = '';
      el.coachInput.value = '';
      el.dossierCard.classList.remove('hidden');
      switchTab('ice');

      if (saveToRecents) {
        const filtered = state.history.filter(
          (h) => (h.briefing?.topic || h.topic || '').toLowerCase() !== (b.topic || record.topic).toLowerCase()
        );
        saveHistory([record, ...filtered]);
      }

      el.dossierCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    function serializeDossierToText(record) {
      const b = record.briefing || {};
      const lines = [`EXPERT · ${b.topic || record.topic}`, '', b.elevator_pitch || '', ''];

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
    async function generateBriefing() {
      const topic = el.topicInput.value.trim();
      if (topic.length < 2) {
        showError('Escribe un tema antes de generar el briefing.');
        el.topicInput.focus();
        return;
      }

      el.errorCard.classList.add('hidden');
      haptic(14);

      const controller = new AbortController();
      state.abortController = controller;

      setLoading(
        true,
        `Preparando briefing de ${topic}...`,
        'Ordenando referentes, rankings, reglas esenciales y frases para romper el hielo.'
      );

      try {
        const resp = await fetchWithRetry(
          `${API_BASE}/api/expert`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              topic,
              depth: state.depth,
              context: el.contextInput.value.trim() || null,
              model: DEFAULT_MODEL,
            }),
            signal: controller.signal,
          },
          () => {
            el.loadingTitle.textContent = 'Activando el servidor...';
            el.loadingSub.textContent = 'Estaba en reposo y ya está arrancando. Reintentando automáticamente...';
          }
        );

        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data.ok || !data.briefing) {
          throw new Error(data?.detail || `No se pudo generar el briefing (HTTP ${resp.status}).`);
        }

        renderDossier(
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
        if (err && err.name === 'AbortError') {
          toast('Generación cancelada');
        } else {
          showError(err?.message || 'No se pudo generar el briefing. Intenta de nuevo.');
        }
      } finally {
        state.abortController = null;
        setLoading(false);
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
    // Recent History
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

    el.depthCards.forEach((card) => {
      card.addEventListener('click', () => {
        state.depth = card.dataset.depth || 'standard';
        el.depthCards.forEach((c) => {
          const active = c === card;
          c.classList.toggle('active', active);
          c.setAttribute('aria-checked', String(active));
        });
        haptic(10);
      });
    });

    el.generateBtn.addEventListener('click', generateBriefing);
    el.cancelBtn.addEventListener('click', () => {
      if (state.abortController) state.abortController.abort();
    });

    el.tabs.forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab || 'ice'));
    });

    el.panelIce.addEventListener('click', async (e) => {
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
      el.dossierCard.classList.add('hidden');
      el.topicInput.value = '';
      el.contextInput.value = '';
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
      if (item) renderDossier(item, false);
    });

    el.clearHistoryBtn.addEventListener('click', () => {
      saveHistory([]);
      toast('Historial limpiado');
    });

    // Init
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
