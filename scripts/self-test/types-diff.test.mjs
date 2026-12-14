// types-diff.test.mjs —— 宿主类型差分与自动接缝引擎（方案 C）自检用例。

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { test, tmpPluginDir } from './harness.mjs'
import {
  extractSymbolsFromDts,
  extractPackageSignature,
  diffTypeSignatures,
  synthesizeGuidesFromDiff,
  saveCachedSignature,
  loadCachedSignature,
  loadSynthesizedGuides,
  writeSynthesizedGuides,
  fetchVersionSignatureFromNpm,
} from '../lib/types-diff.mjs'

test('extractSymbolsFromDts：从类型声明中提取导出符号，注释不误报', () => {
  const dts = [
    '// export declare function fakeInComment(): void',
    'export declare function installBundle(spec: string): Promise<void>;',
    'export declare class HostContext {',
    '  readonly id: string;',
    '}',
    'export interface PluginConfig {',
    '  enabled: boolean;',
    '}',
    'export type SessionId = string;',
    'export const DEFAULT_TIMEOUT = 5000;',
    'export { helperA, helperB as renamedB };',
  ].join('\n')

  const symbols = extractSymbolsFromDts(dts)
  const names = symbols.map((s) => s.name)

  assert.ok(!names.includes('fakeInComment'), '注释里的 export 不应计入')
  assert.ok(names.includes('installBundle'), '应提取函数 installBundle')
  assert.ok(names.includes('HostContext'), '应提取类 HostContext')
  assert.ok(names.includes('PluginConfig'), '应提取接口 PluginConfig')
  assert.ok(names.includes('SessionId'), '应提取类型别名 SessionId')
  assert.ok(names.includes('DEFAULT_TIMEOUT'), '应提取常量 DEFAULT_TIMEOUT')
  assert.ok(names.includes('helperA'), '应提取导出 helperA')
  assert.ok(names.includes('renamedB'), '应提取重命名导出 renamedB')
})

test('extractPackageSignature：正确提取 package.json 子路径与类型入口', () => {
  const dir = tmpPluginDir('pkg-sig')
  try {
    const pkg = {
      name: '@deepseek-ai/dsh-test-suite',
      version: '1.2.0',
      exports: {
        '.': './lib/index.js',
        './client': './lib/client.js',
        './settings': './lib/settings.js',
      },
      types: 'lib/index.d.ts',
    }
    fs.mkdirSync(path.join(dir, 'lib'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2))
    fs.writeFileSync(path.join(dir, 'lib', 'index.d.ts'), 'export declare function start(): void;\n')

    const sig = extractPackageSignature(dir)
    assert.strictEqual(sig.package, '@deepseek-ai/dsh-test-suite')
    assert.strictEqual(sig.version, '1.2.0')
    assert.ok(sig.subpaths.includes('.'), '应包含根导出')
    assert.ok(sig.subpaths.includes('./client'), '应包含 client 子路径')
    assert.ok(sig.subpaths.includes('./settings'), '应包含 settings 子路径')
    assert.strictEqual(sig.symbols.length, 1)
    assert.strictEqual(sig.symbols[0].name, 'start')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('diffTypeSignatures：精准识别消失的包、子路径与符号（P0 破坏性变更）', () => {
  const baseSig = {
    version: '0.2.1',
    packages: {
      '@deepseek-ai/dsh-core': {
        package: '@deepseek-ai/dsh-core',
        subpaths: ['.', './client', './legacy-api'],
        symbols: [
          { name: 'activeSession', kind: 'const' },
          { name: 'startCore', kind: 'function' },
          { name: 'removedMethod', kind: 'function' },
        ],
      },
      '@deepseek-ai/dsh-deprecated-pkg': {
        package: '@deepseek-ai/dsh-deprecated-pkg',
        subpaths: ['.'],
        symbols: [{ name: 'oldHelper', kind: 'function' }],
      },
    },
  }

  const targetSig = {
    version: '0.2.2',
    packages: {
      '@deepseek-ai/dsh-core': {
        package: '@deepseek-ai/dsh-core',
        subpaths: ['.', './client'], // ./legacy-api 消失
        symbols: [
          { name: 'activeSession', kind: 'const' },
          { name: 'startCore', kind: 'function' },
          // removedMethod 消失
        ],
      },
      // @deepseek-ai/dsh-deprecated-pkg 整个包消失
    },
  }

  const diff = diffTypeSignatures(baseSig, targetSig)
  assert.strictEqual(diff.fromVersion, '0.2.1')
  assert.strictEqual(diff.toVersion, '0.2.2')
  assert.strictEqual(diff.breakingCount, 3, '应捕获 3 处 P0 破坏性变更')

  const types = diff.changes.map((c) => c.type)
  assert.ok(types.includes('REMOVED_PACKAGE'), '捕获已移除包')
  assert.ok(types.includes('REMOVED_SUBPATH'), '捕获已移除子路径')
  assert.ok(types.includes('REMOVED_SYMBOL'), '捕获已移除符号')

  const removedSym = diff.changes.find((c) => c.type === 'REMOVED_SYMBOL')
  assert.strictEqual(removedSym.symbol, 'removedMethod')
  assert.strictEqual(removedSym.package, '@deepseek-ai/dsh-core')
})

test('synthesizeGuidesFromDiff：差分自动转换为虚拟指南，零人工文档依赖', () => {
  const mockDiff = {
    fromVersion: '0.2.1',
    toVersion: '0.2.2',
    breakingCount: 1,
    changes: [
      {
        type: 'REMOVED_SYMBOL',
        package: '@deepseek-ai/dsh-core',
        symbol: 'legacyRun',
        kind: 'function',
        severity: 'high',
        priority: 'P0',
        description: '导出符号「legacyRun」已从包「@deepseek-ai/dsh-core」中移除。',
      },
    ],
  }

  const guides = synthesizeGuidesFromDiff(mockDiff)
  assert.strictEqual(guides.length, 1)
  const g = guides[0]
  assert.strictEqual(g.version, '0.2.2')
  assert.strictEqual(g.virtual, true)
  assert.strictEqual(g.source, 'types-diff')
  assert.deepStrictEqual(g.anchors.packages, [], '只移除符号时不应生成包级锚点，否则 import 同包保留符号会误报 critical')
  assert.ok(g.anchors.members.includes('legacyRun'))
})

test('synthesizeGuidesFromDiff：移除子路径使用完整子路径锚点，移除整包才用包锚点', () => {
  const guides = synthesizeGuidesFromDiff({
    fromVersion: '0.2.1', toVersion: '0.2.2', breakingCount: 2,
    changes: [
      { type: 'REMOVED_SUBPATH', package: '@deepseek-ai/dsh-core', subpath: './legacy-api', severity: 'critical', priority: 'P0', description: '子路径移除' },
      { type: 'REMOVED_PACKAGE', package: '@deepseek-ai/dsh-old', severity: 'critical', priority: 'P0', description: '包移除' },
    ],
  })
  assert.deepStrictEqual(guides[0].anchors.packages, ['@deepseek-ai/dsh-core/legacy-api'])
  assert.deepStrictEqual(guides[0].anchors.members, [])
  assert.deepStrictEqual(guides[1].anchors.packages, ['@deepseek-ai/dsh-old'])
})

test('签名本地缓存存取闭环', () => {
  const version = '99.9.9-test-sig'
  const mockSig = { version, timestamp: 1234567, packages: {} }
  try {
    saveCachedSignature(version, mockSig)
    const loaded = loadCachedSignature(version)
    assert.deepStrictEqual(loaded, mockSig, '缓存读取与写入应严格一致')
  } finally {
    const p = path.join(process.env.HOME || '', '.cache', 'dsh-plugin-fast-adapt', 'signatures', `${version}.json`)
    try { fs.rmSync(p, { force: true }) } catch {}
  }
})

test('loadSynthesizedGuides：rootDir 生效，第五个参数不再是摆设', () => {
  // code-scan 的第五个参数（合成指南目录）此前只当布尔开关用，loadSynthesizedGuides
  // 仍读硬编码的缓存目录——传别的目录会被静默忽略。这里把指南写进自定义目录，
  // 断言只有显式传 rootDir 才读到，且默认目录读不到，钉死这条参数链。
  const dir = tmpPluginDir('synth-dir')
  try {
    const guides = [{
      version: '0.9.9',
      virtual: true,
      source: 'types-diff',
      anchors: { packages: [], members: ['legacyRun'], codes: [] },
    }]
    // 走真实写侧：writeSynthesizedGuides 必须支持 rootDir，与读侧对称。
    // 旧实现写侧硬编码默认目录，于是「能读自定义目录，但没有任何代码路径会往
    // 自定义目录写」——参数链只通了半条，测试也只能手工造文件绕过写侧。
    const written = writeSynthesizedGuides('0.9.8', guides, { rootDir: dir })
    assert.ok(written.startsWith(dir), `写侧应落进传入的 rootDir，实际 ${written}`)

    const fromCustom = loadSynthesizedGuides('0.9.8', { rootDir: dir })
    assert.strictEqual(fromCustom.length, 1, '显式 rootDir 应读到自定义目录里的合成指南')
    assert.strictEqual(fromCustom[0].source, 'types-diff')

    const fromDefault = loadSynthesizedGuides('0.9.8')
    assert.strictEqual(fromDefault.length, 0, '自定义目录不写进默认缓存时，默认目录不该凭空出现同基线文件')

    // maxVersion 仍生效：to > maxVersion 时整份丢弃
    assert.strictEqual(loadSynthesizedGuides('0.9.8', { rootDir: dir, maxVersion: '0.9.0' }).length, 0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('fetchVersionSignatureFromNpm：并发补全 @deepseek-ai/dsh-* 子包签名并容忍单个子包 404', async () => {
  const makeTarGz = (entries) => {
    const blocks = []
    for (const [name, text] of Object.entries(entries)) {
      const content = Buffer.from(text, 'utf8')
      const header = Buffer.alloc(512, 0)
      header.write(`package/${name}`, 0, 100, 'utf8')
      header.write('0000644\0', 100, 8, 'utf8')
      header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'utf8')
      header.write('0', 156, 1, 'utf8')
      const pad = (512 - (content.length % 512)) % 512
      blocks.push(header, content, Buffer.alloc(pad, 0))
    }
    blocks.push(Buffer.alloc(1024, 0))
    return zlib.gzipSync(Buffer.concat(blocks))
  }
  const rootGz = makeTarGz({
    'package.json': JSON.stringify({
      name: '@deepseek-ai/dsh',
      version: '0.2.3-alpha.99',
      dependencies: {
        '@deepseek-ai/dsh-session-store': '^0.2.3-alpha.99',
        '@deepseek-ai/dsh-missing': '0.2.3-alpha.99',
        'unrelated-pkg': '1.0.0',
      },
      types: 'dist/index.d.ts',
    }),
    'dist/index.d.ts': 'export declare function bootHost(): void;\n',
  })
  const subGz = makeTarGz({
    'package.json': JSON.stringify({
      name: '@deepseek-ai/dsh-session-store',
      version: '0.2.3-alpha.99',
      exports: { '.': './dist/index.js', './store': './dist/store.js' },
      types: 'dist/index.d.ts',
    }),
    'dist/index.d.ts': 'export interface SessionData { id: string; }\nexport declare const sessions: unknown;\n',
  })
  const mockFetch = async (url) => {
    const decoded = decodeURIComponent(url)
    if (decoded.endsWith('/@deepseek-ai/dsh/0.2.3-alpha.99')) return { ok: true, json: async () => ({ dist: { tarball: 'https://mock/root.tgz' } }) }
    if (url === 'https://mock/root.tgz') return { ok: true, arrayBuffer: async () => rootGz }
    if (decoded.endsWith('/@deepseek-ai/dsh-session-store/0.2.3-alpha.99')) return { ok: true, json: async () => ({ dist: { tarball: 'https://mock/sub.tgz' } }) }
    if (url === 'https://mock/sub.tgz') return { ok: true, arrayBuffer: async () => subGz }
    return { ok: false, status: 404 }
  }
  const res = await fetchVersionSignatureFromNpm('0.2.3-alpha.99', { fetcher: mockFetch, save: false, force: true })
  assert.ok(res.signature.packages['@deepseek-ai/dsh'], '应包含根包签名')
  assert.ok(res.signature.packages['@deepseek-ai/dsh-session-store'], '应补全 @deepseek-ai/dsh-session-store 子包签名')
  assert.ok(res.signature.packages['@deepseek-ai/dsh-session-store'].symbols.some((s) => s.name === 'SessionData'), '应提取子包导出符号 SessionData')
  assert.strictEqual(res.subpackageErrors?.length, 1, '单个缺失子包应记入 subpackageErrors 而不中断整体拉取')
})

test('虚拟指南锚点边界：只删符号不误报保留符号的 import，删子路径只命中该子路径', async () => {
  const { scanPlugin } = await import('../code-scan.mjs')
  const dir = tmpPluginDir('typesdiff-anchor-boundary')
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'vg-boundary', version: '1.0.0', main: 'src/index.js', peerDependencies: { '@deepseek-ai/dsh': '^0.3.0-rc.2' } }))
    const guides = synthesizeGuidesFromDiff({
      fromVersion: '0.2.1', toVersion: '0.2.2', breakingCount: 2,
      changes: [
        { type: 'REMOVED_SYMBOL', package: '@deepseek-ai/dsh-core', symbol: 'legacyRun', severity: 'high', priority: 'P0', description: '导出符号 legacyRun 已移除' },
        { type: 'REMOVED_SUBPATH', package: '@deepseek-ai/dsh-subagent', subpath: './legacy-api', severity: 'critical', priority: 'P0', description: '子路径 ./legacy-api 已移除' },
      ],
    })
    // 只 import 包与保留子路径：不应产生任何命中
    fs.writeFileSync(path.join(dir, 'src', 'index.js'), "import { keepMe } from '@deepseek-ai/dsh-core'\nimport { x } from '@deepseek-ai/dsh-subagent/types'\nexport function apply() { return keepMe(x) }\n")
    const clean = scanPlugin(dir, guides, { localVersion: '0.2.1', targetVersion: '0.2.2', hostInfo: null, verifyHost: false })
    assert.strictEqual(clean.findingCount, 0, `保留符号/子路径不应被报：${JSON.stringify(clean.findings)}`)

    // 真调用被移除符号 + import 被移除子路径 → 两类命中都要出现
    fs.writeFileSync(path.join(dir, 'src', 'index.js'), "import { x } from '@deepseek-ai/dsh-subagent/legacy-api'\nexport function apply() { legacyRun(x) }\n")
    const hit = scanPlugin(dir, guides, { localVersion: '0.2.1', targetVersion: '0.2.2', hostInfo: null, verifyHost: false })
    assert.ok(hit.findings.some((f) => f.kind === 'package' && f.symbol === '@deepseek-ai/dsh-subagent/legacy-api' && f.severity === 'critical'), JSON.stringify(hit.findings))
    assert.ok(hit.findings.some((f) => f.kind === 'member' && f.symbol === 'legacyRun'), JSON.stringify(hit.findings))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
