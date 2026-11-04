# smlib-wasm

SMLib / SM_API 的托管边界 wasm 封装。JS 侧只持有不透明 arena id，C++ 侧负责对象所有权、类型检查、批量释放和错误码。

## 为什么需要这个包

旧 `smlib_standalone.wasm` 把裸 C++ 堆指针（`SmBrep*` / `SmFace*` / `SmEdge*`）直接交给 JS，faijs 只能在 TypeScript 侧自行维护句柄集合和释放舞步。这种方式容易把分支漏删、类型混用或已释放指针再次使用，错误在微信端可能表现为杀进程且没有稳定堆栈。

本包把所有权收回到 C++ wasm arena：

- JS 只拿到 `uint32_t` branded id，拿不到裸指针；
- 不存在的槽位、类型不符或重复释放返回明确错误码；
- `releaseExcept(keep)` / `releaseAll()` 在 C++ 侧批量回收；
- 瞬时 Face / Edge 不进入 JS 持久句柄表，Solid / Mesh 的生命周期由运行时缓存显式管理。

## 两个 EH 产物

| 产物 | EH 模型 | 适用宿主 | 关键约束 |
|---|---|---|---|
| `wasm/smlib_wasm.wasm` | native wasm EH（`-fwasm-exceptions`） | Node / web | `env.invoke_*=0`，无 cxa/setThrew 导入 |
| `wasm/smlib_wasm.js-eh.wasm` | JS EH（`-sDISABLE_EXCEPTION_CATCHING=0`） | 微信 / iOS | 无 wasm `tag` 段；宿主提供 `invoke_*` 与最小 C++ EH stub |

编译期和链接期必须使用同一 EH 模型；两种模型的 object 目录和输出目录分离，不能混用。

微信 iOS 不接受带原生 EH `tag` 段的模块，因此小程序打包脚本固定选择 JS EH 产物；Node / web 测试使用 native EH 产物。

## 边界不变量

| 不变量 | 说明 |
|---|---|
| I1 | C++ 裸指针永不出现在 JS 接口中；引用一律为 `uint32_t` id |
| I2 | 入口按期望类型解析 id；死槽 / 错类型返回错误码 |
| I3 | borrowed Face / Edge / Curve 由 owner 拓扑代次保护，owner 释放后不可再按旧 id 使用 |
| I4 | C++ 异常不跨 wasm 边界抛出；导出层捕获并转换为错误码 |
| I5 | JS 持久注册表只跟踪真正由 JS 保留的 Solid / Mesh；临时拓扑对象不进入持久表 |

实现约束见 `facade/include/smlib_kernel.h`、`test/p0-smoke.mjs` 与 `test/p1-ownership.mjs`。

## 构建要求

- emsdk / emcc / wasm-opt 可执行；脚本默认使用 `C:\emsdk\upstream\emscripten\emcc.bat` 与 `C:\emsdk\upstream\bin\wasm-opt.exe`，也可用 CLI 参数覆盖。
- Node >= 20。
- usd-brep SMLib / SM_API 源码树默认位于 `C:\my\Faicad\usd-brep`，可用 `--usd-brep` 覆盖。

```bash
npm run build:obj          # 默认编译 native EH 对象到 build/obj
npm run build:wasm         # native EH 链接、压缩、门禁，并复制到 wasm/smlib_wasm.wasm
npm run build:wasm:js      # JS EH 链接、压缩、门禁，并复制到 wasm/smlib_wasm.js-eh.wasm
npm run build:ts           # 编译 ts/src -> dist
```

每个链接目标自动执行门禁：native 产物不得含 `invoke_*` / cxa / setThrew 导入；JS EH 产物不得含 wasm `tag` 段；brotli 体积不得超过脚本内上限。

## 测试

```bash
npm test          # Node native EH p0 冒烟 + p1 所有权 / graveyard / UAF 直测
npm run test:js-eh
```

## 包形态

`package.json` 的 `files` 仅包含 `dist` 与 `wasm`；构建脚本、facade 源码和测试不进入发布 tarball。faijs core 不把 wasm 作为 runtime dependency，避免 tarball 内嵌大二进制；宿主安装图通过上层项目解析 `@faicad/smlib-wasm` 的 `./wasm` 与 `./wasm/js-eh` 子路径导出。
