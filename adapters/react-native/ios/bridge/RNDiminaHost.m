#import "RNDiminaHost.h"

static id<RNDiminaHost> registeredDiminaHost;

@implementation RNDiminaHostRegistry

+ (void)registerHost:(id<RNDiminaHost>)host
{
  NSAssert([NSThread isMainThread], @"Register the Dimina host on the main thread");
  if (registeredDiminaHost != nil && registeredDiminaHost != host) {
    [NSException raise:NSInvalidArgumentException format:@"The Dimina host is already registered"];
  }
  registeredDiminaHost = host;
}

+ (id<RNDiminaHost>)host
{
  NSAssert([NSThread isMainThread], @"Read the Dimina host on the main thread");
  return registeredDiminaHost;
}

@end
