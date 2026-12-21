@echo off
title LOOMA - cau noi Claude va Codex
echo Cua so nay chuyen cau hoi cua Claude sang Codex CLI (che do chi doc) va gui cau tra loi lai.
echo Hay de cua so nay mo trong luc Claude can Codex. Dong cua so de dung.
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\looma-codex-bridge.ps1"
echo.
echo Cau noi da dung.
pause
