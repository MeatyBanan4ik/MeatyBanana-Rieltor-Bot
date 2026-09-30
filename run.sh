#!/usr/bin/env bash
set -Eeuo pipefail

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"
ACTION="${1:-start}"
if (( $# )); then shift; fi

case "$ACTION" in
  help|-h|--help)
    cat <<'HELP'
Usage: ./run.sh [start|stop|restart|status|logs|run|check|dry-run|chat-ids|once] [--config FILE]
  start       Start in the background (default).
  stop        Stop only this launcher's verified process.
  restart     Restart; keep the previous --config unless new arguments are supplied.
  status      Show the background process status.
  logs        Follow data/run-sh.log; Ctrl+C closes the viewer.
  run         Run in this terminal; Ctrl+C stops the bot.
  check       Validate configuration without network access.
  dry-run     Read sample listings without sending messages or writing the database.
  chat-ids    Read incoming Telegram IDs (stop the running bot first).
  once        Run one real scan, including delivery.
Examples: ./run.sh check; ./run.sh start --config config.local.json; ./run.sh --dry-run
HELP
    exit 0 ;;
  check|dry-run|chat-ids|once) set -- "--$ACTION" "$@"; ACTION=run ;;
  run|foreground) ACTION=run ;;
  start|stop|restart|status|logs) ;;
  --*) set -- "$ACTION" "$@"; ACTION=run ;;
  *) printf 'Unknown action: %s. Use ./run.sh help.\n' "$ACTION" >&2; exit 2 ;;
esac

if ! command -v node >/dev/null 2>&1; then
  printf 'Node.js 24+ is required. Install it from https://nodejs.org/ or use Docker.\n' >&2
  exit 1
fi
if ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)'; then
  printf 'Node.js 24+ is required; found %s.\n' "$(node --version)" >&2
  exit 1
fi

case "$ACTION" in
  start|restart|run)
    # Let Node parse dotenv; never execute the file as shell code or replace it.
    if [[ ! -f .env && -f .env.example ]]; then
      if (umask 077; set -o noclobber; cat .env.example > .env) 2>/dev/null; then
        printf 'Created .env from .env.example. Set the bot token and Telegram IDs before starting.\n'
      elif [[ ! -f .env ]]; then
        printf 'Could not create .env; check write permissions.\n' >&2
        exit 1
      fi
    fi
    if ! node --input-type=module -e 'import {readFileSync} from "node:fs"; for(const name of Object.keys(JSON.parse(readFileSync("package.json", "utf8")).dependencies ?? {})) await import(name)' >/dev/null 2>&1; then
      printf 'Installing project dependencies…\n'
      if command -v pnpm >/dev/null 2>&1; then
        pnpm install --frozen-lockfile --prod --ignore-scripts
      elif command -v npm >/dev/null 2>&1; then
        npm exec --yes --package=pnpm@11.19.0 -- pnpm install --frozen-lockfile --prod --ignore-scripts
      else
        printf 'Install npm (included with Node.js) or pnpm to install dependencies.\n' >&2
        exit 1
      fi
    fi ;;
esac

if [[ "$ACTION" == run ]]; then
  exec node --env-file-if-exists=.env "$ROOT_DIR/src/main.js" "$@"
fi
exec node --env-file-if-exists=.env "$ROOT_DIR/scripts/launcher.mjs" "$ACTION" "$@"
