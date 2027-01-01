/**
 * 入站儀式 — 初次進入網站的身分選擇（Epic 2 S5）
 *
 * 觸發條件：沒有 onboard 標記，且沒有進度、或進度是在儀式完成前才建立的
 * （進站自動寫入的進度不算身分紀錄，見 `recordFirstVisit`）。
 * - 在非主頁：導回主頁進行儀式（deep link 在完成儀式後不再受影響）。
 *   沒記住限制開啟時先等確認，限制開啟的訪客留在原頁
 * - 在主頁：全螢幕互動視窗，選擇以探索者或觀測者的身分遊歷世界
 * - 選擇觀測者：進入觀測者協議儀式（劇透警告 + 永久印記）
 *
 * 向後相容：已有進度紀錄（uep.progress.v1）的舊使用者與已登入讀者視為
 * 已完成儀式，靜默補上標記、不重複打擾。
 */

import React, { useEffect, useState } from 'react';

import { getReaderAuth } from '../../auth/readerAuth';
import { confirmRestriction } from '../../lib/contentFetch';
import {
  getRestrictionState,
  hasReaderSession,
  isGuestView,
  ONBOARD_PENDING_KEY,
  ONBOARDED_KEY,
  VIEWER_CHANGE_EVENT,
} from '../../lib/viewerState';
import { wipeLocalIdentity } from '../../lib/wipeLocalIdentity';
import { PROGRESS_STORAGE_KEY } from '../../progress/adapters';
import { getProgressManager } from '../../progress/progressStore';
import type { ProgressState } from '../../progress/types';
import { WELCOME_DONE_EVENT } from './GlobalWelcomeHost';
import ObserverGate from './ObserverGate';

import './OnboardingGate.css';

/**
 * 完成入站儀式的永久標記。
 *
 * Test Mode 下加 `:test` 後綴，與 `PROGRESS_STORAGE_KEY`／
 * `READER_SESSION_KEY`／`PINNED_STORAGE_KEY` 的環境隔離慣例對齊
 * （2026-07-26 補上——先前是唯一漏掉隔離的一把，導致在同一瀏覽器
 * 切換 test／正式時，入站儀式會因為另一環境早已寫入而被靜默跳過）。
 */
export { ONBOARDED_KEY };

type Stage = 'hidden' | 'choice' | 'observer-gate';

interface OnboardingTestBridge {
  /** 直接叫出身分選擇視窗，不修改任何紀錄。 */
  showChoice(): void;
  /** 直接叫出觀測者協議儀式，不修改任何紀錄。 */
  showObserverGate(): void;
  /** 關閉目前入站測試視窗。 */
  hide(): void;
  /**
   * 清除本機所有 UEP 身分與狀態（含登入 session），模擬全新訪客。
   * 預設會導回主頁重新載入，確保 module singleton 也回到乾淨狀態。
   */
  resetLocalIdentity(options?: { reload?: boolean }): Promise<void>;
  /** 查看目前入站測試狀態。 */
  status(): {
    stage: Stage;
    onboarded: boolean;
    progressExists: boolean;
    path: string;
  };
}

declare global {
  interface Window {
    __uepOnboardingTest?: OnboardingTestBridge;
  }
}

function hasIdentityRecord(): boolean {
  try {
    if (window.localStorage.getItem(ONBOARDED_KEY) !== null) return true;
    if (window.localStorage.getItem(PROGRESS_STORAGE_KEY) === null) {
      return false;
    }
    // 有待完成標記代表現有進度是儀式完成前寫入的；登入中的帳號除外
    return (
      window.localStorage.getItem(ONBOARD_PENDING_KEY) === null ||
      hasReaderSession()
    );
  } catch {
    // localStorage 不可用：不打擾，直接放行
    return true;
  }
}

function markOnboarded(): void {
  try {
    window.localStorage.setItem(ONBOARDED_KEY, new Date().toISOString());
    window.localStorage.removeItem(ONBOARD_PENDING_KEY);
  } catch {
    // 寫不進去就算了——下次會再問一次，不阻斷
  }
}

function isPristine(state: ProgressState): boolean {
  return (
    state.view === 'explorer' &&
    !state.observerEver &&
    state.completedPageIds.length === 0 &&
    state.lastVisitedPageId === null &&
    Object.keys(state.pageMarkers).length === 0
  );
}

/** 儀式期間掛在 body 上的 class，讓浮島等固定元素能被 CSS 一律隱藏
 *  （z-index 在 fixed + 有 transform 祖先時不一定夠力，用 class 最保險） */
const ONBOARDING_ACTIVE_CLASS = 'uep-onboarding-active';

/** 比對「還在不在同一頁」用；`from` 參數由旗標主機消費後移除，不算換頁 */
function currentAddress(): string {
  const url = new URL(window.location.href);
  url.searchParams.delete('from');
  return url.pathname + url.search;
}

/** 這個點擊是否會讓目前分頁離開本頁 */
function navigatesAway(event: MouseEvent): boolean {
  if (event.defaultPrevented || event.button !== 0) return false;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
    return false;
  }
  const link = (event.target as Element | null)?.closest?.('a');
  const href = link?.getAttribute('href');
  if (!link || !href || href.startsWith('#')) return false;
  return link.target !== '_blank' && !link.hasAttribute('download');
}

export default function OnboardingGate() {
  const [stage, setStage] = useState<Stage>('hidden');

  /* 儀式活躍時鎖住其他固定 UI（Minimap 等），避免穿透遮罩 */
  useEffect(() => {
    const active = stage !== 'hidden';
    document.body.classList.toggle(ONBOARDING_ACTIVE_CLASS, active);
    return () => {
      document.body.classList.remove(ONBOARDING_ACTIVE_CLASS);
    };
  }, [stage]);

  useEffect(() => {
    const bridge: OnboardingTestBridge = {
      showChoice() {
        setStage('choice');
      },
      showObserverGate() {
        setStage('observer-gate');
      },
      hide() {
        setStage('hidden');
      },
      async resetLocalIdentity(options) {
        // 全清由 wipeLocalIdentity 統一負責——它會先登出（斷開
        // ServerAdapter，否則舊帳號進度會被 hydrate 回來）再掃除
        // 整個 UEP 命名空間。詳見 lib/wipeLocalIdentity.ts。
        await wipeLocalIdentity();
        if (options?.reload === false) {
          setStage('choice');
          return;
        }
        window.location.assign('/');
      },
      status() {
        let onboarded = false;
        let progressExists = false;
        try {
          onboarded = window.localStorage.getItem(ONBOARDED_KEY) !== null;
          progressExists =
            window.localStorage.getItem(PROGRESS_STORAGE_KEY) !== null;
        } catch {
          /* 忽略 */
        }
        return {
          stage,
          onboarded,
          progressExists,
          path: window.location.pathname,
        };
      },
    };
    window.__uepOnboardingTest = bridge;
    return () => {
      if (window.__uepOnboardingTest === bridge) {
        delete window.__uepOnboardingTest;
      }
    };
  }, [stage]);
  useEffect(() => {
    let cancelled = false;
    let stopWaiting: (() => void) | null = null;
    let stopWatching: (() => void) | null = null;

    // 掛載當下就記下：等待限制狀態期間，本頁自己可能已寫入進度
    const hadRecord = hasIdentityRecord();

    /** 限制關閉：無身分紀錄的訪客在首次造訪時選擇視角 */
    const openForVisitor = () => {
      if (hadRecord) {
        // 舊使用者（有進度無標記）：靜默補標記
        try {
          if (window.localStorage.getItem(ONBOARDED_KEY) === null) {
            markOnboarded();
          }
        } catch {
          /* 忽略 */
        }
        return;
      }
      // 無身分紀錄：非主頁一律先導回主頁進行儀式
      if (window.location.pathname !== '/') {
        window.location.replace('/');
        return;
      }
      setStage('choice');
    };

    /** 限制開啟：訪客沒有視角可選，儀式移到首次登入之後 */
    const openForAccount = async () => {
      const auth = getReaderAuth();
      if (!auth.isLoggedIn()) return;
      await auth.whenProgressLoaded();
      if (cancelled || !auth.isLoggedIn()) return;
      try {
        if (window.localStorage.getItem(ONBOARDED_KEY) !== null) return;
      } catch {
        return;
      }
      // 帳號已經有足跡（換裝置登入）：靜默補標記
      if (!isPristine(getProgressManager().getState())) {
        markOnboarded();
        return;
      }
      // 歡迎儀式播完才接著出現
      if (document.documentElement.classList.contains('uep-welcome-pending')) {
        const show = () => setStage('choice');
        window.addEventListener(WELCOME_DONE_EVENT, show, { once: true });
        stopWaiting = () =>
          window.removeEventListener(WELCOME_DONE_EVENT, show);
        return;
      }
      setStage('choice');
    };

    // 之後才確認限制開啟：訪客已開啟的儀式收掉
    const onViewerChange = () => {
      if (isGuestView()) setStage('hidden');
    };
    window.addEventListener(VIEWER_CHANGE_EVENT, onViewerChange);

    const open = () => {
      if (getRestrictionState() === 'on') void openForAccount();
      else openForVisitor();
    };

    // 導回首頁收不回來，記住的「關閉」又可能過期：深連結上除非已記住開啟，
    // 否則先等確認（查詢自帶逾時，失敗照關閉處理）。其餘情況不等待，之後
    // 得知限制開啟再收掉儀式
    if (
      !hadRecord &&
      window.location.pathname !== '/' &&
      getRestrictionState() !== 'on'
    ) {
      // 等待期間使用者可能已經往別處去：那時不導向，免得蓋掉他的導航
      const startedAt = currentAddress();
      let leaving = false;
      const leave = () => {
        leaving = true;
      };
      // 點了連結但新頁面還沒載入時網址不變，iOS 又沒有 beforeunload
      const onClick = (event: MouseEvent) => {
        if (navigatesAway(event)) leave();
      };
      window.addEventListener('beforeunload', leave);
      // bfcache 還原的頁面一定先經過 pagehide
      window.addEventListener('pagehide', leave);
      document.addEventListener('click', onClick);
      stopWatching = () => {
        window.removeEventListener('beforeunload', leave);
        window.removeEventListener('pagehide', leave);
        document.removeEventListener('click', onClick);
      };
      void confirmRestriction().then(() => {
        stopWatching?.();
        if (!cancelled && !leaving && currentAddress() === startedAt) open();
      });
    } else {
      open();
    }

    return () => {
      cancelled = true;
      stopWatching?.();
      stopWaiting?.();
      window.removeEventListener(VIEWER_CHANGE_EVENT, onViewerChange);
    };
  }, []);

  if (stage === 'hidden') return null;

  function chooseExplorer() {
    markOnboarded();
    getProgressManager().setView('explorer');
    setStage('hidden');
    window.__uepToastManager?.info('旅程開始了。世界會隨著你的足跡慢慢展開。');
  }

  function confirmObserver() {
    markOnboarded();
    getProgressManager().setView('observer');
    setStage('hidden');
    window.__uepToastManager?.info('印記已烙下。歡迎，觀測者。');
  }

  if (stage === 'observer-gate') {
    return (
      <ObserverGate
        onConfirm={confirmObserver}
        onCancel={() => setStage('choice')}
      />
    );
  }

  return (
    <div
      className="uep-onboard"
      role="dialog"
      aria-modal="true"
      aria-labelledby="uep-onboard-title"
    >
      <div className="uep-onboard__veil" />
      <div className="uep-onboard__panel">
        <div className="uep-onboard__kicker">U.E.P · IMAGINARY SPACE</div>
        <h2 id="uep-onboard-title" className="uep-onboard__title">
          你想以什麼身分遊歷這個世界？
        </h2>
        <p className="uep-onboard__sub">
          這個選擇隨時可以改變——但有些選擇，會留下永久的痕跡。
        </p>

        <div className="uep-onboard__cards">
          <button
            type="button"
            className="uep-onboard__card"
            onClick={chooseExplorer}
          >
            <div className="uep-onboard__card-glyph">◈</div>
            <div className="uep-onboard__card-name">探索者</div>
            <div className="uep-onboard__card-desc">
              世界隨你的足跡展開。篇章、人物、記憶——都要親自走過才會顯現。
            </div>
            <div className="uep-onboard__card-note">推薦的遊歷方式</div>
          </button>

          <button
            type="button"
            className="uep-onboard__card uep-onboard__card--observer"
            onClick={() => setStage('observer-gate')}
          >
            <div className="uep-onboard__card-glyph">◉</div>
            <div className="uep-onboard__card-name">觀測者</div>
            <div className="uep-onboard__card-desc">
              一切對你敞開，不受進度所限。但這雙眼睛，會留下永久的印記。
            </div>
            <div className="uep-onboard__card-note">包含大量劇透</div>
          </button>
        </div>

        {/* 已註冊者的捷徑（S7 驗收 #1）：直接前往登入頁，
            不標記 onboarded——登入成功後進度鏡像落地即視為已完成儀式；
            中途折返則下次來訪儀式照常出現 */}
        {!getReaderAuth().isLoggedIn() && (
          <div className="uep-onboard__login">
            <a className="uep-onboard__login-link" href="/login?return=%2F">
              已經銘刻過記錄？直接登入 ▸
            </a>
          </div>
        )}
      </div>
    </div>
  );
}
