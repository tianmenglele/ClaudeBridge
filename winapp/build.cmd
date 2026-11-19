@echo off
setlocal
cd /d "%~dp0.."
set ROOT=%CD%
set PROJ=%ROOT%\winapp\TaktWindows\TaktWindows.csproj
set OUT=%ROOT%\winapp\publish
set RT_INNER=
for /d %%D in ("%ROOT%\winapp\webview2-fixed\runtime\Microsoft.WebView2.FixedVersionRuntime.*") do set RT_INNER=%%D
set RT_DST=%ROOT%\WebView2Runtime

echo == publish ClaudeBridge (self-contained single-file win-x64) ==
dotnet publish "%PROJ%" -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true -p:EnableCompressionInSingleFile=true -o "%OUT%"
if errorlevel 1 exit /b 1

copy /Y "%OUT%\ClaudeBridge.exe" "%ROOT%\ClaudeBridge.exe" >nul
rem Keep copying legacy name during transition; step 2 will clean old TAKT-Windows.exe after validation.
if exist "%OUT%\ClaudeBridge.exe" copy /Y "%OUT%\ClaudeBridge.exe" "%ROOT%\TAKT-Windows.exe" >nul 2>nul

if defined RT_INNER if exist "%RT_INNER%\msedgewebview2.exe" (
  echo == sync WebView2Runtime from %RT_INNER% ==
  rem Junction: remove link only. Never rmdir /S a reparse point (can wipe the Fixed Runtime source).
  if exist "%RT_DST%" (
    fsutil reparsepoint query "%RT_DST%" >nul 2>&1
    if not errorlevel 1 (
      rmdir "%RT_DST%"
    ) else (
      rmdir /S /Q "%RT_DST%"
    )
  )
  mkdir "%RT_DST%"
  xcopy /E /I /Y "%RT_INNER%\*" "%RT_DST%\" >nul
  if not exist "%RT_DST%\resources.pak" (
    echo ERROR: WebView2Runtime sync incomplete ^(missing resources.pak^)
    exit /b 1
  )
)

echo Published: %ROOT%\ClaudeBridge.exe
exit /b 0
