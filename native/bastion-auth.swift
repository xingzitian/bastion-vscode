// bastion-auth —— macOS 上的「验本人」小工具（Touch ID / 登录密码）。
//
// 为什么要一个原生小工具：`LocalAuthentication`（LAContext）只有原生代码能调，
// Node/Go 都碰不到。VS Code 扩展与桌面版都通过它来弹系统认证。
//
// 契约（两端共用，改这里要同时改 src/core/systemAuth.ts 与 bastion-wails/user_verify.go）：
//   bastion-auth --check
//       退出 0 = 这台机器可用（Touch ID 或登录密码）；非 0 = 不可用（stderr 写原因）
//   bastion-auth --reason "查看「中转」的密码"
//       退出 0 = 验证通过；非 0 = 没通过/取消（stderr 写原因）
//
// ⚠️ 实测（2026-12-02，Mac mini）：直接在终端里调 evaluatePolicy 会**卡住不弹窗** ——
// 因为纯命令行进程不是"能显示 UI 的 app"，认证面板没地方挂。修法是把进程切成 accessory app
// 并让主线程跑 run loop（见下面 evaluate()）。改这里之后必须在真机上重测。
//
// 编译：见同目录 build-mac.sh（需要 macOS + Xcode 命令行工具；两台架构 lipo 成 universal）。

import AppKit
import CoreGraphics
import Foundation
import LocalAuthentication

func stderr(_ s: String) {
    FileHandle.standardError.write((s + "\n").data(using: .utf8) ?? Data())
}

// 让认证面板有地方挂：accessory = 不出现在 Dock，但可以显示系统对话框
let app = NSApplication.shared
app.setActivationPolicy(.accessory)

/// 这台进程有没有图形会话？
///
/// 认证面板由 security agent 渲染，必须挂在 Aqua 会话里。SSH 登录（或没人在桌面登录）
/// 时没有 window server 权限，`evaluatePolicy` 会**一直等下去、什么都不弹** ——
/// 与其让调用方干等，不如立刻说清楚"这里弹不出来"。
///
/// 用字面量取键（`CGSessionCopyCurrentDictionary` 返回的字典键就是这两个字符串），
/// 避免不同 SDK 版本里常量的类型差异。
func runningInGuiSession() -> Bool {
    guard let info = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
    return (info["kCGSSessionOnConsoleKey"] as? Bool) ?? false
}

if !runningInGuiSession() {
    stderr("当前没有图形会话（SSH / 没有人在桌面登录），系统认证面板弹不出来 —— 请在 Mac 桌面上用，或改用本地 PIN")
    exit(2)
}

let args = CommandLine.arguments

func argValue(_ flag: String) -> String? {
    guard let i = args.firstIndex(of: flag), i + 1 < args.count else { return nil }
    return args[i + 1]
}

let reason = argValue("--reason") ?? "确认是本人"

/// 用新的 LAContext 做一次验证。同一个 context 失败/取消后再用行为不可靠。
func evaluate(_ policy: LAPolicy) -> Bool {
    let fresh = LAContext()
    fresh.localizedFallbackTitle = "用登录密码"
    var finished = false
    var ok = false
    fresh.evaluatePolicy(policy, localizedReason: reason) { success, err in
        ok = success
        if let err = err {
            // 用户取消不算错误弹窗，只写一句原因
            stderr("验证未通过：\(err.localizedDescription)")
        }
        finished = true
    }
    // 主线程跑 run loop 等面板返回（纯 semaphore 等待会让面板显示不出来）
    let deadline = Date().addingTimeInterval(180)
    while !finished && Date() < deadline {
        RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.1))
    }
    if !finished {
        stderr("系统认证超时（180 秒没有响应）")
        return false
    }
    return ok
}

let ctx = LAContext()
ctx.localizedFallbackTitle = "用登录密码"

var probeError: NSError?
let canBiometrics = ctx.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &probeError)
let canDeviceOwner = ctx.canEvaluatePolicy(.deviceOwnerAuthentication, error: &probeError)

if args.contains("--check") {
    if canBiometrics || canDeviceOwner {
        print(canBiometrics ? "biometrics" : "device-owner")
        exit(0)
    }
    stderr("这台 Mac 没有可用的 Touch ID 或登录密码验证：\(probeError?.localizedDescription ?? "未知原因")")
    exit(2)
}

// 先用 Touch ID；不行再用系统登录密码（和「钥匙串访问」的行为一致）
if canBiometrics && evaluate(.deviceOwnerAuthenticationWithBiometrics) {
    exit(0)
}
if canDeviceOwner && evaluate(.deviceOwnerAuthentication) {
    exit(0)
}
stderr("没有通过系统认证")
exit(2)
