# Apps by SR

Colección modular de aplicaciones web diseñadas por **SR**, lista para **Cloudflare Pages** (y GitHub Pages).

## Arquitectura del código

```text
sr-apps/
├── index.html                  # Portal principal: Apps by SR (cero scripts inline)
├── manifest.webmanifest        # PWA manifest (iPhone / escritorio)
├── wrangler.toml               # Configuración Cloudflare Pages (apps-by-sr)
├── _headers                    # Seguridad (CSP estricto) y caché inteligente Cloudflare
├── render.yaml                 # Blueprint backend Video Lens en Render
├── shared/
│   ├── tokens.css              # Design tokens Obsidian Studio
│   ├── base.css                # Primitivas, botones, topbar, toast y animaciones
│   ├── brand.js                # Monograma vectorial SR y utilidades compartidas
│   └── icons/                  # sr-logo.svg y app-icon.svg
├── home/
│   ├── home.css                # Estilos del inicio y tarjetas con artwork
│   ├── catalog.js              # Registro escalable de aplicaciones
│   └── home.js                 # Renderizado del inicio
└── apps/
    └── video-lens/             # App 01 · Video Lens (identidad Cinema-Optical)
        ├── index.html
        ├── artwork.jpg
        ├── styles.css
        ├── client.js
        └── server/             # FastAPI + yt-dlp + Gemini 3.6 Flash (trabajos asíncronos)
```

## Publicar en Cloudflare Pages (30 segundos)

1. Entra a [dash.cloudflare.com](https://dash.cloudflare.com) → **Workers & Pages → Create → Pages → Connect to Git**.
2. Selecciona el repositorio **`santosrositas/sr-apps`**.
3. Configuración:
   - **Project name:** `apps-by-sr`
   - **Production branch:** `main`
   - **Framework preset:** `None`
   - **Build command:** *(vacío)*
   - **Build output directory:** `/`
4. Pulsa **Save and Deploy** → quedará en vivo en **`https://apps-by-sr.pages.dev`** (cada `push` a `main` se despliega solo).
