/**
 * 驗證與退訂信件連結的落點頁主體
 *
 * 進頁不送出任何請求（郵件掃描器會預抓連結），使用者按下按鈕才送。
 */

import React, { useEffect, useRef, useState } from 'react';

import {
  unsubscribeByLink,
  verifySubscription,
  type SubscriptionError,
} from '../../auth/readerSubscription';

import { errorText } from './subscriptionCopy';
import './SubscriptionLanding.css';

const MODES = {
  verify: {
    kicker: 'SUBSCRIPTION · VERIFY',
    title: '確認訂閱',
    intro: '按下按鈕完成信箱驗證，開始接收更新通知。',
    action: '完成訂閱',
    done: '訂閱完成，之後有更新會寄信通知你。',
    invalid: '這個連結無效。若已完成訂閱，可忽略這個訊息。',
    submit: verifySubscription,
  },
  unsubscribe: {
    kicker: 'SUBSCRIPTION · CANCEL',
    title: '取消訂閱',
    intro: '按下按鈕後，這個信箱不會再收到更新通知。',
    action: '取消訂閱',
    done: '已取消訂閱。',
    invalid: '這個連結無效。也可以登入後到識別證取消訂閱。',
    submit: unsubscribeByLink,
  },
};

type Phase =
  | { kind: 'loading' | 'ready' | 'sending' | 'done' }
  | { kind: 'failed'; error: SubscriptionError; retryAfter?: number };

interface Props {
  mode: keyof typeof MODES;
}

export default function SubscriptionLanding({ mode }: Props) {
  const copy = MODES[mode];
  const [token, setToken] = useState('');
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });

  const messageRef = useRef<HTMLParagraphElement>(null);
  const readToken = useRef(false);

  useEffect(() => {
    const found = new URLSearchParams(window.location.search).get('token');
    // 重複執行時網址已清空，不能蓋掉先前讀到的 token
    if (!found && readToken.current) return;
    readToken.current = true;
    // token 不留在網址與瀏覽紀錄裡
    if (window.location.search) {
      window.history.replaceState(
        window.history.state,
        '',
        window.location.pathname
      );
    }
    setToken(found ?? '');
    setPhase(
      found ? { kind: 'ready' } : { kind: 'failed', error: 'invalid_token' }
    );
  }, []);

  async function handleSubmit() {
    if (phase.kind === 'sending') return;
    setPhase({ kind: 'sending' });
    const result = await copy.submit(token);
    setPhase(
      result.ok
        ? { kind: 'done' }
        : {
            kind: 'failed',
            error: result.error,
            retryAfter: result.retryAfter,
          }
    );
  }

  const error = phase.kind === 'failed' ? phase.error : null;
  const dead = error === 'invalid_token' || error === 'expired_token';
  const showAction = phase.kind !== 'loading' && phase.kind !== 'done' && !dead;

  const finished = phase.kind === 'done' || dead;

  useEffect(() => {
    // 按鈕消失後焦點移到結果訊息
    if (finished && token) messageRef.current?.focus();
  }, [finished, token]);

  let message = copy.intro;
  if (phase.kind === 'loading') message = '讀取連結中';
  else if (phase.kind === 'done') message = copy.done;
  else if (error === 'invalid_token') message = copy.invalid;
  else if (error === 'expired_token')
    message = '這個連結已經過期，請回站內重新訂閱。';

  return (
    <main className="uep-sublanding">
      <div className="uep-sublanding__card">
        <div className="uep-sublanding__kicker">{copy.kicker}</div>
        <h1 className="uep-sublanding__title">{copy.title}</h1>
        <p
          ref={messageRef}
          className="uep-sublanding__text"
          role="status"
          tabIndex={-1}
        >
          {message}
        </p>
        {error && !dead && (
          <p className="uep-sublanding__error" role="alert">
            {errorText(error, phase.kind === 'failed' ? phase.retryAfter : 0)}
          </p>
        )}
        {showAction && (
          <button
            type="button"
            className="uep-sublanding__btn"
            aria-disabled={phase.kind === 'sending'}
            onClick={() => void handleSubmit()}
          >
            {copy.action}
          </button>
        )}
        <a className="uep-sublanding__back" href="/">
          回到站內
        </a>
      </div>
    </main>
  );
}
