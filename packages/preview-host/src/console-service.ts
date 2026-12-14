import { installConsoleCapture } from "./console-capture.js";
import { installAppDataCapture } from "./app-data-capture.js";

const postConsoleMessage = globalThis.postMessage.bind(globalThis) as (message: unknown) => void;
installConsoleCapture("service", (entry) => postConsoleMessage({ kind: "dimina.console.capture", entry }));
installAppDataCapture();
