<#
.SYNOPSIS
  Interfaz de Nicholas Job Agent para PowerShell.
.EXAMPLE
  .\scripts\agente.ps1 pendientes
  .\scripts\agente.ps1 aprobar 1a2b3c4d --por "Nicholas"
  .\scripts\agente.ps1 ayuda
#>
$projectRoot = Split-Path -Parent $PSScriptRoot
Push-Location $projectRoot
try {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  & node --env-file-if-exists=.env src\cli.ts @args
  exit $LASTEXITCODE
} finally {
  Pop-Location
}
