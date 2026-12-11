#!/bin/bash
# 直接启动 Electron，绕开 npm 参数解析，避免 "Unknown cli config" 警告。
# 用法:
#   ./read.sh -url https://章节链接
#   ./read.sh https://章节链接
cd "$(dirname "$0")" || exit 1
exec ./node_modules/.bin/electron . "$@"
