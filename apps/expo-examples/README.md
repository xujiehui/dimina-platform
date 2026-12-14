# Dimina 示例（Expo）

独立的 Expo 原生示例应用，接入本仓库的 `react-native-dimina` 和 `expo-dimina-plugin`，将 `templates/miniprogram/catalog.json` 中全部 8 个模板编译为随 App 分发的离线 ZIP。不是网页模拟器，也不是扫码预览伴侣；不需要云账号或在线包服务器，**不支持 Expo Go**。

## 内置内容

- `base`：API、组件和渲染能力示例。
- `host-appearance`：宿主外观适配。
- `mpx-demo`：Mpx 示例。
- `subpackages`：分包与共享资源。
- `taro-todo`：Taro 待办应用。
- `vant`：Vant Weapp 组件。
- `weui`：WeUI 组件。
- `air-battle`：Canvas 2D 空战小游戏。

列表、搜索和分类来自生成清单，不另行手写运行 appId 或入口。宿主界面、示例名称和简介、操作与错误提示优先使用中文，并保留 Dimina、Expo、Mpx、Taro 等技术名称。搜索同时支持中文名称和原始英文名称；不修改模板内部文案或运行身份。所有包保留完整分包和二进制资源。小游戏入口来自官方编译结果的 `game` 路由，不假设每个模板都有 `app.json`。

## 安装与准备

使用 Node 22.23.5 / pnpm 10.34.9。为复用本机已验证的 Android API 34 工具链，宿主沿用 Expo 51.0.39 / React Native 0.74.5 / React 18.2.0 / Legacy Bridge；不擅自升级 SDK 或覆盖现有 companion。新 App 是独立 pnpm 工作区，不将 React Native 依赖加入桌面工程。

首次在仓库根安装已有工具链依赖，并生成 RN 适配器公开入口：

```sh
pnpm install --frozen-lockfile
pnpm --dir adapters/react-native install --frozen-lockfile
pnpm --dir adapters/react-native build
pnpm --dir apps/expo-examples install --frozen-lockfile
pnpm examples:prepare
pnpm --dir apps/expo-examples typecheck
```

`examples:prepare` 校验模板的上游逐文件摘要，在隔离副本中调用固定官方 DMCC 1.3.3，使用原移动包导出器生成 ZIP、版本、长度及 SHA-256。资产位于本 App 的 `assets/mini-programs`，属于可再生输出，不提交二进制包。构建脚本会自动重新准备，失败不会留下可被误用的半套新清单。

上游 Vant 含 TypeScript 源码但没有独立的微信类型环境。因此该离线示例打包采用官方编译器的编译诊断，不额外套用 IDE 的独立 strict TypeScript 门禁；不修改模板、不安装模板项目脚本、不改变原 IDE 的类型检查。通过编译不代表全部微信专属 API 在原生宿主里均可用。

## Android APK

需要 JDK 17、Android SDK 34 / Build Tools 34.0.0、NDK 26.1.10909125 和 CMake 3.22.1。沿用仓库已有的固定 SDK API 34 隔离源码变体和 Gradle 插件补丁，不消费不兼容的 Kotlin 2.4.20 预编译 AAR，也不关闭 metadata 门禁。

```sh
export JAVA_HOME=/path/to/jdk17
pnpm --dir apps/expo-examples build:android:api34
```

成功后生成：

```text
out/mobile/Dimina-Examples-api34-arm64.apk
out/mobile/Dimina-Examples-api34-arm64.apk.json
```

脚本在发布 APK 前校验 minSdk 26 / compileSdk 和 targetSdk 34 / ARM64、签名、App JS、JSSDK、QuickJS/Hermes，以及 APK 内全部 8 个 ZIP 的实际长度和 SHA-256。不依赖 Metro 下载小程序包。当前使用 Expo 模板的内部调试签名，不是生产发行身份。

当前源码使用独立 `dimina-wechat-navigation` 导航增强包，原 RN / Expo 包保持基础接入且没有导航补丁改动。构建脚本先准备本 App 内的 `vendor/dimina-api34-base` 兼容源码，再由新包生成定制 SDK 和单一接线；iOS 配置同样经新包准备固定源副本。App 不再从预览伴侣复制导航补丁，预览伴侣仅提供共享 API 34 构建策略。修改本地增强包后需刷新本目录 `file:` 依赖；已有 APK 与下方摘要是前次构建记录，双端 prebuild 不等于新的 APK / IPA 发行。

2026-12-08 已在本机重新构建包含微信风格导航栏的中文界面 APK：**41,277,755 字节（约 39.4 MiB）**，SHA-256 为 `6571290b5eef248a9014cc70e07d5a4ba04bf96eed9a45699c67b30649bc8a51`。沿用中文应用名称“Dimina 示例”和原包名 `dev.dimina.examples`，APK v2 签名及全部 8 包的长度和摘要检查通过；导航栏复用预览伴侣的 `r4-navigation` 隔离 SDK，保留页面配置与原有导航行为。本轮根工程 339 项回归、类型检查及业务构建通过。此前 iOS JavaScript 导出通过，本次未重跑 iOS 导出。当前没有连接 Android 真机，`deviceRunVerified` 仍为 `false`；未构建 IPA。

```sh
adb install -r out/mobile/Dimina-Examples-api34-arm64.apk
```

原生包名 `dev.dimina.examples` 与预览伴侣的 `dev.dimina.preview` 不同，可以共存。若系统提示签名不匹配，不应自动卸载或清除设备数据。

开发构建使用：

```sh
DIMINA_EXAMPLES_TARGET=android pnpm --dir apps/expo-examples android
pnpm --dir apps/expo-examples start
```

依赖安装和首次原生构建可能联网；脱离开发机使用应安装带内置 JS 的 release APK，而不是依赖 Metro 的开发构建。

## iOS

已配置相同的原生 SDK 与离线业务包接入。需要 Xcode 16+、Swift tools 6、iOS 16.4+，本机 Xcode 13.2.1 无法完成此 SDK 的编译，不能以 Metro 导出代替 IPA 验收。

在本 App 内 `vendor/dimina` 准备官方 SDK 固定提交 `387e09833214ab9a8efefcb623cdf213b26400c3` 的完整源码，然后执行：

```sh
cd apps/expo-examples
# 独立导航包在 prebuild 中准备隔离 SPM 源码及 JSSDK，不修改 vendor 输入。
DIMINA_EXAMPLES_TARGET=ios pnpm exec expo prebuild --platform ios --no-install
# 在符合要求的构建机上安装 Pods、设置开发团队和签名后：
DIMINA_EXAMPLES_TARGET=ios pnpm ios
```

Expo 插件从已安装 RN 包读取宿主适配器，链接本地 SPM 并注册。不要虚构 Dimina Pod 或重复手工注册。ZIP 经专用资源插件作为 `DiminaMiniPrograms.bundle` 加入 App Resources，不使用 Expo 51 不支持 ZIP 的 `expo-asset` 插件，也不依赖 SPM 内置 JsApp 的覆盖顺序。

## 打开与验证语义

1. 用户点击列表中的“打开示例”。
2. 从 Android assets / iOS App Bundle 复制 ZIP 到私有缓存。
3. 每次分块核对长度与 SHA-256，不把整个包转成 JS Base64 大字符串。
4. 初始化真实 Dimina SDK，安装并核对返回的 appId/versionCode。
5. 调用原生启动；同一 JS 会话内同一包再次打开不重复安装。

原生安装一旦开始不可取消，源 ZIP 会保留到安装完成。进入后台会阻止尚未发出的启动请求；返回后需再次点击。已经交给原生 SDK 的异步启动没有取消接口，不能保证此时切后台可撤销展示。初始化、安装、启动失败都会显示错误，不使用 WebView/Mock 回退、不自动卸载或清除持久数据。

`openMiniProgram()` 接受请求**不等于业务首屏已完成**。权限、网络及微信专属登录/云函数等示例能力取决于官方 SDK 和宿主配置；本 App 不默认申请所有设备权限或放宽 ATS/明文流量策略。

RN 首页不会请求相机、位置等运行时权限；最终 Android Manifest 仍合并了 SDK/Expo 自身声明的位置、通讯录、相机、麦克风等权限。声明不代表已获用户授权，这不是最小权限生产配置，正式发行前需按实际保留的示例能力另行审核。

测试入口：

```sh
# 仓库根目录
pnpm exec tsx --test tests/expo-bundled-launcher.test.ts
node --test tests/expo-bundled-assets.test.mjs
# 本目录，检查双端 JS 产物，不等于原生双端通过
pnpm export:bundle
```

APK 构建和资源校验不等于设备首屏、生命周期或全部示例 API 验收。正式分发仍需独立签名、安全和许可审核；模板与 SDK 的 Apache-2.0 等第三方许可证不因宿主采用 MIT 而改变，模板许可及来源记录随内置包分发。
