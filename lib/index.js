/**
 * dsh-syntax-gate —— AI 落盘之后的**语法闸门**（2026-11-26 闸门审计 P1-D）
 *
 * 为什么存在：全workspace 的闸门都挂在「提交时 / 每周一 / 人记得跑」上，
 * 而 AI 实际是在**无 git 的目录**里写代码（`控制台中心`、`tools`、`ai健身助手` … 19 个）。
 * 这些地方 pre-commit 管不到，语法错了下一次运行才炸。
 *
 * 做什么：
 *   `tools/result` 观察：write / edit / apply_patch 落盘后，按扩展名做**语法级**校验
 *     .js/.mjs/.cjs → `node --check`；.py → Python `compile()`（不落 __pycache__）；.json → JSON.parse
 *   失败不抛错（插件绝不弄坏工具调用），把「文件 + 错误首行」放进队列；
 *   `agent/pre-step` 在下一步把队列拼成一条用户消息注入，模型当步即可修。
 *
 * 边界（故意做窄）：
 *   - 只做**语法**，不跑 lint / 测试 / 类型检查（那些慢，且有各自的入口）；
 *   - 只在**同一个回合内**回灌：队列 TTL 10 分钟、最多 5 条，超时就丢（旧错误不追着人跑）；
 *   - 不拦、不改工具入参、不碰 `tools/pre-execute`；拦截留给 pre-commit 与人工。
 *
 * 零依赖：不 import 宿主包（profile 里解析不到）。消息对象自己拼，口径同 dsh-step-gate
 * （会话日志校验只要求 `{ id, role, content, source: { kind } }`）。
 */
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { extname, resolve } from 'node:path'

/** 稳定插件名（必须与 `cordis.patch.yml` 的 insert id 一致）。 */
export const name = 'dsh-syntax-gate'

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  timeoutMs: 20000,
  maxBytes: 8 * 1024 * 1024,
  maxQueued: 5,
  ttlMs: 10 * 60 * 1000,
  skipDirs: ['node_modules', '.git', 'dist', 'build', 'coverage', '__pycache__', '.venv', 'venv', '.next', '.nuxt', '_trash'],
})

/**
 * 只认「写文件」的工具；其余工具连读都不读。
 * `apply_patch` 是 DSH 0.3.0 起的文件编辑工具（`*** Begin Patch` / `*** Update File:` 格式），
 * 一次调用可能改多个文件，所以路径提取走 extractPaths 而不是 extractPath。
 */
export const WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch'])

/** 语法校验支持的扩展名（其余一律放行：GDScript / Lua / PS1 本机没有快速语法器）。 */
export const EXT_KINDS = new Map([
  ['.js', 'node'],
  ['.mjs', 'node'],
  ['.cjs', 'node'],
  ['.py', 'python'],
  ['.json', 'json'],
])

export function normalizeConfig(raw) {
  const cfg = { ...DEFAULT_CONFIG, skipDirs: [...DEFAULT_CONFIG.skipDirs] }
  if (raw === undefined || raw === null || typeof raw !== 'object') return cfg
  if (typeof raw.enabled === 'boolean') cfg.enabled = raw.enabled
  for (const key of ['timeoutMs', 'maxBytes', 'maxQueued', 'ttlMs']) {
    const value = raw[key]
    if (Number.isSafeInteger(value) && value > 0) cfg[key] = value
  }
  if (Array.isArray(raw.skipDirs)) {
    const dirs = raw.skipDirs.filter((d) => typeof d === 'string' && d.length > 0)
    if (dirs.length > 0) cfg.skipDirs = dirs
  }
  return cfg
}

/** 从工具入参里取被写的文件路径（DSH 的 write/edit 用 file_path）。 */
export function extractPath(exec) {
  const args = exec?.arguments ?? exec?.args ?? exec?.input
  if (args === null || args === undefined) return ''
  const raw = typeof args === 'string' ? safeJson(args) : args
  if (!raw || typeof raw !== 'object') return ''
  const value = raw.file_path ?? raw.filePath ?? raw.path ?? raw.file
  return typeof value === 'string' ? value : ''
}

function safeJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    // 入参不是 JSON 就当作没有路径；这是探测式解析，吞掉是正确行为
    return null
  }
}

/** `apply_patch` 的补丁正文（0.3.0 的入参字段是 patch；兼容几个同义名）。 */
export function extractPatchText(exec) {
  const args = exec?.arguments ?? exec?.args ?? exec?.input
  if (args === null || args === undefined) return ''
  const raw = typeof args === 'string' ? safeJson(args) : args
  if (!raw || typeof raw !== 'object') return ''
  const value = raw.patch ?? raw.patchText ?? raw.patch_text ?? raw.input
  return typeof value === 'string' ? value : ''
}

const PATCH_FILE_RE = /^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm
const PATCH_MOVE_RE = /^\*\*\* Move to: (.+)$/gm

/**
 * 从 `apply_patch` 补丁正文里抽出被改的路径（一次可能多个文件）。
 * 只认标准头行；抽不到就返回空数组，调用方按「没有可校验对象」跳过。
 * 注意：补丁里的相对路径相对宿主进程 cwd，不是会话 cwd；解析不到就由 shouldCheck 跳过，不误报。
 */
export function extractPatchPaths(exec) {
  const text = extractPatchText(exec)
  if (!text) return []
  const paths = []
  for (const re of [PATCH_FILE_RE, PATCH_MOVE_RE]) {
    re.lastIndex = 0
    let match
    while ((match = re.exec(text)) !== null) {
      const raw = match[1].trim().replace(/^["']|["']$/g, '')
      if (raw) paths.push(raw)
    }
  }
  return [...new Set(paths)]
}

/** 一次工具调用涉及的所有写路径（apply_patch 多文件；write/edit 单文件；非写工具一律空）。 */
export function extractPaths(exec) {
  const toolName = String(exec?.name ?? '')
  if (!WRITE_TOOLS.has(toolName)) return []
  if (toolName === 'apply_patch') {
    const paths = extractPatchPaths(exec)
    return paths.length > 0 ? paths : [extractPath(exec)].filter(Boolean)
  }
  const single = extractPath(exec)
  return single ? [single] : []
}

export function kindOf(filePath) {
  return EXT_KINDS.get(extname(String(filePath)).toLowerCase()) ?? ''
}

/** 该不该查：扩展名认识、文件存在、不在跳过目录、体积没超。 */
export function shouldCheck(filePath, cfg) {
  if (!filePath || typeof filePath !== 'string') return false
  const kind = kindOf(filePath)
  if (!kind) return false
  const normalized = filePath.replace(/\\/g, '/').toLowerCase()
  for (const dir of cfg.skipDirs) {
    if (normalized.includes(`/${String(dir).toLowerCase()}/`)) return false
  }
  try {
    const stat = statSync(filePath)
    if (!stat.isFile() || stat.size > cfg.maxBytes) return false
  } catch {
    // 文件不存在 / 无权限：没有可校验对象
    return false
  }
  return true
}

/** 首行非空、截断到 ~300 字符的错误摘要（注入消息用）。 */
export function summarizeError(stderr) {
  const lines = String(stderr ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const picked = lines.find((line) => /Error|错误|line \d/i.test(line)) ?? lines[0] ?? '未知错误'
  return picked.length > 300 ? `${picked.slice(0, 300)}…` : picked
}

/**
 * 跑一次子进程（异步）：**不阻塞事件循环** —— 校验器跑几百毫秒也不该把宿主其它工作卡住。
 * 返回 `{ status, stdout, stderr, error, timedOut }`；`error` 只表示「没跑起来/超时」，与退出码无关。
 */
function runProcess(command, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { encoding: 'utf8', timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ status: 0, stdout: stdout ?? '', stderr: stderr ?? '', error: null, timedOut: false });
          return;
        }
        // 退出码非 0：这是「校验失败」，不是「没跑起来」
        if (typeof error.code === 'number') {
          resolve({ status: error.code, stdout: stdout ?? '', stderr: stderr ?? '', error: null, timedOut: false });
          return;
        }
        const timedOut = error.killed === true || error.code === 'ETIMEDOUT';
        resolve({ status: null, stdout: stdout ?? '', stderr: stderr ?? '', error, timedOut });
      },
    );
  });
}

/**
 * 跑一次语法校验（异步）。返回 `{ ok, kind, error }`，**永不抛错**。
 * 校验器缺失（本机没 python）时按 ok 处理并在 error 里说明 —— 不假装通过，但也不阻塞。
 */
export async function runSyntaxCheck(filePath, cfg = DEFAULT_CONFIG) {
  const kind = kindOf(filePath)
  if (!kind) return { ok: true, kind, error: '' }
  try {
    if (kind === 'json') {
      try {
        JSON.parse(readFileSync(filePath, 'utf8'))
        return { ok: true, kind, error: '' }
      } catch (error) {
        // JSON 解析失败就是校验失败：不能落到下面的兜底 catch 里被当成「无关异常」
        return { ok: false, kind, error: summarizeError(String(error?.message ?? error)) }
      }
    }
    if (kind === 'node') {
      const out = await runProcess(process.execPath, ['--check', filePath], cfg.timeoutMs)
      if (out.error) {
        return { ok: true, kind, error: out.timedOut ? `校验超时（${cfg.timeoutMs}ms），已跳过` : `校验器没跑起来：${out.error.message}` }
      }
      if (out.status === 0) return { ok: true, kind, error: '' }
      return { ok: false, kind, error: summarizeError(out.stderr || out.stdout) }
    }
    // python：用 compile() 而不是 py_compile —— 后者会往 __pycache__ 里写文件
    const code = 'import sys;src=open(sys.argv[1],"rb").read();compile(src,sys.argv[1],"exec")'
    const out = await runProcess('python', ['-c', code, filePath], cfg.timeoutMs)
    if (out.error && out.error.code === 'ENOENT') {
      return { ok: true, kind, error: '本机没有 python，跳过 .py 校验' }
    }
    if (out.error) {
      return { ok: true, kind, error: out.timedOut ? `校验超时（${cfg.timeoutMs}ms），已跳过` : `校验器没跑起来：${out.error.message}` }
    }
    if (out.status === 0) return { ok: true, kind, error: '' }
    return { ok: false, kind, error: summarizeError(out.stderr || out.stdout) }
  } catch (error) {
    // 任何意外都不该弄坏工具调用：当作通过，只留日志
    return { ok: true, kind, error: `校验异常（已忽略）：${error?.message ?? error}` }
  }
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value
  for (const inner of Object.values(value)) deepFreeze(inner)
  return Object.freeze(value)
}

/** 拼一条用户角色消息（口径同 dsh-step-gate 的 gateMessage）。 */
export function gateMessage(text) {
  return deepFreeze({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: name, form: 'syntax-gate' },
  })
}

/** 失败的注入正文：文件 + 错误，加一句「先修好再继续」。 */
export function failText(entries) {
  const lines = ['[语法闸门] 刚写入的文件**解析失败**，文件现在跑不起来，先修好再继续：']
  for (const entry of entries) lines.push(`- ${entry.path}：${entry.error}`)
  lines.push('（这是硬错误，不是风格问题；改完不用回报，继续原来的任务。）')
  return lines.join('\n')
}

export function apply(ctx, rawConfig) {
  const cfg = normalizeConfig(rawConfig)
  if (!cfg.enabled) return

  /** 待回灌队列：同一路径只留最新一条，最多 maxQueued 条。 */
  const queue = []
  const log = (level, ...args) => {
    try {
      ctx?.logger?.[level]?.(...args)
    } catch {
      // 宿主 logger 不可用不算错
    }
  }

  function remember(filePath, error) {
    const now = Date.now()
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      if (queue[i].path === filePath) queue.splice(i, 1)
    }
    queue.push({ path: filePath, error, at: now })
    while (queue.length > cfg.maxQueued) queue.shift()
  }

  function takeFresh() {
    const now = Date.now()
    const fresh = []
    for (const entry of queue) {
      if (now - entry.at <= cfg.ttlMs) fresh.push(entry)
    }
    queue.length = 0
    return fresh.slice(0, 3)
  }

  // 落盘后校验（只观察，不抛错、不改结果）；异步子进程，不阻塞事件循环
  ctx.on('tools/result', async (exec) => {
    try {
      if (!WRITE_TOOLS.has(String(exec?.name ?? ''))) return
      for (const filePath of extractPaths(exec)) {
        if (!shouldCheck(filePath, cfg)) continue
        const absolute = resolve(filePath)
        const result = await runSyntaxCheck(absolute, cfg)
        if (!result.ok) {
          remember(absolute, result.error)
          log('warn', `[syntax-gate] 语法错误：${absolute} —— ${result.error}`)
        }
      }
    } catch (error) {
      log('warn', `[syntax-gate] 校验流程异常（已忽略）：${error?.message ?? error}`)
    }
  })

  // 下一步把错误回灌给模型（不拦、不 reject）
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    if (payload.signal?.aborted === true) return decision
    const entries = takeFresh()
    if (entries.length === 0) return decision
    return { ...decision, messages: [...decision.messages, gateMessage(failText(entries))] }
  })
}
