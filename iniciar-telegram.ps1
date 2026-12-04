$ErrorActionPreference = 'Stop'
$service = Join-Path $PSScriptRoot 'telegram-service.ps1'
if (!(Test-Path -LiteralPath $service)) { throw 'Não encontrei telegram-service.ps1 nesta pasta.' }

$probe = [Net.Sockets.TcpClient]::new()
try {
  $pending = $probe.BeginConnect([Net.IPAddress]::Loopback, 8765, $null, $null)
  if ($pending.AsyncWaitHandle.WaitOne(350)) {
    try { $probe.EndConnect($pending); Write-Output 'A ponte do Telegram já está ativa neste computador.'; exit 0 } catch { }
  }
} finally { $probe.Dispose() }

$powershellExe = Join-Path $PSHOME 'powershell.exe'
$arguments = '-NoProfile -WindowStyle Hidden -File "' + $service + '"'
Start-Process -FilePath $powershellExe -ArgumentList $arguments -WindowStyle Hidden
Write-Output 'Ponte local iniciada. Abra o Controle de gastos e clique em Conectar Telegram neste computador.'
