import { useCallback, useEffect, useRef, useState } from "react";
import type {
  BuildEvent, BuildStatus, Diagnostic, FileContent, Workspace, WorkspaceFile,
} from "@dimina-studio/contracts";
import { MonacoEditor, type EditorLocation } from "./MonacoEditor";
import { PreviewSlot } from "./PreviewSlot";

type PendingAction = "opening" | "creating" | "reading" | "saving" | "starting" | "cancelling" | null;
interface OpenDocument extends FileContent { savedContent: string }
interface BuildState { buildId: string | null; status: BuildStatus | null; diagnostics: Diagnostic[] }
interface LogEntry { entryId: number; text: string }

const emptyBuildState: BuildState = { buildId: null, status: null, diagnostics: [] };
const buildStatusLabels: Record<BuildStatus, string> = {
  queued: "等待构建", running: "正在构建", succeeded: "构建成功", failed: "构建失败", cancelled: "构建已取消",
};
const actionLabels: Record<Exclude<PendingAction, null>, string> = {
  opening: "正在打开项目", creating: "正在创建模板", reading: "正在读取文件",
  saving: "正在保存文件", starting: "正在保存并启动构建", cancelling: "正在请求取消",
};

function getErrorDescription(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isDocumentDirty(document: OpenDocument | null): boolean {
  return document !== null && document.content !== document.savedContent;
}

export function App() {
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [files, setFiles] = useState<WorkspaceFile[]>([]);
  const [document, setDocument] = useState<OpenDocument | null>(null);
  const [pendingAction, setPendingAction] = useState<PendingAction>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [buildState, setBuildState] = useState<BuildState>(emptyBuildState);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [sourceRevision, setSourceRevision] = useState(0);
  const [previewRevision, setPreviewRevision] = useState<number | null>(null);
  const [cancellationRequested, setCancellationRequested] = useState(false);
  const [editorLocation, setEditorLocation] = useState<EditorLocation | null>(null);

  const mountedRef = useRef(true);
  const workspaceRef = useRef<Workspace | null>(null);
  const documentRef = useRef<OpenDocument | null>(null);
  const pendingActionRef = useRef<PendingAction>(null);
  const currentBuildRef = useRef<BuildState>(emptyBuildState);
  const startingBuildRef = useRef(false);
  const bufferedEventsRef = useRef<BuildEvent[]>([]);
  const sourceRevisionRef = useRef(0);
  const buildSourceRevisionRef = useRef(0);
  const logSequenceRef = useRef(0);
  const locationSequenceRef = useRef(0);

  const appendLog = useCallback((text: string) => {
    const entry = { entryId: ++logSequenceRef.current, text: text.slice(0, 20_000) };
    setLogs((previousEntries) => [...previousEntries, entry].slice(-200));
  }, []);

  const reportError = useCallback((message: string) => {
    if (mountedRef.current) setErrorMessage(message);
  }, []);

  const updateDocument = useCallback((nextDocument: OpenDocument | null) => {
    documentRef.current = nextDocument;
    setDocument(nextDocument);
  }, []);

  const updateBuildState = useCallback((nextBuild: BuildState) => {
    currentBuildRef.current = nextBuild;
    setBuildState(nextBuild);
  }, []);

  const applyBuildEvent = useCallback((event: BuildEvent) => {
    if (!mountedRef.current || event.workspaceId !== workspaceRef.current?.workspaceId ||
        event.buildId !== currentBuildRef.current.buildId) return;
    const previousStatus = currentBuildRef.current.status;
    updateBuildState({ buildId: event.buildId, status: event.status, diagnostics: event.diagnostics });
    if (event.message) appendLog(event.message);
    if (event.status !== previousStatus) appendLog(buildStatusLabels[event.status]);
    if (event.status === "succeeded") setPreviewRevision(buildSourceRevisionRef.current);
    if (event.status === "succeeded" || event.status === "failed" || event.status === "cancelled") {
      setCancellationRequested(false);
    }
  }, [appendLog, updateBuildState]);

  useEffect(() => {
    mountedRef.current = true;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!isDocumentDirty(documentRef.current)) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => {
      mountedRef.current = false;
      window.removeEventListener("beforeunload", handleBeforeUnload);
    };
  }, []);

  useEffect(() => {
    if (!workspace) return;
    return window.studio.onBuildEvent((event) => {
      if (event.workspaceId !== workspaceRef.current?.workspaceId) return;
      // IPC events can arrive before the startBuild response supplies the new build ID.
      if (startingBuildRef.current) {
        bufferedEventsRef.current = [...bufferedEventsRef.current, event].slice(-200);
        return;
      }
      applyBuildEvent(event);
    });
  }, [workspace?.workspaceId, applyBuildEvent]);

  function beginAction(action: Exclude<PendingAction, null>): boolean {
    if (pendingActionRef.current) return false;
    pendingActionRef.current = action;
    setPendingAction(action);
    setErrorMessage(null);
    return true;
  }

  function finishAction() {
    pendingActionRef.current = null;
    if (mountedRef.current) setPendingAction(null);
  }

  function isCurrentWorkspace(workspaceId: string): boolean {
    return mountedRef.current && workspaceRef.current?.workspaceId === workspaceId;
  }

  function confirmDiscard(): boolean {
    return !isDocumentDirty(documentRef.current) ||
      window.confirm(`“${documentRef.current?.path}”有未保存的修改。是否放弃修改并继续？`);
  }

  function locateDiagnostic(diagnostic: Diagnostic) {
    if (!diagnostic.file) return;
    setEditorLocation({
      path: diagnostic.file,
      line: Math.max(1, diagnostic.line ?? 1),
      column: Math.max(1, diagnostic.column ?? 1),
      requestId: ++locationSequenceRef.current,
    });
  }

  async function openFile(filePath: string, diagnostic?: Diagnostic) {
    const currentWorkspace = workspaceRef.current;
    if (!currentWorkspace || pendingActionRef.current) return;
    if (documentRef.current?.path === filePath) {
      if (diagnostic) locateDiagnostic(diagnostic);
      return;
    }
    if (!confirmDiscard() || !beginAction("reading")) return;
    try {
      const content = await window.studio.readFile(currentWorkspace.workspaceId, filePath);
      if (!isCurrentWorkspace(currentWorkspace.workspaceId)) return;
      updateDocument({ ...content, savedContent: content.content });
      setEditorLocation(null);
      if (diagnostic) locateDiagnostic(diagnostic);
    } catch (error) {
      reportError(`读取文件失败：${getErrorDescription(error)}。当前草稿已保留。`);
    } finally {
      finishAction();
    }
  }

  async function changeWorkspace(mode: "open" | "create") {
    if (pendingActionRef.current || currentBuildRef.current.status === "queued" ||
        currentBuildRef.current.status === "running" || !confirmDiscard()) return;
    if (!beginAction(mode === "open" ? "opening" : "creating")) return;
    try {
      const nextWorkspace = mode === "open" ? await window.studio.openWorkspace() : await window.studio.createWorkspace();
      // Cancelling the native dialog must not clear the open workspace or its draft.
      if (!nextWorkspace || !mountedRef.current) return;
      workspaceRef.current = nextWorkspace;
      setWorkspace(nextWorkspace);
      updateDocument(null);
      setFiles([]);
      setLogs([]);
      setEditorLocation(null);
      updateBuildState(emptyBuildState);
      startingBuildRef.current = false;
      bufferedEventsRef.current = [];
      sourceRevisionRef.current = 0;
      setSourceRevision(0);
      setPreviewRevision(null);
      setCancellationRequested(false);

      const workspaceFiles = await window.studio.listFiles(nextWorkspace.workspaceId);
      if (!isCurrentWorkspace(nextWorkspace.workspaceId)) return;
      workspaceFiles.sort((leftFile, rightFile) => leftFile.path.localeCompare(rightFile.path));
      setFiles(workspaceFiles);
      appendLog(`已打开项目：${nextWorkspace.rootPath}`);
      const initialFile = workspaceFiles.find((file) => file.path === "app.json") ?? workspaceFiles[0];
      if (initialFile) {
        const content = await window.studio.readFile(nextWorkspace.workspaceId, initialFile.path);
        if (isCurrentWorkspace(nextWorkspace.workspaceId)) updateDocument({ ...content, savedContent: content.content });
      }
    } catch (error) {
      reportError(`项目加载失败：${getErrorDescription(error)}`);
    } finally {
      finishAction();
    }
  }

  async function persistCurrentDocument() {
    const currentWorkspace = workspaceRef.current;
    const currentDocument = documentRef.current;
    if (!currentWorkspace || !currentDocument || !isDocumentDirty(currentDocument)) return;
    const savedFile = await window.studio.writeFile(
      currentWorkspace.workspaceId, currentDocument.path, currentDocument.content, currentDocument.digest,
    );
    if (!isCurrentWorkspace(currentWorkspace.workspaceId)) return;
    const latestDocument = documentRef.current;
    if (latestDocument?.path !== currentDocument.path) return;
    updateDocument({
      ...savedFile,
      content: latestDocument.content === currentDocument.content ? savedFile.content : latestDocument.content,
      savedContent: savedFile.content,
    });
    sourceRevisionRef.current += 1;
    setSourceRevision(sourceRevisionRef.current);
    appendLog(`已保存：${savedFile.path}`);
  }

  async function saveCurrentFile() {
    if (!documentRef.current || !isDocumentDirty(documentRef.current) || !beginAction("saving")) return;
    try {
      await persistCurrentDocument();
    } catch (error) {
      reportError(`保存失败：${getErrorDescription(error)}。草稿已保留，请勿关闭或放弃修改。`);
    } finally {
      finishAction();
    }
  }

  async function startBuild() {
    const currentWorkspace = workspaceRef.current;
    if (!currentWorkspace || currentBuildRef.current.status === "queued" ||
        currentBuildRef.current.status === "running" || !beginAction("starting")) return;
    try {
      await persistCurrentDocument();
      if (!isCurrentWorkspace(currentWorkspace.workspaceId)) return;
      startingBuildRef.current = true;
      bufferedEventsRef.current = [];
      buildSourceRevisionRef.current = sourceRevisionRef.current;
      setCancellationRequested(false);
      updateBuildState({ buildId: null, status: "queued", diagnostics: [] });
      appendLog("正在启动构建，使用已保存的项目文件。");
      const result = await window.studio.startBuild(currentWorkspace.workspaceId);
      if (!isCurrentWorkspace(currentWorkspace.workspaceId)) return;
      updateBuildState({ buildId: result.buildId, status: "queued", diagnostics: [] });
      startingBuildRef.current = false;
      const bufferedEvents = bufferedEventsRef.current;
      bufferedEventsRef.current = [];
      for (const event of bufferedEvents) applyBuildEvent(event);
    } catch (error) {
      if (startingBuildRef.current) updateBuildState({ buildId: null, status: "failed", diagnostics: [] });
      const message = `无法启动构建：${getErrorDescription(error)}。未保存的草稿不会丢失。`;
      reportError(message);
      if (mountedRef.current) appendLog(message);
    } finally {
      startingBuildRef.current = false;
      bufferedEventsRef.current = [];
      finishAction();
    }
  }

  async function cancelBuild() {
    const currentWorkspace = workspaceRef.current;
    const currentStatus = currentBuildRef.current.status;
    if (!currentWorkspace || (currentStatus !== "queued" && currentStatus !== "running") ||
        cancellationRequested || !beginAction("cancelling")) return;
    try {
      await window.studio.cancelBuild(currentWorkspace.workspaceId);
      if (!isCurrentWorkspace(currentWorkspace.workspaceId)) return;
      const remainingStatus = currentBuildRef.current.status;
      const stillBuilding = remainingStatus === "queued" || remainingStatus === "running";
      setCancellationRequested(stillBuilding);
      appendLog(stillBuilding ? "已请求取消，等待构建进程结束。" : "取消请求已处理。");
    } catch (error) {
      reportError(`取消构建失败：${getErrorDescription(error)}`);
    } finally {
      finishAction();
    }
  }

  function changeDocumentContent(content: string) {
    const currentDocument = documentRef.current;
    if (currentDocument && currentDocument.content !== content) updateDocument({ ...currentDocument, content });
  }

  const dirty = isDocumentDirty(document);
  const busy = pendingAction !== null;
  const loadingWorkspace = pendingAction === "opening" || pendingAction === "creating";
  const loadingDocument = loadingWorkspace || pendingAction === "reading";
  const building = buildState.status === "queued" || buildState.status === "running";
  const hasPreview = previewRevision !== null;
  const stalePreview = hasPreview && (previewRevision !== sourceRevision || dirty ||
    buildState.status === "failed" || buildState.status === "cancelled");
  const previewStatus = !workspace ? "未连接项目" : stalePreview ? "旧预览未更新" :
    building ? (hasPreview ? "构建中，保留上次预览" : "等待构建完成") : hasPreview ? "预览已更新" : "尚无可用预览";

  return (
    <main className="studio">
      <header className="toolbar">
        <h1>Dimina <span>Studio</span></h1>
        <div className="toolbar-actions" aria-label="项目操作">
          <button disabled={busy || building} onClick={() => void changeWorkspace("create")}>
            {pendingAction === "creating" ? "创建中..." : "新建模板"}
          </button>
          <button disabled={busy || building} onClick={() => void changeWorkspace("open")}>
            {pendingAction === "opening" ? "打开中..." : "打开项目"}
          </button>
          <span className="toolbar-divider" />
          <button disabled={busy || !dirty} onClick={() => void saveCurrentFile()}>
            {pendingAction === "saving" ? "保存中..." : "保存"}
          </button>
          <button className="primary-button" disabled={busy || building || !workspace} onClick={() => void startBuild()}>
            {pendingAction === "starting" ? "启动中..." : building ? "编译中..." : dirty ? "保存并编译" : "编译"}
          </button>
          <button disabled={busy || !building || cancellationRequested} onClick={() => void cancelBuild()}>
            {cancellationRequested || pendingAction === "cancelling" ? "取消中..." : "取消"}
          </button>
        </div>
        <span className="toolbar-status" role="status">
          {pendingAction ? actionLabels[pendingAction] : buildState.status ? buildStatusLabels[buildState.status] : "就绪"}
        </span>
      </header>

      <div className="workspace-bar">
        <strong>{workspace?.project.name ?? "未打开项目"}</strong>
        <span title={workspace?.rootPath}>{workspace?.rootPath ?? "使用上方按钮创建模板或选择项目目录"}</span>
      </div>
      {errorMessage && (
        <div className="error-banner" role="alert">
          <span>{errorMessage}</span>
          <button onClick={() => setErrorMessage(null)} aria-label="关闭错误提示">关闭</button>
        </div>
      )}

      <div className="workbench">
        <aside className="file-panel" aria-label="项目文件">
          <div className="panel-heading"><h2>文件</h2><span>{files.length}</span></div>
          <div className="file-list" aria-busy={loadingWorkspace}>
            {files.length === 0 ? (
              <div className="empty-state compact-empty">
                {loadingWorkspace ? "正在加载项目..." : workspace ? "项目中没有可编辑文件" : "尚未打开项目"}
              </div>
            ) : files.map((file) => (
              <button
                key={file.path}
                className={`file-button${document?.path === file.path ? " selected" : ""}`}
                aria-current={document?.path === file.path ? "page" : undefined}
                disabled={busy}
                title={file.path}
                onClick={() => void openFile(file.path)}
              >
                <span>{file.path}</span>
                {document?.path === file.path && dirty && <span className="dirty-label">未保存</span>}
              </button>
            ))}
          </div>
          <div className="panel-note">WXML / WXSS 本轮仅提供 XML / CSS 基础高亮。</div>
        </aside>

        <section className="editor-panel" aria-label="代码编辑器">
          <div className="panel-heading editor-heading">
            <h2 title={document?.path}>{document?.path ?? "编辑器"}</h2>
            <span>{dirty ? "未保存" : document ? "已保存" : ""}</span>
          </div>
          <div className="editor-body" aria-busy={loadingDocument}>
            <MonacoEditor
              workspaceId={workspace?.workspaceId ?? null}
              file={document}
              diagnostics={buildState.diagnostics}
              location={editorLocation}
              readOnly={busy || !document}
              onContentChange={changeDocumentContent}
            />
            {!document && (
              <div className="editor-empty empty-state">
                <strong>{loadingDocument ? "正在加载文件..." : "选择文件开始编辑"}</strong>
                <span>{workspace ? "从左侧文件列表打开源码。" : "新建模板或打开已有项目。"}</span>
              </div>
            )}
          </div>
        </section>

        <section className="preview-panel" aria-label="小程序预览">
          <div className="panel-heading"><h2>预览</h2><span>WebContentsView</span></div>
          <div className={`preview-status${stalePreview ? " stale" : ""}`} role="status">{previewStatus}</div>
          <PreviewSlot workspaceId={workspace?.workspaceId ?? null} hasPreview={hasPreview} onError={reportError} />
        </section>
      </div>

      <section className="bottom-panel" aria-label="构建结果">
        <div className="log-panel">
          <div className="panel-heading"><h2>构建日志</h2><span>最近 {logs.length} / 200 条</span></div>
          <div className="log-list" role="log" aria-label="构建日志输出">
            {logs.length === 0 ? <p className="panel-empty">尚无日志。打开项目后点击“编译”。</p> :
              logs.map((entry) => <pre key={entry.entryId}>{entry.text}</pre>)}
          </div>
        </div>
        <div className="diagnostic-panel">
          <div className="panel-heading"><h2>诊断</h2><span>{buildState.diagnostics.length} 条</span></div>
          <div className="diagnostic-list">
            {buildState.diagnostics.length === 0 ? <p className="panel-empty">{building ? "构建中，等待诊断结果..." : "当前没有构建诊断。"}</p> :
              buildState.diagnostics.map((diagnostic, diagnosticIndex) => (
                <button
                  key={`${diagnosticIndex}-${diagnostic.file ?? "build"}`}
                  className="diagnostic-button"
                  disabled={!diagnostic.file || busy}
                  onClick={() => diagnostic.file && void openFile(diagnostic.file, diagnostic)}
                  title={diagnostic.file ? "打开文件并定位" : "此诊断未提供文件位置"}
                >
                  <span className={`diagnostic-severity ${diagnostic.severity}`}>
                    {diagnostic.severity === "error" ? "错误" : diagnostic.severity === "warning" ? "警告" : "信息"}
                  </span>
                  <span className="diagnostic-text">
                    <span>{diagnostic.message}</span>
                    <span className="muted">{diagnostic.source}{diagnostic.file ? ` / ${diagnostic.file}:${diagnostic.line ?? 1}:${diagnostic.column ?? 1}` : ""}</span>
                  </span>
                </button>
              ))}
          </div>
        </div>
      </section>
      <footer className="status-bar">
        <span>{workspace ? "本地工作区" : "等待打开项目"}{dirty ? " / 当前文件有未保存修改" : ""}</span>
        <span>{stalePreview ? "源码或构建结果有变化，旧预览未更新；请重新编译。" : "预览由主进程渲染 / 源码不会在本页面执行"}</span>
      </footer>
    </main>
  );
}
