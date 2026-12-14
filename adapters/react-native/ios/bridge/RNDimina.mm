#import "RNDimina.h"
#import "RNDiminaHost.h"
#import <React/RCTUtils.h>
#include <atomic>
#include <memory>

@implementation RNDimina {
  std::atomic_bool _invalidated;
}

RCT_EXPORT_MODULE(Dimina)

- (instancetype)init
{
  self = [super init];
  if (self) _invalidated.store(false);
  return self;
}

+ (BOOL)requiresMainQueueSetup
{
  return NO;
}

- (void)perform:(void (^)(id<RNDiminaHost>, RNDiminaCompletion))operation
       resolve:(RCTPromiseResolveBlock)resolve
        reject:(RCTPromiseRejectBlock)reject
{
  __weak RNDimina *weakSelf = self;
  dispatch_async(dispatch_get_main_queue(), ^{
    RNDimina *module = weakSelf;
    if (module == nil || module->_invalidated.load()) return;
    id<RNDiminaHost> host = [RNDiminaHostRegistry host];
    if (host == nil) {
      reject(@"E_NO_HOST", @"Register DiminaHostAdapter in the iOS app target before starting React Native", nil);
      return;
    }
    // Some SDK operations complete asynchronously after the React runtime reloads.
    auto completed = std::make_shared<std::atomic_bool>(false);
    operation(host, ^(id result, NSError *error) {
      RNDimina *currentModule = weakSelf;
      if (currentModule == nil || currentModule->_invalidated.load() || completed->exchange(true)) return;
      if (error != nil) {
        NSString *code = error.userInfo[@"code"];
        reject([code isKindOfClass:NSString.class] ? code : @"E_DIMINA", error.localizedDescription, error);
      } else {
        resolve(result);
      }
    });
  });
}

#if defined(RCT_NEW_ARCH_ENABLED) && RCT_NEW_ARCH_ENABLED
- (void)initialize:(JS::NativeDimina::InitializationOptions &)options
           resolve:(RCTPromiseResolveBlock)resolve
            reject:(RCTPromiseRejectBlock)reject
{
  NSMutableArray<NSString *> *namespaces = [NSMutableArray new];
  for (NSString *namespaceName : options.apiNamespaces()) {
    [namespaces addObject:namespaceName];
  }
  NSDictionary *arguments = @{
    @"debugMode": @(options.debugMode()),
    @"showCapsule": @(options.showCapsule()),
    @"showLaunchLoading": @(options.showLaunchLoading()),
    @"apiNamespaces": namespaces,
  };
#else
RCT_REMAP_METHOD(initialize,
                 initialize:(NSDictionary *)options
                 resolve:(RCTPromiseResolveBlock)resolve
                 reject:(RCTPromiseRejectBlock)reject)
{
  NSDictionary *arguments = [options copy];
#endif
  [self perform:^(id<RNDiminaHost> host, RNDiminaCompletion completion) {
    [host initializeWithOptions:arguments completion:completion];
  } resolve:resolve reject:reject];
}

#if defined(RCT_NEW_ARCH_ENABLED) && RCT_NEW_ARCH_ENABLED
- (void)openMiniProgram:(JS::NativeDimina::NativeMiniProgramOptions &)options
                resolve:(RCTPromiseResolveBlock)resolve
                 reject:(RCTPromiseRejectBlock)reject
{
  // Codegen's C++ views are call-scoped; copy before dispatching to the main queue.
  NSDictionary *arguments = @{
    @"appId": options.appId(),
    @"name": options.name(),
    @"path": options.path(),
    @"versionCode": @(options.versionCode()),
    @"versionName": options.versionName(),
    @"updateManifestUrl": options.updateManifestUrl(),
    @"scene": @(options.scene()),
  };
#else
RCT_REMAP_METHOD(openMiniProgram,
                 openMiniProgram:(NSDictionary *)options
                 resolve:(RCTPromiseResolveBlock)resolve
                 reject:(RCTPromiseRejectBlock)reject)
{
  NSDictionary *arguments = [options copy];
#endif
  [self perform:^(id<RNDiminaHost> host, RNDiminaCompletion completion) {
    UIViewController *presenter = RCTPresentedViewController();
    if (presenter == nil || presenter.viewIfLoaded.window == nil) {
      completion(nil, [NSError errorWithDomain:@"DiminaReactNative" code:1 userInfo:@{
        @"code": @"E_NO_PRESENTER",
        NSLocalizedDescriptionKey: @"No visible React Native view controller is available",
      }]);
      return;
    }
    [host openMiniProgramWithOptions:arguments presenter:presenter completion:completion];
  } resolve:resolve reject:reject];
}

RCT_REMAP_METHOD(hideMiniProgram,
                 hideMiniProgram:(NSString *)appId
                 resolve:(RCTPromiseResolveBlock)resolve
                 reject:(RCTPromiseRejectBlock)reject)
{
  [self perform:^(id<RNDiminaHost> host, RNDiminaCompletion completion) {
    [host hideMiniProgram:appId completion:completion];
  } resolve:resolve reject:reject];
}

RCT_REMAP_METHOD(closeMiniProgram,
                 closeMiniProgram:(NSString *)appId
                 resolve:(RCTPromiseResolveBlock)resolve
                 reject:(RCTPromiseRejectBlock)reject)
{
  [self perform:^(id<RNDiminaHost> host, RNDiminaCompletion completion) {
    [host closeMiniProgram:appId completion:completion];
  } resolve:resolve reject:reject];
}

RCT_REMAP_METHOD(destroyAllMiniPrograms,
                 destroyAllMiniPrograms:(RCTPromiseResolveBlock)resolve
                 reject:(RCTPromiseRejectBlock)reject)
{
  [self perform:^(id<RNDiminaHost> host, RNDiminaCompletion completion) {
    [host destroyAllMiniProgramsWithCompletion:completion];
  } resolve:resolve reject:reject];
}

RCT_REMAP_METHOD(installMiniProgram,
                 installMiniProgram:(NSString *)appId
                 packagePath:(NSString *)packagePath
                 resolve:(RCTPromiseResolveBlock)resolve
                 reject:(RCTPromiseRejectBlock)reject)
{
  [self perform:^(id<RNDiminaHost> host, RNDiminaCompletion completion) {
    [host installMiniProgram:appId packagePath:packagePath completion:completion];
  } resolve:resolve reject:reject];
}

RCT_REMAP_METHOD(uninstallMiniProgram,
                 uninstallMiniProgram:(NSString *)appId
                 clearUserData:(BOOL)clearUserData
                 resolve:(RCTPromiseResolveBlock)resolve
                 reject:(RCTPromiseRejectBlock)reject)
{
  [self perform:^(id<RNDiminaHost> host, RNDiminaCompletion completion) {
    [host uninstallMiniProgram:appId clearUserData:clearUserData completion:completion];
  } resolve:resolve reject:reject];
}

RCT_REMAP_METHOD(getAppVersionInfo,
                 getAppVersionInfo:(NSString *)appId
                 resolve:(RCTPromiseResolveBlock)resolve
                 reject:(RCTPromiseRejectBlock)reject)
{
  [self perform:^(id<RNDiminaHost> host, RNDiminaCompletion completion) {
    [host getAppVersionInfo:appId completion:^(id result, NSError *error) {
      // TurboModule converts nil to undefined; a missing package must be JS null.
      completion(result ?: [NSNull null], error);
    }];
  } resolve:resolve reject:reject];
}

#if defined(RCT_NEW_ARCH_ENABLED) && RCT_NEW_ARCH_ENABLED
- (std::shared_ptr<facebook::react::TurboModule>)getTurboModule:
    (const facebook::react::ObjCTurboModule::InitParams &)params
{
  return std::make_shared<facebook::react::NativeDiminaSpecJSI>(params);
}
#endif

- (void)invalidate
{
  _invalidated.store(true);
}

@end
