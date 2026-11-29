/* ==========================================================================
   Apps by SR — Home Controller (CSP-safe external script)
   ========================================================================== */

(function () {
  'use strict';

  document.addEventListener('DOMContentLoaded', () => {
    const listEl = document.getElementById('appList');
    const badgeEl = document.getElementById('srBadge');
    const apps = Array.isArray(window.SR_APPS_CATALOG) ? window.SR_APPS_CATALOG : [];
    const esc = window.SR.escapeHtml;

    if (badgeEl) {
      badgeEl.addEventListener('pointermove', (e) => {
        const rect = badgeEl.getBoundingClientRect();
        badgeEl.style.setProperty('--mx', `${e.clientX - rect.left}px`);
        badgeEl.style.setProperty('--my', `${e.clientY - rect.top}px`);
      });
    }

    if (!listEl) return;

    listEl.innerHTML = apps
      .map(
        (app) => `
          <a class="app-tile" href="${esc(app.href)}" data-app-id="${esc(app.id)}">
            <div class="tile-media">
              <img src="${esc(app.artwork)}" alt="${esc(app.artworkAlt || app.name)}" loading="eager" decoding="async" />
            </div>
            <div class="tile-body">
              <div class="tile-header">
                <h2 class="tile-name">${esc(app.name)}</h2>
                <span class="tile-arrow" aria-hidden="true">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="m12 5 7 7-7 7"/></svg>
                </span>
              </div>
              <p class="tile-desc">${esc(app.description)}</p>
            </div>
          </a>
        `
      )
      .join('');
  });
})();
