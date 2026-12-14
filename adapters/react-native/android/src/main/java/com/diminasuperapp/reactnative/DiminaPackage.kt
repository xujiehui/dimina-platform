package com.diminasuperapp.reactnative

import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.module.model.ReactModuleInfo
import com.facebook.react.module.model.ReactModuleInfoProvider
import com.facebook.react.turbomodule.core.interfaces.TurboModule

class DiminaPackage : DiminaPackageBase() {
    override fun getModule(name: String, reactContext: ReactApplicationContext): NativeModule? =
        if (name == DiminaModule.NAME) DiminaModule(reactContext) else null

    override fun getReactModuleInfoProvider() = ReactModuleInfoProvider {
        mapOf(
            DiminaModule.NAME to ReactModuleInfo(
                DiminaModule.NAME,
                DiminaModule::class.java.name,
                false,
                false,
                false,
                false,
                TurboModule::class.java.isAssignableFrom(DiminaModule::class.java),
            ),
        )
    }
}
