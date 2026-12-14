import { useLayoutEffect, useRef } from "react";

interface PreviewSlotProps {
  workspaceId: string | null;
  hasPreview: boolean;
  onError: (message: string) => void;
}

export function PreviewSlot({ workspaceId, hasPreview, onError }: PreviewSlotProps) {
  const slotRef = useRef<HTMLDivElement>(null);
  const errorListenerRef = useRef(onError);
  errorListenerRef.current = onError;

  useLayoutEffect(() => {
    const slot = slotRef.current;
    if (!slot) return;
    let animationFrame: number | null = null;
    let disposed = false;
    let previousBounds = "";

    const measureBounds = () => {
      animationFrame = null;
      const rectangle = slot.getBoundingClientRect();
      const clampDimension = (value: number) => Math.min(10_000, Math.max(0, Math.round(value)));
      const bounds = {
        x: clampDimension(rectangle.left),
        y: clampDimension(rectangle.top),
        width: clampDimension(rectangle.width),
        height: clampDimension(rectangle.height),
      };
      const serializedBounds = JSON.stringify(bounds);
      if (previousBounds === serializedBounds) return;
      previousBounds = serializedBounds;
      void window.studio.setPreviewBounds(bounds).catch((error: unknown) => {
        if (!disposed) {
          previousBounds = "";
          const description = error instanceof Error ? error.message : String(error);
          errorListenerRef.current(`预览布局同步失败：${description}`);
        }
      });
    };
    const scheduleMeasurement = () => {
      if (animationFrame === null) animationFrame = window.requestAnimationFrame(measureBounds);
    };

    const resizeObserver = new ResizeObserver(scheduleMeasurement);
    resizeObserver.observe(slot);
    if (slot.parentElement) resizeObserver.observe(slot.parentElement);
    window.addEventListener("resize", scheduleMeasurement);
    window.addEventListener("scroll", scheduleMeasurement, true);
    measureBounds();

    return () => {
      disposed = true;
      resizeObserver.disconnect();
      window.removeEventListener("resize", scheduleMeasurement);
      window.removeEventListener("scroll", scheduleMeasurement, true);
      if (animationFrame !== null) window.cancelAnimationFrame(animationFrame);
      void window.studio.setPreviewBounds({ x: 0, y: 0, width: 0, height: 0 }).catch(() => undefined);
    };
  }, [workspaceId]);

  return (
    <div className="preview-slot" ref={slotRef} aria-label="原生小程序预览区域">
      {!hasPreview && (
        <div className="empty-state preview-empty">
          <strong>{workspaceId ? "等待首次成功构建" : "尚未打开项目"}</strong>
          <span>{workspaceId ? "编译成功后，主进程将在此显示原生预览。" : "新建模板或打开项目后开始编译。"}</span>
          <span className="muted">WebContentsView / 非 iframe</span>
        </div>
      )}
    </div>
  );
}
