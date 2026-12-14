# 目录规划与模块边界

- 规划基线：v1.2，2026-12-02；整理日期：2026-12-03。
- 决策依据：[产品 monorepo ADR](../adr/0001-product-monorepo.md)；桌面入口调整见 [Code - OSS 迁移 ADR](../adr/0002-code-oss-extension.md)。原文链接和上游基线见 [upstream.md](../upstream.md)。
- 实施顺序、DT/W/AT 编号和阶段门禁见[实施计划](../roadmap/implementation-plan.md)。

## 1. 状态与本轮范围

本文记录目标划分，不能仅据目录存在宣称功能完成。首轮桌面代码及本机验证已落地，实际范围、命令和证据见[首轮验证记录](../acceptance/first-round.md)；没有目标环境证据的能力仍为**未验收**。

首轮最小工程只覆盖桌面本地闭环：共享契约、工具内核、Dimina 适配、CLI、桌面进程边界和浏览器预览。移动 SDK、宿主调试壳、平台服务和控制台不在本轮内。它是 S0 的桌面子集，不等于 S0 完成，更不等于 G0 通过。

桌面唯一产品化路线为 **Code - OSS 底座 + Dimina 业务扩展 + 独立编译/运行时服务**。本机 macOS 12 / x64 的真实 IDE 应用、预装资源、产品校验及受控 GUI 编译诊断闭环已通过，42 项回归测试通过；不是生产发行或运行时预览已迁移。不改 Studio/CLI 原有业务逻辑，不删除 Monaco 样机源码；旧验证记录不作为新入口证据。本轮实际范围见[本机记录](../acceptance/code-oss-local-ide.md)及[构建说明](code-oss-build.md)。

## 2. 首轮结构与当前迁移入口

以下保留首轮职责归属，并标注当前迁移入口，不代表全部已验收；只有存在实际代码、随包资源或可执行检查时才建立对应内容，不预建空目录。

```text
dimina-platform/
  apps/
    studio/
      src/
        main/
          preview/          # 预览视图、Session、资源协议与权限
        preload/            # 显式、受校验的工作台操作
        renderer/           # 旧样机工作台与 Monaco 编辑器
        utility/            # 工具进程入口与任务传输
      resources/            # 安装资源；不存用户项目输出
    cli/                    # 无界面的 tool-core 入口
    tool-service/           # 当前迁移：独立 Node 工具子进程与版本化 IPC
    vscode-extension/       # 当前迁移：业务命令及扩展内部进程客户端
  packages/
    contracts/
      schemas/              # 平台无关、版本化协议
      src/                  # 类型与校验入口
    tool-core/              # 项目、构建、诊断、产物生命周期
    dimina-adapter/          # 上游编译器调用与版本差异
    preview-host/           # 纯浏览器预览与能力 Mock
  templates/
    miniprogram/            # 固定上游的官方小程序与小游戏模板
      base/                 # 默认新建模板
      catalog.json          # 模板列表与默认项
  toolchains/
    manifest.json           # 实际工具组合、版本和摘要
  scripts/                  # 仓库工具链与发行脚本
  tests/                    # 跨模块样本、契约、集成、端到端检查
  docs/                     # 架构、决策、计划及上游记录
  .github/                  # 按实际检查建立工作流
  package.json
  pnpm-workspace.yaml
  pnpm-lock.yaml
  tsconfig.json
```

JS/TS 工程采用 pnpm workspace。编译器运行环境要求 Node 22.22.3 及以上，并限定在实际验证的版本矩阵内；本机 Node 20.19.6 使用隔离的 Node 运行环境，不进行全局升级。开发 Node、CLI Node、Electron 工具进程与 VS Code extension host 的运行时不能混为一谈，详见 [upstream.md](../upstream.md)。

Code - OSS 底座不进入 pnpm 工作区。`toolchains/code-oss.lock.json` 与 `code-oss-product.json` 管理固定上游及产品配置，`scripts/code-oss.mjs` 管理源码准备和构建/启动；检出及准备记录分别为 `.cache/code-oss/source-<commit>` 与 `.cache/code-oss/source-<commit>.json`。本轮经用户授权清理旧源码缓存、失败下载及旧 `apps/studio/out` 产物，历史记录和当前源码/业务/工具保留。`dimina-extension` 是自包含预装资源，已装入实际 `.app`；最终应用、ZIP 和回执位于 `out/code-oss`，不纳入业务源码构建。底座固定为 1.106.3，使用 Node 22.20.0 / npm 10.9.11 / Electron 37.7.0；`minify: false` 保留类型检查和全部本地 IDE 功能。业务和随包工具仍使用 Node 22.23.5 / pnpm 10.34.9。该旧底座仅供本机开发和内部验证，不声明当前生产安全支持；本机成功不替代其他系统、真机、安装或安全专项验收。

## 3. 模块职责与依赖方向

### `packages/contracts`

维护项目、构建、制品、诊断、IPC、预览和未来宿主协议的版本化 Schema。不得依赖 Electron、React、ORM 或特定宿主框架，也不扩张成 `common/utils` 集合。

- 区分 `workspaceId`、`projectId`、`miniAppId` 和运行时 `appId`，显式记录映射。
- 区分 HostApp 与某次宿主构建 `hostBuild`。
- 原生端未来按需生成 Kotlin/Swift 类型，不要求原生工程依赖 TS 源码。
- 编译任务 Build、不可变制品 Artifact、审核 Review、部署 Deployment 是不同对象；不能用一个版本状态表替代。

### `packages/tool-core` 与 `packages/dimina-adapter`

`tool-core` 负责项目发现、源码快照、构建排队与取消、诊断、打包和完整产物激活；独立类型检查按阶段补齐。它可依赖 Node，但不得依赖 Electron、React、账号平台或桌面 UI。

`dimina-adapter` 封装实际 Dimina 编译器调用、资源定位、输出转换和版本差异，不再实现一套编译器，不承载租户、审核或发布业务。

原有依赖方向保持为：`Studio / CLI -> tool-core -> dimina-adapter -> Dimina 编译器`。迁移新增 `VS Code 扩展 -> 版本化 Node IPC -> tool-service -> 同一工具内核链`。未来隔离构建 Worker 也复用该内核。CLI 只处理参数、输出和退出状态，不复制编译逻辑，也不反向依赖 Studio。

### `apps/vscode-extension` 与 `apps/tool-service`

扩展优先使用稳定 VS Code API，提供 `dimina.createProject`、`dimina.openProject`、`dimina.build`、`dimina.cancelBuild`、`dimina.showOutput`，复用原生编辑器、问题与输出面板。进程客户端保留在扩展内部，不为当前切片新建通用空包；编译不在 extension host 内执行。只有可复现的扩展 API 缺口才评估最小 workbench 补丁，并按 ADR 0002 记录理由、测试和退出条件。

`tool-service` 是独立 Node 子进程，使用版本化 Node IPC 处理项目打开/创建、构建/取消与事件，复用已有内核。工具执行受工作区信任限制，使用受控独立 Node 路径和显式环境，不继承完整环境或凭据，不执行项目脚本；不监听网络，不引入数据库、云账号或签名能力。源码开发入口不能替代自包含 VSIX 或真实发行资源验证。

### `packages/preview-host` 与 `apps/studio/src/main/preview`

`preview-host` 只承载浏览器环境中的 Dimina Web 容器装配、预览入口、环境标识和能力 Mock，不访问 Electron、文件系统、宿主账号或编译器。

Electron 的 WebContentsView、Session/分区、资源协议、项目路径授权、来源校验及切项目清理由 `studio/main` 管理；首轮实现集中在 `main/index.ts` 与 `main/resource-policy.ts`，复杂度增加后再拆 `main/preview`，不预建空层。预览不得复用工作台的高权限 preload；工作台 preload 也不得暴露任意文件读写或任意命令执行接口。

工作台 renderer 负责交互，main 负责权限和受控调度，utility 负责工具任务执行。拆进程是故障隔离措施，**不是安全沙箱证明**；不能据此承诺可安全执行同用户权限的恶意项目脚本。

上述 Electron 权限及证据只属于旧样机。新入口预览是后续任务，Webview 的 CSP、资源授权、消息来源、Worker 与 `unsafe-eval` 必须单独验证，不能照搬 WebContentsView 配置；接入前只在旧样机保留可用预览。

## 4. 必须保持的工程约束

- **本地闭环不依赖平台。** 安装后的模板、编译器、Worker、运行资源及基础依赖须随包可用；首次打开模板不应隐式联网安装依赖。只有源码模板而没有运行资源，不能称为离线可用。
- **导入不等于信任。** 导入或构建项目不自动执行项目的 npm 生命周期脚本、自定义 shell 命令或任意插件。未来若需运行不可信脚本，应单独设计执行策略和真正隔离环境。
- **构建不带凭据。** 账号令牌、宿主登录态、生产签名密钥不进入项目源码、预览、语言 Worker 或构建进程；工具任务使用显式输入和受控环境。
- **输出可追溯。** 构建以 `buildId`、`toolchainId`、`sourceDigest` 关联输入；完成后才激活完整产物，取消或较旧任务不得覆盖新结果。
- **安装资源与输出分开。** 安装目录只读；缓存、日志和构建输出写入授权且可写的数据目录。ASAR、ESM、Worker 和真实安装路径都需实测。
- **生命周期不合并。** 编译成功不等于类型检查通过、真机兼容或审核批准；产物登记不等于部署。回滚用新的部署策略引用获准的旧产物，不覆盖正式制品。
- **测试不提前铺空层。** 单元测试靠近模块；根 `tests` 按实际需要加入 fixtures、contracts、integration、e2e。AT 证据后续进入 `docs/acceptance`，不提交密钥或未脱敏业务数据。

## 5. 后续按需建设，不创建空包

- **宿主输入明确后的原生验证线（完整 S0 的一部分）**：`sdks/android`、`sdks/ios`、`apps/host-dev-shell`；仅当选定宿主确有需求时增加 `adapters/<selected-framework>`。Android 保留 Gradle，iOS 保留原生构建；调试壳是 SDK 消费者，不是 SDK 实现。
- **S2 平台线**：`services/platform` 先采用模块化单体；按真实业务建立身份、租户、组织、宿主、应用、制品、预览、审核、部署、授权和审计模块。再增加 `apps/console`、`packages/platform-client` 和必要 `infra`。
- **S2 执行与签名线**：`services/build-worker` 与 `services/signing` 分执行环境、身份和密钥权限。分成两个目录或两个普通子进程本身不构成隔离。
- **其他内容**：公开示例、兼容矩阵、验收记录、安全与贡献说明，随合法可用素材和证据补齐。项目许可证由用户决定，本文不替用户选择，也不据上游许可证自动推导新代码许可。

首期不扩张到全量微信兼容、保留状态 HMR、双端统一逻辑断点、完整 Git GUI、可视化设计器、多宿主框架或公开商业市场。
