# WIC bridge for local BMP, ICO and HEIC. The caller owns both temporary files.
$ErrorActionPreference = 'Stop'
try {
  Add-Type -AssemblyName PresentationCore, WindowsBase
  $inputFile = [IO.File]::OpenRead($env:TOOLONE_IMG)
  try {
    $bitmap = [Windows.Media.Imaging.BitmapFrame]::Create($inputFile, 'DelayCreation,IgnoreColorProfile', 'None')
    $w = $bitmap.PixelWidth
    $h = $bitmap.PixelHeight
    if ([int64]$w * $h -gt 40000000) { [Console]::Out.Write('LIMIT'); exit 0 }
    $orientation = 1
    try { $orientation = [int]$bitmap.Metadata.GetQuery('System.Photo.Orientation') } catch {}
    $group = New-Object Windows.Media.TransformGroup
    if ($orientation -in 2, 5, 7) { $group.Children.Add([Windows.Media.ScaleTransform]::new(-1,1)) }
    if ($orientation -eq 4) { $group.Children.Add([Windows.Media.ScaleTransform]::new(1,-1)) }
    $angle = switch ($orientation) { 3 {180} 5 {270} 6 {90} 7 {90} 8 {270} default {0} }
    if ($angle) { $group.Children.Add([Windows.Media.RotateTransform]::new($angle)) }
    if ($group.Children.Count) { $bitmap = [Windows.Media.Imaging.TransformedBitmap]::new($bitmap, $group) }
    $encoder = New-Object Windows.Media.Imaging.PngBitmapEncoder
    $encoder.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($bitmap, $null, $null, $null))
    $outputFile = [IO.File]::Open($env:TOOLONE_PNG, 'CreateNew', 'Write')
    try { $encoder.Save($outputFile) } finally { $outputFile.Dispose() }
    [Console]::Out.Write("$w $h")
  } finally { $inputFile.Dispose() }
} catch { [Console]::Out.Write('INVALID') }
