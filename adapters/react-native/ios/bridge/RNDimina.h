#import <React/RCTBridgeModule.h>
#import <React/RCTInvalidating.h>

#if defined(RCT_NEW_ARCH_ENABLED) && RCT_NEW_ARCH_ENABLED
#import <DiminaSpec/DiminaSpec.h>

@interface RNDimina : NSObject <NativeDiminaSpec, RCTInvalidating>
#else
@interface RNDimina : NSObject <RCTBridgeModule, RCTInvalidating>
#endif
@end
