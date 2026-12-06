// lib/peer-fix.mjs —— 把宿主核心包从 dependencies 挪进 peerDependencies（纯函数计划）。
export const PEER_ONLY_PACKAGES = [
  'cordis', 'schemastery', 'cosmokit',
  '@deepseek-ai/dsh', '@deepseek-ai/cordis', '@deepseek-ai/schemastery', '@deepseek-ai/cosmokit',
]

export const VENDOR_RESCOPE_MAP = {
  cordis: '@deepseek-ai/cordis',
  cosmokit: '@deepseek-ai/cosmokit',
  schemastery: '@deepseek-ai/schemastery',
  '@cordisjs/plugin-loader': '@deepseek-ai/cordis-plugin-loader',
  '@cordisjs/plugin-include': '@deepseek-ai/cordis-plugin-include',
  '@cordisjs/plugin-group': '@deepseek-ai/cordis-plugin-group',
  '@cordisjs/plugin-timer': '@deepseek-ai/cordis-plugin-timer',
  '@cordisjs/plugin-hmr': '@deepseek-ai/cordis-plugin-hmr',
  '@cordisjs/plugin-logger-console': '@deepseek-ai/cordis-plugin-logger-console',
}

export const isHostSuitePackage = (name) => name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-')

export function planPeerFix(pkg) {
  const deps = pkg?.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {}
  const moves = Object.keys(deps).filter((n) => PEER_ONLY_PACKAGES.includes(n)).map((name) => ({
    package: name,
    from: `dependencies.${name} @ ${deps[name]}`,
    to: `peerDependencies.${name} @ ${deps[name]}`,
    why: '宿主核心包写进 dependencies 会产生 vendored 多实例污染（两份副本的 instanceof 互不认识）',
  }))
  if (!moves.length) return { moves: [], files: {}, description: '无需修补' }
  const next = JSON.parse(JSON.stringify(pkg))
  next.peerDependencies = { ...next.peerDependencies }
  next.devDependencies = { ...next.devDependencies }
  for (const m of moves) {
    const range = next.dependencies[m.package]
    delete next.dependencies[m.package]
    if (next.peerDependencies[m.package] === undefined) next.peerDependencies[m.package] = range
    if (next.devDependencies[m.package] === undefined) next.devDependencies[m.package] = range
  }
  if (!Object.keys(next.dependencies).length) delete next.dependencies
  return {
    moves,
    files: { 'package.json': `${JSON.stringify(next, null, 2)}\n` },
    description: `把 ${moves.length} 个宿主核心包从 dependencies 挪进 peerDependencies（devDependencies 保留开发期类型支持）`,
  }
}
