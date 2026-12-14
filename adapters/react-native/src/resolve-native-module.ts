import type { NativeDiminaModule } from './native-contract';

interface ModuleRegistry {
  get(moduleName: string): unknown;
}

export function resolveNativeModule(
  registry: ModuleRegistry | undefined,
  legacyModules: { Dimina?: NativeDiminaModule },
): NativeDiminaModule {
  const nativeModule = registry && typeof registry.get === 'function'
    ? registry.get('Dimina')
    : null;
  const resolvedModule = nativeModule || legacyModules.Dimina;
  if (!resolvedModule) {
    throw new Error(
      'Dimina native module is not linked. Install the native SDK and adapter, '
      + 'run pod install on iOS, then rebuild the app. Expo Go is not supported.',
    );
  }
  return resolvedModule as NativeDiminaModule;
}
