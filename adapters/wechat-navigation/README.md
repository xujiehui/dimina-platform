# dimina-wechat-navigation

为 Dimina 提供可选的 **Android / iOS 微信风格导航栏**，不修改 `react-native-dimina` 或 `expo-dimina-plugin` 的文件、版本、公开 API 或默认接入方式。本包不提供第二套原生桥接，不创建 React Native 浮层，不使用全局 `UIAppearance` 或方法替换。

已有两个包仍负责桥接和基础工程接入。本包准备固定 SDK 的隔离副本并做必要的构建接线；因此实际编入宿主的是经过导航样式定制的 SDK，而不是未修改的官方二进制。没有安装或启用本包的宿主保持原行为。

## 1. 样式和行为范围

- Android 导航内容区 44dp、17sp 中等字重标题；iOS 保留原生 44pt 内容区，标题调整为 17pt 中等字重、单行省略及对称安全留白。
- 两端胶囊为 87 × 32、右距 7，使用细描边、轻量图标和随前景色变化的分隔线；保留宿主显式配置的胶囊颜色。
- 页面标题、黑白文字、背景色、导航 loading 与 `navigationStyle: "custom"` 继续由原 SDK 处理；不强行覆盖业务设置。
- Android UI 与几何 API 共用布局常量；iOS 胶囊与 API 共用 `DMPMenuButtonLayout`，保留平台既有横竖屏及安全区偏移，不把设备像素直接当作逻辑尺寸。
- 返回、首页、更多菜单、关闭/隐藏及系统返回手势的原有回调不变。Studio Web 不属于本包，不影响宿主自己的导航栏。

本包新增代码采用 [MIT](LICENSE)，SDK 及其衍生源码继续遵守上游 Apache-2.0 等第三方许可。准备副本保留上游许可证；来源清单是完整性记录，不是可信签名。

## 2. 安装与默认行为

本包为独立 pnpm 工作区，已开放 npm 发布配置，默认标签为 `next`；配置不代表已经发布。统一预演与发布步骤见 [npm 发布说明](../../docs/npm-publishing.md)。开发环境使用 Node 22.23.5 / pnpm 10.34.9；准备工具要求 Node 18+、Git 与 tar。

普通 RN 安装 `react-native-dimina` 和本包。Expo 安装三份包：

```sh
pnpm add /absolute/path/react-native-dimina-0.1.0.tgz \
  /absolute/path/expo-dimina-plugin-0.1.0.tgz \
  /absolute/path/dimina-wechat-navigation-0.1.0.tgz
```

本包只支持已审核的基础包 `0.1.x` 与 `upstream.json` 的固定 SDK 提交。升级依赖时需要重新核对补丁和基础 Config Plugin 的构建接缝；不能直接使用 `latest`。普通 RN 不需要安装 Expo 包，只有 Expo Config Plugin 入口会解析它。

## 3. Expo 使用

用本包的插件项**替代**单独的 `expo-dimina-plugin` 插件项，两个基础包仍保持安装。本包复用已安装基础 Expo 包的构建函数；不要同时注册两套 SDK 接线。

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

SDK 源码须提前准备在项目内部，Git HEAD 与固定提交一致。插件不联网下载 SDK，不修改输入目录或已安装包，只在 `.dimina/wechat-navigation/<platform>` 下生成按来源和工具摘要命名的隔离副本。Git 工作区未提交的修改不会进入普通 SDK 导出。`sdkPath` 不接受生成的 `android/` / `ios/`、`node_modules`、`..`、符号链接、控制字符或 Gradle `$` 插值路径。

- 只构建一个平台时将另一个明确设为 `false`；同时禁用不会解析依赖或生成资源。
- Android 可选 `kotlinVersion`、`arm64Only`。普通源码仍要求 API 35 / Kotlin 2.4.20；仅独立准备并通过摘要校验的 API 34 兼容基础副本允许较低工具链。本包不自动创建 API 34 变体、不升级宿主 wrapper/AGP/JDK、不关闭 metadata 检查。
- Android settings 只接入一个定制 SDK build；根 build 引用本包的清单验证脚本。API 34 通过原 RN 已有的源码重编门禁接入，普通源码不设置该例外。
- iOS 先准备完整本地 SPM SDK、JSSDK 和来源记录，再让原 Expo 插件生成宿主适配器与注册，只链接一个 `Dimina` product。重复执行会校验/复用，不重复打补丁。

```sh
npx expo prebuild --no-install
# 在满足两端 SDK 要求的构建机继续原生编译
npx expo run:android --device
npx expo run:ios
```

不支持 Expo Go；Fast Refresh、OTA 或仅重启 Metro 不会安装定制原生 SDK。

## 4. 普通 RN 使用

分别执行准备命令，不依赖 Expo：

```sh
node node_modules/dimina-wechat-navigation/scripts/prepare-sdk.cjs \
  --platform android --source "/absolute/path/host/vendor/dimina" \
  --output-root "/absolute/path/host/.dimina/wechat-navigation/android"

node node_modules/dimina-wechat-navigation/scripts/prepare-sdk.cjs \
  --platform ios --source "/absolute/path/host/vendor/dimina" \
  --output-root "/absolute/path/host/.dimina/wechat-navigation/ios"
```

Android 按命令返回的 `androidRoot` 添加 `includeBuild` 和对官方 Dimina 坐标的 dependency substitution；原 RN 桥接保持不变。设置清单并在宿主根 build 应用验证脚本，路径按实际输出填写：

```properties
# android/gradle.properties
DiminaWechatNavigation_manifest=../.dimina/wechat-navigation/android/<prepared-directory>/dimina-navigation-source.json
```

```groovy
// android/settings.gradle
includeBuild('../.dimina/wechat-navigation/android/<prepared-directory>/android') {
    dependencySubstitution {
        substitute module('com.github.didi.dimina:dimina') using project(':dimina')
    }
}
```

```groovy
// android/build.gradle
apply from: '../node_modules/dimina-wechat-navigation/android/verify-navigation-sdk.gradle'
```

API 34 兼容源重编还需将同一清单路径设置为原有 `DiminaReactNative_sdkSourceManifest`；不能给官方 AAR 只填低版本字符串来绕过检查。普通上游源码不要设置此属性。

iOS 在 Xcode 中链接命令返回 `sourceRoot` 的本地 `Dimina` SPM product，并继续使用原 RN 包的 Swift 宿主适配器和启动注册流程；不要额外执行会重新修改输入目录的资源准备脚本，输出已包含 JSSDK。不能同时链接原始与定制 SDK。

## 5. 迁移、恢复与构建边界

上一轮加在原 RN / Expo 包的导航增强已迁出。本仓库两个配套 App 现只在配置中启用本包，App 的 API 34 兼容准备保持独立。原 `DiminaReactNative_navigationManifest` 与受管 `dimina-android-navigation` 由新接线迁移，不保留第二个 SDK build。

切回官方 SDK 时，在保存手工原生改动后重新生成基础工程，或明确移除本包的 SDK 引用、清单属性和根校验块，并恢复原 Expo 插件项。**卸载 npm 包不会自动撤销已经生成的 Android / Xcode 配置。** 已有 Xcode 工程若指向另一份 Dimina，基础插件会拒绝重复链接；需先在备份后移除旧 SDK 引用，不自动覆盖用户的 SPM 配置。

云构建需要固定 Git 对象或已审核的兼容输入进入构建上下文，不能把省略嵌套 `.git` 的普通源码压缩包默认为等价来源；不隐式联网补齐。原 SDK 最低系统、签名、依赖和第三方许可要求不因导航包改变。

## 6. 检查方式与当前限制

```sh
pnpm test
DIMINA_SWIFT_EXECUTABLE=/absolute/path/swift pnpm test
DIMINA_GRADLE_EXECUTABLE=/absolute/path/gradle pnpm test
node scripts/verify-expo-prebuild.cjs /absolute/expo-template /absolute/pinned-sdk-repository
```

检查覆盖双端补丁、固定源码导出、输入/输出完整性、路径保护、Swift 可执行几何，以及真实双端 Config Plugins mods 的单一 SDK 引用和重复生成；不把这些检查当作设备视觉验收。

本机 Xcode **13.2.1** 低于固定 SDK 要求的 **Xcode 16+ / Swift tools 6**。iOS 源码已实现，完整 SDK 编译、模拟器、真机、刘海机型和返回手势仍须在受支持构建机补验。Android 原生编译检查不等于重新发行 APK；已有安装包不会被本包自动替换。
