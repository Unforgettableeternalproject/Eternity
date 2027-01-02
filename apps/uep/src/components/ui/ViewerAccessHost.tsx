/**
 * 訪客限制的全站主機
 *
 * 掛在 DesignLayout，負責：
 * - 每次載入向 Worker 確認限制是否開啟
 * - 登入視窗（`uep:login-required`）
 * - 限制開啟時，身分改變（登入／登出）就整頁重載，丟掉記憶體中的內容快取
 * - 內文裡被移除目標的站內連結，點擊改開登入視窗
 * - 資產載入失敗時換新 media token；下載連結點擊時才附上 token
 */

import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { getReaderAuth } from '../../auth/readerAuth';
import { clearAccountTraces } from '../../lib/clearAccountTraces';
import { setDevGuestPreview } from '../../lib/devGuestPreview';
import { confirmRestriction } from '../../lib/contentFetch';
import { freshMediaUrl } from '../../lib/mediaRetry';
import { safeReturnPath } from '../../lib/safeReturnPath';
import { isGatedAsset, mediaUrl, stripMediaToken } from '../../lib/mediaUrl';
import {
  getRestrictionState,
  isGuestPresentation,
  isGuestPreview,
  isRestrictionConfirmedOn,
  LOGIN_REQUIRED_EVENT,
  requestLogin,
  hasReaderSession,
} from '../../lib/viewerState';
import type { LoginRequiredDetail } from '../../lib/viewerState';
import './ViewerAccessHost.css';

export default function ViewerAccessHost() {
  const [returnTo, setReturnTo] = useState<string | null>(null);
  const [message, setMessage] = useState<string | undefined>();
  const dialogRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const [previewing, setPreviewing] = useState(false);

  useEffect(() => {
    if (import.meta.env.DEV) setPreviewing(isGuestPreview());
  }, []);

  useEffect(() => {
    const auth = getReaderAuth();
    void confirmRestriction();

    let loggedIn = auth.isLoggedIn();
    const reload = () => {
      // 登入頁與主動登出各自會導向目的地，重載會把導向蓋掉
      if (window.__uepNavigatingAway) return;
      if (window.location.pathname.startsWith('/login')) return;
      window.location.reload();
    };
    const unsubscribe = auth.subscribe((session) => {
      const next = session !== null;
      if (next === loggedIn) return;
      loggedIn = next;
      if (next) setReturnTo(null);
      if (getRestrictionState() !== 'on') return;
      const restricted = isRestrictionConfirmedOn();
      // 等其他訂閱者收拾完（停止播放等）再清，清完才重載
      setTimeout(() => {
        if (!next && restricted) clearAccountTraces();
        reload();
      }, 0);
    });

    // 上一頁從 bfcache 回來時，畫面可能還是另一個身分的內容
    const onPageShow = (event: Event & { persisted?: boolean }) => {
      if (!event.persisted || getRestrictionState() !== 'on') return;
      // 記憶體裡的登入狀態跟著頁面一起凍結，比對要讀 storage
      if (hasReaderSession() !== loggedIn) reload();
    };

    const onLoginRequired = (event: Event) => {
      if (auth.isLoggedIn()) return;
      const detail = (event as CustomEvent<LoginRequiredDetail>).detail;
      openerRef.current = document.activeElement as HTMLElement | null;
      setMessage(detail?.message);
      setReturnTo(
        safeReturnPath(
          detail?.returnTo ?? window.location.pathname + window.location.search
        )
      );
    };

    // token 不放在 DOM 的 href 裡：點下去才用當下的網址開
    const openGatedAsset = (event: MouseEvent) => {
      const link = (event.target as Element | null)?.closest?.('a');
      const href = link?.getAttribute('href');
      if (!link || !href || event.defaultPrevented || event.button !== 0) {
        return;
      }
      if (!isGatedAsset(href)) return;
      event.preventDefault();
      const opener = link.cloneNode(false) as HTMLAnchorElement;
      opener.rel = 'noopener';
      const open = (url: string) => {
        opener.setAttribute('href', url);
        opener.click();
      };
      const current = mediaUrl(href);
      if (current !== href) open(current);
      // 手上的 token 已過期：換到新的再開
      else void freshMediaUrl(href).then(open);
    };

    const onClick = (event: MouseEvent) => {
      openGatedAsset(event);
      if (!isGuestPresentation()) return;
      const link = (event.target as Element | null)?.closest?.('a');
      if (!link || link.getAttribute('href')) return;
      // `href=""` 是清單類區塊被移除的目標；沒有 href 屬性只認內文裡的
      const emptied = link.getAttribute('href') === '';
      if (!emptied && !link.closest('[class*="prose"], .uep-content')) return;
      event.preventDefault();
      requestLogin();
    };

    const onAssetError = (event: Event) => {
      const el = event.target as HTMLElement;
      const src = el.getAttribute?.('src');
      if (!src || !isGatedAsset(src)) return;
      // 同一個元素、同一個資產只重試一次
      const clean = stripMediaToken(src);
      if (el.dataset.mtRetried === clean) return;
      el.dataset.mtRetried = clean;
      void freshMediaUrl(src).then((next) => {
        if (el.getAttribute('src') !== src) return;
        el.setAttribute('src', next);
        if (el.tagName === 'SOURCE') {
          (el.parentElement as { load?: () => void } | null)?.load?.();
        }
      });
    };

    window.addEventListener('pageshow', onPageShow);
    window.addEventListener(LOGIN_REQUIRED_EVENT, onLoginRequired);
    document.addEventListener('click', onClick);
    document.addEventListener('error', onAssetError, true);
    return () => {
      unsubscribe();
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener(LOGIN_REQUIRED_EVENT, onLoginRequired);
      document.removeEventListener('click', onClick);
      document.removeEventListener('error', onAssetError, true);
    };
  }, []);

  const open = returnTo !== null;

  useEffect(() => {
    if (!open) return;
    const dialog = dialogRef.current;
    // 視窗掛在 body 底下，其餘的 body 子節點都是背景
    const background = Array.from(document.body.children).filter(
      (el) => !el.contains(dialog) && !el.hasAttribute('inert')
    );
    background.forEach((el) => el.setAttribute('inert', ''));
    const focusables = () =>
      Array.from(
        dialog?.querySelectorAll<HTMLElement>('a[href], button') ?? []
      );
    focusables()[0]?.focus();

    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setReturnTo(null);
        return;
      }
      if (event.key !== 'Tab') return;
      const items = focusables();
      const first = items[0];
      const last = items[items.length - 1];
      if (!first || !last) return;
      const active = document.activeElement;
      if (event.shiftKey && (active === first || !dialog?.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (
        !event.shiftKey &&
        (active === last || !dialog?.contains(active))
      ) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      background.forEach((el) => el.removeAttribute('inert'));
      openerRef.current?.focus?.();
    };
  }, [open]);

  const previewBadge =
    import.meta.env.DEV && previewing ? (
      <button
        type="button"
        // 樣式寫在這裡而不是 CSS 檔：CSS 不會隨開發模式分支一起移除
        style={{
          position: 'fixed',
          left: 12,
          bottom: 12,
          zIndex: 9999,
          padding: '6px 12px',
          border: '1px dashed currentColor',
          background: 'var(--bg-card)',
          color: 'var(--ink)',
          font: '12px var(--font-mono)',
          cursor: 'pointer',
        }}
        onClick={() => {
          setDevGuestPreview(false);
          window.location.reload();
        }}
      >
        訪客預覽中（開發模式）・點此結束
      </button>
    ) : null;

  if (returnTo === null) return previewBadge;

  const loginHref = `/login?return=${encodeURIComponent(returnTo)}`;

  return createPortal(
    <div
      className="uep-login-gate"
      onClick={(event) => {
        if (event.target === event.currentTarget) setReturnTo(null);
      }}
    >
      <div
        ref={dialogRef}
        className="uep-login-gate__panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="uep-login-gate-title"
        aria-describedby="uep-login-gate-desc"
      >
        <img
          className="uep-login-gate__art"
          src="/uep/art/protect-no.webp"
          alt="U.E.P 舉著禁止通行的牌子"
        />
        <h2 id="uep-login-gate-title" className="uep-login-gate__title">
          這裡需要先留下記錄
        </h2>
        <p id="uep-login-gate-desc" className="uep-login-gate__desc">
          {message ?? '這部分內容需要註冊或登入後才能閱讀。'}
        </p>
        <div className="uep-login-gate__actions">
          <a className="uep-login-gate__primary" href={loginHref}>
            登入或建立記錄
          </a>
          <button
            type="button"
            className="uep-login-gate__close"
            onClick={() => setReturnTo(null)}
          >
            關閉
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
