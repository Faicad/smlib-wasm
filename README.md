# smlib-wasm

SMLib / SM_API（usd-brep）的 **托管边界** wasm 封装。目的不是再包一层 API，而是让一类 bug
从「可能发生」变成「不可能发生」。

## 为什么要这个项目

现网 `smlib_standalone.wasm` 把裸 C++ 堆指针（`SmBrep*` / `SmFace*`）直接交给 JS。于是
faijs 的 `smlib-kernel` 适配器被迫在 TypeScript 里手写一个 GC：每个句柄的生死、每条失败分支
该不该 delete、每个 face 指针能不能喂给强类型 API，全靠人记账。踩错一条就是
`memory access out of bounds` / `SM 1007`，在微信端表现为**杀进程、无堆栈、每次不同**。

而 `occt-wasm` 没有这类问题，因为它在 C++ facade 里放了一层 arena：JS 拿到的是不透明索引，
不是指针。于是：

- 不存在「对已释放索引解引用」——索引查不到就是错误码；
- 最坏结果是泄漏而不是崩溃，且泄漏可观测（`shapeCount`）；
- 子形状与实体同一类型系统，没有「把 face 当 brep 传」这类类型混淆。

本项目把同一套边界移植到 smlib。

## 两条产物线

| 目标 | 产物 | 用途 |
|---|---|---|
| arena facade | `build/out/smlib_wasm.wasm` | 长期目标：替换 faijs 的手写 GC |
| raw drop-in | `build/raw*/smlib_standalone.wasm` | 与现网同导出集，只换构建方式 / EH 模型 |

### raw 的两个 EH 模型

```
node scripts/compile-smlib.mjs [--eh-model wasm|js]
node scripts/build-raw.mjs      [--eh-model wasm|js]
```

| 模型 | flags | `tag` 段 | `env.invoke_*` | 适用 |
|---|---|---|---|---|
| `wasm` | `-fwasm-exceptions` | 有 | **0** | node / web |
| `js` | `-sDISABLE_EXCEPTION_CATCHING=0` | **无** | ~236 | **微信真机** |

编译期与链接期必须用同一模型，否则 wasm-ld 报 `undefined symbol: __cpp_exception`。

**微信 iOS 不支持原生 wasm EH**：带 `tag` 段的模块在 `WXWebAssembly.instantiate` 阶段即
`CompileError: invalid wasm file`，且只在 iOS 真机复现（模拟器 / 安卓 / node 全通过）。
所以真机目标必须走 `js` 模型。

顺带查明：现网那 237 个 `invoke_*` 的根因**不是**「缺 `-fwasm-exceptions`」，而是
`link.rsp` 里**多了一条** `-sDISABLE_EXCEPTION_CATCHING=0`（emcc ≥ 4.0 默认已是原生 wasm EH）。

## 边界不变量

| | 内容 |
|---|---|
| I1 | 指针永不过境。引用一律是 `uint32_t` id |
| I2 | 每个入口都经 `resolve(id, expectedKind)`：不存在 → `ErrBadId`，类型不符 → `ErrWrongKind` |
| I3 | 子形状 slot 携带 owner 的拓扑代次；owner 拓扑一变即 `ErrStaleSubshape`，不是 UAF |
| I4 | 任何改写 owner 拓扑的操作都要 `bumpTopology` |
| I5 | id 单调递增、永不复用，不存在 ABA |
| — | C++ 异常永不出境：每个导出都 try/catch，`bad_alloc` → `ErrOom` |

详见 `facade/include/smlib_kernel.h` 头注释与 `test/p1-ownership.mjs`。

## 构建要求（系统工具链，无隔离环境）

- emsdk 5.0.3（`C:\emsdk`），`emcc` / `wasm-opt` 直调
- 系统 node（`C:\Program Files\NODEJS\node.exe`）
- usd-brep 源码树：`--usd-brep C:\my\Faicad\usd-brep`

```
node scripts/compile-smlib.mjs && node scripts/build-raw.mjs          # node/web 目标
node scripts/build-raw.mjs --eh-model js                              # 真机目标（需同模型对象）
node scripts/link.mjs                                                 # arena facade
```

### 门禁

每个目标构建完自动校验：导出 vs 现网基线零缺失、EH 形态（wasm 模型 `invoke_*==0`；
js 模型无 `tag` 段且过 3d_editor 的 iOS 特性探针）、brotli 体积。任一不过则非零退出。

## 状态

已完成：arena 内核（I1–I5 + BatchScope + graveyard + `detach`）、TS 层（brand 分型 + Scope +
三宿主 loader）、raw 双模型构建链与门禁、P0/P1 测试（14/14、18/18）、
端到端升版安装链路（faijs 0.45.18 → 3d_editor，lockstep / weapp build+audit / 根单测全过）。

未完成：mesh slot、**P2 全量 L1 面（96 个算子）**、P3 faijs 侧切换（删除 `handleRegistry.ts`、
改写 `subShapeHashOf`）、P0-b 真机三层验证。

完整进度、实测数据与执行中发现的问题见
`3d_editor/docs/plans/2026-10-29-smlib-wasm-project-plan.md` §13–§15。

## 一个必须先知道的事实

**faijs 的 npm 包不包含 vendored wasm**（`packages/core/package.json` 的 `files` 只有 `dist`）。
内容级比对 0.45.17 / 0.45.18 两个 tarball：只有 `package/package.json` 的 `version` 一行不同。
所以：

- 换 `faijs/packages/core/vendor/smlib-wasm/` 只影响 faijs 自己的 node 测试；
- 真机内核是 `3d_editor/packages/weapp/src/smlib/smlib_standalone.wasm`，**另一份，要单独换**。
