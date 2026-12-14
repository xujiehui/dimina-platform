import NativeDimina from './native-module';
import { createDiminaClient } from './client';

export type {
  AppVersionInfo,
  InitializeOptions,
  JsonValue,
  OpenMiniProgramOptions,
} from './client';

export const Dimina = createDiminaClient(NativeDimina);
export default Dimina;
