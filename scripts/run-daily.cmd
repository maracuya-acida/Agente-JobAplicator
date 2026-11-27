@echo off
rem Ejecuta la busqueda diaria y guarda la salida en logs\search-AAAA-MM-DD.log.
rem Lo invoca el Programador de tareas (scripts\run-hidden.vbs, sin ventana).
rem Nunca envia postulaciones: solo busca, evalua, sincroniza y avisa.
setlocal
cd /d "%~dp0.."
if not exist logs mkdir logs

for /f %%i in ('powershell -NoProfile -Command "Get-Date -Format yyyy-MM-dd"') do set TODAY=%%i
if "%TODAY%"=="" set TODAY=sin-fecha
set LOGFILE=logs\search-%TODAY%.log

echo [%date% %time%] Inicio (usuario %USERNAME%) >> "%LOGFILE%"

where node >nul 2>nul
if errorlevel 1 (
  echo [%date% %time%] ERROR: no se encontro node en el PATH. >> "%LOGFILE%"
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\notify.ps1 -Title "Nicholas Job Agent: error" -Message "La busqueda diaria no pudo ejecutarse: falta Node.js en el PATH." >nul 2>nul
  exit /b 1
)

node --env-file-if-exists=.env src\run-search.ts >> "%LOGFILE%" 2>&1
set EXITCODE=%ERRORLEVEL%
echo [%date% %time%] Codigo de salida: %EXITCODE% >> "%LOGFILE%"

rem 0 = ok, 3 = ya habia otra ejecucion (no es un fallo). El resto se avisa.
set MSG=
if "%EXITCODE%"=="1" set MSG=La busqueda diaria fallo. Revisa %LOGFILE%
if "%EXITCODE%"=="2" set MSG=Ninguna busqueda respondio (sin internet o Shortlist caido). Revisa %LOGFILE%
if "%EXITCODE%"=="4" set MSG=La busqueda funciono, pero hay que volver a iniciar sesion en Shortlist: .\scripts\agente.ps1 login
if defined MSG powershell -NoProfile -ExecutionPolicy Bypass -File scripts\notify.ps1 -Title "Nicholas Job Agent: atencion" -Message "%MSG%" -OpenUrl "file:///%CD:\=/%/%LOGFILE:\=/%" >nul 2>nul

rem Conserva 60 dias de registros.
forfiles /p logs /m search-*.log /d -60 /c "cmd /c del @path" >nul 2>nul

exit /b %EXITCODE%
