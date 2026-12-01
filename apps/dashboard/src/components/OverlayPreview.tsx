import { useEffect, useRef, type CSSProperties } from 'react';
import type { OverlayDoc, OverlayEventPayload, OverlayState } from '@streamforge/shared';
import { SAMPLE_EVENTS, PREVIEW_STATE, StudioRenderer } from '@streamforge/overlay-runtime';

/** URL delle risorse per l'anteprima nella dashboard (sessione) o con un token di anteprima. */
export function dashboardMediaUrl(previewToken?: string | null) {
  return (src: string): string | null => {
    if (src.startsWith('asset:')) return previewToken ? `/overlay/media/${previewToken}/${src.slice(6)}` : `/api/v1/studio/assets/${src.slice(6)}/raw`;
    return null;
  };
}

export interface PreviewHandle {
  play(e: OverlayEventPayload): Promise<void>;
  renderer: StudioRenderer | null;
}

/**
 * Anteprima reale di un documento: lo stesso StudioRenderer della Browser Source.
 * `static` = miniatura (tutto visibile, dati d'esempio, nessuna animazione continua).
 */
export function OverlayPreview({ doc, mode = 'static', event, state, previewToken, overlayId, audio, className, style, onReady, checker = true, crop = false }: { doc: OverlayDoc; mode?: 'static' | 'live'; event?: OverlayEventPayload | null; state?: OverlayState; previewToken?: string | null; overlayId?: string; audio?: () => boolean; className?: string; style?: CSSProperties; onReady?: (h: PreviewHandle) => void; checker?: boolean; crop?: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const r = useRef<StudioRenderer | null>(null);
  useEffect(() => {
    if (!host.current) return;
    const renderer = new StudioRenderer(host.current, {
      mediaUrl: dashboardMediaUrl(previewToken),
      customUrl: (l) => (previewToken && overlayId ? `/overlay/custom/${previewToken}/${encodeURIComponent(l.id)}` : null),
      staticPreview: mode === 'static',
      previewEvent: event ?? SAMPLE_EVENTS[doc.layers.length ? 'follow' : 'follow'] ?? null,
      audio: audio ?? (() => false),
      cropToContent: crop,
    });
    r.current = renderer;
    renderer.setState(state ?? PREVIEW_STATE);
    renderer.setDoc(doc);
    onReady?.({ play: (e) => renderer.playAlert(e), renderer });
    return () => {
      renderer.destroy();
      r.current = null;
    };
    // Ricrea solo se cambia il tipo di anteprima o il token; il documento si aggiorna sotto.
  }, [mode, previewToken, overlayId, crop]);
  useEffect(() => {
    r.current?.setDoc(doc);
  }, [doc]);
  useEffect(() => {
    if (state) r.current?.setState(state);
  }, [state]);
  return (
    <div
      ref={host}
      className={className}
      style={{
        position: 'relative',
        overflow: 'hidden',
        aspectRatio: crop ? '16 / 9' : `${doc.width} / ${doc.height}`,
        background: checker ? 'repeating-conic-gradient(#1b1d2b 0% 25%, #141621 0% 50%) 50% / 24px 24px' : 'transparent',
        ...style,
      }}
    />
  );
}
