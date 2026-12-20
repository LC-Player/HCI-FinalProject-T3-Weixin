#!/usr/bin/env bash
set -euo pipefail

direct_dir="$(cd "$(dirname "$0")" && pwd)"
project_dir="$(cd "$direct_dir/.." && pwd)"
entry="$direct_dir/weixin.mjs"
pid_file="$project_dir/data/bridge.pid"

if [[ ! -f "$pid_file" ]]; then
  echo "微信桥接未运行"
  exit 0
fi

bridge_pid="$(cat "$pid_file" 2>/dev/null || true)"
if [[ ! "$bridge_pid" =~ ^[0-9]+$ ]]; then
  rm -f "$pid_file"
  echo "微信桥接未运行"
  exit 0
fi

if kill -0 "$bridge_pid" 2>/dev/null && ps -p "$bridge_pid" -o args= 2>/dev/null | grep -Fq "$entry"; then
  kill "$bridge_pid"
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    if ! kill -0 "$bridge_pid" 2>/dev/null; then break; fi
    sleep 0.5
  done
  if kill -0 "$bridge_pid" 2>/dev/null; then
    kill -9 "$bridge_pid" 2>/dev/null || true
    sleep 0.2
  fi
  rm -f "$pid_file"
  echo "微信桥接已停止"
else
  rm -f "$pid_file"
  echo "微信桥接未运行"
fi
