// lib/proc-env.mjs —— 子进程 git 环境净化与链接安全删除。
import fs from 'node:fs'

const INDEXED_CONFIG_NAME = /^GIT_CONFIG_(?:COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)$/u

// git 钩子注入的仓库定向变量。主工作树的 pre-commit 只给相对 GIT_INDEX_FILE=.git/index，
// 链接 worktree 给的却是绝对 GIT_DIR 与绝对 GIT_INDEX_FILE——子进程一旦继承，临时目录里的
// git init / config / commit / push 全落在调用方仓库上。2026-12-19 实录：在链接 worktree 提交
// 触发钩子自检，自检里练 git 的用例把 3 个假提交写进当前分支、推到 origin，并把 core.bare=true
// 与测试身份写进共享 config。子进程必须在自己 cwd 重新发现仓库，这些变量一律剥离
// （GIT_AUTHOR_* / GIT_COMMITTER_* 一并剥，免得覆盖临时仓库自己的提交身份）。
const REPO_REDIRECT_NAME = /^GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|PREFIX|SHALLOW_FILE|GRAFT_FILE|IMPLICIT_WORK_TREE|INTERNAL_SUPER_PREFIX|QUARANTINE_PATH|AUTHOR_(?:NAME|EMAIL|DATE)|COMMITTER_(?:NAME|EMAIL|DATE))$/u

export function diagnoseGitConfigGroup(env = process.env) {
  const raw = env.GIT_CONFIG_COUNT
  if (raw === undefined) return { broken: false, count: null, missingKeys: [] }
  const count = Number.parseInt(String(raw), 10)
  if (!Number.isFinite(count) || count < 0) return { broken: true, count: null, missingKeys: [] }
  const missingKeys = []
  for (let i = 0; i < count; i++) if (env[`GIT_CONFIG_KEY_${i}`] === undefined) missingKeys.push(`GIT_CONFIG_KEY_${i}`)
  return { broken: missingKeys.length > 0, count, missingKeys }
}

export function gitChildEnv(env = process.env) {
  const d = diagnoseGitConfigGroup(env)
  const stripped = Object.keys(env).filter((k) => REPO_REDIRECT_NAME.test(k))
  if (!d.broken && !stripped.length) return { env, repaired: false, missingKeys: [], stripped: [] }
  const cleaned = Object.fromEntries(Object.entries(env).filter(([k]) => !INDEXED_CONFIG_NAME.test(k) && !REPO_REDIRECT_NAME.test(k)))
  if (d.broken) cleaned.GIT_CONFIG_COUNT = '0'
  return { env: cleaned, repaired: d.broken, missingKeys: d.missingKeys, stripped }
}

export const cleanGitEnv = (env = process.env) => gitChildEnv(env).env

export function removeDirSafely(target) {
  let stat
  try { stat = fs.lstatSync(target) }
  catch (err) { return err?.code === 'ENOENT' ? { removed: false, kind: 'absent' } : { removed: false, kind: 'absent', error: err?.message || String(err) } }
  const kind = stat.isSymbolicLink() ? 'symlink' : stat.isDirectory() ? 'dir' : 'file'
  try {
    if (kind === 'dir') fs.rmSync(target, { recursive: true, force: true })
    else fs.unlinkSync(target)
    return { removed: true, kind }
  } catch (err) { return { removed: false, kind, error: err?.message || String(err) } }
}
