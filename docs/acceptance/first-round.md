# 首轮最小工程验证记录

日期：2026-12-03。范围：S0 桌面子集。本文记录本机事实，不将完整 AT 项目、G0、G1 或正式发行标为通过。

模板迁移说明：本文保留首轮计数器模板的历史结果与摘要；该模板源码已删除，当前默认模板和 CI 编译入口均为 `templates/miniprogram/base`。下文旧模板命令仅记录当时操作，不作为当前复验入口。

## 1. 实际环境

- 系统：Darwin 21.6.0，macOS 12，x64。
- 全局 Node 20.19.6 未被覆盖；安装、检查与打包使用隔离 Node **22.23.5**、pnpm **10.34.9**。
- 官方 DMCC：`@dimina/compiler` **1.3.3**，ESM CLI。
- Electron **40.10.6**、Monaco **0.58.0**、React **19.3.1**、TypeScript **6.0.3**。
- TypeScript 7 已移除当前实现依赖的 JS 编译器 API，因而固定 6.0.3；并非忽略类型检查。
- Web 资源：`@dimina-kit/devkit` **0.2.0** 的静态容器快照。上游提交与输入摘要见 `toolchains/manifest.json` 和生成的 `dist/preview/runtime/provenance.json`。
- 未建立 Git 仓库、提交或远程发布；代码以当前本地文件为准。

## 2. 已实现的工程范围

- pnpm 工作区：Studio、CLI，以及 contracts、tool-core、dimina-adapter、preview-host 四个共享模块。
- 版本化、受校验的 IPC；由原生目录选择器授权工作区，不暴露任意路径或命令接口。
- 新建/打开模板、文件列表、Monaco 单文件编辑、保存与磁盘摘要冲突检查、日志/诊断及源码定位。
- 独立 Node 工具进程，真实 DMCC 子进程编译；源码快照、独立 TS 检查、取消/超时、陈旧任务防护、摘要制品和成功版本引用。
- 独立 WebContentsView/内存 Session，仅映射本次构建与锁定运行资产，不带工作台 preload。
- 内置计数器模板、CLI doctor/create/build、基础 CI、Forge 内部 PoC 打包及随包工具链装配。

首轮只支持 `sourceRoot: "."`；不执行工程安装脚本或自定义构建脚本。工程文件保存有冲突保护，但不是崩溃安全的草稿恢复系统。

## 3. 本机检查结果与复现命令

以下命令在 Node 22.23.5 / pnpm 10.34.9 下执行；需要时使用 README 的 `npx --package=...` 隔离前缀。

### 类型、核心测试与构建

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
```

- TypeScript 检查通过。
- **24 项自动化测试通过**，覆盖 IPC 协议、工作区授权、路径穿越/符号链接、UTF-8/大小限制、保存冲突、创建不覆盖、源码快照、运行时身份映射、构建取消/超时/竞态、失败保留成功制品，以及子进程参数/环境/输出限制。
- CLI、主进程、preload、工具进程、工作台及本地 Monaco Worker、预览宿主与静态容器资产构建通过。
- 构建仍有 Monaco 大 chunk 与运行时 CSS 装配提示；不会因此宣称性能已达到产品目标。

### 官方编译

```sh
pnpm cli doctor
pnpm cli build templates/basic-miniapp
```

官方 DMCC 实际生成配置、逻辑、视图、样式、source map 和兼容报告；成功制品进入摘要目录，源码摘要可追溯。

- 平台 `miniAppId`：`dimina-starter`。
- 运行时 `appId`：`wx0000000000000001`，取自小程序配置，不复用平台身份。
- 验证样例的制品摘要：`174ec80ef7fa5c168fbbdc36835decb3f0c35a05904956ecf7e4225e9a939652`。
- 测试替身只用于调度/失败路径回归，不用于宣称真实编译成功。

### 桌面真实交互与预览隔离

```sh
pnpm prepare:toolchain
pnpm exec electron tests/electron-smoke.cjs
```

冒烟测试通过实际 React 按钮打开模板、加载文件/编辑器并触发编译；测试中仅替代原生目录选择器，以便无人值守，工作台、编译器、Worker 与容器不是替身。

初始后台自动化重复运行曾观察到间歇性渲染等待超时。为排除 Chromium 对遮挡窗口的后台调度影响，测试脚本仅在测试进程追加 `disable-backgrounding-occluded-windows` 和 `disable-renderer-backgrounding`，最终串行连续 **3 次通过**。这没有修改正式应用的权限或默认调度策略，也不证明生产后台生命周期和所有容器时序问题已经验收。

已观察并断言：

1. 构建成功后出现非零尺寸的独立预览视图，并显示 `Hello, Dimina`。
2. 点击实际模板的 `.primary` 元素后，逻辑 Worker 使 `.count` 从 **0 变为 1**。
3. 预览中的 `window.studio` 和 `require` 均为 `undefined`。
4. 从预览获取 `studio://workbench/index.html` 被 CSP/Session 资源策略拦截。
5. 构建摘要与预览状态关联；退出后测试进程结束，未留下常驻开发服务。

截图在忽略提交的 `.cache/workbench-smoke.png` 与 `.cache/preview-smoke.png`。工作台 WebContents 截图不包含原生子视图，因此预览另存一张；不能将工作台截图的空槽判断成运行时未渲染。

预览因引擎执行动态小程序逻辑而单独允许 `unsafe-eval`，开发模式会显示 Electron 对此的安全警告；工作台仍不允许。该警告未被关闭或隐藏。进程分离、CSP 和禁用 Node 不等于完成第三方恶意代码的安全沙箱验收。

### 未签名应用及随包工具链

```sh
pnpm package
node tests/package-smoke.mjs "apps/studio/out/Dimina Studio PoC-darwin-x64/Dimina Studio PoC.app/Contents/Resources"
```

本机生成的应用目录：

```text
apps/studio/out/Dimina Studio PoC-darwin-x64/Dimina Studio PoC.app
```

资源验证实际从 `app.asar` 取出内置模板，核对主进程/preload、工作台、预览及 Worker 运行资产，然后以应用内的 Node 22.23.5 启动 ASAR 外工具进程和随包 DMCC 编译该模板。子进程没有继承 PATH 或开发者凭据，构建成功且运行时 appId 正确。

Forge 的 pnpm 配置由仓库 `.npmrc` 声明工具包 hoist 规则；不修改全局配置，不使用跳过系统检查文件。生成内容排除模板 `.dimina`、node_modules 与 Git 数据，避免把开发缓存混入模板。

这证明了本机产物包含并能使用上述资源，**不等于干净机器安装、公证、Windows/macOS arm64 兼容或正式离线发行验收**。

## 4. 尚未验证及已知限制

- 移动 SDK、Android/iOS 调试壳、真机能力与代表性业务：未实施，仍需宿主与业务输入。
- 云账号、制品上传、预览票据、审核/签名/部署/回滚服务：未实施。
- 多标签、自动监听、草稿持久化/崩溃恢复、依赖安装、完整语言语义：未实施。
- 代码签名、公证、正式安装器、自动升级、干净机器和跨系统/架构矩阵：未验收。
- Web 快照只验证计数器模板；不保证官方 main 最新能力或真实业务的兼容性，需替换为受控官方 SDK 构建并扩展回归。
- 依赖安装提示 DMCC 的可选 WASM 链有 peer 版本告警；本机原生编译路径已通过，WASM 回退未验证。`@parcel/watcher` 的安装脚本未被批准，基础 WXSS 模板及本轮不启用的文件监听不依赖它；未来扩展样式/监听前需专项验证。
- 第三方完整许可清单、Node 二进制 LICENSE、项目新增代码许可、安全支持基线和签名材料仍需发行前核验；产物仅供内部 PoC。
- GitHub Actions 仅建立配置，未在远端运行，不能将 CI 配置存在描述为远端通过。

## 5. 下一轮优先级

1. 明确首期宿主、代表性源码与 API 清单，启动双端容器 PoC。
2. 固定官方 Web SDK 资产构建来源，替换临时第三方快照适配；增加真实业务兼容证据。
3. 以现有本地闭环补齐草稿恢复、语言能力和干净机器安装，再推进签名/升级。
4. 本地 Alpha 稳定后，再按共享契约建设受控预览与平台服务，不提前铺空 SaaS 模块。
