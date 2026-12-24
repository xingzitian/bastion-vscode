// 共享部署报告（0.4.23）：报告落 ~/.bastionshell/deploy-reports；旧扩展 globalStorage/reports 非破坏迁移并改写指针
import '../testkit/vscode-stub'
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type * as vscode from 'vscode'
import { useTempHome, cleanupTempHome } from '../testkit/env'

const home = useTempHome()
after(() => cleanupTempHome(home))

import { finishDeployReport, restoreLastReport, getLastDeployReport } from '../deployRun'
import { sharedDeployReportsDir } from '../deploy'
import type { DeployRun } from '../core/deployReport'

const storage = path.join(home, 'globalStorage')
const ctxStub = (): vscode.ExtensionContext => ({ globalStorageUri: { fsPath: storage } }) as unknown as vscode.ExtensionContext

function stagedRun(): DeployRun {
  return {
    task: {
      name: '换主库',
      profileId: '',
      hosts: [],
      uploads: [],
      preCommand: [],
      script: [],
      userChoice: '1',
      // finishDeployReport 里 runs.length===1 时会取 task.uri.toString() 记进 lastView.taskUri
      uri: { toString: () => 'file:///tmp/deploy-tasks/main.jsonc' }
    } as unknown as DeployRun['task'],
    ms: 2345,
    stages: [
      { name: 'A 上准备', profileId: 'A机', direct: true },
      { name: 'B 上切换', profileId: 'B机', direct: true }
    ],
    results: [
      { host: '10.0.0.1', ok: true, ms: 100, direct: true, stageIndex: 0, profileId: 'A机', steps: [{ label: '脚本', command: 'echo a', output: 'a', captured: true, exitCode: 0, ms: 10 }] },
      { host: '10.0.0.2', ok: true, ms: 200, direct: true, stageIndex: 1, profileId: 'B机', steps: [{ label: '脚本', command: 'echo b', output: 'b', captured: true, exitCode: 0, ms: 20 }] }
    ]
  }
}

test('旧报告迁移：globalStorage/reports → 共享 deploy-reports（非破坏复制，last.json 指针改写到共享副本）', async () => {
  fs.rmSync(sharedDeployReportsDir(), { recursive: true, force: true })
  const oldDir = path.join(storage, 'reports')
  fs.mkdirSync(oldDir, { recursive: true })
  const oldMd = path.join(oldDir, 'deploy-旧报告-2026-12-02T10-00-00.md')
  const oldJson = oldMd.replace(/\.md$/i, '.json')
  fs.writeFileSync(oldMd, '# 部署报告\n\n旧报告内容\n', 'utf8')
  fs.writeFileSync(
    oldJson,
    JSON.stringify({ name: '旧报告', at: 1, okCount: 1, total: 2, taskName: '旧任务', hosts: [{ host: 'h1', ok: true, ms: 1, steps: [] }] }),
    'utf8'
  )
  fs.writeFileSync(
    path.join(oldDir, 'last.json'),
    JSON.stringify({ md: oldMd, json: oldJson, name: '旧报告', okCount: 1, total: 2, at: 123, unit: '台' }),
    'utf8'
  )

  await restoreLastReport(ctxStub())

  const shared = sharedDeployReportsDir()
  assert.equal(fs.existsSync(path.join(shared, path.basename(oldMd))), true, '旧 md 应复制到共享目录')
  assert.equal(fs.existsSync(path.join(shared, path.basename(oldJson))), true, '旧 sidecar 应复制到共享目录')
  assert.equal(fs.existsSync(oldMd), true, '旧文件保留（非破坏）')
  const ptr = JSON.parse(fs.readFileSync(path.join(shared, 'last.json'), 'utf8')) as { md: string; json: string; unit?: string }
  assert.equal(ptr.md, path.join(shared, path.basename(oldMd)), 'last.json 的 md 指针要指向共享副本')
  assert.equal(ptr.json, path.join(shared, path.basename(oldJson)), 'last.json 的 json 指针要指向共享副本')
  assert.equal(ptr.unit, '台')
  const last = getLastDeployReport()!
  assert.equal(last.name, '旧报告')
  assert.equal(last.okCount, 1)
  assert.equal(last.total, 2)
  assert.equal(last.unit, '台')
  assert.equal(last.uri.fsPath, path.join(shared, path.basename(oldMd)))
})

test('新报告落共享目录：md + sidecar + last.json（unit=项）；不再写 globalStorage/reports', async () => {
  const shared = sharedDeployReportsDir()
  await finishDeployReport([stagedRun()])
  const last = getLastDeployReport()!
  assert.equal(last.unit, '项', '多阶段任务单位「项」')
  assert.equal(last.okCount, 2)
  assert.equal(last.total, 2)
  assert.ok(last.uri.fsPath.startsWith(shared), `报告应在共享目录：${last.uri.fsPath}`)
  const md = fs.readFileSync(last.uri.fsPath, 'utf8')
  assert.match(md, /## 换主库（2\/2 成功/)
  assert.match(md, /### 阶段 1\/2：A 上准备（档案 `A机` · 直连）/)
  assert.match(md, /### 阶段 2\/2：B 上切换（档案 `B机` · 直连）/)
  const sidecarPath = last.uri.fsPath.replace(/\.md$/i, '.json')
  assert.equal(fs.existsSync(sidecarPath), true, 'sidecar 应在 md 旁边')
  const sidecar = JSON.parse(fs.readFileSync(sidecarPath, 'utf8')) as {
    okCount: number
    total: number
    taskUri?: string
    hosts: Array<{ stageNo?: number; stageName?: string; profileId?: string }>
  }
  assert.equal(sidecar.okCount, 2)
  assert.equal(sidecar.taskUri, 'file:///tmp/deploy-tasks/main.jsonc')
  assert.equal(sidecar.hosts[0].stageNo, 1)
  assert.equal(sidecar.hosts[0].stageName, 'A 上准备')
  assert.equal(sidecar.hosts[0].profileId, 'A机')
  const ptr = JSON.parse(fs.readFileSync(path.join(shared, 'last.json'), 'utf8')) as {
    md: string
    json: string
    name: string
    okCount: number
    total: number
    unit: string
  }
  assert.equal(ptr.md, last.uri.fsPath)
  assert.equal(ptr.json, sidecarPath)
  assert.equal(ptr.unit, '项')
  assert.equal(ptr.okCount, 2)
  // 新报告不该再写进 VS Code globalStorage
  assert.equal(fs.existsSync(path.join(storage, 'reports', path.basename(last.uri.fsPath))), false)
})
