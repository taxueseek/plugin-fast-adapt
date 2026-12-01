import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test, tmpPluginDir } from './harness.mjs'
import { auditPlugin } from '../plugin-audit.mjs'
import { checkNodeRuntime } from '../env-doctor.mjs'
import { CHECK_VERDICT } from '../lib/run-states.mjs'

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value))
}

function makeHost({ nodeRange = '^24.22.3 || >=26.13.1', reactRange = '^19.3.1', toolsText = '', clientBundle = '' } = {}) {
  const root = tmpPluginDir('host-capabilities')
  const hostDir = path.join(root, '@deepseek-ai', 'dsh')
  const scope = path.join(hostDir, 'node_modules', '@deepseek-ai')
  writeJson(path.join(hostDir, 'package.json'), {
    name: '@deepseek-ai/dsh',
    version: '9.9.9',
    engines: { node: nodeRange },
  })
  writeJson(path.join(scope, 'dsh-web-frontend', 'package.json'), {
    name: '@deepseek-ai/dsh-web-frontend',
    version: '9.9.9',
    devDependencies: { react: reactRange, 'react-dom': reactRange },
  })
  writeJson(path.join(scope, 'dsh-tools', 'package.json'), {
    name: '@deepseek-ai/dsh-tools',
    version: '9.9.9',
  })
  fs.mkdirSync(path.join(scope, 'dsh-tools', 'lib', 'types'), { recursive: true })
  fs.writeFileSync(path.join(scope, 'dsh-tools', 'lib', 'types', 'index.d.ts'), toolsText)
  fs.mkdirSync(path.join(scope, 'dsh-web-frontend', 'dist', 'assets'), { recursive: true })
  fs.writeFileSync(path.join(scope, 'dsh-web-frontend', 'dist', 'assets', 'index.js'), clientBundle)
  return { version: '9.9.9', location: hostDir, source: 'node_modules' }
}

test('宿主能力：从包面读取 Node、React、ToolRegistry 与客户端静态模块', async () => {
  const { probeHostCapabilities } = await import('../lib/host-capabilities.mjs')
  const host = makeHost({
    toolsText: 'interface Tools { getAll(): void; include(x: unknown): void; setRoot(x: unknown): void; restrict(x: unknown): void }',
    clientBundle: 'window.__ModuleLoader__.load({id:`@deepseek-ai/dsh-client-store`,factory:require=>{}}); const modules={"@deepseek-ai/dsh-client-store":{}};',
  })
  const caps = probeHostCapabilities(host)
  assert.strictEqual(caps.nodeRange, '^24.22.3 || >=26.13.1')
  assert.strictEqual(caps.reactMajor, 19)
  assert.deepStrictEqual(caps.toolRegistry, { getAll: true, include: true, setRoot: true, restrict: true })
  assert.ok(caps.clientStaticModules.has('@deepseek-ai/dsh-client-store'))
})

test('宿主能力：包面缺失时返回 unknown，不按版本号猜', async () => {
  const { probeHostCapabilities } = await import('../lib/host-capabilities.mjs')
  const host = makeHost({ nodeRange: '', reactRange: '', toolsText: '', clientBundle: '' })
  const caps = probeHostCapabilities(host)
  assert.strictEqual(caps.nodeRange, null)
  assert.strictEqual(caps.reactMajor, null)
  assert.deepStrictEqual(caps.toolRegistry, { getAll: false, include: false, setRoot: false, restrict: false })
  assert.strictEqual(caps.clientStaticModules.size, 0)
})

test('Node 运行时：只认宿主 engines.node，不再用版本阈值兜底', () => {
  const unknown = checkNodeRuntime({ version: '0.2.3-alpha.1', location: null }, 'v26.13.1')
  assert.strictEqual(unknown.verdict, CHECK_VERDICT.UNKNOWN)
  assert.strictEqual(unknown.required, null)
})

test('React 运行时：按宿主能力判断，不按目标版本阈值判断', () => {
  const dir = tmpPluginDir('react-capability')
  writeJson(path.join(dir, 'package.json'), {
    name: 'react-capability-demo',
    version: '1.0.0',
    main: 'index.js',
    dsh: { client: { platform: 'web' } },
    peerDependencies: { react: '^18.2.0' },
  })
  fs.writeFileSync(path.join(dir, 'index.js'), 'export function apply() {}')

  const oldRuntime = auditPlugin(dir, { targetVersion: '9.9.9', capabilities: { reactMajor: 18 } })
  assert.ok(!oldRuntime.findings.some((f) => f.title.includes('React 19')), 'React 18 宿主不应按未来版本号误报')

  const newRuntime = auditPlugin(dir, { targetVersion: '0.1.0', capabilities: { reactMajor: 19 } })
  assert.ok(newRuntime.findings.some((f) => f.title.includes('React 19')), 'React 19 宿主即使版本号很小也应报警')
})
