#!/usr/bin/env bash
set -euo pipefail

direct_dir="$(cd "$(dirname "$0")" && pwd)"
project_dir="$(cd "$direct_dir/.." && pwd)"
data_dir="$project_dir/data"
entry="$direct_dir/weixin.mjs"
config_file="$direct_dir/config.json"
pid_file="$data_dir/bridge.pid"
stdout_log="$data_dir/bridge.stdout.log"
stderr_log="$data_dir/bridge.stderr.log"
mkdir -p "$data_dir"

if [[ ! -f "$config_file" ]]; then
  echo "缺少 direct/config.json，请从 direct/config.macos.example.json 复制并填写 t3Executable 与 t3McpUrl。"
  exit 1
fi

if [[ -f "$pid_file" ]]; then
  existing_pid="$(cat "$pid_file" 2>/dev/null || true)"
  if [[ "$existing_pid" =~ ^[0-9]+$ ]] && kill -0 "$existing_pid" 2>/dev/null \
    && ps -p "$existing_pid" -o args= 2>/dev/null | grep -Fq "$entry"; then
    echo "微信桥接已运行，PID: $existing_pid"
    exit 0
  fi
fi

node_bin="$(command -v node || true)"
if [[ -z "$node_bin" ]]; then
  echo "未找到 node，请安装 Node.js 22 或更高版本。"
  exit 1
fi

nohup "$node_bin" "$entry" serve >"$stdout_log" 2>"$stderr_log" &
process_pid=$!
echo "$process_pid" > "$pid_file"
sleep 1.5
if ! kill -0 "$process_pid" 2>/dev/null; then
  rm -f "$pid_file"
  echo "微信桥接启动失败：" >&2
  if [[ -f "$stderr_log" ]]; then tail -n 10 "$stderr_log" >&2 || true; fi
  exit 1
fi
echo "微信桥接已启动，PID: $process_pid"
