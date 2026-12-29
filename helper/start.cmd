@echo off
setlocal
cd /d "%~dp0"

if not exist "%~dp0.venv\Scripts\python.exe" (
  echo [helper] venv not found. Create it first:
  echo   python -m venv .venv
  echo   .venv\Scripts\python.exe -m pip install -r requirements.txt
  exit /b 1
)

if "%HELPER_PORT%"=="" set "HELPER_PORT=8765"

rem Optional NVIDIA CUDA runtime DLLs installed via requirements-gpu.txt.
set "NVIDIA_ROOT=%~dp0.venv\Lib\site-packages\nvidia"
if exist "%NVIDIA_ROOT%\cublas\bin" set "PATH=%NVIDIA_ROOT%\cublas\bin;%PATH%"
if exist "%NVIDIA_ROOT%\cudnn\bin" set "PATH=%NVIDIA_ROOT%\cudnn\bin;%PATH%"
if exist "%NVIDIA_ROOT%\cuda_nvrtc\bin" set "PATH=%NVIDIA_ROOT%\cuda_nvrtc\bin;%PATH%"

echo [helper] starting on http://127.0.0.1:%HELPER_PORT%
"%~dp0.venv\Scripts\python.exe" -m uvicorn app:app --host 127.0.0.1 --port %HELPER_PORT%
endlocal
