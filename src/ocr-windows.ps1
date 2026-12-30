param(
    [Parameter(Mandatory = $true)][string]$ImagePath,
    [string]$LanguageTag = 'zh-Hans',
    [int]$CropX = -1,
    [int]$CropY = -1,
    [int]$CropW = 0,
    [int]$CropH = 0
)
# Windows PowerShell 5.1 WinRT OCR helper for desk-pilot (read-only).
# Outputs one JSON line: {ok, language, image_width, image_height, lines:[{text,x,y,w,h}]}.
$ErrorActionPreference = 'Stop'
try {
    [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    Add-Type -AssemblyName System.Drawing
    $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
    $null = [Windows.Globalization.Language, Windows.Foundation, ContentType = WindowsRuntime]
    $null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
    $null = [Windows.Storage.Streams.IRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]
    $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime]

    $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
    })[0]
    function Await($WinRtTask, $ResultType) {
        $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
        $netTask = $asTask.Invoke($null, @($WinRtTask))
        $netTask.Wait(-1) | Out-Null
        $netTask.Result
    }

    $available = @([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages | ForEach-Object { $_.LanguageTag })
    $engine = $null
    foreach ($tag in @($LanguageTag, 'zh-Hans', 'zh-Hans-CN', 'en-US')) {
        if ([string]::IsNullOrWhiteSpace($tag)) { continue }
        try {
            $lang = New-Object Windows.Globalization.Language($tag)
            $candidate = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
            if ($null -ne $candidate) { $engine = $candidate; break }
        } catch { }
    }
    if ($null -eq $engine) {
        try { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() } catch { $engine = $null }
    }
    if ($null -eq $engine) {
        @{ ok = $false; error_code = 'ocr_language_unavailable'; available_languages = $available; message = 'No Windows OCR recognizer language is available.' } | ConvertTo-Json -Compress
        exit 2
    }

    $sourcePath = (Resolve-Path -LiteralPath $ImagePath).Path
    $ocrPath = $sourcePath
    $tmpPath = $null
    if ($CropW -gt 0 -or $CropH -gt 0 -or $CropX -ge 0 -or $CropY -ge 0) {
        $bmp = [System.Drawing.Bitmap]::FromFile($sourcePath)
        try {
            $cx = if ($CropX -lt 0) { 0 } else { $CropX }
            $cy = if ($CropY -lt 0) { 0 } else { $CropY }
            $cw = if ($CropW -gt 0) { $CropW } else { $bmp.Width - $cx }
            $ch = if ($CropH -gt 0) { $CropH } else { $bmp.Height - $cy }
            if ($cx -lt 0 -or $cy -lt 0 -or $cw -le 0 -or $ch -le 0 -or ($cx + $cw) -gt $bmp.Width -or ($cy + $ch) -gt $bmp.Height) {
                throw "invalid_crop: region ($cx,$cy,${cw}x$ch) outside image $($bmp.Width)x$($bmp.Height)"
            }
            $rect = New-Object System.Drawing.Rectangle($cx, $cy, $cw, $ch)
            $crop = $bmp.Clone($rect, $bmp.PixelFormat)
            try {
                $tmpPath = Join-Path $env:TEMP ('desk-pilot-ocr-' + [guid]::NewGuid().ToString('N') + '.png')
                $crop.Save($tmpPath, [System.Drawing.Imaging.ImageFormat]::Png)
                $ocrPath = $tmpPath
            } finally { $crop.Dispose() }
        } finally { $bmp.Dispose() }
    }

    try {
        $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($ocrPath)) ([Windows.Storage.StorageFile])
        $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
        try {
            $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
            $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
            try {
                $result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
            } finally { if ($bitmap) { $bitmap.Dispose() } }
        } finally { if ($stream) { $stream.Dispose() } }
    } finally {
        if ($tmpPath -and (Test-Path -LiteralPath $tmpPath)) { Remove-Item -LiteralPath $tmpPath -Force -ErrorAction SilentlyContinue }
    }

    $lines = @()
    foreach ($line in @($result.Lines)) {
        $minX = [double]::MaxValue; $minY = [double]::MaxValue; $maxX = 0.0; $maxY = 0.0
        foreach ($word in @($line.Words)) {
            $r = $word.BoundingRect
            if ($r.X -lt $minX) { $minX = [double]$r.X }
            if ($r.Y -lt $minY) { $minY = [double]$r.Y }
            if (($r.X + $r.Width) -gt $maxX) { $maxX = [double]$r.X + [double]$r.Width }
            if (($r.Y + $r.Height) -gt $maxY) { $maxY = [double]$r.Y + [double]$r.Height }
        }
        if ($minX -eq [double]::MaxValue) { $minX = 0.0; $minY = 0.0; $maxX = 0.0; $maxY = 0.0 }
        $text = [string]$line.Text
        if ([string]::IsNullOrWhiteSpace($text)) { $text = (($line.Words | ForEach-Object { $_.Text }) -join ' ') }
        $lines += [pscustomobject]@{
            text = $text
            x = [math]::Round($minX, 2)
            y = [math]::Round($minY, 2)
            w = [math]::Round([math]::Max(0.0, $maxX - $minX), 2)
            h = [math]::Round([math]::Max(0.0, $maxY - $minY), 2)
        }
    }
    $payload = @{
        ok = $true
        language = [string]$engine.RecognizerLanguage.LanguageTag
        available_languages = $available
        image_width = [int]$decoder.PixelWidth
        image_height = [int]$decoder.PixelHeight
        line_count = $lines.Count
        lines = $lines
    }
    $payload | ConvertTo-Json -Compress -Depth 6
} catch {
    @{ ok = $false; error_code = 'ocr_failed'; message = [string]$_.Exception.Message } | ConvertTo-Json -Compress -Depth 3
    exit 1
}