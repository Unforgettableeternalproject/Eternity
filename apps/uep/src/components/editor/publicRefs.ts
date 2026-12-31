/**
 * 訪客可用檔案清單的重建。
 *
 * 後台寫入的回應帶 `publicRefsStale: true` 時，受影響的圖片與音檔在重建前
 * 對訪客不可用。所有寫入點把回應交給 `trackPublicRefs`／`notePublicRefs`，
 * 這裡負責分批呼叫重建端點直到完成；同一時間只跑一輪。
 */

/* global Storage */

const ENDPOINT = '/api/admin/public-refs/backfill';
/** 尚有未完成的重建：換頁或重新整理後接著跑 */
const PENDING_KEY = 'uep-public-refs-pending';
/** 同一批連續被其他寫入作廢的次數上限 */
const MAX_RETRY = 8;
const RETRY_DELAY_MS = 800;
/** 單輪批次上限，避免回應異常時無止盡呼叫 */
const MAX_BATCHES = 5000;

export interface PublicRefsState {
  phase: 'idle' | 'running' | 'done' | 'error';
  /** 本輪是否為完整重建 */
  full: boolean;
  processed: number;
  error: string | null;
  /** 這個分頁內最後一次完整重建完成的時間 */
  lastFullAt: number | null;
  /** 已排定稍後再補跑一輪 */
  recheckPending: boolean;
}

const INITIAL: PublicRefsState = {
  phase: 'idle',
  full: false,
  processed: 0,
  error: null,
  lastFullAt: null,
  recheckPending: false,
};

let state: PublicRefsState = INITIAL;
const listeners = new Set<() => void>();
let current: Promise<boolean> | null = null;
/** 進行中又被要求時，結束後再跑一輪 */
let queued: { full: boolean } | null = null;
let lastFailed = { full: false };
let wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function set(patch: Partial<PublicRefsState>) {
  state = { ...state, ...patch };
  listeners.forEach((listener) => listener());
}

export const getPublicRefsState = () => state;

export function subscribePublicRefs(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

const markPending = () => storage()?.setItem(PENDING_KEY, '1');

class BackfillError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
  }
}

interface BatchResult {
  processed: number;
  cursor: string | null;
  done: boolean;
  retry?: boolean;
}

async function runBatches(full: boolean): Promise<void> {
  let cursor: string | null = null;
  let retries = 0;
  let processed = 0;
  for (let i = 0; i < MAX_BATCHES; i++) {
    const res: Response = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ onlyMissing: !full, ...(cursor && { cursor }) }),
    });
    const body = (await res.json().catch(() => null)) as {
      ok?: boolean;
      data?: BatchResult;
      error?: string;
    } | null;
    if (!res.ok || !body?.ok || !body.data) {
      throw new BackfillError(body?.error || `HTTP ${res.status}`, res.status);
    }
    const data = body.data;
    processed += data.processed;
    set({ processed });
    if (data.done) return;
    cursor = data.cursor;
    if (data.retry) {
      if (++retries > MAX_RETRY) {
        throw new BackfillError('內容持續變動中，請稍後再試', 409);
      }
      await wait(RETRY_DELAY_MS);
    } else {
      retries = 0;
    }
  }
  throw new BackfillError('批次數量異常', 500);
}

async function drain(full: boolean, manual: boolean): Promise<boolean> {
  let next: { full: boolean } | null = { full };
  while (next) {
    const round: { full: boolean } = next;
    queued = null;
    set({ phase: 'running', full: round.full, processed: 0, error: null });
    try {
      await runBatches(round.full);
    } catch (error) {
      lastFailed = round;
      const status = error instanceof BackfillError ? error.status : 0;
      // 沒有管理權限的宿主或登入過期：自動觸發不打擾使用者
      const quiet = !manual && (status === 401 || status === 403);
      set({
        phase: quiet ? 'idle' : 'error',
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
    if (round.full) set({ lastFullAt: Date.now() });
    next = queued;
  }
  storage()?.removeItem(PENDING_KEY);
  set({ phase: 'done' });
  return true;
}

/**
 * 要求重建。`full` 為完整重建，否則只補缺。回傳本輪（含排隊的後續輪）是否
 * 成功完成。
 */
export function requestPublicRefsRebuild(
  options: { full?: boolean; manual?: boolean } = {}
): Promise<boolean> {
  const full = options.full === true;
  markPending();
  if (current) {
    queued = { full: full || queued?.full === true };
    return current;
  }
  current = drain(full, options.manual === true).finally(() => {
    current = null;
  });
  return current;
}

let recheckTimer: ReturnType<typeof setTimeout> | null = null;

export function cancelPublicRefsRecheck(): void {
  if (recheckTimer) clearTimeout(recheckTimer);
  recheckTimer = null;
  if (state.recheckPending) set({ recheckPending: false });
}

/** 排定稍後再補跑一輪；計時不隨後台分頁切換而取消 */
export function schedulePublicRefsRecheck(delayMs: number): void {
  cancelPublicRefsRecheck();
  set({ recheckPending: true });
  recheckTimer = setTimeout(() => {
    recheckTimer = null;
    set({ recheckPending: false });
    void requestPublicRefsRebuild({ manual: true });
  }, delayMs);
}

export function retryPublicRefs(): Promise<boolean> {
  return requestPublicRefsRebuild({ full: lastFailed.full, manual: true });
}

/** 上次沒跑完時接著補缺 */
export function resumePublicRefs(): void {
  if (!current && storage()?.getItem(PENDING_KEY)) {
    void requestPublicRefsRebuild();
  }
}

/** 寫入端點的回應內容；需要重建時在背景啟動 */
export function notePublicRefs(body: unknown): void {
  if (
    (body as { publicRefsStale?: unknown } | null)?.publicRefsStale === true
  ) {
    void requestPublicRefsRebuild();
  }
}

/**
 * 包住寫入請求的 fetch。讀取回應副本後原樣交回，呼叫端照舊處理。
 */
export async function trackPublicRefs(
  request: Promise<Response>
): Promise<Response> {
  const response = await request;
  try {
    notePublicRefs(await response.clone().json());
  } catch {
    // 回應沒有 JSON 本體
  }
  return response;
}

/** 測試用：回到初始狀態 */
export function resetPublicRefs(delay?: (ms: number) => Promise<void>): void {
  cancelPublicRefsRecheck();
  state = INITIAL;
  current = null;
  queued = null;
  lastFailed = { full: false };
  listeners.clear();
  storage()?.removeItem(PENDING_KEY);
  if (delay) wait = delay;
}
