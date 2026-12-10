@echo off
cd /d "%~dp0"
if not exist node_modules call npm install
:loop
node server.js
timeout /t 3 >nul
goto loop
