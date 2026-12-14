import { NativeModules, TurboModuleRegistry } from 'react-native';
import { resolveNativeModule } from './resolve-native-module';

export default resolveNativeModule(TurboModuleRegistry, NativeModules);
