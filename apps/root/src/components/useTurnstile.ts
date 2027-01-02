import { useCallback, useEffect, useRef, useState } from 'react';

import { TURNSTILE_ACTION } from '../lib/turnstileShared';

const SCRIPT_SRC =
  'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
const LOAD_TIMEOUT_MS = 15_000;

interface TurnstileApi {
  render: (
    container: HTMLElement,
    options: Record<string, unknown>
  ) => string | undefined;
  reset: (widgetId: string) => void;
  remove: (widgetId: string) => void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

/** load：腳本載不進來；error：元件報錯；timeout：互動驗證逾時 */
export type TurnstileProblem = 'load' | 'error' | 'timeout';

let pending: Promise<TurnstileApi> | null = null;

/** 載入 Turnstile 腳本，同一時間只插入一次；失敗時移除標籤以便之後重試 */
function loadTurnstile(): Promise<TurnstileApi> {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  if (pending) return pending;

  pending = new Promise<TurnstileApi>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = SCRIPT_SRC;
    script.async = true;

    const fail = () => {
      window.clearTimeout(timer);
      script.remove();
      pending = null;
      reject(new Error('Turnstile script failed to load'));
    };
    const timer = window.setTimeout(fail, LOAD_TIMEOUT_MS);

    script.addEventListener('load', () => {
      if (!window.turnstile) return fail();
      window.clearTimeout(timer);
      pending = null;
      resolve(window.turnstile);
    });
    script.addEventListener('error', fail);
    document.head.appendChild(script);
  });
  return pending;
}

/** 管理單一 Turnstile 元件的生命週期；沒有 siteKey 時不做任何事 */
export function useTurnstile(siteKey: string | undefined, locale: string) {
  const containerRef = useRef<HTMLDivElement>(null);
  const widgetId = useRef<string>();
  const [token, setToken] = useState('');
  const [problem, setProblem] = useState<TurnstileProblem | null>(null);

  useEffect(() => {
    if (!siteKey) return;
    let cancelled = false;

    loadTurnstile()
      .then((api) => {
        if (cancelled || !containerRef.current) return;
        widgetId.current = api.render(containerRef.current, {
          sitekey: siteKey,
          action: TURNSTILE_ACTION,
          language: locale === 'zh-tw' ? 'zh-tw' : 'en',
          theme: document.documentElement.classList.contains('dark')
            ? 'dark'
            : 'light',
          callback: (value: string) => {
            setToken(value);
            setProblem(null);
          },
          'expired-callback': () => setToken(''),
          'error-callback': (errorCode: string) => {
            // 回傳 true 後 Turnstile 不會自行記錄，錯誤碼需在此印出
            console.warn('Turnstile error code:', errorCode);
            setToken('');
            setProblem('error');
            return true;
          },
          'timeout-callback': () => {
            setToken('');
            setProblem('timeout');
          },
        });
      })
      .catch(() => {
        if (!cancelled) setProblem('load');
      });

    return () => {
      cancelled = true;
      if (widgetId.current) window.turnstile?.remove(widgetId.current);
      widgetId.current = undefined;
      setToken('');
    };
  }, [siteKey, locale]);

  /** token 只能使用一次，送出後清掉並重新驗證 */
  const reset = useCallback(() => {
    if (!widgetId.current) return;
    setToken('');
    setProblem(null);
    window.turnstile?.reset(widgetId.current);
  }, []);

  return { containerRef, token, problem, reset };
}
