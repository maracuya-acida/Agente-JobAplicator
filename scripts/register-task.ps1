<#
.SYNOPSIS
  Registra (o actualiza) la busqueda diaria de Nicholas Job Agent en el
  Programador de tareas de Windows. No crea tareas duplicadas.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\register-task.ps1
  powershell -ExecutionPolicy Bypass -File scripts\register-task.ps1 -Time "07:30"

.NOTES
  - Corre con tu usuario y solo con tu sesion de Windows iniciada (no guarda contrasenas).
    No necesita Claude Code abierto.
  - Sin ventana: la lanza scripts\run-hidden.vbs, asi cerrar una ventana no la corta.
  - Si el PC estaba apagado o suspendido a la hora programada, corre al encenderlo (StartWhenAvailable).
  - La tarea NUNCA envia postulaciones.
  - Para quitarla: Unregister-ScheduledTask -TaskName "NicholasJobAgent-BusquedaDiaria" -Confirm:$false
#>
param(
  [string]$Time = "08:00",
  [string]$TaskName = "NicholasJobAgent-BusquedaDiaria"
)
$ErrorActionPreference = "Stop"

$projectRoot = Split-Path -Parent $PSScriptRoot
$launcher = Join-Path $PSScriptRoot "run-hidden.vbs"
$runner = Join-Path $PSScriptRoot "run-daily.cmd"
foreach ($f in @($launcher, $runner)) { if (-not (Test-Path $f)) { throw "No se encontro $f" } }
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw "Node.js no esta en el PATH." }
$wscript = Join-Path $env:SystemRoot "System32\wscript.exe"

# Evitar duplicados: cualquier OTRA tarea que ejecute este proyecto.
$others = @(Get-ScheduledTask | Where-Object {
    $_.TaskName -ne $TaskName -and ($_.Actions | Where-Object {
        ("$($_.Execute) $($_.Arguments)") -match [regex]::Escape($projectRoot) -or
        ("$($_.Execute) $($_.Arguments)") -match "run-daily\.cmd|run-hidden\.vbs"
      })
  })
if ($others.Count -gt 0) {
  $names = ($others | ForEach-Object { "$($_.TaskPath)$($_.TaskName)" }) -join ", "
  throw "Ya hay otra tarea que ejecuta este agente ($names). Eliminala antes para no duplicar ejecuciones."
}

$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue

$action = New-ScheduledTaskAction -Execute $wscript -Argument "//B //Nologo `"$launcher`"" -WorkingDirectory $projectRoot
$trigger = New-ScheduledTaskTrigger -Daily -At $Time
$settings = New-ScheduledTaskSettingsSet `
  -StartWhenAvailable `
  -RunOnlyIfNetworkAvailable `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 30) `
  -RestartCount 2 `
  -RestartInterval (New-TimeSpan -Minutes 15) `
  -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited

# -Force sobre el MISMO nombre actualiza la tarea en su sitio (nunca crea una segunda).
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal `
  -Description "Busca vacantes para Nicholas con Shortlist, las evalua, sincroniza estados y avisa de pendientes. No envia postulaciones." `
  -Force | Out-Null

$count = @(Get-ScheduledTask | Where-Object TaskName -eq $TaskName).Count
if ($count -ne 1) { throw "Se esperaba exactamente 1 tarea '$TaskName' y hay $count." }

$info = Get-ScheduledTaskInfo -TaskName $TaskName
if ($existing) { Write-Host "Tarea '$TaskName' actualizada (no se creo otra)." } else { Write-Host "Tarea '$TaskName' registrada." }
Write-Host "Horario:          todos los dias a las $Time"
Write-Host "Proxima ejecucion: $($info.NextRunTime)"
Write-Host "Probarla ahora:   Start-ScheduledTask -TaskName '$TaskName'"
Write-Host "Logs:             $projectRoot\logs"
Write-Host "Pendientes:       $projectRoot\reports\pendientes-revision.md"
