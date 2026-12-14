# GitHub Actions 构建

仓库工作流只执行构建、检查和短期产物上传，不自动发布 npm、创建 GitHub Release、上传 EAS 或提交商店。新增任务只申请 `contents: read`，不需要 npm token、Android 私钥或 Apple 证书。

配置提交并推送后，在仓库的 **Actions** 页面选择对应工作流。手动任务使用 **Run workflow** 选择分支；产物位于该次运行底部的 **Artifacts**，保留 7 天。工作流配置和本机验证不等于 GitHub runner 已通过，最终结果应以对应提交的远端日志为准。

## 根工程：Minimum workspace checks

文件：`.github/workflows/ci.yml`。

- push / pull request 自动运行，也可手动触发。
- 在 Linux、macOS、Windows 执行根工程 `pnpm check`、真实工具服务冒烟、CLI doctor / 默认模板编译和工具链准备。
- 新增 `source-build-<OS>-<ARCH>` 产物，包含 CLI、工具服务和业务扩展的 `dist`，仅供源码构建检查和调试；缺少完整独立运行资源，不能当成已发布 CLI 或可直接安装的 IDE。
- 原有 `unsigned-macos-poc` 保留为旧 Electron 样机的打包回归，不扩展为产品路线。正式桌面产品使用下文的 Code - OSS 工作流。

## npm 适配包：Build npm adapters

文件：`.github/workflows/adapters.yml`。

- 相关适配器、发布脚本或工作流变更时自动运行，也可手动触发。
- Ubuntu 24.04 和 macOS 15 两种环境，独立冻结安装 RN / Expo / 导航增强包。先构建 RN 的 `lib`，再安装依赖它的本地包。
- 检查发布脚本防误上传行为，运行三个包的测试、RN 三版 Codegen、`npm pack` 和 `npm publish --dry-run`。
- Linux 使用 JDK 17 / Gradle 8.14.3 跑隔离 Gradle 合约；macOS 执行 Swift 导航几何检查。它们不等于 SDK 或完整原生宿主构建。
- 冻结安装不保证缓存 registry 解析元数据；工作流先在临时目录联网预热消费者依赖，再保留原有 `--offline` 归档安装检查。临时安装禁用生命周期脚本，不修改仓库锁文件。
- 将实际 `.tgz` 安装到仓库外的临时消费者中验证入口与依赖边界，上传 `npm-adapters-<OS>-<ARCH>`。归档来自这次构建，不上传依赖目录或缓存。

工作流中没有 `--publish`，不会上传 registry。真实发布仍按 [npm 发布说明](npm-publishing.md) 显式执行；不要把 PR 构建改成使用 npm 密钥的自动发布。

## 移动端：Mobile app builds

文件：`.github/workflows/mobile.yml`。

### 自动 JS 构建

两个 App 及其相关适配器、共享代码、模板变更时，在 Ubuntu 24.04 分别执行：

1. 根工具链、RN 适配器、App 自己的冻结安装，构建 RN 公开入口。
2. 示例 App 先实际编译全部八个模板，生成离线资源清单。
3. App 类型检查和 Android / iOS 双端 Metro 导出。
4. 上传 `js-bundle-preview-companion` 和 `js-bundle-expo-examples`。

这些产物是 JS bundle，不是 APK、IPA 或可独立安装的原生 App；示例 ZIP 的原生资源接线仍由 App 构建脚本处理。

### 手动 Android APK

在 **Run workflow** 中启用 **build_android_apks**。默认关闭，避免每个 PR 都进行较重的原生冷构建。

- 两个 App 分别构建，复用 `build:android:api34`，不更改 SDK 和原生行为。
- 使用固定的 Dimina Git 提交，与 `adapters/react-native/upstream.json` 双重核对，不拉取浮动 main。
- JDK 17、Android SDK / Build Tools 34、NDK 26.1.10909125 与 27.0.12077973、CMake 3.22.1。App 继续使用生成工程中的 Gradle wrapper，不用全局 Gradle 替代。
- 沿用脚本中的 compileSdk / targetSdk 34、minSdk 26、仅 ARM64、签名及必要资源检查；示例 App 还校验内置八个 ZIP 的长度与 SHA-256。
- 产物为 `internal-preview-companion-api34-arm64`、`internal-expo-examples-api34-arm64`，包含 APK 和构建校验 JSON。

APK 沿用 Expo 模板的内部调试签名，不是生产签名，也不要求上传个人 keystore。冷构建需要访问 Android SDK、Gradle、Maven 及固定原生来源，不能声称离线；保留现有失败检查，不通过跳过 Kotlin metadata 或资源校验制造成功。没有设备运行、首屏、相机或全部示例 API 已通过的声明。

## 独立 IDE：Standalone Code OSS product

文件：`.github/workflows/code-oss.yml`，保持手动触发，因为完整源码及原生依赖构建较重。

- Ubuntu 24.04：`linux-x64`。
- macOS 15 Intel：`darwin-x64`。
- macOS 15 ARM：`darwin-arm64`。

先使用 Node 22.23.5 / pnpm 10.34.9 装配独立工具资源并执行迁移后的真实编译；再切换到 lock 中的 Node 22.20.0，用上游固定 npm 构建底座。不交叉混用两套 Node，不改变固定上游提交或产品化路线。

每个平台核对实际进程架构，构建后检查产品身份、预装扩展和产品自身 CLI。上传 `unsigned-dimina-studio-<target>`，包含整目录 `.tar.gz` 和 `.sha256`；先打 tar 再上传，以保留 `.app`、符号链接、执行权限与隐藏依赖。

源码 tag 校验及固定上游原生依赖安装分别在对应步骤使用 GitHub 自动提供的只读 token，以降低共享出口匿名 API 限流风险；后者用于 ripgrep 等公开 release 资产。不需要 PAT，不将 token 写入命令参数、源码或归档。本地无 token 时仍可走公开源码的匿名验证。

首次完整构建仍保留至少 **16 GiB 可用磁盘**门禁，随包 Node 必须携带完整 LICENSE；macOS ARM 等标准 runner 的内存和冷构建空间仍需首轮实测。资源不足应使用足够容量的 runner 后重试，不降低资源或完整性检查。归档未签名、未公证，不是已完成安全、许可与平台验收的正式安装包。

## 本次未增加的发行链路

- iOS 原生 App：目前只有 SDK 准备与 prebuild 接线，没有闭环的无签名模拟器构建入口；未添加猜测 workspace / scheme 的 IPA 任务。须先验证现代 Xcode、Pods/SPM 和完整链接；JS 导出不能替代。
- Windows 独立 Code - OSS 成品：当前锁文件没有该目标，保留根工程 Windows 检查，不宣称 Windows IDE 打包已支持。
- npm 实际上传、Android 生产签名、Apple 签名/公证及商店发布仍由维护者单独决定。
