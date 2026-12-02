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
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from html.parser import HTMLParser
from pathlib import Path
from typing import Any, AsyncIterator, Callable, Literal, Optional
from urllib.parse import parse_qs, quote_plus, urlparse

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
# App 02 · Expert v2 — Live Web-Grounded Dynamic Dashboard Engine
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


def _today_es() -> str:
    tz_mx = timezone(timedelta(hours=-6))
    now = datetime.now(tz_mx)
    months = [
        "enero", "febrero", "marzo", "abril", "mayo", "junio",
        "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre",
    ]
    return f"{now.day} de {months[now.month - 1]} de {now.year}"


def _norm_key(text: str) -> str:
    s = str(text or "").strip().lower()
    for a, b in (("á", "a"), ("é", "e"), ("í", "i"), ("ó", "o"), ("ú", "u"), ("ñ", "n"), ("ü", "u")):
        s = s.replace(a, b)
    s = re.sub(r"[^a-z0-9]+", " ", s).strip()
    return s


class _WikiTableTextParser(HTMLParser):
    """Converts MediaWiki parsed HTML into compact text preserving headings, table rows, and exact /wiki/ links."""

    def __init__(self, tables_only: bool = False) -> None:
        super().__init__()
        self.tables_only = tables_only
        self.out: list[str] = []
        self.wiki_links: dict[str, str] = {}
        self._skip_depth = 0
        self._table_depth = 0
        self._in_heading = False
        self._in_cell = False
        self._link_target: Optional[str] = None
        self._link_buf: list[str] = []

    def _emit_allowed(self) -> bool:
        if self._skip_depth:
            return False
        if not self.tables_only:
            return True
        return self._table_depth > 0 or self._in_heading

    def handle_starttag(self, tag: str, attrs: list[tuple[str, Optional[str]]]) -> None:
        if tag in ("style", "script", "sup"):
            self._skip_depth += 1
            return
        if self._skip_depth:
            return

        attr_map = dict(attrs)
        if tag == "table":
            self._table_depth += 1
        elif tag in ("h2", "h3", "h4"):
            self._in_heading = True
            self.out.append("\n### ")
        elif tag == "tr" and self._emit_allowed():
            self.out.append("\n")
        elif tag in ("td", "th") and self._emit_allowed():
            if self._in_cell:
                self.out.append(" | ")
            self._in_cell = True
        elif tag in ("p", "li", "br") and self._emit_allowed():
            self.out.append("\n")
        elif tag == "a":
            href = attr_map.get("href") or ""
            title = attr_map.get("title") or ""
            if href.startswith("/wiki/") and ":" not in href[6:] and title and not title.endswith("(page does not exist)"):
                self._link_target = title
                self._link_buf = []

    def handle_endtag(self, tag: str) -> None:
        if tag in ("style", "script", "sup"):
            self._skip_depth = max(0, self._skip_depth - 1)
            return
        if self._skip_depth:
            return
        if tag == "table":
            self._table_depth = max(0, self._table_depth - 1)
            self._in_cell = False
        elif tag in ("h2", "h3", "h4"):
            self._in_heading = False
            self.out.append("\n")
        elif tag == "tr":
            self._in_cell = False
        elif tag == "a" and self._link_target:
            label = re.sub(r"\s+", " ", "".join(self._link_buf)).strip()
            k = _norm_key(label)
            if k and len(k) >= 2 and k not in self.wiki_links:
                self.wiki_links[k] = self._link_target
            self._link_target = None
            self._link_buf = []

    def handle_data(self, data: str) -> None:
        if self._skip_depth:
            return
        if self._link_target is not None:
            self._link_buf.append(data)
        if not self._emit_allowed():
            return
        cleaned = re.sub(r"\s+", " ", data)
        if cleaned.strip():
            self.out.append(cleaned)

    def get_text(self) -> str:
        raw = "".join(self.out)
        raw = re.sub(r"\n{3,}", "\n\n", raw)
        lines = [ln.strip() for ln in raw.splitlines() if ln.strip()]
        return "\n".join(lines)


def _detect_espn_league(topic: str) -> Optional[tuple[str, str, str]]:
    t_norm = _norm_key(topic)
    rules = [
        (("liga mx femenil", "futbol mexicano femenil"), ("soccer", "mex.w.1", "Liga MX Femenil")),
        (("futbol mexicano", "liga mx", "ligamx", "clausura", "apertura", "futbol de mexico"), ("soccer", "mex.1", "Liga MX")),
        (("premier league", "futbol ingles", "futbol de inglaterra"), ("soccer", "eng.1", "Premier League")),
        (("la liga", "laliga", "futbol espanol", "futbol de espana"), ("soccer", "esp.1", "LaLiga")),
        (("champions", "ucl", "orejona"), ("soccer", "uefa.champions", "UEFA Champions League")),
        (("serie a", "futbol italiano", "calcio"), ("soccer", "ita.1", "Serie A")),
        (("bundesliga", "futbol aleman"), ("soccer", "ger.1", "Bundesliga")),
        (("ligue 1", "futbol frances"), ("soccer", "fra.1", "Ligue 1")),
        (("mls", "major league soccer"), ("soccer", "usa.1", "MLS")),
        (("libertadores", "copa libertadores"), ("soccer", "conmebol.libertadores", "Copa Libertadores")),
        (("mundial", "world cup", "copa del mundo", "fifa"), ("soccer", "fifa.world", "Copa Mundial FIFA")),
        (("wnba",), ("basketball", "wnba", "WNBA")),
        (("nba", "basquetbol", "baloncesto"), ("basketball", "nba", "NBA")),
        (("nfl", "futbol americano", "super bowl"), ("football", "nfl", "NFL")),
        (("mlb", "beisbol", "grandes ligas"), ("baseball", "mlb", "MLB")),
        (("nhl", "hockey"), ("hockey", "nhl", "NHL")),
        (("formula 1", "f1", "automovilismo"), ("racing", "f1", "Formula 1")),
        (("ufc", "mma", "artes marciales mixtas"), ("mma", "ufc", "UFC")),
        (("tenis", "atp", "grand slam", "wimbledon", "roland garros"), ("tennis", "atp", "ATP Tennis")),
        (("golf", "pga", "masters"), ("golf", "pga", "PGA Tour")),
    ]
    for keywords, target in rules:
        if any(k in t_norm for k in keywords):
            return target
    return None


def _is_general_football(topic: str) -> bool:
    t_norm = _norm_key(topic)
    if _detect_espn_league(topic) is not None:
        return False
    if "americano" in t_norm or "nfl" in t_norm or "college" in t_norm:
        return False
    return any(tok in t_norm.split() for tok in ("futbol", "soccer", "balompie")) or t_norm in ("futbol", "soccer")


def _register_team_logo(logos: dict[str, str], team_obj: dict[str, Any]) -> None:
    logo_list = team_obj.get("logos") or []
    logo_url = ""
    if logo_list and isinstance(logo_list[0], dict):
        logo_url = (logo_list[0].get("href") or "").strip()
    elif isinstance(team_obj.get("logo"), str):
        logo_url = team_obj["logo"].strip()
    if not logo_url:
        return

    names = [
        team_obj.get("displayName"),
        team_obj.get("shortDisplayName"),
        team_obj.get("name"),
        team_obj.get("nickname"),
        team_obj.get("location"),
    ]
    for nm in names:
        k = _norm_key(nm or "")
        if k and len(k) >= 3:
            logos[k] = logo_url

    # Common Spanish club aliases so Spanish club names always match ESPN PNG crests
    dn = _norm_key(team_obj.get("displayName") or "")
    aliases: dict[str, list[str]] = {
        "guadalajara": ["chivas", "chivas de guadalajara", "club deportivo guadalajara"],
        "america": ["club america", "aguilas", "america"],
        "monterrey": ["rayados", "rayados de monterrey", "cf monterrey"],
        "tigres uanl": ["tigres", "tigres de la uanl"],
        "pumas unam": ["pumas", "unam", "club universidad nacional"],
        "cruz azul": ["la maquina", "cruz azul"],
        "toluca": ["deportivo toluca", "diablos rojos"],
        "pachuca": ["tuzos", "cf pachuca"],
        "atlas": ["atlas fc", "rojinegros"],
        "leon": ["club leon", "la fiera"],
        "santos laguna": ["santos", "club santos laguna"],
        "tijuana": ["xolos", "club tijuana", "xolos de tijuana"],
        "atletico de san luis": ["san luis", "atletico san luis"],
        "fc juarez": ["juarez", "bravos", "bravos de juarez"],
        "mazatlan fc": ["mazatlan", "canoneros"],
        "puebla": ["club puebla", "la franja"],
        "necaxa": ["club necaxa", "rayos"],
        "queretaro": ["gallos blancos", "queretaro fc"],
        "paris saint-germain": ["psg", "paris saint germain", "paris sg"],
        "bayern munich": ["bayern", "bayern munich", "fc bayern"],
        "barcelona": ["fc barcelona", "barca", "barcelona"],
        "real madrid": ["real madrid", "real madrid cf"],
        "manchester city": ["man city", "manchester city"],
        "manchester united": ["man united", "manchester united"],
        "inter": ["inter de milan", "inter milan", "internazionale"],
        "ac milan": ["milan", "ac milan"],
    }
    for base, alts in aliases.items():
        if base in dn:
            for alt in alts:
                logos[_norm_key(alt)] = logo_url


async def _fetch_espn_sports(
    sport: str,
    league: str,
    label: str,
) -> tuple[str, list[dict[str, str]], dict[str, str], str]:
    parts: list[str] = [f"=== DATOS EN VIVO DE ESPN ({label}) ==="]
    sources: list[dict[str, str]] = []
    entity_logos: dict[str, str] = {}
    league_logo = ""

    tz_mx = timezone(timedelta(hours=-6))
    now = datetime.now(tz_mx)
    start_dt = (now - timedelta(days=18)).strftime("%Y%m%d")
    end_dt = (now + timedelta(days=7)).strftime("%Y%m%d")

    standings_url = f"https://site.api.espn.com/apis/v2/sports/{sport}/{league}/standings"
    scoreboard_url = f"https://site.api.espn.com/apis/site/v2/sports/{sport}/{league}/scoreboard?dates={start_dt}-{end_dt}"
    teams_url = f"https://site.api.espn.com/apis/site/v2/sports/{sport}/{league}/teams"
    news_url = f"https://site.api.espn.com/apis/site/v2/sports/{sport}/{league}/news"

    async with httpx.AsyncClient(
        timeout=12.0,
        headers={"User-Agent": BROWSER_UA, "Accept": "application/json"},
        follow_redirects=True,
    ) as client:
        resps = await asyncio.gather(
            client.get(standings_url),
            client.get(scoreboard_url),
            client.get(teams_url),
            client.get(news_url),
            return_exceptions=True,
        )

    # 1. Standings + Team Logos
    if isinstance(resps[0], httpx.Response) and resps[0].status_code == 200:
        try:
            sd = resps[0].json()
            season_name = sd.get("name") or label
            parts.append(f"\n[TABLA GENERAL EN VIVO — {season_name}]")
            groups = sd.get("children") or ([sd] if sd.get("standings") else [])
            added_rows = 0
            for grp in groups[:3]:
                gname = grp.get("name") or ""
                entries = (grp.get("standings") or {}).get("entries") or []
                if not entries:
                    continue
                if gname:
                    parts.append(f"Grupo/Torneo: {gname}")
                for idx, entry in enumerate(entries[:20], start=1):
                    team_obj = entry.get("team") or {}
                    _register_team_logo(entity_logos, team_obj)
                    team = team_obj.get("displayName") or "?"
                    st = {s.get("name"): s.get("displayValue") for s in (entry.get("stats") or [])}
                    rank = st.get("rank") or str(idx)
                    added_rows += 1
                    if sport == "soccer":
                        parts.append(
                            f"{rank}. {team} | PJ:{st.get('gamesPlayed','-')} G:{st.get('wins','-')} "
                            f"E:{st.get('ties','-')} P:{st.get('losses','-')} DG:{st.get('pointDifferential','-')} Pts:{st.get('points','-')}"
                        )
                    else:
                        parts.append(
                            f"{rank}. {team} | W:{st.get('wins','-')} L:{st.get('losses','-')} PCT:{st.get('winPercent', st.get('points','-'))}"
                        )
            if added_rows > 0:
                sources.append({"title": f"ESPN · {label} En Vivo", "url": "https://www.espn.com.mx/"})
        except Exception:
            pass

    # 2. Recent & Upcoming Scoreboard + League Logo
    if isinstance(resps[1], httpx.Response) and resps[1].status_code == 200:
        try:
            sb = resps[1].json()
            leagues_meta = sb.get("leagues") or []
            if leagues_meta and isinstance(leagues_meta[0], dict):
                l_logos = leagues_meta[0].get("logos") or []
                if l_logos and isinstance(l_logos[0], dict):
                    league_logo = (l_logos[0].get("href") or "").strip()
            events = sb.get("events") or []
            if events:
                parts.append("\n[RESULTADOS RECIENTES Y PRÓXIMOS PARTIDOS]")
                for ev in events[-16:]:
                    comp = (ev.get("competitions") or [{}])[0]
                    comps = comp.get("competitors") or []
                    home = next((c for c in comps if c.get("homeAway") == "home"), comps[0] if comps else {})
                    away = next((c for c in comps if c.get("homeAway") == "away"), comps[1] if len(comps) > 1 else {})
                    h_team = home.get("team") or {}
                    a_team = away.get("team") or {}
                    _register_team_logo(entity_logos, h_team)
                    _register_team_logo(entity_logos, a_team)
                    h_name = h_team.get("shortDisplayName") or h_team.get("displayName") or ""
                    a_name = a_team.get("shortDisplayName") or a_team.get("displayName") or ""
                    h_score = home.get("score", "")
                    a_score = away.get("score", "")
                    st_detail = ((ev.get("status") or {}).get("type") or {}).get("shortDetail") or ""
                    date_s = (ev.get("date") or "")[:10]
                    parts.append(f"{date_s} | {h_name} {h_score} - {a_score} {a_name} ({st_detail})")
        except Exception:
            pass

    # 3. Full Teams Directory Logos
    if isinstance(resps[2], httpx.Response) and resps[2].status_code == 200:
        try:
            td = resps[2].json()
            for sp in (td.get("sports") or []):
                for lg in (sp.get("leagues") or []):
                    for item in (lg.get("teams") or []):
                        t_obj = item.get("team") or {}
                        _register_team_logo(entity_logos, t_obj)
        except Exception:
            pass

    # 4. Live News
    if isinstance(resps[3], httpx.Response) and resps[3].status_code == 200:
        try:
            nd = resps[3].json()
            articles = nd.get("articles") or []
            if articles:
                parts.append("\n[NOTICIAS RECIENTES ESPN]")
                for art in articles[:8]:
                    pub = (art.get("published") or "")[:10]
                    hl = art.get("headline") or ""
                    desc = art.get("description") or ""
                    if hl:
                        parts.append(f"- ({pub}) {hl}: {desc[:160]}")
        except Exception:
            pass

    return "\n".join(parts), sources, entity_logos, league_logo


async def _fetch_world_football_snapshot() -> tuple[str, list[dict[str, str]], dict[str, str], str]:
    """Fetches live Top-8 world football league leaders + official club crests + Champions scores in parallel."""
    top_leagues = [
        ("eng.1", "Premier League (Inglaterra)"),
        ("esp.1", "LaLiga (España)"),
        ("ita.1", "Serie A (Italia)"),
        ("ger.1", "Bundesliga (Alemania)"),
        ("fra.1", "Ligue 1 (Francia)"),
        ("mex.1", "Liga MX (México)"),
        ("uefa.champions", "UEFA Champions League"),
        ("usa.1", "MLS (EE. UU.)"),
    ]
    parts: list[str] = ["=== PANORAMA EN VIVO DEL FÚTBOL MUNDIAL (TOP 8 LIGAS · ESPN) ==="]
    sources: list[dict[str, str]] = []
    entity_logos: dict[str, str] = {}

    async with httpx.AsyncClient(
        timeout=10.0,
        headers={"User-Agent": BROWSER_UA, "Accept": "application/json"},
        follow_redirects=True,
    ) as client:
        standings_tasks = [
            client.get(f"https://site.api.espn.com/apis/v2/sports/soccer/{code}/standings")
            for code, _ in top_leagues
        ]
        ucl_sb = client.get("https://site.api.espn.com/apis/site/v2/sports/soccer/uefa.champions/scoreboard")
        resps = await asyncio.gather(*standings_tasks, ucl_sb, return_exceptions=True)

    got_any = False
    for (code, label), resp in zip(top_leagues, resps[:-1]):
        if not isinstance(resp, httpx.Response) or resp.status_code != 200:
            continue
        try:
            sd = resp.json()
            groups = sd.get("children") or ([sd] if sd.get("standings") else [])
            entries = []
            for grp in groups:
                ents = (grp.get("standings") or {}).get("entries") or []
                if ents:
                    entries = ents
                    break
            if not entries:
                continue
            got_any = True
            top3 = []
            for idx, entry in enumerate(entries[:6], start=1):
                team_obj = entry.get("team") or {}
                _register_team_logo(entity_logos, team_obj)
                if idx <= 3:
                    st = {s.get("name"): s.get("displayValue") for s in (entry.get("stats") or [])}
                    top3.append(f"#{idx} {team_obj.get('displayName','?')} ({st.get('points','-')} pts, PJ:{st.get('gamesPlayed','-')})")
            if top3:
                parts.append(f"- {label}: " + " | ".join(top3))
        except Exception:
            continue

    ucl_resp = resps[-1]
    if isinstance(ucl_resp, httpx.Response) and ucl_resp.status_code == 200:
        try:
            events = (ucl_resp.json().get("events") or [])[:8]
            if events:
                parts.append("\n[MARCADORES RECIENTES CHAMPIONS LEAGUE]")
                for ev in events:
                    comp = (ev.get("competitions") or [{}])[0]
                    comps = comp.get("competitors") or []
                    if len(comps) < 2:
                        continue
                    home = next((c for c in comps if c.get("homeAway") == "home"), comps[0])
                    away = next((c for c in comps if c.get("homeAway") == "away"), comps[1])
                    _register_team_logo(entity_logos, home.get("team") or {})
                    _register_team_logo(entity_logos, away.get("team") or {})
                    hn = (home.get("team") or {}).get("shortDisplayName") or ""
                    an = (away.get("team") or {}).get("shortDisplayName") or ""
                    st_d = ((ev.get("status") or {}).get("type") or {}).get("shortDetail") or ""
                    parts.append(f"{(ev.get('date') or '')[:10]} | {hn} {home.get('score','')} - {away.get('score','')} {an} ({st_d})")
        except Exception:
            pass

    if got_any:
        sources.append({"title": "ESPN · Top 8 Ligas del Mundo En Vivo", "url": "https://www.espn.com.mx/futbol/"})
    return ("\n".join(parts) if got_any else ""), sources, entity_logos, ""


async def _fetch_google_news_rss(
    client: httpx.AsyncClient,
    query: str,
    limit: int = 10,
    lang: str = "es",
) -> tuple[str, list[dict[str, str]]]:
    if lang == "en":
        url = f"https://news.google.com/rss/search?q={quote_plus(query)}&hl=en-US&gl=US&ceid=US:en"
    else:
        url = f"https://news.google.com/rss/search?q={quote_plus(query)}&hl=es-419&gl=MX&ceid=MX:es-419"
    try:
        resp = await client.get(url)
        if resp.status_code != 200:
            return "", []
        root = ET.fromstring(resp.text)
        items = root.findall(".//item")[:limit]
        lines = [f"=== NOTICIAS RECIENTES EN VIVO ({lang.upper()} · {query}) ==="]
        sources: list[dict[str, str]] = []
        for it in items:
            title = (it.findtext("title") or "").strip()
            pub = (it.findtext("pubDate") or "").strip()[:22]
            link = (it.findtext("link") or "").strip()
            if title:
                lines.append(f"- [{pub}] {title}")
            if link and len(sources) < 2:
                src_el = it.find("source")
                src_name = (src_el.text if src_el is not None and src_el.text else "Google News").strip()
                sources.append({"title": f"{src_name} · {title[:42]}", "url": link})
        return "\n".join(lines), sources
    except Exception:
        return "", []


async def _fetch_live_markets_snapshot(
    client: httpx.AsyncClient,
) -> tuple[str, list[dict[str, str]]]:
    """Fetches real-time FX (USD/MXN, EUR/MXN, EUR/USD, GBP/USD, JPY) and crypto (BTC/ETH/SOL/XRP) from free APIs."""
    lines = ["=== MERCADOS EN VIVO (TIEMPO REAL) ==="]
    sources: list[dict[str, str]] = []
    fx_task = client.get("https://open.er-api.com/v6/latest/USD")
    crypto_task = client.get(
        "https://api.coingecko.com/api/v3/simple/price",
        params={"ids": "bitcoin,ethereum,solana,ripple", "vs_currencies": "usd", "include_24hr_change": "true"},
    )
    resps = await asyncio.gather(fx_task, crypto_task, return_exceptions=True)

    if isinstance(resps[0], httpx.Response) and resps[0].status_code == 200:
        try:
            rates = resps[0].json().get("rates") or {}
            mxn = rates.get("MXN")
            eur = rates.get("EUR")
            gbp = rates.get("GBP")
            jpy = rates.get("JPY")
            if mxn:
                lines.append(f"- Tipo de cambio USD/MXN hoy: ${mxn:.2f} MXN")
            if mxn and eur:
                lines.append(f"- Tipo de cambio EUR/MXN hoy: ${(mxn / eur):.2f} MXN")
                lines.append(f"- Par EUR/USD hoy: ${(1.0 / eur):.4f} USD")
            if gbp:
                lines.append(f"- Par GBP/USD hoy: ${(1.0 / gbp):.4f} USD")
            if jpy:
                lines.append(f"- Par USD/JPY hoy: ¥{jpy:.2f} JPY")
            sources.append({"title": "ExchangeRate API · Divisas en vivo", "url": "https://www.banxico.org.mx/"})
        except Exception:
            pass

    if isinstance(resps[1], httpx.Response) and resps[1].status_code == 200:
        try:
            cd = resps[1].json()
            for cid, label in (
                ("bitcoin", "Bitcoin (BTC)"),
                ("ethereum", "Ethereum (ETH)"),
                ("solana", "Solana (SOL)"),
                ("ripple", "XRP"),
            ):
                row = cd.get(cid) or {}
                usd = row.get("usd")
                chg = row.get("usd_24h_change")
                if usd is not None:
                    chg_s = f" ({chg:+.1f}% 24h)" if isinstance(chg, (int, float)) else ""
                    fmt = f"${usd:,.2f}" if usd < 10 else f"${usd:,.0f}"
                    lines.append(f"- {label}: {fmt} USD{chg_s}")
            sources.append({"title": "CoinGecko · Cripto en vivo", "url": "https://www.coingecko.com/"})
        except Exception:
            pass

    return ("\n".join(lines) if len(lines) > 1 else ""), sources


async def _fetch_itunes_catalog(
    client: httpx.AsyncClient,
    topic: str,
) -> tuple[str, list[dict[str, str]], dict[str, str], str]:
    """Fetches real albums, release dates & 500x500 covers from free Apple iTunes Search API."""
    lines = [f"=== CATÁLOGO MUSICAL EN VIVO (APPLE MUSIC / ITUNES · {topic}) ==="]
    logos: dict[str, str] = {}
    sources: list[dict[str, str]] = []
    try:
        resp = await client.get(
            "https://itunes.apple.com/search",
            params={"term": topic.strip(), "entity": "album", "limit": "14", "country": "MX"},
        )
        if resp.status_code != 200:
            return "", [], {}, ""
        results = resp.json().get("results") or []
        seen_alb: set[str] = set()
        for r in results:
            alb = (r.get("collectionName") or "").strip()
            art_name = (r.get("artistName") or "").strip()
            rel = (r.get("releaseDate") or "")[:10]
            genre = (r.get("primaryGenreName") or "").strip()
            tracks = r.get("trackCount") or ""
            art_url = (r.get("artworkUrl100") or "").replace("100x100bb", "500x500bb")
            if not alb or _norm_key(alb) in seen_alb:
                continue
            seen_alb.add(_norm_key(alb))
            lines.append(f"- {alb} | {art_name} | Lanzamiento: {rel} | Género: {genre} | {tracks} tracks")
            if art_url:
                logos[_norm_key(alb)] = art_url
                clean_alb = re.sub(r"\s*\([^)]*\)\s*", "", alb).strip()
                if clean_alb:
                    logos[_norm_key(clean_alb)] = art_url
        if len(lines) > 1:
            sources.append({"title": f"Apple Music · Catálogo {topic[:28]}", "url": "https://music.apple.com/"})
            return "\n".join(lines), sources, logos, ""
    except Exception:
        pass
    return "", [], {}, ""


async def _fetch_openlibrary_books(
    client: httpx.AsyncClient,
    topic: str,
) -> tuple[str, list[dict[str, str]], dict[str, str], str]:
    """Fetches classic & current books + HD covers from free OpenLibrary API."""
    lines = [f"=== CATÁLOGO EDITORIAL (OPEN LIBRARY · {topic}) ==="]
    covers: dict[str, str] = {}
    sources: list[dict[str, str]] = []
    try:
        q = "classic world literature novels" if any(k in _norm_key(topic) for k in ("lectura", "literatura", "libros")) else topic.strip()
        resp = await client.get(
            "https://openlibrary.org/search.json",
            params={"q": q, "limit": "14", "fields": "title,author_name,first_publish_year,cover_i"},
        )
        if resp.status_code != 200:
            return "", [], {}, ""
        docs = resp.json().get("docs") or []
        for d in docs:
            title = (d.get("title") or "").strip()
            author = ((d.get("author_name") or [""])[0] or "").strip()
            yr = d.get("first_publish_year") or ""
            cid = d.get("cover_i")
            if not title:
                continue
            lines.append(f"- {title} | {author} ({yr})")
            if cid:
                covers[_norm_key(title)] = f"https://covers.openlibrary.org/b/id/{cid}-M.jpg"
        if len(lines) > 1:
            sources.append({"title": "Open Library · Catálogo Editorial", "url": "https://openlibrary.org/"})
            return "\n".join(lines), sources, covers, ""
    except Exception:
        pass
    return "", [], {}, ""


def _is_noisy_wiki_title(title: str, query_norm: str) -> bool:
    tl = _norm_key(title)
    if any(bad in tl for bad in ("desambiguacion", "disambiguation", "anexo:episodios")):
        return True
    if any(tl.startswith(pref) for pref in ("ministerio de ", "ministry of ", "secretaria de ", "departamento de ")):
        if not any(k in query_norm for k in ("ministerio", "ministry", "secretaria", "gobierno", "peru", "espana", "colombia")):
            return True
    return False


async def _resolve_en_langlink(client: httpx.AsyncClient, es_title: str) -> str:
    """Uses Wikipedia's own interwiki langlinks to get the exact canonical English title for any Spanish article."""
    try:
        resp = await client.get(
            "https://es.wikipedia.org/w/api.php",
            params={
                "action": "query",
                "titles": es_title,
                "prop": "langlinks",
                "lllang": "en",
                "redirects": "1",
                "format": "json",
            },
        )
        if resp.status_code != 200:
            return ""
        pages = ((resp.json().get("query") or {}).get("pages") or {}).values()
        for p in pages:
            lls = p.get("langlinks") or []
            if lls and lls[0].get("*"):
                return str(lls[0]["*"]).strip()
    except Exception:
        pass
    return ""


async def _fetch_wiki_page_parsed(
    client: httpx.AsyncClient,
    lang: str,
    title: str,
    max_chars: int = 12000,
    tables_only: bool = False,
) -> tuple[str, Optional[dict[str, str]], dict[str, str]]:
    api = f"https://{lang}.wikipedia.org/w/api.php"
    try:
        resp = await client.get(
            api,
            params={
                "action": "parse",
                "page": title,
                "prop": "text",
                "redirects": "1",
                "format": "json",
            },
        )
        if resp.status_code != 200:
            return "", None, {}
        data = resp.json()
        parsed = data.get("parse") or {}
        html_body = (parsed.get("text") or {}).get("*") or ""
        if not html_body:
            return "", None, {}
        parser = _WikiTableTextParser(tables_only=tables_only)
        parser.feed(html_body)
        text = parser.get_text()[:max_chars]
        page_title = parsed.get("title") or title
        url = f"https://{lang}.wikipedia.org/wiki/{quote_plus(page_title.replace(' ', '_'))}"
        return f"=== WIKIPEDIA ({lang.upper()}): {page_title} ===\n{text}", {
            "title": f"Wikipedia · {page_title}",
            "url": url,
        }, parser.wiki_links
    except Exception:
        return "", None, {}


async def _fetch_wikipedia_context(
    client: httpx.AsyncClient,
    topic: str,
) -> tuple[str, list[dict[str, str]], dict[str, str], str]:
    """Returns (context_text, sources, wiki_links, canonical_en_title)."""
    t_norm = _norm_key(topic)
    tz_mx = timezone(timedelta(hours=-6))
    now = datetime.now(tz_mx)
    tasks: list[Any] = []
    canonical_en = ""

    if any(k in t_norm for k in ("mcu", "marvel", "ucm", "avengers", "vengadores")):
        canonical_en = "Marvel Cinematic Universe"
        tasks.append(_fetch_wiki_page_parsed(client, "en", "List of Marvel Cinematic Universe films", 12000, tables_only=True))
        tasks.append(_fetch_wiki_page_parsed(client, "en", "Marvel Cinematic Universe: Phase Six", 8000, tables_only=True))
        tasks.append(_fetch_wiki_page_parsed(client, "en", "List of Marvel Cinematic Universe television series", 10000, tables_only=True))
    elif any(k in t_norm for k in ("star wars", "guerra de las galaxias")):
        canonical_en = "Star Wars"
        tasks.append(_fetch_wiki_page_parsed(client, "en", "List of Star Wars films", 10000, tables_only=True))
        tasks.append(_fetch_wiki_page_parsed(client, "en", "List of Star Wars television series", 8000, tables_only=True))
    elif any(k in t_norm for k in ("liga mx", "futbol mexicano", "futbol de mexico", "clausura", "apertura")):
        canonical_en = "Liga MX"
        torneo = f"Torneo Apertura {now.year} (México)" if now.month >= 7 else f"Torneo Clausura {now.year} (México)"
        tasks.append(_fetch_wiki_page_parsed(client, "es", torneo, 14000, tables_only=False))
        tasks.append(_fetch_wiki_page_parsed(client, "es", "Primera División de México", 6500, tables_only=False))
    elif _is_general_football(topic):
        canonical_en = "Association football"
        tasks.append(_fetch_wiki_page_parsed(client, "en", "2026 FIFA World Cup", 9000, tables_only=False))
        tasks.append(_fetch_wiki_page_parsed(client, "en", "UEFA Champions League", 7500, tables_only=True))
        tasks.append(_fetch_wiki_page_parsed(client, "en", "Ballon d'Or", 6500, tables_only=True))
    elif any(k in t_norm for k in ("inteligencia artificial", "artificial intelligence")) or t_norm in ("ai", "ia"):
        canonical_en = "Artificial intelligence"
        tasks.append(_fetch_wiki_page_parsed(client, "en", "Large language model", 8000, tables_only=False))
        tasks.append(_fetch_wiki_page_parsed(client, "en", "List of large language models", 9000, tables_only=True))
        tasks.append(_fetch_wiki_page_parsed(client, "en", "Generative artificial intelligence", 6000, tables_only=False))
    elif any(k in t_norm for k in ("cine", "peliculas", "movies", "film")):
        canonical_en = "Film"
        tasks.append(_fetch_wiki_page_parsed(client, "en", f"{now.year} in film", 10000, tables_only=True))
        tasks.append(_fetch_wiki_page_parsed(client, "en", "List of highest-grossing films", 8000, tables_only=True))
        tasks.append(_fetch_wiki_page_parsed(client, "en", "98th Academy Awards", 6500, tables_only=False))
    else:
        # Universal Wikipedia discovery: find best ES page -> resolve exact EN canonical title via langlinks -> fetch both + catalogs + current year
        es_title = ""
        es_list_title = ""
        try:
            sr_es = await client.get(
                "https://es.wikipedia.org/w/api.php",
                params={"action": "query", "list": "search", "srsearch": topic.strip(), "srlimit": "6", "format": "json"},
            )
            if sr_es.status_code == 200:
                hits_es = ((sr_es.json().get("query") or {}).get("search")) or []
                clean_es = [h["title"] for h in hits_es if not _is_noisy_wiki_title(h["title"], t_norm)]
                if clean_es:
                    es_title = clean_es[0]
                    for ht in clean_es[1:]:
                        if any(k in ht.lower() for k in ("anexo:", "discografía", "filmografía", str(now.year))):
                            es_list_title = ht
                            break
        except Exception:
            pass

        if es_title:
            canonical_en = await _resolve_en_langlink(client, es_title)

        en_query = canonical_en or topic.strip()

        async def _discover_en() -> list[tuple[str, Optional[dict[str, str]], dict[str, str]]]:
            out: list[tuple[str, Optional[dict[str, str]], dict[str, str]]] = []
            try:
                sr = await client.get(
                    "https://en.wikipedia.org/w/api.php",
                    params={"action": "query", "list": "search", "srsearch": en_query, "srlimit": "5", "format": "json"},
                )
                if sr.status_code != 200:
                    return out
                hits = ((sr.json().get("query") or {}).get("search")) or []
                clean_en = [h["title"] for h in hits if not _is_noisy_wiki_title(h["title"], t_norm)]
                main_en = canonical_en or (clean_en[0] if clean_en else "")
                if not main_en:
                    return out
                fetch_coros = [_fetch_wiki_page_parsed(client, "en", main_en, 8000, tables_only=False)]
                for ht in clean_en:
                    if ht.lower() == main_en.lower():
                        continue
                    if any(k in ht.lower() for k in ("list of", "discography", "filmography", str(now.year))):
                        fetch_coros.append(_fetch_wiki_page_parsed(client, "en", ht, 7500, tables_only=True))
                        break
                fetched = await asyncio.gather(*fetch_coros, return_exceptions=True)
                for item in fetched:
                    if isinstance(item, tuple) and item[0]:
                        out.append(item)
            except Exception:
                pass
            return out

        async def _discover_current_year() -> list[tuple[str, Optional[dict[str, str]], dict[str, str]]]:
            try:
                sr = await client.get(
                    "https://en.wikipedia.org/w/api.php",
                    params={"action": "query", "list": "search", "srsearch": f"{now.year} {en_query}", "srlimit": "3", "format": "json"},
                )
                if sr.status_code != 200:
                    return []
                hits = ((sr.json().get("query") or {}).get("search")) or []
                for h in hits:
                    ht = h["title"]
                    if str(now.year) in ht and not _is_noisy_wiki_title(ht, t_norm):
                        res = await _fetch_wiki_page_parsed(client, "en", ht, 6500, tables_only=True)
                        return [res] if res[0] else []
            except Exception:
                pass
            return []

        gather_coros: list[Any] = [_discover_en(), _discover_current_year()]
        if es_title:
            gather_coros.append(_fetch_wiki_page_parsed(client, "es", es_title, 7500, tables_only=False))
        if es_list_title:
            gather_coros.append(_fetch_wiki_page_parsed(client, "es", es_list_title, 7000, tables_only=True))

        disc_results = await asyncio.gather(*gather_coros, return_exceptions=True)
        texts: list[str] = []
        sources: list[dict[str, str]] = []
        wiki_links: dict[str, str] = {}
        seen_titles: set[str] = set()
        for item in disc_results:
            rows = item if isinstance(item, list) else ([item] if isinstance(item, tuple) else [])
            for res in rows:
                if res[0] and res[1] and res[1]["title"] not in seen_titles:
                    seen_titles.add(res[1]["title"])
                    texts.append(res[0])
                    sources.append(res[1])
                    wiki_links.update(res[2])
        return "\n\n".join(texts), sources, wiki_links, canonical_en

    results = await asyncio.gather(*tasks, return_exceptions=True)
    texts = []
    sources = []
    wiki_links = {}
    for res in results:
        if isinstance(res, tuple) and res[0]:
            texts.append(res[0])
            if res[1]:
                sources.append(res[1])
            if len(res) > 2 and isinstance(res[2], dict):
                wiki_links.update(res[2])
    return "\n\n".join(texts), sources, wiki_links, canonical_en


async def fetch_live_topic_context(
    topic: str,
) -> tuple[str, list[dict[str, str]], dict[str, str], dict[str, str], str]:
    """Fetches real-time web context + official logos + exact Wikipedia link map in parallel for ANY topic."""
    headers = {
        "User-Agent": "AppsBySR-Expert/3.0 (https://sr-apps.santosricardomr.workers.dev; contact@sr-apps.dev)",
        "Accept": "application/json, application/xml, text/xml, */*",
    }
    espn_match = _detect_espn_league(topic)
    general_football = _is_general_football(topic)
    t_norm = _norm_key(topic)
    tz_mx = timezone(timedelta(hours=-6))
    year_now = datetime.now(tz_mx).year

    is_finance = any(
        k in t_norm
        for k in ("economia", "finanzas", "bolsa", "mercados", "inversion", "cripto", "bitcoin", "dolar", "inflacion", "acciones")
    )
    is_ai = any(k in t_norm for k in ("inteligencia artificial", "artificial intelligence", "llm", "chatgpt", "openai")) or t_norm in ("ai", "ia")
    is_music = any(
        k in t_norm
        for k in ("musica", "artista", "album", "cantante", "banda", "reggaeton", "rock", "pop", "jazz", "hip hop", "bad bunny", "taylor swift", "peso pluma", "kendrick", "weeknd", "billie")
    )
    is_books = any(k in t_norm for k in ("lectura", "literatura", "libros", "novela", "escritor", "poesia"))
    is_cinema = any(k in t_norm for k in ("cine", "pelicula", "peliculas", "series", "oscar", "hollywood"))

    async with httpx.AsyncClient(timeout=12.0, headers=headers, follow_redirects=True) as client:
        # Phase A: Wikipedia first (fast ~0.8s) so we get canonical_en for accurate EN news without cross-language pollution
        wiki_task = asyncio.create_task(_fetch_wikipedia_context(client, topic.strip()))
        es_news_task = asyncio.create_task(_fetch_google_news_rss(client, topic.strip(), limit=10, lang="es"))

        extra_tasks: list[Any] = []
        if espn_match:
            extra_tasks.append(_fetch_espn_sports(espn_match[0], espn_match[1], espn_match[2]))
        elif general_football:
            extra_tasks.append(_fetch_world_football_snapshot())
            extra_tasks.append(_fetch_google_news_rss(client, f"Champions League Mundial FIFA futbol {year_now}", limit=8, lang="es"))

        if is_finance:
            extra_tasks.append(_fetch_live_markets_snapshot(client))
            extra_tasks.append(_fetch_google_news_rss(client, f"Fed Banxico tasa interes inflacion S&P 500 {year_now}", limit=8, lang="es"))
        elif is_ai:
            extra_tasks.append(_fetch_google_news_rss(client, f"OpenAI Gemini Anthropic Claude DeepSeek AI models {year_now}", limit=10, lang="en"))
            extra_tasks.append(_fetch_google_news_rss(client, f"inteligencia artificial modelos Gemini GPT Claude {year_now}", limit=8, lang="es"))
        elif any(k in t_norm for k in ("mcu", "marvel", "ucm")):
            extra_tasks.append(_fetch_google_news_rss(client, f"Marvel Disney Plus series peliculas estrenos {year_now}", limit=8, lang="es"))
        elif any(k in t_norm for k in ("liga mx", "futbol mexicano")):
            extra_tasks.append(_fetch_google_news_rss(client, f"Liga MX tabla general tabla de goleo liguilla {year_now}", limit=8, lang="es"))
        elif is_music:
            extra_tasks.append(_fetch_itunes_catalog(client, topic.strip()))
            extra_tasks.append(_fetch_google_news_rss(client, f"Billboard Grammy album gira {topic.strip()} {year_now}", limit=8, lang="es"))
        elif is_books:
            extra_tasks.append(_fetch_openlibrary_books(client, topic.strip()))
        elif is_cinema:
            extra_tasks.append(_fetch_google_news_rss(client, f"taquilla cine estrenos Oscars {year_now}", limit=8, lang="es"))

        wiki_res, es_news_res = await asyncio.gather(wiki_task, es_news_task, return_exceptions=True)

        canonical_en = ""
        if isinstance(wiki_res, tuple) and len(wiki_res) >= 4:
            canonical_en = wiki_res[3] or ""

        en_query = f"{canonical_en or topic.strip()} {year_now}"
        if general_football:
            en_query = f"soccer UEFA Champions League FIFA World Cup {year_now}"
        extra_tasks.append(_fetch_google_news_rss(client, en_query, limit=8, lang="en"))

        extra_results = await asyncio.gather(*extra_tasks, return_exceptions=True)

    chunks: list[str] = []
    sources: list[dict[str, str]] = []
    entity_logos: dict[str, str] = {}
    wiki_links: dict[str, str] = {}
    hero_logo = ""
    seen_urls: set[str] = set()

    def _add_sources(srcs: list[dict[str, str]]) -> None:
        for s in srcs:
            u = s.get("url") or ""
            if u and u not in seen_urls and len(sources) < 8:
                seen_urls.add(u)
                sources.append(s)

    all_results = [wiki_res, es_news_res, *extra_results]
    for res in all_results:
        if not isinstance(res, tuple):
            continue
        if len(res) == 4 and isinstance(res[2], dict) and isinstance(res[3], str):
            # Distinguish ESPN/iTunes/OpenLibrary (txt, srcs, logos, hero_logo) vs Wikipedia (txt, srcs, wiki_links, canonical_en)
            txt, srcs, mapping, fourth = res
            if txt.startswith("=== WIKIPEDIA"):
                if txt:
                    chunks.append(txt)
                _add_sources(srcs)
                wiki_links.update(mapping)
            else:
                if txt:
                    chunks.insert(0, txt)
                _add_sources(srcs)
                entity_logos.update(mapping)
                if fourth:
                    hero_logo = fourth
        elif len(res) == 3:
            txt, srcs, links = res
            if txt:
                chunks.append(txt)
            _add_sources(srcs)
            wiki_links.update(links)
        elif len(res) == 2:
            txt, srcs = res
            if txt:
                chunks.append(txt)
            _add_sources(srcs)

    return "\n\n".join(chunks), sources, entity_logos, wiki_links, hero_logo


# ---------------------------------------------------------------------------
# Stage 3: Universal Poster, Logo, Album Cover & Portrait Enrichment
# ---------------------------------------------------------------------------
def _is_logo_url(url: str) -> bool:
    u = str(url or "").lower()
    return any(
        tok in u
        for tok in ("logo", "crest", "seal", "emblem", "escudo", "coat_of_arms", "teamlogos", ".svg.png", "wordmark")
    )


def _lookup_logo(name: str, entity_logos: dict[str, str]) -> str:
    k = _norm_key(name)
    if not k:
        return ""
    if k in entity_logos:
        return entity_logos[k]
    for lk, url in entity_logos.items():
        if len(lk) >= 4 and (lk in k or k in lk):
            return url
    return ""


async def _batch_wiki_thumbnails(
    client: httpx.AsyncClient,
    lang: str,
    titles: list[str],
    thumb_size: int = 420,
) -> dict[str, str]:
    """Fetches thumbnails for up to 50 Wikipedia titles per single HTTP call (including fair-use posters/covers)."""
    out: dict[str, str] = {}
    unique = [t.strip() for t in dict.fromkeys(titles) if t and t.strip()]
    if not unique:
        return out

    api = f"https://{lang}.wikipedia.org/w/api.php"
    batches = [unique[i : i + 45] for i in range(0, len(unique), 45)]

    async def _run_batch(batch: list[str]) -> None:
        try:
            resp = await client.get(
                api,
                params={
                    "action": "query",
                    "titles": "|".join(batch),
                    "prop": "pageimages",
                    "piprop": "thumbnail",
                    "pilicense": "any",
                    "pithumbsize": str(thumb_size),
                    "redirects": "1",
                    "format": "json",
                },
            )
            if resp.status_code != 200:
                return
            q = resp.json().get("query") or {}
            alias_to_canon: dict[str, str] = {}
            for n in (q.get("normalized") or []):
                alias_to_canon[_norm_key(n["from"])] = n["to"]
            redir_map: dict[str, str] = {}
            for r in (q.get("redirects") or []):
                redir_map[_norm_key(r["from"])] = r["to"]

            canon_to_img: dict[str, str] = {}
            for page in (q.get("pages") or {}).values():
                thumb = (page.get("thumbnail") or {}).get("source") or ""
                if thumb:
                    canon_to_img[_norm_key(page.get("title") or "")] = thumb

            for orig in batch:
                k0 = _norm_key(orig)
                step1 = _norm_key(alias_to_canon.get(k0, orig))
                step2 = _norm_key(redir_map.get(step1, alias_to_canon.get(k0, orig)))
                img = canon_to_img.get(step2) or canon_to_img.get(step1) or canon_to_img.get(k0)
                if img:
                    out[k0] = img
        except Exception:
            pass

    await asyncio.gather(*(_run_batch(b) for b in batches), return_exceptions=True)
    return out


async def _search_wiki_thumbnail(
    client: httpx.AsyncClient,
    lang: str,
    query: str,
    thumb_size: int = 420,
) -> str:
    try:
        resp = await client.get(
            f"https://{lang}.wikipedia.org/w/api.php",
            params={
                "action": "query",
                "generator": "search",
                "gsrsearch": query,
                "gsrlimit": "3",
                "prop": "pageimages",
                "piprop": "thumbnail",
                "pilicense": "any",
                "pithumbsize": str(thumb_size),
                "format": "json",
            },
        )
        if resp.status_code != 200:
            return ""
        pages = list(((resp.json().get("query") or {}).get("pages") or {}).values())
        pages.sort(key=lambda p: p.get("index", 99))
        for p in pages:
            src = (p.get("thumbnail") or {}).get("source") or ""
            if src:
                return src
    except Exception:
        pass
    return ""


async def _search_itunes_artwork(
    client: httpx.AsyncClient,
    query: str,
) -> str:
    """Free Apple iTunes Search API fallback for HD album covers, artists, podcasts & movies."""
    try:
        resp = await client.get(
            "https://itunes.apple.com/search",
            params={"term": query, "limit": "1", "country": "MX"},
        )
        if resp.status_code != 200:
            return ""
        results = resp.json().get("results") or []
        if not results:
            return ""
        art = (results[0].get("artworkUrl100") or "").strip()
        if art:
            return art.replace("100x100bb", "500x500bb")
    except Exception:
        pass
    return ""


async def enrich_briefing_images(
    briefing: dict[str, Any],
    topic: str,
    entity_logos: dict[str, str],
    wiki_links: dict[str, str],
    hero_logo: str,
) -> None:
    """Universally attaches real posters, logos, album covers, club crests, and portraits to ANY topic in ~1-2s."""
    headers = {
        "User-Agent": "AppsBySR-Expert/3.0 (https://sr-apps.santosricardomr.workers.dev; contact@sr-apps.dev)",
        "Accept": "application/json",
    }
    t_norm = _norm_key(topic)
    is_music_or_media = any(
        k in t_norm
        for k in (
            "musica", "artista", "album", "cancion", "banda", "cantante",
            "pelicula", "cine", "serie", "podcast", "bad bunny", "taylor",
            "rock", "pop", "jazz", "reggaeton", "hip hop", "anime",
        )
    )

    lookups: list[tuple[dict[str, Any], str, str, str, str, str]] = []

    def _pick_wiki_title(label: str) -> str:
        k = _norm_key(label)
        if k in wiki_links:
            return wiki_links[k]
        clean = re.sub(r"\s*\([^)]*\)\s*", "", label).strip()
        kc = _norm_key(clean)
        if kc in wiki_links:
            return wiki_links[kc]
        return clean or label

    def _assign(obj: dict[str, Any], field: str, fit_field: str, img_url: str) -> None:
        obj[field] = img_url
        if fit_field and _is_logo_url(img_url):
            obj[fit_field] = "contain"

    # Hero emblem / cover
    if hero_logo:
        _assign(briefing, "hero_image", "hero_image_fit", hero_logo)
    else:
        hero_title = (
            "Marvel Cinematic Universe"
            if any(k in t_norm for k in ("mcu", "marvel", "ucm"))
            else briefing.get("topic") or topic
        )
        lookups.append((briefing, "hero_image", "hero_image_fit", hero_title, _pick_wiki_title(hero_title), topic))

    for sec in (briefing.get("sections") or []):
        stype = sec.get("type")
        if stype == "scoreboard":
            for it in (sec.get("items") or []):
                ll = _lookup_logo(it.get("left", ""), entity_logos)
                rl = _lookup_logo(it.get("right", ""), entity_logos)
                if ll:
                    it["left_logo"] = ll
                if rl:
                    it["right_logo"] = rl
        elif stype == "table":
            cols = sec.get("columns") or []
            rows = sec.get("rows") or []
            is_rank = bool(cols) and bool(re.match(r"^#|^pos|^rank", str(cols[0]).strip(), re.I))
            primary_idx = 1 if (is_rank and len(cols) > 1) else 0
            row_imgs: list[str] = [""] * len(rows)
            sec["row_images"] = row_imgs
            logo_hits = 0
            missing_rows: list[int] = []
            for r_i, row in enumerate(rows):
                if not isinstance(row, list) or primary_idx >= len(row):
                    continue
                val = str(row[primary_idx] or "")
                lg = _lookup_logo(val, entity_logos)
                if lg:
                    row_imgs[r_i] = lg
                    if _is_logo_url(lg):
                        logo_hits += 1
                else:
                    missing_rows.append(r_i)
            if logo_hits > 0 and not missing_rows:
                sec["row_image_fit"] = "contain"
            elif missing_rows and len(rows) <= 20:
                holder_list: list[dict[str, Any]] = []
                for r_i in missing_rows:
                    row = rows[r_i]
                    if isinstance(row, list) and primary_idx < len(row):
                        val = str(row[primary_idx] or "")
                        h = {"_row_idx": r_i}
                        holder_list.append(h)
                        lookups.append((h, "img", "fit", val, _pick_wiki_title(val), f"{val} {topic}"))
                sec["_img_holders"] = holder_list
                if logo_hits > 0:
                    sec["row_image_fit"] = "contain"
        elif stype in ("releases", "carousel", "timeline"):
            for it in (sec.get("items") or []):
                title = it.get("title") or ""
                sub = it.get("subtitle") or it.get("era") or ""
                lg = _lookup_logo(title, entity_logos)
                if lg:
                    _assign(it, "image", "image_fit", lg)
                else:
                    hint = f"{title} {sub.split('·')[0].strip()}" if sub else f"{title} {topic}"
                    lookups.append((it, "image", "image_fit", title, _pick_wiki_title(title), hint))
        elif stype == "roster":
            for it in (sec.get("items") or []):
                name = it.get("name") or ""
                lg = _lookup_logo(name, entity_logos)
                if lg:
                    _assign(it, "image", "image_fit", lg)
                else:
                    lookups.append((it, "image", "image_fit", name, _pick_wiki_title(name), f"{name} {topic}"))
        elif stype == "spotlights":
            for it in (sec.get("items") or []):
                val = it.get("value") or ""
                lg = _lookup_logo(val, entity_logos)
                if lg:
                    _assign(it, "image", "image_fit", lg)
                else:
                    lookups.append((it, "image", "image_fit", val, _pick_wiki_title(val), f"{val} {topic}"))

    if not lookups:
        return

    async with httpx.AsyncClient(timeout=10.0, headers=headers, follow_redirects=True) as client:
        all_titles = [wt for _, _, _, _, wt, _ in lookups]
        en_thumbs = await _batch_wiki_thumbnails(client, "en", all_titles, thumb_size=420)

        missing_es: list[tuple[dict[str, Any], str, str, str, str, str]] = []
        for entry in lookups:
            obj, field, fit_f, label, wt, _ = entry
            img = en_thumbs.get(_norm_key(wt)) or en_thumbs.get(_norm_key(label))
            if img:
                _assign(obj, field, fit_f, img)
            else:
                missing_es.append(entry)

        still_missing: list[tuple[dict[str, Any], str, str, str, str, str]] = []
        if missing_es:
            es_titles = [wt for _, _, _, _, wt, _ in missing_es]
            es_thumbs = await _batch_wiki_thumbnails(client, "es", es_titles, thumb_size=420)
            for entry in missing_es:
                obj, field, fit_f, label, wt, _ = entry
                img = es_thumbs.get(_norm_key(wt)) or es_thumbs.get(_norm_key(label))
                if img:
                    _assign(obj, field, fit_f, img)
                else:
                    still_missing.append(entry)

        if still_missing:
            top_fb = still_missing[:32]

            async def _resolve_fallback(entry: tuple[dict[str, Any], str, str, str, str, str]) -> str:
                _, _, _, label, wt, hint = entry
                img = await _search_wiki_thumbnail(client, "en", wt if len(wt.split()) >= 2 else hint, 420)
                if img:
                    return img
                img = await _search_wiki_thumbnail(client, "es", label, 420)
                if img:
                    return img
                if is_music_or_media:
                    img = await _search_itunes_artwork(client, hint)
                    if img:
                        return img
                return ""

            fb_results = await asyncio.gather(*(_resolve_fallback(e) for e in top_fb), return_exceptions=True)
            for (obj, field, fit_f, _, _, _), sres in zip(top_fb, fb_results):
                if isinstance(sres, str) and sres:
                    _assign(obj, field, fit_f, sres)

    for sec in (briefing.get("sections") or []):
        holders = sec.pop("_img_holders", None)
        if holders and isinstance(sec.get("row_images"), list):
            logo_count = 0
            total_count = 0
            for h in holders:
                if h.get("img"):
                    sec["row_images"][h["_row_idx"]] = h["img"]
                    total_count += 1
                    if h.get("fit") == "contain":
                        logo_count += 1
            if total_count > 0 and logo_count >= total_count / 2:
                sec["row_image_fit"] = "contain"


def build_expert_composer_prompt(
    topic: str,
    depth: str,
    today_str: str,
    live_context: str,
) -> str:
    depth_note = {
        "quick": (
            "Nivel RÁPIDO: 3 key_takeaways, 4 pulse_cards de máximo impacto, 4-5 sections bien enfocadas "
            "(priorizando ACTUALIDAD con datos/noticias de hoy y lo indispensable), "
            "6 términos en vocabulary, 3 icebreakers, 3 smart_questions, 2 classic_debates, 2 avoid_saying."
        ),
        "standard": (
            "Nivel COMPLETO: 3 key_takeaways, 5-6 pulse_cards contundentes, 6-7 sections variadas "
            "(ACTUALIDAD + CATÁLOGO + HISTÓRICO + GUÍA), "
            "8 términos en vocabulary, 4 icebreakers, 4 smart_questions, 3 classic_debates, 3 avoid_saying."
        ),
        "deep": (
            "Nivel A FONDO (dossier ejecutivo ultra-completo): 3 key_takeaways brillantes, 6 pulse_cards de máximo impacto, "
            "7-9 sections muy completas cubriendo TODAS las bandas (ACTUALIDAD, CATÁLOGO, HISTÓRICO, GUÍA): "
            "incluye tablas completas (8-18 filas), carruseles visuales ricos (10-16 elementos con filtros), "
            "directorio/roster completo (12-18 referentes/equipos/obras), timeline histórico o roadmap (6-8 hitos), "
            "radar de noticias recientes (`news` con 4-5 titulares clave de hoy), spotlights de líderes y guía práctica estructurada. "
            "Conversación completa: 10 vocabulary, 4 icebreakers, 5 smart_questions, 4 classic_debates y 4 avoid_saying."
        ),
    }.get(depth, "")

    context_block = (
        "USA PRIORITARIAMENTE ESTOS DATOS REALES RECIÉN OBTENIDOS EN VIVO (NO contradigas posiciones, marcadores, fechas, precios ni listas reales de aquí; "
        "NUNCA recicles fechas retrasadas ni datos de años pasados; si un evento ya ocurrió antes de hoy, trátalo en pasado con su resultado real):\n"
        "--- INICIO DE DATOS EN VIVO ---\n"
        f"{live_context[:30000]}\n"
        "--- FIN DE DATOS EN VIVO ---\n\n"
        if live_context.strip()
        else ""
    )

    return (
        f"Eres el arquitecto de conocimiento y diseño editorial de EXPERT, un dashboard interactivo de referencia mundial (estilo Apple Sports × Bloomberg × Criterion). "
        f"HOY ES {today_str}.\n\n"
        f"REGLA TEMPORAL ESTRICTA: HOY ES {today_str}. Cualquier película, serie, álbum, modelo, partido, torneo o evento con fecha ANTERIOR a {today_str} "
        "YA OCURRIÓ / YA SE ESTRENÓ (status `released` o `final`, NUNCA `upcoming` ni 'Próximo'). "
        f"SOLO eventos con fecha POSTERIOR a {today_str} llevan status `upcoming`.\n\n"
        f"TEMA: {topic.strip()}\n"
        f"{depth_note}\n\n"
        f"{context_block}"
        "REGLAS DE EXCELENCIA UNIVERSAL (para que sea ACTUAL, ORGANIZADO, VISUALMENTE CLARO Y MUY COMPLETO):\n"
        "- `key_takeaways`: EXACTAMENTE 3 puntos ejecutivos para entender el tema en 30 segundos (`Lo clave hoy`, `Dato que impresiona`, `Qué sigue`).\n"
        "- `pulse_cards`: elige SIEMPRE los 6 datos más icónicos, útiles y actuales que un verdadero experto dice primero (NUNCA relleno ni curiosidades marginales).\n"
        "- Cada campo `detail` o `summary` debe ser claro, directo y escaneable (1 frase de máximo 16 palabras).\n"
        "- En nombres de obras, películas, discos, cámaras, modelos, clubes y personas usa sus nombres reales y limpios para que nuestro motor cargue su póster, portada, escudo oficial, logo o retrato real.\n"
        "- Respeta estrictamente el orden de bandas en `sections`: primero `ACTUALIDAD`, luego `CATÁLOGO`, luego `HISTÓRICO`, al final `GUÍA`.\n\n"
        "PLAYBOOK DE WIDGETS POR TIPO DE TEMA:\n"
        "1. **Fútbol en general (mundial):**\n"
        "   - `ACTUALIDAD`: `table` Top 8 Ligas del Mundo (Liga, Líder actual real, Puntos/Estado, Rey histórico), `scoreboard` Resultados recientes Champions/élite, `spotlights` Mejor jugador actual, Mejor portero, Mejor DT y Campeón Mundial/Champions vigente, `news` Radar de noticias actuales.\n"
        "   - `CATÁLOGO`: `roster` 12-16 estrellas actuales y leyendas históricas agrupadas (Actuales, Leyendas, Porteros, DTs) + `carousel` Competiciones y clubes top.\n"
        "   - `HISTÓRICO`: `table` Máximos campeones Mundiales/Champions/Balones de Oro + `timeline` Hitos históricos.\n"
        "   - `GUÍA`: `guide` Posiciones en la cancha, formaciones y reglas clave.\n"
        "2. **Liga deportiva específica (Fútbol Mexicano / Liga MX, Premier League, LaLiga, NBA, NFL, F1, UFC, etc.):**\n"
        "   - `ACTUALIDAD`: `table` Tabla General actual completa (18 equipos en Liga MX, `highlight_top: 6`), `scoreboard` Últimos resultados reales, `table` Goleadores/líderes actuales, `spotlights` Mejor jugador/equipo/DT actual, `news` Noticias del torneo.\n"
        "   - `CATÁLOGO`: `roster` Todos los equipos/pilotos agrupados.\n"
        "   - `HISTÓRICO`: `table` Más títulos y récords históricos + `timeline` Eras clave.\n"
        "   - `GUÍA`: `guide` Formato de competencia, liguilla/playoffs, posiciones y reglas.\n"
        "3. **Cine, Series, Franquicias, Anime o Videojuegos (Marvel MCU, Star Wars, Cine y Películas, Ghibli, etc.):**\n"
        "   - `ACTUALIDAD`: `releases` (Última película, Última serie, Próxima película, Próxima serie y próximos estrenos con fechas exactas), `news` Noticias/taquilla actual, `spotlights` Estado actual.\n"
        "   - `CATÁLOGO`: `carousel` (`group_filter: true`) Catálogo visual amplio (12-18 títulos agrupados por Fases/Eras/Géneros) + `roster` 14-18 personajes/héroes/directores agrupados.\n"
        "   - `HISTÓRICO`: `table` Taquilla/premios/récords + `timeline` Evolución de la franquicia/cine.\n"
        "   - `GUÍA`: `guide` Estructura, géneros y orden recomendado.\n"
        "4. **Música, Artistas o Bandas (Música, Bad Bunny, Taylor Swift, Rock, Jazz, etc.):**\n"
        "   - `ACTUALIDAD`: `releases` Últimos álbumes/giras y próximos lanzamientos, `news` Radar musical actual, `spotlights` Referentes del momento.\n"
        "   - `CATÁLOGO`: `carousel` (`group_filter: true`) 10-14 álbumes imprescindibles agrupados por era/género + `roster` 12-16 artistas/productores clave.\n"
        "   - `HISTÓRICO`: `table` Discos más influyentes o récords de streams/Grammys + `timeline` Evolución sonora.\n"
        "   - `GUÍA`: `guide` Géneros, producción y cómo hablar de música con criterio.\n"
        "5. **Economía, Finanzas, Mercados o Cripto:**\n"
        "   - `ACTUALIDAD`: `pulse_cards` con cifras reales de hoy (USD/MXN, EUR/MXN, BTC, ETH, tasas Fed/Banxico, S&P 500), `news` Radar económico de hoy, `releases` Decisiones/eventos clave recientes y próximos, `table` Comparativa de activos/indicadores/empresas líderes.\n"
        "   - `CATÁLOGO` / `HISTÓRICO`: `roster` 12-16 economistas, inversionistas e instituciones clave (Fed, Banxico, Buffett, Keynes, Dalio, Powell) + `timeline` Grandes crisis y ciclos económicos.\n"
        "   - `GUÍA`: `guide` Cómo leer tasas, inflación, divisas, bonos y bolsas.\n"
        "6. **Inteligencia Artificial (AI) / Tecnología:**\n"
        "   - `ACTUALIDAD`: `releases` Últimos lanzamientos de modelos y próximos hitos, `table` Matriz comparativa de los 8-10 modelos líderes (Gemini, GPT, Claude, Llama, DeepSeek, Grok, Mistral, Qwen), `news` Radar de noticias IA hoy.\n"
        "   - `CATÁLOGO`: `carousel` (`group_filter: true`) 10-12 herramientas y plataformas clave por categoría + `roster` 12-16 laboratorios y pioneros (Google DeepMind, OpenAI, Anthropic, NVIDIA, Meta AI, Hinton, Hassabis, Altman).\n"
        "   - `HISTÓRICO`: `timeline` Evolución de la IA hasta 2026.\n"
        "   - `GUÍA`: `guide` LLMs, razonamiento, agentes, multimodalidad y benchmarks.\n"
        "7. **Fotografía, Lectura/Libros, Arte, Arquitectura, Gastronomía, Vinos, Autos, Relojes o CUALQUIER otro tema:**\n"
        "   - `ACTUALIDAD`: `releases` o `spotlights` con tendencias/lanzamientos/premios actuales + `news` Radar de novedades recientes.\n"
        "   - `CATÁLOGO`: `carousel` (`group_filter: true`) 10-14 obras maestras, libros, cámaras, autos, relojes o estilos agrupados por categoría/época + `roster` 12-16 maestros, autores, marcas o referentes filtrables.\n"
        "   - `HISTÓRICO`: `table` Comparativa técnica o récords/premios + `timeline` Hitos históricos.\n"
        "   - `GUÍA`: `guide` Principios, técnicas y reglas esenciales que domina un experto.\n\n"
        "CATÁLOGO EXACTO DE LOS 9 TIPOS DE WIDGET PERMITIDOS EN `sections`:\n"
        "1. `type: \"releases\"` -> `items`: `[{\"slot\": \"Etiqueta corta\", \"title\": \"Nombre real\", \"date\": \"Fecha exacta\", \"status\": \"released|upcoming|live\", \"detail\": \"1 frase clara\"}]`\n"
        "2. `type: \"scoreboard\"` -> `items`: `[{\"tag\": \"Torneo · Final\", \"status\": \"final|upcoming|live\", \"left\": \"Equipo A\", \"score\": \"2 - 1\", \"right\": \"Equipo B\", \"note\": \"Dato breve opcional\"}]`\n"
        "3. `type: \"table\"` -> `columns`: `[\"Col1\", ...]`, `numeric_cols`: `[0, 2, ...]`, `highlight_top`: `0..6`, `rows`: `[[\"...\", \"...\"]]`\n"
        "4. `type: \"carousel\"` -> `group_filter`: `true|false`, `items`: `[{\"num\": \"01\", \"group\": \"Categoría/Fase/Era\", \"year\": \"Año\", \"title\": \"Nombre real\", \"subtitle\": \"Autor/Marca/Director\", \"badge\": \"Opcional\", \"detail\": \"1 frase clara\"}]`\n"
        "5. `type: \"roster\"` -> `items`: `[{\"name\": \"Nombre real\", \"group\": \"Categoría\", \"role\": \"Subtítulo corto\", \"tag\": \"Etiqueta corta\", \"detail\": \"1 frase clara\"}]`\n"
        "6. `type: \"spotlights\"` -> `items`: `[{\"label\": \"Categoría\", \"value\": \"Nombre real\", \"meta\": \"Dato clave\", \"detail\": \"1 frase clara\"}]`\n"
        "7. `type: \"guide\"` -> `groups`: `[{\"title\": \"Subtítulo\", \"items\": [{\"term\": \"Concepto\", \"detail\": \"Explicación clara\"}]}]`\n"
        "8. `type: \"timeline\"` -> `items`: `[{\"year\": \"2026\", \"era\": \"Etapa o categoría\", \"title\": \"Hito real\", \"badge\": \"Opcional\", \"detail\": \"1 frase clara sobre su impacto\"}]`\n"
        "9. `type: \"news\"` -> `items`: `[{\"source\": \"Medio\", \"date\": \"Fecha corta\", \"tag\": \"Tema\", \"title\": \"Titular concreto\", \"summary\": \"Por qué importa en 1 frase\"}]`\n\n"
        "DEVUELVE EXCLUSIVAMENTE UN OBJETO JSON VÁLIDO con esta estructura exacta (en español natural, elegante, directo y sin relleno):\n"
        "{\n"
        '  "topic": "Título limpio del tema",\n'
        '  "category": "Categoría breve (2-3 palabras)",\n'
        f'  "as_of": "Actualizado al {today_str}",\n'
        '  "elevator_pitch": "Explicación brillante y actualizada en 2 frases.",\n'
        '  "key_takeaways": [\n'
        '    {"label": "Lo clave hoy", "text": "Resumen ultra-concreto de la situación actual."},\n'
        '    {"label": "Dato que impresiona", "text": "Cifra o hecho que demuestra dominio real."},\n'
        '    {"label": "Qué sigue", "text": "Próximo evento, estreno o tendencia inminente."}\n'
        '  ],\n'
        '  "pulse_cards": [\n'
        '    {"label": "Etiqueta corta", "value": "Dato contundente", "sub": "Fecha o contexto breve", "status": "live|released|upcoming|record"}\n'
        '  ],\n'
        '  "sections": [\n'
        '    {\n'
        '      "id": "slug_unico",\n'
        '      "band": "ACTUALIDAD|CATÁLOGO|HISTÓRICO|GUÍA",\n'
        '      "nav_label": "Etiqueta corta 1-2 palabras",\n'
        '      "title": "Título del módulo",\n'
        '      "subtitle": "Subtítulo breve de 1 línea",\n'
        '      "type": "releases|scoreboard|table|carousel|roster|spotlights|guide|timeline|news"\n'
        '    }\n'
        '  ],\n'
        '  "vocabulary": [{"term": "Término", "meaning": "Significado práctico"}],\n'
        '  "icebreakers": [{"line": "Frase lista para decir en voz alta", "why": "Por qué suena a experto"}],\n'
        '  "smart_questions": ["Pregunta inteligente para un conocedor"],\n'
        '  "classic_debates": [{"debate": "Debate clásico", "angle": "Ángulo inteligente para opinar"}],\n'
        '  "avoid_saying": ["Error típico de novato"]\n'
        "}"
    )


def _parse_json_object(raw: str) -> dict[str, Any]:
    text = raw.strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text)
        text = re.sub(r"\s*```$", "", text)

    candidates = [text]
    start = text.find("{")
    end = text.rfind("}")
    if start != -1 and end > start:
        candidates.append(text[start : end + 1])

    for cand in candidates:
        for variant in (cand, re.sub(r",(\s*[}\]])", r"\1", cand)):
            try:
                obj = json.loads(variant)
                if isinstance(obj, dict):
                    return obj
            except Exception:
                continue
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
                "maxOutputTokens": 24576,
                "thinkingConfig": {"thinkingLevel": "LOW"},
            },
        }
        async with httpx.AsyncClient(timeout=90.0) as client:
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
        if isinstance(exc, HTTPException) and exc.status_code in (400, 401, 403):
            raise
        if model != FALLBACK_MODEL:
            parsed = await _run(FALLBACK_MODEL)
            return parsed, FALLBACK_MODEL
        if isinstance(exc, HTTPException):
            raise
        raise HTTPException(status_code=502, detail="No se pudo estructurar el briefing. Intenta de nuevo.") from exc


async def run_expert_pipeline(
    req: ExpertRequest,
    api_key: str,
    on_progress: Optional[Callable[[int, str, str], None]] = None,
) -> dict[str, Any]:
    def report(pct: int, title: str, sub: str) -> None:
        if on_progress:
            on_progress(pct, title, sub)

    model = resolve_model(req.model)
    today_str = _today_es()

    # Stage 1: Free Parallel Live Web Fetch (ESPN + Wikipedia Tables + Google News RSS)
    report(
        18,
        "Buscando datos actuales en vivo...",
        f"Consultando tablas, resultados, estrenos y noticias al {today_str}.",
    )
    live_context, sources, entity_logos, wiki_links, hero_logo = await fetch_live_topic_context(req.topic)

    # Stage 2: Single-Call Dynamic Polymorphic Dashboard Composition
    report(
        52,
        "Armando tu dashboard dinámico...",
        "Estructurando tablas, carruseles por fase, catálogo, histórico y glosario.",
    )
    composer_prompt = build_expert_composer_prompt(req.topic, req.depth, today_str, live_context)
    briefing, used_model = await call_gemini_json(api_key=api_key, model=model, prompt=composer_prompt)

    # Stage 3: Fast Batched Poster, Logo & Portrait Enrichment
    report(
        82,
        "Cargando pósters, logos e imágenes...",
        "Obteniendo escudos oficiales, pósters y retratos verificados.",
    )
    try:
        await enrich_briefing_images(briefing, req.topic, entity_logos, wiki_links, hero_logo)
    except Exception:
        pass

    briefing["as_of"] = briefing.get("as_of") or f"Actualizado al {today_str}"
    briefing["grounded"] = bool(sources)
    briefing["sources"] = sources

    report(98, "Briefing listo", "Mostrando tu dashboard actualizado.")
    return {
        "ok": True,
        "model": used_model,
        "depth": req.depth,
        "grounded": bool(sources),
        "as_of": today_str,
        "briefing": briefing,
    }


@app.post("/api/expert/jobs")
async def create_expert_job(
    req: ExpertRequest,
    x_gemini_key: Optional[str] = Header(default=None),
) -> dict[str, Any]:
    """Starts an async live-grounded Expert dashboard job with real server-driven progress."""
    api_key = resolve_api_key(x_gemini_key)
    prune_jobs()

    job_id = f"ex_{uuid.uuid4().hex}"
    JOBS[job_id] = {
        "id": job_id,
        "status": "running",
        "progress": 8,
        "stage_title": "Analizando el tema...",
        "stage_sub": "Preparando búsqueda en vivo y estructura del dashboard.",
        "result": None,
        "error": None,
        "created_at": time.time(),
    }

    async def _worker() -> None:
        def _update(pct: int, title: str, sub: str) -> None:
            if job_id in JOBS:
                JOBS[job_id]["progress"] = pct
                JOBS[job_id]["stage_title"] = title
                JOBS[job_id]["stage_sub"] = sub

        try:
            res = await run_expert_pipeline(req, api_key, on_progress=_update)
            JOBS[job_id]["status"] = "done"
            JOBS[job_id]["progress"] = 100
            JOBS[job_id]["stage_title"] = "Briefing listo"
            JOBS[job_id]["stage_sub"] = "Mostrando tu dashboard interactivo."
            JOBS[job_id]["result"] = res
        except HTTPException as exc:
            JOBS[job_id]["status"] = "error"
            JOBS[job_id]["error"] = exc.detail
        except Exception as exc:
            JOBS[job_id]["status"] = "error"
            JOBS[job_id]["error"] = str(exc) or "Error inesperado preparando el briefing."

    asyncio.create_task(_worker())
    return {"ok": True, "job_id": job_id}


@app.get("/api/expert/jobs/{job_id}")
async def get_expert_job_status(job_id: str) -> dict[str, Any]:
    job = JOBS.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Trabajo no encontrado o expirado.")
    return {
        "ok": True,
        "id": job["id"],
        "status": job["status"],
        "progress": job.get("progress", 0),
        "stage_title": job.get("stage_title", ""),
        "stage_sub": job.get("stage_sub", ""),
        "result": job["result"] if job["status"] == "done" else None,
        "error": job["error"] if job["status"] == "error" else None,
    }


@app.post("/api/expert")
async def generate_expert_briefing(
    req: ExpertRequest,
    x_gemini_key: Optional[str] = Header(default=None),
) -> dict[str, Any]:
    api_key = resolve_api_key(x_gemini_key)
    return await run_expert_pipeline(req, api_key)


@app.post("/api/expert/chat")
async def expert_followup_chat(
    req: ExpertChatRequest,
    x_gemini_key: Optional[str] = Header(default=None),
) -> dict[str, Any]:
    api_key = resolve_api_key(x_gemini_key)
    model = resolve_model(req.model)
    today_str = _today_es()

    # Quick free live news context for follow-up questions
    live_snippet = ""
    try:
        async with httpx.AsyncClient(
            timeout=6.0,
            headers={"User-Agent": "AppsBySR-Expert/2.0"},
            follow_redirects=True,
        ) as client:
            news_txt, _ = await _fetch_google_news_rss(client, f"{req.topic.strip()} {req.question.strip()}", limit=6)
            live_snippet = news_txt[:4000]
    except Exception:
        pass

    sys_prompt = (
        f"HOY ES {today_str}. Eres EXPERT, un asesor conversacional sobre '{req.topic.strip()}'. "
        "Responde en español claro, directo, elegante y fácil de escanear en celular (sin saludos ni relleno). "
        "Da fechas, resultados y nombres reales."
    )
    if live_snippet:
        sys_prompt += f"\n\nTITULARES RECIENTES EN VIVO:\n{live_snippet}"

    contents: list[dict[str, Any]] = [{"role": "user", "parts": [{"text": sys_prompt}]}]

    for turn in req.history[-10:]:
        contents.append({"role": turn.role, "parts": [{"text": turn.text}]})

    contents.append({"role": "user", "parts": [{"text": req.question.strip()}]})

    answer, _ = await call_gemini_generate(api_key=api_key, model=model, contents=contents)
    return {"ok": True, "answer": answer}



