"""Console-free background launcher for the helper.

Run with helper/.venv/Scripts/pythonw.exe. It adds NVIDIA DLL directories before
importing the app, redirects stdout/stderr to helper.*.log, then serves uvicorn
on 127.0.0.1. The process does not depend on a visible console window staying
open; the project does not install it as an auto-start entry.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

HELPER_DIR = Path(__file__).resolve().parent
NVIDIA_ROOT = HELPER_DIR / ".venv" / "Lib" / "site-packages" / "nvidia"


def add_cuda_paths() -> None:
    for name in ("cublas", "cudnn", "cuda_nvrtc"):
        bin_dir = NVIDIA_ROOT / name / "bin"
        if not bin_dir.is_dir():
            continue
        os.environ["PATH"] = f"{bin_dir}{os.pathsep}{os.environ.get('PATH', '')}"
        if hasattr(os, "add_dll_directory"):
            try:
                os.add_dll_directory(str(bin_dir))
            except OSError:
                pass


def redirect_logs() -> tuple[object, object]:
    HELPER_DIR.mkdir(parents=True, exist_ok=True)
    out_file = open(HELPER_DIR / "helper.out.log", "a", encoding="utf-8", buffering=1)
    err_file = open(HELPER_DIR / "helper.err.log", "a", encoding="utf-8", buffering=1)
    sys.stdout = out_file
    sys.stderr = err_file
    return out_file, err_file


def main() -> None:
    add_cuda_paths()
    log_handles = redirect_logs()
    try:
        os.chdir(HELPER_DIR)
        sys.path.insert(0, str(HELPER_DIR))
        import uvicorn
        from app import app

        port = int(os.getenv("HELPER_PORT", "8765") or "8765")
        uvicorn.run(app, host="127.0.0.1", port=port)
    finally:
        for handle in log_handles:
            try:
                handle.flush()
                handle.close()
            except Exception:
                pass


if __name__ == "__main__":
    main()
