import * as vscode from "vscode";

export async function initializeDevelopmentWorkbench(context: vscode.ExtensionContext): Promise<void> {
  if (vscode.env.uriScheme !== "dimina-studio") return;
  await initializePreviewDockLayout(context);
  // Select the development views directly; toggling the right sidebar can restore Chat.
  await vscode.commands.executeCommand("dimina.previewSimulator.focus", { preserveFocus: true });
  await vscode.commands.executeCommand("dimina.debuggerConsole.focus", { preserveFocus: true });
}

export async function initializePreviewDockLayout(context: vscode.ExtensionContext): Promise<void> {
  const migrationKey = "dimina.layout.previewDock.v1";
  if (vscode.env.uriScheme !== "dimina-studio" || context.workspaceState.get<boolean>(migrationKey)) return;
  await vscode.commands.executeCommand("workbench.action.positionPanelBottom");
  await vscode.commands.executeCommand("workbench.action.alignPanelCenter");
  await context.workspaceState.update(migrationKey, true);
}
