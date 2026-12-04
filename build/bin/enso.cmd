@echo off
setlocal
for %%C in (config trigger plugin help -h --help) do if /i "%~1"=="%%C" goto cli
set "target=%~1"
if not defined target set "target=."
if not exist "%target%\*" (
  echo enso: "%target%" is not a folder 1>&2
  exit /b 1
)
for %%I in ("%target%\.") do set "target=%%~fI"
start "" "%~dp0..\..\EnsoCode.exe" "--open-folder=%target%"
exit /b 0

:cli
set "ELECTRON_RUN_AS_NODE=1"
"%~dp0..\..\EnsoCode.exe" "%~dp0..\cli\enso-cli.mjs" %*
exit /b %ERRORLEVEL%
