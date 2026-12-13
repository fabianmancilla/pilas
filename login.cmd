@echo off
rem Registra credenciales de un proveedor SOLO para Pilas (~\.pilas\agent\auth.json).
rem Preferible: Equipo > Modelos > "Iniciar sesion" o "Pegar llave" en Pilas (Windows y macOS).
rem Uso:   login.cmd zai            (GLM Coding Plan, pide la API key sin mostrarla)
rem        login.cmd anthropic      (u otro proveedor que use API key)
rem        login.cmd openai-codex account   (proveedores con inicio de sesion en navegador)
setlocal
set "PROVIDER=%~1"
if "%PROVIDER%"=="" set "PROVIDER=zai"
set "MODE=--api-key"
if /I "%~2"=="account" set "MODE="
node "%~dp0engine\node_modules\@earendil-works\pi-coding-agent\dist\bundle\cli.js" --agent-dir "%USERPROFILE%\.pilas\agent" auth login %PROVIDER% %MODE%
echo.
pause
