# 本地运行时调试器

本轮在原有 Wxml、Console 和编译日志之上增加 Sources、Network、Performance、Memory 和 AppData。不更换固定 Code - OSS 1.106.3 / Electron 37.7.0，不扩展旧 `apps/studio`，不修改上游工作台源码。

## 接入结构

```text
底部 Webview UI
  -> nonce + epoch + 有限类型命令
Dimina 扩展中的运行时调试控制器
  -> 鉴权的私有本机 socket
产品 Electron-main 调试桥
  -> 经目标归属检查的 CDP 命令
当前预览的跨源 iframe / Dedicated Worker
```

稳定扩展 API 不提供预览 iframe 的 CDP 接口。因此产品装配额外生成 `dimina-desktop.mjs` 和 `dimina-debug-bridge.mjs`，应用入口先执行原有 `out/main.js` 的启动初始化，再启动业务调试桥；上游入口文件、沙箱配置和工作台代码不被重写。新增入口及桥、原上游入口摘要写入产品回执并在校验时检查。

上述描述仅指调试桥本身。后续方案 B 对工作台产物增加了[独立模拟器停靠适配](independent-simulator-dock.md)，不改变本节的目标授权与权限边界。Chat 的辅助栏可见性不再触发模拟器隐藏或调试断连，只有独立模拟器关闭事件才停止对应预览。

调试桥位于可信的 Electron main 中，底层拥有所在窗口的调试权限；**不是声称 Electron debugger 本身只拥有小程序权限**。边界由桥的目标授权与命令白名单实现：

- 不开启产品的 TCP remote-debugging-port，也不把浏览器级 CDP 连接交给扩展或预览页面。
- Unix 使用随机私有目录及本机 socket，目录 `0700`、socket `0600`；Windows 使用随机命名管道及随机令牌。连接首先校验 256-bit 令牌。
- 开启会话要求对应票据 URL 的跨源 iframe 已真实存在，不能仅凭 URL 声明授权；只公开该 iframe 和已确认属于它的 Worker。
- 不公开 IDE 根目标，不能通过此通道导航、读取任意文件、获取 Cookie、调用任意函数、发送输入或运行任意表达式。
- 脚本、请求、断点和暂停作用域对象 ID 均按目标登记。导航离开票据前缀、销毁、关闭或断开会撤销授权，并恢复暂停、结束录制和移除监听。
- 日志与 Wxml 的原有消息桥不承载 CDP；应用仍没有 Node、Electron、扩展 API 或工作台控制权。既有只读资源服务、CSP 和网络权限不放宽。

这是同一用户桌面产品内部的控制面，不把本机同用户进程或用户主动安装的扩展当作安全沙箱。远程工作区和其他系统的运行验证不能由本机证据替代。

## 面板与真实数据

### Sources

- 按目标列出运行中的 JavaScript，查看真实 `Debugger.getScriptSource` 文本。
- 点击行号新增或移除无条件断点，显示引擎返回的实际落点。
- 支持暂停、继续、单步跳过、步入、步出及未捕获异常暂停。
- 暂停后展示调用栈和作用域；变量读取只取自身数据属性，不调用 getter。对象展开使用当前暂停世代的有界句柄。

这里显示的是**已加载的编译脚本**。本轮不把当前编辑器中可能已变化的源码冒充执行代码，不提供 source map 映射断点、启动前停驻、跨重载断点持久化、Watch 或表达式执行。重载后会重新绑定目标，旧脚本和作用域句柄失效。出于窄权限边界，不支持会执行 JavaScript 的条件断点。

### Network

- 记录附加调试器后实际发生的请求，包括方法、类型、状态、耗时、传输量及失败信息。
- 支持录制开关、清空、文本/类型/目标筛选、请求和响应头、请求正文、响应文本及有界记录导出。
- Authorization、Cookie、Set-Cookie、Proxy-Authorization、X-Api-Key 头脱敏；预览 URL 票据不进入显示和导出文本。
- 文本正文最多显示 64 KiB；二进制/base64 响应明确标注，不当作文本或 HTML 执行。列表最多 300 条，早期丢弃量可见。

不会伪造附加前的历史请求，也不增加网络代理。当前固定 IDE 运行时尚未为 `wx.request` 注册实际 HTTP 实现，标准调用可能返回不支持；本轮 Network 不改变这一历史行为。当前 `connect-src 'self'` 仍生效，记录请求不等于授予外网访问权限。

### Performance

使用所选目标的 V8 CPU 采样，支持开始/停止、真实样本数、函数 self/total 时间和 `.cpuprofile` 导出。渲染统计来自授权 iframe 的 `Performance.getMetrics`，不是整台机器或整个 IDE 的性能指标。最长录制 60 秒，关闭会话自动结束。

本轮是 CPU 采样及函数耗时表，不是 Chrome/微信完整时间线、逐帧渲染追踪或火焰图分析器。

### Memory

使用 `Runtime.getHeapUsage` 读取真实 JS 堆用量及手动采集历史；使用 `HeapProfiler.startSampling/stopSampling` 查看分配采样热点，支持 `.heapprofile` 导出。最长采样 60 秒，不隐式强制 GC。

统计范围是目标所在的 JS 引擎堆，不是应用原生内存或系统 RSS。分配采样不是完整 Heap Snapshot，不包含 dominator/retainer 路径或快照差分；没有采到分配时保留真实空结果，不补造样本。

### AppData

通过固定 Worker 中的只读快照函数，按需读取 `getApp().globalData` 和 `getCurrentPages()` 中的 route/data，支持刷新、文本筛选和 JSON 展示。快照复制限制深度、字段数、页面数和文本量，标识截断、循环、函数及未执行的 accessor，不调用业务 `toJSON`，不长期持有业务实例。

只读查看当前活动页面栈，不包含所有隐藏 tab、私有 Component 实例或完整变更历史，不提供数据编辑。页面重载后清除旧快照。

## 生命周期和资源上限

每次预览切换递增 `epoch`，异步结果、树选择和 UI 命令均不得写入新会话。关闭预览会断开调试器；隐藏底部面板不删除用户已设的断点，但会停止 Wxml 拾取。所有录制均有时限，关闭时尝试恢复暂停并释放 profiler、监听器与 socket。

窗口销毁时，预览 iframe 可能已失效而所属 `webContents.isDestroyed()` 仍为 `false`。调试桥在每次普通命令和清理命令前重新检查帧存活状态；已 detached/destroyed 的目标只撤销授权，不再发送恢复、停止采样或 detach-target 命令。仍存活会话的主动关闭保留原清理流程。根 debugger 的最终解绑通过 `setImmediate` 离开 Chromium 调试回调及其微任务检查点后执行，并重新检查所有权，避免原生销毁重入和误解绑后来接管的调试器。不新增关窗拦截，不改变未保存提示和用户取消关闭的流程。

双缓冲候选 iframe 在提交前保持透明。固定容器的呈现动画原本无限等待两次 `requestAnimationFrame`，在被完全遮挡时可能无法完成，尽管应用资源及页面已经就绪。IDE 专用装配只将这一处动画等待替换为“两帧或 250 ms 兜底”，仍等待实际应用渲染后才上报 ready，再由扩展确认 commit；不全局覆盖 RAF，不增加 35 秒加载超时。装配检查匹配恰好一处，并将适配后的实际容器放入 VM 验证无帧及正常两帧两条路径。

控制响应上限 6 MiB，脚本文本显示上限 512 KiB，调用栈和变量数量有界；CPU/堆采样原始数据超限明确失败而不是导出不完整的伪 profile。导出使用原生保存对话框，不自动写入项目。网络正文及 AppData 可能包含业务敏感信息，分享导出或截图前仍须检查。

## 验证入口

```sh
pnpm typecheck
pnpm test
pnpm build
pnpm code-oss:assemble
pnpm code-oss:package-built
pnpm code-oss:verify
DIMINA_DEBUGGER_SMOKE=1 pnpm test:code-oss-preview
pnpm test:code-oss-shutdown
DIMINA_SHUTDOWN_TEMPLATE=game pnpm test:code-oss-shutdown
DIMINA_SHUTDOWN_ACTION=quit pnpm test:code-oss-shutdown
```

使用仓库锁定的隔离工具链；打包底座使用 Node 22.20.0，业务使用 Node 22.23.5。GUI 验证使用自己的临时工程、profile 和普通验证扩展，其观测 CDP 端口只属于测试进程，不进入正常产品启动参数。最终实际验证结果另见验收记录。

关闭回归必须在 iframe 和 Worker 调试器仍连接时执行原生关窗，不能先停止预览。macOS 验证窗口已关闭后，通过测试专属主进程 inspector 正常退出后台应用，并要求退出码为 0、无退出信号；强制终止不记为通过。该 inspector 不进入正常产品启动参数。
