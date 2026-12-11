/* eslint-disable no-undef */
import React, {
  useCallback,
  useEffect,
  useRef,
  useState,
  useLayoutEffect,
} from 'react';
import { createPortal } from 'react-dom';

import { useDeferredStyle } from '../../islands/useDeferredStyle';
import embeddedMediaCss from './EmbeddedMedia.css?inline';

/** 互動節點：落在其中的圖片不觸發 lightbox（只檢查 prose 容器內的祖先） */
const EXCLUDED_ANCESTOR_SELECTOR =
  'a, [data-role], [data-uep-entity-active], [data-entity-key], [class^="uep-"], [class*=" uep-"]';
/** 拖曳來源可能包在 prose 外層，這兩者連容器外的祖先也要擋 */
const EXCLUDED_OUTER_SELECTOR = '[data-entity-key], [data-uep-entity-active]';

const MIN_SCALE = 1;
const MAX_SCALE = 6;
const ZOOM_STEP = 1.25;

/** 判斷 img 是否可開啟 lightbox（委派排除規則） */
export function isZoomableImage(img: Element, root: Element): boolean {
  if (img.tagName !== 'IMG' || !root.contains(img)) return false;
  if (img.closest(EXCLUDED_OUTER_SELECTOR)) return false;
  for (let el: Element | null = img; el && el !== root; el = el.parentElement) {
    if (el.matches(EXCLUDED_ANCESTOR_SELECTOR)) return false;
  }
  return true;
}

/** 從事件目標解析出可放大的圖片，不符合規則回傳 null */
export function resolveLightboxImage(
  target: EventTarget | null,
  root: Element
): HTMLImageElement | null {
  if (!(target instanceof Element)) return null;
  const img = target.closest('img');
  if (!img || !isZoomableImage(img, root)) return null;
  return img as HTMLImageElement;
}

/** render 後補齊：lazy / async decoding、鍵盤可及（tabindex） */
export function enhanceEmbeddedImages(root: Element): void {
  root.querySelectorAll('img').forEach((img) => {
    if (!img.hasAttribute('loading')) img.setAttribute('loading', 'lazy');
    if (!img.hasAttribute('decoding')) img.setAttribute('decoding', 'async');
    if (isZoomableImage(img, root)) {
      img.setAttribute('data-uep-zoomable', '');
      if (!img.hasAttribute('tabindex')) img.setAttribute('tabindex', '0');
    } else {
      img.removeAttribute('data-uep-zoomable');
    }
  });
}

interface LightboxSource {
  src: string;
  alt: string;
}

/**
 * 共用圖片 lightbox：滾輪／按鈕／鍵盤縮放、拖曳平移、
 * Esc 或點背景關閉。內容保護：圖片禁拖曳；右鍵由全域保護處理。
 */
export function ImageLightbox({
  src,
  alt,
  onClose,
}: LightboxSource & { onClose: () => void }) {
  useDeferredStyle('embedded-media', embeddedMediaCss);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [view, setView] = useState({ scale: 1, x: 0, y: 0 });
  const viewRef = useRef(view);
  viewRef.current = view;
  const dragRef = useRef<{
    id: number;
    sx: number;
    sy: number;
    ox: number;
    oy: number;
    moved: boolean;
  } | null>(null);
  const justDraggedRef = useRef(false);

  const zoomTo = useCallback((next: number) => {
    const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, next));
    setView((v) =>
      scale === MIN_SCALE ? { scale, x: 0, y: 0 } : { ...v, scale }
    );
  }, []);

  useLayoutEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    rootRef.current?.focus();
    return () => {
      prev?.focus?.();
    };
  }, []);

  // 鍵盤：capture 階段攔截，避免 Esc 同時觸發底下頁面的關閉行為
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        onClose();
      } else if (e.key === '+' || e.key === '=') {
        zoomTo(viewRef.current.scale * ZOOM_STEP);
      } else if (e.key === '-' || e.key === '_') {
        zoomTo(viewRef.current.scale / ZOOM_STEP);
      } else if (e.key === '0') {
        zoomTo(1);
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [onClose, zoomTo]);

  // 滾輪縮放需要 non-passive 才能阻止頁面捲動
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      zoomTo(
        viewRef.current.scale * (e.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP)
      );
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [zoomTo]);

  const onPointerDown = (e: React.PointerEvent<HTMLImageElement>) => {
    if (e.button !== 0 || viewRef.current.scale <= 1) return;
    dragRef.current = {
      id: e.pointerId,
      sx: e.clientX,
      sy: e.clientY,
      ox: viewRef.current.x,
      oy: viewRef.current.y,
      moved: false,
    };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const onPointerMove = (e: React.PointerEvent<HTMLImageElement>) => {
    const d = dragRef.current;
    if (!d || d.id !== e.pointerId) return;
    const dx = e.clientX - d.sx;
    const dy = e.clientY - d.sy;
    if (Math.abs(dx) + Math.abs(dy) > 3) d.moved = true;
    setView((v) => ({ ...v, x: d.ox + dx, y: d.oy + dy }));
  };
  const endDrag = (e: React.PointerEvent<HTMLImageElement>) => {
    const d = dragRef.current;
    if (!d || d.id !== e.pointerId) return;
    justDraggedRef.current = d.moved;
    dragRef.current = null;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
  };

  const onBackdropClick = (e: React.MouseEvent) => {
    if (justDraggedRef.current) {
      justDraggedRef.current = false;
      return;
    }
    if (e.target === e.currentTarget) onClose();
  };

  const node = (
    <div
      ref={rootRef}
      className="uep-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={alt || '圖片檢視'}
      tabIndex={-1}
      onClick={onBackdropClick}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <div
        className="uep-lightbox__toolbar"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          aria-label="縮小"
          onClick={() => zoomTo(view.scale / ZOOM_STEP)}
        >
          −
        </button>
        <button type="button" aria-label="重設" onClick={() => zoomTo(1)}>
          {Math.round(view.scale * 100)}%
        </button>
        <button
          type="button"
          aria-label="放大"
          onClick={() => zoomTo(view.scale * ZOOM_STEP)}
        >
          +
        </button>
        <button type="button" aria-label="關閉" onClick={onClose}>
          ×
        </button>
      </div>
      <img
        className="uep-lightbox__img"
        src={src}
        alt={alt}
        draggable={false}
        data-zoomed={view.scale > 1 ? 'true' : undefined}
        style={{
          transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
        }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onDoubleClick={() => zoomTo(viewRef.current.scale > 1 ? 1 : 2)}
      />
    </div>
  );
  return typeof document === 'undefined'
    ? null
    : createPortal(node, document.body);
}

/**
 * 嵌入媒體範圍：輸出 prose 容器（dangerouslySetInnerHTML），
 * 事件委派處理圖片點擊／Enter／Space 開啟 lightbox，
 * 並在 render 後補 loading=lazy、decoding=async。
 * 排除互動節點見 isZoomableImage；音訊播放器不在此容器內，事件不受影響。
 */
export function EmbeddedMediaScope({
  className,
  html,
}: {
  className?: string;
  html: string;
}) {
  useDeferredStyle('embedded-media', embeddedMediaCss);
  const ref = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState<LightboxSource | null>(null);

  useEffect(() => {
    if (ref.current) enhanceEmbeddedImages(ref.current);
  }, [html]);

  const openFrom = (target: EventTarget | null): boolean => {
    const root = ref.current;
    if (!root) return false;
    const img = resolveLightboxImage(target, root);
    if (!img) return false;
    const src = img.currentSrc || img.src;
    if (!src) return false;
    setOpen({ src, alt: img.alt || '' });
    return true;
  };

  const close = useCallback(() => setOpen(null), []);

  return (
    <>
      <div
        ref={ref}
        className={className ? `${className} embedded-media` : 'embedded-media'}
        dangerouslySetInnerHTML={{ __html: html }}
        onClick={(e) => {
          if (e.defaultPrevented || e.button !== 0) return;
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
          openFrom(e.target);
        }}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' && e.key !== ' ') return;
          if (openFrom(e.target)) e.preventDefault();
        }}
      />
      {open && <ImageLightbox {...open} onClose={close} />}
    </>
  );
}
