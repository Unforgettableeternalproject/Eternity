/** 通知信各分區共用的環境與小元件 */
import { useEffect, useId, useRef } from 'react';

import type { TargetEnv } from '../visibility/targetEnv';

import type { MailOverview, MailResult } from './mailApi';

export interface MailEnv {
  target: TargetEnv;
  overview: MailOverview | null;
  /** 寄送相關操作目前不能使用的原因；可以使用時為 null */
  blocked: string | null;
  /** 送出寫入前確認目標環境沒有被切換；切換了就重讀並回 false */
  guard: () => boolean;
  /**
   * 請求回來時確認仍在發起的環境。已經切換就回 false，呼叫端不可在新環境
   * 接著寄或跳頁；left.state 不是 null 時登記一則原環境的提示。
   */
  arrived: (
    origin: TargetEnv,
    left: {
      id: string;
      subject: string;
      state: 'accepted' | 'maybe' | 'cron' | null;
    }
  ) => boolean;
  /** 記下需要整頁提示的錯誤，回傳中文說明 */
  report: (res: MailResult<unknown>) => string;
  refreshOverview: () => Promise<MailOverview | null>;
}

export function ErrorNote({ text }: { text: string | null }) {
  return (
    <div aria-live="polite">
      {text && <div className="vis-error">{text}</div>}
    </div>
  );
}

/** 展開確認區時焦點移到「返回」，收合時回到原按鈕 */
export function useConfirmFocus(open: boolean) {
  const trigger = useRef<HTMLButtonElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(open);
  useEffect(() => {
    if (open) back.current?.focus();
    else if (wasOpen.current) trigger.current?.focus();
    wasOpen.current = open;
  }, [open]);
  return { trigger, back };
}

/**
 * 就地的二次確認。原按鈕留在原位並停用，確認區出現在它下方，同一位置
 * 連點不會通過確認。
 */
export function ConfirmButton({
  label,
  question,
  confirmText,
  open,
  disabled,
  onOpen,
  onCancel,
  onConfirm,
}: {
  label: string;
  question: string;
  confirmText: string;
  open: boolean;
  disabled?: boolean;
  onOpen: () => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const questionId = useId();
  const { trigger, back } = useConfirmFocus(open);
  return (
    <span className="mail-confirm">
      <button
        ref={trigger}
        type="button"
        className="vis-btn"
        aria-expanded={open}
        disabled={disabled || open}
        onClick={onOpen}
      >
        {label}
      </button>
      {open && (
        <span className="mail-confirm-panel" role="group" aria-label={label}>
          <span id={questionId}>{question}</span>
          <button
            ref={back}
            type="button"
            className="vis-btn"
            aria-describedby={questionId}
            onClick={onCancel}
          >
            返回
          </button>
          <button
            type="button"
            className="vis-btn vis-btn--primary"
            disabled={disabled}
            onClick={onConfirm}
          >
            {confirmText}
          </button>
        </span>
      )}
    </span>
  );
}
