@echo off
setlocal
title AP.P.S - Video Lens Server

echo ============================================
echo   AP.P.S :: Video Lens Server (Local PC)
echo ============================================
echo.

where python >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Python 3 no esta instalado o no esta en PATH.
  pause
  exit /b 1
)

if not exist ".venv" (
  echo Creando entorno virtual...
  python -m venv .venv
)

call .venv\Scripts\activate.bat
echo Instalando dependencias...
pip install -q -r requirements.txt

echo.
echo Servidor listo en http://localhost:8000
echo Health check:    http://localhost:8000/health
echo.
uvicorn main:app --host 0.0.0.0 --port 8000
pause
