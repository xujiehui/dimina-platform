import type { TurboModule } from 'react-native';
import { TurboModuleRegistry } from 'react-native';

export type InitializationOptions = {
  debugMode: boolean;
  showCapsule: boolean;
  showLaunchLoading: boolean;
  apiNamespaces: ReadonlyArray<string>;
};

export type NativeMiniProgramOptions = {
  appId: string;
  name: string;
  path: string;
  versionCode: number;
  versionName: string;
  updateManifestUrl: string;
  scene: number;
};

export interface Spec extends TurboModule {
  initialize(options: InitializationOptions): Promise<void>;
  openMiniProgram(options: NativeMiniProgramOptions): Promise<boolean>;
  hideMiniProgram(appId: string): Promise<boolean>;
  closeMiniProgram(appId: string): Promise<boolean>;
  destroyAllMiniPrograms(): Promise<void>;
  installMiniProgram(appId: string, packagePath: string): Promise<string>;
  uninstallMiniProgram(appId: string, clearUserData: boolean): Promise<void>;
  getAppVersionInfo(appId: string): Promise<string | null>;
}

export default TurboModuleRegistry.getEnforcing<Spec>('Dimina');
