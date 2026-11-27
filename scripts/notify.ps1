<#
.SYNOPSIS
  Muestra una notificacion de Windows (toast) de Nicholas Job Agent.
  Al hacer clic abre -OpenUrl (el archivo de pendientes). Si el toast no esta
  disponible, usa un globo en la bandeja del sistema.
#>
param(
  [Parameter(Mandatory = $true)][string]$Title,
  [Parameter(Mandatory = $true)][string]$Message,
  [string]$OpenUrl = ""
)
$ErrorActionPreference = "Stop"

function ConvertTo-XmlText([string]$text) { return [System.Security.SecurityElement]::Escape($text) }

try {
  [void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
  [void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]
  $launch = ""
  if ($OpenUrl) { $launch = " activationType=`"protocol`" launch=`"$(ConvertTo-XmlText $OpenUrl)`"" }
  $xml = @"
<toast$launch>
  <visual><binding template="ToastGeneric">
    <text>$(ConvertTo-XmlText $Title)</text>
    <text>$(ConvertTo-XmlText $Message)</text>
  </binding></visual>
</toast>
"@
  $doc = New-Object Windows.Data.Xml.Dom.XmlDocument
  $doc.LoadXml($xml)
  # AppUserModelID de Windows PowerShell: siempre registrado, no requiere instalar nada.
  $appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show([Windows.UI.Notifications.ToastNotification]::new($doc))
  exit 0
} catch {
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing
  $icon = New-Object System.Windows.Forms.NotifyIcon
  $icon.Icon = [System.Drawing.SystemIcons]::Information
  $icon.BalloonTipTitle = $Title
  $icon.BalloonTipText = $Message
  $icon.Visible = $true
  $icon.ShowBalloonTip(15000)
  Start-Sleep -Seconds 16
  $icon.Dispose()
  exit 0
}
