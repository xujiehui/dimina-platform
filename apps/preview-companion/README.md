# Dimina Preview

配套的 Android/iOS 内部真机预览 App。使用 Expo 自定义原生构建、`react-native-dimina` 和独立 `expo-dimina-plugin`，不使用手机浏览器或 Web Mock 替代 Dimina 原生 SDK，**不支持 Expo Go**。

这是独立 pnpm 工作区，依赖和锁文件不进入桌面工具链。新增代码采用 [MIT 许可证](../../LICENSE)，保留 `private: true` 以防止意外发布；当前原生构建仍仅供内部验证，不上传 EAS、不进行应用商店发布。第三方 SDK 与运行资源的许可及发行审核边界不变。

## 1. 使用流程

1. 在电脑的独立 Dimina Studio 中打开并信任工程，构建成功。
2. 执行 `Dimina: Preview on Device (LAN)`，选择手机可达的电脑局域网 IPv4，并确认分享上次成功构建。二维码 5 分钟有效。
3. 手机和电脑连接同一**可信**局域网，打开已构建安装的 Dimina Preview，点击扫码并授权相机。
4. 扫描电脑二维码，核对电脑地址、appId、buildId 和有效期，明确确认下载安装。
5. App 流式下载到私有缓存，禁止重定向和 Cookie，核对长度与二维码绑定的 SHA-256 后，才调用官方 SDK 安装并打开。

二维码不能代替可信来源判断，只扫描自己信任的电脑。桌面停止预览、关闭二维码面板、移除项目、退出或有效期结束都会撤销下载通道，但**不会卸载已经安装的包**。想运行新构建需重新生成/扫描二维码，不提供自动热更新或远程断点。

下载可以取消；官方 SDK 安装一旦开始没有取消 API。App 转入后台会取消网络并禁止随后自动打开，但无法撤销已经开始的原生安装。启动请求被接受不等于业务首屏完成。

## 2. 开发依赖

在本目录使用 Node 22.23.5 / pnpm 10.34.9：

```sh
pnpm install --frozen-lockfile
pnpm exec expo install --check
pnpm typecheck
pnpm export:bundle
```

API 34 构建线使用 Expo **51.0.39**、RN **0.74.5**、React **18.2.0**、相机 15.0.16、TypeScript 5.3.3，按该 Expo 版本的真实依赖清单对齐。本地 `file:` 依赖引用仓库中的契约与两个适配包，首次需在 `adapters/react-native` 执行 `pnpm build` 生成其公开 JS 入口；不要把桌面 `node_modules` 作为手机运行资源。

Expo 51 不提供原来的 `expo/fetch` 与 `FileHandle` 接口，因此改用本 App 的 `PreviewTransport` 原生模块，保留重定向/Cookie/认证拒绝、长度限制、取消及分块传输；JS 仍在 SDK 安装前增量核对 SHA-256。Android 使用独立 OkHttp 客户端，iOS 使用私有 URLSession 和磁盘 spool；桥接每块最多 64 KiB，不将完整 ZIP 转成 Base64 或缓存在 JS 内存中。

`export:bundle` 检查双端 Metro JS 产物，不构建或链接原生 SDK，不能代替 APK/IPA 或设备验收。首次依赖下载和原生构建可能联网；运行本地预览不依赖云账号。

## 3. 原生构建前置条件

### Android

- `compileSdk = 34`、`targetSdk = 34`、Build Tools 34.0.0、`minSdk = 26`，仅 ARM64；RN 0.74 使用 Legacy Bridge，不强行接入新架构。
- 宿主使用 AGP 8.7.3、Gradle 8.10.2、JDK 17 和 Kotlin 2.0.21；SDK 使用同一宿主 Gradle 进程。RN Gradle 插件的两处兼容修正由 pnpm patch 和锁文件管理，保留 `-Werror`、JDK 及 Kotlin metadata 检查。
- 原官方 SDK 提交 `387e09833214ab9a8efefcb623cdf213b26400c3` 的编译依赖不能直接消费 API 34。本 App 从固定 Git 对象导出隔离副本，同时调整 Kotlin、Compose、WebKit、Media3 等依赖并源码重编核心和 QuickJS；不改原工作区，不使用旧 AAR、Mock 或跳过 AAR metadata 检查。
- 兼容版本及实际 AAR 最低编译 API 的核对记录位于 `scripts/android-api34-versions.json`。准备脚本验证来源、逐文件摘要和所有权，拒绝覆盖未标记目录或悄悄修复被修改的制品。
- 当前准备链路分为两步：本 App 只生成 `vendor/dimina-api34-base`（`r5-base` 策略），负责 API 34 / Kotlin 兼容；独立 `dimina-wechat-navigation` 包持有双端导航补丁，在 `.dimina/wechat-navigation` 生成隔离 SDK 并复用未修改的基础 Expo / RN 包。`app.config.js` 的插件项使用新包，Android 指向兼容基础源，iOS 指向固定上游源；不要同时另注册 `expo-dimina-plugin`。Android 清单使用新 `DiminaWechatNavigation_manifest`，并向原 RN 已有的 `DiminaReactNative_sdkSourceManifest` 提供经过校验的重编来源。App 的 `with-api34` 只保留特殊工具链及 ABI 配置。原两个包的上一轮导航改动已迁出；旧缓存与已有 APK 保留。
- 本机需有 API 34、Build Tools 34.0.0、CMake 3.22.1 及匹配的 NDK；RN 使用 26.1.10909125，AGP 的 SDK 源码构建默认会另外准备 27.0.12077973。NDK/CMake 不是更高的 Android 平台 API，首次安装/源码构建仍可能下载依赖。

在本目录执行完整构建，不要求 iOS 源码或云服务：

```sh
pnpm build:android:api34
```

脚本先准备固定 SDK 源码，再生成 Android 工程并执行 `:app:assembleRelease`，最后核对 APK 的 SDK/ABI、签名、内置 JS、JSSDK 与 ARM64 引擎。只有这些步骤全部成功，才输出 `out/mobile/Dimina-Preview-api34-arm64.apk` 和摘要报告；失败不会报告成功。当前 release 使用 Expo 模板的内部调试密钥，不是生产签名身份。

2026-12-08 本机已重新生成包含微信风格导航栏的 APK：**44,011,049 字节（约 42 MiB）**，SHA-256 为 `b9ced60c87a8c0b53319ce35fb0d7ae2b81cf35ec2a70ebddc27476e03a58514`。`aapt` 确认 compileSdk/targetSdk 34、minSdk 26、仅 `arm64-v8a`；APK Signature Scheme v2 验证通过，已核对内置 App JS、JSSDK、`libdimina.so` 和 `libhermes.so`。本轮结果见根 `out/mobile/Dimina-Preview-api34-arm64.apk.json`，上轮构建证据保留在[验收记录](../../docs/acceptance/lan-device-preview.md#4-api-34-实际-apk-构建2026-12-06)。当前无连接设备，`deviceRunVerified` 仍为 `false`，不等于完成真机安装/扫码/首屏验收。

在仓库根目录、已连接并授权的 ARM64 Android 设备上安装：

```sh
adb install -r out/mobile/Dimina-Preview-api34-arm64.apk
```

如果设备上已安装同包名、不同签名的 App，系统会拒绝覆盖；不要为解决签名冲突自动卸载或清除用户数据。当前本机没有连接设备，此安装命令尚未实测。

第一次迁移会保留已有 Android 生成目录到根 `.cache/native-project-backups`，避免删除现有手工改动。仅需准备/生成时：

```sh
pnpm prepare:android:sdk
DIMINA_PREVIEW_TARGET=android pnpm exec expo prebuild --platform android --no-install
DIMINA_PREVIEW_TARGET=android pnpm android
```

修改本地插件后先在本目录刷新 `file:` 依赖，再执行上述准备和 prebuild；不要直接修改 `node_modules` 中的插件或生成 SDK。本次迁移通过插件测试、独立打包安装、重复 Android prebuild，以及真实宿主 `:react-native-dimina:compileReleaseKotlin`（包含定制 SDK 的 Kotlin / Java 编译）；没有因此完成 APK 链接、打包或真机验收。上方 APK 摘要仍是前次导航样式构建记录，不代表迁移后重新发行了安装包。

开发构建使用 Metro，启动命令为 `pnpm start`。用于脱离开发机安装的构建必须打包 App 自己的 JS：

```sh
DIMINA_PREVIEW_TARGET=android pnpm exec expo run:android --variant release --device
```

配置了内部宿主 HTTP 明文许可，是为了直连用户选择的私网 IP；它不是系统级 CIDR 白名单，也不应复制到生产宿主。App 的下载协议额外拒绝公网/回环/主机名、重定向和未确认来源。SDK 的业务网络与设备权限需要另行审核。

### iOS

- 保持本 App 的 iOS deployment target 16.4，不因 Android API 迁移扩大设备支持声明；Xcode 必须满足 Dimina 的 Swift tools 6 要求。本机 Xcode 13.2.1 不满足，不能通过降低配置假装支持。新的 Swift 传输模块仅有 Foundation 与语法验证，不等于 iOS App/真机验收。
- 在本 App 的 `vendor/dimina` 放置固定提交的完整官方源码。也可通过 `DIMINA_IOS_SDK_PATH` 指定**App 内部相对路径**；不接受项目外路径或符号链接。
- 独立导航包会在隔离副本中准备 SPM 与 JSSDK，原输入保持不变：

```sh
DIMINA_PREVIEW_TARGET=ios pnpm exec expo prebuild --platform ios --no-install
# 在支持的构建机上安装 Pods、设置开发团队和真机签名，再运行：
DIMINA_PREVIEW_TARGET=ios pnpm ios
```

插件链接本地 SPM、生成 Swift 宿主适配器并在 RN 启动前注册。不要额外虚构 Dimina Pod 或重复手工注册。生成目录可重建，手工修改前请备份。

相机只用于扫码，不申请录音。iOS 增加本地网络用途说明和 `NSAllowsLocalNetworking`，不设置 `NSAllowsArbitraryLoads`。目标 iOS 的局域网授权、ATS 对私网 IP 的实际行为仍需真机检查；若被系统拒绝，应报告，不通过全局关闭 ATS 解决。

## 4. 安全和验收范围

- HTTP 无传输加密，短期随机票据是持有者授权；同网监听者可能获得包或票据，局域网不被视为安全边界。QR 中的摘要阻止下载字节被替换后执行，但不是生产签名、设备绑定或应用审核。
- 不显示/记录完整票据 URL，不通过浏览器、任意链接、二维码指令或系统命令执行网络操作。
- 未通过摘要或版本校验不打开新包；错误不自动卸载旧包或清除用户数据。
- 本 App 是测试宿主，安装的业务包会在官方 SDK 中运行并可能访问已授予权限。相机/本地网络权限拒绝、业务权限、生命周期、同版本替换和宿主重启均须双端实测。
- `adapters` 中的桥接契约测试、prebuild、类型检查和 JS bundle 成功不等于完整原生编译、扫码相机或首屏验收。当前实际证据与环境阻塞见根项目文档。
