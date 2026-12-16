import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assertWindowsX64 } from '../scripts/validate-windows-package.mjs'

test('Windows packaging rejects host Mach-O, truncated PE and x86 binaries', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'huobao-pe-test-'))
  const file = path.join(dir, 'module.node')
  try {
    for (const bytes of [Buffer.from([0xcf,0xfa,0xed,0xfe]), Buffer.from('MZ'), Buffer.alloc(64)]) {
      fs.writeFileSync(file,bytes);assert.throws(()=>assertWindowsX64(file),/Windows x64 PE/)
    }
    const bytes=Buffer.alloc(128);bytes.write('MZ');bytes.writeUInt32LE(64,60);bytes.write('PE\0\0',64);bytes.writeUInt16LE(0x14c,68)
    fs.writeFileSync(file,bytes);assert.throws(()=>assertWindowsX64(file),/Windows x64 PE/)
    bytes.writeUInt16LE(0x8664,68);fs.writeFileSync(file,bytes)
    assert.deepEqual(assertWindowsX64(file),bytes)
  } finally { fs.rmSync(dir,{recursive:true,force:true}) }
})

test('electron-builder config excludes curated-media and includes custom Windows NSIS installer.nsh', () => {
  const builderYml = fs.readFileSync(new URL('../electron-builder.yml', import.meta.url), 'utf8')
  assert.doesNotMatch(builderYml, /curated-media/)
  assert.match(builderYml, /include:\s*assets\/installer\.nsh/)

  const nsh = fs.readFileSync(new URL('../assets/installer.nsh', import.meta.url), 'utf8')
  for (const macro of ['customCheckAppRunning', 'customRemoveFiles', 'customUnInstallCheck', 'customUnInstallCheckCurrentUser']) {
    assert.match(nsh, new RegExp(`!macro\\s+${macro}\\b`), `missing NSIS macro ${macro}`)
  }
  assert.match(nsh, /SetOutPath \$TEMP/)
  assert.match(nsh, /taskkill\.exe"\s+\/F\s+\/T\s+\/IM/)
  assert.doesNotMatch(nsh, /^\s*Var\s+/m, 'NSIS macros shared between installer and uninstaller must not declare Var')
  assert.doesNotMatch(nsh, /\$installationDir\b/, 'must not reference $installationDir before its declaration in installUtil.nsh')
})

test('desktop/build/backend.mjs contains zero async __esm top-level await wrappers', () => {
  const bundlePath = new URL('../build/backend.mjs', import.meta.url)
  if (!fs.existsSync(bundlePath)) return
  const code = fs.readFileSync(bundlePath, 'utf8')
  const matches = [...code.matchAll(/__esm\(\{async\s*"([^"]+)"/g)].map(m => m[1])
  assert.deepEqual(matches, [], `async __esm wrappers can deadlock on circular imports: ${matches.join(', ')}`)
})
