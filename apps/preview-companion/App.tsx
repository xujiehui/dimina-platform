import { Camera, CameraView, type BarcodeScanningResult } from "expo-camera";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  AppState,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";

import {
  CompanionTransferError,
  getCompanionErrorMessage,
  parseCompanionQr,
  transferAndLaunchPreview,
  type CompanionTransferProgress,
  type DevicePreviewTicket,
} from "./src/companion-transfer";
import { createExpoTransferDependencies } from "./src/expo-transfer";

interface Notice {
  kind: "error" | "info" | "accepted";
  message: string;
}

interface ActiveTransfer {
  controller: AbortController;
  cancellable: boolean;
}

const stageLabels: Record<CompanionTransferProgress["stage"], string> = {
  downloading: "正在下载并增量校验",
  verifying: "正在核对完整性",
  initializing: "正在准备原生 SDK",
  installing: "正在安装（不可取消）",
  opening: "正在请求启动（不可取消）",
};

function ActionButton({
  label, onPress, disabled = false, secondary = false,
}: {
  label: string;
  onPress(): void;
  disabled?: boolean;
  secondary?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button, secondary && styles.secondaryButton,
        disabled && styles.disabledButton, pressed && !disabled && styles.pressedButton,
      ]}
    >
      <Text style={[styles.buttonText, secondary && styles.secondaryButtonText]}>{label}</Text>
    </Pressable>
  );
}

function PreviewScreen() {
  const [ticket, setTicket] = useState<DevicePreviewTicket | null>(null);
  const [isScanning, setIsScanning] = useState(false);
  const [isPermissionPending, setIsPermissionPending] = useState(false);
  const [permissionDenied, setPermissionDenied] = useState(false);
  const [isBusy, setIsBusy] = useState(false);
  const [progress, setProgress] = useState<CompanionTransferProgress | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [showManualInput, setShowManualInput] = useState(false);
  const [manualQr, setManualQr] = useState("");
  const [hasReadQr, setHasReadQr] = useState(false);
  const [currentTime, setCurrentTime] = useState(Date.now());

  const cameraRef = useRef<CameraView | null>(null);
  const mountedRef = useRef(true);
  const foregroundRef = useRef(AppState.currentState === "active");
  const scanningRef = useRef(false);
  const scanLockedRef = useRef(true);
  const scanGenerationRef = useRef(0);
  const permissionPendingRef = useRef(false);
  const transferRef = useRef<ActiveTransfer | null>(null);

  const isForeground = useCallback(() => (
    mountedRef.current && foregroundRef.current && AppState.currentState === "active"
  ), []);

  const stopScanning = useCallback(() => {
    scanLockedRef.current = true;
    scanningRef.current = false;
    if (mountedRef.current) setIsScanning(false);
    try { void cameraRef.current?.pausePreview().catch(() => {}); } catch { /* It may already be unmounted. */ }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    foregroundRef.current = AppState.currentState === "active";
    const subscription = AppState.addEventListener("change", (nextState) => {
      foregroundRef.current = nextState === "active";
      if (nextState === "active") return;
      scanGenerationRef.current += 1;
      stopScanning();
      const operation = transferRef.current;
      operation?.controller.abort();
      setTicket(null);
      setManualQr("");
      setShowManualInput(false);
      setNotice({
        kind: "info",
        message: operation && !operation.cancellable
          ? "已离开前台。原生安装一旦开始无法取消；完成后不会自动请求启动。"
          : "已离开前台，相机与下载已停止。返回后请手动重新扫码。",
      });
    });
    return () => {
      mountedRef.current = false;
      foregroundRef.current = false;
      scanGenerationRef.current += 1;
      stopScanning();
      transferRef.current?.controller.abort();
      subscription.remove();
    };
  }, [stopScanning]);

  useEffect(() => {
    if (!ticket) return;
    setCurrentTime(Date.now());
    const timer = setInterval(() => setCurrentTime(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [ticket]);

  async function startScanning() {
    if (transferRef.current || permissionPendingRef.current || !isForeground()) return;
    stopScanning();
    setTicket(null);
    setManualQr("");
    setShowManualInput(false);
    setNotice(null);
    if (Platform.OS !== "android" && Platform.OS !== "ios") {
      setNotice({ kind: "error", message: "请在 Android 或 iOS 自定义原生构建中使用此配套 App。" });
      return;
    }
    permissionPendingRef.current = true;
    setIsPermissionPending(true);
    const generation = scanGenerationRef.current;
    try {
      let permission = await Camera.getCameraPermissionsAsync();
      // Only an explicit tap may request permission. A previous denial goes to Settings instead.
      if (permission.status === "undetermined" && permission.canAskAgain && isForeground()) {
        permission = await Camera.requestCameraPermissionsAsync();
      }
      if (!mountedRef.current) return;
      setPermissionDenied(!permission.granted);
      if (!permission.granted) {
        setNotice({ kind: "error", message: "相机权限未授予。可前往系统设置开启，或使用下方开发调试粘贴内容；不会反复申请权限。" });
        return;
      }
      if (!isForeground() || generation !== scanGenerationRef.current) {
        setNotice({ kind: "info", message: "相机权限已更新。请回到前台后再次点击扫码。" });
        return;
      }
      scanLockedRef.current = false;
      scanningRef.current = true;
      setIsScanning(true);
    } catch {
      if (mountedRef.current) {
        setNotice({ kind: "error", message: "相机不可用，请检查系统权限或使用开发调试粘贴内容。" });
      }
    } finally {
      permissionPendingRef.current = false;
      if (mountedRef.current) setIsPermissionPending(false);
    }
  }

  function acceptQr(text: string) {
    stopScanning();
    if (transferRef.current || !isForeground()) return;
    setManualQr("");
    setShowManualInput(false);
    setHasReadQr(true);
    setTicket(null);
    try {
      const parsedTicket = parseCompanionQr(text);
      setCurrentTime(Date.now());
      setTicket(parsedTicket);
      setNotice({ kind: "info", message: "二维码已解析，尚未联网。请核对电脑和构建信息，再明确确认下载安装。" });
    } catch (error) {
      setNotice({ kind: "error", message: getCompanionErrorMessage(error) });
    }
  }

  function onBarcodeScanned(result: BarcodeScanningResult) {
    if (scanLockedRef.current || !scanningRef.current || result.type !== "qr") return;
    // Lock synchronously before React re-renders; native scanning may deliver duplicate callbacks.
    scanLockedRef.current = true;
    acceptQr(result.data);
  }

  async function confirmTransfer() {
    if (!ticket || transferRef.current || !isForeground()) return;
    if (ticket.expiresAt <= Date.now()) {
      setNotice({ kind: "error", message: getCompanionErrorMessage(new CompanionTransferError("expired")) });
      return;
    }
    if (Platform.OS !== "android" && Platform.OS !== "ios") {
      setNotice({ kind: "error", message: "下载安装仅支持包含 Dimina SDK 的 Android / iOS 自定义原生构建。" });
      return;
    }
    const operation: ActiveTransfer = { controller: new AbortController(), cancellable: true };
    transferRef.current = operation;
    stopScanning();
    setIsBusy(true);
    setNotice(null);
    let lastProgressTime = 0;
    let lastStage: CompanionTransferProgress["stage"] | undefined;
    try {
      const result = await transferAndLaunchPreview(ticket, createExpoTransferDependencies(isForeground), {
        signal: operation.controller.signal,
        onProgress(nextProgress) {
          operation.cancellable = nextProgress.cancellable;
          const timestamp = Date.now();
          if (mountedRef.current && (
            nextProgress.stage !== lastStage || nextProgress.receivedBytes === nextProgress.totalBytes ||
            timestamp - lastProgressTime >= 150
          )) {
            setProgress(nextProgress);
            lastProgressTime = timestamp;
            lastStage = nextProgress.stage;
          }
        },
      });
      if (!mountedRef.current) return;
      setNotice(result.status === "launch-accepted"
        ? { kind: "accepted", message: "启动请求已接受，请在小程序内确认首屏" }
        : { kind: "info", message: "安装已完成，但本次操作已取消、过期或离开前台，未请求启动。请重新扫码并确认。" });
    } catch (error) {
      if (mountedRef.current) setNotice({ kind: "error", message: getCompanionErrorMessage(error) });
    } finally {
      if (transferRef.current === operation) transferRef.current = null;
      if (mountedRef.current) {
        setIsBusy(false);
        setProgress(null);
        setTicket(null);
        setManualQr("");
      }
    }
  }

  function cancelTransfer() {
    const operation = transferRef.current;
    if (!operation || !operation.cancellable) return;
    operation.controller.abort();
    setNotice({ kind: "info", message: "正在取消并清理本次临时 ZIP，请稍候。" });
  }

  async function openSettings() {
    try {
      await Linking.openSettings();
    } catch {
      if (mountedRef.current) setNotice({ kind: "error", message: "无法打开系统设置，请手动为此 App 开启相机权限。" });
    }
  }

  const expired = ticket !== null && ticket.expiresAt <= currentTime;

  return (
    <SafeAreaView style={styles.safeArea}>
      <StatusBar barStyle="dark-content" />
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Text accessibilityRole="header" style={styles.title}>Dimina 真机预览</Text>
        <Text style={styles.description}>手机与电脑连接同一可信 WiFi。使用包含 Dimina SDK 的自定义原生构建，不支持 Expo Go。</Text>
        <Text style={styles.caption}>只接收本次扫码的局域网测试包，不登录账号、不上传包、不配置远程更新。二维码内含临时凭据，请勿分享。</Text>

        {notice && (
          <View style={[styles.card, notice.kind === "error" && styles.errorCard]}>
            <Text
              accessibilityRole={notice.kind === "error" ? "alert" : undefined}
              accessibilityLiveRegion="polite"
              style={styles.noticeText}
            >
              {notice.kind === "error" ? "错误：" : "状态："}{notice.message}
            </Text>
          </View>
        )}

        {isScanning && (
          <View style={styles.card}>
            <Text accessibilityRole="header" style={styles.sectionTitle}>扫描电脑上的预览二维码</Text>
            <CameraView
              ref={cameraRef}
              style={styles.camera}
              facing="back"
              active={isScanning}
              barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
              onBarcodeScanned={onBarcodeScanned}
              onMountError={() => {
                stopScanning();
                setNotice({ kind: "error", message: "相机无法启动。请检查权限或使用开发调试粘贴二维码内容。" });
              }}
              accessibilityLabel="二维码相机取景区域，仅识别 Dimina 本地预览二维码"
            />
            <Text style={styles.caption}>识别后立即关闭相机。扫码本身不会下载或打开链接。</Text>
            <ActionButton label="取消扫码" onPress={stopScanning} secondary />
          </View>
        )}

        {ticket && (
          <View style={styles.card}>
            <Text accessibilityRole="header" style={styles.sectionTitle}>确认本次电脑与构建</Text>
            <Text selectable style={styles.detail}>电脑 IP：{ticket.host}</Text>
            <Text style={styles.detail}>端口：{ticket.port}</Text>
            <Text selectable style={styles.detail}>AppID：{ticket.appId}</Text>
            <Text selectable style={styles.detail}>buildID：{ticket.buildId}</Text>
            <Text style={styles.detail}>版本号：{ticket.versionCode}</Text>
            <Text style={styles.detail}>大小：{ticket.bytes.toLocaleString()} 字节（{(ticket.bytes / 1024 / 1024).toFixed(2)} MiB）</Text>
            <Text style={styles.detail}>过期时间：{new Date(ticket.expiresAt).toLocaleString()}</Text>
            {expired && <Text accessibilityRole="alert" style={styles.noticeText}>已过期，不能下载安装。请在电脑上重新生成二维码。</Text>}
            <View style={styles.warning}>
              <Text style={styles.noticeText}>风险提示</Text>
              <Text style={styles.description}>通过未加密 HTTP 从上述电脑下载，仅限可信局域网。安装后会执行电脑提供的测试代码，并可能替换同 AppID 的本地包。</Text>
              <Text style={styles.caption}>SHA-256 仅核对包与二维码一致，不验证发布者身份。只确认你信任的电脑与代码。安装开始后 SDK 不可取消；切到后台不强行中断安装，但完成后不会自动请求启动。</Text>
            </View>
            {!isBusy && <ActionButton label="我信任此电脑，确认下载并安装" disabled={expired} onPress={() => void confirmTransfer()} />}
          </View>
        )}

        {isBusy && (
          <View style={styles.card}>
            <ActivityIndicator accessibilityLabel="本次预览操作进行中" color="#234f9b" />
            <Text accessibilityRole="header" style={styles.sectionTitle}>{progress ? stageLabels[progress.stage] : "正在准备下载"}</Text>
            {progress && (
              <View
                accessible
                accessibilityRole="progressbar"
                accessibilityLabel={stageLabels[progress.stage]}
                accessibilityValue={{
                  min: 0, max: progress.totalBytes, now: progress.receivedBytes,
                  text: `${progress.receivedBytes} / ${progress.totalBytes} 字节`,
                }}
              >
                <Text style={styles.detail}>{progress.receivedBytes.toLocaleString()} / {progress.totalBytes.toLocaleString()} 字节（{Math.floor(progress.receivedBytes / progress.totalBytes * 100)}%）</Text>
              </View>
            )}
            {progress?.cancellable !== false
              ? <ActionButton label="取消本次操作" onPress={cancelTransfer} secondary />
              : <Text accessibilityLiveRegion="polite" style={styles.noticeText}>原生安装开始后不可取消。请等待；离开前台后不会自动请求启动。</Text>}
          </View>
        )}

        {!isBusy && !isScanning && (
          <>
            <ActionButton label={isPermissionPending ? "正在检查相机权限" : hasReadQr ? "重新扫码" : "扫码"} disabled={isPermissionPending} onPress={() => void startScanning()} secondary={ticket !== null} />
            {permissionDenied && <ActionButton label="前往系统设置开启相机权限" onPress={() => void openSettings()} secondary />}
            {!ticket && (
              <ActionButton
                label={showManualInput ? "收起开发调试" : "开发调试：粘贴二维码内容"}
                secondary
                disabled={isPermissionPending}
                onPress={() => { setShowManualInput(!showManualInput); setManualQr(""); }}
              />
            )}
          </>
        )}

        {showManualInput && !isBusy && !isScanning && (
          <View style={styles.card}>
            <Text style={styles.description}>手动粘贴完整的 dimina-preview 二维码文本。只解析，不自动联网，也不会通过浏览器打开。</Text>
            <TextInput
              accessibilityLabel="完整的 Dimina 预览二维码文本，含临时凭据，不会保存"
              placeholder="粘贴二维码原始文本"
              placeholderTextColor="#687387"
              value={manualQr}
              onChangeText={setManualQr}
              multiline
              maxLength={2048}
              autoCapitalize="none"
              autoCorrect={false}
              spellCheck={false}
              autoComplete="off"
              textContentType="none"
              style={styles.input}
            />
            <ActionButton label="解析二维码（不联网）" disabled={manualQr.length === 0} onPress={() => acceptQr(manualQr)} />
          </View>
        )}
        <Text style={styles.caption}>下载会在最多 120 秒或二维码过期时停止。仅清理本次临时 ZIP，不自动卸载小程序或更改账号。</Text>
      </ScrollView>
    </SafeAreaView>
  );
}

export default function App() {
  return <SafeAreaProvider><PreviewScreen /></SafeAreaProvider>;
}

const styles = StyleSheet.create({
  safeArea: { flex: 1, backgroundColor: "#f4f6fa" },
  content: { padding: 20, gap: 16, width: "100%", maxWidth: 680, alignSelf: "center" },
  title: { fontSize: 27, fontWeight: "700", color: "#172338" },
  description: { fontSize: 16, lineHeight: 25, color: "#26364c" },
  caption: { fontSize: 14, lineHeight: 22, color: "#4c5a70" },
  card: { padding: 16, gap: 12, borderRadius: 12, backgroundColor: "#ffffff", borderWidth: 1, borderColor: "#d6deea" },
  errorCard: { borderColor: "#b43a32", backgroundColor: "#fff5f3" },
  sectionTitle: { fontSize: 18, lineHeight: 26, fontWeight: "600", color: "#172338" },
  detail: { fontSize: 15, lineHeight: 23, color: "#26364c" },
  noticeText: { fontSize: 16, lineHeight: 25, fontWeight: "600", color: "#172338" },
  warning: { padding: 12, gap: 8, backgroundColor: "#fff4dc", borderRadius: 8 },
  camera: { height: 260, width: "100%", borderRadius: 8, overflow: "hidden" },
  button: { minHeight: 48, paddingVertical: 12, paddingHorizontal: 16, borderRadius: 10, justifyContent: "center", alignItems: "center", backgroundColor: "#234f9b" },
  secondaryButton: { backgroundColor: "#ffffff", borderWidth: 1, borderColor: "#8a9bb5" },
  disabledButton: { opacity: 0.5 },
  pressedButton: { opacity: 0.75 },
  buttonText: { fontSize: 16, lineHeight: 24, fontWeight: "600", textAlign: "center", color: "#ffffff" },
  secondaryButtonText: { color: "#234476" },
  input: { minHeight: 112, borderWidth: 1, borderColor: "#8a9bb5", borderRadius: 8, padding: 12, fontSize: 15, lineHeight: 22, color: "#172338", textAlignVertical: "top" },
});
