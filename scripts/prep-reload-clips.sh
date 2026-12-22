#!/usr/bin/env bash
set -euo pipefail

INPUT_VIDEO="${1:-raw-assets/gemini_generated_video (1).mp4}"
OUT_DIR="${2:-public/assets}"

if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "Error: ffmpeg not found on PATH." >&2
  exit 1
fi

if [ ! -f "$INPUT_VIDEO" ]; then
  echo "Error: Raw video not found at '$INPUT_VIDEO'." >&2
  exit 1
fi

mkdir -p "$OUT_DIR"

# Trim bottom-right watermark by cropping inward (92% width/height anchored near top-left)
CROP_FILTER="crop=iw*0.92:ih*0.92:iw*0.02:ih*0.02,scale=960:540:flags=lanczos"

ffmpeg -y -ss 0.0 -to 2.8 -i "$INPUT_VIDEO" -an -r 30 -vf "${CROP_FILTER},setpts=(1.6/2.8)*PTS" -c:v libvpx-vp9 -b:v 0 -crf 32 "${OUT_DIR}/rifel-reload.webm"
ffmpeg -y -ss 3.1 -to 6.1 -i "$INPUT_VIDEO" -an -r 30 -vf "${CROP_FILTER},setpts=(1.2/3.0)*PTS" -c:v libvpx-vp9 -b:v 0 -crf 32 "${OUT_DIR}/smg-reload.webm"
ffmpeg -y -ss 6.4 -to 9.8 -i "$INPUT_VIDEO" -an -r 30 -vf "${CROP_FILTER},setpts=(1.0/3.4)*PTS" -c:v libvpx-vp9 -b:v 0 -crf 32 "${OUT_DIR}/sidearm-reload.webm"

ls -lh "${OUT_DIR}/rifel-reload.webm" "${OUT_DIR}/smg-reload.webm" "${OUT_DIR}/sidearm-reload.webm"
