# react-native-dimina

用于接入官方 `didi/dimina` Android/iOS 小程序容器的独立 **Legacy Bridge + TurboModule** 插件。采用原生全屏 Activity / UINavigationController，不是 WebView 替代实现，也不是 Fabric 内嵌视图。两种架构复用相同容器逻辑和 8 项 JS API。

本目录拥有独立的 pnpm 工作区和锁文件，不改变桌面 IDE 的依赖、构建链或已有容器源码逻辑。新增代码采用 [MIT 许可证](LICENSE)，已开放 npm 发布配置，默认标签为 `next`；配置不代表已经发布。统一预演与发布步骤见 [npm 发布说明](../../docs/npm-publishing.md)。第三方 SDK 与运行资源仍遵循各自许可证及发行审核要求。

**Expo 项目**：Expo Config Plugin 已拆为独立的 `expo-dimina-plugin` 包，分别维护版本、依赖、测试和打包入口；本包不再携带 `app.plugin.js` 或 Expo 依赖。Expo 宿主需要同时安装两个包，并将 `expo-dimina-plugin` 配置到 `plugins`；业务 API 仍从本包导入。详见 [Expo 包文档](../expo/README.md)，不要再把本包名称写入 Expo 的 `plugins`。仍需自定义原生构建，不支持 Expo Go。

## 1. 基线与当前状态

- 适配目标：**RN 0.60-0.70 使用 Legacy Bridge；RN 0.71-0.81 可选 Legacy Bridge / TurboModule；RN 0.82-0.88 使用新架构**。更早 RN 或实验性 0.68-0.70 新架构不在本次范围内。
- React peer 范围从 `16.8.6` 扩展到 `19.x`，与宿主 RN 所要求的 React 版本匹配，不强制宿主升级 React。
- 发布入口为预编译 ES2017 CommonJS，旧 Metro 不需要解析现代 TypeScript、optional chaining 或 nullish coalescing。公开类型已用 TypeScript `3.8.3` 检查，不依赖新 RN 的 `CodegenTypes` 导出。
- 插件开发工具保持 RN `0.88.1` / React `19.3.1` / TypeScript `7.0.2`；Codegen 回归覆盖 `0.71.6`、`0.76.9`、`0.88.1`。安装插件的消费者不需要这些开发依赖。
- 官方容器源码：[`387e09833214ab9a8efefcb623cdf213b26400c3`](https://github.com/didi/dimina/tree/387e09833214ab9a8efefcb623cdf213b26400c3)，见 `upstream.json`。不要随意替换为 `latest.release`。
- Android 容器下限不变：API 26+、Java 17、Kotlin 编译器 2.4.20+、`arm64-v8a`、compileSdk 至少 35。RN 0.88.1 自身要求 compileSdk 37；不同 RN 版本取宿主与容器要求的较高值。旧宿主默认的 Kotlin/Gradle/AGP 不能原样使用。
- iOS 下限取容器 iOS 14 与宿主 RN 要求的较高值；例如 RN 0.88 需要 iOS 15.1。官方 Dimina SPM 仍要求 Xcode 16+/Swift tools 6.0，RN 0.88 要求 Xcode 16.1+，不会因为改用 Legacy Bridge 降低这些要求。

**已验证的具体范围**：15 项 JS 契约/架构选择/ES2017/旧类型检查测试；三版官方 Codegen；RN 0.60.6 和 0.71.19 官方头文件下 Legacy ObjC++ 桥接源码的语法与类型检查；RN 0.60.6 官方 AAR 下 Legacy Java 基础合约的编译；Swift 语法解析及隔离 Gradle 编译器版本门禁。JS 运行用的是原生模块替身，不是实际 RN 运行时。

**版本范围是适配目标与 peer 接纳范围，不是所有版本已通过完整构建或真机验收的声明。** 尤其旧 RN 与现代原生工具链的组合仍需宿主专项验证。尚未完成任何 RN 宿主的完整原生编译/链接和双端真机运行；本机 Xcode 13.2.1 不满足 SDK 要求，固定提交的 JitPack POM 探测超时，AAR 可用性也未验证。不通过降低 SDK、关闭 Kotlin metadata 检查或改变容器行为制造兼容声明。

## 2. 构建插件并加入宿主

**开发、测试和打包插件**仍使用 Node 22.23.5 和 pnpm 10.34.9，以下命令在本目录执行。消费者的包引擎约束已降为 Node 12.22+；实际宿主按所用 RN 的 Node 要求运行，旧版本消费者应安装打好的 `.tgz`，不要在旧 Node 环境安装本目录现代开发工具。

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm codegen
pnpm build
pnpm pack
```

可选的离线 Gradle 门禁回归检查（不编译 Android SDK）：

```sh
DIMINA_GRADLE_EXECUTABLE=/absolute/path/to/gradle node --test tests/toolchain.test.cjs
```

该检查通过本地临时 Maven 元数据验证旧编译器/未知编译器被拒绝、对齐版本被接受；未设置环境变量时默认跳过。它不证明完整宿主工具链已经兼容。

可复现的 Legacy 原生边界检查（传入从官方 npm 包解压的 RN 源码目录，iOS 检查需要 macOS/Xcode；可选 Android AAR 检查适用于随 npm 包携带 AAR 的旧 RN）：

```sh
node scripts/verify-legacy-native.mjs /absolute/path/to/react-native-0.60.6 /absolute/path/to/android.jar
node scripts/verify-legacy-native.mjs /absolute/path/to/react-native-0.71.19
```

这只检查桥接源码/基础合约，不构建 Dimina SDK、不链接 App、不运行设备。

在**实际 RN 宿主**中安装生成的本地 `.tgz`，不要在桌面工程根目录安装 RN：

```sh
pnpm add /absolute/path/to/react-native-dimina-0.1.0.tgz
```

Android Package 与 iOS CocoaPods 桥接代码使用自动链接；iOS 官方 SDK 和宿主适配文件仍需按下文显式添加。Expo Go 不包含此原生模块，Expo 项目需要自定义原生开发构建，并保留这些原生接入配置。

本包可以不安装 Expo 包而独立构建和打包。`upstream.json` 与 `ios/host/DiminaHostAdapter.swift` 是提供给外部接入工具的发布资源，Expo 包通过宿主实际安装的本包读取，不从源码相邻目录导入。不兼容的桥接资源变更需要协调 Expo 包的 peer 版本范围；两个包不要求同步版本号。

### 架构选择

- RN 0.60-0.70：使用 Legacy Bridge。Android 不应用 `com.facebook.react` 插件、不运行 Codegen；iOS 不导入生成的 Spec/Fabric。RN 0.68-0.70 的实验性新架构请关闭。
- RN 0.71-0.81：按宿主配置选择。传统模式 Android 使用 `newArchEnabled=false`、iOS 使用 `RCT_NEW_ARCH_ENABLED=0` 安装 Pods；新架构则分别使用 `true` 和 `1`，保留宿主自己的 RNGP/Codegen 设置。
- RN 0.82-0.88：沿用宿主新架构，不尝试启用已被 RN 移除的 Legacy 运行时。
- JS 优先查找 TurboModule，未找到时使用 `NativeModules.Dimina`；两者都不存在时明确提示重新链接/构建，不创建 Mock 模块或吞掉原生初始化错误。

## 3. Android 接入

### 宿主工具链前置条件

固定 Dimina 提交默认使用 Kotlin 2.4.20 生成 SDK；旧 RN 默认的 Kotlin 版本乃至 RN 0.88.1 默认的 Kotlin 2.2.x 都不能直接消费。只设置 Java/JVM target 17 或使用 AGP built-in Kotlin 不能解决 Kotlin metadata 不兼容。

需要由宿主显式对齐工具链。一组与固定 SDK 源码一致的候选配置是 **Gradle 9.6.1 + AGP 9.4.0 + Kotlin 2.4.20 + Java 17**；该组合尚未在真实 RN 宿主中完成构建验收。采用显式 KGP 而非 built-in Kotlin 时，将以下内容合并到现有宿主配置，保留 RN 原有插件和依赖：

```groovy
// Host android/build.gradle: merge into the existing buildscript block.
buildscript {
    ext.kotlinVersion = '2.4.20'
    dependencies {
        classpath 'com.android.tools.build:gradle:9.4.0'
        classpath 'org.jetbrains.kotlin:kotlin-gradle-plugin:2.4.20'
        // Keep the existing React Native Gradle plugin dependency.
    }
}
```

```properties
# Host android/gradle.properties, for the explicit KGP configuration above.
android.builtInKotlin=false
android.newDsl=false
```

宿主 app 模块也需要应用 `org.jetbrains.kotlin.android`，Gradle wrapper 则使用 9.6.1。这里只给出需要审核的接入配置，不直接修改或升级既有宿主工程。

插件会在 Kotlin 编译器依赖解析时检查实际解析到的 `kotlin-compiler-embeddable` 版本：无法识别、非正式版或低于 `upstream.json` 要求时明确报错。门禁不会自动更改版本，也不使用 `-Xskip-metadata-version-check`。更高工具链版本同样需要宿主自行完成兼容验收。

### 官方 SDK 依赖

插件从宿主解析实际 RN 版本：RN 0.60-0.70 使用该版本的 `com.facebook.react:react-native`，RN 0.71+ 使用 `react-android`；不会固定或额外安装第二份 RN runtime。原生工程无法通过 Node 定位 RN 时，可以用 `DiminaReactNative_reactNativeDir=/absolute/path/to/react-native` 指定目录。

**旧 RN 的 Maven 资源不要遗漏**：RN 0.60 等版本随 npm 包在 `react-native/android` 中携带 AAR，应保留宿主原有的本地 Maven 仓库与旧版 Hermes/JSC 配置；接入现代 Gradle 时如使用集中仓库，需要把这个本地 Maven 路径一并迁入，不能只添加 Maven Central。不要为旧宿主添加一个不同版本的 RNGP 来解决插件链接。

在宿主 `android/settings.gradle` 的依赖仓库中加入：

```groovy
dependencyResolutionManagement {
    repositories {
        google()
        mavenCentral()
        maven { url = uri('https://jitpack.io') }
    }
}
```

插件默认请求 `upstream.json` 中固定提交的 Maven 坐标。该坐标的远端可用性**未验证**；若 JitPack 尚未构建此提交或不可访问，应在受支持构建机按官方 Android 工程构建同一提交并发布到内部 Maven，不要改用缺少本版 API 的旧 AAR。

宿主 `android/gradle.properties` 可显式指定已审核的完整 SDK 坐标：

```properties
DiminaReactNative_sdkCoordinate=com.example.internal:dimina:your-fixed-build
```

上面的内部坐标是格式示例，不是可下载的依赖。需要同时发布官方 `engine-qjs` 及正确的传递依赖/POM；不能只复制一个核心 AAR。

如果采用源码复合构建，可在宿主 settings 中将固定源码的 Android build 加为 included build，并替换插件默认依赖：

```groovy
includeBuild('/absolute/path/to/dimina/android') {
    dependencySubstitution {
        substitute module('com.github.didi.dimina:dimina') using project(':dimina')
    }
}
```

这只是源码接线方式，不代表 Gradle/NDK 已通过兼容验证。included build 使用的是**宿主的 Gradle 进程，不会启动 SDK 自己的 wrapper**，因此仍须先对齐上面的工具链，另备 CMake 3.22.1。插件不擅自升级宿主 Gradle 或关闭版本检查。AGP 9 默认使用 built-in Kotlin，插件仅在 AGP 8 或宿主明确关闭 built-in Kotlin 时应用独立 Kotlin Android 插件。

**配套 App 的 API 34 源码变体**：`apps/preview-companion` 使用固定提交的隔离源码副本与 Kotlin 2.0.21 重编核心/引擎，不消费原 Kotlin 2.4.20 预编译 AAR。此模式通过生成的 `DiminaReactNative_sdkSourceManifest` 指定来源清单，桥接会检查固定提交、API 34 策略、编译器版本及确实存在的同目录 included build，然后继续执行实际 Kotlin 编译器门禁；缺少或不匹配时拒绝。普通宿主不设置该选项，原预编译 SDK 的 2.4.20 最低要求不变。不能只添加一个低版本字符串来绕过原 AAR 的 metadata 检查。实际构建入口与边界见[配套 App](../../apps/preview-companion/README.md)。

### 运行配置与资源

- 本插件通过 JS `initialize()` 调用 SDK 初始化；不要在 Application 中再独立调用 `Dimina.init()`。原生 SDK 已被其他代码初始化时，插件会拒绝接管未知配置。
- 使用完整官方 AAR 或完整源码模块，保留其 JSSDK assets、Manifest、consumer rules 及引擎 native 库。
- 宿主最低 API 26，并配置 ARM64 目标。x86_64 Android 模拟器不在此 SDK ABI 范围内。
- 检查合并后的权限和 `${applicationId}.fileprovider` 冲突；插件不会主动申请全部权限，也不会修改 SDK 的 FileProvider。
- 内置业务包放在宿主 `app/src/main/assets/jsapp/<appId>/`，包含 ZIP 外的 `config.json` 和 `<appId>.zip`。也可以完全使用下文的本地安装方式。
- 宿主资源打包时按官方说明保留 `json/zip` 的 `noCompress` 配置。

## 4. iOS 接入：CocoaPods 桥接 + SPM SDK

官方当前没有可直接依赖的 Dimina pod。**不要在 Podfile 或 podspec 中虚构 `pod 'Dimina'`。** 本插件的 Pod 只编译 `ios/bridge`，实际 SDK 适配文件在 app target 中编译，从而无需手工修改 Pods 工程来链接 SPM。

### 准备官方源码和 JSSDK

克隆官方源码并检出 `upstream.json` 的提交。当前提交中的 `Resources/JsSdk.bundle` 是空占位，直接添加远程 SPM 包不能保证运行资源完整；包内空 bundle 还会阻止向宿主 bundle 回退。

在本插件目录执行：

```sh
node scripts/prepare-ios-resources.mjs /absolute/path/to/dimina
```

脚本校验检出提交，然后将官方 `shared/jssdk/config.json`、`main.zip` 复制到该源码的 `iOS/dimina/Resources/JsSdk.bundle`，不修改引擎逻辑。请使用专门用于构建的源码副本，避免覆盖自行维护的运行时资源。

在 Xcode 中通过 **Add Local Package** 添加这份已准备资源的源码根目录，并将 **Dimina** product 链接到宿主 app target。不要只添加到测试 target 或 Pod target。

业务包可随后通过 `installMiniProgram()` 安装。需要随包业务时，按官方格式准备 `Resources/JsApp.bundle/<appId>/config.json` 和 `<appId>.zip` 后再构建该本地 SPM 包；只往宿主主 Bundle 放文件不足以覆盖包内空资源目录。

### 添加宿主适配文件并注册

1. 在宿主 `ios` 目录执行对应 RN 版本的标准 `bundle exec pod install`，保留已有自动链接。传统架构仅依赖 `React-Core`；新架构使用宿主的 `install_modules_dependencies`/Codegen。不要向 RN 0.60 等旧宿主硬塞新版本的 `RCTAppDependencyProvider`。
2. 将本插件的 `ios/host/DiminaHostAdapter.swift` 添加到 **app target 的 Compile Sources**；不要添加到 Pods target。该文件实际调用官方 SDK，不是仅供参考的伪代码。
3. 在 AppDelegate 的启动路径、创建 RN runtime **之前**注册一次：

```swift
import DiminaReactNative

// Inside application(_:didFinishLaunchingWithOptions:), before RN startup:
RNDiminaHostRegistry.registerHost(DiminaHostAdapter())
```

注册表强持有适配器，Fast Refresh/JS reload 不会重新创建它。未注册时 JS 调用拒绝并返回 `E_NO_HOST`。不要在每次 React 页面挂载时重复注册新实例。

适配器使用独占的 fullScreen 导航容器，不替换 `window.rootViewController`，不接管 RN 共用导航栈。隐藏后保留原生运行实例；重复打开遵循 SDK 的恢复语义。iOS 同时只展示一个由该适配器打开的 modal，打开另一小程序前先隐藏/关闭当前实例。SDK 内部跨小程序跳转仍由 SDK 管理，不将子实例伪装成 RN 自己登记的独立实例。

按业务需要补齐宿主 Info.plist 权限用途说明。相机、定位等权限拒绝仍需真机验证。

## 5. JavaScript / TypeScript 使用

```typescript
import { Dimina } from 'react-native-dimina';

await Dimina.initialize({
  debugMode: false,
  showCapsule: true,
  showLaunchLoading: true,
});

// Native code must first download/copy an authorized ZIP to a readable local path.
const installedVersion = await Dimina.installMiniProgram('demo', absoluteZipPath);

const accepted = await Dimina.openMiniProgram({
  appId: 'demo',
  name: 'Demo',
  path: 'pages/index/index?source=react-native',
  versionCode: installedVersion.versionCode,
  scene: 1001,
});

if (!accepted) {
  // iOS can report that the native launch path was not accepted.
}

const version = await Dimina.getAppVersionInfo('demo');
await Dimina.hideMiniProgram('demo');
await Dimina.openMiniProgram({ appId: 'demo' });
await Dimina.closeMiniProgram('demo');

// Keeps persistent user data by default. Pass true only for an explicit wipe.
await Dimina.uninstallMiniProgram('demo');
```

所有方法返回 Promise。错误保留原生 `code/message`；参数无效在进入原生前以 `TypeError` 拒绝。`appId` 限定为字母、数字、下划线和连字符。

### 本地包格式

`packagePath` 必须为宿主可读的**绝对文件路径**，不是 `file://`、`content://` 或 HTTP URL。ZIP 根目录至少为：

```text
config.json
main/app-config.json
main/logic.js
```

根 `config.json` 至少包含匹配的 `appId` 与非负整数 `versionCode`，推荐同时提供 `name/path/versionName`。不要额外套一层 appId 目录。注意这与“ZIP 外放 config.json”的内置包格式不同。

安装成功返回实际 SDK 元数据，不自动打开、不删除源 ZIP，保留用户数据；SDK 支持同版本替换和降级。包授权、下载、摘要/签名验证、渠道与回滚策略由宿主负责，插件不实现发布平台。

## 6. 必须区分的调用语义

- `initialize()`：相同配置幂等，不允许运行中修改进程级配置。Android 不重置 SDK 单例；iOS debug 配置用于随后创建的实例。
- `openMiniProgram()`：Android 仅代表同步启动请求未抛错；iOS 使用官方 ObjC facade 的真实启动 Bool。**两端都不代表 Page.onReady、首屏绘制完成或业务已可用。**
- 再次打开已有 appId 通常恢复原页面栈，不保证跳转到新 path；需要重建时先正常关闭。
- `hideMiniProgram()`：保留运行状态，但仍可能被 SDK 的内存压力/后台保留策略淘汰；胶囊关闭通常是隐藏，不是销毁。
- `closeMiniProgram()`：Android 的 true 仅为接受退出请求；iOS 跟随官方关闭回调。false 不转换成成功。
- `destroyAllMiniPrograms()`：显式影响整个 SDK，包括非 RN 创建的实例。保留安装包和持久数据，返回不等于所有底层线程/内存已释放。只有确认可影响全部实例时才调用。
- React runtime 失效时不自动全局销毁；旧实例回调不再投递到已失效的模块。已开始的安装/卸载没有伪造的取消能力，可能继续完成。
- `getAppVersionInfo()`：查询已展开的完整磁盘包，不是运行状态或内置 ZIP 存在性。不存在返回 null；查询异步执行。
- `versionCode/versionName`：Android 内置资源版本参与启动配置；iOS 以包内元数据为准，不支持覆盖磁盘版本。
- `updateManifestUrl`：可选 HTTPS **manifest** 地址，不是 ZIP 地址。完全由宿主安装和管理版本时应省略，避免与 SDK 自动更新竞争。

本版不暴露双向业务消息、ready 事件、账号/租户隔离、任意 JS 执行、RN 布局内嵌容器或真机调试。`apiNamespaces` 只配置 SDK 命名空间，不等于已经实现 RN 业务 Bridge。若需要业务 ready/消息，应另行基于官方 `extBridge` 协议实现，并处理来源身份、超时、取消及 reload 失效，不能靠固定延时推断。

## 7. 待宿主验收

在现代构建机和真实 RN app 中完成以下检查后，才能宣称双端接入成功：

- Android Gradle 构建、固定 SDK/引擎依赖解析、合并 Manifest、ARM64 安装运行。
- iOS CocoaPods + SPM 链接、Swift/ObjC 协议类型检查及实际 app 编译。纯库目录没有 `.xcodeproj`，不能替代完整宿主 Codegen 安装流程。
- 双端首次打开、失败返回、胶囊隐藏后重开、正常关闭、重复点击和前后台切换。
- 本地安装升级/同版本/降级、错误 ZIP 保留旧包、安装和启动竞争、卸载保留/清空数据。
- RN reload 后配置幂等、旧回调失效、容器不会被误关；权限拒绝和业务首屏。

上游源码、JSSDK 与编译器的版本独立。桌面模板编译通过，不代表原生运行时兼容或以上验收已通过；正式分发前另需完成 SDK/运行时的 LICENSE、NOTICE 与依赖审核。
