module.exports = {
  dependency: {
    platforms: {
      android: {
        sourceDir: './android',
        packageImportPath: 'import com.diminasuperapp.reactnative.DiminaPackage;',
        packageInstance: 'new DiminaPackage()',
      },
      ios: {
        podspecPath: './DiminaReactNative.podspec',
      },
    },
  },
};
