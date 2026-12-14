import { installConsoleCapture } from "./console-capture.js";

const postConsoleMessage = window.parent.postMessage.bind(window.parent);
installConsoleCapture("render", (entry) => postConsoleMessage({ kind: "dimina.console.capture", entry }, window.location.origin));
