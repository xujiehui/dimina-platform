async function prepareSdk(options = {}) {
  if (options.platform === 'android') {
    return require('./prepare-android-sdk.cjs').prepareAndroidSdk({ ...options, navigationStyle: 'wechat' });
  }
  if (options.platform === 'ios') return require('./prepare-ios-sdk.cjs').prepareIosSdk(options);
  throw new Error('Specify platform: android or ios.');
}

module.exports = { prepareSdk };

if (require.main === module) {
  const argumentsList = process.argv.slice(2);
  if (argumentsList.length === 1 && ['--help', '-h'].includes(argumentsList[0])) {
    console.log('Usage: node scripts/prepare-sdk.cjs --platform android|ios --source <absolute-pinned-sdk> --output-root <absolute-directory>');
  } else {
    const options = {};
    const flags = { '--platform': 'platform', '--source': 'sourcePath', '--output-root': 'destinationRoot' };
    try {
      for (let index = 0; index < argumentsList.length; index += 2) {
        const option = flags[argumentsList[index]];
        if (!option || options[option] || !argumentsList[index + 1] || argumentsList[index + 1].startsWith('--')) {
          throw new Error('Invalid or duplicate preparation option. Use --help.');
        }
        options[option] = argumentsList[index + 1];
      }
      prepareSdk(options).then(result => console.log(JSON.stringify(result, null, 2)))
        .catch(error => { console.error(error.message); process.exitCode = 1; });
    } catch (error) { console.error(error.message); process.exitCode = 1; }
  }
}
