# Video Lens Server — Motor de extracción de video (Reels, TikTok, Facebook, YouTube, X)

Este microservicio permite que **Video Lens** (en `https://santosrositas.github.io/sr-apps/apps/video-lens/`) analice **cualquier enlace de video** —incluyendo Instagram Reels, TikTok, Facebook, X, Vimeo y Reddit— descargando video + audio con `yt-dlp` y enviándolo de forma multimodal a **Gemini 2.5 Flash**.

> **Nota:** Para enlaces de **YouTube** o videos guardados en tu iPhone (pestaña **Archivo**), la app funciona directo desde el navegador solo con tu API Key de Gemini, sin necesidad de desplegar este servidor.

---

## Despliegue gratis en 2 minutos (Render.com)

El repositorio ya incluye un archivo [`render.yaml`](../../../render.yaml) en la raíz para despliegue automático:

1. Entra a [dashboard.render.com](https://dashboard.render.com) e inicia sesión con GitHub.
2. Haz clic en **New + → Blueprint**.
3. Selecciona tu repositorio **`santosrositas/sr-apps`**.
4. Render detectará automáticamente `apps-video-lens-api` (plan **Free**).
5. En la variable **`GEMINI_API_KEY`**, pega tu clave de [Google AI Studio](https://aistudio.google.com/apikey) *(o déjala vacía si prefieres escribirla solo en tu celular)*.
6. Pulsa **Apply** y espera ~2 minutos a que termine el build.
7. Copia la URL generada (ej. `https://apps-video-lens-api.onrender.com`) y pégala en **Ajustes → Motor de extracción (Reels / TikTok / FB)** dentro de Video Lens.

---

## Alternativa: Ejecutar en tu PC Windows 11 o con Docker

```bash
# Con Docker
docker build -t video-lens-server .
docker run -p 8000:8000 -e GEMINI_API_KEY="TU_CLAVE" video-lens-server
```

En Windows 11 sin Docker, haz doble clic en `run-local.bat`.
