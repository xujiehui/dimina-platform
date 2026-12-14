import { basename, dirname, join, resolve } from "node:path";
import typescript from "typescript";
import type { Diagnostic } from "@dimina-studio/contracts";
import { isPathInside, type RegularFileEntry } from "./filesystem.js";

export function checkSnapshotTypes(sourceDirectory: string, sourceFiles: RegularFileEntry[]): Diagnostic[] {
  const rootFileNames = sourceFiles.filter((sourceFile) => /\.(?:[cm]?ts|tsx)$/.test(sourceFile.path)).map((sourceFile) => join(sourceDirectory, sourceFile.path));
  if (rootFileNames.length === 0) return [];
  // Project tsconfig files, plugins, and ambient packages are deliberately not loaded.
  const compilerOptions: typescript.CompilerOptions = {
    noEmit: true,
    strict: true,
    skipLibCheck: true,
    target: typescript.ScriptTarget.ES2022,
    module: typescript.ModuleKind.ESNext,
    moduleResolution: typescript.ModuleResolutionKind.Bundler,
    lib: ["lib.es2022.d.ts", "lib.dom.d.ts"],
    types: [],
    esModuleInterop: true,
    resolveJsonModule: true,
    allowImportingTsExtensions: true,
    jsx: typescript.JsxEmit.Preserve,
  };
  const libraryDirectory = resolve(dirname(typescript.getDefaultLibFilePath(compilerOptions)));
  function canReadFile(filePath: string): boolean {
    const absolutePath = resolve(filePath);
    return isPathInside(sourceDirectory, absolutePath) ||
      (dirname(absolutePath) === libraryDirectory && /^lib\..*\.d\.ts$/.test(basename(absolutePath)));
  }
  const compilerHost = typescript.createCompilerHost(compilerOptions);
  compilerHost.getCurrentDirectory = () => sourceDirectory;
  compilerHost.fileExists = (filePath) => canReadFile(filePath) && typescript.sys.fileExists(filePath);
  compilerHost.readFile = (filePath) => canReadFile(filePath) ? typescript.sys.readFile(filePath) : undefined;
  compilerHost.directoryExists = (directoryPath) => (isPathInside(sourceDirectory, resolve(directoryPath)) || resolve(directoryPath) === libraryDirectory) && typescript.sys.directoryExists(directoryPath);
  compilerHost.getDirectories = (directoryPath) => isPathInside(sourceDirectory, resolve(directoryPath)) ? typescript.sys.getDirectories(directoryPath) : [];
  compilerHost.realpath = (filePath) => resolve(filePath);
  compilerHost.getSourceFile = (filePath, languageVersion) => {
    const sourceContent = compilerHost.readFile(filePath);
    return sourceContent === undefined ? undefined : typescript.createSourceFile(filePath, sourceContent, languageVersion, true);
  };
  const program = typescript.createProgram(rootFileNames, compilerOptions, compilerHost);
  return typescript.getPreEmitDiagnostics(program).slice(0, 200).map((typeDiagnostic): Diagnostic => {
    const diagnostic: Diagnostic = {
      source: "typescript",
      severity: typeDiagnostic.category === typescript.DiagnosticCategory.Error ? "error" : typeDiagnostic.category === typescript.DiagnosticCategory.Warning ? "warning" : "info",
      message: `TS${typeDiagnostic.code}: ${typescript.flattenDiagnosticMessageText(typeDiagnostic.messageText, "\n")}`,
    };
    if (typeDiagnostic.file) {
      diagnostic.file = typeDiagnostic.file.fileName.slice(sourceDirectory.length + 1).replaceAll("\\", "/");
      if (typeDiagnostic.start !== undefined) {
        const location = typeDiagnostic.file.getLineAndCharacterOfPosition(typeDiagnostic.start);
        diagnostic.line = location.line + 1;
        diagnostic.column = location.character + 1;
      }
    }
    return diagnostic;
  });
}
