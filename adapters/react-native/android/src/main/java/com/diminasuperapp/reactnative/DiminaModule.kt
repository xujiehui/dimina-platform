package com.diminasuperapp.reactnative

import com.didi.dimina.Dimina
import com.didi.dimina.bean.MiniProgram
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.module.annotations.ReactModule
import java.io.File
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

@ReactModule(name = DiminaModule.NAME)
class DiminaModule(reactContext: ReactApplicationContext) : NativeDiminaSpec(reactContext) {
    companion object {
        const val NAME = "Dimina"
        // SDK configuration is process-wide and survives React Native reloads.
        private var initializationOptions: Map<String, Any?>? = null
    }

    private class BridgeFailure(val code: String, message: String) : IllegalStateException(message)

    private val invalidated = AtomicBoolean(false)
    private val queryExecutor = Executors.newSingleThreadExecutor()

    override fun getName(): String = NAME

    @ReactMethod
    override fun initialize(options: ReadableMap, promise: Promise) {
        onMainThread(promise) {
            val requestedOptions = options.toHashMap()
            val previousOptions = initializationOptions
            if (previousOptions != null) {
                if (previousOptions != requestedOptions) {
                    throw BridgeFailure("E_ALREADY_INITIALIZED", "Dimina configuration cannot change after initialization")
                }
                resolve(promise, null)
                return@onMainThread
            }
            if (runCatching { Dimina.getInstance() }.isSuccess) {
                throw BridgeFailure("E_ALREADY_INITIALIZED", "Dimina was initialized outside this adapter")
            }
            val configuration = Dimina.DiminaConfig.Builder()
                .setDebugMode(options.getBoolean("debugMode"))
                .setShowCapsule(options.getBoolean("showCapsule"))
                .setShowLaunchLoading(options.getBoolean("showLaunchLoading"))
            val namespaces = options.getArray("apiNamespaces")
            if (namespaces != null) {
                for (namespaceIndex in 0 until namespaces.size()) {
                    val namespace = namespaces.getString(namespaceIndex)
                    require(!namespace.isNullOrBlank()) { "apiNamespaces must contain non-empty strings" }
                    configuration.addApiNamespace(namespace)
                }
            }
            Dimina.init(reactApplicationContext.applicationContext, configuration.build())
            initializationOptions = requestedOptions
            resolve(promise, null)
        }
    }

    @ReactMethod
    override fun openMiniProgram(options: ReadableMap, promise: Promise) {
        withSdk(promise) { sdk ->
            val activity = reactApplicationContext.currentActivity
            if (activity == null || activity.isFinishing || activity.isDestroyed) {
                throw BridgeFailure("E_NO_ACTIVITY", "No active React Native Activity is available")
            }
            val appId = requireAppId(options.getString("appId") ?: "")
            val miniProgram = MiniProgram(
                appId = appId,
                name = options.getString("name") ?: appId,
                path = options.getString("path")?.ifEmpty { null },
                versionCode = options.getInt("versionCode"),
                versionName = options.getString("versionName") ?: "",
                updateManifestUrl = options.getString("updateManifestUrl") ?: "",
                scene = options.getInt("scene"),
            )
            sdk.startMiniProgram(activity, miniProgram)
            // The official Android entry point has no asynchronous launch callback.
            resolve(promise, true)
        }
    }

    @ReactMethod
    override fun hideMiniProgram(appId: String, promise: Promise) {
        withSdk(promise) { sdk -> resolve(promise, sdk.hideMiniProgram(requireAppId(appId))) }
    }

    @ReactMethod
    override fun closeMiniProgram(appId: String, promise: Promise) {
        withSdk(promise) { sdk -> resolve(promise, sdk.closeMiniProgram(requireAppId(appId))) }
    }

    @ReactMethod
    override fun destroyAllMiniPrograms(promise: Promise) {
        withSdk(promise) { sdk ->
            sdk.destroyAllMiniPrograms()
            resolve(promise, null)
        }
    }

    @ReactMethod
    override fun installMiniProgram(appId: String, packagePath: String, promise: Promise) {
        withSdk(promise) { sdk ->
            requireAppId(appId)
            require(File(packagePath).isAbsolute && !packagePath.contains('\u0000')) {
                "packagePath must be an absolute local file path"
            }
            sdk.installMiniProgram(appId, packagePath) { result ->
                result.fold(
                    onSuccess = { metadata -> resolve(promise, metadata.toString()) },
                    onFailure = { error -> reject(promise, "E_INSTALL_FAILED", error) },
                )
            }
        }
    }

    @ReactMethod
    override fun uninstallMiniProgram(appId: String, clearUserData: Boolean, promise: Promise) {
        withSdk(promise) { sdk ->
            sdk.uninstallMiniProgram(requireAppId(appId), clearUserData) { result ->
                result.fold(
                    onSuccess = { resolve(promise, null) },
                    onFailure = { error -> reject(promise, "E_UNINSTALL_FAILED", error) },
                )
            }
        }
    }

    @ReactMethod
    override fun getAppVersionInfo(appId: String, promise: Promise) {
        withSdk(promise) { sdk ->
            requireAppId(appId)
            queryExecutor.execute {
                try {
                    resolve(promise, sdk.getAppVersionInfo(appId)?.toString())
                } catch (error: Exception) {
                    reject(promise, "E_QUERY_FAILED", error)
                }
            }
        }
    }

    private fun requireAppId(appId: String): String {
        require(appId.matches(Regex("[A-Za-z0-9_-]+"))) { "Invalid appId" }
        return appId
    }

    private fun withSdk(promise: Promise, operation: (Dimina) -> Unit) {
        onMainThread(promise) {
            if (initializationOptions == null) {
                throw BridgeFailure("E_NOT_INITIALIZED", "Call Dimina.initialize() first")
            }
            operation(Dimina.getInstance())
        }
    }

    private fun onMainThread(promise: Promise, operation: () -> Unit) {
        UiThreadUtil.runOnUiThread {
            if (!invalidated.get()) {
                try {
                    operation()
                } catch (error: Exception) {
                    val code = (error as? BridgeFailure)?.code ?: "E_DIMINA"
                    reject(promise, code, error)
                }
            }
        }
    }

    private fun resolve(promise: Promise, value: Any?) {
        if (!invalidated.get()) promise.resolve(value)
    }

    private fun reject(promise: Promise, code: String, error: Throwable) {
        if (!invalidated.get()) promise.reject(code, error.message, error)
    }

    override fun invalidate() {
        invalidated.set(true)
        queryExecutor.shutdown()
        // A React runtime reload must not close containers owned by the native host.
        super.invalidate()
    }
}
