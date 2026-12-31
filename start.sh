#!/usr/bin/env bash
# Linux server. Never requires a window manager or root.
set -eu
umask 077
cd -P "$(dirname "$0")"
# NAS accounts may have no provisioned home and no system-wide Node.
if [ -x "$PWD/.runtime/bin/node" ]; then
  export PATH="$PWD/.runtime/bin:$PATH"
fi
if [ -z "${HOME:-}" ] || [ ! -d "$HOME" ] || [ ! -w "$HOME" ]; then
  export HOME="$PWD/data/linux-home"
  mkdir -p "$HOME"
fi
if ! command -v node >/dev/null; then
  echo "请安装 Node.js 22.12.0 或更高版本和 npm。" >&2
  exit 1
fi
case "${1:-start}" in
  start|run|doctor|--doctor)
    node scripts/prepare.mjs
    case "${1:-start}" in
      run) exec node hub/main.mjs --headless-server ;;
      doctor|--doctor) exec node hub/main.mjs --doctor --headless-server ;;
    esac ;;
  code|status|stop) ;;
  vault-status|vault-lock) ;;
  vault-init|vault-unlock|vault-change)
    set +x
    [ -t 0 ] || { echo "请在本机或 SSH 交互终端输入主密码。" >&2; exit 1; }
    IFS= read -rs -p '主密码（输入时不显示） ' first; echo >&2
    second=''
    if [ "$1" != vault-unlock ]; then
      if [ "$1" = vault-change ]; then
        IFS= read -rs -p '新主密码 ' second; echo >&2
      else second="$first"; fi
      IFS= read -rs -p '再次输入主密码 ' check; echo >&2
      [ "$second" = "$check" ] || { echo '两次输入不一致。' >&2; exit 1; }
    fi
    builtin printf '%s\n%s\n' "$first" "$second" | node scripts/server.mjs "$1"
    exit $? ;;
  *) echo '用法：bash start.sh [start|status|code|stop|run|doctor|vault-status|vault-init|vault-unlock|vault-change|vault-lock]' >&2; exit 2 ;;
esac
exec node scripts/server.mjs "${1:-start}"
