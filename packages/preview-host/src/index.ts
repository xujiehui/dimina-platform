export interface PreviewDescriptor {
  appId: string;
  name: string;
  buildId: string;
  artifactDigest: string;
  entryPage: string;
}

interface PreviewContainer {
  openApp(options: { appId: string; path: string; scene: number; destroy: boolean }): Promise<void>;
  destroy?(): void;
}

interface ContainerModule {
  createContainer(options: {
    mount: HTMLElement;
    resourceBaseUrl: string;
    pageFrameUrl: string;
    allowedOrigins: string[];
    syncRoute: boolean;
    getAppInfo: (appId: string) => Promise<{ appId: string; name: string; path: string }>;
  }): PreviewContainer;
}

export async function openPreview(mount: HTMLElement, descriptor: PreviewDescriptor): Promise<() => void> {
  const moduleUrl = "/runtime/assets/container.js";
  const runtime = await import(/* @vite-ignore */ moduleUrl) as ContainerModule;
  const container = runtime.createContainer({
    mount,
    resourceBaseUrl: `${window.location.origin}/`,
    pageFrameUrl: `${window.location.origin}/runtime/pageFrame.html`,
    allowedOrigins: [window.location.origin],
    syncRoute: false,
    getAppInfo: async (appId) => {
      if (appId !== descriptor.appId) throw new Error("Application is outside this preview session");
      return { appId, name: descriptor.name, path: descriptor.entryPage };
    },
  });
  await container.openApp({ appId: descriptor.appId, path: descriptor.entryPage, scene: 1001, destroy: true });
  return () => container.destroy?.();
}
