# 独立全高模拟器停靠区

用户确认采用方案 B：模拟器不与 Chat 共用容器；代码区下方保留调试器，模拟器贯穿两者的高度，最右侧 Chat 可同时打开。底座仍固定为 Code - OSS 1.106.3 / Electron 37.7.0，未调整版本、依赖或运行时权限。

## 原生布局与扩展职责

- 新增原生 Part `workbench.parts.diminaSimulator`，作为已有 SerializableGrid 中间横排的独立叶节点，位于代码/底部面板右侧、现有 Auxiliary Bar 左侧。使用原生分隔线，不靠 CSS 覆盖或重挂应用 iframe 模拟分栏。
- 复用原生 `IWebviewService`、OverlayWebview 和 `IWebviewViewService`，继续由原有 `PreviewViewProvider` 提供 `dimina.previewSimulator` 内容。Overlay 的绝对定位由上游实现，移动网格时不重新创建运行时 iframe。
- 不新增第四种通用 `ViewContainerLocation`，不复制 Chat、编辑器或工作台。扩展移除模拟器的 `secondarySidebar` 容器声明，避免旧区域仍出现另一份模拟器。
- Chat 保留原生辅助栏及开关命令；模拟器使用独立 focus/hide 命令。`Dimina: Show Simulator` 可重新显示已关闭的模拟器，不自动编译。
- 启动仍由原生默认值在首屏前隐藏 Chat，扩展激活后只打开独立模拟器和底部调试器。不采用先展示 Chat 再关闭的迁移方式。

## 有限装配适配

`scripts/package-simulator-dock.mjs` 只在产品 staging 内适配未压缩的固定工作台 bundle：

1. 原生 Grid 创建后、首次 layout 前安装独立 Part。
2. 原生停靠重排后，将模拟器与辅助栏保持为中间横排的独立全高节点。
3. 为新 Part 提供独立可见性查询。
4. 原生布局加载时，只有旧辅助栏活动 ID 恰好为原模拟器容器时，清除该失效选择并隐藏辅助栏，避免升级后把旧模拟器的位置恢复成 Chat。其他活动容器不受该迁移影响。

新模块 `packages/workbench-layout/src/simulator-dock.mjs` 被复制到工作台模块旁，使用静态 import，不在应用或扩展 Webview 中注入 IDE 服务。上游源码缓存和完整编译底座缓存不写入这些适配；所有声明必须精确匹配一次，否则装配失败。此方案明确是固定工作台产物适配，不宣称零内核产物改动。

回执 `simulatorDock` 覆盖 bundle、适配模块、修改前后 product 摘要和补丁名称。校验反向还原后继续检查原 `startupLayout` 阶段，不能用后一个阶段覆盖前一个阶段的验证。

### 2026-12-07：方案 B 统一操作栏

用户继续确认保留右置模拟器的方案 B，并增加原生 `workbench.parts.diminaToolbar`，在标题栏下提供 40px 全宽项目操作区。左文件树、编辑器/底部调试器、右侧全高模拟器和最右 Chat 的相对位置不变。

操作栏仍在同一个装配模块中，通过原生 ICommandService 分派固定命令，只读取扩展发布的项目/构建/预览 context keys。主体根行由索引 2 移至 3，四处原生重排调用同步适配；原四处补丁保留，当前装配共八处精确匹配。校验器同时支持已知的旧四处回执，仍校验完整文件、原生 checksums、反向工作台字节及原 product，不接受任意或混合补丁清单。

未信任时状态按钮引导原生信任管理，实际编译和分享仍由扩展重新验证；不增加控制面网络服务或将原生服务传入 Webview。具体交互、回归与交付范围见[工作区增强记录](../acceptance/developer-workspace-interaction.md)。

## 生命周期与宽度

模拟器自己的 Grid 可见性事件才会传给扩展。打开/关闭 Chat 或拖动其边界，不释放模拟器 Overlay，不触发预览 surface dispose，因此不会重置页面、编译 watcher、断点、scope 句柄或调试 epoch。明确关闭模拟器仍停止预览并释放原有会话，Chat 和底部调试器保持可见；重新显示先呈现预览入口。

模拟器默认宽度 360，原生可调整范围 220 到 800。通过工作区原生 StorageService 保存独立宽度，不复用 Chat 的宽度键，不直接编辑布局数据库或个人设置。非法存储值回落默认值，隐藏时的零宽度不覆盖最近可见宽度；工作台关闭时清理 Overlay、取消令牌、命令和监听。

## 原生完整性检查

修改工作台产物必须同步产品自己的 `checksums`。装配以原生 SHA-256/base64（无尾部 padding）算法更新工作台 bundle，并新增适配模块的校验项，保留其他项。原生 IntegrityService 不禁用、不静默忽略警告；外部产品校验同时核对摘要与反向还原后的原 product。中间验证曾发现未更新摘要导致安装损坏提示，本轮已由此流程修正。

## 验证与边界

定向测试执行真实安装器，但轻量 Grid 替身不冒充实际几何验证。实际 `.app` 的 GUI 用例另外验证：

- 启动显示独立模拟器和底部区域，默认不显示 Chat。
- 原生 Chat 与全高模拟器同时可见，底部面板不延伸到模拟器下面。
- Dedicated Worker 命中真实断点后，开关 Chat、拖动原生分隔线，暂停位置、变量、断点和 epoch 不变，仍可单步及继续。
- 原生分隔线改变宽度；重载窗口后恢复同一宽度；关闭、重开两个区域互不替换。
- 既有保存/失败恢复、真实调试、连续重载与清理回归。

验收以[实际记录](../acceptance/code-oss-live-preview.md#12-方案-b独立全高模拟器与-chat-并列)为准。当前证据是本机默认左侧资源管理器、bottom/center 调试器的布局；任意自定义停靠组合、辅助栏最大化、所有系统/多屏等不能据此宣称通过。Chat 面板可见不代表已配置 AI 服务，本轮不安装外部 Agent 或授予其服务访问权限。

未来固定底座若提供独立停靠区与操作栏的稳定扩展接口，应移除对应 bundle 适配，保留模拟器内容、生命周期协议及独立会话测试。
