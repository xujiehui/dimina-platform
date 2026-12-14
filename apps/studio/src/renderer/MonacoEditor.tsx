import { useEffect, useRef } from "react";
import type { Diagnostic } from "@dimina-studio/contracts";
import { getFileLanguage, monaco } from "./monaco";

export interface EditorLocation {
  path: string;
  line: number;
  column: number;
  requestId: number;
}

interface MonacoEditorProps {
  workspaceId: string | null;
  file: { path: string; content: string } | null;
  diagnostics: Diagnostic[];
  location: EditorLocation | null;
  readOnly: boolean;
  onContentChange: (content: string) => void;
}

export function MonacoEditor({
  workspaceId, file, diagnostics, location, readOnly, onContentChange,
}: MonacoEditorProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const changeListenerRef = useRef(onContentChange);
  const applyingContentRef = useRef(false);
  changeListenerRef.current = onContentChange;

  useEffect(() => {
    if (!containerRef.current) return;
    const editor = monaco.editor.create(containerRef.current, {
      model: null,
      theme: "studio-dark",
      automaticLayout: true,
      fontSize: 13,
      fontFamily: '"SFMono-Regular", Consolas, "Liberation Mono", monospace',
      lineHeight: 21,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      padding: { top: 12 },
      tabSize: 2,
      renderWhitespace: "selection",
      ariaLabel: "项目源码编辑器",
    });
    editorRef.current = editor;
    const changeSubscription = editor.onDidChangeModelContent(() => {
      if (!applyingContentRef.current) changeListenerRef.current(editor.getValue());
    });
    return () => {
      changeSubscription.dispose();
      editor.setModel(null);
      editor.dispose();
      editorRef.current = null;
    };
  }, []);

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || !workspaceId || !file) return;
    const encodedPath = file.path.split("/").map(encodeURIComponent).join("/");
    const modelUri = monaco.Uri.parse(`studio-source://${encodeURIComponent(workspaceId)}/${encodedPath}`);
    const model = monaco.editor.createModel(file.content, getFileLanguage(file.path), modelUri);
    editor.setModel(model);
    // A single open file means discarded drafts cannot remain in a worker's models.
    return () => {
      if (editorRef.current?.getModel() === model) editorRef.current.setModel(null);
      model.dispose();
    };
  }, [workspaceId, file?.path]);

  useEffect(() => {
    const model = editorRef.current?.getModel();
    if (!model || !file || model.getValue() === file.content) return;
    applyingContentRef.current = true;
    try {
      model.setValue(file.content);
    } finally {
      applyingContentRef.current = false;
    }
  }, [workspaceId, file?.path, file?.content]);

  useEffect(() => {
    editorRef.current?.updateOptions({ readOnly });
  }, [readOnly]);

  useEffect(() => {
    const model = editorRef.current?.getModel();
    if (!model || !file) return;
    const markers: monaco.editor.IMarkerData[] = diagnostics
      .filter((diagnostic) => diagnostic.file === file.path)
      .map((diagnostic) => {
        const position = model.validatePosition({
          lineNumber: Math.max(1, diagnostic.line ?? 1),
          column: Math.max(1, diagnostic.column ?? 1),
        });
        const severity = diagnostic.severity === "error" ? monaco.MarkerSeverity.Error :
          diagnostic.severity === "warning" ? monaco.MarkerSeverity.Warning : monaco.MarkerSeverity.Info;
        return {
          message: diagnostic.message,
          source: diagnostic.source,
          severity,
          startLineNumber: position.lineNumber,
          startColumn: position.column,
          endLineNumber: position.lineNumber,
          endColumn: Math.min(position.column + 1, model.getLineMaxColumn(position.lineNumber)),
        };
      });
    monaco.editor.setModelMarkers(model, "studio-build", markers);
  }, [diagnostics, workspaceId, file?.path]);

  useEffect(() => {
    const editor = editorRef.current;
    const model = editor?.getModel();
    if (!editor || !model || !location || location.path !== file?.path) return;
    const position = model.validatePosition({ lineNumber: location.line, column: location.column });
    editor.setPosition(position);
    editor.revealPositionInCenter(position);
    editor.focus();
  }, [location, workspaceId, file?.path]);

  return <div className="monaco-container" ref={containerRef} />;
}
