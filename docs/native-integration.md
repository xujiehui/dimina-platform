# 原生宿主接入与维护手册

本文承接三个 npm 包的详细原生接线、资源准备、生命周期语义和维护验证。开始前请先阅读所用包的 README：

- [react-native-dimina](../adapters/react-native/README.md)：JS API 与 RN 原生桥接。
- [expo-dimina-plugin](../adapters/expo/README.md)：基础 Expo 工程配置。
- [dimina-wechat-navigation](../adapters/wechat-navigation/README.md)：可选的原生导航样式增强。

本文针对当前 `0.1.x` 接口。SDK 固定提交记录在各包 `upstream.json`，当前为 `387e09833214ab9a8efefcb623cdf213b26400c3`。上游源码、JSSDK、编译器和适配包版本分别管理，不随意替换为浮动版本。

## 1. 接入路线与准备

普通 RN 使用 RN 包，并按本文手动配置 SDK。Expo 同时安装 RN 包和基础插件，通过 prebuild 配置；启用导航增强时，用导航插件项替代基础插件项，但基础包仍须安装。

适配器不提供 WebView 替代实现或 Fabric 内嵌视图。Android 使用原生 Activity，iOS 使用独占的全屏导航容器。Expo Go 不包含该原生模块，需要自定义原生构建。

### 固定 SDK 源码

在实际宿主工程根目录准备专用源码副本：

```sh
git clone https://github.com/didi/dimina.git vendor/dimina
git -C vendor/dimina checkout 387e09833214ab9a8efefcb623cdf213b26400c3
git -C vendor/dimina rev-parse HEAD
```

先与已安装 RN 包的 `upstream.json` 核对提交。SDK 不放入会被 prebuild 清理的 `android/`、`ios/`，也不放入 `node_modules`。工具不会自动下载或切换 SDK。

普通源码导航准备要求输入本身是固定提交的 Git 仓库根目录；无 `.git` 的源码归档不自动视为等价来源。基础 Expo 的 iOS 来源记录机制见下文，不应混用于导航准备。

## 2. React Native 手动接入

### 架构选择

- RN 0.60-0.70：Legacy Bridge；RN 0.68-0.70 的实验性新架构不在支持范围内。
- RN 0.71-0.81：根据宿主配置选择 Legacy Bridge 或 TurboModule。
- RN 0.82-0.88：使用新架构，不尝试开启已被宿主移除的 Legacy 运行时。

传统架构 Android 使用 `newArchEnabled=false`，iOS 使用 `RCT_NEW_ARCH_ENABLED=0` 安装 Pods；新架构使用相应开启配置，保留宿主原有 RNGP / Codegen 设置。

JS 优先解析 TurboModule，再查找 `NativeModules.Dimina`；均不存在时明确报错，不使用 Mock 或隐藏初始化错误。普通宿主自动链接桥接代码，但 SDK 与 iOS 宿主适配仍需配置。

### Android 工具链

固定 SDK 要求 Java 17、Kotlin 编译器 2.4.20+、minSdk 26、compileSdk 至少 35，以及 `arm64-v8a`。所用 RN 要求更高版本时取较高值，例如 RN 0.88.1 要求 compileSdk 37。

旧 RN 默认 Kotlin/Gradle/AGP 不能原样假定兼容。只设置 Java/JVM target 17 或使用 AGP built-in Kotlin，不能消除已有 AAR 的 Kotlin metadata 版本要求。

一组与固定 SDK 源码一致的候选工具链为 Gradle 9.6.1、AGP 9.4.0、Kotlin 2.4.20、Java 17。**这不是已完成普通 RN 宿主全矩阵验收的推荐组合**，升级前需验证宿主自身支持情况。

使用独立 Kotlin Gradle Plugin 而非 built-in Kotlin 时，将配置合并到宿主原有工程，保留 RN 插件：

```groovy
// android/build.gradle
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
# android/gradle.properties, only for the explicit Kotlin plugin configuration
android.builtInKotlin=false
android.newDsl=false
```

宿主 app 模块也需应用对应 Kotlin 插件，并对齐 Gradle wrapper。适配器只检查实际解析的 Kotlin 编译器，不自动升级宿主或使用 `-Xskip-metadata-version-check`。

### Android SDK 依赖

在宿主适用的依赖仓库作用域保留 Google / Maven Central，并加入固定 SDK 所需仓库：

```groovy
// android/settings.gradle, merge with the existing repository configuration
dependencyResolutionManagement {
    repositories {
        google()
        mavenCentral()
        maven { url = uri('https://jitpack.io') }
    }
}
```

默认请求 `upstream.json` 的完整 Maven 坐标，其远端可用性仍为未验证状态。若该固定提交制品不可用，应从同一提交构建并使用已审核的内部 Maven 制品，不改用缺少当前 API 的旧 AAR。

```properties
# Example format only; this coordinate is not a downloadable dependency.
DiminaReactNative_sdkCoordinate=com.example.internal:dimina:your-fixed-build
```

内部 Maven 必须包含官方 `engine-qjs`、正确的 POM 和传递依赖，不能只复制核心 AAR。完整源码复合构建也可替代坐标：

```groovy
// android/settings.gradle
includeBuild('/absolute/path/to/host/vendor/dimina/android') {
    dependencySubstitution {
        substitute module('com.github.didi.dimina:dimina') using project(':dimina')
    }
}
```

included build 使用宿主 Gradle 进程，不启动 SDK 自己的 wrapper；仍需对齐原生工具链及 CMake 3.22.1。代码接线不等于编译或链接已通过。

适配器从宿主解析 RN 版本，RN 0.60-0.70 使用该版本的 `react-native` Maven artifact，RN 0.71+ 使用 `react-android`，不安装第二份 RN runtime。

旧 RN 随 npm 包携带的本地 Maven 目录、Hermes/JSC 配置需要保留；集中仓库时同样不能遗漏。无法通过 Node 定位 RN 时，可设置 `DiminaReactNative_reactNativeDir` 为实际 RN 目录。

### Android 资源与初始化

- 保留完整 SDK 的 JSSDK assets、Manifest、consumer rules 和原生引擎库。
- 使用 API 26+ / ARM64 设备；不要将 SDK 声明为支持 x86_64 模拟器。
- 按业务审核 Manifest 权限和 `${applicationId}.fileprovider` 冲突，不自动申请全部权限。
- 按官方格式内置业务包时，使用 `assets/jsapp/<appId>/config.json` 与同目录 `<appId>.zip`，保留 JSON/ZIP 的 `noCompress` 设置。
- 由 JS `initialize()` 调用 SDK 初始化，不再在 Application 独立调用 `Dimina.init()`；适配器拒绝接管已被其他代码初始化的未知配置。

### API 34 源码变体

仓库配套 App 从固定提交导出隔离源码，以 Kotlin 2.0.21 重编核心和引擎；不是用低版本编译器消费 Kotlin 2.4.20 AAR。

该路径要求有效的 `DiminaReactNative_sdkSourceManifest`、固定提交、API 34 策略、编译器版本和真实 included build，随后仍执行编译器门禁。普通宿主不要设置该例外来绕过 metadata 检查。

具体准备策略与已验证范围见 [Dimina Preview](../apps/preview-companion/README.md)。其成功构建不能外推为所有 RN/Expo 宿主组合已兼容。

### iOS SDK 与资源

容器要求至少 iOS 14、Xcode 16+ / Swift tools 6.0；所用 RN/Expo 可能要求更高版本。Legacy Bridge 不会降低 SDK 要求。

当前没有可直接依赖的官方 Dimina Pod，不添加虚构的 `pod 'Dimina'`。CocoaPods 仅编译本包桥接；官方 SDK 通过本地 SPM 链接，Swift 宿主适配文件在 app target 编译。

在宿主工程根目录执行：

```sh
node node_modules/react-native-dimina/scripts/prepare-ios-resources.mjs \
  /absolute/path/to/host/vendor/dimina
```

工具核对 Git 提交，将 `shared/jssdk/config.json`、`main.zip` 复制到 SDK 的 `iOS/dimina/Resources/JsSdk.bundle`，并写入 `dimina-source.json`。此命令会准备输入副本，须使用专门构建副本，避免覆盖自行维护的资源。

固定源码原有的空 bundle 占位不代表资源已齐全。仅添加远程 SPM 包、只把 JSSDK 放到宿主主 Bundle，都不能保证覆盖 SDK 包内的空资源目录。

### iOS 桥接和宿主注册

1. 按宿主 RN 版本的标准流程执行 `bundle exec pod install`，保留自动链接；传统架构仅依赖 React-Core，新架构使用宿主 Codegen 流程。
2. 在 Xcode 中 Add Local Package，添加已准备资源的 SDK 根目录，将 `Dimina` product 链接到 **app target**。
3. 将已安装包内的 `ios/host/DiminaHostAdapter.swift` 加入 **app target 的 Compile Sources**，不是 Pods target。
4. 在 AppDelegate 启动路径中，创建 RN runtime 之前注册一次：

```swift
import DiminaReactNative

RNDiminaHostRegistry.registerHost(DiminaHostAdapter())
```

不要向旧 RN 强行添加新版本才有的 `RCTAppDependencyProvider`。注册表强持有适配器，不在每次页面挂载时重新注册；缺少注册会返回 `E_NO_HOST`。

导航容器不替换 `window.rootViewController` 或接管 RN 导航栈。同一时刻只展示一个由该适配器打开的 modal；打开另一个前先隐藏或关闭当前实例。按业务补齐 Info.plist 权限用途说明。

随 SDK 内置业务时，按官方 `Resources/JsApp.bundle/<appId>/config.json` 和 `<appId>.zip` 格式准备，再构建本地 SPM 包；也可通过 JS API 单独安装业务 ZIP。

## 3. Expo 配置详解

配置示例见 [Expo README](../adapters/expo/README.md)。插件从**宿主实际安装的 RN 包**读取固定 SDK 元数据和 Swift 适配器，不回退到相邻源码目录，也不加载 RN JS runtime。

### 选项

- `android: false` / `ios: false`：禁用对应平台配置。
- `ios.sdkPath`：项目内 SDK 相对目录，例如 `vendor/dimina`；启用 iOS 时必须提供。
- `android.sdkCoordinate`：固定的 `group:artifact:version`，默认取 RN 包来源清单，拒绝动态或 snapshot 版本。
- `android.mavenRepository`：不带凭据和 Gradle 插值的 HTTPS 地址，默认 `https://jitpack.io`。
- `android.kotlinVersion`：稳定三段版本，不得低于固定 SDK 的 2.4.20 要求。
- `android.arm64Only`：默认 `true`；设置 `false` 仅保留宿主 ABI 配置，不代表 SDK 支持其他 ABI。

沿用宿主的 `newArchEnabled`，不自动切换架构。插件配置 minSdk、compileSdk、Kotlin、SDK 仓库和 `noCompress` 时保留宿主更高要求，但不会自动升级 Gradle wrapper、AGP 或 JDK。

iOS 自动链接本地 SPM product、生成 app target 的 Swift 适配文件，并在 Swift/ObjC AppDelegate 中注册。不同 JSSDK、未知文件或既有手工注册发生冲突时拒绝覆盖，不要求用户重复手动接线。

插件面向标准 Groovy Android 模板与标准 Swift/ObjC AppDelegate；不对自定义 Kotlin DSL 或未知模板做近似改写。Config Plugins 的 peer 范围不等于整个 Expo SDK 矩阵已原生构建通过。

### 生成工程与迁移

保存并审查已有原生改动后运行：

```sh
npx expo prebuild --no-install
npx expo run:android --device
# Or build iOS on a host with the required Xcode toolchain:
npx expo run:ios
```

更换 SDK 路径、移除插件或解决重复注册时，应在备份后重新生成或调整工程。`prebuild --clean` 会重建原生目录，不应在未保存手工修改时直接使用。

迁移旧插件名称时，仅在 `plugins` 中注册 `expo-dimina-plugin`，业务代码从 `react-native-dimina` 导入。启用导航增强时按下一节替换插件项，不能同时注册两套接线。

### EAS 与无 Git 的构建上下文

基础 Expo 插件可在本地固定 clone 上核对提交，准备 JSSDK 并写入 `dimina-source.json`。上传无嵌套 `.git` 的 EAS 归档前，应先显式运行 RN 包的 iOS 资源准备命令。

来源记录是版本声明，不是 SDK 签名或完整性证明。构建上下文必须包含 SDK 全部源码、来源记录、运行资源和所安装的包；检查 `.gitignore` / `.easignore`，不要依赖开发机外部目录或符号链接。

已提交原生目录时，EAS 可能不执行 prebuild，应自行确认工程配置更新。Pods/SPM/Maven 安装仍可能联网；这些配置不承诺离线构建，也不表示仓库已经执行 EAS 上传。

## 4. 导航增强手动接入

Expo 通常使用 [导航包 README](../adapters/wechat-navigation/README.md) 的插件配置。普通 RN 不依赖 Expo，分别准备所需平台：

```sh
node node_modules/dimina-wechat-navigation/scripts/prepare-sdk.cjs \
  --platform android --source "/absolute/path/to/host/vendor/dimina" \
  --output-root "/absolute/path/to/host/.dimina/wechat-navigation/android"

node node_modules/dimina-wechat-navigation/scripts/prepare-sdk.cjs \
  --platform ios --source "/absolute/path/to/host/vendor/dimina" \
  --output-root "/absolute/path/to/host/.dimina/wechat-navigation/ios"
```

工具导出固定 Git 对象到隔离目录，保留许可证并核对输入、输出与工具摘要；普通源码中的未提交修改不进入导出。不覆盖输入源码或已安装包，重复运行会校验并复用，篡改或未知输出会报错。

### Android 单一 SDK 接线

将准备结果中的 `androidRoot` 作为 included build；下列 `<prepared-directory>` 是占位名称，必须替换为命令实际返回路径：

```groovy
// android/settings.gradle
includeBuild('../.dimina/wechat-navigation/android/<prepared-directory>/android') {
    dependencySubstitution {
        substitute module('com.github.didi.dimina:dimina') using project(':dimina')
    }
}
```

```properties
# android/gradle.properties
DiminaWechatNavigation_manifest=../.dimina/wechat-navigation/android/<prepared-directory>/dimina-navigation-source.json
```

```groovy
// android/build.gradle
apply from: '../node_modules/dimina-wechat-navigation/android/verify-navigation-sdk.gradle'
```

API 34 兼容源码重编还需将同一清单路径设为 `DiminaReactNative_sdkSourceManifest`，普通固定上游源码不要设置此属性。导航工具不创建 API 34 基础变体，不升级宿主工具链或关闭 metadata 校验。

### iOS 单一 SPM 接线

使用准备结果的 `sourceRoot` 作为本地 SPM 根目录，并保留基础 RN 包的桥接、Swift 适配器及注册流程。输出已包含 JSSDK，不再执行会修改输入副本的资源准备命令。

只链接定制 SDK 的一个 `Dimina` product，不同时链接原始 SDK。插件拒绝既有不同 SDK 引用，不自动删除用户的 Xcode 配置。

### 源码路径与恢复

Expo `sdkPath` 必须是宿主内普通目录，不能在生成的 `android/`、`ios/` 或 `node_modules` 中；拒绝路径穿越、符号链接、控制字符和 Gradle `$` 插值路径。启用的平台必须提供配置，禁用的平台显式设为 `false`。

云构建需要固定 Git 对象或经审核的 API 34 兼容输入；基础 Expo 的来源记录不能代替导航工具所需的输入完整性。

卸载 npm 包不会撤销已生成的配置。切回官方 SDK 前，先保存改动，再移除导航的 SDK 引用、清单属性及根校验块，恢复基础插件项或手动接线。旧 `DiminaReactNative_navigationManifest` 接线不应与新接线并存。

## 5. API 生命周期与本地包

RN README 包含八个公开方法及最小示例；其返回值必须按以下边界理解：

- `initialize()` 相同配置幂等，不允许运行中重设进程级配置；Android 不重置 SDK 单例，iOS debug 配置作用于之后创建的实例。
- `openMiniProgram()` 仅报告原生启动请求是否被接受，不代表 `Page.onReady`、首屏或业务可用；再次打开同一 appId 通常恢复已有页面栈，不保证切换到新的 path。
- `hideMiniProgram()` 保留实例状态，但 SDK 可能因内存压力回收；胶囊关闭通常是隐藏，不是销毁。
- `closeMiniProgram()` 在 Android 表示退出请求被接受，iOS 遵循官方关闭回调，`false` 不转换为成功。
- `destroyAllMiniPrograms()` 影响整个 SDK，包括非 RN 创建的实例；不删除包或用户数据，返回不等于所有底层资源立即释放。
- `getAppVersionInfo()` 查询已展开的磁盘包，不是运行状态或内置 ZIP 是否存在；不存在时返回 `null`。
- `uninstallMiniProgram()` 默认保留持久用户数据，仅明确传 `true` 才请求清除。

React runtime 失效不会自动销毁全局 SDK，旧实例回调不再投递到失效模块。已开始的原生安装/卸载没有虚构的取消能力，可能继续完成。

安装 ZIP 的根目录至少为：

```text
config.json
main/app-config.json
main/logic.js
```

根配置至少包含匹配的 `appId` 与非负整数 `versionCode`，推荐包含 `name`、`path`、`versionName`。不要再套 appId 目录；这与内置包 ZIP 外的配置格式不同。

宿主负责授权下载/复制、长度与摘要/签名检查，再提供设备可读的绝对路径。安装返回实际 SDK 元数据，不自动打开或删除源 ZIP，支持同版本替换及降级。渠道、回滚与发布平台不由适配包实现。

`openMiniProgram` 的 `versionCode/versionName` 参与 Android 内置包选择，iOS 以磁盘元数据为准。`updateManifestUrl` 是 HTTPS manifest，不是 ZIP 下载地址；宿主自行管理包时应省略。

`apiNamespaces` 仅配置 SDK 命名空间，不是已实现的双向业务 Bridge。当前不暴露业务 ready 事件、账号/租户隔离、任意 JS 执行或 RN 布局内嵌容器。

## 6. 维护与验证

以下命令只面向**源码仓库**，不是 npm 消费者安装后需要执行的步骤。使用 Node 22.23.5 / pnpm 10.34.9，保持各适配包独立工作区及锁文件。

在仓库根目录执行：

```sh
pnpm --dir adapters/react-native install --frozen-lockfile
pnpm --dir adapters/react-native typecheck
pnpm --dir adapters/react-native test
pnpm --dir adapters/react-native codegen
pnpm --dir adapters/react-native build

pnpm --dir adapters/expo install --frozen-lockfile
pnpm --dir adapters/expo test
pnpm --dir adapters/wechat-navigation install --frozen-lockfile
pnpm --dir adapters/wechat-navigation test

pnpm publish:npm
```

先生成 RN 的 `lib` 再安装依赖它的本地包。最后一条仅测试、打包及发布预演，真实上传需显式选项；版本与失败恢复见 [发布说明](npm-publishing.md)。

专项原生与安装检查在各包目录执行，需要相应外部工具或已准备输入：

```sh
# adapters/react-native
DIMINA_GRADLE_EXECUTABLE=/absolute/path/to/gradle node --test --test-concurrency=1 tests/*.test.cjs
node scripts/verify-legacy-native.mjs /absolute/path/to/react-native-0.60.6 /absolute/path/to/android.jar
node scripts/verify-legacy-native.mjs /absolute/path/to/react-native-0.71.19

# adapters/expo
pnpm verify:prebuild /absolute/path/to/expo-template
node scripts/verify-packages.cjs /absolute/rn.tgz /absolute/expo.tgz /absolute/pnpm.cjs

# adapters/wechat-navigation
DIMINA_SWIFT_EXECUTABLE=/absolute/path/to/swift pnpm test
DIMINA_GRADLE_EXECUTABLE=/absolute/path/to/gradle node --test --test-concurrency=1 tests/*.test.cjs
node scripts/verify-expo-prebuild.cjs /absolute/expo-template /absolute/pinned-sdk-repository
node scripts/verify-packages.cjs /absolute/navigation.tgz /absolute/rn.tgz /absolute/expo.tgz /absolute/pnpm.cjs
```

离线归档检查要求对应依赖及 registry 解析元数据已在本机 pnpm 缓存中；冻结安装不一定填满元数据缓存。Actions 的预热与完整执行范围见 [构建文档](github-actions.md)。

契约替身、代码生成、旧 RN 头文件语法检查、隔离 Gradle / Swift 检查和 Config Plugins mods 各自只证明对应边界。它们不等于完整原生 App 编译、链接、设备视觉或全部版本矩阵验收。

在支持的构建机与授权设备上，仍需核验安装/首屏、返回/隐藏/重开、前后台、重复点击、升级/降级、错误包保留旧版本、卸载数据策略、RN reload 及权限拒绝。

## 7. 许可证与发行

适配包新增代码采用各自 MIT LICENSE；SDK、JSSDK 及其衍生内容继续遵守上游 Apache-2.0 等条款。隔离准备保留上游许可，来源/摘要清单不是可信签名或完整许可审核。

实际分发前应核对产物内 LICENSE / NOTICE、原生依赖、签名、安全与兼容范围。普通 RN 基础 SDK 的 Maven 可用性仍需落实；Android 配套 App 的源码重编不证明该默认 Maven 路径可用。

一般问题和兼容反馈见 [贡献指南](../CONTRIBUTING.md)，漏洞、凭据或用户数据相关问题按 [安全说明](../SECURITY.md) 私密报告，第三方义务见 [分发说明](../THIRD_PARTY_NOTICES.md)。
