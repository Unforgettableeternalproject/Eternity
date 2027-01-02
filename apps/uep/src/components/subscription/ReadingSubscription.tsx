/**
 * 更新公告閱讀頁的訂閱入口：訪客先登入，讀者就地訂閱。
 */

import React from 'react';

import { useReaderAuth } from '../../auth';
import { requestLogin } from '../../lib/viewerState';

import { SUBSCRIBE_LABEL, SUBSCRIBE_PITCH } from './subscriptionCopy';
import SubscriptionPanel from './SubscriptionPanel';

export default function ReadingSubscription() {
  const session = useReaderAuth();

  if (session) {
    return (
      <SubscriptionPanel
        key={session.token}
        token={session.token}
        variant="reading"
      />
    );
  }

  return (
    <section className="uep-sub uep-sub--reading" aria-label="更新通知">
      <p className="uep-sub__text">{SUBSCRIBE_PITCH}</p>
      <div className="uep-sub__actions">
        <button
          type="button"
          className="uep-sub__btn uep-sub__btn--primary"
          onClick={() => requestLogin({ message: '登入後即可訂閱更新通知' })}
        >
          {SUBSCRIBE_LABEL}
        </button>
      </div>
    </section>
  );
}
