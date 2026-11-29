/* ==========================================================================
   Apps by SR — Catalog Registry
   Cada aplicación conserva su propia identidad visual, vista previa y ruta.
   ========================================================================== */

window.APPS_CATALOG = [
  {
    id: 'video-lens',
    index: '01',
    category: 'VISIÓN + AUDIO IA',
    name: 'Video Lens',
    tagline: 'Inteligencia audiovisual en un enlace',
    description:
      'Pega cualquier link de YouTube, Reels, TikTok o Facebook. La IA ve cada fotograma, escucha el audio y te explica exactamente de qué trata.',
    href: './apps/video-lens/',
    stageClass: 'stage-video-lens',
    tags: ['YouTube', 'Reels', 'TikTok', 'Facebook', 'X'],
    stageMarkup: `
      <div class="vf-corners" aria-hidden="true"><span></span><span></span><span></span><span></span></div>
      <div class="stage-top-meta">
        <span class="stage-index">01 · ÓPTICA IA</span>
        <span class="rec-chip"><span class="rec-dot" aria-hidden="true"></span>VISIÓN + AUDIO</span>
      </div>
      <div class="stage-visual-row">
        <div class="lens-emblem" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="12" cy="12" r="9"/>
            <circle cx="12" cy="12" r="4.2"/>
            <path d="m10.8 10.2 3.2 1.8-3.2 1.8v-3.6Z" fill="currentColor" stroke="none"/>
            <path d="M12 3v2.2M12 18.8V21M3 12h2.2M18.8 12H21"/>
          </svg>
        </div>
        <div class="stage-waveform" aria-hidden="true">
          <i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i>
        </div>
      </div>
    `
  }
];
