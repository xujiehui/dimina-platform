// Internal preview host only; never reuse its LAN HTTP policy in a production host.
module.exports = ({ config }) => {
  const target = process.env.DIMINA_PREVIEW_TARGET || 'all';
  if (!['all', 'android', 'ios'].includes(target)) {
    throw new Error('DIMINA_PREVIEW_TARGET must be all, android, or ios.');
  }
  return {
    ...config,
    name: 'Dimina Preview',
    slug: 'dimina-preview-companion',
    version: '0.1.0',
    orientation: 'portrait',
    splash: { backgroundColor: '#ffffff' },
    platforms: target === 'all' ? ['ios', 'android'] : [target],
    ios: {
      bundleIdentifier: 'dev.dimina.preview',
      supportsTablet: true,
      infoPlist: {
        NSLocalNetworkUsageDescription: '\u8fde\u63a5\u540c\u4e00\u5c40\u57df\u7f51\u7684 Dimina Studio\uff0c\u4e0b\u8f7d\u4f60\u786e\u8ba4\u7684\u771f\u673a\u9884\u89c8\u6d4b\u8bd5\u5305\u3002',
        NSAppTransportSecurity: { NSAllowsLocalNetworking: true },
      },
    },
    android: {
      package: 'dev.dimina.preview',
      // The scanner does not record audio; SDK business permissions need separate review.
      blockedPermissions: ['android.permission.RECORD_AUDIO'],
    },
    plugins: [
      ['expo-camera', {
        cameraPermission: '\u626b\u63cf Dimina Studio \u663e\u793a\u7684\u771f\u673a\u9884\u89c8\u4e8c\u7ef4\u7801\u3002',
        microphonePermission: false,
        recordAudioAndroid: false,
        barcodeScannerEnabled: true,
      }],
      ['expo-build-properties', {
        android: {
          minSdkVersion: 26,
          compileSdkVersion: 34,
          targetSdkVersion: 34,
          buildToolsVersion: '34.0.0',
          newArchEnabled: false,
          kotlinVersion: '2.0.21',
          usesCleartextTraffic: true,
          networkInspector: false,
        },
        ios: { deploymentTarget: '16.4' },
      }],
      ['dimina-wechat-navigation', {
        ios: target === 'android' ? false : { sdkPath: process.env.DIMINA_IOS_SDK_PATH || 'vendor/dimina' },
        // The optional enhancement owns styling; the original RN/Expo packages stay unchanged.
        android: target === 'ios' ? false : {
          sdkPath: 'vendor/dimina-api34-base', kotlinVersion: '2.0.21',
        },
      }],
      ...(target === 'ios' ? [] : ['./plugins/with-api34']),
    ],
  };
};
