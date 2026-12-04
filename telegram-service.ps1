$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$dataDir = Join-Path $env:LOCALAPPDATA 'ControleDeGastos'
$tokenFile = Join-Path $dataDir 'telegram-token.txt'
$chatFile = Join-Path $dataDir 'telegram-chat.txt'
$ownerFile = Join-Path $dataDir 'telegram-owner.txt'
$queueFile = Join-Path $dataDir 'telegram-queue.json'
$categoriesFile = Join-Path $dataDir 'telegram-categories.json'
$pendingFile = Join-Path $dataDir 'telegram-pending.json'
$offsetFile = Join-Path $dataDir 'telegram-offset.txt'
$pairingCodeFile = Join-Path $dataDir 'telegram-pairing-code.txt'
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
if (!(Test-Path -LiteralPath $pairingCodeFile)) {
  [byte[]]$pairingBytes = New-Object byte[] 4
  $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
  $rng.GetBytes($pairingBytes)
  $rng.Dispose()
  [IO.File]::WriteAllText($pairingCodeFile, [BitConverter]::ToString($pairingBytes).Replace('-', ''), [Text.UTF8Encoding]::new($false))
}
$listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 8765)
$listener.Start()
$nextTelegramPoll = [DateTime]::UtcNow

function Write-LocalJson($Path, $Value) {
  $json = ConvertTo-Json -InputObject $Value -Depth 8 -Compress
  $temp = $Path + '.tmp'
  [IO.File]::WriteAllText($temp, $json, [Text.UTF8Encoding]::new($false))
  Move-Item -LiteralPath $temp -Destination $Path -Force
}

function Read-Queue {
  if (!(Test-Path -LiteralPath $queueFile)) { return ,@() }
  try { return ,@(Get-Content -LiteralPath $queueFile -Raw -Encoding UTF8 | ConvertFrom-Json) }
  catch { return ,@() }
}

function Read-Categories {
  if (!(Test-Path -LiteralPath $categoriesFile)) { return ,@() }
  try { return ,@(Get-Content -LiteralPath $categoriesFile -Raw -Encoding UTF8 | ConvertFrom-Json) }
  catch { return ,@() }
}

function Read-Pending {
  if (!(Test-Path -LiteralPath $pendingFile)) { return ,@() }
  try { return ,@(Get-Content -LiteralPath $pendingFile -Raw -Encoding UTF8 | ConvertFrom-Json) }
  catch { return ,@() }
}

function Get-NormalizedText([string]$Value) {
  return ([regex]::Replace($Value.ToLowerInvariant().Normalize([Text.NormalizationForm]::FormD), '\p{Mn}', ''))
}

function Send-TelegramText([string]$Token, [string]$ChatId, [string]$Text) {
  try {
    $null = Invoke-RestMethod -Uri "https://api.telegram.org/bot$Token/sendMessage" -Method Post -Body @{ chat_id = $ChatId; text = $Text } -TimeoutSec 8
  } catch { }
}

function Send-TelegramCategoryPrompt([string]$Token, [string]$ChatId, $Expense, $Categories) {
  $keyboard = @()
  for ($i = 0; $i -lt $Categories.Count; $i++) {
    $category = [string]$Categories[$i].name
    $keyboard += ,@(@{ text = $category; callback_data = "choose:$($Expense.id):$i" })
  }
  $markup = ConvertTo-Json -InputObject @{ inline_keyboard = $keyboard } -Depth 8 -Compress
  try {
    $null = Invoke-RestMethod -Uri "https://api.telegram.org/bot$Token/sendMessage" -Method Post -Body @{ chat_id = $ChatId; text = "Gasto identificado: $($Expense.description), R$ $($Expense.value.ToString('N2', [Globalization.CultureInfo]::GetCultureInfo('pt-BR'))). Escolha uma categoria:"; reply_markup = $markup } -TimeoutSec 8
  } catch { }
}

function Answer-TelegramCallback([string]$Token, [string]$CallbackId, [string]$Text) {
  try { $null = Invoke-RestMethod -Uri "https://api.telegram.org/bot$Token/answerCallbackQuery" -Method Post -Body @{ callback_query_id = $CallbackId; text = $Text } -TimeoutSec 8 } catch { }
}

function Edit-TelegramCallbackMessage([string]$Token, $Callback, [string]$Text) {
  $emptyMarkup = ConvertTo-Json -InputObject @{ inline_keyboard = @() } -Compress
  try {
    $null = Invoke-RestMethod -Uri "https://api.telegram.org/bot$Token/editMessageText" -Method Post -Body @{ chat_id = [string]$Callback.message.chat.id; message_id = [string]$Callback.message.message_id; text = $Text; reply_markup = $emptyMarkup } -TimeoutSec 8
  } catch { }
}

function Get-ExpenseFromText([string]$Text, [long]$UpdateId, [long]$UnixDate, $Categories) {
  $match = [regex]::Match($Text, '(?<!\d)(?:R\$\s*)?(\d{1,3}(?:\.\d{3})*(?:,\d{1,2})?|\d+(?:[,.]\d{1,2})?)(?!\d)')
  if (!$match.Success) { return $null }
  $amountText = $match.Groups[1].Value
  if ($amountText.Contains(',')) { $amountText = $amountText.Replace('.', '').Replace(',', '.') }
  elseif ($amountText -match '^\d{1,3}(\.\d{3})+$') { $amountText = $amountText.Replace('.', '') }
  $amount = 0.0
  if (![double]::TryParse($amountText, [Globalization.NumberStyles]::AllowDecimalPoint, [Globalization.CultureInfo]::InvariantCulture, [ref]$amount) -or $amount -le 0) { return $null }
  $description = $Text -replace '(?i)\s*,?\s*categoria\b.*$', ' '
  $description = $description.Remove($match.Index, $match.Length) -replace '(?i)\b(gastei|comprei|paguei|compra|no valor de|por|r\$)\b', ' '
  $description = ($description -replace '[,;:.!?]+', ' ' -replace '\s+', ' ').Trim(' ', '-', '–', '—')
  if (!$description) { $description = 'Gasto via Telegram' }
  if ($description.Length -gt 70) { $description = $description.Substring(0, 70) }
  $normalized = Get-NormalizedText $Text
  $category = ''
  foreach ($option in ($Categories | Sort-Object { ([string]$_.name).Length } -Descending)) {
    $canonical = [string]$option.name
    $normalizedCategory = Get-NormalizedText $canonical
    if ($normalizedCategory -and $normalized -match ('(?<![\p{L}\p{N}])' + [regex]::Escape($normalizedCategory) + '(?![\p{L}\p{N}])')) {
      $category = $canonical
      $description = $description -replace [regex]::Escape($canonical), ' '
      break
    }
  }
  $date = [DateTimeOffset]::FromUnixTimeSeconds($UnixDate).LocalDateTime.ToString('yyyy-MM-dd')
  return [pscustomobject]@{ id = "tg-$UpdateId"; description = $description; value = $amount; category = $category; date = $date }
}

function Process-TelegramUpdates {
  if (!(Test-Path -LiteralPath $tokenFile)) { return }
  $token = (Get-Content -LiteralPath $tokenFile -Raw -Encoding UTF8).Trim()
  if (!$token) { return }
  $offset = 0L
  if (Test-Path -LiteralPath $offsetFile) { [void][long]::TryParse((Get-Content -LiteralPath $offsetFile -Raw), [ref]$offset) }
  try {
    $url = "https://api.telegram.org/bot$token/getUpdates?offset=$offset&timeout=0&allowed_updates=%5B%22message%22%2C%22callback_query%22%5D"
    $response = Invoke-RestMethod -Uri $url -Method Get -TimeoutSec 8
    foreach ($update in $response.result) {
      $nextOffset = [long]$update.update_id + 1
      $message = $update.message
      $callback = $update.callback_query
      $pairedChat = if (Test-Path -LiteralPath $chatFile) { (Get-Content -LiteralPath $chatFile -Raw).Trim() } else { '' }
      $authorizedUser = if (Test-Path -LiteralPath $ownerFile) { (Get-Content -LiteralPath $ownerFile -Raw).Trim() } else { '' }
      $categories = @(Read-Categories)
      if ($callback) {
        $callbackChat = [string]$callback.message.chat.id
        $callbackUser = [string]$callback.from.id
        if ($callbackChat -eq $pairedChat -and $callbackUser -eq $authorizedUser -and $callback.data -match '^choose:(tg-\d+):(\d+)$') {
          $expenseId = $Matches[1]
          $categoryIndex = [int]$Matches[2]
          $pending = @(Read-Pending)
          $pendingExpense = $pending | Where-Object { $_.id -eq $expenseId } | Select-Object -First 1
          $offeredCategories = @($pendingExpense.categoryNames)
          if ($pendingExpense -and $pendingExpense.status -eq 'pending' -and $categoryIndex -ge 0 -and $categoryIndex -lt $offeredCategories.Count) {
            $categoryName = [string]$offeredCategories[$categoryIndex]
            if (!($categories | Where-Object { [string]$_.name -ceq $categoryName })) {
              Answer-TelegramCallback $token ([string]$callback.id) 'Essa categoria foi removida do app. Envie a despesa novamente.'
            } else {
              $expense = [pscustomobject]@{ id = $expenseId; description = [string]$pendingExpense.description; value = [double]$pendingExpense.value; category = $categoryName; date = [string]$pendingExpense.date }
              $queue = @(Read-Queue)
              if (!($queue | Where-Object { [string]$_.id -eq $expenseId })) { $queue += $expense; Write-LocalJson $queueFile $queue }
              $pendingExpense.status = 'complete'
              $pendingExpense.category = $categoryName
              Write-LocalJson $pendingFile $pending
              Answer-TelegramCallback $token ([string]$callback.id) 'Gasto lançado.'
              Edit-TelegramCallbackMessage $token $callback "✅ Lançado: $($expense.description), R$ $($expense.value.ToString('N2', [Globalization.CultureInfo]::GetCultureInfo('pt-BR'))) · $categoryName."
            }
          } elseif ($pendingExpense -and $pendingExpense.status -eq 'complete') {
            Answer-TelegramCallback $token ([string]$callback.id) 'Este gasto já foi lançado.'
          } else { Answer-TelegramCallback $token ([string]$callback.id) 'Esta opção não está mais disponível.' }
        } else { Answer-TelegramCallback $token ([string]$callback.id) 'Ação não autorizada.' }
      } elseif ($message -and $message.chat.type -in @('group', 'supergroup')) {
        $chatId = [string]$message.chat.id
        $senderId = [string]$message.from.id
        $text = [string]$message.text
        if (!$pairedChat -and $text -match '^/start(?:@[A-Za-z0-9_]+)?\s+(\S+)(?:\s|$)') {
          $providedCode = $Matches[1]
          $expectedCode = (Get-Content -LiteralPath $pairingCodeFile -Raw).Trim()
          if ($providedCode -eq $expectedCode) {
            [IO.File]::WriteAllText($chatFile, $chatId, [Text.UTF8Encoding]::new($false))
            [IO.File]::WriteAllText($ownerFile, $senderId, [Text.UTF8Encoding]::new($false))
            Send-TelegramText $token $chatId "Grupo conectado a este computador. Somente a pessoa que pareou poderá lançar gastos. Envie uma mensagem com valor e descrição."
          }
        } elseif ($chatId -eq $pairedChat -and $senderId -eq $authorizedUser -and $text) {
          if ($text -match '^/start(?:@[A-Za-z0-9_]+)?(?:\s|$)') {
            Send-TelegramText $token $chatId 'O grupo já está conectado. Envie valor e descrição do gasto.'
          } elseif ($message.voice -or $message.audio) {
            Send-TelegramText $token $chatId 'Ainda não consigo transcrever áudio localmente. Envie o gasto por texto, por exemplo: 45,90 almoço.'
          } else {
            $expense = Get-ExpenseFromText $text ([long]$update.update_id) ([long]$message.date) $categories
            if ($expense) {
              $queue = @(Read-Queue)
              $existing = $queue | Where-Object { [string]$_.id -eq [string]$expense.id } | Select-Object -First 1
              $pending = @(Read-Pending)
              $existingPending = $pending | Where-Object { [string]$_.id -eq [string]$expense.id } | Select-Object -First 1
              if ($expense.category) {
                if (!$existing) {
                  $queue += $expense
                  Write-LocalJson $queueFile $queue
                }
                if (!$existing -and (!$existingPending -or $existingPending.status -ne 'complete')) {
                  Send-TelegramText $token $chatId "✅ Lançado: $($expense.description), R$ $($expense.value.ToString('N2', [Globalization.CultureInfo]::GetCultureInfo('pt-BR'))) · $($expense.category)."
                }
              } elseif ($categories.Count -eq 0) {
                Send-TelegramText $token $chatId 'Não há categorias sincronizadas. Abra o app e conecte o Telegram antes de enviar gastos.'
              } elseif (!$existing -and !$existingPending) {
                $pending += [pscustomobject]@{ id = $expense.id; description = $expense.description; value = $expense.value; date = $expense.date; status = 'pending'; category = ''; categoryNames = @($categories | ForEach-Object { [string]$_.name }) }
                Write-LocalJson $pendingFile $pending
                Send-TelegramCategoryPrompt $token $chatId $expense $categories
              } elseif ($existingPending -and $existingPending.status -eq 'pending') {
                Send-TelegramText $token $chatId 'Este gasto já está aguardando uma categoria nos botões acima.'
              }
            } else {
              Send-TelegramText $token $chatId 'Não identifiquei o valor. Envie, por exemplo: 45,90 almoço.'
            }
          }
        }
      }
      [IO.File]::WriteAllText($offsetFile, [string]$nextOffset, [Text.UTF8Encoding]::new($false))
      $offset = $nextOffset
    }
  } catch { }
}

function Send-HttpResponse($Stream, [int]$Status, [string]$Body, [string]$ContentType = 'application/json; charset=utf-8') {
  $bytes = [Text.Encoding]::UTF8.GetBytes($Body)
  $reason = if ($Status -eq 200) { 'OK' } elseif ($Status -eq 204) { 'No Content' } elseif ($Status -eq 400) { 'Bad Request' } elseif ($Status -eq 403) { 'Forbidden' } else { 'Not Found' }
  $headers = "HTTP/1.1 $Status $reason`r`nContent-Type: $ContentType`r`nContent-Length: $($bytes.Length)`r`nAccess-Control-Allow-Origin: null`r`nVary: Origin`r`nAccess-Control-Allow-Methods: GET, POST, OPTIONS`r`nAccess-Control-Allow-Headers: Content-Type`r`nConnection: close`r`n`r`n"
  $head = [Text.Encoding]::ASCII.GetBytes($headers)
  $Stream.Write($head, 0, $head.Length)
  if ($bytes.Length) { $Stream.Write($bytes, 0, $bytes.Length) }
}

function Handle-LocalRequest($Client) {
  $stream = $Client.GetStream()
  $stream.ReadTimeout = 3000
  $memory = [IO.MemoryStream]::new()
  $chunk = New-Object byte[] 4096
  $headerEnd = -1
  $contentLength = 0
  try {
    while ($memory.Length -lt 1048576) {
      $read = $stream.Read($chunk, 0, $chunk.Length)
      if ($read -le 0) { break }
      $memory.Write($chunk, 0, $read)
      $all = $memory.ToArray()
      if ($headerEnd -lt 0) {
        for ($i = 0; $i -le $all.Length - 4; $i++) {
          if ($all[$i] -eq 13 -and $all[$i + 1] -eq 10 -and $all[$i + 2] -eq 13 -and $all[$i + 3] -eq 10) { $headerEnd = $i + 4; break }
        }
        if ($headerEnd -ge 0) {
          $headerText = [Text.Encoding]::ASCII.GetString($all, 0, $headerEnd)
          if ($headerText -match '(?im)^Content-Length:\s*(\d+)') { $contentLength = [int]$Matches[1] }
        }
      }
      if ($headerEnd -ge 0 -and $memory.Length -ge ($headerEnd + $contentLength)) { break }
    }
    $all = $memory.ToArray()
    if ($headerEnd -lt 0) { Send-HttpResponse $stream 400 '{"error":"bad request"}'; return }
    $headerText = [Text.Encoding]::ASCII.GetString($all, 0, $headerEnd)
    $firstLine = ($headerText -split "`r`n")[0] -split ' '
    $method = $firstLine[0]
    $path = $firstLine[1]
    $origin = ''
    if ($headerText -match '(?im)^Origin:\s*(.+)') { $origin = $Matches[1].Trim() }
    if ($origin -and $origin -ne 'null' -and $origin -notmatch '^https?://(localhost|127\.0\.0\.1)(:\d+)?$') { Send-HttpResponse $stream 403 '{"error":"origin not allowed"}'; return }
    if ($method -eq 'OPTIONS') { Send-HttpResponse $stream 204 ''; return }
    if ($method -eq 'GET' -and $path -eq '/api/health') {
      $configured = Test-Path -LiteralPath $tokenFile
      $paired = Test-Path -LiteralPath $chatFile
      $pairingCode = (Get-Content -LiteralPath $pairingCodeFile -Raw).Trim()
      Send-HttpResponse $stream 200 (ConvertTo-Json -Compress @{ ok = $true; configured = $configured; paired = $paired; pairingCode = $pairingCode })
      return
    }
    if ($method -eq 'GET' -and $path -eq '/api/incoming') { Send-HttpResponse $stream 200 (ConvertTo-Json -InputObject @(Read-Queue) -Depth 8 -Compress); return }
    if ($method -eq 'POST' -and $path -eq '/api/config') {
      $body = [Text.Encoding]::UTF8.GetString($all, $headerEnd, [Math]::Min($contentLength, $all.Length - $headerEnd)) | ConvertFrom-Json
      $token = ([string]$body.token).Trim()
      if ($token -notmatch '^\d{8,12}:[A-Za-z0-9_-]{30,}$') { Send-HttpResponse $stream 400 '{"error":"invalid token"}'; return }
      [IO.File]::WriteAllText($tokenFile, $token, [Text.UTF8Encoding]::new($false))
      Send-HttpResponse $stream 200 '{"ok":true}'
      return
    }
    if ($method -eq 'POST' -and $path -eq '/api/categories') {
      $body = [Text.Encoding]::UTF8.GetString($all, $headerEnd, [Math]::Min($contentLength, $all.Length - $headerEnd)) | ConvertFrom-Json
      $categories = @($body.categories | ForEach-Object {
        $name = ([string]$_.name).Trim()
        if ($name.Length -gt 0 -and $name.Length -le 40) { [pscustomobject]@{ name = $name; limit = [double]$_.limit } }
      } | Sort-Object { $_.name.ToLowerInvariant() } -Unique)
      Write-LocalJson $categoriesFile $categories
      Send-HttpResponse $stream 200 '{"ok":true}'
      return
    }
    if ($method -eq 'POST' -and $path -eq '/api/ack') {
      $body = [Text.Encoding]::UTF8.GetString($all, $headerEnd, [Math]::Min($contentLength, $all.Length - $headerEnd)) | ConvertFrom-Json
      $ids = @($body.ids | ForEach-Object { [string]$_ })
      $queue = @(Read-Queue | Where-Object { $ids -notcontains [string]$_.id })
      Write-LocalJson $queueFile $queue
      Send-HttpResponse $stream 200 '{"ok":true}'
      return
    }
    Send-HttpResponse $stream 404 '{"error":"not found"}'
  } catch {
    try { Send-HttpResponse $stream 400 '{"error":"request failed"}' } catch { }
  } finally {
    $memory.Dispose()
    $stream.Dispose()
    $Client.Dispose()
  }
}

try {
  while ($true) {
    if ($listener.Pending()) {
      $client = $listener.AcceptTcpClient()
      Handle-LocalRequest $client
    }
    if ([DateTime]::UtcNow -ge $nextTelegramPoll) {
      Process-TelegramUpdates
      $nextTelegramPoll = [DateTime]::UtcNow.AddSeconds(1)
    }
    Start-Sleep -Milliseconds 100
  }
} finally {
  $listener.Stop()
}
