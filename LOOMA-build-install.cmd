@echo off
title LOOMA 1.0.0 - build va cai dat
echo Script se: sao luu du lieu, xoa ban cap nhat OpenMausBot dang cho, kiem tra code, build va cai Looma 1.0.0.
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\looma-build-install.ps1"
echo.
echo Da xong. Co the dong cua so nay.
pause
