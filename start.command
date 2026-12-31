#!/bin/bash
set -u
cd "$(dirname "$0")/hub" || exit 1
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin"
if ! command -v node >/dev/null; then
  echo "请先安装 Node.js 22.12.0 或更新版本和 npm。"
  exit 1
fi
node ../scripts/prepare.mjs || exit 1
umask 077
case "${1:-}" in
  --doctor) exec node main.mjs --doctor ;;
  --quiet) exec node ../scripts/launch.mjs --quiet ;;
  *) exec node ../scripts/launch.mjs ;;
esac
