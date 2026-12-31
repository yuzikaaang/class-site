@echo off
chcp 65001 >nul
title ClassSite 本地服务端
where node >nul 2>nul
if errorlevel 1 (
  echo 未检测到 Node.js，请先安装 Node.js 18 或更高版本后重试。
  pause
  exit /b 1
)
echo 正在启动 ClassSite 本地服务端（127.0.0.1:47660）……
node "%~dp0server.mjs" %*
echo.
echo 服务已退出。若需后台常驻，请把本文件快捷方式放入开机启动文件夹。
pause
