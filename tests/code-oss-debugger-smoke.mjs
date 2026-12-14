import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

// Called after the first ready frame by code-oss-preview-smoke.mjs. CDP belongs
// only to that disposable product; all debugger commands originate in real UI.
export async function verifyRuntimeDebugger({ cdp, debuggerContext, preview, waitUntil, inspectRuntime, onBreakpointPaused }) {
  const startedAt = Date.now();
  const ticket = new URL(preview.url).pathname.split("/")[1];
  const summary = { success: false };
  let phase = "connect";
  let latestUi;

  function beginPhase(name) {
    phase = name;
    console.log(`[runtime-debugger-smoke] ${name}`);
  }

  function assertUiHealthy(snapshot) {
    assert.equal(snapshot.error, "", "The real runtime debugger reported an error.");
    assert.equal(snapshot.ticketExposed, false, "Runtime debugger text and attributes must redact the preview ticket.");
  }

  async function inspectUi() {
    latestUi = await cdp.evaluate(debuggerContext, inspectDebuggerUi, ["inspect", null, ticket]);
    assertUiHealthy(latestUi);
    return latestUi;
  }

  async function operateUi(operation, value) {
    latestUi = await cdp.evaluate(debuggerContext, inspectDebuggerUi, [operation, value, ticket]);
    assertUiHealthy(latestUi);
    return latestUi;
  }

  async function waitForUi(description, predicate, timeoutMs = 5_000) {
    return waitUntil(description, async () => {
      const snapshot = await inspectUi();
      return predicate(snapshot) ? snapshot : undefined;
    }, timeoutMs);
  }

  async function click(identifier) {
    return operateUi("click", identifier);
  }

  async function select(identifier, value) {
    return operateUi("select", { identifier, value });
  }

  async function openPanel(panel) {
    await click(`${panel}-tab`);
    return waitForUi(`the real ${panel} debugger tab`, (snapshot) => snapshot.activeTab === `${panel}-tab`);
  }

  async function waitForCounter(expectedCount) {
    return waitUntil(`the rendered counter to reach ${expectedCount}`, async () => {
      const runtime = await cdp.evaluate(preview.context, inspectRuntime);
      if (!runtime.documents.some((entry) => entry.isPageFrame && entry.count === String(expectedCount))) return undefined;
      preview.runtime = runtime;
      return runtime;
    }, 5_000);
  }

  async function incrementCounter(times, initialCount) {
    // Each operation clicks the pageFrame's Add one button. A displayed final
    // count is the acknowledgement that the Worker processed every event.
    for (let clickIndex = 0; clickIndex < times; clickIndex += 1) {
      await cdp.evaluate(preview.context, inspectRuntime, ["increment"]);
    }
    await waitForCounter(initialCount + times);
  }

  try {
    const initialUi = await waitForUi("the actual preview Worker debugger target", (snapshot) =>
      !snapshot.targetDisabled && snapshot.targets.some((target) => /\[worker\]/i.test(target.label)), 8_000);
    const initialTab = initialUi.activeTab;
    const worker = initialUi.targets.find((target) => target.value === initialUi.target && /\[worker\]/i.test(target.label))
      ?? initialUi.targets.find((target) => /\[worker\]/i.test(target.label));
    assert.ok(worker, "Sources, CPU, heap sampling and AppData require the real preview Worker.");
    beginPhase("sources");
    await openPanel("sources");
    if (initialUi.target !== worker.value) await select("runtime-target", worker.value);
    await waitForUi("the Worker target selection", (snapshot) => snapshot.target === worker.value);
    summary.target = { label: worker.label, type: "worker" };
    summary.epoch = initialUi.epoch;
    await waitForCounter(0);

    const sourceInventory = await waitForUi("the compiled logic.js script button", (snapshot) =>
      snapshot.source.scripts.some((script) => /(?:^|\/)logic\.js(?:[?#]|$)/i.test(script.text)));
    const logicScript = sourceInventory.source.scripts.find((script) => /(?:^|\/)logic\.js(?:[?#]|$)/i.test(script.text));
    await operateUi("script", logicScript.key);
    const loadedSource = await waitForUi("the increment this.setData line in compiled logic.js", (snapshot) =>
      snapshot.source.selectedScript === logicScript.key && snapshot.source.incrementLines.length > 0);
    const incrementLine = loadedSource.source.incrementLines[0];
    assert.equal(loadedSource.source.breakpoints.length, 0, "The disposable fixture must start without breakpoints.");
    assert.ok(Number.isSafeInteger(incrementLine.lineNumber), "The source gutter must expose a real runtime line number.");
    await operateUi("line", incrementLine.lineNumber);
    const breakpointUi = await waitForUi("an actual-location breakpoint in compiled logic.js", (snapshot) =>
      snapshot.source.breakpoints.length === 1 && snapshot.source.breakpointLines.length === 1);
    await cdp.evaluate(preview.context, inspectRuntime, ["increment"]);
    let pausedUi = await waitForUi("the real increment breakpoint pause and call stack", (snapshot) =>
      /^Paused:\s*\S/.test(snapshot.source.pauseReason) && snapshot.source.frames.length > 0 &&
      snapshot.source.frames.some((frame) => /increment/.test(frame)) && snapshot.source.scopes.length > 0 &&
      snapshot.source.scopeTitle.length > 0 && !snapshot.controls["source-resume"].disabled);

    // increment() has no local bindings in the starter. Inspect its real global
    // scope when the initially loaded local scope is empty; never evaluate code.
    if (!pausedUi.source.variableCount) {
      const scope = pausedUi.source.scopes.find((candidate) => /global/i.test(candidate.text))
        ?? pausedUi.source.scopes.at(-1);
      await select("source-scope", scope.value);
      pausedUi = await waitForUi("read-only properties from an actual paused scope", (snapshot) =>
        snapshot.source.scope === scope.value && snapshot.source.variableCount > 0);
    }
    if (onBreakpointPaused) {
      await onBreakpointPaused();
      const afterLayoutChange = await inspectUi();
      assert.equal(afterLayoutChange.epoch, pausedUi.epoch);
      assert.equal(afterLayoutChange.target, pausedUi.target);
      assert.deepEqual(afterLayoutChange.source.frames, pausedUi.source.frames);
      assert.deepEqual(afterLayoutChange.source.breakpoints, pausedUi.source.breakpoints);
      assert.deepEqual(afterLayoutChange.source.pausedLines, pausedUi.source.pausedLines);
      assert.equal(afterLayoutChange.source.variableCount, pausedUi.source.variableCount);
      summary.layoutPreservedPausedDebugger = true;
    }
    const pausedLocation = JSON.stringify([pausedUi.source.frames[0], pausedUi.source.pausedLines]);
    await click("source-step-over");
    const steppedUi = await waitForUi("a new real pause after Step over", (snapshot) =>
      /^Paused:\s*\S/.test(snapshot.source.pauseReason) && snapshot.source.frames.length > 0 &&
      JSON.stringify([snapshot.source.frames[0], snapshot.source.pausedLines]) !== pausedLocation &&
      !snapshot.controls["source-resume"].disabled);
    await click("source-resume");
    await waitForUi("the Worker to resume after Step over", (snapshot) =>
      snapshot.source.pauseReason === "Running" && snapshot.source.frames.length === 0 &&
      snapshot.controls["source-resume"].disabled);
    await operateUi("remove-breakpoint");
    await waitForUi("the temporary source breakpoint to be removed", (snapshot) =>
      snapshot.source.breakpoints.length === 0 && snapshot.source.breakpointLines.length === 0);
    await waitForCounter(1);
    summary.sources = {
      script: logicScript.text, requestedLine: incrementLine.lineNumber + 1,
      actualBreakpoint: breakpointUi.source.breakpoints[0], pauseReason: pausedUi.source.pauseReason,
      frame: pausedUi.source.frames[0], variables: pausedUi.source.variableCount,
      steppedFrame: steppedUi.source.frames[0], breakpointRemoved: true,
    };

    beginPhase("network");
    const networkUi = await openPanel("network");
    const initialNetworkTargetFilter = networkUi.network.targetFilter;
    // The request originates in the render iframe, not in the selected Worker.
    await select("network-target-filter", "all");
    await select("network-type", "all");
    await operateUi("input", { identifier: "network-filter", value: "" });
    if (!latestUi.network.recording) await click("network-record");
    await waitForUi("real network recording", (snapshot) => snapshot.network.recording);
    const responseStatus = await cdp.evaluate(preview.context, async function fetchAuthorizedPreviewDescriptor() {
      const response = await fetch(new URL("preview.json?debugger-smoke=1", location.href));
      await response.text();
      return response.status;
    });
    assert.equal(responseStatus, 200, "The existing same-origin preview resource GET must accept a query string.");
    const capturedNetwork = await waitForUi("the completed same-origin preview.json GET with status 200", (snapshot) =>
      snapshot.network.rows.some((request) => request.method === "GET" && request.status === "200" && request.finished &&
        request.url.includes("preview.json?debugger-smoke=1")));
    const request = capturedNetwork.network.rows.find((entry) =>
      entry.method === "GET" && entry.status === "200" && entry.finished && entry.url.includes("preview.json?debugger-smoke=1"));
    await operateUi("request", request.key);
    const networkDetails = await waitForUi("the captured preview.json response body and buildId", (snapshot) =>
      snapshot.network.responseBody.includes(preview.chrome.buildId) && snapshot.network.responseBody.includes('"buildId"'));
    assert.equal(JSON.parse(networkDetails.network.responseBody).buildId, preview.chrome.buildId);
    assert.ok(request.url.includes("[preview]") || request.url.includes("[redacted]"), "The real resource URL must be redacted in Network.");
    await click("network-record");
    await waitForUi("network recording to pause", (snapshot) => !snapshot.network.recording);
    await click("network-clear");
    const clearedNetwork = await waitForUi("Network Clear to remove every captured row", (snapshot) =>
      snapshot.network.rows.length === 0 && /^0\s*\/\s*0\s+requests/.test(snapshot.network.summary));
    await click("network-record");
    await waitForUi("network recording to resume after Clear", (snapshot) => snapshot.network.recording);
    await select("network-target-filter", initialNetworkTargetFilter);
    summary.network = { method: request.method, status: Number(request.status), url: request.url,
      responseBuildId: preview.chrome.buildId, clearedRows: clearedNetwork.network.rows.length, recordingRestored: true };

    beginPhase("performance");
    await openPanel("performance");
    await click("runtime-refresh");
    await waitForUi("live preview performance metrics", (snapshot) => snapshot.performance.metrics.length > 1);
    await click("performance-start");
    await waitForUi("actual Worker CPU recording", (snapshot) =>
      /^Recording\s*\|/.test(snapshot.performance.summary) && !snapshot.controls["performance-stop"].disabled);
    await incrementCounter(20, 1);
    await delay(500);
    await click("performance-stop");
    const cpuUi = await waitForUi("a stopped CPU profile with real samples and function timings", (snapshot) =>
      /^Stopped\s*\|/.test(snapshot.performance.summary) && snapshot.performance.samples > 0 &&
      snapshot.performance.functions.length > 0 && !snapshot.controls["performance-export"].disabled);
    assert.ok(cpuUi.performance.functions.every((entry) => Number.isFinite(entry.selfMs) && entry.selfMs >= 0 &&
      Number.isFinite(entry.totalMs) && entry.totalMs >= entry.selfMs), "CPU function timings must be actual finite durations.");
    assert.ok(cpuUi.performance.functions.some((entry) => entry.totalMs > 0), "A real sampled function must have nonzero time.");
    summary.performance = { target: worker.label, samples: cpuUi.performance.samples, status: cpuUi.performance.summary,
      functions: cpuUi.performance.functions.slice(0, 8), exportEnabled: true };

    beginPhase("memory");
    await openPanel("memory");
    await click("memory-refresh");
    const heapUi = await waitForUi("actual Worker JS heap usage", (snapshot) =>
      snapshot.memory.historyRows > 0 && parseDisplayedBytes(snapshot.memory.used) > 0 &&
      parseDisplayedBytes(snapshot.memory.total) >= parseDisplayedBytes(snapshot.memory.used));
    await click("memory-start");
    await waitForUi("actual Worker allocation sampling", (snapshot) =>
      /^Sampling\s*\|/.test(snapshot.memory.summary) && !snapshot.controls["memory-stop"].disabled);
    const hostAllocationObjects = await cdp.evaluate(preview.context, async function allocateRenderObjects() {
      // Local renderer work is not presented as Worker allocations. The real
      // button events below are the only work sent into the Service Worker.
      const allocations = Array.from({ length: 128 }, (unusedValue, allocationIndex) => ({
        index: allocationIndex, text: `debugger-smoke-${allocationIndex}`.repeat(128),
        values: Array.from({ length: 64 }, (unusedEntry, valueIndex) => allocationIndex + valueIndex),
      }));
      await new Promise((resolveWaiting) => setTimeout(resolveWaiting, 50));
      return allocations.length;
    });
    await incrementCounter(20, 21);
    await click("memory-stop");
    const memoryUi = await waitForUi("a completed real allocation profile with export available", (snapshot) =>
      /^Sampling stopped\s*\|/.test(snapshot.memory.summary) && snapshot.controls["memory-stop"].disabled &&
      !snapshot.controls["memory-export"].disabled);
    assert.ok(memoryUi.memory.allocations.every((entry) => parseDisplayedBytes(entry.bytes) > 0));
    if (!memoryUi.memory.allocations.length) {
      assert.equal(memoryUi.memory.emptyHidden, false, "A genuine zero-allocation sample must show its empty-state explanation.");
      assert.ok(memoryUi.memory.empty.trim(), "The completed empty sample must not masquerade as captured allocation rows.");
    }
    summary.memory = { target: worker.label, heapUsed: heapUi.memory.used, heapTotal: heapUi.memory.total,
      hostAllocationObjects, status: memoryUi.memory.summary, allocationRows: memoryUi.memory.allocations.length,
      allocations: memoryUi.memory.allocations.slice(0, 8), exportEnabled: true,
      emptyExplanation: memoryUi.memory.allocations.length ? null : memoryUi.memory.empty,
      note: memoryUi.memory.allocations.length ? "Real retained Worker allocations were sampled."
        : "The real Worker sampling completed without retained allocation samples; renderer allocations are not Worker samples." };

    beginPhase("appdata");
    await openPanel("appdata");
    await click("appdata-refresh");
    const firstAppDataUi = await waitForUi("live AppData with the starter's page count and title", (snapshot) =>
      snapshot.appdata.pages.some((page) => hasPageCount(page, 41)));
    const firstPage = firstAppDataUi.appdata.pages.find((page) => hasPageCount(page, 41));
    const firstPageData = JSON.parse(firstPage.data);
    assert.equal(firstPageData.title, "Hello, Dimina");
    const globalData = JSON.parse(firstAppDataUi.appdata.globalData);
    // The starter declares neither globalData nor appName. Preserve the actual
    // snapshot, including its "[undefined]" representation when no data exists.
    await incrementCounter(1, 41);
    await click("appdata-refresh");
    const refreshedAppDataUi = await waitForUi("AppData Refresh to capture the changed live count", (snapshot) =>
      snapshot.appdata.pages.some((page) => page.label === firstPage.label && hasPageCount(page, 42)));
    const refreshedPageData = JSON.parse(refreshedAppDataUi.appdata.pages.find((page) => page.label === firstPage.label).data);
    assert.equal(refreshedPageData.title, firstPageData.title);
    assert.deepEqual(JSON.parse(refreshedAppDataUi.appdata.globalData), globalData);
    summary.appdata = { page: firstPage.label, title: firstPageData.title, countBefore: firstPageData.count,
      countAfter: refreshedPageData.count, globalData };

    beginPhase("restore");
    // The existing smoke immediately expects Add one to change 0 to 1. Restore
    // through the actual Reset button, never through Worker evaluation/state.
    await cdp.evaluate(preview.context, function clickActualResetButton() {
      const pageDocuments = [];
      function visitWindow(currentWindow, isPageFrame, depth) {
        if (depth > 5) return;
        let currentDocument;
        try { currentDocument = currentWindow.document; } catch { return; }
        if (isPageFrame) pageDocuments.push(currentDocument);
        for (const frame of currentDocument.querySelectorAll("iframe")) {
          if (frame.contentWindow) visitWindow(frame.contentWindow,
            isPageFrame || frame.classList.contains("dimina-native-webview__window"), depth + 1);
        }
      }
      visitWindow(window, false, 0);
      const resetButton = pageDocuments.flatMap((pageDocument) =>
        [...pageDocument.querySelectorAll("button, [role='button'], wx-button")])
        .find((button) => button.textContent.trim() === "Reset");
      if (!resetButton || resetButton.disabled) throw new Error("The real rendered page has no usable Reset button.");
      resetButton.click();
      return true;
    });
    await waitForCounter(0);
    if (initialUi.target !== worker.value) await select("runtime-target", initialUi.target);
    if (initialTab) await click(initialTab);
    await inspectUi();
    summary.counterRestored = 0;
    summary.ticketRedacted = true;
    summary.durationMs = Date.now() - startedAt;
    summary.success = true;
    return summary;
  } catch (error) {
    try { latestUi = await cdp.evaluate(debuggerContext, inspectDebuggerUi, ["inspect", null, ticket]); }
    catch (inspectionError) { latestUi = { ...latestUi, inspectionError: inspectionError.message }; }
    const message = `Runtime debugger smoke failed during ${phase}: ${error.message}\nCurrent real UI: ${JSON.stringify(latestUi)}`;
    throw new Error(ticket ? message.split(ticket).join("[redacted]") : message, { cause: error });
  }
}

function parseDisplayedBytes(value) {
  const match = /^(\d+(?:\.\d+)?)\s*(B|KiB|MiB)$/.exec(value ?? "");
  return match ? Number(match[1]) * ({ B: 1, KiB: 1024, MiB: 1024 * 1024 })[match[2]] : Number.NaN;
}

function hasPageCount(page, expectedCount) {
  try { const data = JSON.parse(page.data); return data.count === expectedCount && typeof data.title === "string"; }
  catch { return false; }
}

// This function is serialized by CdpConnection.evaluate; it has no dependencies
// on this module and neither reads private controller state nor sends messages.
function inspectDebuggerUi(operation = "inspect", value, ticket) {
  function requireElement(identifier) {
    const element = document.getElementById(identifier);
    if (!element) throw new Error(`The real debugger UI is missing #${identifier}.`);
    return element;
  }

  function clickElement(element, description) {
    if (!element || element.disabled || element.closest("[hidden]")) throw new Error(`The real ${description} control is unavailable.`);
    element.click();
  }

  if (operation === "click") {
    clickElement(requireElement(value), `#${value}`);
  } else if (operation === "select") {
    const select = requireElement(value.identifier);
    if (select.disabled || select.closest("[hidden]") || ![...select.options].some((option) => option.value === value.value)) {
      throw new Error(`The real #${value.identifier} select has no usable requested option.`);
    }
    select.value = value.value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  } else if (operation === "input") {
    const input = requireElement(value.identifier);
    if (input.disabled || input.closest("[hidden]")) throw new Error(`The real #${value.identifier} input is unavailable.`);
    input.value = value.value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  } else if (operation === "script") {
    clickElement([...document.querySelectorAll("#source-scripts button")].find((button) => button.dataset.scriptKey === value), "runtime script");
  } else if (operation === "line") {
    clickElement([...document.querySelectorAll("#source-code button")].find((button) =>
      Number(button.parentElement.dataset.lineNumber) === value), "runtime source line number");
  } else if (operation === "remove-breakpoint") {
    clickElement(document.querySelector("#source-breakpoints button"), "Remove breakpoint");
  } else if (operation === "request") {
    clickElement([...document.querySelectorAll("#network-requests tr")].find((row) => row.dataset.requestKey === value), "captured network request");
  } else if (operation !== "inspect") {
    throw new Error(`Unknown real debugger UI operation: ${operation}`);
  }

  const text = (identifier) => document.getElementById(identifier)?.textContent ?? "";
  const options = (identifier) => [...(document.getElementById(identifier)?.options ?? [])]
    .filter((option) => option.value).map((option) => ({ value: option.value, text: option.textContent }));
  const sourceLines = [...document.querySelectorAll("#source-code button")].map((button) => ({
    lineNumber: Number(button.parentElement.dataset.lineNumber), text: button.parentElement.textContent,
    breakpoint: button.getAttribute("aria-pressed") === "true", paused: button.parentElement.dataset.paused === "true",
  }));
  const incrementLines = sourceLines.filter((line) => /this\.setData\s*\(\s*\{\s*count\s*:\s*this\.data\.count\s*\+\s*1\b/.test(line.text));
  const controls = {};
  for (const identifier of ["source-resume", "source-step-over", "performance-start", "performance-stop", "performance-export",
    "memory-refresh", "memory-start", "memory-stop", "memory-export", "network-clear"]) {
    const control = document.getElementById(identifier);
    controls[identifier] = { disabled: control?.disabled ?? true };
  }
  const performanceSummary = text("performance-summary");
  const heapProperties = [...document.querySelectorAll("#memory-heap .runtime-property")].map((row) => ({
    name: row.querySelector(".runtime-property-name")?.textContent, value: row.querySelector(".runtime-property-value")?.textContent,
  }));
  const variableElements = document.querySelectorAll("#source-variables .runtime-property, #source-variables button");
  const runtimeRoots = document.querySelectorAll("#runtime-toolbar, #runtime-status, .runtime-panel");
  const ticketExposed = Boolean(ticket) && [...runtimeRoots].some((root) => root.textContent.includes(ticket) ||
    [root, ...root.querySelectorAll("*")].some((element) => [...element.attributes].some((attribute) => attribute.value.includes(ticket))));
  return {
    activeTab: document.querySelector('.tab[aria-selected="true"]')?.id ?? "",
    connection: text("runtime-connection"), status: text("runtime-message"), error: text("runtime-error"),
    epoch: text("runtime-epoch"), ticketExposed,
    target: document.getElementById("runtime-target")?.value ?? "",
    targetDisabled: document.getElementById("runtime-target")?.disabled ?? true,
    targets: options("runtime-target").map((option) => ({ value: option.value, label: option.text })), controls,
    source: {
      scripts: [...document.querySelectorAll("#source-scripts button")].map((button) => ({ key: button.dataset.scriptKey, text: button.textContent })),
      selectedScript: document.querySelector('#source-scripts button[aria-selected="true"]')?.dataset.scriptKey ?? "",
      url: text("source-url"), lineCount: sourceLines.length, incrementLines,
      codeExcerpt: sourceLines.filter((line) => /increment|setData/.test(line.text)).slice(0, 8),
      breakpointLines: sourceLines.filter((line) => line.breakpoint).map((line) => line.lineNumber),
      pausedLines: sourceLines.filter((line) => line.paused).map((line) => line.lineNumber),
      breakpoints: [...document.querySelectorAll("#source-breakpoints button")].map((button) => button.textContent),
      pauseReason: text("source-pause-reason"), frames: [...document.querySelectorAll("#source-frames button")].map((button) => button.textContent),
      scopes: options("source-scope"), scope: document.getElementById("source-scope")?.value ?? "",
      scopeTitle: text("source-scope-title"), variableCount: variableElements.length,
      variables: [...variableElements].slice(0, 8).map((element) => element.textContent),
    },
    network: {
      recording: document.getElementById("network-record")?.checked ?? false,
      targetFilter: document.getElementById("network-target-filter")?.value ?? "current", summary: text("network-summary"),
      rows: [...document.querySelectorAll("#network-requests tr")].map((row) => {
        const cells = [...row.querySelectorAll("td")].map((cell) => cell.textContent);
        return { key: row.dataset.requestKey, method: cells[0], status: cells[1], type: cells[2], url: cells[3],
          finished: !row.title.includes("In progress") };
      }),
      details: text("network-details").slice(0, 4_000),
      responseBody: document.querySelectorAll("#network-details pre")[1]?.textContent ?? "",
    },
    performance: {
      summary: performanceSummary, samples: Number(/\|\s*(\d+)\s+samples$/.exec(performanceSummary)?.[1] ?? 0),
      metrics: [...document.querySelectorAll("#performance-metrics .runtime-property")].map((row) => row.textContent),
      functions: [...document.querySelectorAll("#performance-functions tr")].map((row) => {
        const cells = [...row.querySelectorAll("td")].map((cell) => cell.textContent);
        return { name: cells[0], location: cells[1], selfMs: Number(cells[2]), totalMs: Number(cells[3]) };
      }),
    },
    memory: {
      summary: text("memory-summary"), used: heapProperties.find((property) => property.name === "JS heap used")?.value ?? "",
      total: heapProperties.find((property) => property.name === "JS heap total")?.value ?? "",
      historyRows: document.querySelectorAll("#memory-history tr").length,
      allocations: [...document.querySelectorAll("#memory-allocations tr")].map((row) => {
        const cells = [...row.querySelectorAll("td")].map((cell) => cell.textContent);
        return { name: cells[0], location: cells[1], bytes: cells[2] };
      }), empty: text("memory-empty"), emptyHidden: document.getElementById("memory-empty")?.hidden ?? true,
    },
    appdata: {
      summary: text("appdata-summary"), globalData: document.querySelector("#appdata-content > pre")?.textContent ?? "",
      pages: [...document.querySelectorAll("#appdata-content details")].map((details) => ({
        label: details.querySelector("summary")?.textContent ?? "", data: details.querySelector("pre")?.textContent ?? "",
      })),
    },
  };
}
