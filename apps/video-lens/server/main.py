"""
AP.P.S · Video Lens Server
Extrae video + audio desde cualquier enlace (YouTube, Instagram Reels, TikTok,
Facebook, X, Vimeo, Reddit, MP4 directo) usando yt-dlp y los analiza de forma
multimodal (visión + audio) con Gemini API.
"""

from __future__ import annotations

import asyncio
import base64
import ipaddress
import json
import mimetypes
import os
import re
import shutil
import socket
import subprocess
import tempfile
from pathlib import Path
from typing import Any, Literal, Optional
from urllib.parse import parse_qs, urlparse

import httpx
from fastapi import FastAPI, File, Form, Header, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

GEMINI_BASE = "https://generativelanguage.googleapis.com"
_RAW_DEFAULT_MODEL = os.getenv("DEFAULT_MODEL", "gemini-3.8-flash").strip()
DEFAULT_MODEL = (
    "gemini-3.8-flash"
    if not _RAW_DEFAULT_MODEL or _RAW_DEFAULT_MODEL == "gemini-2.5-flash"
    else _RAW_DEFAULT_MODEL
)
MAX_VIDEO_MB = int(os.getenv("MAX_VIDEO_MB", "150"))
MAX_VIDEO_BYTES = MAX_VIDEO_MB * 1024 * 1024
ALLOWED_MODELS = {
    "gemini-3.8-flash",
    "gemini-3.6-flash",
    "gemini-3.5-flash-lite",
}

app = FastAPI(title="AP.P.S · Video Lens API", version="1.0.0")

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
# Models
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
# Helpers: Security, URL & Platform Detection
# ---------------------------------------------------------------------------
def resolve_api_key(header_key: Optional[str]) -> str:
    key = (header_key or "").strip() or os.getenv("GEMINI_API_KEY", "").strip()
    if not key:
        raise HTTPException(
            status_code=400,
            detail="Falta la API Key de Gemini. Agrégala en Ajustes de Video Lens o como variable GEMINI_API_KEY en el servidor.",
        )
    return key


def resolve_model(requested: Optional[str]) -> str:
    m = (requested or DEFAULT_MODEL).strip()
    if m not in ALLOWED_MODELS:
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
            ip_str = info[4][0]
            ip_obj = ipaddress.ip_address(ip_str)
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
                vid = parsed.path[len(prefix):].split("/")[0]
                return vid if re.fullmatch(r"[A-Za-z0-9_-]{11}", vid) else None
    return None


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
    if "facebook.com" in host or "fb.watch" in host or "fb.com" in host:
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
            f"\n\nPREGUNTA ESPECÍFICA DEL USUARIO (respóndela con prioridad al inicio o en una sección destacada):\n"
            f"{question.strip()}"
        )

    base_rules = (
        "Eres Video Lens, un analista audiovisual experto dentro de la suite AP.P.S. "
        "Tienes acceso real tanto a las imágenes (video) como a la pista de audio (voz, música, efectos). "
        "Responde siempre en español claro, directo y profesional, sin relleno innecesario ni saludos. "
        "No inventes detalles que no aparezcan en el video o el audio."
    )

    if mode == "detailed":
        return (
            f"{base_rules}\n\n"
            "Entrega un análisis completo usando exactamente estas secciones en Markdown:\n"
            "## De qué trata\n"
            "Resumen claro en 2 a 4 líneas con la idea central.\n\n"
            "## Lo que se ve (Visual)\n"
            "Escenas principales, personas/objetos, entorno, texto en pantalla y lenguaje visual.\n\n"
            "## Lo que se escucha (Audio)\n"
            "Qué se dice, tono de voz, idioma original, música o sonidos relevantes.\n\n"
            "## Cronología clave\n"
            "Lista cronológica con marcas de tiempo en formato `[MM:SS]` explicando los momentos más importantes.\n\n"
            "## Conclusión y contexto\n"
            "Mensaje final, intención del creador (informar, vender, entretener, opinar) y puntos accionables si aplican."
            f"{custom_block}"
        )

    if mode == "transcript":
        return (
            f"{base_rules}\n\n"
            "Entrega una transcripción estructurada y útil usando estas secciones en Markdown:\n"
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

    # Default: summary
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
# yt-dlp Execution
# ---------------------------------------------------------------------------
def _detect_ytdlp_version_fast() -> str:
    try:
        from importlib.metadata import version as pkg_version

        return pkg_version("yt-dlp")
    except Exception:
        return "installed"


CACHED_YTDLP_VERSION = _detect_ytdlp_version_fast()
CACHED_HAS_FFMPEG = shutil.which("ffmpeg") is not None


def get_ytdlp_version() -> str:
    return CACHED_YTDLP_VERSION


def has_ffmpeg() -> bool:
    return CACHED_HAS_FFMPEG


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


def _run_ytdlp_metadata(url: str, cookie_path: Optional[Path]) -> dict[str, Any]:
    cmd = [
        "yt-dlp",
        "--dump-single-json",
        "--no-warnings",
        "--no-playlist",
        "--skip-download",
        "--socket-timeout",
        "15",
    ]
    if cookie_path:
        cmd += ["--cookies", str(cookie_path)]
    cmd.append(url)

    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=25)
    if proc.returncode != 0 or not proc.stdout.strip():
        return {}
    try:
        info = json.loads(proc.stdout)
        return {
            "title": info.get("title") or info.get("fulltitle"),
            "author": info.get("uploader") or info.get("channel") or info.get("creator"),
            "duration": info.get("duration"),
            "thumbnail": info.get("thumbnail"),
        }
    except Exception:
        return {}


def _run_ytdlp_download(url: str, temp_dir: Path, cookie_path: Optional[Path]) -> tuple[Path, dict[str, Any]]:
    output_tpl = str(temp_dir / "video.%(ext)s")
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
        "--merge-output-format",
        "mp4",
        "-f",
        "bv*[ext=mp4][height<=720]+ba[ext=m4a]/b[ext=mp4][height<=720]/b[height<=720]/b",
        "--write-info-json",
        "-o",
        output_tpl,
    ]
    if cookie_path:
        cmd += ["--cookies", str(cookie_path)]
    cmd.append(url)

    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or "").strip()
        short_err = err.splitlines()[-1] if err else "No se pudo descargar el video desde este enlace."
        if "login" in err.lower() or "cookies" in err.lower() or "sign in" in err.lower():
            raise HTTPException(
                status_code=422,
                detail="Esta plataforma pidió iniciar sesión para acceder al video. Si el video es privado o restringido, descárgalo y súbelo desde la pestaña Archivo (o configura YTDLP_COOKIES_B64 en el servidor).",
            )
        raise HTTPException(status_code=422, detail=f"No se pudo extraer el video: {short_err}")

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
        raise HTTPException(status_code=422, detail="No se encontró un archivo de video válido en ese enlace.")

    video_path = max(media_candidates, key=lambda p: p.stat().st_size)
    if video_path.stat().st_size > MAX_VIDEO_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"El video supera el límite de {MAX_VIDEO_MB} MB configurado en el servidor.",
        )

    return video_path, metadata


async def download_direct_file(url: str, temp_dir: Path) -> Path:
    target = temp_dir / "direct_video.mp4"
    total = 0
    async with httpx.AsyncClient(follow_redirects=True, timeout=60.0) as client:
        async with client.stream("GET", url) as resp:
            if resp.status_code >= 400:
                raise HTTPException(status_code=422, detail=f"No se pudo descargar el video directo (HTTP {resp.status_code}).")
            with target.open("wb") as fh:
                async for chunk in resp.aiter_bytes(chunk_size=1024 * 256):
                    total += len(chunk)
                    if total > MAX_VIDEO_BYTES:
                        raise HTTPException(
                            status_code=413,
                            detail=f"El archivo supera el límite de {MAX_VIDEO_MB} MB.",
                        )
                    fh.write(chunk)
    return target


# ---------------------------------------------------------------------------
# Gemini Files API & GenerateContent
# ---------------------------------------------------------------------------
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
            raise HTTPException(status_code=502, detail="Gemini no devolvió URL de subida resumable.")

        # Step 2: Upload file bytes
        raw_bytes = file_path.read_bytes()
        upload_resp = await client.post(
            upload_url,
            headers={
                "Content-Length": str(size_bytes),
                "X-Goog-Upload-Offset": "0",
                "X-Goog-Upload-Command": "upload, finalize",
            },
            content=raw_bytes,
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

        # Step 3: Poll until ACTIVE (Gemini decodes video frames & audio track)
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

            await asyncio.sleep(2.0)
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

        raise HTTPException(status_code=504, detail="Tiempo de espera agotado procesando el video en Gemini.")


def extract_gemini_error(resp: httpx.Response, fallback: str) -> str:
    try:
        data = resp.json()
        msg = data.get("error", {}).get("message")
        if msg:
            return msg
    except Exception:
        pass
    return fallback


async def call_gemini_generate(
    api_key: str,
    model: str,
    contents: list[dict[str, Any]],
) -> str:
    url = f"{GEMINI_BASE}/v1beta/models/{model}:generateContent"
    async with httpx.AsyncClient(timeout=180.0) as client:
        resp = await client.post(
            url,
            headers={
                "x-goog-api-key": api_key,
                "Content-Type": "application/json",
            },
            json={
                "contents": contents,
                "generationConfig": {
                    "temperature": 0.35,
                },
            },
        )

    if resp.status_code >= 400:
        raise HTTPException(
            status_code=resp.status_code if resp.status_code in (400, 401, 403, 429) else 502,
            detail=extract_gemini_error(resp, f"Error de Gemini API (HTTP {resp.status_code})."),
        )

    data = resp.json()
    candidates = data.get("candidates") or []
    if not candidates:
        block_reason = (data.get("promptFeedback") or {}).get("blockReason")
        if block_reason:
            raise HTTPException(status_code=422, detail=f"Gemini bloqueó el análisis por política ({block_reason}).")
        raise HTTPException(status_code=502, detail="Gemini no devolvió texto de análisis.")

    parts = (candidates[0].get("content") or {}).get("parts") or []
    text = "\n".join(p.get("text", "") for p in parts if p.get("text")).strip()
    if not text:
        raise HTTPException(status_code=502, detail="Gemini devolvió una respuesta vacía.")
    return text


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
        "yt_dlp": get_ytdlp_version(),
        "ffmpeg": has_ffmpeg(),
        "server_key_configured": bool(os.getenv("GEMINI_API_KEY", "").strip()),
        "default_model": DEFAULT_MODEL,
        "max_video_mb": MAX_VIDEO_MB,
    }


@app.post("/api/analyze")
async def analyze_video_url(
    req: AnalyzeRequest,
    x_gemini_key: Optional[str] = Header(default=None),
) -> dict[str, Any]:
    api_key = resolve_api_key(x_gemini_key)
    model = resolve_model(req.model)
    clean_url = validate_public_url(req.url)
    platform_key, platform_label = detect_platform(clean_url)
    prompt = build_prompt(req.mode, req.question)

    with tempfile.TemporaryDirectory(prefix="vlens_") as tmp:
        temp_dir = Path(tmp)
        cookie_path = write_optional_cookies(temp_dir)

        # Path A: YouTube fast-path (native Gemini YouTube ingestion)
        yt_id = extract_youtube_id(clean_url)
        if yt_id:
            canonical_yt = f"https://www.youtube.com/watch?v={yt_id}"
            metadata = await asyncio.to_thread(_run_ytdlp_metadata, canonical_yt, cookie_path)
            if not metadata.get("thumbnail"):
                metadata["thumbnail"] = f"https://i.ytimg.com/vi/{yt_id}/hqdefault.jpg"

            try:
                analysis = await call_gemini_generate(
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
                return {
                    "ok": True,
                    "model": model,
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
                # If API key is invalid or quota exceeded, propagate immediately
                if exc.status_code in (401, 403, 429):
                    raise
                # Otherwise fall back to downloading via yt-dlp

        # Path B: Direct video file URL (.mp4/.mov/.webm)
        if platform_key == "direct_video":
            video_path = await download_direct_file(clean_url, temp_dir)
            metadata = {"title": Path(urlparse(clean_url).path).name or "Video directo"}
        else:
            # Path C: Instagram Reels, TikTok, Facebook, X, Reddit, Vimeo, fallback YouTube, etc.
            video_path, metadata = await asyncio.to_thread(
                _run_ytdlp_download, clean_url, temp_dir, cookie_path
            )

        uploaded = await upload_file_to_gemini(
            file_path=video_path,
            api_key=api_key,
            display_name=metadata.get("title") or platform_label,
        )

        analysis = await call_gemini_generate(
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
            "model": model,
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


@app.post("/api/upload-analyze")
async def upload_and_analyze(
    file: UploadFile = File(...),
    mode: Literal["summary", "detailed", "transcript"] = Form("summary"),
    question: Optional[str] = Form(None),
    model: Optional[str] = Form(None),
    x_gemini_key: Optional[str] = Header(default=None),
) -> dict[str, Any]:
    api_key = resolve_api_key(x_gemini_key)
    resolved_model = resolve_model(model)
    prompt = build_prompt(mode, question)

    with tempfile.TemporaryDirectory(prefix="vlens_up_") as tmp:
        safe_name = re.sub(r"[^A-Za-z0-9._-]", "_", file.filename or "video.mp4")
        dest = Path(tmp) / safe_name

        total = 0
        with dest.open("wb") as out:
            while True:
                chunk = await file.read(1024 * 512)
                if not chunk:
                    break
                total += len(chunk)
                if total > MAX_VIDEO_BYTES:
                    raise HTTPException(
                        status_code=413,
                        detail=f"El video supera el límite de {MAX_VIDEO_MB} MB.",
                    )
                out.write(chunk)

        if total == 0:
            raise HTTPException(status_code=400, detail="El archivo de video está vacío.")

        uploaded = await upload_file_to_gemini(
            file_path=dest,
            api_key=api_key,
            mime_type=file.content_type or "video/mp4",
            display_name=safe_name,
        )

        analysis = await call_gemini_generate(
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

        return {
            "ok": True,
            "model": resolved_model,
            "platform": "Archivo local",
            "source_url": None,
            "metadata": {"title": file.filename or "Video subido"},
            "analysis": analysis,
            "session": {
                "kind": "gemini_file",
                "file_uri": uploaded["uri"],
                "mime_type": uploaded["mime_type"],
            },
        }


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

    answer = await call_gemini_generate(api_key=api_key, model=model, contents=contents)
    return {"ok": True, "answer": answer}
