$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$RepoRoot = Split-Path -Parent $PSScriptRoot
$AssetDir = Join-Path $RepoRoot 'winapp\ClaudeBridge\Assets'
$PublicDir = Join-Path $RepoRoot 'server\public'
New-Item -ItemType Directory -Force -Path $AssetDir, $PublicDir | Out-Null

function New-RoundedRectPath([float]$x, [float]$y, [float]$w, [float]$h, [float]$r) {
  $path = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = $r * 2.0
  if ($d -le 0.5) {
    $path.AddRectangle([System.Drawing.RectangleF]::new($x, $y, $w, $h))
    return $path
  }
  $path.AddArc($x, $y, $d, $d, 180, 90)
  $path.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
  $path.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
  $path.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
  $path.CloseFigure()
  return $path
}

function Render-ClaudeBridgeIconBitmap([int]$size) {
  $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  try {
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
    $g.Clear([System.Drawing.Color]::Transparent)

    $s = [float]$size
    $pad = [Math]::Max(1.0, $s * 0.05)
    $boxW = $s - 2.0 * $pad
    $rad = [Math]::Max(2.5, $boxW * 0.23)

    # 1) Obsidian rounded square (#161F31 → #090C13)
    $bgPath = New-RoundedRectPath $pad $pad $boxW $boxW $rad
    try {
      $bgBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
        [System.Drawing.PointF]::new($pad, $pad),
        [System.Drawing.PointF]::new($pad + $boxW, $pad + $boxW),
        [System.Drawing.Color]::FromArgb(255, 22, 31, 49),
        [System.Drawing.Color]::FromArgb(255, 9, 12, 19)
      )
      try { $g.FillPath($bgBrush, $bgPath) } finally { $bgBrush.Dispose() }

      if ($size -ge 24) {
        $prevClip = $g.Clip
        $g.SetClip($bgPath)
        try {
          $glowPath = New-Object System.Drawing.Drawing2D.GraphicsPath
          $gx = $s * 0.08
          $gy = $s * 0.10
          $gw = $s * 0.84
          $glowPath.AddEllipse($gx, $gy, $gw, $gw)
          $pgb = New-Object System.Drawing.Drawing2D.PathGradientBrush($glowPath)
          $pgb.CenterColor = [System.Drawing.Color]::FromArgb(58, 91, 157, 255)
          $pgb.SurroundColors = @([System.Drawing.Color]::FromArgb(0, 91, 157, 255))
          try { $g.FillPath($pgb, $glowPath) } finally {
            $pgb.Dispose()
            $glowPath.Dispose()
          }
        } finally {
          $g.Clip = $prevClip
        }
      }
    } finally { $bgPath.Dispose() }

    # 2) Electric-blue rim
    $rimW = [Math]::Max(1.0, $s * 0.018)
    $rOff = $pad + $rimW * 0.5
    $rW = $boxW - $rimW
    $rRad = [Math]::Max(2.0, $rad - $rimW * 0.5)
    $rimPath = New-RoundedRectPath $rOff $rOff $rW $rW $rRad
    try {
      $rimBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
        [System.Drawing.PointF]::new($rOff, $rOff),
        [System.Drawing.PointF]::new($rOff, $rOff + $rW),
        [System.Drawing.Color]::FromArgb(210, 132, 188, 255),
        [System.Drawing.Color]::FromArgb(110, 52, 118, 220)
      )
      try {
        $rimPen = New-Object System.Drawing.Pen($rimBrush, $rimW)
        try { $g.DrawPath($rimPen, $rimPath) } finally { $rimPen.Dispose() }
      } finally { $rimBrush.Dispose() }
    } finally { $rimPath.Dispose() }

    # 3) Dual-node Bridge Arch — centered, symmetric, sharp at 16px
    $archLeft = $s * 0.20
    $archRight = $s * 0.80
    $archTop = $s * 0.30
    $archBottom = $s * 0.70
    $stroke = [Math]::Max(2.2, $s * 0.11)
    $nodeR = [Math]::Max(2.0, $s * 0.085)

    $emblemBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
      [System.Drawing.PointF]::new($archLeft, $archTop),
      [System.Drawing.PointF]::new($archRight, $archBottom),
      [System.Drawing.Color]::FromArgb(255, 162, 206, 255),
      [System.Drawing.Color]::FromArgb(255, 58, 124, 226)
    )
    try {
      # Soft outer arch for presence at tiny sizes
      $outer = New-Object System.Drawing.Drawing2D.GraphicsPath
      $outer.AddArc($archLeft, $archTop, ($archRight - $archLeft), ($archBottom - $archTop) * 1.15, 200, 140)
      $outerPen = New-Object System.Drawing.Pen($emblemBrush, $stroke)
      $outerPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
      $outerPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
      $outerPen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
      try { $g.DrawPath($outerPen, $outer) } finally {
        $outerPen.Dispose()
        $outer.Dispose()
      }

      # Deck bar connecting the two piers
      $deckY = $archBottom - $s * 0.02
      $deckH = [Math]::Max(1.8, $s * 0.07)
      $deckPath = New-RoundedRectPath ($archLeft + $s * 0.02) ($deckY - $deckH * 0.5) ($archRight - $archLeft - $s * 0.04) $deckH ($deckH * 0.45)
      try { $g.FillPath($emblemBrush, $deckPath) } finally { $deckPath.Dispose() }

      # Dual nodes (piers / endpoints)
      $nodeBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(240, 140, 196, 255))
      try {
        $lx = $archLeft - $nodeR * 0.15
        $rx = $archRight - $nodeR * 1.85
        $ny = $deckY - $nodeR * 0.55
        $g.FillEllipse($nodeBrush, [float]$lx, [float]$ny, [float]($nodeR * 2), [float]($nodeR * 2))
        $g.FillEllipse($nodeBrush, [float]$rx, [float]$ny, [float]($nodeR * 2), [float]($nodeR * 2))
      } finally { $nodeBrush.Dispose() }
    } finally { $emblemBrush.Dispose() }

    # 4) Online green dot — inset with dark halo, never clips rim
    $dotD = [Math]::Max(3.0, $s * 0.145)
    $dotX = $s * 0.655
    $dotY = $s * 0.175
    $haloPad = [Math]::Max(0.9, $s * 0.032)
    $haloBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 13, 18, 29))
    $dotBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 107, 207, 142))
    try {
      $g.FillEllipse($haloBrush, [float]($dotX - $haloPad), [float]($dotY - $haloPad), [float]($dotD + 2.0 * $haloPad), [float]($dotD + 2.0 * $haloPad))
      $g.FillEllipse($dotBrush, [float]$dotX, [float]$dotY, [float]$dotD, [float]$dotD)
    } finally {
      $haloBrush.Dispose()
      $dotBrush.Dispose()
    }
  } finally {
    $g.Dispose()
  }
  return $bmp
}

function Write-MultiSizeIco([string]$outPath, [int[]]$sizes) {
  $frames = @()
  foreach ($sz in $sizes) {
    $bmp = Render-ClaudeBridgeIconBitmap $sz
    $ms = New-Object System.IO.MemoryStream
    try {
      $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
      $frames += [pscustomobject]@{ Size = $sz; Bytes = $ms.ToArray() }
    } finally {
      $ms.Dispose()
      $bmp.Dispose()
    }
  }

  $fs = [System.IO.File]::Open($outPath, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write)
  $bw = New-Object System.IO.BinaryWriter($fs)
  try {
    $bw.Write([uint16]0)
    $bw.Write([uint16]1)
    $bw.Write([uint16]$frames.Count)
    $offset = 6 + 16 * $frames.Count
    foreach ($f in $frames) {
      $dim = if ($f.Size -ge 256) { [byte]0 } else { [byte]$f.Size }
      $bw.Write($dim)
      $bw.Write($dim)
      $bw.Write([byte]0)
      $bw.Write([byte]0)
      $bw.Write([uint16]1)
      $bw.Write([uint16]32)
      $bw.Write([uint32]$f.Bytes.Length)
      $bw.Write([uint32]$offset)
      $offset += $f.Bytes.Length
    }
    foreach ($f in $frames) { $bw.Write($f.Bytes) }
  } finally {
    $bw.Dispose()
    $fs.Dispose()
  }
}

$sizes = @(16, 20, 24, 32, 48, 64, 128, 256)
$icoApp = Join-Path $AssetDir 'claudebridge.ico'
$icoWeb = Join-Path $PublicDir 'favicon.ico'
$png256 = Join-Path $AssetDir 'claudebridge-icon-256.png'
$svgWeb = Join-Path $PublicDir 'claudebridge-icon.svg'

Write-MultiSizeIco $icoApp $sizes
Copy-Item -LiteralPath $icoApp -Destination $icoWeb -Force

$bmp256 = Render-ClaudeBridgeIconBitmap 256
try {
  $bmp256.Save($png256, [System.Drawing.Imaging.ImageFormat]::Png)
} finally {
  $bmp256.Dispose()
}

$svgContent = @'
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" fill="none">
  <defs>
    <linearGradient id="cbBg" x1="13" y1="13" x2="243" y2="243" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#161F31"/>
      <stop offset="100%" stop-color="#090C13"/>
    </linearGradient>
    <radialGradient id="cbGlow" cx="50%" cy="48%" r="42%">
      <stop offset="0%" stop-color="#5B9DFF" stop-opacity="0.24"/>
      <stop offset="100%" stop-color="#5B9DFF" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="cbRim" x1="13" y1="13" x2="13" y2="243" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#84BCFF" stop-opacity="0.82"/>
      <stop offset="100%" stop-color="#3476DC" stop-opacity="0.42"/>
    </linearGradient>
    <linearGradient id="cbArch" x1="52" y1="76" x2="204" y2="178" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#A2CEFF"/>
      <stop offset="100%" stop-color="#3A7CE2"/>
    </linearGradient>
  </defs>
  <rect x="13" y="13" width="230" height="230" rx="52" fill="url(#cbBg)"/>
  <circle cx="128" cy="124" r="104" fill="url(#cbGlow)"/>
  <rect x="15" y="15" width="226" height="226" rx="50" stroke="url(#cbRim)" stroke-width="4.5"/>
  <path d="M52 168 C52 96 204 96 204 168" stroke="url(#cbArch)" stroke-width="28" stroke-linecap="round" fill="none"/>
  <rect x="56" y="162" width="144" height="18" rx="9" fill="url(#cbArch)"/>
  <circle cx="58" cy="170" r="18" fill="#8CC4FF"/>
  <circle cx="198" cy="170" r="18" fill="#8CC4FF"/>
  <circle cx="186" cy="58" r="26" fill="#0D121D"/>
  <circle cx="186" cy="58" r="18.5" fill="#6BCF8E"/>
</svg>
'@
[System.IO.File]::WriteAllText($svgWeb, $svgContent, [System.Text.UTF8Encoding]::new($false))

# Remove legacy brand assets
foreach ($legacy in @(
  (Join-Path $AssetDir 'takt.ico'),
  (Join-Path $AssetDir 'takt-icon-256.png'),
  (Join-Path $PublicDir 'takt-icon.svg')
)) {
  if (Test-Path -LiteralPath $legacy) { Remove-Item -LiteralPath $legacy -Force }
}

Write-Host "GENERATED_CLAUDEBRIDGE_ICONS_OK"
Write-Host "  ico: $icoApp"
Write-Host "  png: $png256"
Write-Host "  favicon: $icoWeb"
Write-Host "  svg: $svgWeb"
