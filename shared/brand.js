/* ==========================================================================
   Apps by SR — Shared Brand & Runtime Utilities
   Official inline SR vector monogram · Toast · Haptics · Safe HTML escaper
   ========================================================================== */

(function () {
  'use strict';

  const SR_LOGO_SVG =
    '<svg viewBox="780 540 1740 1510" fill="none" aria-hidden="true">' +
    '<g transform="translate(0,2550) scale(0.1,-0.1)" fill="currentColor" stroke="none">' +
    '<path d="M20641 18825 c-673 -608 -1226 -1103 -1229 -1101 -4 2 -72 42 -152 88 -1210 705 -2648 1170 -3995 1292 -671 61 -1218 36 -1535 -70 -186 -62 -291 -136 -351 -246 -32 -60 -34 -68 -34 -163 0 -89 3 -106 28 -157 38 -77 107 -136 237 -202 267 -136 533 -220 2090 -656 728 -204 1062 -304 1470 -440 1136 -378 1915 -759 2495 -1218 151 -120 427 -396 526 -527 296 -389 449 -770 505 -1252 20 -170 14 -587 -10 -758 -110 -770 -446 -1441 -1019 -2031 -852 -880 -2131 -1499 -3777 -1830 -151 -30 -277 -57 -279 -60 -3 -3 837 -2145 1541 -3927 l130 -327 2765 0 c2208 0 2764 3 2760 13 -2 6 -480 1142 -1061 2524 -581 1381 -1056 2515 -1056 2520 0 5 89 39 198 75 1097 368 1966 884 2637 1569 392 399 665 784 905 1274 280 572 444 1179 512 1900 20 219 17 886 -5 1100 -113 1066 -502 1929 -1169 2596 -447 448 -1022 800 -1743 1069 -74 27 -141 50 -149 50 -7 0 -563 -497 -1235 -1105z"/>' +
    '<path d="M10406 14208 c-115 -425 -211 -778 -213 -784 -7 -21 556 -218 942 -329 628 -181 1214 -291 1865 -351 235 -21 839 -30 1007 -15 452 42 770 182 876 385 31 58 32 66 32 176 0 103 -3 121 -26 170 -84 178 -338 312 -1000 529 -310 101 -709 219 -1569 465 -753 215 -1126 327 -1485 450 -104 35 -197 67 -205 70 -13 5 -52 -130 -224 -766z"/>' +
    '<path d="M9091 9363 c-56 -208 -331 -1219 -610 -2248 l-507 -1870 2565 -3 c1410 -1 2566 0 2569 2 9 10 1114 4078 1108 4083 -3 4 -97 1 -208 -6 -293 -19 -1263 -26 -1596 -12 -976 40 -1850 145 -2767 331 -185 37 -404 85 -436 95 -13 4 -33 -60 -118 -372z"/>' +
    '</g></svg>';

  function haptic(ms = 12) {
    try {
      if (navigator.vibrate) navigator.vibrate(ms);
    } catch (_) {
      /* iOS Safari ignores navigator.vibrate safely */
    }
  }

  let toastTimer = null;
  function toast(message, duration = 2500) {
    let el = document.getElementById('srToast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'srToast';
      el.className = 'toast';
      el.setAttribute('role', 'status');
      el.setAttribute('aria-live', 'polite');
      document.body.appendChild(el);
    }
    el.textContent = message;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), duration);
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  document.addEventListener('DOMContentLoaded', () => {
    document.querySelectorAll('[data-sr-logo]').forEach((node) => {
      node.innerHTML = SR_LOGO_SVG;
    });
  });

  window.SR = {
    SR_LOGO_SVG,
    haptic,
    toast,
    escapeHtml
  };
})();
