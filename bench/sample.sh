#!/usr/bin/env bash
# Grab evenly spaced frames from five MIT OpenCourseWare lectures (CC BY-NC-SA 4.0).
# Only the seconds around each frame are read, not the whole video.
set -euo pipefail
cd "$(dirname "$0")" && mkdir -p data && cd data
base=https://ocw.mit.edu/courses
stats=$base/14-310x-data-analysis-for-social-scientists-spring-2023
{
  for t in $(seq 100 170 4500); do
    for n in 3 10 16 23; do echo "s$n $t $stats/14310x-lecture-${n}_360p_16_9.mp4"; done
  done
  for t in $(seq 100 110 2700); do
    echo "micro1 $t $base/14-01-principles-of-microeconomics-fall-2023/1401-lecture01-2023sep06_360p_16_9.mp4"
  done
} | xargs -P 8 -L 1 bash -c '
  f=$(printf "%s-%05d.png" "$0" "$1")
  [ -s "$f" ] || timeout 40 ffmpeg -nostdin -v error -ss "$1" -i "$2" -frames:v 1 -y "$f" || true'
