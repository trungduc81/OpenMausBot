@echo off
title LOOMA - commit, push va tao GitHub Release
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\looma-publish-release.ps1"
echo.
echo Da xong. Co the dong cua so nay.
pause
