/**
 * 訪客可用檔案清單的重建。
 *
 * 後台寫入的回應帶 `publicRefsStale: true` 時，受影響的圖片與音檔在重建前
 * 對訪客不可用。所有寫入點把回應交給 `trackPublicRefs`／`notePublicRefs`，
 * 這裡負責分批呼叫重建端點直到完成；同一時間只跑一輪。
 */

/* global Storage */

import { getApiBase } from '../../lib/apiBase';

const ENDPOINT = '/api/admin/public-refs/backfill';
/**
 * 尚未完成的工作，依目標 API 分開記錄：換頁或重新整理後接著跑，切換環境
 * 後不會拿另一邊的待辦來跑。
 */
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
  /** 上述完整重建的目標 API */
  lastFullBase: string | null;
  /** 已排定稍後再補跑一輪 */
  recheckPending: boolean;
}

const INITIAL: PublicRefsState = {
  phase: 'idle',
  full: false,
  processed: 0,
  error: null,
  lastFullAt: null,
  lastFullBase: null,
  recheckPending: false,
};

let state: PublicRefsState = INITIAL;
const listeners = new Set<() => void>();
let current: Promise<boolean> | null = null;
interface Round {
  base: string;
  full: boolean;
}

/** 進行中又被要求時，結束後再跑一輪 */
let queued: Round | null = null;
let lastFailed: Round | null = null;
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

interface Pending {
  /** 尚未跑完的一輪 */
  run?: { full: boolean };
  /** 排定的補跑時間 */
  recheckAt?: number;
}

function readPending(): Record<string, Pending> {
  const raw = storage()?.getItem(PENDING_KEY);
  if (!raw) return {};
  try {
    const value = JSON.parse(raw) as unknown;
    if (value && typeof value === 'object') {
      return value as Record<string, Pending>;
    }
  } catch {
    // 落到下方
  }
  // 無法辨認的舊紀錄：當成目前環境有一輪補缺沒跑完
  return { [getApiBase()]: { run: { full: false } } };
}

function updatePending(base: string, change: (entry: Pending) => void): void {
  const all = readPending();
  const entry = all[base] ?? {};
  change(entry);
  if (entry.run || entry.recheckAt !== undefined) all[base] = entry;
  else delete all[base];
  if (Object.keys(all).length === 0) storage()?.removeItem(PENDING_KEY);
  else storage()?.setItem(PENDING_KEY, JSON.stringify(all));
}

/** 重建途中切換了環境：停下來，待辦留給原本的環境 */
class TargetChangedError extends Error {}

/** 使用者取消了這一輪 */
class CancelledError extends Error {}

/** 每次取消遞增；開始後值變了的那一輪要停下 */
let cancellations = 0;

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

async function runBatches({ base, full }: Round): Promise<void> {
  const mine = cancellations;
  const checkCancelled = () => {
    if (cancellations !== mine) throw new CancelledError();
  };
  let cursor: string | null = null;
  let retries = 0;
  let processed = 0;
  for (let i = 0; i < MAX_BATCHES; i++) {
    checkCancelled();
    // proxy 依當下的 cookie 決定目標，每一批送出前都要確認沒有換
    if (getApiBase() !== base) throw new TargetChangedError();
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
    // 取消時還在路上的那一批，結果不再採用
    checkCancelled();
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

/** 計時器可能略早觸發 */
const TIMER_SLACK_MS = 1000;

async function drain(first: Round, manual: boolean): Promise<boolean> {
  let next: Round | null = first;
  let completed = true;
  while (next) {
    const round: Round = next;
    queued = null;
    const startedAt = Date.now();
    const mine = cancellations;
    set({ phase: 'running', full: round.full, processed: 0, error: null });
    try {
      await runBatches(round);
      completed = true;
    } catch (error) {
      if (
        error instanceof TargetChangedError ||
        error instanceof CancelledError ||
        cancellations !== mine
      ) {
        completed = false;
        set({ phase: 'idle' });
        next = queued;
        continue;
      }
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
    updatePending(round.base, (entry) => {
      // 同一目標還有排隊的一輪時，紀錄改記那一輪，關分頁也不會漏掉
      if (queued?.base === round.base) entry.run = { full: queued.full };
      else delete entry.run;
      // 排定時間之後才開始的一輪，等同已經補跑過
      if ((entry.recheckAt ?? Infinity) <= startedAt + TIMER_SLACK_MS) {
        delete entry.recheckAt;
      }
    });
    if (round.full) {
      set({ lastFullAt: Date.now(), lastFullBase: round.base });
    }
    next = queued;
  }
  if (completed) set({ phase: 'done' });
  return completed;
}

/**
 * 要求重建。`full` 為完整重建，否則只補缺。回傳本輪（含排隊的後續輪）是否
 * 成功完成。
 */
export function requestPublicRefsRebuild(
  options: { full?: boolean; manual?: boolean } = {}
): Promise<boolean> {
  const base = getApiBase();
  const full = options.full === true;
  if (current) {
    queued = {
      base,
      full: full || (queued?.base === base && queued.full),
    };
    updatePending(base, (entry) => {
      entry.run = { full: full || entry.run?.full === true };
    });
    return current;
  }
  // 中斷過的完整重建，續跑時仍是完整重建
  const round = {
    base,
    full: full || readPending()[base]?.run?.full === true,
  };
  updatePending(base, (entry) => {
    entry.run = { full: round.full };
  });
  current = drain(round, options.manual === true).finally(() => {
    current = null;
  });
  return current;
}

let recheckTimer: ReturnType<typeof setTimeout> | null = null;

function clearRecheckTimer(): void {
  if (recheckTimer) clearTimeout(recheckTimer);
  recheckTimer = null;
  if (state.recheckPending) set({ recheckPending: false });
}

function armRecheck(base: string, delayMs: number): void {
  clearRecheckTimer();
  set({ recheckPending: true });
  recheckTimer = setTimeout(() => {
    recheckTimer = null;
    set({ recheckPending: false });
    // 環境已切換就不跑，紀錄留給原本的環境
    if (getApiBase() === base) {
      void requestPublicRefsRebuild({ manual: true });
    }
  }, delayMs);
}

/** 停掉進行中與排隊的重建，並清掉目前環境的待辦與排定的補跑 */
export function cancelPublicRefsRebuild(): void {
  cancellations += 1;
  queued = null;
  clearRecheckTimer();
  updatePending(getApiBase(), (entry) => {
    delete entry.run;
    delete entry.recheckAt;
  });
  set({ phase: 'idle', processed: 0, error: null });
}

/** 取消目前環境排定的補跑 */
export function cancelPublicRefsRecheck(): void {
  clearRecheckTimer();
  updatePending(getApiBase(), (entry) => {
    delete entry.recheckAt;
  });
}

/**
 * 排定稍後再補跑一輪。計時不隨後台分頁切換而取消；分頁關掉時留在紀錄裡，
 * 下次進後台補上。
 */
export function schedulePublicRefsRecheck(delayMs: number): void {
  const base = getApiBase();
  updatePending(base, (entry) => {
    entry.recheckAt = Date.now() + delayMs;
  });
  armRecheck(base, delayMs);
}

export function retryPublicRefs(): Promise<boolean> {
  if (lastFailed && lastFailed.base !== getApiBase()) {
    set({ phase: 'idle', error: null });
    return Promise.resolve(false);
  }
  return requestPublicRefsRebuild({
    full: lastFailed?.full === true,
    manual: true,
  });
}

/** 上次沒跑完或沒補跑到的，接著做 */
export function resumePublicRefs(): void {
  const base = getApiBase();
  const entry = readPending()[base];
  if (!entry) return;
  const remaining =
    entry.recheckAt === undefined ? null : entry.recheckAt - Date.now();
  if (remaining !== null && remaining > 0) armRecheck(base, remaining);
  const overdue = remaining !== null && remaining <= 0;
  if (!current && (entry.run || overdue)) void requestPublicRefsRebuild();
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
  clearRecheckTimer();
  state = INITIAL;
  current = null;
  queued = null;
  lastFailed = null;
  listeners.clear();
  storage()?.removeItem(PENDING_KEY);
  if (delay) wait = delay;
}
