#!/usr/bin/env bash
# One run of the picture container for one source: README.md, "On the computer with the NVIDIA card".
# Usage: run.sh enlarge|cutout checkout|stage SOURCE RESULTS PROGRESS [options of scripts/picture-box.mjs]
#        run.sh check [--device cpu]
# The source is mounted read-only. There is no network, and the container can write only to the two folders given.
set -euo pipefail
usage() { sed -n '3,4s/^# //p' "$0" >&2; exit 2; }
image=${PICTURES_IMAGE:-smithable-pictures}
job=${1:-}; shift || usage
gpu=(--gpus all)
for arg in "$@"; do case $arg in cpu | --device=cpu | --dry-run) gpu=() ;; esac; done
base=(docker run --rm --init --network none --read-only --cap-drop ALL --security-opt no-new-privileges --pids-limit 512
  --memory "${PICTURES_MEMORY:-12g}" --user "$(id -u):$(id -g)" --tmpfs /tmp:mode=1777,size=3g)
[ "$job" = check ] && exec "${base[@]}" "${gpu[@]}" "$image" check "$@"
case $job in enlarge | cutout) ;; *) usage ;; esac
[ $# -ge 4 ] || usage
name=$1 source=$(realpath -e "$2"); mkdir -p "$3" "$4"; results=$(realpath -e "$3") progress=$(realpath -e "$4"); shift 4
case $name in checkout | stage) ;; *) usage ;; esac
within() { case "$1/" in "$2"/*) return 0 ;; esac; return 1; }
for dir in "$results" "$progress"; do
  if within "$dir" "$source" || within "$source" "$dir"; then echo "$dir and the source may not hold each other." >&2; exit 2; fi
  [[ $dir != *:* && $source != *:* ]] || { echo "A folder's name may not have a colon." >&2; exit 2; }
done
[ "$results" != "$progress" ] || { echo "Results and progress need a folder each." >&2; exit 2; }
if [ "$name" = stage ]; then
  for dir in "$source" "$results" "$progress"; do
    up=$dir
    while :; do
      [ ! -e "$up/.git" ] || { echo "$dir is inside a Git checkout. A stage stays outside." >&2; exit 2; }
      [ "$up" != / ] || break
      up=$(dirname "$up")
    done
  done
fi
# The name lets one run at a time work on a source.
exec "${base[@]}" "${gpu[@]}" --name "smithable-pictures-$name" --stop-timeout 60 \
  -v "$source:/source:ro" -v "$results:/results" -v "$progress:/progress" "$image" "$job" --source "$name" "$@"
