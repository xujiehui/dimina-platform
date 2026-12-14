# expo-dimina-plugin

为 Expo 宿主配置 Dimina 原生工程，配合 [`react-native-dimina`](https://github.com/xujiehui/dimina-platform/tree/main/adapters/react-native#readme) 使用。插件负责 prebuild 接线，不提供第二份 RN runtime、桥接或 SDK 实现。

[原生接入手册](https://github.com/xujiehui/dimina-platform/blob/main/docs/native-integration.md) | [可选导航增强](https://github.com/xujiehui/dimina-platform/tree/main/adapters/wechat-navigation#readme) | [问题反馈](https://github.com/xujiehui/dimina-platform/issues)

> 当前为 **0.1.x 开发版本**。必须使用自定义原生构建，**不支持 Expo Go**。prebuild 或 JS 导出成功不代表 SDK 已完成编译、链接或真机验收。

## 功能与包职责

- Android：配置固定 SDK 依赖、仓库、最低平台要求、ARM64 及 JSON/ZIP 资源规则，保留宿主更高要求。
- iOS：准备本地 SDK 运行资源、链接 SPM product、生成 Swift 宿主适配器，并在 AppDelegate 中注册。
- 从宿主已安装的 RN 包读取来源清单和资源，检查版本，不回退到开发仓库相邻目录。
- 普通 RN 不需要本包。业务 API 始终从 `react-native-dimina` 导入，不从 Config Plugin 导入。

## 安装与前置条件

在实际 Expo 工程中安装已发布版本，以下以 `0.1.1` 为例：

```sh
npm install react-native-dimina@0.1.1 expo-dimina-plugin@0.1.1
npx expo install expo-dev-client
```

版本可用性以 npm registry 为准。尚未发布或需要验证构建时，从 [Actions](https://github.com/xujiehui/dimina-platform/actions/workflows/adapters.yml) 获取两个 `.tgz`，在宿主中同时安装：

```sh
npm install /absolute/path/to/react-native-dimina-0.1.1.tgz \
  /absolute/path/to/expo-dimina-plugin-0.1.1.tgz
```

- Node 18+，同时满足 Expo/RN 的更高引擎要求。
- `react-native-dimina >=0.1.0 <0.2.0`，以及宿主提供的 Expo Config Plugins `>=7.0.0 <59.0.0`。
- Android 至少 API 26、compileSdk 35、Java 17、Kotlin 2.4.20 和 ARM64；工具链仍须与宿主兼容。
- iOS 至少 iOS 14、Xcode 16+ / Swift tools 6.0；所用 Expo/RN 可能要求更高版本。

peer 范围不代表整个 Expo SDK 矩阵均已原生构建通过。插件不升级 Gradle wrapper、AGP 或 JDK，也不通过关闭 Kotlin metadata 检查兼容旧工具链。

## 快速配置

### 1. 准备固定 SDK

启用 iOS 前，将官方 SDK 固定到**已安装 RN 包**的 `upstream.json` 提交，放在宿主的 `vendor/dimina`。当前提交为 `387e09833214ab9a8efefcb623cdf213b26400c3`。

SDK 不得放在生成的 `ios/`、`android/` 或 `node_modules` 中，也不依赖项目外符号链接。源码检出、JSSDK 和无 Git 构建记录步骤见 [接入手册](https://github.com/xujiehui/dimina-platform/blob/main/docs/native-integration.md#1-接入路线与准备)。

Android 默认使用固定 Maven 坐标，其远端可用性未验证。接入前确认 SDK/引擎依赖可解析；需要时配置已审核的内部 Maven，不能假设插件会自动构建或下载任意 SDK 源码。

### 2. 注册插件

在 `app.json` 合并以下配置，放在 `expo-build-properties` 等通用属性插件之后：

```json
{
  "expo": {
    "name": "MySuperApp",
    "slug": "my-super-app",
    "plugins": [
      [
        "expo-dimina-plugin",
        {
          "ios": { "sdkPath": "vendor/dimina" },
          "android": { "arm64Only": true }
        }
      ]
    ]
  }
}
```

只构建 Android 时显式设置 `"ios": false`，只构建 iOS 时设置 `"android": false`。启用 iOS 却缺少有效 SDK 路径会报错。不要将 `react-native-dimina` 注册为插件或重复手动生成同一套宿主注册。

### 3. 生成并构建

确认原生工具链和 SDK 资源完整，保存已有原生改动后执行：

```sh
npx expo prebuild --no-install
npx expo run:android --device
# Or build iOS with the required Xcode toolchain:
npx expo run:ios
```

按目标平台选择构建命令。已安装原生开发构建后，可通过 `npx expo start --dev-client` 启动开发服务器。Fast Refresh 或 OTA 不能补装原生模块；`prebuild --clean` 前必须备份手工改动。

## 配置选项

- `android: false` / `ios: false`：禁用对应平台。
- `ios.sdkPath`：SDK 源码在 Expo 工程内的相对目录，iOS prebuild 必填。
- `android.sdkCoordinate`：固定的 Maven `group:artifact:version`，默认取已安装 RN 包的来源清单。
- `android.mavenRepository`：无凭据的 HTTPS 地址，默认 `https://jitpack.io`，不接受 Gradle 插值。
- `android.kotlinVersion`：稳定版本，不低于固定 SDK 的 2.4.20 要求。
- `android.arm64Only`：默认 `true`；设为 `false` 仅保留宿主 ABI 设置，不扩展 SDK 的 ABI 支持。

沿用宿主的 `newArchEnabled`，不自动切换 RN 架构。配置校验、SPM 注册、原生模板限制和 EAS 构建上下文要求见 [Expo 配置详解](https://github.com/xujiehui/dimina-platform/blob/main/docs/native-integration.md#3-expo-配置详解)。

## 调用小程序

业务 API 与普通 RN 完全相同。完成原生接入后，由宿主提供已授权并核对摘要的设备本地 ZIP 路径：

```typescript
import { Dimina } from 'react-native-dimina';

export async function openLocalMiniProgram(
  applicationId: string,
  localZipPath: string,
): Promise<boolean> {
  await Dimina.initialize({ debugMode: false });
  const installedVersion = await Dimina.installMiniProgram(applicationId, localZipPath);
  return Dimina.openMiniProgram({
    appId: applicationId,
    versionCode: installedVersion.versionCode,
  });
}
```

返回 `true` 仅表示原生启动请求被接受，不是首屏 ready。路径不是 HTTP URL、Asset URI、`file://` 或 `content://`。完整 API、生命周期及包格式见 [RN 包文档](https://github.com/xujiehui/dimina-platform/tree/main/adapters/react-native#readme)。

## 限制与迁移

- 面向标准 Groovy Android 工程和标准 Swift/ObjC AppDelegate，不对自定义 Kotlin DSL 或未知模板做近似改写。
- 不自动申请全部设备权限、放宽 ATS/信任策略或注入账号凭据。
- EAS 需要 SDK 源码、JSSDK、来源记录和本地依赖进入构建上下文；配置不等于已经执行 EAS 上传或支持离线原生构建。
- 更换 SDK 或移除插件后须审查并重新生成/调整原生工程。保存手工改动，不能靠卸载 npm 包自动撤销接线。
- 启用导航增强时使用 `dimina-wechat-navigation` 插件项替代本插件项，但本包仍需安装，避免两套 SDK 接线同时生效。

## 文档、贡献与许可证

- [原生接入与维护手册](https://github.com/xujiehui/dimina-platform/blob/main/docs/native-integration.md)：详细原生配置、资源准备、验证与兼容边界。
- [构建与发布说明](https://github.com/xujiehui/dimina-platform/blob/main/docs/npm-publishing.md)：源码开发、打包预演及显式发布。
- [贡献指南](https://github.com/xujiehui/dimina-platform/blob/main/CONTRIBUTING.md)与[安全报告](https://github.com/xujiehui/dimina-platform/blob/main/SECURITY.md)。

本包新增代码采用 [MIT](https://github.com/xujiehui/dimina-platform/blob/main/adapters/expo/LICENSE)。SDK 和运行资源继续遵循上游许可，详见 [第三方组件与分发说明](https://github.com/xujiehui/dimina-platform/blob/main/THIRD_PARTY_NOTICES.md)。
