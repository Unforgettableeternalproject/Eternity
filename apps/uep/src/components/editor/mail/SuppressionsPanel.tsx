/** 不再寄送名單 */
import { useCallback, useEffect, useState } from 'react';

import {
  fetchSuppressions,
  removeSuppression,
  type Suppression,
} from './mailApi';
import { formatTime, REASON_LABEL } from './mailLogic';
import { ErrorNote, type MailEnv } from './mailShared';

export default function SuppressionsPanel({ env }: { env: MailEnv }) {
  const [list, setList] = useState<Suppression[] | null>(null);
  const [email, setEmail] = useState('');
  const [result, setResult] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { report, guard, refreshOverview } = env;

  const load = useCallback(async () => {
    const res = await fetchSuppressions();
    if (res.ok && res.data) setList(res.data.suppressions);
    else setError(`讀取名單失敗。${report(res)}`);
  }, [report]);

  useEffect(() => {
    void load();
  }, [load]);

  const remove = async () => {
    if (!guard()) return;
    setBusy(true);
    setError(null);
    setResult('');
    const res = await removeSuppression(email.trim());
    setBusy(false);
    if (!res.ok || !res.data) {
      setError(`解除失敗。${report(res)}`);
      return;
    }
    setResult(res.data.removed ? '已解除。' : '名單上沒有這個信箱。');
    if (res.data.removed) {
      setEmail('');
      void load();
      void refreshOverview();
    }
  };

  return (
    <section className="vis-card" aria-labelledby="mail-suppressions">
      <h3 id="mail-suppressions">不再寄送</h3>
      <p className="vis-muted">
        名單只保存信箱的雜湊值，不保存信箱本身，所以清單上看不到信箱。要解除時輸入信箱，系統會比對雜湊值。解除不會改變訂閱狀態。
      </p>
      <form
        className="mail-test"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy && email.trim()) void remove();
        }}
      >
        <label className="mail-field">
          <span>要解除的信箱</span>
          <input
            type="email"
            value={email}
            autoComplete="off"
            onChange={(e) => {
              setEmail(e.target.value);
              setResult('');
            }}
          />
        </label>
        <button
          type="submit"
          className="vis-btn"
          disabled={busy || !email.trim()}
        >
          解除
        </button>
      </form>
      <p className="vis-muted">
        解除只會清除本站的名單。如果這個信箱在寄信服務（Resend）的封鎖名單上，要另外到那邊移除，否則信仍然寄不到。
      </p>
      <p className="vis-muted" role="status">
        {result}
      </p>
      <ErrorNote text={error} />
      {!list && !error && <p className="vis-muted">讀取中…</p>}
      {list?.length === 0 && <p className="vis-muted">名單是空的。</p>}
      <ul className="vis-list">
        {list?.map((s) => (
          <li key={s.hashPrefix} className="vis-row">
            <span className="vis-row-title">
              <code>{s.hashPrefix}</code>
              <span className="vis-tag">
                {REASON_LABEL[s.reason] ?? s.reason}
              </span>
            </span>
            <span className="vis-muted">{formatTime(s.createdAt)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
