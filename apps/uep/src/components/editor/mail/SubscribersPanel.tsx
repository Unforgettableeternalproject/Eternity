/** 訂閱者清單 */
import { useEffect, useState } from 'react';

import {
  fetchSubscribers,
  type SubscriberList,
  type SubscriberStatus,
} from './mailApi';
import { formatTime, SUBSCRIBER_LABEL } from './mailLogic';
import { ErrorNote, type MailEnv } from './mailShared';

export default function SubscribersPanel({ env }: { env: MailEnv }) {
  const [list, setList] = useState<SubscriberList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { report } = env;

  useEffect(() => {
    void fetchSubscribers().then((res) => {
      if (res.ok && res.data) setList(res.data);
      else setError(`讀取訂閱者失敗。${report(res)}`);
    });
  }, [report]);

  return (
    <section className="vis-card" aria-labelledby="mail-subscribers">
      <h3 id="mail-subscribers">訂閱者</h3>
      <ErrorNote text={error} />
      {!list && !error && <p className="vis-muted">讀取中…</p>}
      {list && (
        <>
          <dl className="mail-stats">
            {(Object.keys(SUBSCRIBER_LABEL) as SubscriberStatus[]).map(
              (status) => (
                <div key={status}>
                  <dt>{SUBSCRIBER_LABEL[status]}</dt>
                  <dd>{list.counts[status]}</dd>
                </div>
              )
            )}
          </dl>
          {list.subscribers.length === 0 && (
            <p className="vis-muted">還沒有訂閱者。</p>
          )}
          <ul className="vis-list">
            {list.subscribers.map((s) => (
              <li key={s.userId} className="vis-row">
                <span className="vis-row-title">
                  {s.alias || s.username}
                  <span className="vis-muted">{s.email}</span>
                  <span className="vis-tag">{SUBSCRIBER_LABEL[s.status]}</span>
                  {!s.accountActive && (
                    <span className="vis-tag">帳號停用</span>
                  )}
                </span>
                <span className="vis-muted">
                  更新於 {formatTime(s.updatedAt)}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
