#!/usr/bin/env bash
# 构建 macOS 的「验本人」小工具（需要在 macOS 上跑，Xcode 命令行工具已装）。
#
#   cd native && bash build-mac.sh
#   → 产出 native/bastion-auth（arm64 + x86_64 的 universal binary）
#
# ⚠️ 这个二进制**不进 git**（见 .gitignore）：它是构建产物，而且本仓库没有 Mac 环境，
# 无法在提交时验证。发布 macOS 版时：先在这台 Mac 上跑本脚本，再把 native/ 一起打进扩展包。
set -euo pipefail
cd "$(dirname "$0")"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "这个脚本只能在 macOS 上跑（当前：$(uname -s)）" >&2
  exit 2
fi
command -v swiftc >/dev/null || { echo "找不到 swiftc（装 Xcode 命令行工具：xcode-select --install）" >&2; exit 2; }

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

swiftc -O -target arm64-apple-macos11 -o "$tmp/arm64" bastion-auth.swift
swiftc -O -target x86_64-apple-macos10.15 -o "$tmp/x64" bastion-auth.swift
lipo -create -output bastion-auth "$tmp/arm64" "$tmp/x64"
chmod +x bastion-auth
echo "built: $(pwd)/bastion-auth"
echo "自检：./bastion-auth --check"
