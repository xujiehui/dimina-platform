# Code - OSS 路线首个迁移切片：本机验证记录

- 日期：2026-12-03。
- 决策：[ADR 0002](../adr/0002-code-oss-extension.md)。
- 范围：业务扩展源码、独立工具服务、版本化私有 IPC；不是 Code - OSS 底座发行、完整运行时服务或 G1 验收。
- 环境：Darwin 21.6.0 / x64；隔离 Node 22.23.5、pnpm 10.34.9、官方 DMCC 1.3.3。没有覆盖全局 Node 20.19.6 / pnpm 8.5.1。

## 1. 本轮实现

- `apps/vscode-extension`：稳定 VS Code API 命令、工作区信任限制、项目内脏文件保存、问题/输出面板接入、陈旧构建事件过滤和移除工作区后的取消/诊断清理。
- 扩展内部 `ToolServiceClient`：显式独立 Node 路径、请求/响应关联、协议校验、超时、异常退出、取消与关闭清理；不依赖 Electron 或编译内核。
- `apps/tool-service`：独立 Node 进程，接收固定操作、授权当前会话项目，复用 `tool-core -> dimina-adapter -> DMCC`。不监听网络，不接受自定义脚本或模板来源。
- `packages/contracts/src/tool-service.ts`：独立的版本化工具服务契约，不修改旧 Studio IPC 协议。
- 新增扩展/服务构建入口及 CI 实际编译检查。保留原有 Studio、CLI 和编译内核逻辑，不修改或引入 Code - OSS 内核源码。

扩展清单、命令和问题面板代码存在不等于真实扩展宿主交互已经验收，见未完成范围。

## 2. 实际执行与结果

先执行以下冻结安装，成功：

```sh
npx --yes --package=node@22.23.5 --package=pnpm@10.34.9 pnpm install --frozen-lockfile
```

随后完整执行以下检查链，退出码为 0：

```sh
npx --yes --package=node@22.23.5 --package=pnpm@10.34.9 -c 'pnpm check && pnpm test:tool-service && pnpm prepare:toolchain && pnpm exec electron tests/electron-smoke.cjs'
```

- `pnpm check`：类型检查、全部 **29 项测试**、旧工作台/CLI/预览及新扩展/服务构建通过。新增 5 项测试覆盖协议、会话授权、不覆盖模板目标、取消与关闭、乱序响应/事件、环境过滤及进程异常/超时。
- `pnpm test:tool-service`：用新客户端启动实际独立服务，创建固定模板，将其移动到新路径后重新打开授权，经官方 DMCC 编译，核对成功事件、完整产物、激活清单与 staging 清理；临时项目和数据在检查后删除。
- 实际运行时 `appId` 为 `wx0000000000000001`，产物 SHA-256 为 `174ec80ef7fa5c168fbbdc36835decb3f0c35a05904956ecf7e4225e9a939652`。
- `pnpm prepare:toolchain`：成功装配 darwin/x64 的 Node 22.23.5 与 DMCC 1.3.3。
- 原有 Electron 40.10.6 开发模式冒烟通过：真实模板编译、预览就绪、计数器由 0 更新为 1；预览中的 `require` 和工作台高权限桥仍为 `undefined`，跨来源请求被 CSP 拒绝。

本轮最初的环境断言因 macOS 自动加入 `__CF_USER_TEXT_ENCODING` 失败。额外用 `spawnSync(..., { env: {} })` 确认空环境仍被系统加入该键后，仅修正测试的系统变量比较；没有将其加入生产环境白名单，也没有放宽凭据、代理和 `NODE_OPTIONS` 的拒绝断言。

依赖装配仍提示上游 WASM peer dependency 和未批准的 `@parcel/watcher` 构建脚本；旧工作台构建仍有大 chunk 提示，旧预览仍有 `unsafe-eval` CSP 安全警告。本轮没有消除、隐藏这些提示或调整无关依赖；以上本机检查通过不代表完成生产安全与发行审核。

## 3. 未完成或未验收

- 只检查了本机 `code --version` 可用，返回 1.122.1；未启动新扩展的真实开发窗口验证命令面板、信任提示、诊断跳转、多根工作区和编辑器重载。传输测试的假子进程不替代这些界面验证。
- 扩展仍从源码仓库定位服务、模板和已装配工具链，不是可独立安装的 VSIX；新入口没有预览、语言服务、热更新、断点或真机调试。
- Code - OSS 固定提交、品牌与产品配置、预装扩展、许可清单、最低 OS/架构、安全支持及底座构建尚未落地。未修改 IDE 内核，不代表已完成独立 IDE。
- 新入口的 Webview 资源授权、消息来源、CSP、Worker 和运行时隔离尚未迁移/验证；旧 Electron 结果不转移为新入口的通过声明。
- 本轮未重新生成安装包；此前打包记录仍以[旧样机首轮记录](first-round.md)为准。自包含离线安装、签名、公证、升级、干净机器、多系统/架构、Remote/SSH/WSL/容器工作区及远端 CI 均未验收。
- 没有新增云平台、账号、上传发布、原生 SDK 或宿主调试壳；不据此宣布 AT 整项、G0 或 G1 通过。
