param(
  [string]$InputVideo = "raw-assets/gemini_generated_video (1).mp4",
  [string]$OutDir = "public/assets"
)

$ErrorActionPreference = "Stop"

if (-not (Get-Command ffmpeg -ErrorAction SilentlyContinue)) {
  Write-Error "ffmpeg not found on PATH. Install ffmpeg (e.g., winget install Gyan.FFmpeg) and re-run."
  exit 1
}

if (-not (Test-Path $InputVideo)) {
  Write-Error "Raw video not found at '$InputVideo'. Place the raw MP4 there and re-run."
  exit 1
}

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

# Trim bottom-right watermark by cropping inward (92% width/height anchored near top-left)
$cropFilter = "crop=iw*0.92:ih*0.92:iw*0.02:ih*0.02,scale=960:540:flags=lanczos"

$clips = @(
  @{ Name = "rifel-reload.webm";   Prefix = "rifel";  Start = "0.0"; End = "2.8"; Speed = "1.6/2.8" },
  @{ Name = "smg-reload.webm";     Prefix = "smg";    Start = "3.1"; End = "6.1"; Speed = "1.2/3.0" },
  @{ Name = "sidearm-reload.webm"; Prefix = "pistol"; Start = "6.4"; End = "9.8"; Speed = "1.0/3.4" }
)

foreach ($clip in $clips) {
  $outWebm = Join-Path $OutDir $clip.Name
  $vf = "$cropFilter,setpts=($($clip.Speed))*PTS"

  Write-Host "Running: ffmpeg -y -ss $($clip.Start) -to $($clip.End) -i `"$InputVideo`" -an -r 30 -vf `"$vf`" -c:v libvpx-vp9 -b:v 0 -crf 32 `"$outWebm`""
  & ffmpeg -y -ss $clip.Start -to $clip.End -i $InputVideo -an -r 30 -vf $vf -c:v libvpx-vp9 -b:v 0 -crf 32 $outWebm
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path $outWebm)) {
    Write-Error "Failed to generate $outWebm"
    exit 1
  }

  # Optionally extract 3 fallback PNG frames if missing
  $f1 = Join-Path $OutDir "$($clip.Prefix)-reload1.png"
  $f2 = Join-Path $OutDir "$($clip.Prefix)-reload2.png"
  $f3 = Join-Path $OutDir "$($clip.Prefix)-reload3.png"
  if (-not (Test-Path $f1) -or -not (Test-Path $f2) -or -not (Test-Path $f3)) {
    $framePattern = Join-Path $OutDir "$($clip.Prefix)-reload%d.png"
    & ffmpeg -y -i $outWebm -vf "fps=3/$($clip.Speed.Split('/')[0])" -frames:v 3 $framePattern
  }
}

Write-Host "Verified generated clips in ${OutDir}:"
Get-ChildItem -Path $OutDir -Filter "*-reload.webm" | Select-Object Name, Length
