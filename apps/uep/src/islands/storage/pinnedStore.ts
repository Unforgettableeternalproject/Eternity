/**
 * 便條釘選層 — 中央 Store（S9-A.4）
 *
 * 使用者把便條拖出浮島釘在頁面內容旁時，這裡負責記錄：
 *  - 便條釘在哪張 pathname（location.pathname）
 *  - 錨定方式（element 錨點 or page 級）+ 偏移
 *  - 頁面標籤（暗掉便條顯示「釘在 XXX」）
 *
 * ⚠️ **不進 ProgressState**——釘選是「這台瀏覽器把便利貼貼在這頁這個位置」
 * 的本機物理概念，不跨裝置。裝置 A 釘的便條，裝置 B 上不釘（但便條內容
 * 兩邊同步）。「暗掉」判定也是本地的——A 上暗、B 上正常。
 *
 * 跨 React island 共享沿 audioStore / progressStore 慣例：
 * module-level state + `window.__uepStoragePins` bridge + subscribe/notify。
 *
 * 生命週期接線（艾斯維爾 07/21 定案）：
 *  - 登出/reset → `clearAll()`（PROGRESS_CHANGE source='reset' 監聽）
 *  - 便條刪除 → 該便條的釘選一併 unpin（sweepOrphans 每次 progress-change
 *    掃 storageNotes 集合，凡是 pinned 但已不存在的一律 drop）
 *
 * 依賴方向：可 import progress；**禁止 import islands/islandRuntime**
 * （避免循環依賴，同 audioStore 慣例）。
 */

import { getReaderAuth } from '../../auth/readerAuth';
import { isTestMode } from '../../lib/apiBase';
import { resolvePageAlias } from '../../lib/pageAliases';
import { PROGRESS_CHANGE_EVENT } from '../../progress';
import type { ProgressChangeDetail } from '../../progress';

/* ─────────────────────────────────────────────────────────
 * 跨區事件合約（S9-A.7）
 *
 * 目前 storage 便條是純本地隨手記，不與其他 zone 互動。艾斯維爾 07/21
 * 定案：合約先預留、消費端未來再實作，避免屆時要在 pinnedStore 追加
 * 事件時破壞既有訂閱者。
 *
 * 派發時機：pin/unpin/clearAll（每次 pinnedStore mutation）
 * detail 型別：`StoragePinChangeDetail`
 *
 * 未來可能的消費場景（先不做）：
 *  - Concepts terminal：便條映照 dossier 條目（entityKey 對應）
 *  - History Island：便條對應章節時的旅程之書標記
 *  - visitor-counter Worker：便條使用量統計
 * ───────────────────────────────────────────────────────── */
export const UEP_STORAGE_PIN_EVENT = 'uep:storage-pin-change';

export interface StoragePinChangeDetail {
  /** 本次變更的類型 */
  source: 'pin' | 'unpin' | 'clear' | 'sweep';
  /** 影響的便條 id；clear 時為 null（全部） */
  noteId: string | null;
  /** 若為 pin，附上完整 PinnedNote 快照供消費端讀 */
  pinned: PinnedNote | null;
}

function dispatchPinChange(detail: StoragePinChangeDetail): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent<StoragePinChangeDetail>(UEP_STORAGE_PIN_EVENT, { detail })
  );
}

/** 錨定方式：element = 錨在內容元素；page = 頁面級（互動頁降級 or 錨點失效退路） */
export type PinAnchorKind = 'element' | 'page';

/**
 * 一張釘選便條的完整狀態。
 * `noteId` 對應 ProgressState.storageNotes 的 id——本體變、釘選跟著變。
 */
export interface PinnedNote {
  /** 對應 ProgressState.storageNotes 的 id */
  noteId: string;
  /**
   * 釘在哪頁（location.pathname）。
   *
   * ⚠️ 各 Reader（History/Echoes/Storage）用 query string（`?page=…` /
   * `?cluster=…` / `?song=…`）在同一 pathname 下切子頁，只靠 pathname 過濾
   * 會讓釘選跨同 zone 的不同文章錯誤出現。因此比對時要與 `pageSearch`
   * 聯合使用——見 `matchesLocation()`。
   */
  pagePath: string;
  /**
   * 釘在哪個子頁（location.search，含前導 `?`；無 query 則 `''`）。
   * S9-A Codex 審 #1 修復：canonical page location = pathname + search。
   * 舊資料（無此欄位）於 `normalizePins` 補空字串。
   */
  pageSearch: string;
  /** 用來導向 + 島 header 顯示（釘選時快照，避免導向時查不到） */
  zone: string | null;
  /** 頁面標籤（暗掉便條顯示「釘在 XXX」，導向 toast 用） */
  pageLabel: string;
  /** 錨定方式 */
  anchorKind: PinAnchorKind;
  /**
   * element 錨點 id（如 `p-3`）；`anchorKind = 'page'` 時為 null。
   * 與 contentAnchors.ts 的 anchorId 對接。
   */
  anchorId: string | null;
  /**
   * 07/25 三驗+ 語意調整：
   * - `element`：drop 點相對錨點左上角的偏移（不變）
   * - `page`：**相對於 scroll container 內容左上角的座標**
   *   （scrollLeft+clientX-containerLeft, scrollTop+clientY-containerTop）
   *   —— 舊語意是「相對 viewport 右下角」讓便條固定在螢幕角落，
   *   艾斯維爾三驗回饋：便條應「附著在頁面內容上」而非螢幕。
   *
   * 舊 pin 資料（0.9.14.x 之前）用舊語意存的 page 便條位置會顯示錯位，
   * 使用者拆除重釘即可修正（釘選是純本地資料）。
   */
  offsetX: number;
  offsetY: number;
  /** 釘選建立時間（ISO 8601，供 debug） */
  createdAt: string;
}

/**
 * localStorage key，含 schema 版本以利未來遷移。
 *
 * ⚠️ Test Mode 下加 `:test` 後綴做環境隔離——同 origin 用 test-mode cookie
 * 切換正式／測試 API 時，釘選不得跨環境殘留。若 pinned 用固定 key、progress
 * 用 test-mode key，切到 test reload 後 boot 的 orphan sweep 會拿 test
 * `storageNotes` 掃 production pins，ID 不符時直接持久化刪除；切回正式便條
 * 已失去。與 `PROGRESS_STORAGE_KEY` 用同一 pattern（`adapters.ts:29`）。
 * mode 切換必伴隨 reload，module 載入時計算一次即可。
 * S9-A Codex 審 #2 修復。
 */
export const PINNED_STORAGE_KEY = isTestMode()
  ? 'uep.storage.pinned.v1:test'
  : 'uep.storage.pinned.v1';

/**
 * 頁面位置比對——當前 pathname + search 是否對應到釘選的位置。
 * pageSearch 缺席（舊資料）視同 `''`。
 */
export function matchesLocation(
  pinned: PinnedNote,
  pathname: string,
  search: string
): boolean {
  return pinned.pagePath === pathname && (pinned.pageSearch || '') === search;
}

type Listener = (pins: PinnedNote[]) => void;

declare global {
  interface Window {
    __uepStoragePins?: typeof uepStoragePins;
  }
}

/* ── module-level 狀態 ── */
let pins: PinnedNote[] = bootstrap();
const listeners: Listener[] = [];

function bootstrap(): PinnedNote[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(PINNED_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return normalizePins(parsed);
  } catch {
    return [];
  }
}

/**
 * 改名頁的舊釘選換成新網址。序列化方式須與 Reader 寫網址一致（位置比對是
 * 字串全等），非改名頁保持原字串。
 */
function resolvePinSearch(search: string): string {
  const params = new URLSearchParams(search);
  const page = params.get('page');
  if (!page) return search;
  const resolved = resolvePageAlias(page);
  if (resolved === page) return search;
  params.set('page', resolved.replace(/^history\//, ''));
  return `?${params}`;
}

/**
 * 從 localStorage 讀回的資料格式驗證，剔除壞值。
 * `pageSearch` 為 S9-A Codex #1 新增欄位——舊資料缺此欄位時補 `''`
 * （語意：舊釘選視為釘在無 query 的 pathname 上）。
 */
function normalizePins(raw: unknown): PinnedNote[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (p): p is PinnedNote =>
        typeof p === 'object' &&
        p !== null &&
        typeof (p as PinnedNote).noteId === 'string' &&
        typeof (p as PinnedNote).pagePath === 'string' &&
        typeof (p as PinnedNote).pageLabel === 'string' &&
        ((p as PinnedNote).anchorKind === 'element' ||
          (p as PinnedNote).anchorKind === 'page') &&
        (typeof (p as PinnedNote).anchorId === 'string' ||
          (p as PinnedNote).anchorId === null) &&
        typeof (p as PinnedNote).offsetX === 'number' &&
        Number.isFinite((p as PinnedNote).offsetX) &&
        typeof (p as PinnedNote).offsetY === 'number' &&
        Number.isFinite((p as PinnedNote).offsetY) &&
        typeof (p as PinnedNote).createdAt === 'string'
    )
    .map((p) => ({
      ...p,
      pageSearch:
        typeof p.pageSearch === 'string' ? resolvePinSearch(p.pageSearch) : '',
    }));
}

function persist(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(PINNED_STORAGE_KEY, JSON.stringify(pins));
  } catch {
    // localStorage 滿載或被禁用 → 靜默失敗，記憶體版仍生效
  }
}

function notify(): void {
  const snapshot = pins;
  listeners.forEach((fn) => fn(snapshot));
}

/**
 * 掃除孤兒釘選——凡 pinned 便條的 noteId 已不在 storageNotes 中的一律 drop。
 * 便條刪除、登出/reset（storageNotes 全清）、setAdapter hydrate（切帳號）
 * 都會觸發此路徑。
 *
 * 回傳是否有動作（給呼叫端決定要不要 notify）。
 */
function sweepOrphans(existingNoteIds: Set<string>): boolean {
  const before = pins.length;
  pins = pins.filter((p) => existingNoteIds.has(p.noteId));
  return pins.length !== before;
}

/* ── 公開 API ── */
export const uepStoragePins = {
  /** 目前所有釘選（不篩頁） */
  getAll(): PinnedNote[] {
    return pins;
  },

  /**
   * 取當前頁的釘選（PinnedNoteLayer 逐頁過濾用）。
   * pathname + search 聯合比對——各 Reader 用 query string 切子頁，
   * 只靠 pathname 會跨頁誤顯示（S9-A Codex 審 #1）。
   * `search` 未傳時預設 `''`（向後相容純 pathname 呼叫）。
   */
  getForPage(pagePath: string, search = ''): PinnedNote[] {
    return pins.filter((p) => matchesLocation(p, pagePath, search));
  },

  /** 該便條是否已釘選（島 pool 判暗掉） */
  isPinned(noteId: string): boolean {
    return pins.some((p) => p.noteId === noteId);
  },

  /** 取某便條的釘選資訊（點暗掉便條 → 導向釘選頁時用） */
  getPinnedMeta(noteId: string): PinnedNote | null {
    return pins.find((p) => p.noteId === noteId) ?? null;
  },

  /**
   * 建立/覆蓋釘選。同一 noteId 已存在時**覆蓋**（拖動已釘的便條 → 更新位置）。
   * 語意：一張便條全站最多一個釘選實例（艾斯維爾定案）。
   */
  pin(pinned: PinnedNote): void {
    const idx = pins.findIndex((p) => p.noteId === pinned.noteId);
    if (idx >= 0) {
      pins = pins.map((p) => (p.noteId === pinned.noteId ? pinned : p));
    } else {
      pins = [...pins, pinned];
    }
    persist();
    notify();
    dispatchPinChange({ source: 'pin', noteId: pinned.noteId, pinned });
  },

  /** 拆除釘選（該便條回到 pool 恢復可用） */
  unpin(noteId: string): void {
    const before = pins.length;
    pins = pins.filter((p) => p.noteId !== noteId);
    if (pins.length === before) return; // 未動 → 不通知
    persist();
    notify();
    dispatchPinChange({ source: 'unpin', noteId, pinned: null });
  },

  /**
   * 清空所有釘選（登出/reset 呼叫）。
   * 便條本體另由 ProgressState 管；這裡只清場上。
   */
  clearAll(): void {
    if (pins.length === 0) return;
    pins = [];
    persist();
    notify();
    dispatchPinChange({ source: 'clear', noteId: null, pinned: null });
  },

  /** 訂閱變更；回傳取消訂閱函式 */
  subscribe(listener: Listener): () => void {
    listeners.push(listener);
    return () => {
      const i = listeners.indexOf(listener);
      if (i > -1) listeners.splice(i, 1);
    };
  },

  /** 測試專用：重置 module 狀態（vi.resetModules 不會清 localStorage） */
  _resetForTest(): void {
    pins = [];
    listeners.length = 0;
  },
};

/* ── 生命週期接線（PROGRESS_CHANGE：reset 清空、hydrate/mutation 掃孤兒） ── */
if (typeof window !== 'undefined') {
  const handler = (e: Event) => {
    const detail = (e as CustomEvent<ProgressChangeDetail>).detail;
    if (!detail) return;

    // 1. reset（登出/重置）→ 直接清空場上釘選（便條本體也全清）
    if (detail.source === 'reset') {
      uepStoragePins.clearAll();
      return;
    }

    // 2. hydrate / storage-note / 其他 mutation → 掃孤兒。
    //    ⚠️ hydrate 不可 clearAll——setAdapter 在**每次整頁載入**（登入
    //    使用者 remote load 成功）都派 hydrate，clearAll 會讓釘選撐不過
    //    任何一次換頁/F5（S9-A 驗收根因 A）。切帳號的情境靠掃孤兒天然
    //    收斂：新帳號的 storageNotes id 集合不同，舊帳號的釘選全數視為
    //    孤兒被 drop；同帳號重載則 id 相同、釘選存活。
    const existing = new Set(detail.state.storageNotes.map((n) => n.id));
    if (sweepOrphans(existing)) {
      persist();
      notify();
      dispatchPinChange({ source: 'sweep', noteId: null, pinned: null });
    }
  };
  window.addEventListener(PROGRESS_CHANGE_EVENT, handler);

  // 登出（session → null）→ 清空釘選。
  //
  // 2026-07-26 補：本檔頭部一直寫著「登出/reset 會 clearAll」，但實作只
  // 監聽了 PROGRESS_CHANGE 的 reset，而生產環境唯一發出 reset 的路徑是
  // DevTools——真實使用者從識別證登出永遠不會觸發，釘選原地殘留給下一
  // 個人看。islandRuntime 與 audioStore 兩個姊妹子系統都是直接訂閱 auth，
  // 這裡補齊以保持一致。
  //
  // 註：登出現在也會 reset 進度（readerAuth.logout），因此這條路徑與
  // 上面的 reset handler 會雙重觸發——clearAll 是冪等的，無害；保留兩者
  // 是因為「登出要清釘選」不該依賴「登出剛好會 reset」這個間接事實。
  const auth = getReaderAuth();
  let wasLoggedIn = auth.isLoggedIn();
  auth.subscribe((session) => {
    const loggedIn = session !== null;
    if (!loggedIn && wasLoggedIn) uepStoragePins.clearAll();
    wasLoggedIn = loggedIn;
  });

  // ⚠️ 刻意不在 module load 時掃孤兒——此時 progress 可能尚未 hydrate
  // （本地空、server 有資料），拿殘缺的 storageNotes 掃會誤刪合法釘選並
  // persist（S9-A 驗收根因 A 的次要 race）。孤兒清理交給 hydrate 與
  // mutation 的 progress-change 路徑。
}

/* ── window bridge（跨 React island 單例保證） ── */
if (typeof window !== 'undefined' && !window.__uepStoragePins) {
  window.__uepStoragePins = uepStoragePins;
}

/** 取全域單例（優先 window bridge，SSR fallback 為 module 實例） */
export function getPinnedStore(): typeof uepStoragePins {
  if (typeof window !== 'undefined' && window.__uepStoragePins) {
    return window.__uepStoragePins;
  }
  return uepStoragePins;
}
