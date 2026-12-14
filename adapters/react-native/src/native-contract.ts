export interface InitializationOptions {
  debugMode: boolean;
  showCapsule: boolean;
  showLaunchLoading: boolean;
  apiNamespaces: ReadonlyArray<string>;
}

export interface NativeMiniProgramOptions {
  appId: string;
  name: string;
  path: string;
  versionCode: number;
  versionName: string;
  updateManifestUrl: string;
  scene: number;
}

// Public declarations must not require a recent RN CodegenTypes export.
export interface NativeDiminaModule {
  initialize(options: InitializationOptions): Promise<void>;
  openMiniProgram(options: NativeMiniProgramOptions): Promise<boolean>;
  hideMiniProgram(appId: string): Promise<boolean>;
  closeMiniProgram(appId: string): Promise<boolean>;
  destroyAllMiniPrograms(): Promise<void>;
  installMiniProgram(appId: string, packagePath: string): Promise<string>;
  uninstallMiniProgram(appId: string, clearUserData: boolean): Promise<void>;
  getAppVersionInfo(appId: string): Promise<string | null>;
}
