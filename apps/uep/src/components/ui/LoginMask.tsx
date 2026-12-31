/**
 * 訪客遮罩：非公開項目的呈現
 *
 * 表達的是「需要登入」，刻意與進度鎖（模糊標題、🔒、迷霧）不同：虛線框、
 * 斜紋底與鑰匙圖示，且可以點擊（開啟登入視窗）。存根沒有標題與 slug，
 * 因此這裡不顯示任何來自資料的文字。
 */

import React, { useLayoutEffect, useRef } from 'react';

import { requestLogin } from '../../lib/viewerState';
import './LoginMask.css';

export function LoginMaskGlyph() {
  return (
    <svg
      className="uep-login-mask__glyph"
      viewBox="0 0 24 24"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="8" cy="12" r="4" />
      <path d="M12 12h9m-3 0v4m-3-4v3" />
    </svg>
  );
}

interface Props {
  /** `card` 用在清單與格狀版面，`row` 用在樹與目錄列 */
  variant?: 'card' | 'row';
  className?: string;
  style?: React.CSSProperties;
  /** 登入後要回到的站內路徑；省略時回到目前網址 */
  returnTo?: string;
}

const LABEL = '需要登入才能閱讀的內容';

export default function LoginMask({
  variant = 'card',
  className = '',
  style,
  returnTo,
}: Props) {
  const ref = useRef<HTMLButtonElement>(null);
  // 一頁有多個遮罩時，名稱加上序號讓報讀器分得出來
  useLayoutEffect(() => {
    const masks = Array.from(document.querySelectorAll('.uep-login-mask'));
    const at = masks.indexOf(ref.current as Element);
    ref.current?.setAttribute(
      'aria-label',
      masks.length > 1 ? `${LABEL}（第 ${at + 1} 項）` : LABEL
    );
  });
  return (
    <button
      ref={ref}
      type="button"
      className={`uep-login-mask uep-login-mask--${variant} ${className}`.trim()}
      style={style}
      aria-label={LABEL}
      onClick={(event) => {
        event.stopPropagation();
        requestLogin({ returnTo });
      }}
    >
      <LoginMaskGlyph />
      <span className="uep-login-mask__text">需要登入</span>
    </button>
  );
}
