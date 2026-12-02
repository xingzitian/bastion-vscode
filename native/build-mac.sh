#!/usr/bin/env bash
# 构建 macOS 的「验本人」小工具（需要在 macOS 上跑，Xcode 命令行工具已装）。
#
#   cd native && bash build-mac.sh
#   → 产出 native/bastion-auth（arm64 + x86_64 的 universal binary，已 ad-hoc 签名）
#
# ⚠️ 这个二进制**不进 git**（见 .gitignore）：它是构建产物。
# 发布 macOS 版时：在这台 Mac 上跑本脚本，然后 `git add -f native/bastion-auth` 提交
# （或把文件拷回开发机放进同目录），扩展包就会带上它，用户装上即用、不需要 Xcode。
set -euo pipefail
cd "$(dirname "$0")"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "这个脚本只能在 macOS 上跑（当前：$(uname -s)）" >&2
  exit 2
fi
command -v swiftc >/dev/null || { echo "找不到 swiftc（装 Xcode 命令行工具：xcode-select --install）" >&2; exit 2; }

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

echo "==> 编译 arm64"
swiftc -O -target arm64-apple-macos11 -o "$tmp/arm64" bastion-auth.swift
echo "==> 编译 x86_64"
swiftc -O -target x86_64-apple-macos10.15 -o "$tmp/x64" bastion-auth.swift
echo "==> 合并成 universal"
lipo -create -output bastion-auth "$tmp/arm64" "$tmp/x64"
chmod +x bastion-auth

# ad-hoc 签名：不签的话，Gatekeeper 可能直接拦住"身份不明的开发者"的二进制
# （扩展目录里的文件不会带 quarantine，但签一下更稳，也能避免某些 macOS 版本拒绝执行）
if command -v codesign >/dev/null; then
  codesign --force --sign - bastion-auth >/dev/null 2>&1 || echo "⚠️ ad-hoc 签名失败（不影响本地运行，但 Gatekeeper 可能拦）" >&2
fi
# 源码来自下载的压缩包时可能带 quarantine 属性，顺手清掉
xattr -cr bastion-auth 2>/dev/null || true

echo
echo "built: $(pwd)/bastion-auth"
file bastion-auth
echo
echo "自检（退出码 0 = 这台机器可用）："
./bastion-auth --check; echo "  --check exit=$?"
echo
echo "真弹一次（应出现 Touch ID 提示，验证通过退出码 0）："
echo "  ./bastion-auth --reason '测试 BastionShell'"
