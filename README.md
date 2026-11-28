# AP.P.S

Suite personal de aplicaciones web minimalistas (PWA) publicada con GitHub Pages en:
**https://santosrositas.github.io/sr-apps/**

## Aplicaciones incluidas

| # | App | Ruta | Descripción |
|---|---|---|---|
| 01 | **Video Lens** | `/apps/video-lens/` | Analizador multimodal (visión + audio) con Gemini para enlaces de YouTube, Instagram Reels, TikTok, Facebook, X y archivos locales. |

## Estructura escalable

```text
sr-apps/
├── index.html                  # Portal principal AP.P.S
├── manifest.webmanifest        # Soporte PWA (iPhone / escritorio)
├── render.yaml                 # Blueprint 1-click para desplegar Video Lens Server gratis
├── assets/
│   ├── css/apps-core.css       # Sistema de diseño compartido (claro/oscuro)
│   ├── js/apps-core.js         # Tema, hápticos, utilidades
│   ├── js/apps-registry.js     # Catálogo de apps (agrega aquí nuevos módulos)
│   └── icons/icon.svg          # Icono AP.P.S
└── apps/
    └── video-lens/             # Subpágina 01 · Video Lens
        ├── index.html
        ├── app.css
        ├── app.js
        └── server/             # Microservicio FastAPI + yt-dlp + ffmpeg + Gemini Files API
```

## Cómo activar enlaces de Reels, TikTok y Facebook en Video Lens

1. **YouTube y archivos locales del iPhone** funcionan de inmediato solo con una API Key gratuita de [Google AI Studio](https://aistudio.google.com/apikey) en **Ajustes**.
2. Para analizar **enlaces directos de Instagram Reels, TikTok, Facebook, X, Vimeo y Reddit**, despliega gratis el microservicio incluido en [`apps/video-lens/server/`](./apps/video-lens/server/README.md) usando el Blueprint [`render.yaml`](./render.yaml) (2 minutos) y pega su URL en **Ajustes → Motor de extracción**.
