#!/usr/bin/env node
// host-modules.mjs —— 解析本机 DSH 宿主基类并执行真基类装载验证。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { findGlobalDsh } from './host-discovery.mjs'
import { removeDirSafely } from './proc-env.mjs'
import { readPackageJson } from './package-json.mjs'

const HOST_MODULES = [['cordis', '@deepseek-ai/cordis'], ['schemastery', '@deepseek-ai/schemastery'], ['dshLlm', '@deepseek-ai/dsh-llm']]

export function resolveHostModules() {
  const host = findGlobalDsh()
  if (!host?.location) return null
  const modules = {}
  for (const [key, pkg] of HOST_MODULES) {
    const dir = path.join(host.location, 'node_modules', ...pkg.split('/'))
    if (fs.existsSync(path.join(dir, 'package.json'))) modules[key] = { pkg, dir }
  }
  return Object.keys(modules).length ? { version: host.version, location: host.location, modules } : null
}

function packageEntry(dir) {
  const pkg = readPackageJson(dir)
  if (!pkg) return null
  const exp = pkg.exports?.['.']
  const rel = typeof exp === 'string' ? exp : exp?.default ?? exp?.import ?? pkg.module ?? pkg.main
  return rel ? path.join(dir, rel) : null
}

function copyTree(src, dest, skip = new Set(['node_modules'])) {
  fs.mkdirSync(dest, { recursive: true })
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (skip.has(e.name) || e.isSymbolicLink()) continue
    const s = path.join(src, e.name), d = path.join(dest, e.name)
    if (e.isDirectory()) copyTree(s, d, skip)
    else fs.copyFileSync(s, d)
  }
}

const CHECKS = {
  tool: (m) => {
    const out = [['导出 name', typeof m.name === 'string' && m.name.length > 0], ['声明 inject: tools', Array.isArray(m.inject) && m.inject.includes('tools')], ['apply 是函数', typeof m.apply === 'function']]
    if (typeof m.apply !== 'function') return out
    const reg = []
    try {
      m.apply({ tools: { register: (def) => { reg.push(def); return () => {} } } })
      out.push(['apply 注册了工具', reg.length > 0])
      if (reg.length) {
        const t = reg[0]
        const hasRender = typeof t.output?.render === 'function'
        out.push(['声明了 output.render', hasRender])
        if (hasRender) {
          const blocks = t.output.render({}, { text: 'ok' })
          out.push(['output.render(args, value) 返回 ContentBlock[]', Array.isArray(blocks) && blocks.every((b) => b && typeof b === 'object' && typeof b.type === 'string')])
        }
      }
    } catch (err) { out.push([`apply 执行失败：${err.message}`, false]) }
    return out
  },
  hook: (m) => [['导出 name', typeof m.name === 'string' && m.name.length > 0], ['apply 是函数', typeof m.apply === 'function']],
  service: (m, { Service }) => {
    const out = [['默认导出是类', typeof m.default === 'function']]
    if (typeof m.default !== 'function') return out
    out.push(['继承宿主 Service', m.default.prototype instanceof Service])
    try {
      const provided = []
      const inst = new m.default({ reflect: { provide: (n) => provided.push(n) } })
      out.push(['可实例化并注册服务名', typeof inst.name === 'string' && provided.includes(inst.name)])
    } catch (err) { out.push([`实例化失败：${err.message}`, false]) }
    return out
  },
  config: (m) => {
    const out = [['导出 Config', typeof m.Config === 'function']]
    try { const p = m.Config({}); out.push(['Config 能校验并填默认值', p !== null && typeof p === 'object']) }
    catch (err) { out.push([`Config 校验失败：${err.message}`, false]) }
    out.push(['apply 是函数', typeof m.apply === 'function'])
    return out
  },
  'llm-adapter': (m, { LlmAdapter }) => {
    const out = [['导出 name', typeof m.name === 'string' && m.name.length > 0], ['声明 inject: llm', Array.isArray(m.inject) && m.inject.includes('llm')], ['apply 是函数', typeof m.apply === 'function']]
    const reg = []
    try {
      m.apply({ llm: { registerAdapter: (routes, adapter) => { reg.push({ routes, adapter }); return { dispose() {}, replace() {} } } } }, typeof m.Config === 'function' ? m.Config({}) : {})
      out.push(['apply 注册了 adapter', reg.length === 1])
      if (reg.length) {
        out.push(['adapter 继承宿主 LlmAdapter', reg[0].adapter instanceof LlmAdapter])
        out.push(['注册了 provider 路由', Array.isArray(reg[0].routes) && reg[0].routes.length > 0])
      }
    } catch (err) { out.push([`apply 执行失败：${err.message}`, false]) }
    return out
  },
}

export async function verifyWithHostModules({ pluginDir, entryFile, form }) {
  const host = resolveHostModules()
  if (!host) return { available: false, reason: '本机未装 DSH 宿主（findGlobalDsh 为空）' }
  const check = CHECKS[form]
  if (!check) return { available: false, reason: `形态 ${form} 无真基类验证` }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pfa-host-verify-'))
  try {
    const nm = path.join(tmp, 'node_modules', '@deepseek-ai')
    fs.mkdirSync(nm, { recursive: true })
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    for (const { dir } of Object.values(host.modules)) fs.symlinkSync(dir, path.join(nm, path.basename(dir)), linkType)
    copyTree(pluginDir, tmp)
    const entryAbs = path.join(tmp, entryFile)
    if (!fs.existsSync(entryAbs)) return { available: true, hostVersion: host.version, success: false, checks: [], error: `入口不存在：${entryFile}` }
    let mod
    try { mod = await import(`${pathToFileURL(entryAbs).href}?t=${Date.now()}`) }
    catch (err) { return { available: true, hostVersion: host.version, success: false, checks: [], error: `入口装载失败：${err.message}` } }
    const bases = {}
    if (host.modules.cordis) bases.Service = (await import(pathToFileURL(packageEntry(host.modules.cordis.dir)).href)).Service
    if (host.modules.dshLlm) bases.LlmAdapter = (await import(pathToFileURL(packageEntry(host.modules.dshLlm.dir)).href)).LlmAdapter
    const checks = check(mod, bases).map(([name, ok, detail]) => ({ name, ok, detail: detail ?? null }))
    return { available: true, hostVersion: host.version, checks, success: checks.every((c) => c.ok), error: checks.find((c) => !c.ok)?.detail ?? null }
  } finally { removeDirSafely(tmp) }
}
