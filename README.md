# Dimina Platform

基于 Dimina 的小程序开发、预览、打包与宿主集成一体化解决方案，整合桌面 IDE、CLI、手机预览端、React Native / Expo 宿主适配和示例工程。

桌面工具 **Dimina Studio** 的唯一产品化路线为 **Code - OSS 底座 + Dimina 业务扩展 + 独立编译/运行时服务**，尽量不改 IDE 内核。已在本机 macOS 12 / x64 完成独立 IDE 构建、扩展和工具资源预装，以及真实 GUI 中的模板编译与诊断验证。当前是未压缩、未签名的内部开发构建，不是生产发行版或已通过 G0 的 Super App 平台；原 Electron + Monaco 样机仅作迁移与回归参照。

**交付边界**：最终交付预装 Dimina 扩展及独立工具资源的 Code - OSS 客户端，不以“用户另装 VS Code 再装插件”替代独立产品。扩展开发窗口只是联调方式；旧样机不再扩展产品功能，也不是备用路线。通用 IDE 能力复用 Code - OSS，不另造工作台；遇到兼容或发行阻塞先报告，不擅自更换技术路线。具体约束见 [ADR 0002](docs/adr/0002-code-oss-extension.md)。

本仓库新增代码采用 [MIT 许可证](LICENSE)，官方 Dimina 示例模板保留上游 Apache-2.0 许可证。三个对外适配包已开放 npm 发布配置，根工程、内部包与 App 仍保留 `private: true`。第三方组件仍遵循各自许可证，现有二进制产物仍为内部验证构建，详见[第三方组件与分发说明](THIRD_PARTY_NOTICES.md)。

## 开源仓库与快速开始

- 源码：[xujiehui/dimina-platform](https://github.com/xujiehui/dimina-platform)。本项目是基于 [didi/dimina](https://github.com/didi/dimina) 的独立集成工程，不是上游官方发行版。
- 当前为 `0.1.0` 开发阶段源码。开源及发布配置不等于 npm 已发布、二进制已发行或生产兼容性已验收。适配包发布使用 `pnpm publish:npm`，默认仅预演；上传需显式 `--publish`，见 [npm 发布说明](docs/npm-publishing.md)。
- 使用 **Node.js 22.23.5 / pnpm 10.34.9**。首次安装依赖需要联网；IDE 底座构建另有固定工具链要求，见下文。

```sh
git clone https://github.com/xujiehui/dimina-platform.git
cd dimina-platform
pnpm install --frozen-lockfile
pnpm check
pnpm cli create ../my-miniapp
pnpm cli build ../my-miniapp
```

默认从 `templates/miniprogram/base` 创建项目，不覆盖已有目录。其余 7 个官方示例可通过 `pnpm cli templates` 查看，并以 `--template <id>` 选择。CLI 当前通过仓库源码使用，不要求安装尚未公开的 npm 包。

本仓库提交源码、锁文件、固定上游来源、模板和测试，不提交 `node_modules`、SDK/IDE 缓存、签名材料、APK/IPA 或本机 `out/` 产物。下文的本机成品路径和验收记录是历史构建证据，克隆仓库后需自行构建，不能当作下载链接。

参与开发前请阅读 [贡献指南](CONTRIBUTING.md)；安全问题请按 [安全报告说明](SECURITY.md) 私密报告，不要在公开 Issue 中提交凭据或可直接利用的细节。

## 项目与子产品命名

- **Dimina Platform**：整体解决方案与 Monorepo，根包名为 `dimina-platform`。
- **Dimina Studio**：独立桌面 IDE，面向小程序开发者。
- **Dimina CLI**：命令行工具，承载项目创建、编译与打包等能力，源码位于 `apps/cli`。
- **Dimina Preview**：手机端预览应用，源码位于 `apps/preview-companion`。
- **Dimina Adapters**：React Native、Expo 等宿主适配组件，源码位于 `adapters`。
- **Dimina Examples**：示例工程与演示应用，分别位于 `templates/miniprogram` 和 `apps/expo-examples`。

## 文档入口

- [GitHub Actions 构建、手动任务与产物下载](docs/github-actions.md)
- [npm 适配包预演与发布](docs/npm-publishing.md)
- [目录与职责划分](docs/architecture/directory-plan.md)
- [实施顺序、任务映射与阶段门禁](docs/roadmap/implementation-plan.md)
- [ADR：产品 Monorepo 与上游引擎分离](docs/adr/0001-product-monorepo.md)
- [ADR：Code - OSS、业务扩展与独立工具服务](docs/adr/0002-code-oss-extension.md)
- [原方案、上游来源与待确认事项](docs/upstream.md)
- [工具链清单](toolchains/manifest.json)
- [第三方组件与分发约束](THIRD_PARTY_NOTICES.md)
- [首轮实际验证记录与未验收范围](docs/acceptance/first-round.md)
- [Code - OSS 路线首个迁移切片验证](docs/acceptance/code-oss-first-slice.md)
- [固定底座构建、装配与当前状态](docs/architecture/code-oss-build.md)
- [本机独立 IDE 构建与运行验证](docs/acceptance/code-oss-local-ide.md)
- [Code - OSS 实时预览验证与边界](docs/acceptance/code-oss-live-preview.md)
- [本地运行时调试器接入与边界](docs/architecture/runtime-debugger.md)
- [独立全高模拟器与 Chat 并列](docs/architecture/independent-simulator-dock.md)
- [本地移动 ZIP 导出与宿主交接](docs/architecture/local-mobile-package.md)
- [本地移动包验证及双端阻塞](docs/acceptance/local-mobile-package.md)
- [局域网扫码预览与当前验收边界](docs/acceptance/lan-device-preview.md)
- [方案 B 操作栏、中文引导与交互验证](docs/acceptance/developer-workspace-interaction.md)
- [配套 Expo App 源码与构建](apps/preview-companion/README.md)
- [内置全部小程序模板的独立 Expo App](apps/expo-examples/README.md)

## 本机成品

- 应用：`out/code-oss/darwin-x64/Dimina Studio.app`，已预装实时预览、本地移动 ZIP 导出及局域网真机预览二维码功能。
- Android 配套 App：`out/mobile/Dimina-Preview-api34-arm64.apk`，compileSdk/targetSdk 34、minSdk 26、仅 ARM64，约 42 MiB；签名与运行资源检查通过，使用内部调试密钥，尚未真机运行。
- 独立 Expo 示例 App：`out/mobile/Dimina-Examples-api34-arm64.apk`，约 39.4 MiB，内置全部 8 个小程序/小游戏模板，签名及逐包摘要检查通过；源码与使用说明见 [Expo Examples](apps/expo-examples/README.md)，尚未真机运行。
- 上轮 IDE ZIP：`out/code-oss/Dimina-Studio-1.106.3-darwin-x64.zip` 及 `.zip.sha256` 是此前编译诊断阶段的归档，未包含后续移动包导出、扫码及操作栏增强；请使用下方的应用目录。它不是用于手机安装的小程序 ZIP。
- 无需另装微软 VS Code、全局 Node 或 pnpm 即可运行应用及随包编译服务。在项目根目录打开：

```sh
open "out/code-oss/darwin-x64/Dimina Studio.app"
```

在命令面板使用 `Dimina: Create Project` / `Open Project` / `Build Project` / `Cancel Build` / `Show Build Output`。新项目需要用户确认信任后才能构建。实时预览使用 `Dimina: Open Live Preview`，运行中编译脚本的无条件断点已接入；完整 source map 映射断点及真机调试尚未实现。

## 方案 B：常用操作直接可见

保留左文件树、中间代码与底部调试器、右侧全高模拟器，以及默认收起的独立 Chat。标题栏下新增统一中文操作栏，不需要先记住命令：

- **编译**：保存所选工程已打开的修改并编译；同一模拟器工程编译时保留当前调试器，不强制跳到 Output。
- **编译并真机预览**：等待本次真实编译成功，选择手机可达网卡并确认分享，再显示二维码；失败或取消不会回退分享旧包。
- **预览成功构建**：保留原有仅分享当前会话上次成功制品的语义，不暗中保存或编译。
- **取消编译 / 停止真机预览**：按实际状态启用；停止不会卸载手机已安装的包。
- **模拟器 / 调试器 / Chat**：独立显隐，仍复用原生分隔线；开关 Chat 不重置模拟器。
- **项目与指南**：查看构建身份、工程配置、配套 App 安装说明和联网排查。编译状态按钮和底部状态栏可进入日志/问题。

二维码页支持中文步骤、倒计时、重新生成与停止；刷新先撤销旧入口并重新确认。状态显示“二维码可下载”，不冒充手机已连接或首屏已完成。工作区信任、安全确认、私有 IPC 与局域网来源限制不变。实现与本机检查见[交互记录](docs/acceptance/developer-workspace-interaction.md)。

## 实时预览

1. 在独立客户端中打开并信任包含 `studio.project.json` 的小程序工程。
2. 在命令面板执行 **`Dimina: Open Live Preview`**，或点击 `studio.project.json` 编辑器标题栏的手机图标，模拟器会在右侧独立视图打开并自动编译首帧，不再占用代码编辑器标签。
3. 保存 JS、TS、WXML、WXSS、JSON 或其他项目资源后，自动编译并刷新画面；外部工具修改、新建、删除源码也会触发。连续修改默认合并等待 400 ms，构建期间的新修改在当前构建结束后补编译，不并发堆积构建。
4. 使用模拟器中的 **编译** 手动保存并编译，**重载** 重新运行最近成功制品；取消勾选 **自动编译** 可暂停监听触发，仍能手动编译。支持三档视口尺寸及自适应、50%、75%、100% 缩放。

编译或首帧加载失败时保留上次成功画面，错误见模拟器状态、问题面板及 Dimina 输出。新页面渲染成功并经扩展确认后才切换，过期构建不会抢占最新画面。使用 `Dimina: Stop Preview` 或明确关闭独立模拟器会释放保存/文件监听和预览会话，并取消该预览工程的构建；重新打开实时预览即可恢复。开关最右侧 Chat 不再隐藏或停止模拟器。

这是**保存后重新编译并重启 Web 运行时**，不是保留内存状态的 HMR；计数器等运行状态在刷新后重置。它不等于完整微信运行环境、原生设备能力、扫码真机预览或微信 API 全量兼容。预览仅开放随机票据保护的本机 `127.0.0.1` 资源地址，不提供局域网分享、外部网络代理或工作台特权接口。

## 小程序导航栏

Studio 模拟器与 Android API 34 配套构建采用一致的微信风格导航栏：内容区高度 44、标题字号 17 / 中等字重、右侧胶囊 87 × 32 / 右距 7；Web 使用 CSS px，Android 使用 dp / sp。标题对称预留两侧空间，长标题单行省略；胶囊使用细描边和轻量图标，并跟随页面的黑白文字样式。

- 保留 `navigationBarTitleText`、`navigationBarBackgroundColor`、`navigationBarTextStyle` 及 `navigationStyle: "custom"`；自定义导航栏不增加系统导航栏留白，胶囊仍保留。
- Android 继续使用真实系统状态栏和安全区；Web 不在模拟器外壳已有状态栏之外重复增加顶部空白。`getMenuButtonBoundingClientRect()` 与各自实际胶囊布局保持一致。
- 返回、首页、菜单及关闭行为不变，不修改官方示例源码。Web 样式仅装入 IDE 预览，旧 Electron 样机保持原状；Android 样式通过固定 SDK 隔离副本的构建适配生成，不直接修改上游工作区或已安装依赖。
- Android / iOS 导航增强现由独立的 [`dimina-wechat-navigation`](adapters/wechat-navigation/README.md) 包提供；原 RN / Expo 包恢复基础接入，不再携带导航补丁。Expo 用新包的插件项选择双端 SDK 路径，普通 RN 使用新包准备命令；未启用增强的宿主仍走原有官方 SDK 接入。两个配套 App 的 API 34 兼容准备保持独立。
- 更新 Studio 后需重新打开预览；手机端需重新构建原生 App。iOS 样式补丁、隔离 SDK 准备及双端原生工程生成已实现，本机 Xcode 13.2.1 不满足固定 SDK 要求，完整 iOS 编译与设备视觉仍未验收；不能据此声明全机型或全部微信版本兼容。

## 默认布局与底部调试器

- Chat 在首屏布局创建时即默认收起，不再等扩展激活后关闭。启动时显示独立模拟器和底部调试器，最右侧原生辅助栏留给 Chat；两者可以同时显示，开关 Chat 不重置模拟器或调试连接。macOS 的 `Command+Option+B` 仍切换原生辅助栏，不影响独立模拟器。
- 方案 B 布局为“左侧资源管理器 + 中间编辑器及下方调试器 + 独立全高模拟器 + 按需展开的最右侧 Chat”。底部面板只在代码区下方。模拟器使用原生 Grid 分隔线调整宽度并独立记忆；关闭后可用 `Dimina: Show Simulator` 重新显示。未运行应用时只显示预览入口，不自动编译。默认停靠仍为 bottom/center。
- 打开实时预览时自动显示原生底部 **调试器**，支持拖动调整高度及关闭。命令面板的 **`Dimina: Show Debugger`** 或模拟器工具栏的控制台图标可重新打开。
- **Wxml** 默认显示实际 Web 渲染元素树，支持节点筛选、展开折叠、刷新及在模拟器中拾取元素；右侧 **Styles / Computed / Dataset** 展示匹配样式规则、常用计算样式与原始 `data-*` 属性。它不是 WXML 源码 AST，不提供直接改样式、组件实例数据或源码跳转；页面变化后会更新有界快照并拒绝过期节点选择。
- **Console** 接收逻辑层 Worker、渲染层及预览宿主的 `console.log/info/warn/error/debug`、未捕获异常和 Promise 拒绝日志；标注时间、级别和来源，支持文本/级别/来源筛选、独立清空、自动滚动及跨预览重载保留日志。
- **Sources** 通过真实 CDP 列出目标已加载的编译脚本并读取脚本文本，支持行号无条件断点及实际落点、暂停/继续、单步、未捕获异常暂停，以及调用栈和只读作用域查看；不将编辑器源码冒充当前执行代码。
- **Network** 通过真实 CDP 记录附加调试器后的请求、状态、耗时、传输量及失败信息，支持录制、筛选、请求/响应头与有界正文查看、脱敏和有界导出；不补造历史请求，也不新增网络代理或外网权限。
- **Performance** 提供所选目标的真实 V8 CPU 采样、函数 self/total 耗时及 `.cpuprofile` 导出；渲染统计来自授权 iframe 的 CDP 指标，不代表整机或整个 IDE。
- **Memory** 读取真实 JS 堆用量并记录手动采集历史，通过 heap sampling 展示分配采样热点，支持 `.heapprofile` 导出；不隐式强制 GC，不将分配采样冒充完整堆快照。
- **AppData** 按需只读获取 Worker 中 `getApp().globalData` 及 `getCurrentPages()` 的 route/data，支持刷新、筛选和有界 JSON 快照；不调用 getter 或业务 `toJSON`，不提供数据编辑。
- **编译日志** 复用现有独立编译链的输出、状态及诊断，与 Console 分开保留和清空，不改变原有问题与输出面板。

日志按文本显示，不执行其中的 HTML、链接或命令；单条最多 4,000 字符，每通道最多 500 条且不超过 1,000,000 字节，并对源端采集和跨会话消息限流。关闭预览后不再接收该运行时的消息，已收集的有限日志仍可查看。仍未实现 Storage、Security、Sensor、表达式执行、Watch、source map 映射、完整 Performance 时间线或 Heap Snapshot，不能视为完整微信调试能力。

新增调试能力通过产品装配的受控 bootstrap 和 Electron-main 调试桥接入，使用鉴权私有本机 socket 及目标/命令白名单；正常产品不开放 TCP 调试端口，也不放宽预览页面权限，详见[运行时调试器架构](docs/architecture/runtime-debugger.md)。方案 B 有明确的固定工作台产物适配及原生完整性摘要更新，见[独立停靠区架构](docs/architecture/independent-simulator-dock.md)和[最新布局记录](docs/acceptance/code-oss-live-preview.md#12-方案-b独立全高模拟器与-chat-并列)。该预览阶段的 172 项测试、类型检查和构建通过；本轮移动 ZIP 后的检查见下方记录。此前尚未定位的 Electron 原生崩溃仍保留为稳定性风险，见[调试器补验记录](docs/acceptance/code-oss-live-preview.md#9-五项调试重载恢复与完整流程补验)。

## 实际 Code - OSS 底座入口

- 底座固定为 **1.106.3 / `bf9252a2fb45be6893dd8870c0bf37e2e1766d61`**，见 `toolchains/code-oss.lock.json`；本次为用户明确授权的本机兼容调整，仍不跟踪浮动 main 或静默降级。
- 底座构建使用 **Node 22.20.0 + npm 10.9.11 + Electron 37.7.0**，沿用上游 `package-lock.json`，运行 `npm ci` 与 `npm run gulp -- vscode-<target>`；当前 `minify: false` 仅关闭生产符号混淆/压缩，保留类型检查、完整内置扩展及原生功能，不是转译占位或插件联调。这版不使用 pnpm 作为底座包管理器。
- 业务仓库和随包编译服务使用 **Node 22.23.5 + pnpm 10.34.9 + DMCC 1.3.3**；不把底座构建 Node、extension host 和编译服务混为同一运行环境。
- 先配置 Git、Git LFS、GitHub CLI `gh`、原生构建工具及足够磁盘；当前实现 linux-x64、darwin-x64/arm64 构建路径，尚未完成这些目标的整体验收。Windows 底座构建另行补齐，不复用错误架构的资源。

在**受支持构建机**上先使用业务仓库的 Node 22.23.5 / pnpm 10.34.9：

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm code-oss:prepare
pnpm code-oss:assemble
pnpm test:code-oss-runtime
```

再以底座专用环境构建（不覆盖全局版本）：

```sh
npx --yes --package=node@22.20.0 --package=npm@10.9.11 node scripts/code-oss.mjs doctor
npx --yes --package=node@22.20.0 --package=npm@10.9.11 node scripts/code-oss.mjs build
node scripts/code-oss.mjs verify
pnpm dev
```

完整依赖已安装时，可在同一锁定源码上继续编译，不重复安装依赖：

```sh
npx --yes --package=node@22.20.0 --package=npm@10.9.11 node scripts/code-oss.mjs compile
```

`prepare` 实际拉取源码到 `.cache/code-oss/source-<commit>`，核对提交和工具链并应用产品配置，生成 `.cache/code-oss/source-<commit>.json`；本轮经用户明确授权，已清理 1.149.0 与中间候选 1.122.1 的旧源码缓存及失败下载目录，保留历史 manifest/记录和当前 1.106.3 源码。只允许预期的产品配置及构建安装脚本补丁：精确移除 `build/npm/postinstall.js` 自动写入 Git 配置的两条 `cp.execSync` 语句，其余安装和检查不变，不修改 IDE 内核。`assemble` 生成 `.cache/code-oss/dimina-extension`，随包携带 Node、编译服务、生产编译依赖、固定模板、完整 Node LICENSE 和摘要清单。

底座及其内置扩展的构建配置还显式将 `vscode` 类型导入绑定到该提交自己的 `src/vscode-dts/vscode.d.ts`，防止误读外层业务仓库的新版本 `@types/vscode`。此隔离只修正类型解析边界，保留原有严格检查，不修改 API 声明或 IDE 运行逻辑；补丁路径与摘要同样写入源码 manifest。

`build` 调用固定上游完整未压缩任务 `vscode-<platform>-<arch>`，把 Dimina 作为内置扩展装入实际产品，校验后发布到 `out/code-oss/<platform>-<arch>`。`code-oss:compile` 核验安装元数据后复用依赖，保留 6 GiB 输出空间检查；首次完整 `build` 的 16 GiB 门禁不变。`code-oss:package-built` 仅对匹配锁定提交的已编译产品重新预装和校验，不重复安装。`pnpm dev` / `code-oss:start` 只启动该产物；缺失或校验失败时明确报错，**不会**调用 `code --extensionDevelopmentPath` 或旧样机。`pnpm package` 已指向底座构建；旧入口保留为 `dev:legacy` / `package:legacy`。

**当前状态：本机完整产品、基础 Web 实时预览及五项运行时调试功能已有实际 GUI 通过证据。** 此前上游完整工作台编译为 0 errors，产品版本、随包真实编译及诊断证据见[本机记录](docs/acceptance/code-oss-local-ide.md)。上轮回归及 GUI 历史记录保留；本轮移动 ZIP 后的 186 项测试及源码构建通过。实际产品通过五项工具、Wxml/Console、保存/磁盘刷新、失败保留及恢复、暂停/手动编译、连续重载后再次调试、目标撤销和正常退出清理；独立模拟器、Chat 同时显示及首屏证据见[预览记录](docs/acceptance/code-oss-live-preview.md)。测试期间有未稳定复现的原生崩溃，未声称修复或完成长时间稳定性验收。GUI 冒烟使用独立临时 profile 和普通 User 验证扩展，不传 `--extensionDevelopmentPath`；仅对临时 fixture 关闭信任，不代表信任提示已验收。上游依赖仍有 high/critical 审计报告，未自动升级固定依赖；本构建不声明当前生产安全支持，其他系统、安装签名、升级及原生运行能力仍未验收。

源码准备和首次依赖安装需要网络，不能称为离线安装。签名、完整许可审核、平台矩阵及更多小程序/原生运行能力仍是后续门禁。构建基线不等于产品最低运行系统承诺，详见[构建说明](docs/architecture/code-oss-build.md)。

## CLI

```sh
pnpm cli doctor
pnpm cli templates
pnpm cli create "/absolute/path/my-miniapp"
pnpm cli create "/absolute/path/my-game" --template air-battle
pnpm cli build "/absolute/path/my-miniapp"
pnpm cli build templates/miniprogram/base
```

创建目标目录必须尚不存在，不会覆盖已有工程。导入工程需包含合法的 `studio.project.json` 与小程序或小游戏源码，当前只支持 `sourceRoot: "."`，不会自动执行工程脚本或安装其依赖。

### 官方示例模板

新建项目使用 [`didi/dimina/examples/miniprogram`](https://github.com/didi/dimina/tree/main/examples/miniprogram) 中的全部 8 个项目：`base`（默认）、`host-appearance`、`mpx-demo`、`subpackages`、`taro-todo`、`vant`、`weui` 和小游戏 `air-battle`。客户端的 `Dimina: Create Project` 先选择模板，CLI 通过 `--template <id>` 指定；不传时使用 `base`。

源码保存在 `templates/miniprogram`，固定上游提交 `bbab5e96948d80e102dbbd374012f257aa00cf89`，不会在新建项目或客户端启动时联网拉取浮动 main。保留官方项目的源码、资源、`miniprogram_npm` 和 `compileType`，只补充 Studio 工程配置、来源记录、上游许可证与第三方许可通知，不导入 `project.private.config.json`。项目内仍使用官方示例 AppID，接入实际业务前需自行替换；示例依赖的原生、网络及宿主能力并不因此全部可用。

`templates/miniprogram/upstream.json` 记录来源和逐文件 SHA-256，客户端装配校验后打入全部模板。需要重新导入固定版本时，在已安装并授权 GitHub CLI 的开发环境执行 `node scripts/sync-miniprogram-templates.mjs`；可通过 `GH_EXECUTABLE` 指定 `gh` 路径。新建项目及默认模板验证统一使用 `templates/miniprogram/base`，不再保留旧基础模板。小游戏沿用官方编译器识别 `game.js` / `game.json`，不伪造 WXML 页面；桌面预览与真机原生能力分别验证。

第三方许可补充输入及证据见 [`scripts/template-licenses`](scripts/template-licenses/README.md)。Taro 上游构建引用的原始提取许可附件未保留，本仓库基于可识别的组件及官方许可来源补充对应通知文件；对照发行版本不等于已确认的构建依赖版本，也不将补充通知表述为原始附件恢复或完整 SBOM。同步时校验补充文件摘要并记录为本地新增项，原运行代码不改动。

运行 `pnpm test:templates` 可在临时目录逐一创建并真实编译全部模板，同时检查小游戏 ZIP 的 `game` 入口；`pnpm test:templates --serve-game` 另外启动最多 10 分钟的受限本机预览，退出时清理临时资源。当前 7 个模板编译通过，`air-battle` 的 Canvas Web 预览及 ZIP 导出通过；`vant` 原示例存在缺少 `wx` / `WechatMiniprogram` 类型和严格类型检查错误，因此该集成检查会明确返回失败，不关闭检查或修改上游源码来掩盖问题。它仍可作为模板创建，后续类型兼容需单独处理。这些验证不代表真机运行或所有示例 API 已验收。

CLI 默认将数据放在项目 `.dimina/`：源码快照 `sources/`、完整产物 `artifacts/`、最新成功版本引用 `active/` 和临时构建 `staging/`。用 `--output <directory>` 可指定其他构建数据目录。Studio 的构建数据放在系统用户数据目录，不写入安装目录。

编译使用官方 `@dimina/compiler` 子进程，支持 source map 与完整兼容报告。TypeScript 独立类型检查不读取工程插件/自定义编译脚本；首轮不提供 npm 依赖安装、完整模板语义或全量微信 API 类型。

## 本地移动 ZIP

不等待云平台：CLI 真实编译成功后可直接导出供原生 SDK 本地安装的 ZIP：

```sh
pnpm cli package "/absolute/path/project" \
  --destination "/absolute/path/exports/app-1.zip" \
  --version-code 1 --version-name 0.1.0
```

独立客户端先完成构建，再执行 **`Dimina: Export Mobile ZIP (Last Successful Build)`**，确认 buildId 后输入版本并选择新文件。该桌面命令明确导出当前会话的上次成功构建，不自动保存或重编译；CLI `package` 则始终等待本次构建成功。两者都拒绝覆盖，返回 ZIP SHA-256，保留原制品及预览行为。

此前验证生成的旧模板包为 **`out/mobile/basic-miniapp-local-1.zip`**，仅保留为历史验证产物，不代表当前默认模板；生成新包请使用 `templates/miniprogram/base`。ZIP 根目录有 `config.json` 和完整编译产物，不再套 appId 目录，可交给现有 RN/Expo 宿主的 `installMiniProgram()`；宿主须先复制为手机可读的绝对路径并核对摘要，不传远程更新 manifest。

本轮 186 项测试、真实打包 CLI/私有 IPC、从实际 `.app` 移出的空 PATH 工具链导出，以及独立 IDE 命令注册/编译诊断回归通过。后续 Android 配套宿主已完成 API 34 源码构建与 APK 校验，见下节；**双端宿主运行仍未验收**：本机 Xcode 13.2.1 低于 SDK 要求，当前无连接真机；GUI 导出对话也未完成人工验收。本地包没有生产可信签名，不等于正式发布。详见[操作与契约](docs/architecture/local-mobile-package.md)及[实际证据](docs/acceptance/local-mobile-package.md)。

## 局域网扫码真机预览

首版采用**同一可信局域网 + 独立 Expo 配套 App**，不依赖云账号或上传服务：

1. 独立客户端中构建成功后，执行 **`Dimina: Preview on Device (LAN)`**。
2. 选择手机可达的本机私网 IPv4，确认分享上次成功构建，显示有效期 5 分钟的二维码。
3. 手机使用已构建安装的 **Dimina Preview** 扫码，核对来源并确认。App 下载 ZIP、增量校验长度和 SHA-256 后，才调用现有 Dimina 原生 SDK 安装运行。
4. 使用 **`Dimina: Stop Device Preview`**、关闭二维码面板或等待到期可撤销后续下载；不会卸载手机已安装的包。

配套工程位于 **`apps/preview-companion`**，拥有独立 pnpm 工作区和锁文件，复用现有 RN 适配器及 Expo 插件，**不支持 Expo Go**。现有 Web 模拟器仍只监听 `127.0.0.1`；扫码功能另启只读单个 ZIP 的限时服务，不开放源码或工具控制接口。HTTP 未加密，仅供可信局域网内部调试，二维码中的摘要不等于生产签名或设备身份认证。

2026-12-06 按用户授权改为 **Expo 51.0.39 / RN 0.74.5 + API 34**，同步从固定源码重编 Dimina 与 QuickJS，不改原上游工作区或使用旧 AAR。**已实际生成并校验 APK**：`out/mobile/Dimina-Preview-api34-arm64.apk`，摘要及验证结果在同名 `.apk.json`。内置 App JS/JSSDK/ARM64 引擎，release 使用内部调试密钥，不依赖 Metro 才能加载 App JS。

最新 293 项根测试、17 项 RN 桥接/工具链回归、类型检查、构建、真实 DMCC/局域网传包/撤销，以及 App 双端 JS 导出通过。原独立客户端 13 个命令注册证据保持不变。**尚未完成手机安装、物理扫码和原生首屏验收，也没有 IPA**：当前无连接设备，iOS Xcode 13.2.1 仍不满足要求。构建步骤和原生资源前提见[配套 App 文档](apps/preview-companion/README.md)，版本、APK 摘要和已验/未验范围见[扫码预览记录](docs/acceptance/lan-device-preview.md#4-api-34-实际-apk-构建2026-12-06)。

## Dimina 业务扩展与独立工具服务

- `apps/vscode-extension` 使用稳定 VS Code API，复用原生编辑器、文件树、问题和输出面板，不自建第二套 Monaco 工作台。
- `apps/tool-service` 是独立 Node 进程，通过版本化私有 IPC 接收项目创建/打开、构建/取消和预览会话管理，复用原有 `tool-core -> dimina-adapter -> DMCC`。控制面不提供 HTTP/RPC；Web 预览仅监听 `127.0.0.1` 随机端口。只有用户明确启动局域网真机预览时才绑定选定私网地址，只提供短期票据保护的单个 ZIP，不开放工具控制或源码目录，不新增数据库或云服务。
- 编译不使用 extension host 的 Node，不继承完整环境、`NODE_OPTIONS` 或账号凭据；不运行项目脚本。普通同用户子进程不等于安全沙箱。
- 未信任工作区与虚拟文件系统不开放工具执行；构建前只保存所选项目中已打开的脏文件。源码快照不包含未命名且未保存的文档。
- 构建事件进入 Dimina 输出面板；包含文件位置的诊断进入问题面板。构建数据写入扩展 `globalStorageUri` 下的 `builds/`，不写安装目录。
- 模拟器外壳使用受限 Webview，应用运行在跨 origin 的 sandbox iframe；随包预览资源逐文件校验摘要。旧 WebContentsView 的验证不替代此入口的独立验证。

仅在需要扩展源码联调时，使用已安装的 VS Code `code` 命令：

```sh
pnpm install --frozen-lockfile
pnpm dev:extension
```

当前全局 Node 20 的本机，可改用：

```sh
npx --yes --package=node@22.23.5 --package=pnpm@10.34.9 pnpm dev:extension
```

这会构建工程、装配开发工具链，并通过 `--extensionDevelopmentPath` 启动扩展开发窗口，不安装或覆盖用户已有扩展。在新窗口可联调项目、编译命令；方案 B 的独立模拟器依赖随包原生宿主，预览与布局联调应使用装配后的独立客户端。信任新打开的项目后才能构建或启动预览。

已有资源时，可仅运行 `pnpm build:extension` 重建源码联调入口。正式内置扩展优先按自身的 `dimina-runtime.json` 相对定位、核验随包资源，不依赖源码仓库或用户 PATH；只有源码扩展/明确开发模式允许旧工具链定位。`dimina.nodeExecutable` 与 `dimina.toolchainDirectory` 仍可作为机器级绝对路径覆盖，修改后重载窗口。

**边界**：不是正式 VSIX 或生产发行。此前本机独立 IDE、内置扩展激活、实际编译及问题面板的记录不变；上轮 Web 实时预览的单独证据见[预览验证](docs/acceptance/code-oss-live-preview.md)。信任提示、诊断点击、本轮运行脚本断点、原生能力及真机调试仍需独立验收。

## 原有最小工作台（保留回归入口）

- 新建内置模板、打开工程、文件列表、Monaco 单文件编辑、保存及外部修改冲突检测。
- 编译前保存当前文件；日志、诊断及源码定位；取消构建、失败保留上次成功预览。
- 工作台采用受限 preload；真实编译在独立 Node 工具进程及 DMCC 子进程执行。
- 预览采用独立 `WebContentsView`/内存 Session，没有 Node、工作台 IPC 或账号接口；拒绝外部导航、弹窗、设备权限与外部网络。
- Web 容器资产暂使用锁定的第三方静态快照，来源、变换和限制见第三方说明，不能将其视为官方完整容器兼容承诺。

**旧样机限制**：尚无多标签、自动监听、草稿持久化/崩溃恢复、项目依赖管理、原生断点、真机预览、账号上传和签名升级。退出时提示未保存改动，但不承诺崩溃后恢复。以上自建工作台限制不代表 Code - OSS 原生编辑器能力；旧 Web 中的原生能力仍未验证，不开放网络代理或高权限能力 Mock。

## 验证与内部打包

```sh
pnpm typecheck
pnpm test
pnpm build
pnpm test:mobile-package
pnpm test:device-preview
pnpm test:tool-service
pnpm code-oss:assemble
pnpm test:code-oss-runtime
pnpm code-oss:verify
pnpm test:code-oss-ide
pnpm test:code-oss-startup
pnpm test:code-oss-preview
DIMINA_DEBUGGER_SMOKE=1 pnpm test:code-oss-preview
pnpm prepare:toolchain
pnpm exec electron tests/electron-smoke.cjs
pnpm package:legacy
node tests/package-smoke.mjs "apps/studio/out/Dimina Studio PoC-darwin-x64/Dimina Studio PoC.app/Contents/Resources"
```

`pnpm package:legacy` 通过 Forge 生成旧样机当前 OS/架构的**未签名应用目录**（`apps/studio/out/`），不是 Code - OSS 产品、公证 DMG 或正式安装器。跨 OS/架构须在对应构建机装配，不能复用本机 Node 二进制。

`pnpm test:tool-service` 需先构建扩展/服务，通过新 IPC 客户端启动独立 Node 服务，创建临时项目并调用官方 DMCC 实际编译。它不启动 VS Code 界面，不能替代扩展宿主中的命令、信任和问题面板交互验收。

`pnpm code-oss:verify` 和 `pnpm test:code-oss-ide` 需要已有完整 IDE 产物，后者还需要当前用户的桌面会话。只修改业务扩展时，可以 `code-oss:assemble` 后执行 `code-oss:package-built` 更新已编译产品，再重新加载窗口，无须重编译底座。

`pnpm test:code-oss-preview` 需使用业务锁定工具链 Node 22.23.5 / pnpm 10.34.9，且产品已包含预览资源；它使用隔离的临时 profile 和工程启动真实客户端，验证实际页面、点击、保存/磁盘刷新、失败保留、暂停、连续重载及端口清理。加上 `DIMINA_DEBUGGER_SMOKE=1` 启用本轮五项调试能力的 GUI 冒烟，最终结果以本轮验收记录为准。测试不使用用户当前工程或个人配置，临时信任关闭也不代表产品的信任拒绝流程已验收。

最后一条命令以本机 macOS x64 产物为例，验证 ASAR 资产、随包模板以及不继承 PATH 的随包工具链编译；其他平台需传入对应 Resources 目录。CI 配置包含多系统类型检查/测试/构建、真实模板编译、工具链装配及 macOS 打包任务；配置存在不代表远端任务已经运行或通过。首轮验证结果见[验收记录](docs/acceptance/first-round.md)。

## 下一步

1. 优先完成“桌面编译 -> 移动 ZIP -> Android/iOS 宿主安装运行”。桌面出口已落地，接着落实实际宿主、受支持构建机及授权真机，用同一 ZIP/摘要验证双端，不等待账号或云服务。
2. 并行补桌面真实业务支持、默认拒绝/白名单的受控网络、兼容矩阵，以及稳定性、干净机器、离线、升级和发行验证；不为跑通业务直接放宽现有 CSP 或权限。
3. 本地链路可复现后建设最小账号、应用、不可变测试制品及授权真机预览服务；云构建、生产签名不是前置。
4. 再建设审核签名、发布回滚及必要管理台，绑定同一制品摘要并补齐生产发行门禁。
5. 最后推进灰度、监控、容量恢复和运营，再按实际需求扩展第三方准入、租户治理、配额/计费与 SaaS。具体依赖与退出条件见[实施计划](docs/roadmap/implementation-plan.md#最新执行优先级与依赖)。

新增代码许可尚待所有者决定，当前所有包保持私有，不新增远程仓库、提交或公开发布。
