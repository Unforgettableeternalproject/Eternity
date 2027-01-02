/**
 * 逐批寄送。狀態放在模組層級：切換分頁籤不會中斷，也確保同一時間只有一個
 * 送下一批的請求在進行。
 */
import { currentTarget } from '../visibility/targetEnv';

import {
  sendNext,
  type CampaignSummary,
  type MailResult,
  type Quota,
  type SendReport,
} from './mailApi';
import {
  cronResumes,
  errorText,
  isKnownError,
  OUTCOME_ACTION,
  OUTCOME_TEXT,
  RETRY_DELAYS_MS,
} from './mailLogic';

/** 發起寄送當下的環境；之後切換環境也不會改變 */
export interface Origin {
  base: string;
  label: string;
}

export interface RunnerState {
  origin: Origin | null;
  campaignId: string | null;
  /** 開始寄送時的主旨，第一批回覆前的提示用 */
  subject: string;
  phase: 'idle' | 'running' | 'waiting' | 'stopped' | 'done';
  message: string | null;
  campaign: CampaignSummary | null;
  quota: Quota | null;
  /** 停下原因的錯誤碼，供整頁狀態判斷 */
  error: string | null;
  /** 伺服器資料可能已經改變時遞增 */
  revision: number;
}

const IDLE: RunnerState = {
  origin: null,
  campaignId: null,
  subject: '',
  phase: 'idle',
  message: null,
  campaign: null,
  quota: null,
  error: null,
  revision: 0,
};

let state = IDLE;
let generation = 0;
let inFlight: Promise<MailResult<SendReport>> | null = null;
let wake: (() => void) | null = null;
const listeners = new Set<() => void>();

function set(next: Partial<RunnerState>) {
  state = { ...state, ...next };
  listeners.forEach((listener) => listener());
}

export const getRunnerState = () => state;

export function subscribeRunner(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export const isSending = (s: RunnerState = state) =>
  s.phase === 'running' || s.phase === 'waiting';

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    wake = () => {
      clearTimeout(timer);
      resolve();
    };
  });

export const TARGET_CHANGED = 'target_changed';

const halt = (message: string, error: string | null = null) =>
  set({ phase: 'stopped', message, error });

async function loop(mine: number, id: string, base: string) {
  let attempt = 0;
  for (;;) {
    // 停止後立刻重新開始時，先等上一個請求回來
    if (inFlight) await inFlight;
    if (mine !== generation) return;
    if (currentTarget().base !== base) {
      halt('目標環境已經切換，已停止寄送。', TARGET_CHANGED);
      return;
    }
    set({ phase: 'running', message: null });

    const request = sendNext(id).catch(
      (error): MailResult<SendReport> => ({ ok: false, error: String(error) })
    );
    inFlight = request;
    const res = await request;
    if (inFlight === request) inFlight = null;
    if (mine !== generation) {
      set({ revision: state.revision + 1 });
      return;
    }

    let reason: string;
    if (res.ok && res.data) {
      const { outcome, campaign, quota } = res.data;
      set({ campaign, quota, revision: state.revision + 1 });
      const action = OUTCOME_ACTION[outcome] ?? 'stop';
      if (action === 'continue') {
        attempt = 0;
        continue;
      }
      reason = OUTCOME_TEXT[outcome] ?? `無法辨識的回覆：${outcome}`;
      if (action === 'finish') {
        set({ phase: 'done', message: reason });
        return;
      }
      if (action === 'stop') {
        halt(reason);
        return;
      }
    } else {
      set({ revision: state.revision + 1 });
      if (isKnownError(res.error)) {
        halt(errorText(res), res.error);
        return;
      }
      // 連線失敗或回應異常：這一批可能已經送出，隔一段時間再問
      reason = `連線失敗或回應異常（${res.error ?? '未知錯誤'}）。`;
    }

    if (attempt >= RETRY_DELAYS_MS.length) {
      halt(`${reason}已重試 ${attempt} 次，先停在這裡。`);
      return;
    }
    const delay = RETRY_DELAYS_MS[attempt];
    attempt += 1;
    set({
      phase: 'waiting',
      message: `${reason}${delay / 1000} 秒後再試（第 ${attempt} 次）。`,
    });
    await sleep(delay);
    if (mine !== generation) return;
  }
}

/** 迴圈停下後，伺服器端那封是否可能仍是寄送狀態 */
export const mayStillSend = (s: RunnerState) =>
  // 錯誤碼比先前批次回覆的狀態新
  s.error !== 'campaign_paused' &&
  s.error !== 'campaign_cancelled' &&
  (!s.campaign || s.campaign.status === 'sending');

export const cronWillResume = (s: RunnerState) =>
  cronResumes(s.campaign?.status, s.campaign?.pauseReason, s.origin?.label);

export const campaignKey = (base: string, id: string) => `${base}|${id}`;

const settledListeners = new Set<(key: string) => void>();

/** 伺服器確認某一封已經不在寄送，先前的暫停失敗訊息可以收掉 */
export const markSettled = (base: string, id: string) =>
  settledListeners.forEach((listener) => listener(campaignKey(base, id)));

export function subscribeSettled(listener: (key: string) => void) {
  settledListeners.add(listener);
  return () => void settledListeners.delete(listener);
}

/** 開始逐批寄送；已有另一封在寄送時回 false */
export function startSending(
  id: string,
  origin: Origin,
  subject = ''
): boolean {
  if (isSending()) return state.campaignId === id;
  generation += 1;
  set({
    ...IDLE,
    campaignId: id,
    origin: { base: origin.base, label: origin.label },
    subject,
    phase: 'running',
    revision: state.revision,
  });
  void loop(generation, id, origin.base);
  return true;
}

/** 停止送出之後的批次；已經送出的請求無法收回 */
export function stopSending() {
  generation += 1;
  wake?.();
  set({ phase: 'idle', message: null, error: null });
}

/** 寄送以外的操作改變了伺服器資料，讓畫面重讀 */
export function touchRunner() {
  set({ revision: state.revision + 1 });
}

export function resetRunner() {
  generation += 1;
  wake?.();
  inFlight = null;
  state = IDLE;
}
