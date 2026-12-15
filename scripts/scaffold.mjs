#!/usr/bin/env node
// scaffold.mjs —— 五形态插件脚手架：生成最小可运行包并自动跑冒烟与真基类装载验证。
import fs from 'node:fs'
import path from 'node:path'
import { printJson } from './lib/scanner.mjs'
import { candidateGlobalRoots } from './env-doctor.mjs'
import { runQuickSmoke } from './quick-smoke.mjs'
import { verifyWithHostModules } from './lib/host-modules.mjs'
import { readPackageJson } from './lib/package-json.mjs'
import { isMainEntry } from './lib/main-entry.mjs'

const FORMS = ['tool', 'hook', 'service', 'config', 'llm-adapter']
const SMOKEABLE_FORMS = new Set(['tool', 'hook'])
const KEBAB_RE = /^[a-z]([a-z0-9]*(-[a-z0-9]+)*)?$/

export class UsageError extends Error {}

export function projectNames(namespace, name) {
  const base = `${namespace}-${name}`
  const camel = base.split('-').map((s, i) => (i ? s[0].toUpperCase() + s.slice(1) : s)).join('')
  const pascal = camel[0].toUpperCase() + camel.slice(1)
  return {
    coordinate: `${namespace}/${name}`, packageName: `@${namespace}/dsh-${name}`,
    pluginNames: [name], loaderIds: [base], services: [`${camel}Index`],
    tools: [`${base.replace(/-/g, '_')}_query`], commands: [base], skills: [base],
    skillProviders: [`${base}-filesystem`], events: [`${base}/ready`],
    settingsNamespaces: [base], routes: [{ kind: 'exact', path: `/api/plugins/${base}/query` }],
    base, camel, pascal,
  }
}

function validateCoordinate(coord) {
  const slash = coord.indexOf('/')
  if (slash === -1 || slash !== coord.lastIndexOf('/')) throw new UsageError(`coordinate 必须是 <namespace>/<name> 形式，实得「${coord}」`)
  const namespace = coord.slice(0, slash), name = coord.slice(slash + 1)
  if (!KEBAB_RE.test(namespace)) throw new UsageError(`namespace 须为小写 kebab，实得「${namespace}」`)
  if (!KEBAB_RE.test(name)) throw new UsageError(`name 须为小写 kebab，实得「${name}」`)
  return { namespace, name }
}

export function detectHarnessVersion({ env = process.env, platform = process.platform } = {}) {
  for (const root of candidateGlobalRoots({ env, platform })) {
    const pkg = readPackageJson(path.join(root, '@deepseek-ai', 'dsh'))
    if (pkg?.version) return pkg.version
  }
  return null
}

const FORM_DESC = {
  tool: '模型可调用工具插件（raw JSON Schema 注册）',
  hook: '钩子插件（waterfall 语义拦截扩展点）',
  service: '服务插件（向其他插件通过 ctx 提供能力）',
  config: '配置插件（Schemastery 校验）',
  'llm-adapter': 'LLM adapter 插件（接入新模型 provider）',
}

const packageJsonTemplate = (n, form, hv) => JSON.stringify({
  name: n.packageName, version: '0.1.0',
  description: `DSH ${FORM_DESC[form]}。由 dsh-plugin-fast-adapt scaffold 生成（针对 dsh-v${hv || 'unknown'}）`,
  license: 'MIT', type: 'module', main: './lib/index.js',
  exports: { '.': './lib/index.js', './package.json': './package.json' },
  files: ['lib', 'cordis.patch.yml'],
  dsh: { bundle: { patch: './cordis.patch.yml' } },
  engines: { node: '^24.22.3 || >=26.13.1' },
  keywords: ['deepseek-harness', 'dsh', 'cordis', form],
}, null, 2) + '\n'

const namingManifestTemplate = (n) => JSON.stringify({
  schemaVersion: 1, policy: 'dsh-plugin-naming/v1',
  plugin: { namespace: n.coordinate.split('/')[0], name: n.pluginNames[0], coordinate: n.coordinate, packageName: n.packageName },
  names: { pluginNames: n.pluginNames, loaderIds: n.loaderIds, services: n.services, tools: n.tools, commands: n.commands, skills: n.skills, skillProviders: n.skillProviders, events: n.events, settingsNamespaces: n.settingsNamespaces, routes: n.routes },
}, null, 2) + '\n'

const patchYmlTemplate = (n) => `# ${n.coordinate} 挂载层（bundle patch）\n- insert:\n    - id: ${n.loaderIds[0]}\n      name: '${n.packageName}'\n`

function entryTemplate(form, n) {
  if (form === 'tool') return `export const name = '${n.pluginNames[0]}'\nexport const inject = ['tools']\n\nexport function apply(ctx) {\n  ctx.tools.register({\n    name: '${n.tools[0]}',\n    description: '把传入的文本原样回显，验证插件装载与工具调用链路。',\n    parameters: { type: 'object', properties: { text: { type: 'string', description: '要回显的文本' } }, required: ['text'] },\n    output: { schema: { type: 'object', properties: { text: { type: 'string' } } }, render: (_args, d) => [{ type: 'text', text: d.text }] },\n    async execute(args) { return { text: args.text } },\n  })\n}\n`
  if (form === 'hook') return `export const name = '${n.pluginNames[0]}'\n\nexport function apply(ctx) {\n  ctx.on('tools/pre-execute', async (exec, next) => {\n    ctx.logger.info('${n.pluginNames[0]}: 拦截到工具调用 %s', exec.name ?? '(未命名)')\n    return next()\n  })\n}\n`
  if (form === 'service') return `import { Service } from '@deepseek-ai/cordis'\n\nexport default class ${n.pascal}Service extends Service {\n  static inject = []\n  constructor(ctx) { super(ctx, '${n.camel}Index') }\n  format(text) { return String(text ?? '').trim() }\n}\n`
  if (form === 'config') return `import Schema from '@deepseek-ai/schemastery'\n\nexport const name = '${n.pluginNames[0]}'\nexport const Config = Schema.object({ greeting: Schema.string().default('Hello') })\nexport function apply(ctx, config) {\n  ctx.logger.info('${n.pluginNames[0]}: greeting = %s', config.greeting)\n}\n`
  return `import { LlmAdapter, LlmError, attributionHeaders } from '@deepseek-ai/dsh-llm'\nimport Schema from '@deepseek-ai/schemastery'\n\nexport const name = '${n.pluginNames[0]}'\nexport const inject = ['llm']\nexport const Config = Schema.object({\n  apiKey: Schema.string().role('secret'),\n  baseUrl: Schema.string().default('https://api.openai.com/v1'),\n  model: Schema.string().default('gpt-4o-mini'),\n})\n\nexport class ${n.pascal}Adapter extends LlmAdapter {\n  constructor(options) { super(); this.options = options }\n  providerInfo(provider) { return { id: provider, name: provider } }\n  async *stream(options) {\n    const baseUrl = String(this.options.baseUrl ?? 'https://api.openai.com/v1').replace(/\\/+$/, '')\n    let res\n    try {\n      res = await fetch(baseUrl + '/chat/completions', {\n        method: 'POST',\n        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + String(this.options.apiKey ?? ''), ...attributionHeaders() },\n        body: JSON.stringify({ model: options.model ?? this.options.model, messages: options.messages, stream: true }),\n        signal: options.signal,\n      })\n    } catch (err) {\n      if (options.signal?.aborted) throw new LlmError('请求已中止', 'ABORTED')\n      throw new LlmError('传输失败：' + err.message, 'TRANSPORT')\n    }\n    if (!res.ok) throw new LlmError('provider 返回 HTTP ' + res.status, 'PROVIDER_HTTP', res.status)\n    const reader = res.body.getReader(), decoder = new TextDecoder()\n    let buffer = '', text = '', index = 0\n    while (true) {\n      const { done, value } = await reader.read()\n      if (done) break\n      buffer += decoder.decode(value, { stream: true })\n      const lines = buffer.split('\\n'); buffer = lines.pop() ?? ''\n      for (const line of lines) {\n        const t = line.trim()\n        if (!t.startsWith('data:')) continue\n        const d = t.slice(5).trim()\n        if (d === '[DONE]') continue\n        try {\n          const delta = JSON.parse(d).choices?.[0]?.delta\n          if (typeof delta?.content === 'string' && delta.content) { text += delta.content; yield { type: 'text-delta', index, text: delta.content } }\n        } catch {}\n      }\n    }\n    if (text) { yield { type: 'block-start', index, blockType: 'text' }; yield { type: 'block-end', index, block: { type: 'text', text } } }\n    yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } }\n    yield { type: 'finish', reason: { kind: 'stop' } }\n  }\n}\n\nexport function apply(ctx, config) {\n  ctx.llm.registerAdapter(['${n.base}'], new ${n.pascal}Adapter(config))\n}\n`
}

const readmeTemplate = (n, form, hv) => `# ${n.packageName}\n\nDSH ${form} 形态插件，针对 dsh-v${hv || 'unknown'}。\n\n- \`lib/index.js\` — 入口\n- \`cordis.patch.yml\` — 挂载层\n- \`dsh-plugin.naming.json\` — 命名声明\n\n写完能力后运行 \`node <fast-adapt>/scripts/write-gate.mjs .\` 过体检门（刚生成完可加 \`--skip-smoke\` 免重复冒烟）。\n`

export async function scaffoldPlugin({ coordinate, form, outDir, harnessVersion = undefined, autoSmoke = true } = {}) {
  if (!FORMS.includes(form)) throw new UsageError(`--form 必须是 ${FORMS.join(' | ')} 之一，实得「${form}」`)
  const { namespace, name } = validateCoordinate(coordinate), names = projectNames(namespace, name)
  const resolvedOut = path.resolve(outDir || path.join(process.cwd(), `dsh-${name}`))
  if (fs.existsSync(resolvedOut) && fs.readdirSync(resolvedOut).length > 0) throw new UsageError(`目标目录已存在且非空，拒绝覆盖: ${resolvedOut}`)
  const detected = harnessVersion === undefined ? detectHarnessVersion() : harnessVersion
  const files = [
    ['package.json', packageJsonTemplate(names, form, detected)],
    ['lib/index.js', entryTemplate(form, names)],
    ['cordis.patch.yml', patchYmlTemplate(names)],
    ['dsh-plugin.naming.json', namingManifestTemplate(names)],
    ['README.md', readmeTemplate(names, form, detected)],
    ['.gitignore', 'node_modules/\n.pfa-backup/\n'],
  ]
  for (const [rel, content] of files) {
    const abs = path.join(resolvedOut, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, content)
  }
  let smoke = null
  if (autoSmoke && SMOKEABLE_FORMS.has(form)) {
    const r = await runQuickSmoke(resolvedOut)
    smoke = { run: true, success: r.success, durationMs: r.durationMs ?? null, registeredTools: r.registeredTools ?? [], injectedServices: r.injectedServices ?? [], mockFallbacks: r.mockFallbacks ?? [], error: r.error ?? null }
  }
  const hostVerify = await verifyWithHostModules({ pluginDir: resolvedOut, entryFile: 'lib/index.js', form })
  return {
    coordinate: names.coordinate, form, outDir: resolvedOut, harnessVersion: detected,
    files: files.map(([rel]) => rel),
    naming: { packageName: names.packageName, loaderIds: names.loaderIds, tools: names.tools, services: names.services },
    smoke, hostVerify,
    nextSteps: [
      '写完能力后跑: node scripts/write-gate.mjs <outDir>  # 出生证：冒烟＋启用就绪＋五维体检＋指南核查（刚生成完可加 --skip-smoke 免重复冒烟）',
      'node scripts/env-doctor.mjs <outDir>  # 单看启用就绪度',
      '上游 validate-names / query-registry 做完整命名校验（可选联网）',
    ],
  }
}

if (isMainEntry(import.meta.url)) {
  const USAGE = '用法: node scripts/scaffold.mjs <namespace>/<name> --form tool|hook|service|config|llm-adapter [--out <dir>] [--harness <version>] [--no-smoke]'
  try {
    const argv = process.argv.slice(2), pos = [], flags = {}
    if (argv.includes('--help') || argv.includes('-h')) { process.stderr.write(`${USAGE}\n`); process.exit(0) }
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i]
      if (['--form', '--out', '--harness'].includes(a)) { const v = argv[++i]; if (v === undefined) throw new UsageError(`${a} 缺少值`); flags[a.slice(2)] = v }
      else if (a === '--no-smoke') flags.noSmoke = true
      else if (a.startsWith('--')) throw new UsageError(`未知参数「${a}」，支持 --form/--out/--harness/--no-smoke`)
      else pos.push(a)
    }
    if (pos.length !== 1) throw new UsageError(USAGE)
    const r = await scaffoldPlugin({ coordinate: pos[0], form: flags.form, outDir: flags.out, harnessVersion: flags.harness, autoSmoke: !flags.noSmoke })
    printJson(r)
    if (r.smoke && !r.smoke.success) { process.stderr.write(`冒烟失败: ${r.smoke.error}\n`); process.exit(1) }
    if (r.hostVerify?.available && !r.hostVerify.success) { process.stderr.write(`真基类装载失败: ${r.hostVerify.error || ''}\n`); process.exit(1) }
  } catch (err) {
    process.stderr.write(err instanceof UsageError ? `用法错误: ${err.message}\n` : `失败: ${err.stack || err.message}\n`)
    process.exit(err instanceof UsageError ? 2 : 1)
  }
}
