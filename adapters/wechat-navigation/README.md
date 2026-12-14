# dimina-wechat-navigation

为 Dimina 原生宿主提供可选的 Android/iOS 微信风格导航栏。与基础 RN / Expo 接入分离，不提供第二套原生桥接，也不修改已安装基础包的文件或 API。

[原生接入手册](https://github.com/xujiehui/dimina-platform/blob/main/docs/native-integration.md) | [RN 基础包](https://github.com/xujiehui/dimina-platform/tree/main/adapters/react-native#readme) | [Expo 基础插件](https://github.com/xujiehui/dimina-platform/tree/main/adapters/expo#readme) | [问题反馈](https://github.com/xujiehui/dimina-platform/issues)

> 当前为 **0.1.x 开发版本**。本包通过固定 SDK 的隔离源码副本实现样式定制，实际编入宿主的是定制 SDK，不是未修改的官方二进制。没有启用本包的宿主保持基础接入方式。

## 功能与边界

- Android 导航内容区 44dp / 标题 17sp 中等字重，iOS 保留 44pt 内容区并使用 17pt 中等字重标题。
- 两端胶囊 87 × 32、右距 7，使用细描边和轻量图标，跟随页面前景色。
- 保留页面标题、黑白文字、背景色、loading、`navigationStyle: "custom"` 及宿主显式胶囊颜色。
- 保留原 SDK 的返回、首页、菜单、隐藏/关闭及系统回调；不创建 RN 浮层，不使用全局 `UIAppearance` 或方法替换。
- 导航 UI 与几何 API 共用布局常量，保留安全区和方向偏移；Studio Web 样式不由本包提供。

## 安装与前置条件

普通 RN 宿主安装已发布的基础桥接和导航包，以下以 `0.1.1` 为例：

```sh
npm install react-native-dimina@0.1.1 dimina-wechat-navigation@0.1.1
```

Expo 宿主还需安装基础 Config Plugin：

```sh
npm install expo-dimina-plugin@0.1.1
```

版本可用性以 npm registry 为准。尚未发布或验证开发构建时，从 [Actions](https://github.com/xujiehui/dimina-platform/actions/workflows/adapters.yml) 获取对应 `.tgz`，在宿主中使用本地归档安装：

```sh
# Expo hosts install all three archives; ordinary RN does not need the Expo archive.
npm install /absolute/path/to/react-native-dimina-0.1.1.tgz \
  /absolute/path/to/expo-dimina-plugin-0.1.1.tgz \
  /absolute/path/to/dimina-wechat-navigation-0.1.1.tgz
```

- 准备工具要求 Node 18+、Git 和 tar，实际宿主需满足其 RN/Expo 引擎要求。
- 基础 RN / Expo 包只接受 `0.1.x`，SDK 提交必须与已安装 RN 包一致；普通 RN 不要求安装 Expo 包。
- SDK 需提前准备在宿主内的真实 Git 仓库目录，固定到包内 `upstream.json` 的提交；当前为 `387e09833214ab9a8efefcb623cdf213b26400c3`。
- 普通 SDK 要求 Android API 26+、compileSdk 35+、Java 17、Kotlin 2.4.20+、ARM64；iOS 至少 iOS 14、Xcode 16+ / Swift tools 6.0。宿主要求更高时取较高值。

本包不下载 SDK、不升级宿主 Gradle/AGP/JDK，也不自动创建 API 34 兼容变体。源码检出和工具链详情见 [接入准备](https://github.com/xujiehui/dimina-platform/blob/main/docs/native-integration.md#1-接入路线与准备)。

## Expo 快速配置

在 `app.json` 中，用本包插件项**替代** `expo-dimina-plugin` 插件项，基础包仍须安装。不要同时注册两套 SDK 接线：

```json
{
  "expo": {
    "plugins": [
      [
        "dimina-wechat-navigation",
        {
          "android": { "sdkPath": "vendor/dimina" },
          "ios": { "sdkPath": "vendor/dimina" }
        }
      ]
    ]
  }
}
```

准备 `vendor/dimina` 中的固定 SDK 后，保存已有原生改动并执行：

```sh
npx expo prebuild --no-install
npx expo run:android --device
# Or build iOS with the required Xcode toolchain:
npx expo run:ios
```

按目标平台选择构建命令。**不支持 Expo Go**；更新配置或 JS 不能替代重新构建原生 App。

### 配置选项

- `android.sdkPath` / `ios.sdkPath`：宿主内固定 SDK 的相对目录，启用的平台必须提供。
- `android: false` / `ios: false`：显式禁用对应平台；同时禁用时不准备 SDK。
- `android.kotlinVersion`：可选稳定版本，不得低于所选源码的编译要求。
- `android.arm64Only`：默认 `true`；设为 `false` 不代表 SDK 支持其他 ABI。

路径不能指向生成的 `android/`、`ios/`、`node_modules` 或项目外目录，不接受符号链接、路径穿越和 Gradle 插值。普通 SDK 从固定 Git 对象导出，不包含工作区未提交的修改。

## 普通 RN 接入

无需 Expo，使用包内命令分别准备所需平台：

```sh
node node_modules/dimina-wechat-navigation/scripts/prepare-sdk.cjs \
  --platform android --source "/absolute/path/to/host/vendor/dimina" \
  --output-root "/absolute/path/to/host/.dimina/wechat-navigation/android"

node node_modules/dimina-wechat-navigation/scripts/prepare-sdk.cjs \
  --platform ios --source "/absolute/path/to/host/vendor/dimina" \
  --output-root "/absolute/path/to/host/.dimina/wechat-navigation/ios"
```

准备完成后还需将输出接入原生工程，命令本身不构建 App：

- Android：使用返回的 `androidRoot` 配置单一 included build 和 dependency substitution，并应用包内清单验证脚本。
- iOS：使用返回的 `sourceRoot` 链接单一本地 SPM `Dimina` product，继续使用基础 RN 包的桥接、宿主适配器和注册流程。

Gradle 属性、校验脚本、iOS 资源和 API 34 例外的详细接线见 [导航增强手动接入](https://github.com/xujiehui/dimina-platform/blob/main/docs/native-integration.md#4-导航增强手动接入)。业务 API 始终从 `react-native-dimina` 调用，本包不增加新的运行时桥接方法。

## 生成文件、升级与恢复

Expo 默认输出到宿主 `.dimina/wechat-navigation/<platform>`。工具保留上游许可，校验来源、工具与输出摘要；重复准备会复用有效输出，拒绝覆盖未知目录或已篡改文件，不修改输入 SDK 和已安装包。

云构建必须携带固定 Git 对象或已审核的兼容输入，不能将无 Git 源码压缩包默认为等价来源。来源与摘要清单不是可信签名。

卸载 npm 包不会撤销已生成的 Android/Xcode 配置。切回官方 SDK 前，先保存改动，再移除增强的 SDK 引用、清单和校验接线，恢复基础插件或手动配置；不要同时链接原始 SDK 与定制 SDK。

升级基础包或 SDK 时，需重新核对版本范围、源码补丁和构建接缝。工具不会通过近似匹配补丁或关闭编译器门禁来接受未知版本。

## 验证范围与限制

自动化检查覆盖固定源码导出、双端补丁、路径/所有权/摘要保护、Gradle 合约、Swift 几何以及部分 Expo mods 单一 SDK 引用和幂等行为，不是完整设备视觉验收。

iOS 完整 SDK/App 编译、模拟器、真机、不同安全区及返回手势仍需在支持的构建机和设备验证。Android 构建或校验通过也不等于全部机型、业务 API、生命周期和生产发行要求已满足。

## 文档、贡献与许可证

- [原生接入与维护手册](https://github.com/xujiehui/dimina-platform/blob/main/docs/native-integration.md)：完整接线、迁移与专项验证。
- [构建与发布说明](https://github.com/xujiehui/dimina-platform/blob/main/docs/npm-publishing.md)：源码开发、归档和默认发布预演。
- [贡献指南](https://github.com/xujiehui/dimina-platform/blob/main/CONTRIBUTING.md)与[安全报告](https://github.com/xujiehui/dimina-platform/blob/main/SECURITY.md)。

本包新增代码采用 [MIT](https://github.com/xujiehui/dimina-platform/blob/main/adapters/wechat-navigation/LICENSE)。SDK 及其衍生内容继续遵守上游 Apache-2.0 等条款，详见 [第三方组件与分发说明](https://github.com/xujiehui/dimina-platform/blob/main/THIRD_PARTY_NOTICES.md)。
