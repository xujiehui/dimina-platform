import CoreFoundation
import Dimina
import DiminaReactNative
import UIKit

/// Compile in the application target, with the official Dimina SwiftPM product.
@MainActor
@objc public final class DiminaHostAdapter: NSObject, RNDiminaHost {
    private struct InitializationConfiguration: Equatable {
        let debugMode: Bool
        let showCapsule: Bool
        let showLaunchLoading: Bool
        let apiNamespaces: [String]
    }

    private final class NavigationSession {
        let appConfiguration: DMPObjCAppConfig
        let navigationController: UINavigationController
        weak var runtime: DMPApp?

        init(
            appConfiguration: DMPObjCAppConfig,
            navigationController: UINavigationController,
            runtime: DMPApp
        ) {
            self.appConfiguration = appConfiguration
            self.navigationController = navigationController
            self.runtime = runtime
        }

        var hasRunningRuntime: Bool {
            runtime?.getService() != nil
                && runtime?.getNavigator()?.getTopPageRecord() != nil
        }
    }

    private var initializationConfiguration: InitializationConfiguration?
    private var navigationSessions: [String: NavigationSession] = [:]
    private var isOperationInProgress = false

    public override init() {
        super.init()
    }

    @objc(initializeWithOptions:completion:)
    public func initialize(
        withOptions options: [AnyHashable: Any],
        completion: @escaping RNDiminaCompletion
    ) {
        performOperation(
            requiresInitialization: false,
            requiresExclusiveAccess: false,
            errorCode: "E_INITIALIZE",
            completion: completion
        ) {
            guard let apiNamespaces = options["apiNamespaces"] as? [String],
                  apiNamespaces.allSatisfy({ !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) else {
                throw Self.makeError("E_INVALID_ARGUMENT", "apiNamespaces must contain non-empty strings")
            }
            let configuration = InitializationConfiguration(
                debugMode: try Self.requireBoolean(options, key: "debugMode"),
                showCapsule: try Self.requireBoolean(options, key: "showCapsule"),
                showLaunchLoading: try Self.requireBoolean(options, key: "showLaunchLoading"),
                apiNamespaces: apiNamespaces
            )
            if let initializedConfiguration = self.initializationConfiguration {
                guard initializedConfiguration == configuration else {
                    throw Self.makeError("E_ALREADY_INITIALIZED", "Dimina was initialized with different options")
                }
                return nil
            }
            let manager = DMPObjCManager.shared
            manager.setup(apiNamespaces: configuration.apiNamespaces)
            manager.showCapsule = configuration.showCapsule
            manager.showLaunchLoading = configuration.showLaunchLoading
            self.initializationConfiguration = configuration
            return nil
        }
    }

    @objc(openMiniProgramWithOptions:presenter:completion:)
    public func openMiniProgram(
        withOptions options: [AnyHashable: Any],
        presenter: UIViewController,
        completion: @escaping RNDiminaCompletion
    ) {
        performOperation(errorCode: "E_OPEN", completion: completion) {
            return try await self.openMiniProgram(options: options, presenter: presenter)
        }
    }

    @objc(hideMiniProgram:completion:)
    public func hideMiniProgram(_ appId: String, completion: @escaping RNDiminaCompletion) {
        performOperation(errorCode: "E_HIDE", completion: completion) {
            try Self.validateAppId(appId)
            await self.releaseInactiveNavigationSessions()
            guard let session = self.navigationSessions[appId], session.hasRunningRuntime else {
                return false
            }
            try self.validateNavigationTransition(session.navigationController)
            let facade = DMPObjCManager.shared.app(config: session.appConfiguration)
            try await self.awaitSDKOperation { facade.hide(completion: $0) }
            return true
        }
    }

    @objc(closeMiniProgram:completion:)
    public func closeMiniProgram(_ appId: String, completion: @escaping RNDiminaCompletion) {
        performOperation(errorCode: "E_CLOSE", completion: completion) {
            try Self.validateAppId(appId)
            await self.releaseInactiveNavigationSessions()
            guard let session = self.navigationSessions[appId], session.hasRunningRuntime else {
                return false
            }
            try self.validateNavigationTransition(session.navigationController)
            let facade = DMPObjCManager.shared.app(config: session.appConfiguration)
            try await self.awaitSDKOperation { facade.close(completion: $0) }
            await self.dismissNavigationController(session.navigationController)
            self.navigationSessions.removeValue(forKey: appId)
            return true
        }
    }

    @objc(destroyAllMiniProgramsWithCompletion:)
    public func destroyAllMiniPrograms(completion: @escaping RNDiminaCompletion) {
        performOperation(errorCode: "E_DESTROY_ALL", completion: completion) {
            try await self.awaitSDKOperation {
                DMPObjCManager.shared.destroyAllMiniPrograms(completion: $0)
            }
            for session in Array(self.navigationSessions.values) {
                await self.dismissNavigationController(session.navigationController)
            }
            self.navigationSessions.removeAll()
            return nil
        }
    }

    @objc(installMiniProgram:packagePath:completion:)
    public func installMiniProgram(
        _ appId: String,
        packagePath: String,
        completion: @escaping RNDiminaCompletion
    ) {
        performOperation(errorCode: "E_INSTALL", completion: completion) {
            try Self.validateAppId(appId)
            guard packagePath.hasPrefix("/"), !packagePath.contains("\0") else {
                throw Self.makeError("E_INVALID_ARGUMENT", "packagePath must be an absolute local file path")
            }
            do {
                let metadata = try await DMPAppManager.sharedInstance().installMiniProgram(
                    appId: appId,
                    packagePath: packagePath
                )
                await self.releaseInactiveNavigationSessions()
                return try Self.serializeVersionInfo(metadata)
            } catch {
                await self.releaseInactiveNavigationSessions()
                throw error
            }
        }
    }

    @objc(uninstallMiniProgram:clearUserData:completion:)
    public func uninstallMiniProgram(
        _ appId: String,
        clearUserData: Bool,
        completion: @escaping RNDiminaCompletion
    ) {
        performOperation(errorCode: "E_UNINSTALL", completion: completion) {
            try Self.validateAppId(appId)
            do {
                try await DMPAppManager.sharedInstance().uninstallMiniProgram(
                    appId: appId,
                    clearUserData: clearUserData
                )
                await self.releaseInactiveNavigationSessions()
                return nil
            } catch {
                await self.releaseInactiveNavigationSessions()
                throw error
            }
        }
    }

    @objc(getAppVersionInfo:completion:)
    public func getAppVersionInfo(_ appId: String, completion: @escaping RNDiminaCompletion) {
        performOperation(errorCode: "E_GET_VERSION", completion: completion) {
            try Self.validateAppId(appId)
            return try await Task.detached(priority: .utility) {
                let metadata = try DMPAppManager.sharedInstance().getAppVersionInfo(appId: appId)
                return try Self.serializeVersionInfo(metadata)
            }.value
        }
    }

    private func openMiniProgram(
        options: [AnyHashable: Any],
        presenter: UIViewController
    ) async throws -> Bool {
        guard let configuration = initializationConfiguration else {
            throw Self.makeError("E_NOT_INITIALIZED", "Initialize Dimina before opening a mini program")
        }
        let appId = try Self.requireString(options, key: "appId")
        try Self.validateAppId(appId)
        let appName = try Self.requireString(options, key: "name")
        let path = try Self.requireString(options, key: "path")
        let updateManifestURL = try Self.requireString(options, key: "updateManifestUrl")
        // iOS loads authoritative version metadata from the installed package.
        _ = try Self.requireInteger(options, key: "versionCode")
        _ = try Self.requireString(options, key: "versionName")
        let scene = try Self.requireInteger(options, key: "scene")
        if !updateManifestURL.isEmpty {
            let components = URLComponents(string: updateManifestURL)
            guard components?.scheme == "https", components?.host?.isEmpty == false,
                  updateManifestURL.rangeOfCharacter(from: .whitespacesAndNewlines) == nil else {
                throw Self.makeError("E_INVALID_ARGUMENT", "updateManifestUrl must be an absolute HTTPS URL")
            }
        }

        await releaseInactiveNavigationSessions()
        let previousSession = navigationSessions[appId]
        for session in navigationSessions.values {
            try validateNavigationTransition(session.navigationController)
            if session.navigationController.presentingViewController != nil, session !== previousSession {
                throw Self.makeError("E_BUSY", "Hide or close the presented mini program before opening another")
            }
        }
        if previousSession?.navigationController.presentingViewController == nil {
            _ = try resolvePresenter(presenter)
        }

        let appConfiguration = DMPObjCAppConfig(appName: appName, appId: appId)
        appConfiguration.isDebugMode = configuration.debugMode
        appConfiguration.updateManifestUrl = updateManifestURL.isEmpty ? nil : updateManifestURL
        var nativeConfiguration = DMPAppConfig(appName: appName, appId: appId)
        nativeConfiguration.isDebugMode = configuration.debugMode
        nativeConfiguration.updateManifestUrl = appConfiguration.updateManifestUrl

        // existApp is internal in the official SDK. Track only a weak runtime
        // identity; never retain a facade after an operation or recreate on hide/close.
        let runtime = DMPAppManager.sharedInstance().appWithConfig(appConfig: nativeConfiguration)
        let session: NavigationSession
        if let previousSession = previousSession, previousSession.runtime === runtime {
            session = previousSession
        } else {
            guard runtime.getNavigator()?.navigationController == nil else {
                throw Self.makeError("E_NAVIGATION_IN_USE", "The mini program belongs to another navigation container")
            }
            let navigationController = UINavigationController()
            navigationController.modalPresentationStyle = .fullScreen
            session = NavigationSession(
                appConfiguration: appConfiguration,
                navigationController: navigationController,
                runtime: runtime
            )
            navigationSessions[appId] = session
        }
        let navigationController = session.navigationController
        let facade = DMPObjCManager.shared.app(config: appConfiguration)
        let hadRunningRuntime = session.hasRunningRuntime
        let wasPresented = navigationController.presentingViewController != nil
        if runtime.getNavigator()?.navigationController !== navigationController {
            facade.setup(navigationController: navigationController)
        }

        let launchConfiguration = DMPObjCLaunchConfig()
        let parsedPath = DMPUtil.queryPath(path: path)
        let entryPath = parsedPath["pagePath"] as? String ?? ""
        launchConfiguration.appEntryPath = entryPath.isEmpty ? nil : entryPath
        launchConfiguration.query = path.contains("?") ? parsedPath["query"] as? [String: Any] : nil
        launchConfiguration.scene = NSNumber(value: scene)
        launchConfiguration.launchAnimated = NSNumber(value: false)
        let accepted = await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
            facade.launch(config: launchConfiguration) { continuation.resume(returning: $0) }
        }
        guard accepted else {
            if !hadRunningRuntime {
                runtime.destroy()
                await dismissNavigationController(navigationController)
                navigationSessions.removeValue(forKey: appId)
            }
            return false
        }
        guard !wasPresented else { return accepted }

        do {
            let currentPresenter = try resolvePresenter(presenter)
            guard !navigationController.viewControllers.isEmpty else {
                throw Self.makeError("E_PRESENTATION", "Dimina accepted launch without a presentable page")
            }
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                currentPresenter.present(navigationController, animated: true) { continuation.resume() }
            }
            guard navigationController.presentingViewController != nil else {
                throw Self.makeError("E_PRESENTATION", "The mini program navigation container was not presented")
            }
            return accepted
        } catch {
            let presentationError = error
            var cleanupError: Error?
            if hadRunningRuntime {
                do {
                    try await awaitSDKOperation { facade.hide(completion: $0) }
                } catch {
                    cleanupError = error
                }
            } else {
                runtime.destroy()
                navigationSessions.removeValue(forKey: appId)
            }
            await dismissNavigationController(navigationController)
            if let cleanupError = cleanupError {
                throw NSError(
                    domain: "DiminaHostAdapter",
                    code: 1,
                    userInfo: [
                        "code": "E_PRESENTATION",
                        NSLocalizedDescriptionKey: presentationError.localizedDescription,
                        NSUnderlyingErrorKey: cleanupError as NSError
                    ]
                )
            }
            throw presentationError
        }
    }

    private func resolvePresenter(_ presenter: UIViewController) throws -> UIViewController {
        var currentPresenter = presenter
        while let presentedController = currentPresenter.presentedViewController {
            currentPresenter = presentedController
        }
        try validateNavigationTransition(currentPresenter)
        guard currentPresenter.viewIfLoaded?.window != nil else {
            throw Self.makeError("E_NO_PRESENTER", "The host presenter is not attached to a visible window")
        }
        return currentPresenter
    }

    private func validateNavigationTransition(_ controller: UIViewController) throws {
        guard !controller.isBeingPresented, !controller.isBeingDismissed,
              controller.transitionCoordinator == nil else {
            throw Self.makeError("E_BUSY", "A navigation transition is in progress")
        }
    }

    private func dismissNavigationController(_ navigationController: UINavigationController) async {
        if let transition = navigationController.transitionCoordinator {
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                if !transition.animate(alongsideTransition: nil, completion: { _ in continuation.resume() }) {
                    continuation.resume()
                }
            }
        }
        guard navigationController.presentingViewController != nil else { return }
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            navigationController.dismiss(animated: false) { continuation.resume() }
        }
    }

    private func releaseInactiveNavigationSessions() async {
        let inactiveSessions = navigationSessions.filter { !$0.value.hasRunningRuntime }
        for (appId, session) in inactiveSessions {
            await dismissNavigationController(session.navigationController)
            navigationSessions.removeValue(forKey: appId)
        }
    }

    private func awaitSDKOperation(
        _ operation: (@escaping (NSError?) -> Void) -> Void
    ) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            operation { error in
                if let error = error {
                    continuation.resume(throwing: error)
                } else {
                    continuation.resume()
                }
            }
        }
    }

    private func performOperation(
        requiresInitialization: Bool = true,
        requiresExclusiveAccess: Bool = true,
        errorCode: String,
        completion: @escaping RNDiminaCompletion,
        operation: @escaping @MainActor () async throws -> Any?
    ) {
        Task { @MainActor in
            do {
                let result = try await self.executeOperation(
                    requiresInitialization: requiresInitialization,
                    requiresExclusiveAccess: requiresExclusiveAccess,
                    operation: operation
                )
                completion(result, nil)
            } catch {
                let sourceError = error as NSError
                var userInfo = sourceError.userInfo
                userInfo["code"] = userInfo["code"] as? String ?? errorCode
                completion(nil, NSError(domain: sourceError.domain, code: sourceError.code, userInfo: userInfo))
            }
        }
    }

    private func executeOperation(
        requiresInitialization: Bool,
        requiresExclusiveAccess: Bool,
        operation: @MainActor () async throws -> Any?
    ) async throws -> Any? {
        guard !requiresInitialization || initializationConfiguration != nil else {
            throw Self.makeError("E_NOT_INITIALIZED", "Initialize Dimina before performing this operation")
        }
        if requiresExclusiveAccess {
            guard !isOperationInProgress else {
                throw Self.makeError("E_BUSY", "Another Dimina operation is in progress")
            }
            isOperationInProgress = true
        }
        defer {
            if requiresExclusiveAccess { isOperationInProgress = false }
        }
        return try await operation()
    }

    private static func makeError(_ code: String, _ message: String) -> NSError {
        NSError(domain: "DiminaHostAdapter", code: 1, userInfo: ["code": code, NSLocalizedDescriptionKey: message])
    }

    private static func validateAppId(_ appId: String) throws {
        guard appId.range(of: "^[A-Za-z0-9_-]+$", options: .regularExpression) != nil else {
            throw makeError("E_INVALID_ARGUMENT", "appId must contain only letters, numbers, underscores or hyphens")
        }
    }

    private static func requireString(_ options: [AnyHashable: Any], key: String) throws -> String {
        guard let value = options[key] as? String else {
            throw makeError("E_INVALID_ARGUMENT", "\(key) must be a string")
        }
        return value
    }

    private static func requireBoolean(_ options: [AnyHashable: Any], key: String) throws -> Bool {
        guard let value = options[key] as? NSNumber, CFGetTypeID(value) == CFBooleanGetTypeID() else {
            throw makeError("E_INVALID_ARGUMENT", "\(key) must be a boolean")
        }
        return value.boolValue
    }

    private static func requireInteger(_ options: [AnyHashable: Any], key: String) throws -> Int {
        guard let value = options[key] as? NSNumber, CFGetTypeID(value) != CFBooleanGetTypeID() else {
            throw makeError("E_INVALID_ARGUMENT", "\(key) must be a non-negative 32-bit integer")
        }
        let numericValue = value.doubleValue
        guard numericValue.isFinite, numericValue >= 0, numericValue <= Double(Int32.max),
              numericValue.rounded(.towardZero) == numericValue else {
            throw makeError("E_INVALID_ARGUMENT", "\(key) must be a non-negative 32-bit integer")
        }
        return value.intValue
    }

    nonisolated private static func serializeVersionInfo(_ metadata: [String: Any]?) throws -> String? {
        guard let metadata = metadata else { return nil }
        let serializedData = try JSONSerialization.data(withJSONObject: metadata)
        guard let serializedInfo = String(data: serializedData, encoding: .utf8) else {
            throw NSError(
                domain: "DiminaHostAdapter",
                code: 1,
                userInfo: ["code": "E_VERSION_SERIALIZATION", NSLocalizedDescriptionKey: "Package metadata is not UTF-8"]
            )
        }
        return serializedInfo
    }
}
