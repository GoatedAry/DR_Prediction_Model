@echo off
setlocal
cd /d "%~dp0"
echo ==========================================================
echo Starting NetraAI Medical Diagnosis Backend on :8000...
echo ==========================================================
if exist "venv\Scripts\python.exe" (
    "venv\Scripts\python.exe" -m uvicorn backend.main:app --host 127.0.0.1 --port 8000 --reload
) else (
    python -m uvicorn backend.main:app --host 127.0.0.1 --port 8000 --reload
)
