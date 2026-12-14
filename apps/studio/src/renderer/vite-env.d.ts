/// <reference types="vite/client" />

import type { StudioBridge } from "@dimina-studio/contracts";
import type { Environment } from "monaco-editor";

// Vite client types declare local asset and ?worker imports.
declare global {
  interface Window {
    studio: StudioBridge;
    MonacoEnvironment?: Environment;
  }
}
