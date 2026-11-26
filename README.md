# dsh-verify-gate · AI 落盘后的语法闸门

> **出处**：2026-11-26 闸门审计 P1-D（`D:\dsh\tmp\2026-11-26-gate-audit\闸门审计与改造清单.md` §4-D）。
> **是什么**：DSH 宿主插件（无客户端）。`write` / `edit` 落盘后按扩展名做**语法级**校验，
> 失败在下一步把「文件 + 错误」注入成一条用户消息，模型当步即可修。
> **状态**：可用（0.1.0，本机自用，不发布 npm）。
> **处置**：保留。回滚 = profile 的 `bundles` 里给 `dsh-verify-gate` 加 `disabled: true`（或从数组摘掉）。
> **关联**：`tools\githooks\pre-commit`（提交时）、`tools\gate-weekly.ps1`（每周一）、`dsh-step-gate`（步数闸门，写法参照它）。

## 为什么要它

2026-11-26 审计：全workspace 19 个 git 仓有 0 个 hook，且有 19 个真代码目录**根本没有 git**
（`控制台中心`、`tools`、`ai健身助手`、`tele` …）。pre-commit 和 CI 都管不到那里，
AI 写坏一个 `.mjs` 要等下次运行才炸。这个插件补的就是「落盘那一刻」。

## 行为

| 事件 | 动作 |
|---|---|
| `tools/result`（`write` / `edit`） | 按扩展名校验：`.js/.mjs/.cjs` → `node --check`；`.py` → Python `compile()`（**不写 `__pycache__`**）；`.json` → `JSON.parse` |
| 校验失败 | 进队列（同路径只留最新，最多 5 条，10 分钟过期），不抛错、不改工具结果 |
| `agent/pre-step` | 队列非空时把最多 3 条拼成一条用户消息注入，随后清空 |
| 其它工具 / 其它扩展名 | 连读都不读（`.gd`/`.lua`/`.ps1` 本机没有快速语法器，故意不查） |

## 边界（别指望它做超过这些）

- **只查语法**，不跑 lint / 类型 / 测试 —— 那些慢，且各项目有自己的入口（`npm run check`）。
- **不拦**：不 `reject`、不改入参、不碰 `tools/pre-execute`；拦提交是 pre-commit 的事。
- **只在同回合内回灌**：错误 TTL 10 分钟，超时就丢；旧错误不会追着人跑。
- 队列不按会话隔离（插件拿不到可靠的会话字段）：一条语法错误消息可能出现在同进程另一个回合 ——
  但它是**共享文件系统上的客观事实**，误投危害小。

## 安装（本机已装）

```powershell
# 1. profile 依赖与 bundles
#    C:\Users\<你>\.dsh\profiles\desktop\package.json
#    dependencies: "dsh-verify-gate": "link:D:/dsh/plugins/dsh-verify-gate"
#    dsh.profile.bundles: 追加 "dsh-verify-gate"
# 2. 装链接
cd C:\Users\<你>\.dsh\profiles\desktop; pnpm install
# 3. 热生效：plugin_manager set_bundle（关一次再开）或重启应用
```

## 自检

```powershell
cd D:\dsh\plugins\dsh-verify-gate
node --test                     # 期望 tests 10 / pass 10 / fail 0
```

**端到端**（最省事的验证）：让 AI 写一个含语法错误的 `.mjs`，下一步它的上下文里应出现
`[语法闸门] … 解析失败` 开头的用户消息；把那文件改对再写一次，不再出现。

## 实测经验

- **兜底 catch 会吃掉 JSON 校验失败**：`JSON.parse` 的异常若落进 `runSyntaxCheck` 最外层「任何意外都不弄坏工具调用」
  的 catch，就会被判成 ok=true —— 单测第一版就是这么挂的。JSON 分支必须自己 catch 并返回 `ok:false`。
- `python -m py_compile` 会往 `__pycache__` 写 `.pyc`，把工作区弄脏；改用 `compile(source, path, 'exec')`。
