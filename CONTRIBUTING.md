# 贡献指南

感谢参与 Dimina Platform。代码仓库为 <https://github.com/xujiehui/dimina-platform>，普通缺陷和功能建议请提交 Issue；安全问题请先阅读 [SECURITY.md](SECURITY.md)。

## 开发环境

- 根工程与适配包：Node.js 22.23.5、pnpm 10.34.9。
- Code - OSS 底座有独立的固定 Node/npm/Electron 版本，见 [构建说明](docs/architecture/code-oss-build.md)，不要以升级根工程依赖替代底座兼容检查。
- 原生 SDK、签名和设备验证要求见对应适配包与 App 的 README；Web 构建通过不等于 Android/iOS 宿主通过。

```sh
git clone https://github.com/xujiehui/dimina-platform.git
cd dimina-platform
pnpm install --frozen-lockfile
pnpm check
```

## 修改范围与验证

尽量提交小而明确的改动，说明需求、实现影响和验证结果。不要在修复一个问题时顺便重构无关模块，不要通过关闭类型检查、放宽权限或跳过工具链门禁掩盖失败。

- `apps/`：桌面、CLI、工具进程及 Expo 应用。
- `packages/`：共享协议、工具内核、编译器适配与预览宿主。
- `adapters/`：独立的 RN、Expo 和可选导航增强包。
- `templates/miniprogram/`：固定上游示例；默认模板为 `base`。
- `docs/`：架构、约束和带明确边界的验证记录。

根工程改动至少执行 `pnpm typecheck` 和相关测试；跨模块改动执行 `pnpm check`。涉及 CLI、编译或 ZIP 格式时，按需要执行 `pnpm test:tool-service`、`pnpm test:mobile-package`。

`adapters/*`、`apps/preview-companion` 和 `apps/expo-examples` 使用独立 pnpm 工作区及锁文件。进入对应目录后安装依赖、运行该包的测试，不把移动依赖装进桌面根工作区。

模板源码应保留上游来源与许可证。需要更新时使用 `scripts/sync-miniprogram-templates.mjs` 并审核固定提交、排除项和摘要，不直接改写导入文件来制造兼容声明。`pnpm test:templates` 会逐个真实编译；当前 Vant 模板的类型诊断属于已记录的限制，不能将它标记为全部通过。

GUI、平台原生工具链或真机检查无法执行时，在 PR 中明确列为未验证；不要把单元替身、代码生成、APK 构建或原生启动返回值当作设备首屏和交互通过。

## 提交 Pull Request

从 `main` 建立功能分支，PR 中说明：

1. 要解决的问题及相关 Issue。
2. 影响的模块与兼容性变化。
3. 实际运行的检查及结果，以及仍未验证的范围。
4. 新增依赖或第三方代码的来源、许可证和锁文件变化。

不要提交访问令牌、环境密钥、证书、签名材料、个人路径配置、依赖目录、SDK/IDE 缓存或本机构建产物。内部包与 App 保留 `private: true` 发布保护；三个对外适配包的 npm 发布使用默认预演的 [统一脚本](docs/npm-publishing.md)，只有显式 `--publish` 才上传。版本标签和正式应用分发由维护者决定。

## 许可证

本仓库新增代码采用 [MIT](LICENSE)。贡献应遵循目标文件现有许可，并保留第三方版权、Apache-2.0 等上游许可与来源；详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。项目名称、品牌或服务授权不由源码许可自动授予。
