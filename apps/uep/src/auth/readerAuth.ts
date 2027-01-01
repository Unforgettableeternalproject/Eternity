/**
 * UEP 讀者帳號 — 客戶端 session 管理（Epic 2 S5）
 *
 * 跨 island 共享模式沿用 progressStore：module singleton +
 * `window.__uepReaderAuth` bridge + `uep:auth-change` CustomEvent。
 *
 * token 存 localStorage（讀者帳號只保護閱讀進度，敏感度低；
 * admin 仍走 httpOnly cookie + SSR proxy，兩套完全分離）。
 *
 * 登入/註冊成功後自動把 progressStore 的 adapter 切成 ServerAdapter
 * （伺服器優先合併——遠端有資料則覆蓋本地；遠端為空**只有在全新帳號**
 * 時才上傳本地，見 `RemoteLoadResult`）。
 */

import {
  LocalStorageAdapter,
  normalizeState,
  PROGRESS_STORAGE_KEY,
} from '../progress/adapters';
import { getProgressManager } from '../progress/progressStore';
import { ServerAdapter } from '../progress/serverAdapter';
import type { ProgressState } from '../progress/types';
import { getApiBase } from '../lib/apiBase';
import {
  mediaTokenExpiry,
  MEDIA_TOKEN_REFRESH_MARGIN_MS,
} from '../lib/mediaUrl';
import {
  confirmRestrictionForCleanup,
  confirmRestrictionForLogout,
  GUEST_SNAPSHOT_KEY,
  holdGuestRecords,
  isGuestView,
  purgeLocalProgress,
  READER_SESSION_KEY,
} from '../lib/viewerState';

export { READER_SESSION_KEY };

/** 未登入訪客的統一稱呼（與 Worker uep-alias.ts 對齊） */
export const GUEST_ALIAS = '初入世界的朋友';

/** 觀測者印記持有者的顯示前綴（與 Worker uep-alias.ts 對齊） */
export const WITNESSED_PREFIX = '已見證的';

/**
 * 訪客足跡快照的 localStorage key（2026-08-12 訪客獨立實體）。
 *
 * 訪客與帳號是兩個身分：**以既有帳號登入**時先把訪客的本地進度存進
 * 這把 key，登出時原樣還原——帳號進度以帳號為主、不繼承訪客；
 * **註冊新帳號**則相反：訪客進度被新帳號繼承（setAdapter 的 absent
 * 分支上傳），快照清除，之後登出以全新訪客看待。
 *
 * 環境隔離比照 session key。
 */
export { GUEST_SNAPSHOT_KEY };

/** auth 狀態變更事件名稱 */
export const AUTH_CHANGE_EVENT = 'uep:auth-change';

const API_BASE = getApiBase();

export interface ReaderSession {
  token: string;
  username: string;
  alias: string;
  observerEver: boolean;
  /** 資產網址用的短效 token（`?mt=`） */
  mediaToken?: string;
}

export interface AuthResult {
  ok: boolean;
  error?: string;
}

type Listener = (session: ReaderSession | null) => void;

declare global {
  interface Window {
    __uepReaderAuth?: typeof uepReaderAuth;
  }
}

/* ── module-level 狀態 ── */
let session: ReaderSession | null = loadSessionSync();
let serverAdapter: ServerAdapter | null = null;
const listeners: Listener[] = [];

function loadSessionSync(): ReaderSession | null {
  if (typeof window === 'undefined' || !window.localStorage) return null;
  try {
    const raw = window.localStorage.getItem(READER_SESSION_KEY);
    if (!raw) return null;
    const obj = JSON.parse(raw) as Partial<ReaderSession>;
    if (
      typeof obj.token !== 'string' ||
      typeof obj.username !== 'string' ||
      typeof obj.alias !== 'string'
    )
      return null;
    return {
      token: obj.token,
      username: obj.username,
      alias: obj.alias,
      observerEver: obj.observerEver === true,
      ...(typeof obj.mediaToken === 'string'
        ? { mediaToken: obj.mediaToken }
        : {}),
    };
  } catch {
    return null;
  }
}

function persistSession(): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    if (session) {
      window.localStorage.setItem(READER_SESSION_KEY, JSON.stringify(session));
    } else {
      window.localStorage.removeItem(READER_SESSION_KEY);
    }
  } catch {
    // localStorage 不可用時靜默——auth 只影響同步，不阻斷閱讀
  }
}

/**
 * 訪客目前的進度。記住的限制狀態還是「開啟」時，store 裡是空白的初始值，
 * 真正的足跡（如果有）只在本機鏡像裡。
 */
function guestProgress(): ProgressState | null {
  return isGuestView()
    ? new LocalStorageAdapter().loadSync()
    : getProgressManager().getState();
}

/** 登入前把訪客的本地進度存成快照（整份 JSON，失敗靜默——不阻斷登入） */
function saveGuestSnapshot(): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  const state = guestProgress();
  if (!state) return;
  try {
    window.localStorage.setItem(GUEST_SNAPSHOT_KEY, JSON.stringify(state));
  } catch {
    // 寫不進去就當沒有快照，登出時退回歸零（原行為）
  }
}

/** 取出並**消費**訪客快照（讀完即刪；毀損或缺失回 null） */
function takeGuestSnapshot(): ProgressState | null {
  if (typeof window === 'undefined' || !window.localStorage) return null;
  try {
    const raw = window.localStorage.getItem(GUEST_SNAPSHOT_KEY);
    window.localStorage.removeItem(GUEST_SNAPSHOT_KEY);
    if (!raw) return null;
    return normalizeState(JSON.parse(raw));
  } catch {
    return null;
  }
}

/**
 * 確認不了限制狀態時的登出：本機鏡像換成訪客快照（帳號的足跡不留下），
 * 快照本身保留，之後確定開啟時由既有的作廢流程處理。
 */
function keepGuestMirror(): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    const snapshot = window.localStorage.getItem(GUEST_SNAPSHOT_KEY);
    if (snapshot) {
      window.localStorage.setItem(PROGRESS_STORAGE_KEY, snapshot);
    } else {
      window.localStorage.removeItem(PROGRESS_STORAGE_KEY);
    }
    holdGuestRecords();
  } catch {
    // localStorage 不可用時本來就沒有紀錄
  }
}

/** 清除訪客快照（註冊時：訪客身分已被新帳號繼承，不留還原點） */
function clearGuestSnapshot(): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.removeItem(GUEST_SNAPSHOT_KEY);
  } catch {
    // 靜默
  }
}

function notify(): void {
  listeners.forEach((fn) => fn(session));
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent<ReaderSession | null>(AUTH_CHANGE_EVENT, {
        detail: session,
      })
    );
  }
}

let accountProgress: Promise<void> = Promise.resolve();

/** 建立 ServerAdapter 並切換 progressStore 的儲存層 */
function attachServerAdapter(): Promise<void> {
  accountProgress = connectServerAdapter();
  return accountProgress;
}

async function connectServerAdapter(): Promise<void> {
  // 同 logout：舊 adapter 的殘留進度要在換掉它之前送完
  await serverAdapter?.destroy();
  serverAdapter = new ServerAdapter({
    apiBase: API_BASE,
    getToken: () => session?.token ?? null,
    onAuthExpired: () => {
      // token 過期：清 session、退回本地儲存（鏡像是新的，無縫）
      void uepReaderAuth.logout(true);
    },
    onProgressConflict: () => {
      /* PUT 撞版本（409）：伺服器上的進度在我們讀取之後被改寫過。
         交給 hydrateConflict() 分辨兩種來歷並收斂（2026-08-12 取代
         「一律 hydrateAuthoritative 覆蓋」——那會讓輸掉 CAS 的裝置被
         另一台裝置的較少進度整包蓋掉，且把跨裝置同步誤報成管理者）：
         - 遠端空 ＝ admin 重置 → 伺服器為準歸零、不推回
         - 遠端非空 ＝ 並行寫入 → 全量聯集合併後重新上傳，不掉進度

         toast 等收斂結果出來才發：來歷不同措辭不同，讀不到伺服器
         （unavailable）則什麼都沒發生，不該打擾。 */
      /* hydrate 完再 refresh：progress 的 observerEver 已由 meta 校正成
         伺服器值，但顯示用的「已見證的」前綴讀的是 session。admin 若
         **清除**了印記，session 仍是舊的 true，得靠 /auth/me 下修。
         （反向的「印記剛落下」由下方 progress 訂閱即時升級，不需等這裡。） */
      void getProgressManager()
        .hydrateConflict()
        .then((outcome) => {
          if (outcome === 'unavailable') return;
          void uepReaderAuth.refresh();
          window.__uepToastManager?.info(
            outcome === 'reset'
              ? '閱讀進度已由管理者更新。'
              : '已合併另一個裝置的閱讀進度。'
          );
        });
    },
    onRevMissing: () => {
      /* 想上傳但手上沒有伺服器版本號（初次 GET 失敗過）。ServerAdapter
         已經放棄這次上傳——沒有 rev 只能走時間戳弱鎖，那條路擋不住
         admin 的寫入。這裡補一次權威 hydrate 取回 rev 並以伺服器為準
         收斂，之後的 mutation 就能正常做 CAS。

         刻意不 toast：對使用者而言什麼都沒發生（本地鏡像一路是新的），
         這只是背景的同步重試，不是「管理者改了你的進度」。
         hydrate 若也失敗，rev 維持 null，下一次 mutation 會再觸發一次。 */
      void getProgressManager().hydrateAuthoritative();
    },
  });
  await getProgressManager().setAdapter(serverAdapter);
}

/** 呼叫 auth API 的共用包裝 */
async function postJson<T>(
  path: string,
  body: unknown
): Promise<{ status: number; ok: boolean; data?: T; error?: string }> {
  try {
    const res = await fetch(`${API_BASE}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = (await res.json()) as {
      ok: boolean;
      data?: T;
      error?: string;
    };
    return {
      status: res.status,
      ok: json.ok,
      data: json.data,
      error: json.error,
    };
  } catch {
    return { status: 0, ok: false, error: '無法連線至記錄服務' };
  }
}

interface AuthResponseData {
  token: string;
  username: string;
  alias: string;
  observerEver: boolean;
  mediaToken?: string;
}

let mediaRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let pendingRefresh: Promise<void> | null = null;

/** 在 media token 到期前重打一次 me 換新的 */
function scheduleMediaRefresh(): void {
  if (mediaRefreshTimer) clearTimeout(mediaRefreshTimer);
  mediaRefreshTimer = null;
  if (typeof window === 'undefined' || !session?.mediaToken) return;
  const delay =
    mediaTokenExpiry(session.mediaToken) -
    MEDIA_TOKEN_REFRESH_MARGIN_MS -
    Date.now();
  if (delay <= 0) return;
  mediaRefreshTimer = setTimeout(() => void uepReaderAuth.refresh(), delay);
}

async function fetchProfile(token: string): Promise<void> {
  try {
    const res = await fetch(`${API_BASE}/api/uep/auth/me`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    // 回應回來前已登出或換了帳號：結果作廢
    if (session?.token !== token) return;
    if (res.status === 401) {
      await uepReaderAuth.logout(true);
      return;
    }
    if (!res.ok) return; // 暫時性錯誤：維持現狀
    const json = (await res.json()) as {
      ok: boolean;
      data?: Omit<AuthResponseData, 'token'>;
    };
    if (json.ok && json.data && session?.token === token) {
      const { username, alias, observerEver, mediaToken } = json.data;
      session = {
        ...session,
        username,
        alias,
        observerEver,
        ...(mediaToken ? { mediaToken } : {}),
      };
      persistSession();
      scheduleMediaRefresh();
      notify();
    }
  } catch {
    // 離線：維持現狀
  }
}

function applyAuthData(data: AuthResponseData): void {
  session = {
    token: data.token,
    username: data.username,
    alias: data.alias,
    observerEver: data.observerEver,
    ...(data.mediaToken ? { mediaToken: data.mediaToken } : {}),
  };
  persistSession();
  scheduleMediaRefresh();
  notify();
}

let pendingLogout: Promise<void> | null = null;

/**
 * 登出：清 session、進度退回 LocalStorageAdapter 並**清空本機進度**。
 *
 * 本機進度為何要清：ServerAdapter 一路
 * write-through 本地鏡像，登出後那份鏡像仍完整保有上一位登入者的
 * flags／完成頁／便條／閱讀時數。共用瀏覽器的下一位訪客會直接繼承
 * 別人的閱讀足跡——這是隱私缺口，優先於「同一人登出再登入很無縫」。
 *
 * 清資料前先確認限制開關（`confirmRestrictionForLogout`，有逾時上限）：
 * 記住的值可能過期，而下面的清除收不回來。
 *
 * ⚠️ **四個步驟的順序不可對調**，每一步都在擋一個具體事故：
 * 1. `destroy()` 先跑——它會 flush 殘留進度，此時 token 仍有效，
 *    這些資料屬於原帳號，本來就該上傳。**必須 await**：flush 走 promise
 *    鏈，不等的話 PUT 醒來時第 2 步已經把 session 清掉，`getToken()` 回
 *    null，殘留進度會被當成「已登出」丟棄。
 * 2. 清 session。**必須在 reset 之前**：`flush()` 靠 `getToken()` 回 null
 *    才放棄上傳，順序反過來會把重置後的空進度 PUT 上去，
 *    **直接清空伺服器上的帳號進度**。
 * 3. 換 LocalStorageAdapter，且 `hydrate: false`——下一步就要清掉帳號
 *    足跡，讀回舊帳號鏡像只是白做工兼畫面閃爍。
 *    （這步同時遞增 adapter 世代，讓仍在飛的舊 hydrate 結果作廢。）
 * 4. 清掉帳號足跡，此時 persist 走的已是本地 adapter，安全。有訪客
 *    快照（登入前存的）就整份還原——訪客與帳號是兩個身分，登出回到
 *    登入前的訪客；沒有快照（註冊繼承、或登入前本來就乾淨）則
 *    `reset({ keepObserverEver: false })` 歸零。**帳號的印記不可留在
 *    裝置上**——快照裡的印記是訪客自己的、先於登入存在，不在此限；
 *    reset 分支則必須清，詳見 `progressStore.reset()` 的註解。
 *
 *    第 4 步依確認結果分三路：確定開啟——歸零並刪掉鏡像與快照（訪客不保存
 *    進度）；只剩記住的「開啟」而確認不了——鏡像換成訪客快照、快照保留，
 *    之後確定開啟時補作廢；其餘照上述的還原或歸零。
 *
 * @param expired token 過期觸發時為 true（UI 可顯示不同訊息）
 */
async function performLogout(expired: boolean): Promise<void> {
  // 要在 destroy 之前問完：destroy 與清 session 之間不插入等待
  const restriction = await confirmRestrictionForLogout();
  const flushed = await serverAdapter?.destroy();
  serverAdapter = null;
  session = null;
  persistSession();
  scheduleMediaRefresh();
  const progress = getProgressManager();
  await progress.setAdapter(new LocalStorageAdapter(), { hydrate: false });
  if (restriction === 'on') {
    // 限制開啟時訪客沒有進度：開啟前存的快照不還原，本機鏡像整份刪掉
    progress.reset({ keepObserverEver: false });
    purgeLocalProgress();
  } else if (isGuestView()) {
    // 只剩記住的「開啟」而確認不了：store 不落地，直接整理本機鏡像
    progress.reset({ keepObserverEver: false });
    keepGuestMirror();
  } else {
    const guestSnapshot = takeGuestSnapshot();
    if (guestSnapshot) {
      progress.restoreSnapshot(guestSnapshot);
    } else {
      progress.reset({ keepObserverEver: false });
    }
  }
  notify();
  if (typeof window !== 'undefined') {
    if (expired) {
      window.__uepToastManager?.info('記錄憑證已過期，請重新登入。');
    }
    /* 第 1 步的 flush 連試三次都沒送出去。第 4 步的 reset 已經把本地鏡像
       清掉（隱私），這份進度不會再有任何補送機會——靜默吞掉的話，使用者
       下次登入只會發現最後幾分鐘的閱讀莫名消失。 */
    if (flushed === false) {
      window.__uepToastManager?.warning(
        '最後一段閱讀進度沒能同步到伺服器，下次登入可能會少一小段。'
      );
    }
  }
}

/* ── 公開 API ── */
export const uepReaderAuth = {
  /** 目前 session（null = 訪客） */
  getSession(): ReaderSession | null {
    return session;
  },

  /** 是否已登入 */
  isLoggedIn(): boolean {
    return session !== null;
  },

  /**
   * 顯示用代稱：訪客 → 「初入世界的朋友」；
   * 有觀測者印記的註冊者 → 「已見證的」+ 代稱。
   */
  displayAlias(): string {
    if (!session) return GUEST_ALIAS;
    return session.observerEver
      ? `${WITNESSED_PREFIX}${session.alias}`
      : session.alias;
  },

  /** 隨機 roll 一個代稱（註冊 UI 的重 roll 按鈕） */
  async rollAlias(): Promise<string | null> {
    try {
      const res = await fetch(`${API_BASE}/api/uep/alias/roll`);
      const json = (await res.json()) as {
        ok: boolean;
        data?: { alias: string };
      };
      return json.ok && json.data ? json.data.alias : null;
    } catch {
      return null;
    }
  },

  /** 註冊；成功後自動登入並切換 ServerAdapter */
  async register(input: {
    username: string;
    password: string;
    email?: string;
    alias?: string;
  }): Promise<AuthResult> {
    const confirmation = confirmRestrictionForCleanup();
    const res = await postJson<AuthResponseData>(
      '/api/uep/auth/register',
      input
    );
    if (!res.ok || !res.data) {
      return { ok: false, error: res.error || '註冊失敗' };
    }
    const restriction = await confirmation;
    /* 訪客進度由新帳號繼承（setAdapter 的 absent 分支上傳），身分被
       消費掉——不留還原點，之後登出以全新訪客看待 */
    if (restriction === 'on') {
      // 限制開啟時訪客沒有進度，新帳號從乾淨狀態開始
      getProgressManager().reset({ keepObserverEver: false });
    } else if (isGuestView()) {
      // 確認不了而 store 是空白的：從本機鏡像接手可繼承的進度
      const inherited = guestProgress();
      if (inherited) getProgressManager().restoreSnapshot(inherited);
    }
    /* 開啟時快照本該作廢，否則已被新帳號接手；留著會在之後登出時還原到
       裝置上，讓下一個帳號再繼承一次 */
    clearGuestSnapshot();
    applyAuthData(res.data);
    await attachServerAdapter();
    return { ok: true };
  },

  /** 登入；成功後切換 ServerAdapter（伺服器優先合併） */
  async login(username: string, password: string): Promise<AuthResult> {
    const confirmation = confirmRestrictionForCleanup();
    const res = await postJson<AuthResponseData>('/api/uep/auth/login', {
      username,
      password,
    });
    if (!res.ok || !res.data) {
      return { ok: false, error: res.error || '登入失敗' };
    }
    const restriction = await confirmation;
    /* 既有帳號：進度以帳號為主、不繼承訪客——先把訪客足跡存成快照，
       登出時原樣還原（此刻 session 必為 null，state 就是訪客的） */
    if (restriction !== 'on') saveGuestSnapshot();
    applyAuthData(res.data);
    await attachServerAdapter();
    return { ok: true };
  },

  /** 登出；並行的呼叫共用同一次（多個來源可能同時發現 token 過期） */
  logout(expired = false): Promise<void> {
    if (expired && !session) return pendingLogout ?? Promise.resolve();
    pendingLogout ??= performLogout(expired).finally(() => {
      pendingLogout = null;
    });
    return pendingLogout;
  },

  /**
   * 以既有 token 重新驗證並更新使用者資訊（頁面載入時呼叫）。
   * token 失效時自動登出。
   */
  async refresh(): Promise<void> {
    if (!session) return;
    pendingRefresh ??= fetchProfile(session.token).finally(() => {
      pendingRefresh = null;
    });
    await pendingRefresh;
  },

  /** 帳號進度載入完成（訪客立即完成） */
  whenProgressLoaded(): Promise<void> {
    return accountProgress;
  },

  /** 訂閱 auth 狀態變更，回傳取消訂閱函式 */
  subscribe(listener: Listener): () => void {
    listeners.push(listener);
    return () => {
      const i = listeners.indexOf(listener);
      if (i > -1) listeners.splice(i, 1);
    };
  },
};

/* ── window bridge（跨 React island 單例保證） ── */
if (typeof window !== 'undefined' && !window.__uepReaderAuth) {
  window.__uepReaderAuth = uepReaderAuth;
  // 已有 session：頁面載入即接上 ServerAdapter + 背景驗證 token
  if (session) {
    scheduleMediaRefresh();
    void attachServerAdapter().then(() => uepReaderAuth.refresh());
  }
  // 印記即時同步：觀測者印記的事實來源在 progress store（切視角當下寫入），
  // session 只是快照——這裡訂閱 store，印記一落下就同步進 session 並通知消費端，
  // 「已見證的」前綴與識別證印記列不用等 refresh/重載。
  getProgressManager().subscribe((state) => {
    if (session && state.observerEver && !session.observerEver) {
      session = { ...session, observerEver: true };
      persistSession();
      notify();
    }
  });
}

/** 取得全域單例（優先 window bridge，SSR fallback 為 module 實例） */
export function getReaderAuth(): typeof uepReaderAuth {
  if (typeof window !== 'undefined' && window.__uepReaderAuth) {
    return window.__uepReaderAuth;
  }
  return uepReaderAuth;
}
