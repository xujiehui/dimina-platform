# expo-dimina-plugin

`expo-dimina-plugin` 是独立的 Expo Config Plugin 包，拥有自己的版本、依赖、锁文件、测试和打包入口。它不携带 React Native 运行时、原生桥接或第二份 SDK 实现。

## 1. 两个包的边界

- **`react-native-dimina` 0.1.0**：提供 JS API、Android/iOS 桥接、原生自动链接配置和 SDK 接入资源。普通 RN 项目只需这个包，不依赖 Expo。
- **`expo-dimina-plugin` 0.1.0**：只负责 Expo prebuild 的双端工程配置。当前以 `>=0.1.0 <0.2.0` 的 peerDependency 使用 RN 包，不私带另一份桥接。

两个包可以分别打包、分别升级版本。Expo 项目同时安装两者；Config Plugin 名称使用 **Expo 包**，业务代码仍从 **RN 包**导入。不在运行时访问 `../react-native` 等源码相邻目录，不复制 Swift 适配器到 Expo 发布包：prebuild 从宿主实际安装的 RN 包读取 `upstream.json` 和 `ios/host/DiminaHostAdapter.swift`，并检查版本范围。

缺失 RN 包、版本不匹配或发布资源不完整时明确报错，不回退到开发仓库。Expo 包不导入 RN 的 JS runtime，因此配置阶段不需要启动 Hermes 或加载 `react-native`。

**不支持 Expo Go。** 必须使用 Development Build 或正式原生构建；仅重启 Metro、Fast Refresh 或 OTA 更新不能安装原生 SDK。

## 2. 分别打包与安装

当前两个包的新增代码采用 MIT 许可证（[Expo 包](LICENSE)、[RN 包](../react-native/LICENSE)），已开放 npm 发布配置，默认标签为 `next`；配置不代表已经发布。第三方 SDK 与运行资源仍遵循各自许可证及发行审核要求。开发、测试和打包使用 Node 22.23.5 / pnpm 10.34.9。

在 `adapters/react-native` 中：

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm codegen
pnpm pack
```

在本目录 `adapters/expo` 中：

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm pack
```

Expo 的开发依赖用 `file:../react-native` 提供集成测试资源，仅用于本仓库开发；发布依赖使用正常的 peer 版本范围，不要求消费者拥有此目录结构。开发测试不安装 RN 运行时，因此工具可能提示 React/RN 的未安装 peer；真实 Expo 宿主必须包含匹配的 React/RN。

在实际 Expo 工程里安装两份 `.tgz`：

```sh
pnpm add /absolute/path/to/react-native-dimina-0.1.0.tgz /absolute/path/to/expo-dimina-plugin-0.1.0.tgz
npx expo install expo-dev-client
```

统一预演与发布使用仓库根目录的 `pnpm publish:npm`，默认不上传，真实发布必须显式添加 `--publish`；详见 [npm 发布说明](../../docs/npm-publishing.md)。发布 RN 的不兼容集成资源变更时，需要单独更新 Expo 的 peer 范围与测试，但不要求两个包使用同一个版本号。正式发布前仍须检查各自 tarball、许可、包名和版本。

## 3. Expo 配置

在 `app.json` 中合并以下插件配置，建议放在 `expo-build-properties` 等通用构建属性插件之后：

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

只接入 Android 时设置 `"ios": false`；只接入 iOS 时设置 `"android": false`。未禁用 iOS 却缺少有效 `sdkPath` 时，iOS prebuild 明确报错。沿用宿主的 `newArchEnabled`，不自动切换架构。

从此前版本迁移时：移除旧名称的包并安装上述新包，在 `plugins` 中仅配置 `expo-dimina-plugin`，业务导入统一使用 `react-native-dimina`；不要同时保留旧插件项。原有 JS API 和本地业务包格式不变。保存手工原生改动后重新生成工程，避免旧手工配置和新自动注册重复。

## 4. 原生接入行为与前提

### iOS

将官方 `didi/dimina` 源码放在 Expo 工程内部的 `vendor/dimina`，固定到**已安装 RN 包**的 `upstream.json` 所指定提交。当前为 `387e09833214ab9a8efefcb623cdf213b26400c3`。

不要把源码放在 `ios/`、`android/`、`node_modules/` 或项目外符号链接中；`prebuild --clean` 可能删除生成目录，EAS 也不能可靠上传项目外文件。插件不隐式下载或更换 SDK。

本地 clone 保留 `.git` 时会检查实际提交。上传 EAS 或复制不带 Git 元数据的源码前，运行 RN 包提供的准备工具：

```sh
node node_modules/react-native-dimina/scripts/prepare-ios-resources.mjs /absolute/path/to/expo-project/vendor/dimina
```

工具准备包内 JSSDK 并写入 `dimina-source.json`。EAS 无嵌套 `.git` 时读取该来源记录；它是来源声明，不是 SDK 签名或完整性证明。需要保证源码、来源记录和资源来自同一审核版本。

插件自动链接本地 SPM `Dimina` product、从已安装 RN 包生成 App target 的 Swift 宿主适配文件、在 Swift/ObjC AppDelegate 启动 RN 前注册，并提升最低 iOS 版本而保留更高值。不同的已有 JSSDK、未受管文件或手工注册冲突会被拒绝，不静默覆盖。

容器至少要求 iOS 14、Xcode 16+/Swift tools 6.0；所用 Expo/RN 可能要求更高版本。更换 SDK 路径、移除插件或处理手工接入冲突时，应在保存改动后重新生成原生工程。

### Android

自动配置固定 SDK Maven 坐标、依赖仓库、`minSdk >= 26`、`compileSdk >= 35`、Kotlin 至少 2.4.20、ZIP/JSON 的 `noCompress`，保留宿主更高版本。默认仅 `arm64-v8a`，与当前官方 SDK 的 ABI 一致。

可选项保持不变：`android.sdkCoordinate`（固定坐标）、`mavenRepository`（无凭据的 HTTPS 地址）、`kotlinVersion`（不低于 SDK 要求的正式版）、`arm64Only`（默认 true，false 仅保留宿主 ABI 配置，不代表 SDK 支持其他 ABI）。

不升级 Gradle wrapper、AGP 或 JDK，不跳过 Kotlin metadata 检查。旧 Expo 默认工具链不能原样假定兼容；AGP built-in Kotlin 也不保证采用配置的编译器版本，仍以 RN 包内实际编译器门禁为准。当前固定 SDK 的 JitPack 制品可用性未验证，需要时使用包含引擎及传递依赖的已审核内部 Maven 制品。

完整的原生限制和手动接入依据见 [RN 包文档](../react-native/README.md)。不要在启用 Expo 自动接入后重复执行手工 iOS 接线。

## 5. 生成与调用

准备好 SDK 和适合的工具链后：

```sh
npx expo prebuild --no-install
npx expo run:ios
# 或 Android ARM64 真机：
npx expo run:android --device
npx expo start --dev-client
```

业务代码仍然使用 RN 包，而不是把 Expo Config Plugin 当运行时 API：

```typescript
import { Dimina } from 'react-native-dimina';

await Dimina.initialize({ debugMode: false });
await Dimina.installMiniProgram('demo', absoluteReadableZipPath);
await Dimina.openMiniProgram({ appId: 'demo', path: 'pages/index/index?source=expo' });
```

本地包路径必须是宿主可读的绝对文件路径，不是 Asset URI、`file://` 或 `content://`。下载、包授权及签名/摘要验证由宿主负责，启动接受也不等于首屏就绪。插件不代申请所有设备权限，不放宽 ATS/信任设置，不注入账号凭据。

EAS 构建上下文需要包含 SDK 全部源码、来源记录、运行资源及本地两份安装包；检查 `.gitignore`/`.easignore`，不要只有开发机上存在。已有原生目录被提交时 EAS 可能不执行 prebuild，需要自行更新原生配置。后续 Pods/SPM/Maven 安装仍可能联网，不承诺整个构建离线。

## 6. 验证方式与边界

- `pnpm test`：配置保护、宿主包解析、peer 版本匹配、Swift/ObjC 注册和文件边界。
- `pnpm verify:prebuild /absolute/path/to/template`：使用官方 Expo 模板运行真实双端 mods 并检查重复生成幂等；可传 SDK 49/54/58 三个已解压的模板目录。
- `node scripts/verify-packages.cjs /absolute/rn.tgz /absolute/expo.tgz /absolute/pnpm.cjs`：在仓库外临时目录离线安装两份 tarball，核验包内容分离、Expo 入口及 RN 契约资源解析。需要对应依赖已在本机 pnpm 缓存中。

模板检查只执行 Config Plugins 的 `compileModsAsync`，SDK 使用配置夹具；安装包检查不启动 RN 运行时。**没有因此新增完整 Expo CLI、Pod/SPM/Maven 解析、原生 App 编译、签名、EAS 云构建或真机通过声明。** 仍面向标准 Groovy Android 模板与标准 Swift/ObjC AppDelegate，不支持自定义 Kotlin DSL 或未知模板的盲目改写。
