"""
Apps by SR · Video Lens Server
Motor multimodal (visión + audio) con extracción resiliente (yt-dlp + fallback
embed de Instagram + oEmbed instantáneo de YouTube), subida en streaming a
Gemini Files API y cola de trabajos asíncronos (sin timeouts en iOS Safari).
"""

from __future__ import annotations

import asyncio
import base64
import html as html_lib
import ipaddress
import json
import mimetypes
import os
import re
import shutil
import socket
import subprocess
import tempfile
import time
import uuid
from pathlib import Path
from typing import Any, AsyncIterator, Callable, Literal, Optional
from urllib.parse import parse_qs, urlparse

import httpx
from fastapi import FastAPI, File, Form, Header, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

GEMINI_BASE = "https://generativelanguage.googleapis.com"
_RAW_DEFAULT = os.getenv("DEFAULT_MODEL", "gemini-3.6-flash").strip()
DEFAULT_MODEL = (
    "gemini-3.6-flash"
    if not _RAW_DEFAULT or _RAW_DEFAULT in {"gemini-2.5-flash", "gemini-3.8-flash"}
    else _RAW_DEFAULT
)
FALLBACK_MODEL = "gemini-3.5-flash-lite"
MAX_VIDEO_MB = int(os.getenv("MAX_VIDEO_MB", "100"))
MAX_VIDEO_BYTES = MAX_VIDEO_MB * 1024 * 1024
ALLOWED_MODELS = {
    "gemini-3.6-flash",
    "gemini-3.5-flash-lite",
    "gemini-3.8-flash",
}

BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/131.0.0.0 Safari/537.36"
)

app = FastAPI(title="Apps by SR · Video Lens API", version="2.0.0")

raw_origins = os.getenv("CORS_ORIGINS", "*").strip()
origins = ["*"] if raw_origins == "*" else [o.strip() for o in raw_origins.split(",") if o.strip()]

app.add_middleware(
    CORSMiddleware,
    allow_origins=origins,
    allow_credentials=False,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Content-Type", "X-Gemini-Key", "Authorization"],
)

# ---------------------------------------------------------------------------
# In-memory Async Job Store (prevents iOS Safari & proxy 60s timeouts)
# ---------------------------------------------------------------------------
JOBS: dict[str, dict[str, Any]] = {}
JOB_TTL_SECONDS = 1800
MAX_JOBS = 60


def prune_jobs() -> None:
    now = time.time()
    expired = [jid for jid, j in JOBS.items() if now - j.get("created_at", 0) > JOB_TTL_SECONDS]
    for jid in expired:
        JOBS.pop(jid, None)
    if len(JOBS) > MAX_JOBS:
        ordered = sorted(JOBS.items(), key=lambda kv: kv[1].get("created_at", 0))
        for jid, _ in ordered[: len(JOBS) - MAX_JOBS]:
            JOBS.pop(jid, None)


# ---------------------------------------------------------------------------
# Request Schemas
# ---------------------------------------------------------------------------
class AnalyzeRequest(BaseModel):
    url: str = Field(..., min_length=6, max_length=2048)
    mode: Literal["summary", "detailed", "transcript"] = "summary"
    question: Optional[str] = Field(default=None, max_length=1000)
    model: Optional[str] = None
    language: str = "es"


class SessionRef(BaseModel):
    kind: Literal["youtube", "gemini_file"]
    file_uri: str
    mime_type: Optional[str] = None


class ChatTurn(BaseModel):
    role: Literal["user", "model"]
    text: str


class ChatRequest(BaseModel):
    session: SessionRef
    question: str = Field(..., min_length=1, max_length=1500)
    history: list[ChatTurn] = Field(default_factory=list)
    model: Optional[str] = None


# ---------------------------------------------------------------------------
# Fast Cached Tool Detection (never spawns subprocesses in /health)
# ---------------------------------------------------------------------------
def _detect_ytdlp_version_fast() -> str:
    try:
        from importlib.metadata import version as pkg_version

        return pkg_version("yt-dlp")
    except Exception:
        return "installed"


CACHED_YTDLP_VERSION = _detect_ytdlp_version_fast()
CACHED_HAS_FFMPEG = shutil.which("ffmpeg") is not None


# ---------------------------------------------------------------------------
# Security, URL Parsing & Platform Detection
# ---------------------------------------------------------------------------
def resolve_api_key(header_key: Optional[str]) -> str:
    key = (header_key or "").strip() or os.getenv("GEMINI_API_KEY", "").strip()
    if not key:
        raise HTTPException(
            status_code=500,
            detail="Falta configurar la variable GEMINI_API_KEY en el servidor.",
        )
    return key


def resolve_model(requested: Optional[str]) -> str:
    m = (requested or DEFAULT_MODEL).strip()
    if m == "gemini-2.5-flash" or m not in ALLOWED_MODELS:
        return DEFAULT_MODEL
    return m


def validate_public_url(url: str) -> str:
    cleaned = url.strip()
    parsed = urlparse(cleaned)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise HTTPException(status_code=400, detail="El enlace debe empezar con http:// o https://")

    host = (parsed.hostname or "").strip().lower()
    if not host or host in {"localhost", "127.0.0.1", "::1", "0.0.0.0"}:
        raise HTTPException(status_code=400, detail="Enlace no permitido.")

    try:
        infos = socket.getaddrinfo(host, None)
        for info in infos:
            ip_obj = ipaddress.ip_address(info[4][0])
            if (
                ip_obj.is_private
                or ip_obj.is_loopback
                or ip_obj.is_link_local
                or ip_obj.is_multicast
                or ip_obj.is_reserved
            ):
                raise HTTPException(status_code=400, detail="Destino de red no permitido.")
    except HTTPException:
        raise
    except socket.gaierror as exc:
        raise HTTPException(status_code=400, detail="No se pudo resolver el dominio del enlace.") from exc

    return cleaned


def extract_youtube_id(url: str) -> Optional[str]:
    parsed = urlparse(url)
    host = (parsed.hostname or "").lower().replace("www.", "")
    if host == "youtu.be":
        vid = parsed.path.strip("/").split("/")[0]
        return vid if re.fullmatch(r"[A-Za-z0-9_-]{11}", vid) else None
    if host in {"youtube.com", "m.youtube.com", "music.youtube.com"}:
        if parsed.path == "/watch":
            qs = parse_qs(parsed.query)
            vid = (qs.get("v") or [""])[0]
            return vid if re.fullmatch(r"[A-Za-z0-9_-]{11}", vid) else None
        for prefix in ("/shorts/", "/embed/", "/live/", "/v/"):
            if parsed.path.startswith(prefix):
                vid = parsed.path[len(prefix) :].split("/")[0]
                return vid if re.fullmatch(r"[A-Za-z0-9_-]{11}", vid) else None
    return None


def extract_instagram_shortcode(url: str) -> Optional[str]:
    parsed = urlparse(url)
    host = (parsed.hostname or "").lower().replace("www.", "")
    if "instagram.com" not in host and "instagr.am" not in host:
        return None
    m = re.search(r"/(?:reel|reels|p|tv)/([A-Za-z0-9_-]+)", parsed.path)
    return m.group(1) if m else None


def detect_platform(url: str) -> tuple[str, str]:
    parsed = urlparse(url)
    host = (parsed.hostname or "").lower().replace("www.", "")
    path = parsed.path.lower()

    if extract_youtube_id(url):
        return ("youtube", "YouTube Shorts" if "/shorts/" in path else "YouTube")
    if "instagram.com" in host or "instagr.am" in host:
        return ("instagram", "Instagram Reels" if "/reel" in path else "Instagram")
    if "tiktok.com" in host:
        return ("tiktok", "TikTok")
    if "facebook.com" in host or "fb.watch" in host or host == "fb.com":
        return ("facebook", "Facebook")
    if host in {"x.com", "twitter.com", "mobile.twitter.com", "fxtwitter.com", "vxtwitter.com"}:
        return ("x", "X (Twitter)")
    if "vimeo.com" in host:
        return ("vimeo", "Vimeo")
    if "reddit.com" in host or "redd.it" in host:
        return ("reddit", "Reddit")
    if "twitch.tv" in host:
        return ("twitch", "Twitch")
    if re.search(r"\.(mp4|mov|webm|m4v|mkv)(\?.*)?$", path):
        return ("direct_video", "Video directo")
    return ("web", host or "Enlace web")


def build_prompt(mode: str, question: Optional[str]) -> str:
    custom_block = ""
    if question and question.strip():
        custom_block = (
            f"\n\nPREGUNTA ESPECÍFICA DEL USUARIO (respóndela con prioridad al inicio):\n"
            f"{question.strip()}"
        )

    base_rules = (
        "Eres Video Lens, un analista audiovisual experto. "
        "Tienes acceso real tanto a las imágenes (video) como a la pista de audio (voz, música, efectos). "
        "Responde siempre en español claro, directo y profesional, sin saludos ni relleno. "
        "No inventes detalles que no aparezcan en el video o el audio."
    )

    if mode == "detailed":
        return (
            f"{base_rules}\n\n"
            "Entrega un análisis completo usando estas secciones en Markdown:\n"
            "## De qué trata\n"
            "Resumen claro en 2 a 4 líneas con la idea central.\n\n"
            "## Lo que se ve (Visual)\n"
            "Escenas principales, personas/objetos, entorno, texto en pantalla y lenguaje visual.\n\n"
            "## Lo que se escucha (Audio)\n"
            "Qué se dice, tono de voz, idioma original, música o sonidos relevantes.\n\n"
            "## Cronología clave\n"
            "Lista cronológica con marcas de tiempo `[MM:SS]` explicando los momentos clave.\n\n"
            "## Conclusión y contexto\n"
            "Mensaje final, intención del creador y puntos accionables si aplican."
            f"{custom_block}"
        )

    if mode == "transcript":
        return (
            f"{base_rules}\n\n"
            "Entrega una transcripción estructurada usando estas secciones en Markdown:\n"
            "## Resumen rápido\n"
            "En 2 líneas, de qué trata el video.\n\n"
            "## Texto visible en pantalla\n"
            "Títulos, subtítulos, cifras, marcas o textos importantes que aparezcan visualmente.\n\n"
            "## Transcripción con tiempos\n"
            "Transcripción fiel de lo hablado con marcas `[MM:SS]` (si el audio está en otro idioma, incluye traducción natural al español).\n\n"
            "## Puntos clave mencionados\n"
            "Lista breve de ideas, datos, nombres o recomendaciones citadas."
            f"{custom_block}"
        )

    return (
        f"{base_rules}\n\n"
        "Analiza lo que se ve y lo que se escucha y entrega un reporte claro y escaneable con estas secciones en Markdown:\n"
        "## De qué trata\n"
        "Explicación directa en 2 a 3 frases sobre el tema principal del video.\n\n"
        "## Puntos clave\n"
        "Entre 3 y 6 viñetas concretas combinando lo que se muestra y lo que se dice (incluye `[MM:SS]` cuando ayude).\n\n"
        "## Visual y Audio\n"
        "- **Visual:** qué aparece en escena y textos relevantes en pantalla.\n"
        "- **Audio:** quién habla, tono, mensaje principal o música de fondo.\n\n"
        "## En una frase\n"
        "La conclusión o aprendizaje esencial."
        f"{custom_block}"
    )


# ---------------------------------------------------------------------------
# Metadata & Resilient Video Downloaders (yt-dlp + Instagram Embed Fallback)
# ---------------------------------------------------------------------------
def write_optional_cookies(temp_dir: Path) -> Optional[Path]:
    raw_b64 = os.getenv("YTDLP_COOKIES_B64", "").strip()
    if not raw_b64:
        return None
    try:
        decoded = base64.b64decode(raw_b64)
        cookie_path = temp_dir / "cookies.txt"
        cookie_path.write_bytes(decoded)
        return cookie_path
    except Exception:
        return None


async def fetch_youtube_oembed(canonical_url: str, yt_id: str) -> dict[str, Any]:
    meta: dict[str, Any] = {
        "title": None,
        "author": None,
        "duration": None,
        "thumbnail": f"https://i.ytimg.com/vi/{yt_id}/hqdefault.jpg",
    }
    try:
        async with httpx.AsyncClient(timeout=6.0) as client:
            r = await client.get(
                "https://www.youtube.com/oembed",
                params={"url": canonical_url, "format": "json"},
            )
            if r.status_code == 200:
                d = r.json()
                meta["title"] = d.get("title")
                meta["author"] = d.get("author_name")
                if d.get("thumbnail_url"):
                    meta["thumbnail"] = d["thumbnail_url"]
    except Exception:
        pass
    return meta


def _run_ytdlp_download(url: str, temp_dir: Path, cookie_path: Optional[Path]) -> tuple[Path, dict[str, Any]]:
    output_tpl = str(temp_dir / "video.%(ext)s")
    # 480p MP4 preserves full audio + crisp visuals for Gemini 1-FPS while staying 3-5x smaller/faster
    cmd = [
        "yt-dlp",
        "--no-playlist",
        "--no-warnings",
        "--max-filesize",
        f"{MAX_VIDEO_MB}M",
        "--socket-timeout",
        "20",
        "--retries",
        "2",
        "--user-agent",
        BROWSER_UA,
        "--merge-output-format",
        "mp4",
        "-f",
        "b[ext=mp4][height<=480]/bv*[ext=mp4][height<=480]+ba[ext=m4a]/bv*[height<=480]+ba/b[height<=480]/b",
        "--write-info-json",
        "-o",
        output_tpl,
    ]
    if cookie_path:
        cmd += ["--cookies", str(cookie_path)]
    cmd.append(url)

    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=90)
    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or "").strip()
        short_err = err.splitlines()[-1] if err else "No se pudo descargar el video."
        raise RuntimeError(short_err)

    metadata: dict[str, Any] = {}
    info_files = list(temp_dir.glob("*.info.json"))
    if info_files:
        try:
            info = json.loads(info_files[0].read_text(encoding="utf-8"))
            metadata = {
                "title": info.get("title") or info.get("fulltitle"),
                "author": info.get("uploader") or info.get("channel") or info.get("creator"),
                "duration": info.get("duration"),
                "thumbnail": info.get("thumbnail"),
            }
        except Exception:
            pass

    media_candidates = [
        p
        for p in temp_dir.iterdir()
        if p.is_file()
        and not p.name.endswith(".json")
        and not p.name.endswith(".part")
        and p.name != "cookies.txt"
    ]
    if not media_candidates:
        raise RuntimeError("No se encontró un archivo de video válido en ese enlace.")

    video_path = max(media_candidates, key=lambda p: p.stat().st_size)
    if video_path.stat().st_size > MAX_VIDEO_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"El video supera el límite de {MAX_VIDEO_MB} MB.",
        )

    return video_path, metadata


async def download_instagram_embed_fallback(url: str, temp_dir: Path) -> tuple[Path, dict[str, Any]]:
    """
    Fallback when Instagram rate-limits yt-dlp's GraphQL calls on datacenter IPs:
    reads the public /embed/captioned/ HTML page and extracts the direct MP4 video_url.
    """
    shortcode = extract_instagram_shortcode(url)
    if not shortcode:
        raise RuntimeError("No se reconoció el código del Reel de Instagram.")

    embed_urls = [
        f"https://www.instagram.com/reel/{shortcode}/embed/captioned/",
        f"https://www.instagram.com/p/{shortcode}/embed/captioned/",
    ]
    headers = {
        "User-Agent": BROWSER_UA,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "es-MX,es;q=0.9,en;q=0.8",
    }

    video_url: Optional[str] = None
    metadata: dict[str, Any] = {}

    async with httpx.AsyncClient(follow_redirects=True, timeout=20.0) as client:
        for embed_url in embed_urls:
            resp = await client.get(embed_url, headers=headers)
            if resp.status_code != 200:
                continue
            body = resp.text

            # Match escaped JSON "video_url":"https:\/\/..."
            m = re.search(r'"video_url"\s*:\s*"(https?:\\?/\\?/[^"]+)"', body)
            if not m:
                m = re.search(r'\\"video_url\\"\s*:\s*\\"(https?:\\+/\\+/[^\\"]+)\\"', body)
            if m:
                raw_v = m.group(1)
                video_url = (
                    raw_v.replace("\\u0026", "&")
                    .replace("\\/", "/")
                    .replace("\\\\/", "/")
                )
                video_url = html_lib.unescape(video_url)

                # Extract optional author / thumbnail / caption
                u_m = re.search(r'"username"\s*:\s*"([^"]+)"', body)
                if u_m:
                    metadata["author"] = f"@{u_m.group(1)}"
                t_m = re.search(r'"display_url"\s*:\s*"(https?:\\?/\\?/[^"]+)"', body)
                if t_m:
                    metadata["thumbnail"] = html_lib.unescape(
                        t_m.group(1).replace("\\u0026", "&").replace("\\/", "/")
                    )
                break

    if not video_url:
        raise RuntimeError("Instagram no entregó el video público desde el embed.")

    target = await download_direct_file(video_url, temp_dir)
    if not metadata.get("title"):
        metadata["title"] = f"Instagram Reel ({shortcode})"
    return target, metadata


async def download_direct_file(url: str, temp_dir: Path) -> Path:
    target = temp_dir / "video_direct.mp4"
    total = 0
    async with httpx.AsyncClient(
        follow_redirects=True,
        timeout=60.0,
        headers={"User-Agent": BROWSER_UA},
    ) as client:
        async with client.stream("GET", url) as resp:
            if resp.status_code >= 400:
                raise HTTPException(
                    status_code=422,
                    detail=f"No se pudo descargar el video (HTTP {resp.status_code}).",
                )
            with target.open("wb") as fh:
                async for chunk in resp.aiter_bytes(chunk_size=1024 * 256):
                    total += len(chunk)
                    if total > MAX_VIDEO_BYTES:
                        raise HTTPException(
                            status_code=413,
                            detail=f"El archivo supera el límite de {MAX_VIDEO_MB} MB.",
                        )
                    fh.write(chunk)
    if total == 0:
        raise RuntimeError("El archivo de video descargado está vacío.")
    return target


async def download_social_video(
    url: str,
    platform_key: str,
    temp_dir: Path,
    cookie_path: Optional[Path],
) -> tuple[Path, dict[str, Any]]:
    try:
        return await asyncio.to_thread(_run_ytdlp_download, url, temp_dir, cookie_path)
    except HTTPException:
        raise
    except Exception as primary_err:
        if platform_key == "instagram":
            try:
                return await download_instagram_embed_fallback(url, temp_dir)
            except Exception:
                pass

        err_str = str(primary_err)
        low = err_str.lower()
        if any(tok in low for tok in ("login", "cookies", "sign in", "empty media", "rate-limit", "private")):
            raise HTTPException(
                status_code=422,
                detail="Esta publicación está restringida o requiere iniciar sesión. Guárdala en tu iPhone y súbela desde la pestaña Archivo para analizarla al instante.",
            )
        raise HTTPException(status_code=422, detail=f"No se pudo extraer el video: {err_str}")


# ---------------------------------------------------------------------------
# Gemini Files API (Streamed Upload) & Fast GenerateContent
# ---------------------------------------------------------------------------
async def _file_chunk_stream(file_path: Path, chunk_size: int = 256 * 1024) -> AsyncIterator[bytes]:
    with file_path.open("rb") as fh:
        while True:
            chunk = fh.read(chunk_size)
            if not chunk:
                break
            yield chunk


def extract_gemini_error(resp: httpx.Response, fallback: str) -> str:
    try:
        data = resp.json()
        msg = data.get("error", {}).get("message")
        if msg:
            return msg
    except Exception:
        pass
    return fallback


async def upload_file_to_gemini(
    file_path: Path,
    api_key: str,
    mime_type: Optional[str] = None,
    display_name: str = "video-lens-clip",
) -> dict[str, Any]:
    size_bytes = file_path.stat().st_size
    resolved_mime = mime_type or mimetypes.guess_type(file_path.name)[0] or "video/mp4"
    if not resolved_mime.startswith("video/") and not resolved_mime.startswith("audio/"):
        resolved_mime = "video/mp4"

    async with httpx.AsyncClient(timeout=180.0) as client:
        # Step 1: Start resumable upload
        start_resp = await client.post(
            f"{GEMINI_BASE}/upload/v1beta/files",
            headers={
                "x-goog-api-key": api_key,
                "X-Goog-Upload-Protocol": "resumable",
                "X-Goog-Upload-Command": "start",
                "X-Goog-Upload-Header-Content-Length": str(size_bytes),
                "X-Goog-Upload-Header-Content-Type": resolved_mime,
                "Content-Type": "application/json",
            },
            json={"file": {"display_name": display_name[:120]}},
        )
        if start_resp.status_code >= 400:
            raise HTTPException(
                status_code=502,
                detail=extract_gemini_error(start_resp, "Error iniciando la subida a Gemini Files API."),
            )

        upload_url = start_resp.headers.get("x-goog-upload-url")
        if not upload_url:
            raise HTTPException(status_code=502, detail="Gemini no devolvió URL de subida.")

        # Step 2: Stream file bytes (keeps RAM flat on 512MB containers)
        upload_resp = await client.post(
            upload_url,
            headers={
                "Content-Length": str(size_bytes),
                "X-Goog-Upload-Offset": "0",
                "X-Goog-Upload-Command": "upload, finalize",
            },
            content=_file_chunk_stream(file_path),
        )
        if upload_resp.status_code >= 400:
            raise HTTPException(
                status_code=502,
                detail=extract_gemini_error(upload_resp, "Error subiendo el video a Gemini."),
            )

        payload = upload_resp.json()
        file_obj = payload.get("file") or payload
        file_name = file_obj.get("name")
        if not file_name:
            raise HTTPException(status_code=502, detail="Respuesta inesperada de Gemini Files API.")

        # Step 3: Poll until ACTIVE
        for _ in range(45):
            state = file_obj.get("state")
            if state == "ACTIVE":
                return {
                    "name": file_name,
                    "uri": file_obj.get("uri"),
                    "mime_type": file_obj.get("mimeType") or resolved_mime,
                }
            if state == "FAILED":
                raise HTTPException(status_code=502, detail="Gemini no pudo procesar este formato de video.")

            await asyncio.sleep(1.5)
            poll_resp = await client.get(
                f"{GEMINI_BASE}/v1beta/{file_name}",
                headers={"x-goog-api-key": api_key},
            )
            if poll_resp.status_code >= 400:
                raise HTTPException(
                    status_code=502,
                    detail=extract_gemini_error(poll_resp, "Error verificando el procesamiento del video."),
                )
            file_obj = poll_resp.json()

        raise HTTPException(status_code=504, detail="Tiempo de espera agotado procesando el video.")


async def _single_gemini_call(
    api_key: str,
    model: str,
    contents: list[dict[str, Any]],
    timeout_sec: float = 45.0,
) -> str:
    url = f"{GEMINI_BASE}/v1beta/models/{model}:generateContent"
    body: dict[str, Any] = {
        "contents": contents,
        "generationConfig": {
            "thinkingConfig": {
                "thinkingLevel": "LOW",
            }
        },
    }

    async with httpx.AsyncClient(timeout=timeout_sec) as client:
        resp = await client.post(
            url,
            headers={
                "x-goog-api-key": api_key,
                "Content-Type": "application/json",
            },
            json=body,
        )

    if resp.status_code >= 400:
        raise HTTPException(
            status_code=resp.status_code if resp.status_code in (400, 401, 403, 404, 429) else 502,
            detail=extract_gemini_error(resp, f"Error de Gemini API (HTTP {resp.status_code})."),
        )

    data = resp.json()
    candidates = data.get("candidates") or []
    if not candidates:
        block_reason = (data.get("promptFeedback") or {}).get("blockReason")
        if block_reason:
            raise HTTPException(status_code=422, detail=f"Análisis bloqueado por política ({block_reason}).")
        raise HTTPException(status_code=502, detail="Gemini no devolvió texto de análisis.")

    parts = (candidates[0].get("content") or {}).get("parts") or []
    text = "\n".join(p.get("text", "") for p in parts if p.get("text") and not p.get("thought")).strip()
    if not text:
        raise HTTPException(status_code=502, detail="Gemini devolvió una respuesta vacía.")
    return text


async def call_gemini_generate(
    api_key: str,
    model: str,
    contents: list[dict[str, Any]],
) -> tuple[str, str]:
    try:
        text = await _single_gemini_call(api_key, model, contents, timeout_sec=50.0)
        return text, model
    except httpx.TimeoutException:
        if model != FALLBACK_MODEL:
            text = await _single_gemini_call(api_key, FALLBACK_MODEL, contents, timeout_sec=50.0)
            return text, FALLBACK_MODEL
        raise HTTPException(status_code=504, detail="El análisis tardó demasiado. Intenta de nuevo.")
    except HTTPException as exc:
        if exc.status_code in (404, 502, 503, 504) and model != FALLBACK_MODEL:
            text = await _single_gemini_call(api_key, FALLBACK_MODEL, contents, timeout_sec=50.0)
            return text, FALLBACK_MODEL
        raise


# ---------------------------------------------------------------------------
# Core Analysis Pipeline (shared by sync and async job endpoints)
# ---------------------------------------------------------------------------
async def run_url_analysis_pipeline(
    req: AnalyzeRequest,
    api_key: str,
    on_stage: Optional[Callable[[int, str], None]] = None,
) -> dict[str, Any]:
    def report_stage(idx: int, label: str) -> None:
        if on_stage:
            on_stage(idx, label)

    model = resolve_model(req.model)
    clean_url = validate_public_url(req.url)
    platform_key, platform_label = detect_platform(clean_url)
    prompt = build_prompt(req.mode, req.question)

    with tempfile.TemporaryDirectory(prefix="vlens_") as tmp:
        temp_dir = Path(tmp)
        cookie_path = write_optional_cookies(temp_dir)

        # Path A: YouTube ultra-fast path (oEmbed + native Gemini YouTube ingestion in parallel)
        yt_id = extract_youtube_id(clean_url)
        if yt_id:
            canonical_yt = f"https://www.youtube.com/watch?v={yt_id}"
            report_stage(1, "Analizando video y audio de YouTube...")
            meta_task = asyncio.create_task(fetch_youtube_oembed(canonical_yt, yt_id))
            try:
                analysis, used_model = await call_gemini_generate(
                    api_key=api_key,
                    model=model,
                    contents=[
                        {
                            "role": "user",
                            "parts": [
                                {"file_data": {"file_uri": canonical_yt}},
                                {"text": prompt},
                            ],
                        }
                    ],
                )
                metadata = await meta_task
                return {
                    "ok": True,
                    "model": used_model,
                    "platform": platform_label,
                    "source_url": canonical_yt,
                    "metadata": metadata,
                    "analysis": analysis,
                    "session": {
                        "kind": "youtube",
                        "file_uri": canonical_yt,
                        "mime_type": "video/*",
                    },
                }
            except HTTPException as exc:
                meta_task.cancel()
                if exc.status_code in (400, 401, 403, 429):
                    raise
                # Fall through to yt-dlp download only if native ingestion failed

        # Path B: Direct video URL
        report_stage(0, f"Extrayendo {platform_label}...")
        if platform_key == "direct_video":
            video_path = await download_direct_file(clean_url, temp_dir)
            metadata = {"title": Path(urlparse(clean_url).path).name or "Video directo"}
        else:
            # Path C: Instagram Reels, TikTok, Facebook, X, Vimeo, Reddit, etc.
            video_path, metadata = await download_social_video(clean_url, platform_key, temp_dir, cookie_path)

        report_stage(1, "Procesando fotogramas y pista de audio...")
        uploaded = await upload_file_to_gemini(
            file_path=video_path,
            api_key=api_key,
            display_name=metadata.get("title") or platform_label,
        )

        report_stage(2, "Generando análisis...")
        analysis, used_model = await call_gemini_generate(
            api_key=api_key,
            model=model,
            contents=[
                {
                    "role": "user",
                    "parts": [
                        {
                            "file_data": {
                                "mime_type": uploaded["mime_type"],
                                "file_uri": uploaded["uri"],
                            }
                        },
                        {"text": prompt},
                    ],
                }
            ],
        )

        return {
            "ok": True,
            "model": used_model,
            "platform": platform_label,
            "source_url": clean_url,
            "metadata": metadata,
            "analysis": analysis,
            "session": {
                "kind": "gemini_file",
                "file_uri": uploaded["uri"],
                "mime_type": uploaded["mime_type"],
            },
        }


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------
@app.get("/")
async def root() -> dict[str, Any]:
    return {"ok": True, "service": "apps-video-lens-api"}


@app.get("/health")
async def health() -> dict[str, Any]:
    return {
        "ok": True,
        "service": "apps-video-lens-api",
        "yt_dlp": CACHED_YTDLP_VERSION,
        "ffmpeg": CACHED_HAS_FFMPEG,
        "server_key_configured": bool(os.getenv("GEMINI_API_KEY", "").strip()),
        "default_model": DEFAULT_MODEL,
        "max_video_mb": MAX_VIDEO_MB,
    }


@app.post("/api/jobs")
async def create_url_job(
    req: AnalyzeRequest,
    x_gemini_key: Optional[str] = Header(default=None),
) -> dict[str, Any]:
    """Starts an async URL analysis job and returns immediately (<50ms) so mobile browsers never time out."""
    api_key = resolve_api_key(x_gemini_key)
    validate_public_url(req.url)
    prune_jobs()

    job_id = uuid.uuid4().hex
    JOBS[job_id] = {
        "id": job_id,
        "status": "running",
        "stage": 0,
        "stage_label": "Iniciando análisis...",
        "result": None,
        "error": None,
        "created_at": time.time(),
    }

    async def _worker() -> None:
        def _update(stage: int, label: str) -> None:
            if job_id in JOBS:
                JOBS[job_id]["stage"] = stage
                JOBS[job_id]["stage_label"] = label

        try:
            res = await run_url_analysis_pipeline(req, api_key, on_stage=_update)
            JOBS[job_id]["status"] = "done"
            JOBS[job_id]["stage"] = 2
            JOBS[job_id]["result"] = res
        except HTTPException as exc:
            JOBS[job_id]["status"] = "error"
            JOBS[job_id]["error"] = exc.detail
        except Exception as exc:
            JOBS[job_id]["status"] = "error"
            JOBS[job_id]["error"] = str(exc) or "Error inesperado procesando el video."

    asyncio.create_task(_worker())
    return {"ok": True, "job_id": job_id}


@app.post("/api/upload-jobs")
async def create_upload_job(
    file: UploadFile = File(...),
    mode: Literal["summary", "detailed", "transcript"] = Form("summary"),
    question: Optional[str] = Form(None),
    model: Optional[str] = Form(None),
    x_gemini_key: Optional[str] = Header(default=None),
) -> dict[str, Any]:
    """Saves uploaded video to temp disk, then processes asynchronously to prevent mobile timeouts."""
    api_key = resolve_api_key(x_gemini_key)
    resolved_model = resolve_model(model)
    prune_jobs()

    tmp_dir = Path(tempfile.mkdtemp(prefix="vlens_job_"))
    safe_name = re.sub(r"[^A-Za-z0-9._-]", "_", file.filename or "video.mp4")
    dest = tmp_dir / safe_name

    total = 0
    try:
        with dest.open("wb") as out:
            while True:
                chunk = await file.read(1024 * 512)
                if not chunk:
                    break
                total += len(chunk)
                if total > MAX_VIDEO_BYTES:
                    shutil.rmtree(tmp_dir, ignore_errors=True)
                    raise HTTPException(
                        status_code=413,
                        detail=f"El video supera el límite de {MAX_VIDEO_MB} MB.",
                    )
                out.write(chunk)
    except HTTPException:
        raise
    except Exception as exc:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        raise HTTPException(status_code=400, detail=f"Error recibiendo el archivo: {exc}") from exc

    if total == 0:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        raise HTTPException(status_code=400, detail="El archivo de video está vacío.")

    orig_filename = file.filename or "Video subido"
    content_type = file.content_type or "video/mp4"
    job_id = uuid.uuid4().hex
    JOBS[job_id] = {
        "id": job_id,
        "status": "running",
        "stage": 1,
        "stage_label": "Procesando fotogramas y pista de audio...",
        "result": None,
        "error": None,
        "created_at": time.time(),
    }

    async def _worker() -> None:
        try:
            prompt = build_prompt(mode, question)
            uploaded = await upload_file_to_gemini(
                file_path=dest,
                api_key=api_key,
                mime_type=content_type,
                display_name=safe_name,
            )
            JOBS[job_id]["stage"] = 2
            JOBS[job_id]["stage_label"] = "Generando análisis..."
            analysis, used_model = await call_gemini_generate(
                api_key=api_key,
                model=resolved_model,
                contents=[
                    {
                        "role": "user",
                        "parts": [
                            {
                                "file_data": {
                                    "mime_type": uploaded["mime_type"],
                                    "file_uri": uploaded["uri"],
                                }
                            },
                            {"text": prompt},
                        ],
                    }
                ],
            )
            JOBS[job_id]["status"] = "done"
            JOBS[job_id]["result"] = {
                "ok": True,
                "model": used_model,
                "platform": "Archivo local",
                "source_url": None,
                "metadata": {"title": orig_filename},
                "analysis": analysis,
                "session": {
                    "kind": "gemini_file",
                    "file_uri": uploaded["uri"],
                    "mime_type": uploaded["mime_type"],
                },
            }
        except HTTPException as exc:
            JOBS[job_id]["status"] = "error"
            JOBS[job_id]["error"] = exc.detail
        except Exception as exc:
            JOBS[job_id]["status"] = "error"
            JOBS[job_id]["error"] = str(exc) or "Error inesperado procesando el archivo."
        finally:
            shutil.rmtree(tmp_dir, ignore_errors=True)

    asyncio.create_task(_worker())
    return {"ok": True, "job_id": job_id}


@app.get("/api/jobs/{job_id}")
async def get_job_status(job_id: str) -> dict[str, Any]:
    job = JOBS.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Trabajo expirado o no encontrado.")
    return {
        "ok": True,
        "id": job["id"],
        "status": job["status"],
        "stage": job["stage"],
        "stage_label": job["stage_label"],
        "result": job["result"],
        "error": job["error"],
    }


@app.post("/api/analyze")
async def analyze_video_url(
    req: AnalyzeRequest,
    x_gemini_key: Optional[str] = Header(default=None),
) -> dict[str, Any]:
    api_key = resolve_api_key(x_gemini_key)
    return await run_url_analysis_pipeline(req, api_key)


@app.post("/api/chat")
async def chat_about_video(
    req: ChatRequest,
    x_gemini_key: Optional[str] = Header(default=None),
) -> dict[str, Any]:
    api_key = resolve_api_key(x_gemini_key)
    model = resolve_model(req.model)

    file_part: dict[str, Any] = {"file_uri": req.session.file_uri}
    if req.session.kind == "gemini_file" and req.session.mime_type:
        file_part["mime_type"] = req.session.mime_type

    contents: list[dict[str, Any]] = [
        {
            "role": "user",
            "parts": [
                {"file_data": file_part},
                {
                    "text": (
                        "Usa este video (imagen y audio) como referencia única para responder las preguntas del usuario "
                        "en español claro, directo y preciso. Incluye marcas de tiempo [MM:SS] si ayudan."
                    )
                },
            ],
        }
    ]

    for turn in req.history[-10:]:
        contents.append({"role": turn.role, "parts": [{"text": turn.text}]})

    contents.append({"role": "user", "parts": [{"text": req.question.strip()}]})

    answer, _ = await call_gemini_generate(api_key=api_key, model=model, contents=contents)
    return {"ok": True, "answer": answer}


# ---------------------------------------------------------------------------
# App 02 · Expert — Instant Briefing Dossier & Conversation Coach
# ---------------------------------------------------------------------------
class ExpertRequest(BaseModel):
    topic: str = Field(..., min_length=2, max_length=240)
    depth: Literal["quick", "standard", "deep"] = "deep"
    context: Optional[str] = Field(default=None, max_length=240)
    model: Optional[str] = None


class ExpertChatRequest(BaseModel):
    topic: str = Field(..., min_length=2, max_length=240)
    question: str = Field(..., min_length=1, max_length=1000)
    history: list[ChatTurn] = Field(default_factory=list)
    model: Optional[str] = None


def build_expert_prompt(topic: str, depth: str, context: Optional[str]) -> str:
    depth_guidance = {
        "quick": (
            "Nivel RÁPIDO (lectura de 60 segundos antes de entrar): "
            "conciso y de alto impacto; 3 highlights, 3 icebreakers, 3 smart_questions, "
            "2 tablas en rankings (4-6 filas cada una), 2 bloques en fundamentals, 6 términos en vocabulary, "
            "2 current_pulse, 2 classic_debates, 2 avoid_saying."
        ),
        "standard": (
            "Nivel COMPLETO (equilibrio ágil y sólido): "
            "4 highlights, 3-4 icebreakers, 4 smart_questions, "
            "2-3 tablas en rankings (6-8 filas cada una), 2-3 bloques en fundamentals, 8 términos en vocabulary, "
            "3 current_pulse, 3 classic_debates, 3 avoid_saying."
        ),
        "deep": (
            "Nivel A FONDO (dossier ejecutivo integral de verdadero experto): "
            "4 highlights de impacto, 4 icebreakers memorables, 5 smart_questions de nivel interno, "
            "3 tablas completas en rankings (6 a 8 filas reales en cada tabla, cubriendo referentes históricos, referentes actuales y top exponentes/regiones/categorías del tema), "
            "3 bloques estructurados en fundamentals (pilares técnicos, reglas/estructura y cómo evaluarlo con ojo experto), "
            "10 términos clave en vocabulary, 4 puntos en current_pulse, 4 classic_debates y 4 avoid_saying."
        ),
    }.get(depth, "")

    ctx_line = (
        f"\nCONTEXTO ADICIONAL: {context.strip()}."
        if context and context.strip()
        else ""
    )

    return (
        "Eres EXPERT, un asesor de inteligencia conversacional de primer nivel. "
        "Tu misión es preparar en segundos a alguien que NO sabe nada de un tema —cualquiera que sea— "
        "para que pueda romper el hielo, seguir la plática con seguridad y aportar comentarios que suenen a verdadero conocedor.\n\n"
        f"TEMA SOLICITADO: {topic.strip()}\n"
        f"{depth_guidance}{ctx_line}\n\n"
        "ADAPTACIÓN TOTAL A CUALQUIER TEMA (NO te limites a deportes):\n"
        "- **Deportes (fútbol, F1, NFL, tenis, NBA, etc.):** en `rankings` incluye referentes históricos y actuales "
        "(mejor jugador histórico/actual, goleador/récord, portero/posición clave, DT) + mejores equipos actuales e históricos de las 8 ligas/circuitos más importantes; "
        "en `fundamentals` incluye posiciones y reglas esenciales.\n"
        "- **Economía y Finanzas:** indicadores clave (inflación, tasas Fed/Banxico, PIB, S&P 500, bonos), economistas e inversionistas referentes "
        "(Keynes, Friedman, Buffett, Dalio, Powell), activos/instrumentos clave, cómo leer el ciclo económico y jerga financiera real.\n"
        "- **Fotografía:** maestros históricos y actuales (Cartier-Bresson, Ansel Adams, Leibovitz, McCurry), marcas/sistemas icónicos (Leica, Sony, Canon, Hasselblad, 35mm/medio formato), "
        "triángulo de exposición (apertura, obturación, ISO), focales clave (24mm, 35mm, 50mm, 85mm) y composición.\n"
        "- **Inteligencia Artificial (AI):** laboratorios y modelos líderes actuales (Google Gemini, OpenAI, Anthropic, Meta, DeepSeek, xAI), pioneros clave, "
        "arquitectura esencial (LLMs, razonamiento, agentes, RAG, multimodalidad, tokens) y debates de industria.\n"
        "- **Lectura / Literatura:** autores imprescindibles por época/región, obras maestras obligadas, géneros/corrientes, premios clave (Nobel, Pulitzer, Booker) y cómo comentar un libro con criterio.\n"
        "- **Música / Artistas / Películas / Cine:** referentes históricos y actuales por género o era, obras/álbumes/películas fundamentales, directores/productores clave, "
        "lenguaje técnico (mezcla, masterización, plano secuencia, fotografía, IMAX, A24) y escena actual.\n"
        "- **Cualquier otro tema (vinos, café, arquitectura, relojes, autos, historia, arte, ciencia, negocios, persona o artista específico):** "
        "aplica exactamente el mismo rigor con nombres reales, cifras verificables, rankings útiles, fundamentos claros y jerga real.\n\n"
        "REGLAS DE CALIDAD:\n"
        "- Español natural, claro, directo y actualizado (año 2026). Cero relleno ni clichés genéricos.\n"
        "- Cada dato debe ser concreto, escaneable en celular y útil en una conversación real.\n\n"
        "DEVUELVE EXCLUSIVAMENTE UN OBJETO JSON VÁLIDO con exactamente esta estructura:\n"
        "{\n"
        '  "topic": "Nombre limpio y bien escrito del tema",\n'
        '  "category": "Categoría breve (2-3 palabras)",\n'
        '  "elevator_pitch": "Explicación brillante y clara en 2 frases de qué es y por qué importa.",\n'
        '  "highlights": [\n'
        '    {"label": "Etiqueta corta (ej. Referente #1, Clave actual, Dato top, Regla de oro)", "value": "Dato breve y contundente (2-6 palabras)"}\n'
        '  ],\n'
        '  "icebreakers": [\n'
        '    {"line": "Frase natural lista para decir en voz alta", "why": "Por qué suena a experto y qué conversación abre"}\n'
        '  ],\n'
        '  "smart_questions": ["Pregunta inteligente para lanzarle a un conocedor"],\n'
        '  "rankings": [\n'
        '    {\n'
        '      "group": "Título de la tabla (ej. Referentes clave / Top 8 ligas — Actual / Obras o exponentes top)",\n'
        '      "items": [\n'
        '        {"label": "Categoría, liga o rubro", "value": "Nombre(s) exacto(s)", "note": "Razón o dato clave en 1 línea"}\n'
        '      ]\n'
        '    }\n'
        '  ],\n'
        '  "fundamentals": [\n'
        '    {\n'
        '      "title": "Apartado esencial (ej. Posiciones clave / Reglas / Pilares técnicos / Cómo entenderlo)",\n'
        '      "items": [\n'
        '        {"term": "Concepto clave", "detail": "Explicación cristalina en 1-2 líneas"}\n'
        '      ]\n'
        '    }\n'
        '  ],\n'
        '  "vocabulary": [\n'
        '    {"term": "Término de experto", "meaning": "Significado práctico para entenderlo al instante"}\n'
        '  ],\n'
        '  "current_pulse": ["Tendencia o suceso actual relevante hoy en este tema"],\n'
        '  "classic_debates": [\n'
        '    {"debate": "Debate clásico del tema", "angle": "Ángulo equilibrado e inteligente para opinar"}\n'
        '  ],\n'
        '  "avoid_saying": ["Error típico de principiante que conviene evitar"]\n'
        "}"
    )


def _parse_json_object(raw: str) -> dict[str, Any]:
    text = raw.strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text)
        text = re.sub(r"\s*```$", "", text)
    try:
        obj = json.loads(text)
        if isinstance(obj, dict):
            return obj
    except Exception:
        pass

    start = text.find("{")
    end = text.rfind("}")
    if start != -1 and end > start:
        obj = json.loads(text[start : end + 1])
        if isinstance(obj, dict):
            return obj
    raise ValueError("No se pudo interpretar el JSON estructurado del briefing.")


async def call_gemini_json(
    api_key: str,
    model: str,
    prompt: str,
) -> tuple[dict[str, Any], str]:
    async def _run(target_model: str) -> dict[str, Any]:
        url = f"{GEMINI_BASE}/v1beta/models/{target_model}:generateContent"
        body: dict[str, Any] = {
            "contents": [{"role": "user", "parts": [{"text": prompt}]}],
            "generationConfig": {
                "responseMimeType": "application/json",
                "maxOutputTokens": 8192,
                "thinkingConfig": {"thinkingLevel": "LOW"},
            },
        }
        async with httpx.AsyncClient(timeout=65.0) as client:
            resp = await client.post(
                url,
                headers={"x-goog-api-key": api_key, "Content-Type": "application/json"},
                json=body,
            )
        if resp.status_code >= 400:
            raise HTTPException(
                status_code=resp.status_code if resp.status_code in (400, 401, 403, 404, 429) else 502,
                detail=extract_gemini_error(resp, f"Error de Gemini API (HTTP {resp.status_code})."),
            )
        data = resp.json()
        candidates = data.get("candidates") or []
        if not candidates:
            raise HTTPException(status_code=502, detail="Gemini no devolvió contenido para este tema.")
        parts = (candidates[0].get("content") or {}).get("parts") or []
        raw_text = "\n".join(p.get("text", "") for p in parts if p.get("text") and not p.get("thought")).strip()
        if not raw_text:
            raise HTTPException(status_code=502, detail="Respuesta vacía de Gemini.")
        return _parse_json_object(raw_text)

    try:
        parsed = await _run(model)
        return parsed, model
    except (httpx.TimeoutException, ValueError, HTTPException) as exc:
        if isinstance(exc, HTTPException) and exc.status_code in (400, 401, 403, 429):
            raise
        if model != FALLBACK_MODEL:
            parsed = await _run(FALLBACK_MODEL)
            return parsed, FALLBACK_MODEL
        if isinstance(exc, HTTPException):
            raise
        raise HTTPException(status_code=502, detail="No se pudo estructurar el briefing. Intenta de nuevo.") from exc


@app.post("/api/expert")
async def generate_expert_briefing(
    req: ExpertRequest,
    x_gemini_key: Optional[str] = Header(default=None),
) -> dict[str, Any]:
    api_key = resolve_api_key(x_gemini_key)
    model = resolve_model(req.model)
    prompt = build_expert_prompt(req.topic, req.depth, req.context)
    briefing, used_model = await call_gemini_json(api_key=api_key, model=model, prompt=prompt)
    return {
        "ok": True,
        "model": used_model,
        "depth": req.depth,
        "briefing": briefing,
    }


@app.post("/api/expert/chat")
async def expert_followup_chat(
    req: ExpertChatRequest,
    x_gemini_key: Optional[str] = Header(default=None),
) -> dict[str, Any]:
    api_key = resolve_api_key(x_gemini_key)
    model = resolve_model(req.model)

    contents: list[dict[str, Any]] = [
        {
            "role": "user",
            "parts": [
                {
                    "text": (
                        f"Eres EXPERT, un asesor conversacional sobre el tema '{req.topic.strip()}'. "
                        "Responde en español claro, directo, elegante y útil para alguien que quiere lucirse en una conversación real. "
                        "Da datos concretos, nombres reales y respuestas fáciles de escanear en celular (sin saludos ni relleno)."
                    )
                }
            ],
        }
    ]

    for turn in req.history[-10:]:
        contents.append({"role": turn.role, "parts": [{"text": turn.text}]})

    contents.append({"role": "user", "parts": [{"text": req.question.strip()}]})

    answer, _ = await call_gemini_generate(api_key=api_key, model=model, contents=contents)
    return {"ok": True, "answer": answer}

