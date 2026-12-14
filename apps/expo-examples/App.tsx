import { useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, AppState, Pressable, ScrollView, StatusBar, StyleSheet, Text, TextInput, View } from "react-native";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";
import catalog from "./assets/mini-programs/catalog.json";
import { createBundledLauncher, type BundledMiniProgram, type LaunchStage } from "./src/bundled-launcher";
import { createExpoLauncherDependencies } from "./src/expo-launcher";

const stageLabels: Record<LaunchStage, string> = {
  copying: "正在准备离线包", verifying: "正在校验 SHA-256",
  initializing: "正在初始化原生 SDK", installing: "正在安装小程序", opening: "正在请求启动",
};
const accents = ["#3759d7", "#9770cc", "#e19b34", "#249898", "#5681de", "#de6c5a", "#5d9a68", "#765bd9"];
const localizedExamples: Record<string, { name: string; description: string }> = {
  base: { name: "基础能力示例", description: "展示小程序 API、组件与渲染能力。" },
  "host-appearance": { name: "宿主外观适配", description: "演示小程序如何跟随宿主应用的外观变化。" },
  "mpx-demo": { name: "Mpx 框架示例", description: "使用 Mpx 框架构建的官方小程序示例。" },
  subpackages: { name: "分包加载示例", description: "演示小程序分包加载与共享资源。" },
  "taro-todo": { name: "Taro 待办清单", description: "使用 Taro 构建的待办事项小程序。" },
  vant: { name: "Vant 组件示例", description: "体验 Vant Weapp 组件库的官方示例。" },
  weui: { name: "WeUI 组件示例", description: "浏览 WeUI 样式与组件的官方示例。" },
  "air-battle": { name: "空战小游戏", description: "基于 Canvas 2D 的飞机射击游戏，体验小游戏运行能力。" },
};
const examples = catalog.entries.map((entry) => {
  const localized = localizedExamples[entry.id] ?? entry;
  return {
    ...entry, name: localized.name, description: localized.description,
    searchText: `${entry.id} ${entry.name} ${entry.description} ${localized.name} ${localized.description}`.toLowerCase(),
  };
});

function Gallery() {
  const insets = useSafeAreaInsets();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const [activeId, setActiveId] = useState<string | null>(null);
  const [stage, setStage] = useState<LaunchStage>("copying");
  const [notice, setNotice] = useState<{ error: boolean; text: string } | null>(null);
  const mounted = useRef(true);
  const backgroundGeneration = useRef(0);
  const launchGeneration = useRef(0);
  const operationPending = useRef(false);
  const launcher = useMemo(() => createBundledLauncher(createExpoLauncherDependencies(() =>
    mounted.current && AppState.currentState === "active" && launchGeneration.current === backgroundGeneration.current)), []);

  useEffect(() => {
    mounted.current = true;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active") backgroundGeneration.current += 1;
    });
    return () => { mounted.current = false; subscription.remove(); };
  }, []);

  async function openExample(entry: BundledMiniProgram) {
    if (operationPending.current) return;
    operationPending.current = true;
    launchGeneration.current = backgroundGeneration.current;
    setActiveId(entry.id);
    setNotice(null);
    try {
      await launcher.open(entry, (nextStage) => { if (mounted.current) setStage(nextStage); });
      if (mounted.current) setNotice({ error: false, text: `已受理“${entry.name}”的启动请求，可通过原生胶囊返回。启动请求受理不代表首屏已加载完成。` });
    } catch (error) {
      if (mounted.current) setNotice({ error: true, text: error instanceof Error ? `打开失败：${error.message}` : "原生操作失败，请重试。" });
    } finally {
      operationPending.current = false;
      if (mounted.current) setActiveId(null);
    }
  }

  const entries = examples.filter((entry) =>
    (filter === "all" || entry.compileType === filter) && entry.searchText.includes(query.toLowerCase().trim()));

  return (
    <View style={styles.screen}>
      <StatusBar barStyle="dark-content" backgroundColor="#f4f6fb" />
      <ScrollView contentInsetAdjustmentBehavior="automatic" contentContainerStyle={[styles.content, { paddingTop: insets.top + 20, paddingBottom: insets.bottom + 32 }]}>
        <View style={styles.brandRow}>
          <View style={styles.logo}><Text style={styles.logoText}>D</Text></View>
          <View><Text style={styles.brand}>DIMINA</Text><Text style={styles.eyebrow}>{"Expo / 原生小程序"}</Text></View>
          <View style={styles.offlineBadge}><Text style={styles.offlineText}>{"离线内置"}</Text></View>
        </View>
        <Text style={styles.title}>{"一个应用\n八种体验"}</Text>
        <Text style={styles.subtitle}>{"使用 Dimina 原生运行时体验全部官方模板，无需扫码或连接开发服务器。"}</Text>
        <View style={styles.summary}>
          <View><Text style={styles.summaryValue}>{catalog.entries.filter((entry) => entry.compileType === "miniprogram").length}</Text><Text style={styles.summaryLabel}>{"小程序"}</Text></View>
          <View style={styles.summaryDivider} />
          <View><Text style={styles.summaryValue}>{catalog.entries.filter((entry) => entry.compileType === "game").length}</Text><Text style={styles.summaryLabel}>{"小游戏"}</Text></View>
          <View style={styles.summaryDivider} />
          <View><Text style={styles.summaryValue}>{"原生"}</Text><Text style={styles.summaryLabel}>Android / iOS</Text></View>
        </View>
        <TextInput accessibilityLabel={"搜索示例"} placeholder={"搜索示例、组件或 API..."} placeholderTextColor="#8791a5" value={query} onChangeText={setQuery} style={styles.search} autoCapitalize="none" autoCorrect={false} />
        <View style={styles.filters}>
          {[{ id: "all", label: "全部示例" }, { id: "miniprogram", label: "小程序" }, { id: "game", label: "小游戏" }].map((item) => (
            <Pressable key={item.id} accessibilityRole="button" accessibilityState={{ selected: filter === item.id }} onPress={() => setFilter(item.id)} style={[styles.filter, filter === item.id && styles.selectedFilter]}>
              <Text style={[styles.filterText, filter === item.id && styles.selectedFilterText]}>{item.label}</Text>
            </Pressable>
          ))}
        </View>
        {notice && <View accessibilityLiveRegion="polite" style={[styles.notice, notice.error && styles.errorNotice]}><Text selectable style={styles.noticeText}>{notice.text}</Text></View>}
        {activeId && <View accessibilityLiveRegion="polite" style={styles.progress}><ActivityIndicator color="#3759d7" /><Text style={styles.progressText}>{stageLabels[stage]}...</Text></View>}
        {entries.map((entry) => {
          const accent = accents[catalog.entries.findIndex((candidate) => candidate.id === entry.id) % accents.length];
          return (
            <View key={entry.id} style={styles.card}>
              <View style={styles.cardHeading}>
                <View style={[styles.monogram, { backgroundColor: accent }]}><Text style={styles.monogramText}>{entry.id === "air-battle" ? "AB" : entry.name.slice(0, 2).toUpperCase()}</Text></View>
                <View style={styles.cardHeadingText}><Text style={styles.cardTitle}>{entry.name}</Text><Text style={styles.cardType}>{entry.compileType === "game" ? "Canvas 小游戏" : "小程序"}</Text></View>
                <Text style={styles.size}>{(entry.bytes / 1024).toFixed(0)} KB</Text>
              </View>
              <Text style={styles.description}>{entry.description}</Text>
              <Text style={styles.identity} selectable>{entry.appId}</Text>
              <View style={styles.cardFooter}>
                <Text style={styles.packageLabel}>{`内置包 / v${entry.versionName}`}</Text>
                <Pressable accessibilityRole="button" accessibilityLabel={`打开${entry.name}`} disabled={activeId !== null} onPress={() => { void openExample(entry); }} style={({ pressed }) => [styles.openButton, activeId !== null && styles.disabledButton, pressed && styles.pressedButton]}>
                  <Text style={styles.openButtonText}>{activeId === entry.id ? "准备中..." : "打开示例"}</Text>
                </Pressable>
              </View>
            </View>
          );
        })}
        {entries.length === 0 && <Text style={styles.empty}>{"未找到匹配的示例。"}</Text>}
        <Text style={styles.footnote}>{"来自 templates/miniprogram，安装前会校验包完整性。部分微信专属 API 需要额外的宿主支持与权限。"}</Text>
      </ScrollView>
    </View>
  );
}

export default function App() { return <SafeAreaProvider><Gallery /></SafeAreaProvider>; }

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: "#f4f6fb" },
  content: { paddingHorizontal: 22, width: "100%", maxWidth: 720, alignSelf: "center" },
  brandRow: { flexDirection: "row", alignItems: "center", marginBottom: 32, gap: 12 },
  logo: { width: 44, height: 44, backgroundColor: "#243347", borderRadius: 14, alignItems: "center", justifyContent: "center" },
  logoText: { color: "white", fontSize: 26, fontWeight: "800" },
  brand: { color: "#243347", fontSize: 18, fontWeight: "800", letterSpacing: 3 },
  eyebrow: { fontSize: 9, color: "#6c7890", marginTop: 4, letterSpacing: 0.7 },
  offlineBadge: { marginLeft: "auto", borderRadius: 8, backgroundColor: "#e0efe6", paddingHorizontal: 9, paddingVertical: 6 },
  offlineText: { fontSize: 10, fontWeight: "700", color: "#397451" },
  title: { fontSize: 38, lineHeight: 43, fontWeight: "800", letterSpacing: -1.3, color: "#243347", marginBottom: 14 },
  subtitle: { color: "#6c7890", fontSize: 14, lineHeight: 22, marginBottom: 24 },
  summary: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", padding: 20, borderRadius: 18, backgroundColor: "#e9edf8", marginBottom: 24 },
  summaryValue: { fontSize: 22, fontWeight: "700", color: "#334977" },
  summaryLabel: { fontSize: 10, color: "#6c7890", marginTop: 4 },
  summaryDivider: { width: 1, height: 30, backgroundColor: "#d1d9ea" },
  search: { minHeight: 48, backgroundColor: "#fff", borderRadius: 13, paddingHorizontal: 15, fontSize: 13, color: "#243347", borderWidth: 1, borderColor: "#e4e8ef" },
  filters: { flexDirection: "row", gap: 6, marginVertical: 18, flexWrap: "wrap" },
  filter: { minHeight: 44, justifyContent: "center", paddingHorizontal: 13, borderRadius: 10 },
  selectedFilter: { backgroundColor: "#243347" },
  filterText: { color: "#6c7890", fontSize: 12, fontWeight: "600" },
  selectedFilterText: { color: "#fff" },
  notice: { backgroundColor: "#e1eee7", borderRadius: 12, padding: 14, marginBottom: 14 },
  errorNotice: { backgroundColor: "#fce7e4" },
  noticeText: { fontSize: 13, lineHeight: 20, color: "#33455a" },
  progress: { flexDirection: "row", gap: 10, alignItems: "center", marginBottom: 16 },
  progressText: { fontSize: 12, color: "#3759d7" },
  card: { backgroundColor: "#fff", borderRadius: 18, padding: 18, marginBottom: 14, borderWidth: 1, borderColor: "#e5e9f1" },
  cardHeading: { flexDirection: "row", alignItems: "center", gap: 12 },
  monogram: { width: 42, height: 42, borderRadius: 12, alignItems: "center", justifyContent: "center" },
  monogramText: { color: "#fff", fontSize: 15, fontWeight: "800" },
  cardHeadingText: { flex: 1 },
  cardTitle: { fontSize: 16, fontWeight: "700", color: "#243347" },
  cardType: { fontSize: 9, color: "#8993a5", marginTop: 4, letterSpacing: 1 },
  size: { fontSize: 10, color: "#8993a5" },
  description: { color: "#6c7890", fontSize: 13, lineHeight: 20, marginTop: 14 },
  identity: { color: "#98a2b3", fontSize: 10, marginTop: 8 },
  cardFooter: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginTop: 16, paddingTop: 14, borderTopWidth: 1, borderTopColor: "#eef1f5" },
  packageLabel: { fontSize: 10, color: "#8993a5" },
  openButton: { backgroundColor: "#eef2ff", borderRadius: 9, paddingHorizontal: 14, minHeight: 44, justifyContent: "center" },
  openButtonText: { color: "#3759d7", fontSize: 12, fontWeight: "700" },
  disabledButton: { opacity: 0.45 },
  pressedButton: { opacity: 0.7 },
  empty: { textAlign: "center", padding: 32, color: "#6c7890" },
  footnote: { color: "#8993a5", fontSize: 11, lineHeight: 18, marginTop: 14 },
});
