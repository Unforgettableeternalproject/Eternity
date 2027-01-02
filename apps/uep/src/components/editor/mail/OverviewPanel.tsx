/** 收件人數、今日額度與寄信設定 */
import type { MailEnv } from './mailShared';

export default function OverviewPanel({ env }: { env: MailEnv }) {
  const { overview } = env;
  return (
    <section className="vis-card" aria-labelledby="mail-overview">
      <div className="vis-toolbar">
        <h3 id="mail-overview">總覽</h3>
        <button
          type="button"
          className="vis-btn"
          onClick={() => void env.refreshOverview()}
        >
          重新讀取總覽
        </button>
      </div>
      {overview ? (
        <dl className="mail-stats">
          <div>
            <dt>會收到信的人數</dt>
            <dd>{overview.recipients}</dd>
          </div>
          <div>
            <dt>今日額度（已用／上限）</dt>
            <dd>
              {overview.quota.used}／{overview.quota.limit}
            </dd>
          </div>
          <div>
            <dt>今日剩餘</dt>
            <dd>{overview.quota.remaining}</dd>
          </div>
          <div>
            <dt>寄信設定</dt>
            <dd>{overview.mailConfigured ? '已設定' : '未設定'}</dd>
          </div>
        </dl>
      ) : (
        <p className="vis-muted">尚未取得。</p>
      )}
      <p className="vis-muted">
        額度只含通知信與測試信，以 UTC 日計，每批 {overview?.batchSize ?? '—'}{' '}
        封。
      </p>
    </section>
  );
}
