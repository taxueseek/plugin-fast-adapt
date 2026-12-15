#!/usr/bin/env node
// quick-smoke.mjs —— 纯内存 Cordis 冒烟验证（检验入口解析、Config、inject 契约与工具注册）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'

export const SLOW_IMPORT_MS = 150
export const SLOW_APPLY_MS = 50
import { removeDirSafely } from './lib/proc-env.mjs'
import { printJson, resolveEntryFile, pickExistingEntry } from './lib/scanner.mjs'
import { findGlobalDsh } from './env-doctor.mjs'
import { readPackageJsonStrict } from './lib/package-json.mjs'
import { isMainEntry } from './lib/main-entry.mjs'
import { parseCliFlags } from './lib/usage.mjs'

const BUILTIN_PROPS = new Set(['logger', 'scope', 'get', 'set', 'provide', 'accessor', 'mixin', 'runtime', 'inject', 'plugin', 'on', 'once', 'emit', 'reflect', 'fiber', 'registry', 'events'])
const DSH_SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'])

export function validateToolOutputSchemaDef(schema, label = 'output.schema') {
  const issues = []
  const visit = (node, p) => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) { issues.push(`${p}: 必须是 JSON Schema 对象`); return }
    if (Object.hasOwn(node, 'type')) {
      if (typeof node.type !== 'string' || !DSH_SCHEMA_TYPES.has(node.type)) {
        issues.push(`${p}.type=${JSON.stringify(node.type)} 不被 DSH Schema 校验器支持（仅接受单一基础类型字符串，勿写数组联合类型）`)
      }
    }
    if (node.properties && typeof node.properties === 'object') {
      for (const [k, v] of Object.entries(node.properties)) visit(v, `${p}.properties.${k}`)
    }
    if (node.items && typeof node.items === 'object') visit(node.items, `${p}.items`)
    if (Array.isArray(node.oneOf)) node.oneOf.forEach((b, i) => visit(b, `${p}.oneOf[${i}]`))
  }
  visit(schema, label)
  return issues
}

function countDeclaredParams(fn) {
  const src = Function.prototype.toString.call(fn).trim()
  if (/^(?:async\s+)?[A-Za-z_$][\w$]*\s*=>/.test(src)) return { count: 1, hasRest: false }
  const open = src.indexOf('(')
  if (open === -1) return { count: fn.length, hasRest: false }
  let depth = 0, quote = null, esc = false, close = -1
  for (let i = open; i < src.length; i++) {
    const ch = src[i]
    if (quote) {
      if (esc) { esc = false; continue }
      if (ch === '\\') { esc = true; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue }
    if (ch === '(' || ch === '[' || ch === '{') depth++
    else if (ch === ')' || ch === ']' || ch === '}') {
      depth--
      if (depth === 0 && ch === ')') { close = i; break }
    }
  }
  if (close === -1) return { count: fn.length, hasRest: false }
  const inner = src.slice(open + 1, close).trim()
  if (!inner) return { count: 0, hasRest: false }
  const parts = []
  let start = 0
  depth = 0; quote = null; esc = false
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]
    if (quote) {
      if (esc) { esc = false; continue }
      if (ch === '\\') { esc = true; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue }
    if (ch === '(' || ch === '[' || ch === '{') depth++
    else if (ch === ')' || ch === ']' || ch === '}') depth--
    else if (ch === ',' && depth === 0) {
      parts.push(inner.slice(start, i).trim())
      start = i + 1
    }
  }
  const tail = inner.slice(start).trim()
  if (tail) parts.push(tail)
  return { count: parts.length, hasRest: parts.some((p) => p.startsWith('...')) }
}

export function validateToolRegistrationDef(def) {
  const issues = []
  const name = def?.name || '<unnamed>'
  if (def?.name === 'run_code') {
    issues.push('tool name "run_code" 为 DSH PTC 保留名，不得注册或遮蔽')
  }
  if (def?.timeoutMs !== undefined && (typeof def.timeoutMs !== 'number' || !Number.isFinite(def.timeoutMs) || def.timeoutMs <= 0)) {
    issues.push(`${name}.timeoutMs 必须是正有限数`)
  }
  if (def?.output !== undefined) {
    if (!def.output || typeof def.output !== 'object' || Array.isArray(def.output)) {
      issues.push(`${name}.output 必须是包含 { schema, render, presentationMeta? } 的对象`)
      return issues
    }
    if (def.output.schema !== undefined) {
      issues.push(...validateToolOutputSchemaDef(def.output.schema, `${name}.output.schema`))
    }
    if (typeof def.output.render !== 'function') {
      issues.push(`${name}.output.render 必须是函数，DSH 0.3 签名为 (args, value) => ContentBlock[]`)
    } else {
      const { count, hasRest } = countDeclaredParams(def.output.render)
      if (!hasRest && count === 1) {
        issues.push(`${name}.output.render 仅声明 1 个参数（旧签名 (r) => string）；DSH 0.3 签名为 (args, value) => ContentBlock[]，首参实为 args 而非 value`)
      }
    }
    if (def.output.presentationMeta !== undefined && typeof def.output.presentationMeta !== 'function') {
      issues.push(`${name}.output.presentationMeta 若声明则必须是函数`)
    }
  }
  return issues
}

class MockContext {
  constructor() {
    this.services = new Map(); this.tools = new Map(); this.events = new Map()
    this.injectedList = []; this.fallbackProps = new Set(); this._injectCache = null; this.schemaViolations = []
    this.provide('logger', { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} })
    this.provide('reflect', {
      provide: (name, value) => { this.services.set(name, value); return () => this.services.delete(name) },
      get: (name) => this.services.get(name) || null,
    })
    const regTools = this.tools, schemaViolations = this.schemaViolations
    this.provide('tools', {
      register: (d) => {
        if (d?.name) {
          regTools.set(d.name, d)
          for (const msg of validateToolRegistrationDef(d)) schemaViolations.push(msg)
        }
        return () => { if (d?.name) regTools.delete(d.name) }
      },
      add: (d) => { if (d?.name) regTools.set(d.name, d) },
      get: (n) => regTools.get(n),
      getAll: () => [...regTools.values()],
      list: () => [...regTools.values()],
      include: (r) => { if (r?.getAll) for (const d of r.getAll()) if (d?.name) regTools.set(d.name, d); return () => {} },
      setRoot: () => () => {}, restrict: () => () => {},
    })
    const regCmds = new Map()
    const makeCmd = (n, desc) => { if (typeof n === 'string' && n) regCmds.set(n, desc ?? ''); return { name: n, description: desc, action: () => makeCmd(n, desc) } }
    this.provide('command', (n, d) => makeCmd(n, d))
    this.provide('commands', { register: (d) => { if (d?.name) regCmds.set(d.name, d); return () => regCmds.delete(d.name) }, list: () => [...regCmds.values()] })
    this.scope = { disposables: [], isActive: true, update: () => {}, dispose: () => {} }

    const makeFallback = () => new Proxy(function () {}, {
      get: (_, p) => (p === 'then' || p === 'catch' || p === 'finally') ? undefined : p === Symbol.toPrimitive ? () => '' : makeFallback(),
      apply: () => makeFallback(),
    })

    return new Proxy(this, {
      get: (target, prop, receiver) => {
        if (typeof prop === 'symbol') return Reflect.get(target, prop, receiver)
        if (prop === 'effect') { target.fallbackProps.add(prop); return (cb) => { if (typeof cb === 'function') try { return cb() } catch {} } }
        if (['bail', 'waterfall', 'serial', 'parallel'].includes(prop)) { target.fallbackProps.add(prop); return (ev, ...args) => target.emit(ev, ...args) }
        if (BUILTIN_PROPS.has(prop)) { if (prop in target) return Reflect.get(target, prop, receiver); target.fallbackProps.add(prop); return makeFallback() }
        if (target.services.has(prop)) {
          if (!target.declaredInjects().has(prop)) throw new Error(`cannot get property "${prop}" without inject (Cordis contract violation)`)
          return target.services.get(prop)
        }
        if (prop in target) return Reflect.get(target, prop, receiver)
        if (target.declaredInjects().has(prop)) { target.fallbackProps.add(prop); return makeFallback() }
        target.fallbackProps.add(prop)
        throw new Error(`cannot get property "${prop}" without inject (Cordis contract violation)`)
      },
    })
  }
  declaredInjects() {
    if (this._injectCache?.list !== this.injectedList) this._injectCache = { list: this.injectedList, set: new Set(Array.isArray(this.injectedList) ? this.injectedList : []) }
    return this._injectCache.set
  }
  provide(n, v) { this.services.set(n, v); this[n] = v }
  get(n) { return this.services.get(n) || null }
  on(ev, h) {
    if (!this.events.has(ev)) this.events.set(ev, [])
    this.events.get(ev).push(h)
    return () => { const l = this.events.get(ev), i = l?.indexOf(h) ?? -1; if (i !== -1) l.splice(i, 1) }
  }
  emit(ev, ...args) { for (const h of this.events.get(ev) || []) h(...args) }
}

function copyTree(src, dest) {
  const skip = new Set(['node_modules', '.git', '.trash', 'coverage', 'tmp'])
  fs.mkdirSync(dest, { recursive: true })
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (skip.has(e.name) || e.isSymbolicLink()) continue
    const s = path.join(src, e.name), d = path.join(dest, e.name)
    if (e.isDirectory()) copyTree(s, d); else fs.copyFileSync(s, d)
  }
}

export async function runQuickSmoke(pluginRoot) {
  const root = path.resolve(pluginRoot), pkgPath = path.join(root, 'package.json')
  if (!fs.existsSync(pkgPath)) throw new Error(`找不到 package.json: ${pkgPath}`)
  const pkg = readPackageJsonStrict(pkgPath)
  const entryFile = pickExistingEntry(root, pkg, resolveEntryFile(pkg)), entryPath = path.join(root, entryFile)
  if (!fs.existsSync(entryPath)) return { success: false, stage: 'entry_resolution', error: `入口文件不存在: ${entryFile}。请先构建 (pnpm run build)` }

  const ctx = new MockContext(), startTime = Date.now()
  let tmpDir = null, importMs = 0, applyMs = 0
  try {
    const makeUrl = (p) => `${pathToFileURL(p).href}?t=${Date.now()}-${Math.random().toString(36).slice(2)}`
    let mod
    const importStart = performance.now()
    try { mod = await import(makeUrl(entryPath)) }
    catch (err) {
      const hostNm = findGlobalDsh(root)?.location ? path.join(findGlobalDsh(root).location, 'node_modules') : null
      if (err?.code === 'ERR_MODULE_NOT_FOUND' && hostNm && fs.existsSync(hostNm)) {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfa-smoke-'))
        copyTree(root, tmpDir)
        fs.symlinkSync(hostNm, path.join(tmpDir, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
        mod = await import(makeUrl(path.join(tmpDir, entryFile)))
      } else throw err
    }
    importMs = Math.round((performance.now() - importStart) * 10) / 10
    const target = mod.default || mod
    if (target.inject) ctx.injectedList = Array.isArray(target.inject) ? target.inject : Object.keys(target.inject)

    const ConfigFn = target.Config || mod.Config
    let resolvedConfig = {}
    if (ConfigFn != null) {
      if (typeof ConfigFn === 'function') {
        try { const p = ConfigFn({}); if (p && typeof p === 'object') resolvedConfig = p } catch {}
      } else if (typeof ConfigFn === 'object') {
        if (!ConfigFn['~standard'] || typeof ConfigFn['~standard'].validate !== 'function') {
          return { success: false, stage: 'activation', error: `Config 导出非法：在 DSH/Cordis 宿主中，Config 必须是 Schemastery Schema 实例（含 ~standard.validate 方法）或函数。导出普通 Object 会导致宿主 resolveConfig 抛出 TypeError: Cannot read properties of undefined (reading 'validate')。` }
        }
        try { const r = ConfigFn['~standard'].validate({}); if (r?.value && typeof r.value === 'object') resolvedConfig = r.value } catch {}
      }
    }

    const isClassEntry = typeof target === 'function' && /^class\b/.test(Function.prototype.toString.call(target))
    const moduleApply = target && typeof target === 'object' && typeof target.apply === 'function' ? target.apply : null
    const applyStart = performance.now()
    if (isClassEntry) new target(ctx)
    else if (moduleApply) await moduleApply.call(target, ctx, resolvedConfig)
    else if (typeof target === 'function') await target(ctx, resolvedConfig)
    else return { success: false, stage: 'activation', error: `入口模块既未导出 apply 函数，也非函数式插件。导出类型: ${typeof target}`, pkgName: pkg.name, version: pkg.version, entry: entryFile }
    applyMs = Math.round((performance.now() - applyStart) * 10) / 10

    if (ctx.schemaViolations.length) {
      return {
        success: false, stage: 'tool_schema', error: `工具注册契约不符合 DSH 0.3 校验规则: ${ctx.schemaViolations.join('; ')}`,
        pkgName: pkg.name, version: pkg.version, entry: entryFile, undeclaredInjectAccess: [],
      }
    }
    const registered = ctx.services.get('tools')?.list() || []
    const registeredServices = [...ctx.services.keys()].filter((k) => !['logger', 'tools', 'command', 'commands', 'reflect'].includes(k))
    return {
      success: true, durationMs: Date.now() - startTime, importMs, applyMs, pkgName: pkg.name, version: pkg.version, entry: entryFile,
      injectedServices: ctx.injectedList, registeredToolsCount: registered.length,
      registeredTools: registered.map((t) => t.name).filter(Boolean), registeredServices,
      mockFallbacks: [...ctx.fallbackProps].sort(), undeclaredInjectAccess: [],
      caveat: '冒烟通过 ≠ 宿主兼容；真冷启动验证用 plugin-upgrade 的 verify-runtime.mjs',
    }
  } catch (err) {
    const msg = err?.message || String(err), isInject = /without inject|is not injected|without declaring inject/i.test(msg)
    const injectMatch = msg.match(/"([^"]+)" without inject/) || msg.match(/service ["']?([^"'\s]+)["']? is not injected/i)
    return {
      success: false, stage: isInject ? 'inject_contract' : 'runtime_execution', error: err.stack || msg,
      pkgName: pkg.name, version: pkg.version, entry: entryFile,
      undeclaredInjectAccess: isInject ? [injectMatch?.[1]].filter(Boolean) : [],
    }
  } finally { if (tmpDir) try { removeDirSafely(tmpDir) } catch {} }
}

if (isMainEntry(import.meta.url)) {
  const USAGE = '用法: node scripts/quick-smoke.mjs [<插件目录>]   # 默认当前目录；纯内存冒烟，不启动真宿主'
  const { positional, help } = parseCliFlags(process.argv.slice(2), { usage: USAGE, exitCode: 2 })
  if (help) { process.stderr.write(`${USAGE}\n`); process.exit(0) }
  runQuickSmoke(positional[0] || process.cwd()).then((r) => {
    printJson(r)
    process.stderr.write(r.success ? `\n[冒烟通过] ${r.pkgName}@${r.version} 耗时 ${r.durationMs}ms (import ${r.importMs}ms / apply ${r.applyMs}ms, 工具 ${r.registeredToolsCount})\n` : `\n[冒烟失败] 阶段: ${r.stage}\n  ${r.error}\n`)
    process.exit(r.success ? 0 : 1)
  }).catch((err) => { process.stderr.write(`执行异常: ${err.message}\n`); process.exit(1) })
}
