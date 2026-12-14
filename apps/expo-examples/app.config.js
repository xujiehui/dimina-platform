module.exports = ({ config }) => {
  const target = process.env.DIMINA_EXAMPLES_TARGET || 'all';
  if (!['all', 'android', 'ios'].includes(target)) throw new Error('DIMINA_EXAMPLES_TARGET must be all, android, or ios.');
  return {
    ...config,
    name: 'Dimina 示例',
    slug: 'dimina-expo-examples',
    version: '0.1.0',
    orientation: 'portrait',
    userInterfaceStyle: 'automatic',
    splash: { backgroundColor: '#f4f6fb' },
    platforms: target === 'all' ? ['ios', 'android'] : [target],
    ios: { bundleIdentifier: 'dev.dimina.examples', supportsTablet: true },
    android: { package: 'dev.dimina.examples' },
    plugins: [
      ['expo-build-properties', {
        android: {
          minSdkVersion: 26, compileSdkVersion: 34, targetSdkVersion: 34,
          buildToolsVersion: '34.0.0', kotlinVersion: '2.0.21',
          newArchEnabled: false, usesCleartextTraffic: false, networkInspector: false,
        },
        ios: { deploymentTarget: '16.4' },
      }],
      ['dimina-wechat-navigation', {
        ios: target === 'android' ? false : { sdkPath: process.env.DIMINA_IOS_SDK_PATH || 'vendor/dimina' },
        android: target === 'ios' ? false : {
          sdkPath: 'vendor/dimina-api34-base', kotlinVersion: '2.0.21',
        },
      }],
      ...(target === 'ios' ? [] : ['../preview-companion/plugins/with-api34']),
      './plugins/with-mini-programs',
    ],
  };
};
