/**
 * 目前讀者的訂閱狀態與操作
 *
 * 一個實例只服務一組 token（呼叫端用 `key={token}` 換人重建）。同一頁可能
 * 同時掛著兩個入口，任一邊的結果經模組層的訂閱者集合同步給另一邊；內容含
 * 信箱，不走 window 事件。
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import { getReaderAuth } from '../../auth';
import {
  cancelSubscription,
  fetchSubscription,
  requestSubscription,
  type SubscriptionError,
  type SubscriptionInfo,
} from '../../auth/readerSubscription';

export interface SubscriptionSnapshot extends SubscriptionInfo {
  /** 最近一次送出訂閱時驗證信沒有寄出 */
  mailFailed: boolean;
}

interface Failure {
  error: SubscriptionError;
  retryAfter?: number;
}

type Subscriber = (token: string, snapshot: SubscriptionSnapshot) => void;

const subscribers = new Set<Subscriber>();

/** 最近一次寄送驗證信失敗的 token */
const mailFailures = new Set<string>();

/** 進行中的讀取；同一組 token 同時發出的請求共用一次 */
const pendingReads = new Map<string, ReturnType<typeof fetchSubscription>>();

function readSubscription(token: string) {
  let read = pendingReads.get(token);
  if (!read) {
    const started = fetchSubscription(token).finally(() => {
      if (pendingReads.get(token) === started) pendingReads.delete(token);
    });
    pendingReads.set(token, started);
    read = started;
  }
  return read;
}

/** 清掉跨實例共用的狀態（測試用） */
export function resetSubscriptionStore(): void {
  pendingReads.clear();
  mailFailures.clear();
}

export function useSubscription(token: string, active: boolean) {
  const [snapshot, setSnapshot] = useState<SubscriptionSnapshot | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [busy, setBusy] = useState(false);
  const latest = useRef<SubscriptionSnapshot | null>(null);
  /** 每次狀態被更新就遞增，讓較早發出的讀取結果作廢 */
  const revision = useRef(0);

  const apply = useCallback((next: SubscriptionSnapshot) => {
    revision.current += 1;
    latest.current = next;
    setSnapshot(next);
    setFailure(null);
  }, []);

  const publish = useCallback(
    (next: SubscriptionSnapshot) => {
      // 進行中的讀取拿到的是舊狀態，之後的讀取要重發
      pendingReads.delete(token);
      subscribers.forEach((notify) => notify(token, next));
    },
    [token]
  );

  const fail = useCallback(
    (next: Failure) => {
      if (next.error !== 'unauthorized') {
        setFailure(next);
        return;
      }
      const auth = getReaderAuth();
      // 回應回來前已登出或換了帳號：結果作廢
      if (auth.getSession()?.token === token) void auth.logout(true);
    },
    [token]
  );

  const load = useCallback(async () => {
    const startedAt = revision.current;
    setFailure(null);
    const result = await readSubscription(token);
    if (revision.current !== startedAt) return;
    if (!result.ok) {
      fail(result);
      return;
    }
    if (result.data.status !== 'pending') mailFailures.delete(token);
    apply({ ...result.data, mailFailed: mailFailures.has(token) });
  }, [apply, fail, token]);

  useEffect(() => {
    if (active) void load();
  }, [active, load]);

  useEffect(() => {
    const onChange: Subscriber = (changed, next) => {
      if (changed === token) apply(next);
    };
    subscribers.add(onChange);
    return () => {
      subscribers.delete(onChange);
    };
  }, [apply, token]);

  /**
   * 成功時回傳新狀態，失敗回傳 null。`changeBlocked` 表示已訂閱者換信箱時
   * 驗證信寄不出去，原訂閱保留不動。
   */
  const subscribe = useCallback(
    async (email: string) => {
      setBusy(true);
      setFailure(null);
      const result = await requestSubscription(token, email);
      setBusy(false);
      if (!result.ok) {
        fail(result);
        return null;
      }
      const mailFailed =
        result.data.status === 'pending' && !result.data.mailSent;
      if (mailFailed) mailFailures.add(token);
      else mailFailures.delete(token);
      const next: SubscriptionSnapshot = {
        status: result.data.status,
        email: result.data.email,
        suggestedEmail: latest.current?.suggestedEmail ?? null,
        mailFailed,
      };
      publish(next);
      // 送的就是訂閱中的信箱時本來就不寄信，不算寄送失敗
      const changeBlocked =
        next.status === 'active' &&
        !result.data.mailSent &&
        result.data.email !== email.trim().toLowerCase();
      return { ...next, changeBlocked };
    },
    [fail, publish, token]
  );

  const cancel = useCallback(async () => {
    setBusy(true);
    setFailure(null);
    const result = await cancelSubscription(token);
    setBusy(false);
    if (!result.ok) {
      fail(result);
      return false;
    }
    mailFailures.delete(token);
    publish({
      status: 'unsubscribed',
      email: latest.current?.email ?? null,
      suggestedEmail: latest.current?.suggestedEmail ?? null,
      mailFailed: false,
    });
    return true;
  }, [fail, publish, token]);

  return { snapshot, failure, busy, load, subscribe, cancel };
}
