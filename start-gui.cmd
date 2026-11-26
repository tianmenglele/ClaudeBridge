@echo off
chcp 65001 >nul
set "ROOT=%~dp0"
cd /d "%ROOT%"
REM Double-click visual entry: WinForms launcher + browser UI (not a packaged exe).
powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%ROOT%scripts\launcher-gui.ps1" %*
set ERR=%ERRORLEVEL%
if not "%ERR%"=="0" (
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%ROOT%scripts\launcher-gui.ps1" -ShowLaunchError %ERR%
)
exit /b %ERR%