@echo off
REM Double-click on Windows to set up and launch Session Share.
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js is not installed. Get the LTS from https://nodejs.org, then run this again. & start https://nodejs.org & pause & exit /b 1)
node start.mjs %*
