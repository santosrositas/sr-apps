/* ==========================================================================
   AP.P.S — Registry of Sub-Applications
   Para agregar una nueva app, añade un objeto a APPS_CATALOG y crea su
   subpágina dentro de ./apps/<slug>/index.html.
   ========================================================================== */

window.APPS_CATALOG = [
  {
    id: 'video-lens',
    code: '01 · MULTIMODAL IA',
    name: 'Video Lens',
    description:
      'Pega el enlace de cualquier video (YouTube, Reels, TikTok, Facebook o archivo directo) para que la IA vea las imágenes, escuche el audio y te explique exactamente de qué trata.',
    href: './apps/video-lens/',
    status: 'ACTIVA',
    tags: ['YouTube', 'Reels', 'TikTok', 'Facebook', 'Visión + Audio'],
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>'
  }
];
