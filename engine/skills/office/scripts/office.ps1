<#
  Puente con el Office instalado (COM), para lo que las librerías de Python no pueden: recalcular
  fórmulas, actualizar índices y campos de Word, exportar a PDF y convertir formatos viejos.

  Uso:  powershell -NoProfile -ExecutionPolicy Bypass -File office.ps1 -Op <pdf|recalc|fields|convert|sweep> -In <archivo> [-Out <archivo>]
  Imprime UNA línea JSON. Código de salida 0 = ok.

  Reglas (lo que no debe pasar nunca):
  - Excel y Word se abren en una instancia PROPIA, invisible, que se cierra siempre (finally) y, si no
    responde, se mata. PowerPoint solo admite una instancia: si ya la tienes abierta se usa la tuya y
    solo se cierra el archivo que abrimos (nunca tu PowerPoint).
  - Macros desactivadas a la fuerza (AutomationSecurity = 3), sin alertas, sin actualizar vínculos.
  - Cada instancia propia deja un «contrato» en ~/.pilas/tools/office-com/: si este proceso muere a la
    mitad (Pilas cerrada de golpe, tiempo agotado), la siguiente llamada mata la instancia huérfana.
#>
param(
  [Parameter(Mandatory = $true)][ValidateSet('pdf', 'recalc', 'fields', 'convert', 'inspect', 'sweep')][string]$Op,
  [string]$In,
  [string]$Out
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$leaseDir = Join-Path $env:USERPROFILE '.pilas\tools\office-com'
New-Item -ItemType Directory -Force -Path $leaseDir | Out-Null

function Say($obj) { $obj | ConvertTo-Json -Compress -Depth 5 | Write-Output }

# Mata las instancias que dejó un proceso que ya no existe (mismo PID y misma hora de inicio).
function Sweep {
  $killed = 0
  foreach ($f in Get-ChildItem -Path $leaseDir -Filter '*.json' -ErrorAction SilentlyContinue) {
    try { $l = Get-Content $f.FullName -Raw | ConvertFrom-Json } catch { Remove-Item $f.FullName -Force; continue }
    $owner = Get-Process -Id $l.owner -ErrorAction SilentlyContinue
    if ($owner -and $owner.StartTime.ToFileTimeUtc() -eq [int64]$l.ownerStart) { continue }
    $p = Get-Process -Id $l.office -ErrorAction SilentlyContinue
    if ($p -and $p.StartTime.ToFileTimeUtc() -eq [int64]$l.officeStart) { Stop-Process -Id $l.office -Force -ErrorAction SilentlyContinue; $killed++ }
    Remove-Item $f.FullName -Force -ErrorAction SilentlyContinue
  }
  return $killed
}

$swept = Sweep
if ($Op -eq 'sweep') { Say @{ ok = $true; swept = $swept }; exit 0 }

if (-not $In) { Say @{ ok = $false; error = 'falta -In' }; exit 1 }
$In = (Resolve-Path -LiteralPath $In).Path
if ($Out) { $Out = [System.IO.Path]::GetFullPath($Out) }
$ext = [System.IO.Path]::GetExtension($In).ToLowerInvariant()
$kind = switch -Regex ($ext) {
  '^\.(xlsx|xlsm|xls|csv)$' { 'excel' }
  '^\.(docx|docm|doc|rtf|odt)$' { 'word' }
  '^\.(pptx|pptm|ppt|odp)$' { 'powerpoint' }
  default { $null }
}
if (-not $kind) { Say @{ ok = $false; error = "formato no soportado: $ext" }; exit 1 }

$procName = @{ excel = 'EXCEL'; word = 'WINWORD'; powerpoint = 'POWERPNT' }[$kind]
$progId = @{ excel = 'Excel.Application'; word = 'Word.Application'; powerpoint = 'PowerPoint.Application' }[$kind]

$me = Get-Process -Id $PID
$before = @(Get-Process -Name $procName -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })
$attached = ($kind -eq 'powerpoint' -and $before.Count -gt 0)
$app = $null; $doc = $null; $lease = $null; $officePid = $null

try {
  $app = New-Object -ComObject $progId
  if (-not $attached) {
    # La instancia nueva: el proceso que no estaba antes.
    for ($i = 0; $i -lt 30 -and -not $officePid; $i++) {
      $new = @(Get-Process -Name $procName -ErrorAction SilentlyContinue | Where-Object { $before -notcontains $_.Id })
      if ($new.Count -gt 0) { $officePid = ($new | Sort-Object StartTime -Descending | Select-Object -First 1).Id } else { Start-Sleep -Milliseconds 100 }
    }
    if ($officePid) {
      $officeProc = Get-Process -Id $officePid
      $lease = Join-Path $leaseDir "$officePid.json"
      @{ owner = $PID; ownerStart = $me.StartTime.ToFileTimeUtc(); office = $officePid; officeStart = $officeProc.StartTime.ToFileTimeUtc(); app = $kind; file = $In } |
        ConvertTo-Json -Compress | Set-Content -Path $lease -Encoding UTF8
    }
  }
  try { $app.AutomationSecurity = 3 } catch {}
  try { $app.DisplayAlerts = 0 } catch {}

  $result = @{ ok = $true; op = $Op; input = $In }
  switch ($kind) {
    'excel' {
      $app.Visible = $false; $app.ScreenUpdating = $false; $app.EnableEvents = $false; $app.AskToUpdateLinks = $false
      $readOnly = ($Op -eq 'pdf')
      $doc = $app.Workbooks.Open($In, 0, $readOnly)
      if ($Op -eq 'recalc') {
        $app.CalculateFull()
        if ($Out) { $doc.SaveAs($Out, 51) } else { $doc.Save() }
        $result.output = $(if ($Out) { $Out } else { $In })
      } elseif ($Op -eq 'pdf') {
        if (-not $Out) { $Out = [System.IO.Path]::ChangeExtension($In, '.pdf') }
        # Para verla (no se guarda: el libro está abierto solo para leer): cada hoja a lo ancho de una
        # página, horizontal; si no, una gráfica junto a la tabla sale partida en dos páginas.
        try { $app.PrintCommunication = $false } catch {}
        foreach ($ws in $doc.Worksheets) {
          try { $ps = $ws.PageSetup; $ps.Orientation = 2; $ps.Zoom = $false; $ps.FitToPagesWide = 1; $ps.FitToPagesTall = $false } catch {}
        }
        try { $app.PrintCommunication = $true } catch {}
        $doc.ExportAsFixedFormat(0, $Out)
        $result.output = $Out
      } elseif ($Op -eq 'convert') {
        if (-not $Out) { $Out = [System.IO.Path]::ChangeExtension($In, '.xlsx') }
        $doc.SaveAs($Out, 51); $result.output = $Out
      } else { throw "la operación $Op no aplica a Excel" }
    }
    'word' {
      $app.Visible = $false
      $readOnly = ($Op -eq 'pdf')
      # Open(FileName, ConfirmConversions, ReadOnly, AddToRecentFiles, ..., Visible = 14.º)
      $m = [Type]::Missing
      $doc = $app.Documents.Open($In, $false, $readOnly, $false, $m, $m, $m, $m, $m, $m, $m, $false)
      if ($Op -eq 'fields') {
        $n = $doc.Fields.Update()
        $tocs = 0
        foreach ($t in $doc.TablesOfContents) { $t.Update(); $tocs++ }
        if ($Out) { $doc.SaveAs2($Out, 16) } else { $doc.Save() }
        $result.output = $(if ($Out) { $Out } else { $In }); $result.tables_of_contents = $tocs; $result.fields = $doc.Fields.Count; $result.field_errors = $n
        $result.pages = $doc.ComputeStatistics(2)
      } elseif ($Op -eq 'pdf') {
        if (-not $Out) { $Out = [System.IO.Path]::ChangeExtension($In, '.pdf') }
        $doc.ExportAsFixedFormat($Out, 17)
        $result.output = $Out; $result.pages = $doc.ComputeStatistics(2)
      } elseif ($Op -eq 'convert') {
        if (-not $Out) { $Out = [System.IO.Path]::ChangeExtension($In, '.docx') }
        $doc.SaveAs2($Out, 16); $result.output = $Out
      } else { throw "la operación $Op no aplica a Word" }
    }
    'powerpoint' {
      # Open(FileName, ReadOnly, Untitled, WithWindow): sin ventana.
      $doc = $app.Presentations.Open($In, -1, 0, 0)
      if ($Op -eq 'inspect') {
        # El motor de PowerPoint mide dónde quedó el texto de verdad (BoundTop/BoundHeight).
        $sw = $doc.PageSetup.SlideWidth; $sh = $doc.PageSetup.SlideHeight
        $issues = New-Object System.Collections.ArrayList
        foreach ($slide in $doc.Slides) {
          $boxes = @()
          foreach ($s in $slide.Shapes) {
            $label = $s.Name
            if ($s.Left -lt -2 -or $s.Top -lt -2 -or ($s.Left + $s.Width) -gt ($sw + 2) -or ($s.Top + $s.Height) -gt ($sh + 2)) {
              if (-not ($s.Width -ge $sw -and $s.Height -ge $sh)) { [void]$issues.Add(@{ slide = $slide.SlideIndex; kind = 'off_slide'; shape = $label; detail = 'sale de la diapositiva' }) }
            }
            if (-not $s.HasTextFrame) { continue }
            $tf = $s.TextFrame2
            if (-not $tf.HasText) { continue }
            $tr = $tf.TextRange
            $text = ($tr.Text -replace '\s+', ' ').Trim()
            if ($text.Length -gt 40) { $text = $text.Substring(0, 40) + '…' }
            $bl = $tr.BoundLeft; $bt = $tr.BoundTop; $bw = $tr.BoundWidth; $bh = $tr.BoundHeight
            if (($bt + $bh) -gt ($s.Top + $s.Height + 3) -or $bt -lt ($s.Top - 3)) {
              [void]$issues.Add(@{ slide = $slide.SlideIndex; kind = 'overflow'; shape = $label; text = $text; detail = ('el texto mide {0:N0} pt de alto y la caja {1:N0} pt' -f $bh, $s.Height) })
            }
            if (($bt + $bh) -gt ($sh + 2) -or ($bl + $bw) -gt ($sw + 2)) {
              [void]$issues.Add(@{ slide = $slide.SlideIndex; kind = 'off_slide'; shape = $label; text = $text; detail = 'el texto sale de la diapositiva' })
            }
            $boxes += , @{ name = $label; text = $text; l = $bl; t = $bt; r = $bl + $bw; b = $bt + $bh }
          }
          for ($i = 0; $i -lt $boxes.Count; $i++) {
            for ($j = $i + 1; $j -lt $boxes.Count; $j++) {
              $a = $boxes[$i]; $c = $boxes[$j]
              $w = [Math]::Min($a.r, $c.r) - [Math]::Max($a.l, $c.l)
              $h = [Math]::Min($a.b, $c.b) - [Math]::Max($a.t, $c.t)
              if ($w -gt 4 -and $h -gt 4) {
                [void]$issues.Add(@{ slide = $slide.SlideIndex; kind = 'overlap'; shapes = @($a.name, $c.name); text = @($a.text, $c.text); detail = ('textos encimados {0:N0}×{1:N0} pt' -f $w, $h) })
              }
            }
          }
        }
        $result.slides = $doc.Slides.Count; $result.slide_size_pt = @($sw, $sh); $result.issues = @($issues)
      } elseif ($Op -eq 'pdf') {
        if (-not $Out) { $Out = [System.IO.Path]::ChangeExtension($In, '.pdf') }
        $doc.SaveAs($Out, 32)
        $result.output = $Out; $result.slides = $doc.Slides.Count
      } elseif ($Op -eq 'convert') {
        if (-not $Out) { $Out = [System.IO.Path]::ChangeExtension($In, '.pptx') }
        $doc.SaveAs($Out, 24); $result.output = $Out
      } else { throw "la operación $Op no aplica a PowerPoint" }
    }
  }
  Say $result
  $code = 0
} catch {
  $msg = $_.Exception.Message
  if ($msg -match '0x800A03EC|0x800A175D|bloquead|locked|en uso|in use|read-only|solo lectura') { $msg = "$msg (¿está abierto en Office? ciérralo y vuelve a intentar)" }
  Say @{ ok = $false; op = $Op; input = $In; error = $msg }
  $code = 1
} finally {
  if ($doc) { try { $doc.Close($false) } catch { try { $doc.Close() } catch {} } }
  # Si mientras tanto abriste un archivo tuyo y cayó en esta instancia, no se cierra ni se mata.
  $mine = -not $attached
  if ($app -and $mine) {
    try {
      $left = switch ($kind) { 'excel' { $app.Workbooks.Count } 'word' { $app.Documents.Count } 'powerpoint' { $app.Presentations.Count } }
      if ($left -gt 0) { $mine = $false }
    } catch {}
  }
  if ($app -and $mine) { try { $app.Quit() } catch {} }
  foreach ($o in @($doc, $app)) { if ($o) { try { [void][System.Runtime.InteropServices.Marshal]::FinalReleaseComObject($o) } catch {} } }
  $doc = $null; $app = $null
  [GC]::Collect(); [GC]::WaitForPendingFinalizers()
  if ($officePid -and $mine) {
    # Si Quit no la cerró en 5 s, se mata: nunca queda un Excel/Word invisible corriendo.
    # (Solo con $mine: si tiene archivos tuyos, se queda.)
    $p = Get-Process -Id $officePid -ErrorAction SilentlyContinue
    if ($p -and -not $p.WaitForExit(5000)) { Stop-Process -Id $officePid -Force -ErrorAction SilentlyContinue }
  }
  if ($lease) { Remove-Item $lease -Force -ErrorAction SilentlyContinue }
}
exit $code
