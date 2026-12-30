@echo off
chcp 65001 >nul
title OpenCode Free Unlimited - toggle plugin
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0toggle.ps1" %*
echo.
pause
