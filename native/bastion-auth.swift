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
// 编译：见同目录 build-mac.sh（需要 macOS + Xcode 命令行工具；两台架构 lipo 成 universal）。

import Foundation
import LocalAuthentication

func stderr(_ s: String) {
    FileHandle.standardError.write((s + "\n").data(using: .utf8) ?? Data())
}

let args = CommandLine.arguments

func argValue(_ flag: String) -> String? {
    guard let i = args.firstIndex(of: flag), i + 1 < args.count else { return nil }
    return args[i + 1]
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

let reason = argValue("--reason") ?? "确认是本人"

func evaluate(_ policy: LAPolicy) -> Bool {
    // 每次验证都用**新的** LAContext：同一个 context 验证失败/取消后再用，行为不可靠
    let fresh = LAContext()
    fresh.localizedFallbackTitle = "用登录密码"
    let sem = DispatchSemaphore(value: 0)
    var ok = false
    fresh.evaluatePolicy(policy, localizedReason: reason) { success, err in
        ok = success
        if let err = err {
            // 用户取消不算错误弹窗，只写一句原因
            stderr("验证未通过：\(err.localizedDescription)")
        }
        sem.signal()
    }
    sem.wait()
    return ok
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
