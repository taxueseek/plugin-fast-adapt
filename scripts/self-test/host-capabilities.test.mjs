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

test('回归：开发依赖里的 React 类型只差补丁号不算未覆盖；主版本落后照报（2026-12-18 实录 8 条）', () => {
  const make = (name, extra) => {
    const dir = tmpPluginDir(name)
    writeJson(path.join(dir, 'package.json'), { name: `${name}-demo`, version: '1.0.0', main: 'index.js', dsh: { client: { platform: 'web' } }, ...extra })
    fs.writeFileSync(path.join(dir, 'index.js'), 'export function apply() {}')
    return dir
  }
  // 桌面宿主 React 19.3.1；@types/react ~19.3.2 只是类型比运行时新一个补丁号
  const caps = { reactMajor: 19, reactRange: '^19.3.1' }
  const reactTitle = (report) => report.findings.filter((f) => f.title.startsWith('客户端 React 依赖/类型声明未覆盖')).map((f) => f.title)
  assert.deepStrictEqual(reactTitle(auditPlugin(make('react-types-patch', { devDependencies: { react: '^19.3.1', '@types/react': '~19.3.2', '@types/react-dom': '~19.3.0' } }), { targetVersion: '0.3.0-rc.2', capabilities: caps })), [])
  assert.deepStrictEqual(reactTitle(auditPlugin(make('react-types-open', { devDependencies: { react: '>=16', '@types/react': '^19.0.0' } }), { targetVersion: '0.3.0-rc.2', capabilities: caps })), [])

  // peer 范围必须真的含宿主那一版：主版本落后、以及同为 19 但补丁号够不着，都照报
  const behind = auditPlugin(make('react-behind', { peerDependencies: { react: '^18.2.0' }, devDependencies: { react: '^18.3.1', '@types/react': '~18.3.1' } }), { targetVersion: '0.3.0-rc.2', capabilities: caps })
  const behindTitle = reactTitle(behind).join(' | ')
  assert.ok(behindTitle.includes('peerDependencies.react: "^18.2.0"') && behindTitle.includes('devDependencies.react: "^18.3.1"') && behindTitle.includes('devDependencies.@types/react: "~18.3.1"'), behindTitle)
  const peerPatchMiss = auditPlugin(make('react-peer-patch', { peerDependencies: { react: '~19.3.2' } }), { targetVersion: '0.3.0-rc.2', capabilities: caps })
  assert.ok(reactTitle(peerPatchMiss).join(' | ').includes('peerDependencies.react: "~19.3.2"'), 'peer 范围按严格 semver 判')
  assert.ok(reactTitle(auditPlugin(make('react-dev-cap', { devDependencies: { react: '>=18.2.0 <19' } }), { targetVersion: '0.3.0-rc.2', capabilities: caps })).join(' | ').includes('devDependencies.react: ">=18.2.0 <19"'), '显式排除 19 的开发依赖照报')
})
