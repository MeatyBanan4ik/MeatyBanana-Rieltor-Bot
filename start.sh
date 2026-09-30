#!/usr/bin/env sh
set -eu
exec bash "$(dirname "$0")/run.sh" run "$@"
