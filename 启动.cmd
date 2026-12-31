@echo off
setlocal
chcp 65001 >nul
title ToolOne
cd /d "%~dp0hub" || goto fail
where node >nul 2>nul || (echo 请先安装 Node.js 22.12.0 或更新版本和 npm。 & goto fail)
node "..\scripts\prepare.mjs" || goto fail
if "%~1"=="--doctor" (
  node main.mjs --doctor
) else if "%~1"=="--quiet" (
  node "..\scripts\launch.mjs" --quiet
) else (
  node "..\scripts\launch.mjs"
)
if %errorlevel%==0 exit /b 0
:fail
if "%~1"=="" pause
exit /b 1
