#!/usr/bin/env bash
# Builds the picture image: build.sh [options of docker build]. Works with and without BuildKit.
# Docker is sent only the files named here, so no picture, journal or key can end up in a layer.
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")/../.."
revision=$(git describe --always --dirty --abbrev=12 --exclude '*' 2>/dev/null || echo unknown)
tar -c --owner=0 --group=0 --sort=name --mtime=@0 package.json pnpm-lock.yaml pnpm-workspace.yaml \
  docker/pictures/{Dockerfile,fetch.py,export_realesrgan.py,requirements-export.txt,requirements-cuda.txt} \
  scripts/{picture-box,onnx,upscale,upscale-weekly,cutout,image-provenance}.mjs |
  docker build --build-arg "REVISION=$revision" -t "${PICTURES_IMAGE:-smithable-pictures}" -f docker/pictures/Dockerfile "$@" -
