# Preview transport (Android and iOS / Expo 51)

This local Expo module is discovered from the app's default `modules` directory by
Expo Modules Autolinking 1.11.3. It registers the same `PreviewTransport` interface
on Android and iOS. Android's Gradle integration follows Expo 51's
`ExpoModulesCorePlugin.gradle`, uses the
host Kotlin plugin/version and React Native dependency, and targets compile SDK
34 / target SDK 34 / minimum SDK 26 / JVM 17. No new architecture is required.

## Transport boundary

- JavaScript resolves the module only when a transfer/file operation begins.
  Expo Go, native builds missing the module, and unsupported platforms return `native-unavailable`
  transfer error, rather than failing during app import or using an unsafe fallback.
- Requests and files are registered native-generated UUIDs. File APIs never take
  paths or URLs. Files are created exclusively in this module's private cache
  subdirectory, cannot overwrite an existing file, and can only be opened once.
- The native URL validator only accepts canonical RFC1918 IPv4, explicit ports
  1024-65535, and `/v1/<64 lowercase hex characters>/package.zip`. Credentials,
  hostname resolution, arbitrary paths, queries and fragments are not accepted.
- On Android, `PreviewTransport` reads a `HttpURLConnection` with redirects and caching
  disabled. `PreviewHttpConnection` implements that connection with RN 0.74.5's
  already-exported OkHttp dependency (the API 34 SDK policy selects 4.12.0),
  isolated from all application clients. This is
  deliberate: Android's platform `HttpURLConnection` can automatically retry a
  401 using the process-wide `java.net.Authenticator`, and Android API 34 does not
  provide `Authenticator.getDefault()` or a public per-connection override.
  The private client disables redirects, cookies, origin/proxy authentication,
  proxies, retries and caches without changing any global networking hooks.
- Response validation requires 200, `application/zip`, one positive Content-Length
  no larger than 144 MiB, and absent/identity Content-Encoding. Transfer-Encoding
  and duplicate safety headers are rejected. Reads also enforce the declared
  length and hard maximum before returning any excess bytes.
- Reads/writes carry at most 64 KiB per bridge chunk. Base64 is only the bounded
  legacy-bridge encoding, not a whole-file representation. JS keeps incrementally
  hashing the original bytes with `@noble/hashes`; `companion-transfer.ts` still
  checks ticket length, SHA-256, expiry, foreground state and SDK metadata.
- An Android request has one in-flight read, 15-second connect/read timeouts, and a native
  120-second deadline. Cancel, background and destruction terminate requests and
  disconnect/close their streams, using separate cancellation workers so blocked
  reads cannot prevent cancellation. Backgrounding does not delete a verified ZIP
  while an uncancellable SDK installation is using it.
- All bridge errors contain fixed codes/messages and omit original causes/URLs.

## iOS transport

`ios/PreviewTransportModule.swift` uses the installed Expo 51
`expo-modules-core` 1.12.26 `Module`, synchronous `Function`, promise-based
`AsyncFunction` and application lifecycle APIs. The local development pod is
`ios/PreviewTransport.podspec` (iOS 13.4+, Swift 5.4 language mode, static framework,
`ExpoModulesCore` dependency); its source list deliberately excludes the standalone
Foundation checks. No Expo 58 fetch/file APIs or Swift concurrency runtime are used.

- Each module owns an ephemeral `URLSession`, with no cookie, credential or cache
  storage, explicit proxy/PAC disabling and no global networking changes. Both
  task/session authentication challenges and HTTP redirects are rejected. The
  response URL must exactly equal the validated source URL. The response status,
  ZIP type, length, identity encoding and absence of Transfer-Encoding are checked
  before resolving `openRequest`; comma-folded safety headers are invalid too.
- Delegate data is written to a private spool file rather than accumulated into
  a package-sized `Data` or base64 string. A pull either reads at most 64 KiB from
  that file or retains a single completion until more bytes arrive. It never
  waits for network data on the main thread or blocks the serial state/IO queue.
  All promise completions are removed from state before settlement. Header,
  cancellation, timeout and completion races therefore cannot settle them twice.
- There are at most four live requests/files combined. Spools and output ZIPs
  have a hard 144 MiB bound each. Output handles accept canonical base64 encoding
  of at most 64 KiB per write, are openable once, and never accept a JS path.
  Files are exclusively created with `O_EXCL | O_NOFOLLOW`, mode 0600, beneath
  an instance-owned mode-0700 cache directory. No SDK install directory is touched.
- Every request has a monotonic 120-second deadline starting at `createRequest`,
  including time waiting for JS to drain the spool. An additional 15-second idle
  limit covers connection/headers and gaps between received data. Timers are
  backed by checks before IO/delivery. Cancellation, background, EOF, failure and
  destruction close/remove the spool. An abandoned completed spool is removed by
  the deadline. Background does not delete a ZIP possibly in use by the existing
  uncancellable RN SDK installer; normal JS cleanup/destruction owns those ZIPs.
- JS still validates ticket byte count, expiry, SHA-256 and SDK metadata before
  calling the existing real `react-native-dimina` bridge. This module does not
  implement or mock SDK installation, change global `fetch`/ATS, or bypass local
  network permissions. A native iOS build must actually include the pod; otherwise
  the lazy resolver reports `native-unavailable`, with no unsafe fallback.

## Focused checks

- Root Node tests: `tests/companion-transfer.test.ts` (unchanged) and
  `tests/native-preview-transport.test.ts`.
- `tests/PreviewTransportChecks.kt` is a dependency-free JVM entry point compiled
  together with `android/src/main/java/expo/modules/previewer/PreviewTransport.kt`.
  It checks URL/header restrictions, bounded streaming, private-file operations,
  length mismatches, pending-read cancellation/concurrency, the exact 120-second
  deadline and permanent background cancellation. It uses injected connections;
  it is not an Android device/network integration test.
- The transport core can also be compiled against the installed API 34
  `android.jar` using Kotlin's `-no-jdk` option. The module wrapper and private
  OkHttp connection additionally require the host Expo/RN Android classpath.
- `ios/Tests/PreviewTransportChecks.swift` compiles with the core against macOS
  Foundation on Swift 5.5.2. An injected `URLProtocol` checks URL/response
  restrictions, exact streamed bytes, bounded chunks, file ownership/resource
  limits, redirect rejection, length failures, pending-read concurrency,
  cancellation/background, deadlines/idle timeouts, and spool cleanup. This is
  not a real LAN, ATS, Expo bridge, iOS application or SDK installation test.

Run the Foundation checks from the workspace root:

```sh
swiftc -o /tmp/dimina-preview-transport-checks \
  apps/preview-companion/modules/preview-transport/ios/PreviewTransport.swift \
  apps/preview-companion/modules/preview-transport/ios/Tests/PreviewTransportChecks.swift
/tmp/dimina-preview-transport-checks
swiftc -frontend -parse apps/preview-companion/modules/preview-transport/ios/PreviewTransportModule.swift
ruby -c apps/preview-companion/modules/preview-transport/ios/PreviewTransport.podspec
```

Apple autolinking can be inspected without creating an iOS app or invoking Xcode:

```sh
cd apps/preview-companion
node node_modules/expo-modules-autolinking/bin/expo-modules-autolinking resolve --platform apple --json
```

These focused checks do not establish APK build success or real-device SDK
installation/launch success. Those need the host application's actual Gradle
build and device validation. The local Xcode 13 toolchain is insufficient for the
host's iOS SDK requirements; no Xcode build, simulator/device run or native iOS
transfer/installation success is claimed here.
