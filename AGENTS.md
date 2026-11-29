# AGENTS.md · dsh-syntax-gate

> 2026-11-29 由 `dsh-verify-gate` 改名（`dsh-write-gate` 在 npm 已被同类包占用）。
> 目录名、包名、patch id 三者现在都是 `dsh-syntax-gate`。

改这个插件时容易踩的（不重复 README）。

## 硬约束

1. **不能 import 宿主包**（`@deepseek-ai/*`）—— profile 的 `node_modules` 里解析不到，装载会直接失败。消息对象自己拼。
2. **`cordis.patch.yml` 的 insert id / name 必须等于包名**，否则静默装载不上。
3. **`tools/result` 里永不抛错**：整个回调包 try/catch。校验器炸了最多丢一次检查，绝不能弄坏用户的工具调用。
4. **只观察**：不改工具入参、不改结果、不 `reject`。要拦截请用 `tools/pre-execute` 并单独论证。
5. **别把兜底 catch 当成「校验通过」**：`runSyntaxCheck` 最外层 catch 只兜真意外；某一类校验失败必须在自己分支里返回 `ok:false`（JSON 分支已踩过，见 README「实测经验」）。
6. **校验器是异步的（2026-11-29 审计）**：`runSyntaxCheck` 用 `execFile`（Promise），**别改回 `spawnSync`** —— 同步子进程会把宿主事件循环卡住（单次上限 20s）。`tools/result` 回调也 `await` 它；队列与下一步回灌的语义不变。

## 改完要做的

```powershell
cd D:\dsh\plugins\dsh-syntax-gate
node --test                                  # 10 个用例必须全绿
# 热生效：plugin_manager set_bundle 关一次再开（或重启应用）
```

改 `package.json` 的 `bundles` 相关字段则必须重启应用。

## 发布

- 公开仓库 `xinming-chenniang/dsh-syntax-gate`；**npm `dsh-syntax-gate@0.1.0` 已发（2026-11-29）**；tag `v0.1.0` + Release 资产已建。
- 市场条目 `data/plugins/xinming-chenniang__dsh-syntax-gate.yml` 已备（fork 分支 `syntax-gate-0.1.0`），2026-12-01 09:00 定时提 PR。
- 包名**不要**改回 `dsh-verify-gate` 或 `dsh-write-gate`：两者在 npm 都已被别人占用（且都是同类件）。

## 拿不准时的判据

- **该不该加一种扩展名**：本机有没有 50ms 级的语法器？没有就别加（`.gd`/`.lua`/`.ps1` 属于这类）。
- **该不该加 lint/测试**：不加。那是各项目 `npm run check` 的活，插件只做「落盘即可判」的硬错误。
- **误报怎么降**：先看 `~/.dsh/logs` 里 `[syntax-gate] 语法错误` 行；插件只报真正的解析失败，误报通常意味着校验器调用方式不对。
