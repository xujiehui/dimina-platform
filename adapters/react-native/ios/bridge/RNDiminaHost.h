#import <Foundation/Foundation.h>
#import <UIKit/UIKit.h>

NS_ASSUME_NONNULL_BEGIN

typedef void (^RNDiminaCompletion)(id _Nullable result, NSError *_Nullable error);

// Implemented in the app target so that the official SwiftPM product does not
// have to be linked into the CocoaPods-generated bridge target.
@protocol RNDiminaHost <NSObject>
- (void)initializeWithOptions:(NSDictionary *)options completion:(RNDiminaCompletion)completion;
- (void)openMiniProgramWithOptions:(NSDictionary *)options
                       presenter:(UIViewController *)presenter
                      completion:(RNDiminaCompletion)completion;
- (void)hideMiniProgram:(NSString *)appId completion:(RNDiminaCompletion)completion;
- (void)closeMiniProgram:(NSString *)appId completion:(RNDiminaCompletion)completion;
- (void)destroyAllMiniProgramsWithCompletion:(RNDiminaCompletion)completion;
- (void)installMiniProgram:(NSString *)appId
              packagePath:(NSString *)packagePath
               completion:(RNDiminaCompletion)completion;
- (void)uninstallMiniProgram:(NSString *)appId
              clearUserData:(BOOL)clearUserData
                completion:(RNDiminaCompletion)completion;
- (void)getAppVersionInfo:(NSString *)appId completion:(RNDiminaCompletion)completion;
@end

@interface RNDiminaHostRegistry : NSObject
// Register once on the main thread before creating the React Native runtime.
+ (void)registerHost:(id<RNDiminaHost>)host;
+ (nullable id<RNDiminaHost>)host;
@end

NS_ASSUME_NONNULL_END
