import type {
  InitializationOptions,
  NativeMiniProgramOptions,
  NativeDiminaModule,
} from './native-contract';

export type InitializeOptions = Partial<InitializationOptions>;

export interface OpenMiniProgramOptions {
  appId: string;
  name?: string;
  /** Page path, optionally followed by a URL-encoded query. Empty uses the bundle entry. */
  path?: string;
  /** Android bundled ZIP version; installed iOS metadata remains authoritative. */
  versionCode?: number;
  versionName?: string;
  /** HTTPS manifest URL, not a ZIP URL. Omit for host-managed packages. */
  updateManifestUrl?: string;
  scene?: number;
}

export type JsonValue = null | boolean | number | string | JsonValue[] | {
  [key: string]: JsonValue;
};

export interface AppVersionInfo {
  appId: string;
  versionCode: number;
  [key: string]: JsonValue;
}

function requireAppId(appId: string): string {
  if (typeof appId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(appId)) {
    throw new TypeError('appId must contain only letters, numbers, underscores or hyphens');
  }
  return appId;
}

function requireString(value: string, field: string): string {
  if (typeof value !== 'string') {
    throw new TypeError(`${field} must be a string`);
  }
  return value;
}

function requireInteger(value: number, field: string): number {
  if (!Number.isInteger(value) || value < 0 || value > 2_147_483_647) {
    throw new TypeError(`${field} must be a non-negative 32-bit integer`);
  }
  return value;
}

function normalizeInitialization(options: InitializeOptions): InitializationOptions {
  const normalizedOptions = {
    debugMode: options.debugMode ?? false,
    showCapsule: options.showCapsule ?? true,
    showLaunchLoading: options.showLaunchLoading ?? true,
    apiNamespaces: options.apiNamespaces ?? [],
  };
  for (const field of ['debugMode', 'showCapsule', 'showLaunchLoading'] as const) {
    if (typeof normalizedOptions[field] !== 'boolean') {
      throw new TypeError(`${field} must be a boolean`);
    }
  }
  if (!Array.isArray(normalizedOptions.apiNamespaces)
      || normalizedOptions.apiNamespaces.some(namespace =>
        typeof namespace !== 'string' || namespace.trim().length === 0)) {
    throw new TypeError('apiNamespaces must be an array of non-empty strings');
  }
  return { ...normalizedOptions, apiNamespaces: [...normalizedOptions.apiNamespaces] };
}

function normalizeMiniProgram(options: OpenMiniProgramOptions): NativeMiniProgramOptions {
  const appId = requireAppId(options.appId);
  const updateManifestUrl = requireString(options.updateManifestUrl ?? '', 'updateManifestUrl');
  if (updateManifestUrl !== '' && !/^https:\/\/[^\s/]+(?:\/[^\s]*)?$/.test(updateManifestUrl)) {
    throw new TypeError('updateManifestUrl must be an absolute HTTPS URL');
  }
  return {
    appId,
    name: requireString(options.name ?? appId, 'name'),
    path: requireString(options.path ?? '', 'path'),
    versionCode: requireInteger(options.versionCode ?? 0, 'versionCode'),
    versionName: requireString(options.versionName ?? '', 'versionName'),
    updateManifestUrl,
    scene: requireInteger(options.scene ?? 1001, 'scene'),
  };
}

function parseVersionInfo(serializedInfo: string, appId: string): AppVersionInfo {
  const versionInfo: unknown = JSON.parse(serializedInfo);
  if (typeof versionInfo !== 'object' || versionInfo === null || Array.isArray(versionInfo)) {
    throw new TypeError('Dimina returned invalid package metadata');
  }
  const metadata = versionInfo as Record<string, unknown>;
  if (metadata.appId !== appId || typeof metadata.versionCode !== 'number') {
    throw new TypeError('Dimina returned mismatched package metadata');
  }
  requireInteger(metadata.versionCode, 'versionCode');
  return metadata as AppVersionInfo;
}

// Dependency injection keeps bridge-contract tests independent of RN's JS runtime.
export function createDiminaClient(nativeModule: NativeDiminaModule) {
  return {
    async initialize(options: InitializeOptions = {}): Promise<void> {
      await nativeModule.initialize(normalizeInitialization(options));
    },

    /** True means the native launch was accepted, not Page.onReady or first paint. */
    async openMiniProgram(options: OpenMiniProgramOptions): Promise<boolean> {
      return nativeModule.openMiniProgram(normalizeMiniProgram(options));
    },

    async hideMiniProgram(appId: string): Promise<boolean> {
      return nativeModule.hideMiniProgram(requireAppId(appId));
    },

    async closeMiniProgram(appId: string): Promise<boolean> {
      return nativeModule.closeMiniProgram(requireAppId(appId));
    },

    /** Global SDK operation; does not delete packages or persistent user data. */
    async destroyAllMiniPrograms(): Promise<void> {
      await nativeModule.destroyAllMiniPrograms();
    },

    async installMiniProgram(appId: string, packagePath: string): Promise<AppVersionInfo> {
      requireAppId(appId);
      if (typeof packagePath !== 'string' || !packagePath.startsWith('/') || packagePath.includes('\0')) {
        throw new TypeError('packagePath must be an absolute local file path, not a URI');
      }
      return parseVersionInfo(await nativeModule.installMiniProgram(appId, packagePath), appId);
    },

    async uninstallMiniProgram(appId: string, clearUserData = false): Promise<void> {
      requireAppId(appId);
      if (typeof clearUserData !== 'boolean') {
        throw new TypeError('clearUserData must be a boolean');
      }
      await nativeModule.uninstallMiniProgram(appId, clearUserData);
    },

    async getAppVersionInfo(appId: string): Promise<AppVersionInfo | null> {
      requireAppId(appId);
      const serializedInfo = await nativeModule.getAppVersionInfo(appId);
      return serializedInfo === null ? null : parseVersionInfo(serializedInfo, appId);
    },
  };
}
