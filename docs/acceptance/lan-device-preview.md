# 局域网二维码与配套预览 App

首版记录：2026-12-05；API 34 构建补验：2026-12-06。用户确认首版采用**同一局域网直连 + 独立 Expo App**，不提前建设云制品/账号服务。操作及构建前提见[配套 App 文档](../../apps/preview-companion/README.md)。当前 Android APK 已构建并校验，详见第 4 节；手机安装、物理扫码及双端原生首屏仍未验收。

## 1. 实现范围

- 桌面命令：`Dimina: Preview on Device (LAN)`，分享当前会话上次成功构建；没有成功构建时提示先编译，不隐式把失败/未构建代码装入包。
- 开始前选择本机私网 IPv4，明确确认 HTTP 未加密及持码者可下载的风险；显示真实二维码、appId、buildId、版本、地址和倒计时。停止命令为 `Dimina: Stop Device Preview`。
- 专用 Node 服务只绑定用户选定的本机 RFC1918 IPv4 和随机端口，提供一个完整 ZIP；没有文件浏览、源码目录、编译控制、凭据或任意代理接口。它不替代或放宽现有 `127.0.0.1` Web 模拟器服务。
- 票据由 32 字节随机数生成，二维码携带版本化协议、地址/端口、appId、buildId、版本、ZIP SHA-256、字节数和有效期；5 分钟后或停止后关闭监听、销毁活动连接并清理自己持有的临时包。
- HTTP 严格校验 Host、方法、固定路径及请求来源，拒绝 Origin、Referer、Range、请求体/传输编码及浏览器 Sec-Fetch 请求；不给 CORS、重定向或 Cookie。下载单并发，8 次尝试上限，有连接/请求/下载超时及包大小限制。
- 手机 App 位于 `apps/preview-companion`，拥有独立依赖与锁文件；复用既有 RN 适配器和 Expo 插件，不在桌面依赖中安装 Expo/RN。共享二维码契约不依赖 Node 或桌面框架。
- App 扫码后停止相机，展示来源并明确确认。API 34 构建线使用本地 Expo `PreviewTransport` 原生模块禁止重定向/Cookie/认证，按最多 64 KiB 分块写入私有缓存并增量 SHA-256；长度、摘要及有效期通过后才加载原生模块、安装并打开。后台/取消不继续自动启动；安装已经开始时不能伪造取消。
- 不调用远程更新 manifest、不上传 EAS、不处理云账号/审核签名。SDK 启动返回 true 仅标记请求被接受，不当作业务首屏或 ready。

## 2. 首版可复现检查（历史）

桌面端使用隔离的 Node 22.23.5 / pnpm 10.34.9：

```sh
pnpm typecheck
pnpm check
pnpm build:extension
pnpm test:device-preview
pnpm test:mobile-package
pnpm code-oss:assemble
pnpm code-oss:package-built
pnpm code-oss:verify
pnpm test:code-oss-ide
```

全量类型检查、250 项 TS/协议测试、17 项脚本测试及构建通过，共 267 项，未跳过本机真实 LAN 检查。覆盖严格协议、来源/路径/重试边界、成功制品授权、下载/摘要/长度/元数据负向、过期/后台/取消、原生安装不可取消语义，以及 pending start 的立即停止、会话替换和旧面板回调失效。原生模块替身仅验证调用边界，不作为 SDK 运行证据。哈希实现通过依赖注入留在 App 适配层，根测试不要求安装 Expo/RN 或 App 的独立依赖。

独立 `.app` 已更新并校验通过，真实 GUI 启动、内置扩展激活、13 个命令注册、官方编译与 TS2322 问题面板回归通过，正常退出 0。受控临时 profile 关闭信任限制，不代替真实信任交互；GUI 冒烟没有自动操作 LAN 确认框或让手机扫码。旧 IDE ZIP 未重新归档，使用 `out/code-oss/darwin-x64/Dimina Studio.app`。

`test:device-preview` 已使用真实私网接口、独立 Node IPC、官方 DMCC 1.3.3 完成模板编译、二维码协议往返和 PNG 编码、实际 HTTP 下载、ZIP 字节/SHA-256/根配置核对、错误路径/浏览器来源拒绝、撤销后监听不可达及临时包清理。当前模板包 4,993 字节，SHA-256 为 `94a4735f2483729ea7901f7faffea3b314e99011ca06679d596350b90d05b683`；票据是短期秘密，不在日志中留存。

冒烟使用 Node 原生 HTTP 模拟原生客户端的无浏览器请求头传输，不绕过服务器的浏览器限制。它不是手机相机扫描、Expo 原生网络、安装或页面渲染验收。

App 目录已执行：

```sh
pnpm exec expo install --check
pnpm typecheck
pnpm export:bundle
DIMINA_PREVIEW_TARGET=android pnpm exec expo prebuild --platform android --no-install
```

- Expo 依赖兼容检查通过；安装的 TypeScript 版本按 Expo 要求对齐到 6.0.3。
- App 严格类型检查通过。
- Metro 实际导出 iOS / Android 两份 JS bundle，分别为 640 / 638 个模块，约 1 MB；本机导出使用 `--no-bytecode` 检查源 JS，不作为正式发布优化配置。
- 实际 Android 工程生成通过，含 SDK 37、ARM64、Kotlin 2.4.20、Dimina 固定依赖与相机配置。最初 prebuild 对 iOS 15.1 配置明确报错；已按实际 Expo 58 的最低要求修正为 16.4，未关闭版本检查。
- 已读取安装的 Expo 58.1.1 双端原生 fetch 实现，确认 `redirect: "error"` 不是仅 JS 声明；仍需设备验证真实网络/权限行为。

## 3. 首版原生阻塞与未验收范围（历史）

**以下是 API 34 迁移前的阻塞记录，当时没有 APK/IPA。当前 Android APK 的结果以第 4 节为准，仍未宣称双端扫码运行通过。**

- Android：本机 Android SDK 当前最高安装到 API 34，低于 App 所需 37；模板所需 Gradle 9.4.1 不在本机现有 wrapper 缓存，固定 Dimina SDK/QuickJS Maven 制品及配套完整工具链仍需落实。未为本需求自动升级系统 SDK/Gradle 或改用旧 AAR。`adb devices` 实际无设备，未执行安装。
- iOS：`xcodebuild -version` 实际返回 Xcode 13.2.1 / 13C100，不满足 Expo/RN/Dimina 要求；需支持的构建机、App 内固定 SPM 源码/JSSDK、Pods、开发团队、签名和授权设备。未生成带假资源的 iOS 宿主冒充通过。
- 未验收：物理相机识别、相机拒绝与去设置、本地网络授权/ATS、跨手机 WiFi/防火墙、SDK 原生编译/链接、首次安装/首屏/返回/前后台、升级替换和权限拒绝。
- 本地 HTTP 没有传输加密或设备身份绑定。同网监听者可能获取包/票据；摘要来自用户扫描的二维码，只保护该包字节一致性，不是生产签名或可信来源证明。仅供可信局域网内授权内部调试，不能当作最小云授权预览服务已实现。
- Android 内部宿主的明文许可不是系统 CIDR 白名单；只在新 App 使用，不回写到既有宿主、SDK 或桌面预览。iOS 不增加全局 ATS 豁免；目标设备若拒绝应报告，不通过全面关闭 ATS 解决。

当时的下一项验收是：在受支持构建机编译并安装这个实际 App，用桌面真实二维码完成双端下载、摘要核对、安装和业务首屏。停止/到期仅撤销后续下载，不能撤销已经复制、安装或正在执行的测试代码。

## 4. API 34 实际 APK 构建（2026-12-06）

用户明确要求**仅使用 Android 平台 API 34 完成打包**，并授权同步调整 Expo/RN 和 Dimina 编译依赖，保留扫码及真实小程序能力；不是仅把 targetSdk 改成 34。

### 实际产物与检查

- APK：`out/mobile/Dimina-Preview-api34-arm64.apk`。
- 报告：`out/mobile/Dimina-Preview-api34-arm64.apk.json`。
- 包名 `dev.dimina.preview`，版本 `0.1.0` / versionCode 1。
- 大小 **44,011,049 字节**（约 42 MiB）。
- SHA-256：`a3ba140f6de4b5f616dab90705d09f956522034c47e0597dd8e1ad6ee0b8c8b9`；发布副本经系统 `shasum -a 256` 独立复核一致。
- Build Tools 34.0.0 的 `aapt` 确认 **compileSdk 34 / targetSdk 34 / minSdk 26 / 仅 arm64-v8a**。宿主配置也对每个 Android 模块执行 compileSdk 34 门禁，不跳过 AAR metadata 检查。
- `apksigner verify --verbose --print-certs` 对发布副本验证通过，签名方案 v2、一个签名者，证书 `CN=Android Debug`。这是 Expo 模板的内部调试密钥，不是生产发布身份。
- 实际 APK 含 `assets/index.android.bundle`、`assets/jssdk/config.json`、`assets/jssdk/main.zip`、`lib/arm64-v8a/libdimina.so` 和 `lib/arm64-v8a/libhermes.so`，不是需连接 Metro 才能加载 App JS 的 debug 壳。

完整源码构建已执行 `:app:assembleRelease`，包括 Dimina Kotlin、QuickJS/libuv/WAMR JNI、相机、原生传输、RN 桥接、Hermes 字节码、资源链接、DEX 和 release lint。首次完整构建成功后，成品门禁发现 RN 0.74 旧架构没有将 `reactNativeArchitectures` 应用到 APK 的 ABI 过滤，因而拒绝发布；增加 App 层显式 `ndk.abiFilters` 后重封装并通过全部检查。最终一轮 819 项任务中 14 项执行、805 项复用已完成输出，构建与校验脚本退出 0。没有把首次多 ABI 包交付为支持这些 ABI 的宿主。

### 兼容组合与改动边界

- Expo **51.0.39** / RN **0.74.5** / React **18.2.0** / expo-camera **15.0.16** / TypeScript **5.3.3**；保持 Legacy Bridge。
- AGP **8.7.3** / 宿主 Gradle **8.10.2** / Kotlin **2.0.21** / JDK **17**。RN Gradle 插件两处构建兼容修正由 pnpm patch 管理，保留 Werror、JDK 与 metadata 检查。
- Android 平台仍为 **34**，未安装或使用平台 API 35/37。补齐 NDK 26.1.10909125、CMake 3.22.1，SDK 引擎另使用 AGP 准备的 NDK 27.0.12077973；这些不是更高的 Android 平台 API。
- SDK 从固定提交 `387e09833214ab9a8efefcb623cdf213b26400c3` 的 Git 对象导出到 `.cache/mobile-api34-sdk/<commit>-kotlin2.0.21-r3`，保留原生引擎、JSSDK、许可证及来源清单；构建后原上游工作区 `git status --short` 仍为空。
- 兼容策略调整 Compose UI 1.7.8、Material3 1.3.2、WebKit 1.12.1、Media3 1.4.1、serialization 1.7.3 和 OkHttp 4.12.0 等，证据位于 `scripts/android-api34-versions.json`。仅在隔离副本补齐显式 Kotlin 插件及 OkHttp 响应体非空检查，不删除 SDK 功能、换旧 AAR 或使用 Stub。
- SDK 副本自身的独立 wrapper 策略仍为 8.14.3；本次 included build 实际使用的是宿主 Gradle 8.10.2，不调用该 wrapper。原预编译 AAR 的 Kotlin 2.4.20 最低门禁保持不变，仅对经固定清单及 included build 校验的源码变体采用 2.0.21。
- Expo 51 没有原先的 fetch/FileHandle 接口，因此新增同接口 Android/iOS `PreviewTransport`。Android 使用隔离 OkHttp，iOS 使用私有 URLSession 和有界磁盘 spool，不退回自动重定向的下载 API；既有长度、摘要、前后台、取消和 SDK 安装门禁不变。iOS 保持 deployment target 16.4，无全局 ATS 豁免。

### 复现与回归

使用 Node 22.23.5 / pnpm 10.34.9 / JDK 17，按 App README 准备 SDK 和固定上游源码后，在 `apps/preview-companion` 执行：

```sh
pnpm install --frozen-lockfile
pnpm exec expo install --check
pnpm typecheck
pnpm build:android:api34
```

构建脚本先验证隔离来源，再 prebuild/assembleRelease，最后检查实际 APK 的编译 API、目标 API、最低 API、ABI、资源及签名，全部成功才输出发布副本和摘要报告。迁移前未标记的 Android 目录已备份，不直接删除；准备脚本拒绝未持有目录、符号链接、源码漂移或篡改。

本轮实际通过：

- 根 `pnpm check`：严格类型检查、**267 项 TS/协议测试 + 26 项脚本测试，共 293 项**，以及业务构建；脚本测试含最新 r3 隔离 SDK 的 9 项来源/所有权/篡改回归。
- RN 适配器 `pnpm test`：**17/17**，显式设置离线 Gradle 执行器，未跳过默认 AAR 编译器门禁及固定源码变体的正负向检查。
- App 类型检查、`expo install --check`，以及 Android/iOS 实际 Metro JS 导出，分别 560/561 个模块；release 另生成并打包实际 Hermes 字节码。
- `test:device-preview`：真实 DMCC、私网 ZIP 下载、二维码绑定摘要、拒绝非授权来源及撤销清理再次通过；`test:mobile-package` 的实际 ESM CLI/ZIP 回归通过。
- Android 传输核心的七组 JVM 检查与 API 34 限定编译、Swift Foundation 检查/包装器语法/podspec 和 Apple autolinking 已有通过记录。Android 模块包装层及私有 OkHttp 连接层此次进入实际 APK 编译；Swift 检查不转记为 iOS App 构建通过。

### 仍未验收

`adb devices -l` 当前没有连接设备，**未执行 APK 安装或手机相机扫码**，也未验证原生网络权限、SDK 安装/首屏、返回、前后台及版本替换。连接并授权 ARM64 Android 设备后，可在根目录执行 `adb install -r out/mobile/Dimina-Preview-api34-arm64.apk`，再扫描真实桌面二维码；签名冲突时不自动卸载或清除旧数据。

本机 Xcode 13.2.1 仍不满足 Dimina Swift tools 6 要求，没有 IPA、iOS App 链接或双端首屏通过结论。Android 实际构建不代表 iOS 可用、全部业务 API 兼容、生产签名、安全审核或 G0/G1/G2 通过。
