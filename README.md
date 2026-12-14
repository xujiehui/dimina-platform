# Dimina Platform

基于 [Dimina](https://github.com/didi/dimina) 的小程序开发与宿主集成工具集，覆盖项目创建、编译、桌面预览、移动包导出，以及 React Native / Expo 接入。

[使用手册](docs/user-guide.md) | [构建与下载](docs/github-actions.md) | [问题反馈](https://github.com/xujiehui/dimina-platform/issues) | [贡献指南](CONTRIBUTING.md)

> 当前处于 **0.1.0 开发阶段**，尚非稳定生产发行版。本项目是独立集成工程，不是 didi/dimina 官方发行版；开发构建和示例宿主不代表已完成生产兼容性、安全或真机验收。

## 核心功能

- **独立桌面 IDE**：基于 Code - OSS，预装 Dimina 业务扩展、编译器和运行资源。
- **统一编译链**：CLI 与桌面端复用工具内核，调用官方编译器，支持诊断、取消及可追溯制品。
- **实时预览与调试**：保存后重新编译，提供元素检查、Console、脚本断点、Network、CPU/内存采样和 AppData 查看。
- **移动端交接**：导出带版本信息的本地 ZIP 并提供 SHA-256，支持可信局域网内的二维码预览流程。
- **原生宿主适配**：独立的 RN 桥接、Expo Config Plugin 和可选导航增强包。
- **官方示例模板**：内置八个小程序/小游戏示例，默认使用 `base`，源码和许可固定到上游快照。

## 项目组成

- **Dimina Studio**：桌面开发工具，采用 Code - OSS、[业务扩展](apps/vscode-extension)和[独立工具服务](apps/tool-service)。
- **Dimina CLI**：项目创建、编译和移动 ZIP 导出入口，位于 [`apps/cli`](apps/cli)。
- **Dimina Preview**：扫码预览配套 App，位于 [`apps/preview-companion`](apps/preview-companion/README.md)。
- **Dimina Examples**：内置全部模板的离线示例 App，位于 [`apps/expo-examples`](apps/expo-examples/README.md)。
- **Dimina Adapters**：RN / Expo 宿主接入组件，位于 [`adapters`](adapters)。
- **共享模块与模板**：工具内核和协议位于 [`packages`](packages)，示例快照位于 [`templates/miniprogram`](templates/miniprogram)。

完整职责和依赖关系见 [目录与模块边界](docs/architecture/directory-plan.md)。`apps/studio` 中的旧 Electron 样机仅保留作迁移回归，不是当前桌面产品路线。

## 快速开始

### 环境要求

- Git。
- Node.js **22.23.5**、pnpm **10.34.9**，建议使用版本管理工具准备对应环境。
- 首次安装依赖需要联网。Android、iOS 和完整桌面底座构建另有原生工具链要求。

建议先在 Linux 或 macOS 上使用源码流程。Windows 仍存在已知构建及测试兼容问题，详见下文的当前限制。

### 创建第一个项目

在仓库根目录执行：

```sh
git clone https://github.com/xujiehui/dimina-platform.git
cd dimina-platform
pnpm install --frozen-lockfile

# 检查工具链，创建并编译默认小程序
pnpm cli doctor
pnpm cli create ../my-miniapp
pnpm cli build ../my-miniapp
```

CLI 当前直接通过仓库源码使用，不要求先安装全局 npm CLI 包。创建目标必须尚不存在，不会覆盖已有项目。

### 选择其他模板

```sh
pnpm cli templates
pnpm cli create ../my-game --template air-battle
pnpm cli build ../my-game
```

内置 `base`、`host-appearance`、`mpx-demo`、`subpackages`、`taro-todo`、`vant`、`weui` 和 `air-battle`。其中 `air-battle` 为小游戏；Vant 的独立严格类型检查仍有已知限制。

使用已有工程、导出移动 ZIP、打开桌面预览及扫码操作，见 [详细使用手册](docs/user-guide.md)。

### 使用桌面 IDE

从 [GitHub Actions](https://github.com/xujiehui/dimina-platform/actions/workflows/code-oss.yml) 的成功运行中获取开发构建，或按 [源码构建说明](docs/user-guide.md#3-构建与启动独立-ide)自行构建。

在源码仓库中，`pnpm dev` 只启动已构建的独立 IDE；`pnpm build` 只构建业务源码，不会生成完整 IDE。当前构建未签名、未公证，不是正式安装器。

## React Native / Expo 接入

三个 npm 包独立维护，可按需使用：

- [`react-native-dimina`](adapters/react-native/README.md)：JS API、Android/iOS 原生桥接，以及 Legacy Bridge / TurboModule 接入资源。
- [`expo-dimina-plugin`](adapters/expo/README.md)：为已安装 RN 包配置 Expo 原生工程，不内置第二份桥接。
- [`dimina-wechat-navigation`](adapters/wechat-navigation/README.md)：可选的导航样式增强，独立准备定制 SDK 源码。

普通 RN 宿主以 RN 包为基础；Expo 宿主还需 Config Plugin 和自定义原生构建，**不支持 Expo Go**。JS 安装或 Metro 导出不能替代 SDK/JSSDK 准备、原生编译和宿主注册。

接入前请核对各包 README 中的 RN 版本范围、Android 工具链、Xcode/Swift 要求，以及尚未验证的组合。适配包声明的 peer 范围不是所有版本均已完成真机验收的承诺。

## 开发、构建与 CI

### 本地检查

```sh
# 类型检查、根测试和业务源码构建
pnpm check

# 已完成业务构建后，验证真实工具服务和移动包出口
pnpm test:tool-service
pnpm test:mobile-package
```

适配包和两个 Expo App 使用各自的工作区与锁文件，需要单独安装和检查；根 `pnpm check` 不覆盖其全部测试。更多入口见 [使用手册](docs/user-guide.md#10-开发验证与扩展联调)。

### GitHub Actions

- [根工程检查](https://github.com/xujiehui/dimina-platform/actions/workflows/ci.yml)：跨系统类型检查、测试、编译和源码构建产物。
- [npm 适配包](https://github.com/xujiehui/dimina-platform/actions/workflows/adapters.yml)：测试、Codegen、打包预演、离线安装检查和 `.tgz` 上传。
- [移动 App](https://github.com/xujiehui/dimina-platform/actions/workflows/mobile.yml)：双端 JS bundle 导出，可手动启用两个 Android APK 构建。
- [独立 IDE](https://github.com/xujiehui/dimina-platform/actions/workflows/code-oss.yml)：手动构建 Linux x64、macOS Intel / ARM64 产品。

开发产物位于成功运行的 **Artifacts**，保留七天；构建能力及结果以对应提交的日志为准。这些工作流不自动发布 npm、创建 Release、上传 EAS 或提交应用商店。

### npm 发布预演

完成三个适配包的独立依赖安装后，在仓库根目录执行：

```sh
pnpm publish:npm
```

默认仅测试、打包和预演，不上传。真实发布需维护者显式操作；版本、标签和失败重试规则见 [npm 发布说明](docs/npm-publishing.md)。

## 文档

### 使用与接入

- [完整使用手册](docs/user-guide.md)：CLI、桌面 IDE、预览、调试、ZIP 导出、扫码和常见问题。
- [原生宿主接入手册](docs/native-integration.md)：RN / Expo 的 SDK 准备、Android/iOS 接线和维护验证。
- [Actions 操作与产物下载](docs/github-actions.md)。
- [本地移动 ZIP 格式与宿主交接](docs/architecture/local-mobile-package.md)。
- [预览伴侣](apps/preview-companion/README.md)与[离线示例 App](apps/expo-examples/README.md)。

### 架构与开发

- [Code - OSS 构建与装配](docs/architecture/code-oss-build.md)。
- [桌面产品架构决策](docs/adr/0002-code-oss-extension.md)。
- [运行时调试器](docs/architecture/runtime-debugger.md)与[独立模拟器布局](docs/architecture/independent-simulator-dock.md)。
- [路线图与实施计划](docs/roadmap/implementation-plan.md)。
- [上游来源](docs/upstream.md)、[工具链清单](toolchains/manifest.json)与[历史验证记录](docs/acceptance)。

## 当前限制

- **开发阶段**：尚无稳定生产发行线；开发产物不包含完整的生产签名、安全审核或升级保障。
- **Windows**：根回归尚未全部通过，已确认 TypeScript 标准库路径处理存在兼容缺陷；尚无 Windows 独立 IDE 成品构建。
- **iOS 与真机**：双端 JS 导出、Android APK 和适配器测试不代表完整 iOS App 编译、签名或双端设备运行已验收。
- **预览兼容性**：Web 预览不是完整微信环境；部分原生/网络 API、完整 source map 断点映射和真机调试尚不具备完整支持。
- **示例与类型**：Vant 原示例的独立类型环境仍需处理；示例可创建不等于所有 API 已兼容。
- **安全边界**：工作区信任和进程隔离不是操作系统级沙箱。扫码服务使用未加密 HTTP，仅限可信局域网调试。

详细证据和未验收项保留在模块文档及 `docs/acceptance`；历史测试计数或构建记录不作为当前版本全面兼容的声明。

## 参与贡献

欢迎通过 [Issues](https://github.com/xujiehui/dimina-platform/issues) 反馈问题或提出功能建议，通过 Pull Request 提交改进。

提交前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。问题反馈应包含版本或提交、运行平台、最小复现和脱敏日志；PR 请说明改动范围、实际验证及未验证部分。

安全漏洞请遵循 [SECURITY.md](SECURITY.md) 私密报告，不要在公开 Issue 中发布凭据、真实二维码票据或可直接利用的细节。

## 许可证与致谢

本仓库新增代码采用 [MIT 许可证](LICENSE)。官方 Dimina 示例和 SDK 衍生资源保留上游 Apache-2.0 等许可证，其他组件遵循各自条款，详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

感谢 [Dimina](https://github.com/didi/dimina)、[Code - OSS](https://github.com/microsoft/vscode)、React Native、Expo 及相关开源项目。固定来源、修改与许可通知不构成上游官方背书，也不授予第三方品牌或服务使用权。
