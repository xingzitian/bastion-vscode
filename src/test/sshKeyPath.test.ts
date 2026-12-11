// 公钥/私钥路径分类：这决定"填了 .pub 时该走 agent 还是报错"
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classifyKeyPath, isPublicKeyPath, looksLikePublicKey } from '../core/sshKeyPath'

test('后缀判断：.pub 算公钥，私钥文件不算', () => {
  assert.equal(isPublicKeyPath('C:\\Users\\x\\.ssh\\sakis2026-1password.pub'), true)
  assert.equal(isPublicKeyPath('/home/x/.ssh/id_ed25519.pub'), true)
  assert.equal(isPublicKeyPath('/home/x/.ssh/id_ed25519'), false)
  assert.equal(isPublicKeyPath(''), false)
  assert.equal(isPublicKeyPath(undefined), false)
})

test('内容判断：OpenSSH 公钥格式（ssh-ed25519 AAAA… / ssh-rsa AAAA…）', () => {
  assert.equal(looksLikePublicKey('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIxxxx sakis@mac\n'), true)
  assert.equal(looksLikePublicKey('ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQ user@host'), true)
  assert.equal(looksLikePublicKey('ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTY user'), true)
  // 私钥文件头不是公钥
  assert.equal(looksLikePublicKey('-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA'), false)
  assert.equal(looksLikePublicKey(''), false)
})

test('classifyKeyPath：空 → agent；.pub → 公钥；真私钥 → private', () => {
  assert.deepEqual(classifyKeyPath(''), { kind: 'none' })
  assert.deepEqual(classifyKeyPath('   '), { kind: 'none' })
  assert.equal(classifyKeyPath('C:\\k\\id_ed25519.pub').kind, 'public')
  assert.equal(classifyKeyPath('C:\\k\\id_ed25519').kind, 'private')
})

test('classifyKeyPath：后缀不像公钥但内容是公钥，也认（用户把 .pub 改了名）', () => {
  const r = classifyKeyPath('/home/x/key.txt', () => 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIabc x')
  assert.equal(r.kind, 'public')
  // 读取失败（undefined）时按私钥处理，交给 ssh2 报错
  const r2 = classifyKeyPath('/home/x/key.txt', () => undefined)
  assert.equal(r2.kind, 'private')
})
