/**
 * 更新通知的訂閱區塊
 *
 * 識別證背面（`card`）與更新公告閱讀頁（`reading`）共用。樣式隨宿主：
 * IdentCard.css 與 StorageReader.css。
 */

import React, { useEffect, useRef, useState } from 'react';

import {
  errorText,
  MAIL_FAILED_TEXT,
  STATUS_LABELS,
  SUBSCRIBE_LABEL,
  SUBSCRIBE_PITCH,
  SUPPRESSED_TEXT,
} from './subscriptionCopy';
import { useSubscription } from './useSubscription';

interface Props {
  token: string;
  variant: 'card' | 'reading';
  /** 轉為 true 時讀取一次狀態 */
  active?: boolean;
}

export default function SubscriptionPanel({
  token,
  variant,
  active = true,
}: Props) {
  const { snapshot, failure, busy, load, subscribe, cancel } = useSubscription(
    token,
    active
  );
  /** null = 使用者還沒改過，沿用預填值 */
  const [draft, setDraft] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  /** 識別證上預設收成一列狀態摘要 */
  const [expanded, setExpanded] = useState(false);
  /** 操作成功但狀態文字本身看不出變化時，補一句結果 */
  const [notice, setNotice] = useState('');
  /** 換信箱的驗證信寄不出：原訂閱保留，表單與剛輸入的信箱也留著 */
  const [changeBlocked, setChangeBlocked] = useState(false);
  const statusRef = useRef<HTMLDivElement>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  /** 使用者剛操作過，焦點若因元件消失而掉到 body 要接回來 */
  const acted = useRef(false);
  const restoreCancel = useRef(false);

  useEffect(() => {
    if (confirming) {
      keepRef.current?.focus();
    } else if (restoreCancel.current) {
      restoreCancel.current = false;
      cancelRef.current?.focus();
    }
  }, [confirming]);

  useEffect(() => {
    if (!acted.current) return;
    const focused = document.activeElement;
    if (!focused || focused === document.body) statusRef.current?.focus();
    if (!busy) acted.current = false;
  });

  useEffect(() => {
    if (active) return;
    setExpanded(false);
    setConfirming(false);
    setNotice('');
    setChangeBlocked(false);
  }, [active]);

  const status = snapshot?.status;
  const prefill =
    status === 'suppressed'
      ? ''
      : (snapshot?.suggestedEmail ?? snapshot?.email ?? '');
  const value = draft ?? prefill;

  async function send(email: string, resend = false) {
    if (busy) return;
    acted.current = true;
    setNotice('');
    const next = await subscribe(email);
    if (next) setChangeBlocked(next.changeBlocked);
    if (resend && next?.status === 'pending' && !next.mailFailed) {
      setNotice('已重新送出');
    }
  }

  async function withdraw(done: string) {
    if (busy) return;
    acted.current = true;
    setNotice('');
    setConfirming(false);
    setDraft(null);
    setChangeBlocked(false);
    if (await cancel()) setNotice(done);
  }

  function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    const email = value.trim();
    if (email) void send(email);
  }

  /* 送出中用 aria-disabled：disabled 會讓焦點掉到 body */
  function button(
    label: string,
    onClick: () => void,
    options: {
      primary?: boolean;
      buttonRef?: React.Ref<HTMLButtonElement>;
    } = {}
  ) {
    return (
      <button
        key={label}
        ref={options.buttonRef}
        type="button"
        className={`uep-sub__btn${options.primary ? ' uep-sub__btn--primary' : ''}`}
        aria-disabled={busy}
        onClick={() => {
          if (!busy) onClick();
        }}
      >
        {label}
      </button>
    );
  }

  function statusText() {
    if (!snapshot) return failure ? '' : '讀取訂閱狀態中';
    if (status === 'active') return `已訂閱：${snapshot.email}`;
    if (status === 'pending') {
      return snapshot.mailFailed
        ? MAIL_FAILED_TEXT
        : `請到 ${snapshot.email} 收驗證信，點信中的連結完成訂閱。沒收到可以重新寄送。`;
    }
    return status === 'suppressed' ? SUPPRESSED_TEXT : SUBSCRIBE_PITCH;
  }

  function form() {
    return (
      <form className="uep-sub__form" onSubmit={handleSubmit} noValidate>
        <input
          type="email"
          className="uep-sub__input"
          aria-label="電子信箱"
          aria-invalid={failure?.error === 'invalid_email'}
          autoComplete="email"
          placeholder="電子信箱"
          value={value}
          onChange={(event) => setDraft(event.target.value)}
        />
        <button
          type="submit"
          className="uep-sub__btn uep-sub__btn--primary"
          disabled={!value.trim()}
          aria-disabled={busy || !value.trim()}
        >
          {SUBSCRIBE_LABEL}
        </button>
      </form>
    );
  }

  function controls() {
    if (!snapshot) {
      if (!failure) return null;
      return (
        <div className="uep-sub__actions">
          {button('重新讀取', () => {
            acted.current = true;
            void load();
          })}
        </div>
      );
    }

    if (status === 'active') {
      const retry = changeBlocked ? form() : null;
      if (variant !== 'card') return retry;
      /* 保留訂閱排在原本「取消訂閱」的位置，連點或連按不會直接取消 */
      const buttons = confirming ? (
        <div
          key="confirm"
          className="uep-sub__actions uep-sub__actions--confirm"
        >
          {button(
            '保留訂閱',
            () => {
              restoreCancel.current = true;
              setConfirming(false);
            },
            { buttonRef: keepRef }
          )}
          {button('確定取消', () => void withdraw('已取消訂閱'), {
            primary: true,
          })}
        </div>
      ) : (
        <div key="active" className="uep-sub__actions">
          {button('取消訂閱', () => setConfirming(true), {
            buttonRef: cancelRef,
          })}
        </div>
      );
      return (
        <>
          {retry}
          {buttons}
        </>
      );
    }

    if (status === 'pending') {
      return (
        <div key="pending" className="uep-sub__actions">
          {button('重新寄送', () => void send(snapshot.email ?? '', true), {
            primary: true,
          })}
          {button('取消申請', () => void withdraw('已取消申請'))}
        </div>
      );
    }

    return form();
  }

  // 閱讀頁不是主要入口：讀不到狀態時整塊不出現，不讓每篇公告都多一個框
  if (variant === 'reading' && !snapshot) return null;

  const alert = failure && (
    <p className="uep-sub__error" role="alert">
      {errorText(failure.error, failure.retryAfter)}
    </p>
  );

  const open = variant !== 'card' || expanded;
  const blocked = changeBlocked && status === 'active';
  const quiet = variant === 'reading' && status === 'active' && !blocked;
  const summary = status
    ? STATUS_LABELS[status]
    : failure
      ? '讀取失敗'
      : '讀取中';

  return (
    <section
      className={`uep-sub uep-sub--${variant}${quiet ? ' uep-sub--quiet' : ''}`}
      aria-label="更新通知"
    >
      {variant === 'card' && (
        <button
          type="button"
          className="uep-sub__summary"
          aria-expanded={expanded}
          onClick={() => {
            setExpanded((v) => !v);
            setConfirming(false);
          }}
        >
          <span>更新通知：{summary}</span>
          <span className="uep-sub__arrow" aria-hidden="true">
            {expanded ? '▴' : '▾'}
          </span>
        </button>
      )}
      {/* 常駐的播報區：收合時清空，內容變化由輔助科技讀出 */}
      <div
        ref={statusRef}
        className="uep-sub__status"
        role="status"
        tabIndex={-1}
      >
        {open && notice && <p className="uep-sub__text">{notice}</p>}
        {open && statusText() && (
          <p className="uep-sub__text">{statusText()}</p>
        )}
        {open && blocked && <p className="uep-sub__text">{MAIL_FAILED_TEXT}</p>}
      </div>
      {open && controls()}
      {open && alert}
    </section>
  );
}
