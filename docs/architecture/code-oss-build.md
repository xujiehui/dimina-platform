# Code - OSS 固定底座、构建与内置工具装配

- 日期：2026-12-04；决策：[ADR 0002](../adr/0002-code-oss-extension.md)。
- 当前状态：**本机 macOS / x64 完整应用及真实 GUI 编译诊断验证通过**。Code - OSS 1.106.3、预装 Dimina 和独立工具资源已形成约 657 MiB 的 `.app`，并生成 ZIP、构建回执与 SHA-256 文件。源码编译 0 errors、产品校验、42 项回归测试及真实 GUI 冒烟通过；详细结果和未完成范围见[本机验收记录](../acceptance/code-oss-local-ide.md)。当前仍为未压缩、未签名的内部开发构建。

## 1. 两套独立工具链

按用户明确授权及本机原生编译实测，最终改用 [1.106.3 发布](https://github.com/microsoft/vscode/releases/tag/1.106.3)及对应源码，记录于 `toolchains/code-oss.lock.json`：

- 上游提交：`bf9252a2fb45be6893dd8870c0bf37e2e1766d61`。
- 底座 Node：`22.20.0`，来源为该提交的 [`.nvmrc`](https://github.com/microsoft/vscode/blob/bf9252a2fb45be6893dd8870c0bf37e2e1766d61/.nvmrc)。
- 底座包管理器：`npm@10.9.11`，已核实 npm 发行版本；安装仍执行上游 [preinstall.js](https://github.com/microsoft/vscode/blob/bf9252a2fb45be6893dd8870c0bf37e2e1766d61/build/npm/preinstall.js) 检查。沿用上游 `package-lock.json`，这版不使用 pnpm 安装底座依赖。
- Electron：`37.7.0`，来源为该提交 [`.npmrc` 的 target](https://github.com/microsoft/vscode/blob/bf9252a2fb45be6893dd8870c0bf37e2e1766d61/.npmrc) 与 [`package.json` 的 devDependencies](https://github.com/microsoft/vscode/blob/bf9252a2fb45be6893dd8870c0bf37e2e1766d61/package.json)。
- 业务源码、扩展装配与独立编译工具保持不变：Node `22.23.5`、pnpm `10.34.9`、官方 DMCC `1.3.3`、TypeScript `6.0.3`。编译不借用 IDE 内置 Node。

底座源码和依赖不进入产品 pnpm workspace，也不全局升级用户的 Node/pnpm。当前构建脚本仅支持 linux-x64、darwin-x64、darwin-arm64 的本机构建；这不是已验收平台矩阵，不支持跨系统直接复制本机工具二进制。

## 2. 实际入口和目录

- `pnpm code-oss:prepare`：通过 GitHub CLI 核对公开 tag，再实际 shallow clone，核验完整提交、版本及构建环境，应用 `toolchains/code-oss-product.json`。再次准备会检查已缓存源码，不 reset 用户改动。Git、Git LFS、`gh` 必须已可用，`DIMINA_GH` 可指定 CLI 绝对路径。
- `pnpm code-oss:doctor`：检查当前 Node、目标系统/架构、macOS 构建基线和磁盘；它只是已知前置检查，不保证原生 C++ 依赖与全部构建通过。
- `pnpm code-oss:assemble`：在 Node 22.23.5 环境显式运行仓库装配，不执行用户工程脚本，生成 `.cache/code-oss/dimina-extension`。
- `pnpm code-oss:build`：在 Node 22.20.0 下，通过固定 npm 10.9.11 运行 `npm ci --no-audit --no-fund` 与 `npm run gulp -- vscode-<target>`，将已装配资源预装为内置扩展，校验后发布实际产品目录；首次完整构建保留 16 GiB 磁盘门禁。
- `pnpm code-oss:compile`：核验 root/build/extensions/remote 安装元数据，在同一锁定版本和源码上复用完整依赖，执行相同的完整构建及产品装配，不重复 `npm ci`；此阶段保留 6 GiB 输出空间检查。
- `pnpm code-oss:package-built`：仅对匹配锁定提交的已编译产品重新预装 Dimina 并校验发布，不重复安装或编译，不能替代尚未完成的底座构建。
- `pnpm code-oss:verify`：检查真实产品版本、提交、产品配置、内置扩展与运行资源摘要，不启动已安装的 VS Code。
- `pnpm code-oss:start` / `pnpm dev`：只从 `out/code-oss/<platform>-<arch>` 启动实际产品可执行文件。没有产品就失败，不回退 `--extensionDevelopmentPath` 或旧样机。
- `pnpm package`：指向底座构建；旧样机命令保留为 `dev:legacy`、`package:legacy`，旧业务逻辑不改。

源码与上游中间产品在 `.cache/code-oss`；`getSourceDirectory` 按锁定提交返回 `.cache/code-oss/source-<commit>`。本轮经用户明确授权，已清理 1.149.0 与中间候选 1.122.1 的旧源码缓存、失败下载目录及旧 `apps/studio/out` 再生成产物；历史 manifest/记录、当前 1.106.3 源码、业务、模板与随包工具保留。最终输出仍在 `out/code-oss/<target>`。它们已由现有忽略规则排除，根 TypeScript 的源码范围也不包含该缓存。新源码准备记录位于 `.cache/code-oss/source-<commit>.json`，产品构建成功后才产生 `dimina-code-oss-build.json` 回执。

业务仓库装配仍使用 Node 22.23.5 / pnpm 10.34.9；底座使用隔离环境，不覆盖全局版本：

```sh
npx --yes --package=node@22.20.0 --package=npm@10.9.11 node scripts/code-oss.mjs doctor
npx --yes --package=node@22.20.0 --package=npm@10.9.11 node scripts/code-oss.mjs build
```

完整依赖已安装时，使用隔离环境继续完整编译，不重新安装：

```sh
npx --yes --package=node@22.20.0 --package=npm@10.9.11 node scripts/code-oss.mjs compile
```

产品 JSON 覆盖仅调整名称、应用标识、数据目录及服务默认值，清空外部预下载扩展列表，移除 Marketplace、默认 Copilot 服务入口、微软更新 URL 和外部 Webview URL。首屏布局另有一项有限的产物默认配置补丁，不能笼统表述为零工作台产物改动。上游自带源码扩展/依赖仍须按实际产物核对，不能将关闭入口等同于完整许可或网络行为审计。

`package-startup-layout.mjs` 在 staging 中精确修改原生 `workbench.secondarySideBar.defaultVisibility` 的默认值为 `hidden`，首屏创建前即不展示 Chat；不再依赖扩展激活后的关闭命令。只改这一项默认值，不改布局算法、用户设置或保存状态，不修改源码缓存与完整已编译底座缓存。声明零次/多次匹配均拒绝装配，回执的 `startupLayout` 保存原始和补丁后 bundle 摘要，产品校验包含反向还原校验。固定版本的接口缺口、适用范围和退出条件见 [ADR 0002](../adr/0002-code-oss-extension.md)。`pnpm test:code-oss-startup` 使用独立临时 profile，在禁用 Dimina 业务扩展时验证默认值与首屏无闪现；显式显示偏好使用 `DIMINA_STARTUP_VISIBLE=1` 另测，不借助测试配置把默认栏隐藏。

方案 B 另外由 `package-simulator-dock.mjs` 装配独立原生 Part，保留全高模拟器并允许 Chat 同时打开。四处固定 bundle 接缝和静态适配模块均有摘要、唯一匹配及反向还原校验；回执 `simulatorDock` 验证后继续校验前一个 `startupLayout` 阶段。装配同步更新原生 product checksums 中工作台 bundle 及新模块两项，其余校验不变，不压制损坏警告。具体职责与边界见[独立停靠区架构](independent-simulator-dock.md)。这是明确的工作台产物适配，不修改上游源码缓存；源码扩展窗口不具备此原生宿主，方案 B 须使用已装配客户端联调和验收。

1.106.3 的 [`build/npm/postinstall.js`](https://github.com/microsoft/vscode/blob/bf9252a2fb45be6893dd8870c0bf37e2e1766d61/build/npm/postinstall.js) 有两条 `cp.execSync` Git 配置写入，分别设置 `pull.rebase` 与 `blame.ignoreRevsFile`。本产品构建不允许这些副作用，因此准备时仅移除这两条精确匹配的语句，记录路径、理由与摘要到源码 manifest；再次准备会核对补丁，不覆盖其他改动。补丁不修改 IDE 内核、不跳过依赖安装、版本或安全检查，后续升级如上游不再写 Git 配置，应移除此补丁。

macOS 原生构建另由锁定配置的 `darwinCxxFlags: "-include optional"` 显式预包含标准头文件：锁定的 `policy-watcher` 1.3.2 在旧 Clang 下使用 `std::optional` 却未包含 `<optional>`，已用真实 `PolicyWatcher.cc` 复现失败，并验证加此参数后通过。这只是编译参数，不修改 `node_modules`、IDE 内核或依赖锁，不禁用原生功能。

底座依赖使用 `.cache/code-oss/npm-cache`；此前 EACCES 已确认由用户历史 `~/.npm` 中 root 所属缓存目录导致，不对全局缓存执行 chown 或其他权限变更。

完整类型检查曾实际报告 15 个 API 冲突。`--traceResolution` 证实，位于仓库缓存内的底座向上读到了业务扩展使用的 `@types/vscode` 1.146.0，与上游 1.106.3 的声明合并。准备入口现仅为 `src/tsconfig.json` 和 `extensions/tsconfig.base.json` 加入 `vscode` 的本地声明路径映射，保留其他全部配置与检查，并记录补丁摘要；不修改 API 声明或运行时代码。复核解析追踪已不再引用外层 API，新增的真实 TypeScript 解析回归检查验证了此版本边界。

## 3. 内置扩展与独立编译服务

实际产品中的目标位置是：

- macOS：`Dimina Studio.app/Contents/Resources/app/extensions/dimina-tools`。
- Linux：`resources/app/extensions/dimina-tools`。

macOS 品牌 bundle 仍为 `Dimina Studio.app`，实际可执行文件沿用上游默认路径 `Contents/MacOS/Electron`，不是 `Contents/MacOS/Dimina Studio`；启动和产品校验按此路径定位。

扩展目录自包含：`package.json`、本仓库 MIT `LICENSE`、`dist/extension.cjs`、`dimina-runtime.json`，以及 `runtime` 下的独立 Node、编译服务、官方编译器/TypeScript 生产依赖、固定模板与来源、业务依赖锁文件和完整 Node LICENSE。模板独立携带 MIT `LICENSE`，创建工程时一并复制；客户端装配另将本仓库许可保存为 `DIMINA_LICENSE.txt`，不覆盖上游许可。服务入口位于 `runtime/compiler/tool-service.cjs`，外部 TypeScript 从同一部署目录解析；扩展宿主不执行编译内核。

本机扩展的 `globalStorageUri` 可以是 `vscode-userdata`。上游 `FileUserDataProvider` 仅替换 scheme，保留同一个本地文件路径；业务扩展仅对本机桌面、空 authority 和绝对本地路径支持该包装。文件路径在 mkdir/启动服务前验证，未知、虚拟或远程 userdata 存储仍拒绝，不引入任意 URI 读取能力。

装配仅替换带本脚本所有权标记的目标目录，成功后切换 staging；拒绝未知目录或符号链接目标。pnpm 的工程自身链接与带绝对路径的命令 shim 不属于运行依赖，明确清理；其余依赖符号链接必须相对且解析到 payload 内，不能指回仓库或外部缓存。复制预装时保留相对链接。

资源解析优先随包清单，检查固定版本、OS/架构、相对路径、资源存在及关键 SHA-256；随包资源损坏不会掉回源码路径。源码扩展与显式开发模式仍保留原联调定位，但不是产品默认路径。普通同用户子进程不构成恶意脚本沙箱。

## 4. 此前证据与本次验证边界

本机为 macOS 12.7.6 / x64、Xcode 13.2.1。以下为此前 1.149.0 基线下的执行结果，保留历史事实，不转为当前 1.106.3 的通过声明：

- 固定源码完整检出、提交/工具链核对、产品配置应用成功；未修改上游内核。
- 冻结安装通过；`pnpm check` 的类型检查、35 项 TS 测试、3 项底座脚本测试及现有业务构建通过，合计 38 项测试。
- `pnpm code-oss:assemble` 通过，得到 darwin/x64 的独立工具资源，不依赖旧 Studio 的工具链目录。
- `pnpm test:code-oss-runtime` 把 payload 复制并移动到仓库外的带空格路径，在空 PATH 下启动**随包 Node**及**随包真实服务**，使用随包模板、TypeScript 和官方 DMCC，真实编译成功，检查链接、产物、清单和清理。
- 实际产物 SHA-256 为 `174ec80ef7fa5c168fbbdc36835decb3f0c35a05904956ecf7e4225e9a939652`，运行时 appId 为 `wx0000000000000001`；这是模板编译产物，不是 IDE 安装包。
- 原 `pnpm test:tool-service` 通过，编译内核及 CLI/旧样机源码未重写。此前没有用旧样机界面替代新产品验证。
- 此前运行 1.149.0 的 `code-oss.mjs build` 被前置条件拒绝；当时 `start` 因没有真实产品失败，未打开旧样机或用户已安装的编辑器。

源码获取中一次网络传输中断，另一次完整 Git 下载后因本机缺失 Git LFS 而检出失败；改用单次 HTTP/1.1 传输并在项目缓存补齐经官方 SHA-256 核对的检出工具后成功。没有修改用户 Git 配置。装配首次因工作区自身链接逃出 payload 被拒绝，明确清理该已打包模块的冗余链接后通过，没有放宽资源边界。

中间候选 1.122.1 已完成源码检出、完整提交/工具链核对，并在隔离 Node 22.22.1 下通过本机 doctor；业务类型检查、35 项 TS 测试及 5 项底座脚本测试通过，共 40 项。真实 `npm ci` 首次因 root 所属 npm 缓存报 EACCES；改用项目缓存后，`native-keymap` 编译因 Electron 39.8.8 的 `v8-source-location.h` 引入 `<source_location>`、本机 Xcode 13.2.1 缺少该标准库头文件而失败。doctor 通过不能替代原生依赖构建；40 项计数仅对应中间候选配置，不是最终基线的测试结论。

最终选择 1.106.3 / Electron 37.7.0 前，已实际下载该 Electron 版本的官方 headers，并核对 SHA-256：`50d67040efeeaad3fefe9230dc11ef8f97463314344deb79e3f88ba29d2a65b7`。本机执行以下检查通过，仅证明此前受阻的 C++ 头文件入口可编译，不等于依赖安装或完整 IDE 构建成功：

```sh
clang++ -std=c++20 -fsyntax-only -x c++ -I '.cache/code-oss/node_headers/include/node' - <<< '#include <node.h>'
```

最终 1.106.3 的源码已完整检出并验证提交、版本、`.nvmrc`、`.npmrc` 和预期构建补丁。初次 doctor/build 的系统与 Node 检查通过，但因可用磁盘 15.9 GiB 小于 16 GiB 门禁，在安装前停止。此后经用户两次结构化确认授权，清理上述旧缓存、失败下载及旧样机输出，并使用 `tmutil` 回收两份旧 Time Machine 本地快照，可用磁盘由约 15.7 GiB 恢复至约 22 GiB；当前源码与业务资源未清理，首次完整构建的 16 GiB 门禁未降低，此前空间不足不再作为当前阻塞。

最终基线的完整 `npm ci` 已成功，用时约 18 分钟，包含原生、root/build/extensions/remote/test 依赖，根目录全部原生模块安装均返回 0。上游安装审计报告仍包含 high/critical，保持固定依赖，未运行 audit fix；安装成功不等于生产安全支持。

默认生产符号混淆 `-min` 任务实测内存约 16.2 GiB，并长时间 GC；取得采样证据后主动发送 SIGTERM 停止，不记为 OOM 崩溃。当前 `minify: false` 改用上游完整未压缩的 `vscode-darwin-x64` 任务，保留类型检查、完整内置扩展与原生功能，不是仅转译占位。修正祖先 API 类型解析污染后，该任务完整源码编译为 0 errors，工作台和全部内置扩展打包、macOS 产品生成均成功退出 0。

最终重新执行类型检查及全部 42 项测试通过，包含新增的 API 版本解析隔离和本地 userdata 存储边界检查。独立工具资源在仓库外、空 PATH 的真实编译检查通过；实际产品 `verify`、自身 CLI 的版本/提交/x64 校验，以及 `tests/code-oss-ide-smoke.mjs` 均通过。

GUI 冒烟使用独立临时 profile 和普通 User 验证扩展，调用应用内置 `dimina-local.dimina-tools`，不传 `--extensionDevelopmentPath`。实际完成模板编译、标准库加载、内容摘要核对、TS2322 问题诊断及失败保留上次成功清单，进程退出 0。受控 fixture 的信任限制只在临时实例关闭，不代表信任提示已验收；截图工具启动超时，未留存自动截图。完整命令、产物和范围见[本机记录](../acceptance/code-oss-local-ide.md)。ZIP 已通过 CRC 检查，摘要文件与 ZIP 位于 `out/code-oss`。

## 5. 兼容基线及下一步

此前 [Node 24.22.3 官方 BUILDING.md](https://github.com/nodejs/node/blob/v24.22.3/BUILDING.md) 列出的 macOS 二进制支持基线为 **13.5**，1.149.0 构建曾因此在本机被拒绝；当时 Docker daemon 也无法连接。这些是历史阻塞，不是新基线的验证结论。

本次用户明确要求为本机兼容调整底座，依据中间候选的原生编译失败和 Electron 37.7.0 头文件实测，最终锁定 1.106.3；不是静默降级，也不改变独立客户端路线。平台来源为 [Node 22.20.0 官方 BUILDING.md](https://github.com/nodejs/node/blob/v22.20.0/BUILDING.md) 与 [Electron 37.7.0 README](https://github.com/electron/electron/blob/v37.7.0/README.md)，两者均覆盖 macOS Big Sur 11+；本项目只将已选择验证的 Monterey 12+ 设为 `macOSBuildMinimum: 12.0`，不据此宣称已验证 Big Sur。系统版本检查和头文件检查均不能代替完整原生构建，也不自动成为最终客户端最低运行系统承诺。

本机现有 `code --version` 返回的 1.122.1 不对应最终锁定基线，也不是本次独立 IDE 的构建、启动或验收证据。最终锁定的 1.106.3 仅供本机兼容开发和内部验证，不声明当前生产安全支持；仍不得静默调整版本或跳过检查来伪造支持。

`.github/workflows/code-oss.yml` 提供手动 Ubuntu 24.04 / x64、macOS 15 / x64 与 ARM64 构建任务，上传保留权限的归档和 SHA-256，操作与资源限制见 [Actions 构建说明](../github-actions.md)。配置存在不代表已在新锁定基线上执行或通过，远端结果须以实际日志为准。

本机产品及受控编译诊断闭环已完成；后续继续验证真实用户的新建/打开、信任和诊断点击等交互，迁移预览的独立资源/权限边界，并补齐其他系统/架构、干净机器、安装签名、完整品牌资源、SBOM、最低系统和安全专项。本仓库新增代码及模板采用 [MIT 许可证](../../LICENSE)，各包保留 `private: true`；当前完整客户端及随包第三方内容仍仅供内部技术验证，尚未完成正式发行审核。
