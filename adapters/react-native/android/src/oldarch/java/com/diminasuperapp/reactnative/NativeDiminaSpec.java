package com.diminasuperapp.reactnative;

import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReadableMap;

// Matches the generated contract without loading Codegen or TurboModule classes
// into a legacy host. All operations remain in the shared DiminaModule.
public abstract class NativeDiminaSpec extends ReactContextBaseJavaModule {
  public static final String NAME = "Dimina";

  protected NativeDiminaSpec(ReactApplicationContext reactContext) {
    super(reactContext);
  }

  @Override
  public String getName() {
    return NAME;
  }

  public abstract void initialize(ReadableMap options, Promise promise);
  public abstract void openMiniProgram(ReadableMap options, Promise promise);
  public abstract void hideMiniProgram(String appId, Promise promise);
  public abstract void closeMiniProgram(String appId, Promise promise);
  public abstract void destroyAllMiniPrograms(Promise promise);
  public abstract void installMiniProgram(String appId, String packagePath, Promise promise);
  public abstract void uninstallMiniProgram(String appId, boolean clearUserData, Promise promise);
  public abstract void getAppVersionInfo(String appId, Promise promise);

  // RN 0.60 predates invalidate(). Defining it without @Override also permits
  // newer legacy hosts to call the same cleanup implementation.
  public void invalidate() {}

  @Override
  public void onCatalystInstanceDestroy() {
    invalidate();
  }
}
