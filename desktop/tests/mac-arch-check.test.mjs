import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assertMacArchitecture } from '../scripts/prepare-mac-media.mjs'

const src = readFileSync(new URL('../scripts/prepare-mac-media.mjs', import.meta.url), 'utf8')

test('assertMacArchitecture passes input file before lipo command for Xcode 26 compatibility', () => {
  assert.match(src, /execFileSync\(\s*'lipo'\s*,\s*\[\s*file\s*,\s*'-archs'\s*\]/)
  assert.doesNotMatch(src, /'-verify_arch'\s*,.*file/)
})

test('assertMacArchitecture validates host binary architecture and rejects mismatched arch on macOS', { skip: process.platform !== 'darwin' }, () => {
  assert.doesNotThrow(() => assertMacArchitecture(process.execPath, process.arch))
  const opposite = process.arch === 'arm64' ? 'x64' : 'arm64'
  assert.throws(() => assertMacArchitecture(process.execPath, opposite), /macOS 二进制架构不匹配/)
})
