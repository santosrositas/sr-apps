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
from datetime import datetime, timedelta, timezone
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


def _extract_grounding_sources(data: dict[str, Any]) -> list[dict[str, str]]:
    candidates = data.get("candidates") or []
    if not candidates:
        return []
    meta = candidates[0].get("groundingMetadata") or {}
    chunks = meta.get("groundingChunks") or []
    sources: list[dict[str, str]] = []
    seen: set[str] = set()
    for ch in chunks:
        web = ch.get("web") or {}
        url = (web.get("uri") or "").strip()
        title = (web.get("title") or "").strip()
        if not url or url in seen:
            continue
        seen.add(url)
        if not title:
            title = urlparse(url).netloc or "Fuente web"
        sources.append({"title": title[:80], "url": url})
        if len(sources) >= 6:
            break
    return sources


def build_expert_research_prompt(topic: str, depth: str, today_str: str) -> str:
    return (
        f"HOY ES {today_str}. Usa Google Search para investigar información REAL, VERIFICADA y "
        f"TOTALMENTE ACTUALIZADA A HOY ({today_str}) sobre el tema: \"{topic.strip()}\".\n\n"
        "REGLAS ESTRICTAS DE ACTUALIDAD:\n"
        f"- Verifica siempre qué está ocurriendo HOY ({today_str}). NUNCA des datos viejos de años pasados como si fueran actuales.\n"
        "- Si un torneo, temporada, película, serie, álbum, modelo de IA o indicador económico cambió recientemente, busca el dato más reciente.\n\n"
        "INVESTIGA LO OBVIO Y FUNDAMENTAL SEGÚN EL TIPO DE TEMA:\n"
        "1. **Si es una liga o deporte (ej. Fútbol Mexicano / Liga MX, Premier League, Champions, NBA, NFL, F1, MLB):**\n"
        "   - Torneo o temporada ACTUAL en curso (o recién concluida si está en pausa) con fecha exacta.\n"
        "   - TABLA GENERAL ACTUAL completa (idealmente los 18 equipos en Liga MX o top 12-16) con Posición, Equipo, PJ, G, E, P, Puntos.\n"
        "   - ÚLTIMOS RESULTADOS reales de la jornada o Liguilla/playoffs más reciente (con marcadores exactos y jornada/fase).\n"
        "   - TABLA DE GOLEO / líderes estadísticos actuales, CAMPEÓN VIGENTE, MEJOR EQUIPO ACTUAL, MEJOR JUGADOR ACTUAL y MEJOR DT ACTUAL.\n"
        "   - Lista completa de los equipos participantes (los 18 clubes en Liga MX con ciudad/apodo/títulos).\n"
        "   - SECCIÓN HISTÓRICA separada: clubes más ganadores con número exacto de títulos, máximos goleadores históricos, mejores jugadores/porteros/DTs históricos y clásicos.\n"
        "2. **Si es un universo cinematográfico, franquicia o saga (ej. Marvel MCU, Star Wars, DC, Harry Potter, anime):**\n"
        "   - ÚLTIMA PELÍCULA estrenada (título + mes/año), ÚLTIMA SERIE estrenada (título + mes/año), PRÓXIMA PELÍCULA (título + fecha de estreno) y PRÓXIMA SERIE (título + fecha).\n"
        "   - LISTA COMPLETA Y CRONOLÓGICA DE TODAS LAS PELÍCULAS separadas por FASE (en Marvel MCU: TODAS las películas de Fase 1, Fase 2, Fase 3, Fase 4, Fase 5 y Fase 6 con año, director/protagonista y por qué importa; no omitas películas principales).\n"
        "   - Series clave actuales y de Disney+/streaming por fase.\n"
        "   - LISTADO AMPLIO DE SUPERHÉROES Y VILLANOS clave agrupados por facción (Vengadores originales, Nueva generación, Mutantes/X-Men, Cuatro Fantásticos, Guardianes/Cósmicos, Villanos icónicos) con actor y rol.\n"
        "   - Récords históricos (películas más taquilleras, hitos de la saga).\n"
        "3. **Si es Economía, Finanzas, Mercados o Cripto:**\n"
        "   - Datos ACTUALES hoy (tasas Fed y Banxico, inflación EE.UU./México, nivel S&P 500, tipo de cambio USD/MXN, activos líderes, noticias macro de esta semana).\n"
        "   - Empresas/activos/inversionistas referentes actuales e históricos, indicadores esenciales y jerga.\n"
        "4. **Si es AI, Fotografía, Música/Artistas, Películas/Cine, Lectura/Libros o cualquier otro tema:**\n"
        "   - Estado ACTUAL hoy (últimos lanzamientos/modelos/discos/películas, próximos estrenos/eventos, líderes actuales con cifras reales).\n"
        "   - Catálogo completo o representativo agrupado por eras/categorías/fases.\n"
        "   - Directorio de figuras/artistas/autores/marcas clave.\n"
        "   - Sección HISTÓRICA (clásicos, récords, pioneros) + bases técnicas/reglas + vocabulario + debates.\n\n"
        f"Nivel de detalle: {depth}. Devuelve un dossier de investigación denso, preciso, bien organizado con fechas y cifras exactas."
    )


def build_expert_composer_prompt(
    topic: str,
    depth: str,
    today_str: str,
    research_text: str,
) -> str:
    depth_note = {
        "quick": (
            "Nivel RÁPIDO: 4 pulse_cards, 4-5 sections bien enfocadas (priorizando actualidad y lo indispensable), "
            "6 términos en vocabulary, 3 icebreakers, 3 smart_questions, 2 classic_debates, 2 avoid_saying."
        ),
        "standard": (
            "Nivel COMPLETO: 4-5 pulse_cards, 5-6 sections variadas (actualidad + catálogo/tablas + histórico + guía), "
            "8 términos en vocabulary, 3-4 icebreakers, 4 smart_questions, 3 classic_debates, 3 avoid_saying."
        ),
        "deep": (
            "Nivel A FONDO (dashboard ejecutivo completo): 4-6 pulse_cards de alto impacto, 6-8 sections ricas y variadas "
            "(mezclando releases/scoreboard, tablas completas, carruseles filtrables por fase/era, directorio/roster de personajes o equipos, "
            "spotlights de mejores actuales, sección HISTÓRICA dedicada y guía de bases/reglas), "
            "10 términos en vocabulary, 4 icebreakers, 5 smart_questions, 4 classic_debates y 4 avoid_saying."
        ),
    }.get(depth, "")

    return (
        f"Eres el arquitecto de datos de EXPERT, un dashboard interactivo de nivel editorial (estilo Apple Sports × Bloomberg). "
        f"HOY ES {today_str}.\n\n"
        f"TEMA: {topic.strip()}\n"
        f"{depth_note}\n\n"
        "USA PRIORITARIAMENTE ESTOS DATOS VERIFICADOS EN VIVO (NO inventes resultados ni fechas distintas si ya aparecen aquí):\n"
        "--- INICIO DE INVESTIGACIÓN EN VIVO ---\n"
        f"{research_text[:28000]}\n"
        "--- FIN DE INVESTIGACIÓN EN VIVO ---\n\n"
        "DISEÑA UN DASHBOARD DINÁMICO ADAPTADO AL TEMA usando el catálogo de widgets (`sections`). "
        "Elige los widgets que sean OBVIOS e INDISPENSABLES para este tema:\n"
        "- Para **Fútbol Mexicano / ligas deportivas**:\n"
        "  * `pulse_cards`: Torneo actual (`live`), Líder actual, Campeón vigente, Líder de goleo, Mejor jugador actual.\n"
        "  * Banda `ACTUALIDAD`: (1) widget `table` con la **Tabla General** completa (columnas `[\"#\", \"Equipo\", \"PJ\", \"G\", \"E\", \"P\", \"Pts\"]`, los 18 equipos si es Liga MX, `highlight_top: 6`), "
        "(2) widget `scoreboard` con **Últimos resultados** reales, (3) widget `table` con **Tabla de Goleo Actual**, "
        "(4) widget `spotlights` con **Mejor jugador, mejor equipo y mejor DT actuales**, (5) widget `roster` con los **Equipos de la liga** agrupados (ej. Los 4 Grandes, Regios, Históricos, Otros).\n"
        "  * Banda `HISTÓRICO`: (6) widget `table` con **Más campeonatos en la historia**, (7) widget `spotlights` con **Leyendas y récords históricos**.\n"
        "  * Banda `GUÍA`: (8) widget `guide` con formato de competencia (Liguilla, Play-In, posiciones y reglas).\n"
        "- Para **Marvel MCU / universos cinematográficos / sagas**:\n"
        "  * `pulse_cards`: Última película (`released`), Última serie (`released`), Próxima película (`upcoming`), Próxima serie (`upcoming`), Saga actual (`live`), Películas totales.\n"
        "  * Banda `ACTUALIDAD`: (1) widget `releases` con **Últimos y próximos estrenos** (Última película, Última serie, Próxima película, Próxima serie y siguientes grandes eventos con fechas exactas), "
        "(2) widget `spotlights` con el **Estado actual de la saga**.\n"
        "  * Banda `CATÁLOGO`: (3) widget `carousel` con `group_filter: true` que incluya **TODAS LAS PELÍCULAS DEL MCU** en orden cronológico separadas por `group` (`\"Fase 1\"`, `\"Fase 2\"`, `\"Fase 3\"`, `\"Fase 4\"`, `\"Fase 5\"`, `\"Fase 6\"`), "
        "(4) widget `carousel` con **Series clave de Disney+** separadas por fase, "
        "(5) widget `roster` con **Superhéroes y villanos clave** agrupados por facción (`Vengadores`, `Mutantes / X-Men`, `Cuatro Fantásticos`, `Nueva generación`, `Villanos`).\n"
        "  * Banda `HISTÓRICO`: (6) widget `table` con **Récords y taquilla histórica del MCU**.\n"
        "  * Banda `GUÍA`: (7) widget `guide` explicando Sagas, Fases, Multiverso y orden para verlas.\n"
        "- Para **Economía, Finanzas, AI, Fotografía, Música, Artistas, Películas, Lectura o cualquier otro tema**:\n"
        "  * Usa la combinación más inteligente de `releases` (últimos/próximos lanzamientos o eventos), `table` (tablas con columnas reales y cifras), `carousel` (obras/álbumes/modelos/libros agrupados por era o categoría con `group_filter: true`), `roster` (referentes/artistas/marcas/autores filtrables), `spotlights` (líderes actuales e históricos) y `guide` (bases y reglas), siempre separando claramente `ACTUALIDAD`, `CATÁLOGO` (si aplica), `HISTÓRICO` y `GUÍA`.\n\n"
        "CATÁLOGO EXACTO DE TIPOS DE WIDGET PERMITIDOS EN `sections`:\n"
        "1. `type: \"releases\"` -> `items`: `[{\"slot\": \"Última película\", \"title\": \"...\", \"date\": \"Jul 2025\", \"status\": \"released|upcoming|live\", \"detail\": \"1 línea\"}]`\n"
        "2. `type: \"scoreboard\"` -> `items`: `[{\"tag\": \"J17 · Final\", \"status\": \"final|upcoming|live\", \"left\": \"Equipo A\", \"score\": \"2 - 1\", \"right\": \"Equipo B\", \"note\": \"Dato breve opcional\"}]`\n"
        "3. `type: \"table\"` -> `columns`: `[\"Col1\", ...]`, `numeric_cols`: `[0, 2, ...]` (índices 0-based de columnas numéricas), `highlight_top`: `0..6`, `rows`: `[[\"...\", \"...\"]]`\n"
        "4. `type: \"carousel\"` -> `group_filter`: `true|false`, `items`: `[{\"num\": \"01\", \"group\": \"Fase 1\", \"year\": \"2008\", \"title\": \"Iron Man\", \"subtitle\": \"Director · Protagonista\", \"badge\": \"Opcional (ej. Clave)\", \"detail\": \"1-2 líneas\"}]`\n"
        "5. `type: \"roster\"` -> `items`: `[{\"name\": \"Nombre\", \"group\": \"Categoría/Facción\", \"role\": \"Subtítulo corto\", \"tag\": \"Etiqueta corta\", \"detail\": \"1 línea clave\"}]`\n"
        "6. `type: \"spotlights\"` -> `items`: `[{\"label\": \"Mejor jugador actual\", \"value\": \"Nombre\", \"meta\": \"Equipo / Dato\", \"detail\": \"Por qué destaca en 1-2 líneas\"}]`\n"
        "7. `type: \"guide\"` -> `groups`: `[{\"title\": \"Subtítulo\", \"items\": [{\"term\": \"Concepto\", \"detail\": \"Explicación clara\"}]}]`\n\n"
        "DEVUELVE EXCLUSIVAMENTE UN OBJETO JSON VÁLIDO con esta estructura exacta (en español natural, directo, sin relleno):\n"
        "{\n"
        '  "topic": "Título limpio del tema",\n'
        '  "category": "Categoría breve (2-3 palabras)",\n'
        f'  "as_of": "Actualizado al {today_str}",\n'
        '  "elevator_pitch": "Explicación brillante y actualizada en 2 frases.",\n'
        '  "pulse_cards": [\n'
        '    {"label": "Etiqueta corta", "value": "Dato contundente", "sub": "Fecha o contexto breve", "status": "live|released|upcoming|record"}\n'
        '  ],\n'
        '  "sections": [\n'
        '    {\n'
        '      "id": "slug_unico",\n'
        '      "band": "ACTUALIDAD|CATÁLOGO|HISTÓRICO|GUÍA",\n'
        '      "nav_label": "Etiqueta corta 1-2 palabras para barra de navegación",\n'
        '      "title": "Título del módulo",\n'
        '      "subtitle": "Subtítulo breve de 1 línea",\n'
        '      "type": "releases|scoreboard|table|carousel|roster|spotlights|guide",\n'
        '      "...campos propios del type elegido..."\n'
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


async def call_gemini_grounded_text(
    api_key: str,
    model: str,
    contents: list[dict[str, Any]],
    timeout_sec: float = 55.0,
) -> tuple[str, list[dict[str, str]], str]:
    """Calls Gemini with live Google Search grounding enabled (text mode, no JSON conflict)."""
    async def _run(target_model: str, use_search: bool) -> tuple[str, list[dict[str, str]]]:
        url = f"{GEMINI_BASE}/v1beta/models/{target_model}:generateContent"
        body: dict[str, Any] = {
            "contents": contents,
            "generationConfig": {
                "thinkingConfig": {"thinkingLevel": "LOW"},
                "maxOutputTokens": 8192,
            },
        }
        if use_search:
            body["tools"] = [{"google_search": {}}]

        async with httpx.AsyncClient(timeout=timeout_sec) as client:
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
            raise HTTPException(status_code=502, detail="Gemini no devolvió resultados de investigación.")
        parts = (candidates[0].get("content") or {}).get("parts") or []
        text = "\n".join(p.get("text", "") for p in parts if p.get("text") and not p.get("thought")).strip()
        if not text:
            raise HTTPException(status_code=502, detail="Respuesta vacía de investigación.")
        return text, _extract_grounding_sources(data)

    # Try primary model with Google Search -> fallback model with Google Search -> primary without search
    attempts = [(model, True)]
    if model != FALLBACK_MODEL:
        attempts.append((FALLBACK_MODEL, True))
    attempts.append((model, False))

    last_exc: Optional[Exception] = None
    for target_model, use_search in attempts:
        try:
            text, sources = await _run(target_model, use_search)
            return text, sources, target_model
        except HTTPException as exc:
            if exc.status_code in (401, 403, 429):
                raise
            last_exc = exc
        except Exception as exc:
            last_exc = exc

    if isinstance(last_exc, HTTPException):
        raise last_exc
    raise HTTPException(status_code=502, detail="No se pudo consultar la información actualizada.")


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
                "maxOutputTokens": 16384,
                "thinkingConfig": {"thinkingLevel": "LOW"},
            },
        }
        async with httpx.AsyncClient(timeout=75.0) as client:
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

    # Stage 1: Live Web Search Grounding
    report(
        18,
        "Buscando datos actuales en vivo...",
        f"Consultando resultados, estrenos y cifras verificadas al {today_str}.",
    )
    research_prompt = build_expert_research_prompt(req.topic, req.depth, today_str)
    research_text, sources, _ = await call_gemini_grounded_text(
        api_key=api_key,
        model=model,
        contents=[{"role": "user", "parts": [{"text": research_prompt}]}],
        timeout_sec=55.0,
    )

    # Stage 2: Dynamic Polymorphic Dashboard Composition
    report(
        60,
        "Armando tu dashboard dinámico...",
        "Estructurando tablas, carruseles, catálogo, histórico y glosario.",
    )
    composer_prompt = build_expert_composer_prompt(req.topic, req.depth, today_str, research_text)
    briefing, used_model = await call_gemini_json(api_key=api_key, model=model, prompt=composer_prompt)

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
    """Starts an async 2-stage grounded Expert dashboard job with real server-driven progress."""
    api_key = resolve_api_key(x_gemini_key)
    prune_jobs()

    job_id = f"ex_{uuid.uuid4().hex}"
    JOBS[job_id] = {
        "id": job_id,
        "status": "running",
        "progress": 8,
        "stage_title": "Analizando el tema...",
        "stage_sub": "Preparando búsqueda web en tiempo real y estructura del dashboard.",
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

    contents: list[dict[str, Any]] = [
        {
            "role": "user",
            "parts": [
                {
                    "text": (
                        f"HOY ES {today_str}. Eres EXPERT, un asesor conversacional con acceso a búsqueda en vivo sobre '{req.topic.strip()}'. "
                        "Usa Google Search cuando te pregunten fechas, resultados, tablas, próximos estrenos o datos actuales. "
                        "Responde en español claro, directo, elegante y fácil de escanear en celular (sin saludos ni relleno)."
                    )
                }
            ],
        }
    ]

    for turn in req.history[-10:]:
        contents.append({"role": turn.role, "parts": [{"text": turn.text}]})

    contents.append({"role": "user", "parts": [{"text": req.question.strip()}]})

    answer, sources, _ = await call_gemini_grounded_text(
        api_key=api_key,
        model=model,
        contents=contents,
        timeout_sec=45.0,
    )
    return {"ok": True, "answer": answer, "sources": sources}


