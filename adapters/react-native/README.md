# react-native-dimina

为 React Native 宿主接入 [Dimina](https://github.com/didi/dimina) Android/iOS 小程序容器，提供统一的 JS API、Legacy Bridge 和 TurboModule 桥接。

[原生接入手册](https://github.com/xujiehui/dimina-platform/blob/main/docs/native-integration.md) | [Expo 插件](https://github.com/xujiehui/dimina-platform/tree/main/adapters/expo#readme) | [问题反馈](https://github.com/xujiehui/dimina-platform/issues)

> 当前为 **0.1.x 开发版本**。本包是独立社区集成，不是 Dimina 官方发行版。原生宿主需要另行准备 SDK、运行资源与构建工具；安装 JS 包不代表原生接入已经完成。

## 功能与边界

- 使用真实原生容器：Android Activity / iOS 全屏导航容器，不是 WebView 替代实现或 Fabric 内嵌视图。
- 两种 RN 桥接架构复用八个异步 API，用于初始化、安装、启动和管理小程序。
- 发布入口为预编译 ES2017 CommonJS，并附带 TypeScript 声明，不要求消费者编译本包源码。
- 不依赖 Expo。Expo 宿主额外安装 `expo-dimina-plugin`，不要将本包名称注册到 Expo 的 `plugins`。

## 安装与前置条件

在**实际 RN 宿主工程**中安装已发布版本，以下以 `0.1.1` 为例：

```sh
npm install react-native-dimina@0.1.1
```

版本可用性以 npm registry 为准。尚未发布或需要验证构建时，从 [Actions](https://github.com/xujiehui/dimina-platform/actions/workflows/adapters.yml) 获取 `.tgz` 后安装：

```sh
npm install /absolute/path/to/react-native-dimina-0.1.1.tgz
```

### JavaScript 与 RN

- 包引擎要求 Node 12.22+，实际宿主应满足所用 RN 的更高要求；源码仓库开发工具不适用于旧 Node。
- React 使用宿主要求的版本，peer 接纳 16.8.6、17、18 和 19 系列。
- RN 0.60-0.70 使用 Legacy Bridge；0.71-0.81 可选两种架构；0.82-0.88 使用新架构。
- RN 0.68-0.70 的实验性新架构不在范围内。peer 范围是接纳范围，不是逐版本原生构建或真机通过声明。

### Android / iOS

- **Android**：minSdk 26、Java 17、Kotlin 编译器 2.4.20+、compileSdk 至少 35、`arm64-v8a`；RN 要求更高时取较高值。
- **iOS**：至少 iOS 14、Xcode 16+ / Swift tools 6.0，最低系统版本还需满足宿主 RN 要求。
- 固定 SDK 来源见包内 `upstream.json`。默认 JitPack 制品的远端可用性未验证；需要时使用同一提交构建的已审核 SDK，不改用未知旧 AAR。
- **不支持 Expo Go**；Fast Refresh、Metro 或 OTA 不能安装缺失的原生模块。

## 完成原生接入

自动链接只负责桥接，不能替代以下步骤：

1. **Android**：对齐宿主工具链，配置 SDK 仓库或源码 included build，保留完整 JSSDK、原生引擎和权限声明。
2. **iOS**：安装桥接 Pod，准备固定 SDK 的 JSSDK，链接本地 SPM `Dimina` product。
3. **iOS**：将包内 `ios/host/DiminaHostAdapter.swift` 加入 app target，在 RN runtime 启动前注册宿主。
4. 构建并安装原生 App，再调用下方 JS API。

iOS 资源准备、Swift 注册、Android 工具链与 Maven/源码接线，以及受限 API 34 源码变体的完整步骤见 [RN 手动接入](https://github.com/xujiehui/dimina-platform/blob/main/docs/native-integration.md#2-react-native-手动接入)。不要添加虚构的官方 Dimina Pod 或绕过 Kotlin metadata 检查。

## 快速使用

以下函数在宿主已完成原生接入后调用。`localZipPath` 必须是设备上已授权、已核对长度和摘要的本地绝对文件路径：

```typescript
import { Dimina } from 'react-native-dimina';

export async function installAndOpenMiniProgram(
  applicationId: string,
  localZipPath: string,
): Promise<void> {
  await Dimina.initialize({ debugMode: false });

  const installedVersion = await Dimina.installMiniProgram(applicationId, localZipPath);
  const launchAccepted = await Dimina.openMiniProgram({
    appId: applicationId,
    versionCode: installedVersion.versionCode,
  });

  if (!launchAccepted) {
    throw new Error('The native launch request was not accepted.');
  }
}
```

`openMiniProgram()` 的 `true` 仅表示启动请求被接受，不代表 `Page.onReady`、首屏绘制或业务可用。首次初始化后不应尝试在运行中重设 SDK 配置。

### 本地包要求

ZIP 根目录至少包含 `config.json`、`main/app-config.json` 和 `main/logic.js`，不额外套 appId 目录。根配置中的 `appId` 必须匹配调用参数，`versionCode` 为非负整数。

安装路径不接受 HTTP URL、`file://` 或 `content://`。下载、来源授权和摘要/签名校验由宿主负责；包的完整格式与导出流程见 [移动 ZIP 契约](https://github.com/xujiehui/dimina-platform/blob/main/docs/architecture/local-mobile-package.md)。

## API 概览

所有方法返回 Promise；原生错误保留 `code/message`，无效参数以 `TypeError` 拒绝。`appId` 只允许字母、数字、下划线和连字符。

- `initialize(options?)` → `Promise<void>`：初始化，配置相同时幂等。
- `installMiniProgram(appId, packagePath)` → `Promise<AppVersionInfo>`：安装本地包，返回实际 SDK 元数据，不自动打开或删除源 ZIP。
- `openMiniProgram(options)` → `Promise<boolean>`：请求启动或恢复小程序。
- `hideMiniProgram(appId)` → `Promise<boolean>`：隐藏实例，通常保留运行状态。
- `closeMiniProgram(appId)` → `Promise<boolean>`：请求关闭，保留原生的 `false` 结果。
- `getAppVersionInfo(appId)` → `Promise<AppVersionInfo | null>`：查询已安装磁盘包，不存在时为 `null`。
- `uninstallMiniProgram(appId, clearUserData = false)` → `Promise<void>`：卸载包，默认保留用户数据。
- `destroyAllMiniPrograms()` → `Promise<void>`：全局销毁请求，可能影响非 RN 创建的实例，不删除包和持久数据。

### 配置选项

`initialize` 支持 `debugMode`（默认 `false`）、`showCapsule` / `showLaunchLoading`（默认 `true`）及 `apiNamespaces`（默认空数组）。命名空间配置不是已实现的双向业务 Bridge。

`openMiniProgram` 必须提供 `appId`，可选 `name`、`path`、`versionCode`、`versionName`、`scene` 和 `updateManifestUrl`。省略 `path` 使用包入口；`versionCode` 和 `scene` 为非负 int32，scene 默认 `1001`。

`updateManifestUrl` 是 HTTPS **manifest**，不是 ZIP 地址；宿主自行管理包时应省略。重复打开同一 appId 通常恢复已有页面栈，不保证跳到新 path。生命周期与平台差异见 [API 语义](https://github.com/xujiehui/dimina-platform/blob/main/docs/native-integration.md#5-api-生命周期与本地包)。

## 验证范围与限制

自动化覆盖 JS 契约、旧 TypeScript 声明、ES2017 入口、三版 Codegen 和部分 Gradle / 原生边界检查。完整平台组合、SDK 依赖解析和设备运行仍需宿主验证，不能用单元替身或生成代码代替。

当前不提供业务 ready 事件、任意 JS 执行、RN 布局内嵌容器、账号/租户隔离或真机调试。iOS 完整 App 构建与双端设备首屏、生命周期、权限及升级行为仍有未验收范围。

## 文档、贡献与许可证

- [原生接入与维护手册](https://github.com/xujiehui/dimina-platform/blob/main/docs/native-integration.md)：完整接线、资源、验证与故障边界。
- [源码开发与发布](https://github.com/xujiehui/dimina-platform/blob/main/docs/npm-publishing.md)：包的独立安装、构建和默认预演流程。
- [贡献指南](https://github.com/xujiehui/dimina-platform/blob/main/CONTRIBUTING.md)与[安全报告](https://github.com/xujiehui/dimina-platform/blob/main/SECURITY.md)。

本包新增代码采用 [MIT](https://github.com/xujiehui/dimina-platform/blob/main/adapters/react-native/LICENSE)。SDK 与运行资源遵循各自上游许可，详见 [第三方组件与分发说明](https://github.com/xujiehui/dimina-platform/blob/main/THIRD_PARTY_NOTICES.md)；正式分发需另行完成许可、签名和安全审核。
