/** 確認後的寄送進度與操作 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';

import {
  cancelCampaign,
  fetchCampaign,
  pauseCampaign,
  resumeCampaign,
  retryCampaign,
  type CampaignDetail,
  type MailResult,
} from './mailApi';
import {
  formatTime,
  isQuotaPause,
  PAUSE_LABEL,
  pauseFailedNote,
  STATUS_LABEL,
} from './mailLogic';
import { ConfirmButton, ErrorNote, type MailEnv } from './mailShared';
import {
  getRunnerState,
  isSending,
  startSending,
  stopSending,
  subscribeRunner,
} from './sendRunner';

const COUNT_LABELS = [
  ['total', '總數'],
  ['queued', '待送'],
  ['sending', '送出中'],
  ['sent', '已寄出'],
  ['failed', '失敗'],
  ['skipped', '略過'],
  ['unknown', '結果不明'],
] as const;

export default function ProgressView({
  env,
  id,
  initialNotice = '',
  onBack,
}: {
  env: MailEnv;
  id: string;
  /** 進到這一頁時要先說明的事 */
  initialNotice?: string;
  onBack: () => void;
}) {
  const runner = useSyncExternalStore(
    subscribeRunner,
    getRunnerState,
    getRunnerState
  );
  const [detail, setDetail] = useState<CampaignDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState(initialNotice);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState<'resume' | 'cancel' | 'retry' | null>(
    null
  );
  const heading = useRef<HTMLHeadingElement>(null);
  /** 只有最後一次讀取可以更新畫面 */
  const loadSeq = useRef(0);
  const { report, guard, target } = env;
  const mailReady = !env.blocked;

  const mine = runner.campaignId === id;
  const active = mine && isSending(runner);
  const otherActive = !mine && isSending(runner);
  // 停下來到重讀完成之間，先把最後一次回覆併進畫面
  useEffect(() => {
    if (mine && runner.campaign) {
      setDetail((current) => current && { ...current, ...runner.campaign });
    }
  }, [mine, runner.campaign]);

  // 逐批寄送時用回覆裡的統計，停下來才重讀整份
  const revision = active ? -1 : runner.revision;

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    const res = await fetchCampaign(id);
    if (seq !== loadSeq.current) return;
    if (res.ok && res.data) setDetail(res.data);
    else setError(`讀取失敗。${report(res)}`);
  }, [id, report]);

  useEffect(() => {
    if (revision >= 0) void load();
  }, [load, revision]);

  // 寄送中途重新開啟這一頁時仍要有一份完整資料
  useEffect(() => {
    if (active && !detail) void load();
  }, [active, detail, load]);

  const view = active ? (runner.campaign ?? detail) : detail;

  if (!view) {
    return (
      <>
        <button type="button" className="vis-btn" onClick={onBack}>
          返回清單
        </button>
        <ErrorNote text={error} />
        {!error && <p className="vis-muted">讀取中…</p>}
      </>
    );
  }

  const { status, pauseReason, counts } = view;
  const live = status === 'sending' || status === 'paused';
  const canSend = mailReady && !busy && !otherActive;
  // 供應商錯誤造成的暫停仍有失敗時不會自動結束；沒有待寄的信就沒有可繼續的
  const stuck =
    status === 'paused' &&
    pauseReason === 'provider_error' &&
    counts.queued + counts.sending === 0 &&
    counts.failed > 0;

  const start = () => {
    if (!startSending(id, target.base, detail?.subject)) {
      setError('另一封通知正在寄送中。');
    }
  };

  /** 執行一個狀態操作，之後以伺服器現況為準 */
  const act = async <T,>(
    run: () => Promise<MailResult<T>>,
    failed: string,
    after?: (data: T) => void,
    failedNote = ''
  ) => {
    if (!guard()) return;
    setBusy(true);
    setError(null);
    setNotice('');
    setAsking(null);
    const res = await run();
    if (!res.ok) {
      const note = res.error === 'invalid_state' ? '' : failedNote;
      setError(`${failed}${report(res)}${note}`);
    }
    await load();
    setBusy(false);
    if (res.ok) after?.(res.data as T);
  };

  /** 確認區收合後原按鈕多半停用或消失，焦點移到標題 */
  const answer = () => {
    setAsking(null);
    heading.current?.focus();
  };

  const resume = () => {
    answer();
    if (!guard()) return;
    setError(null);
    setNotice('');
    if (status === 'paused' && !isQuotaPause(pauseReason)) {
      void act(() => resumeCampaign(id), '繼續失敗。', start);
    } else {
      start();
    }
  };

  const halt = (
    run: typeof pauseCampaign,
    failed: string,
    failedNote?: string
  ) => {
    if (!guard()) return;
    if (mine) stopSending();
    void act(() => run(id), failed, undefined, failedNote);
  };

  const resumable = live && !active && !stuck;
  const pausable =
    active ||
    status === 'sending' ||
    (status === 'paused' && isQuotaPause(pauseReason));
  const cancellable = active || live;

  // 重試只把失敗的放回待寄，暫停中的不會因此開始寄
  const retry = () =>
    void act(
      () => retryCampaign(id),
      '重試失敗。',
      (data) => {
        if (data?.campaign.status !== 'paused') return start();
        setNotice(
          `${data.queued} 封已放回待寄。目前仍是暫停狀態，按「繼續寄送」才會寄出。`
        );
      }
    );

  return (
    <>
      <div className="vis-toolbar">
        <button type="button" className="vis-btn" onClick={onBack}>
          返回清單
        </button>
        <button
          type="button"
          className="vis-btn"
          disabled={busy || active}
          onClick={() => {
            setError(null);
            void load();
          }}
        >
          重新讀取
        </button>
      </div>
      <ErrorNote text={error} />

      <section className="vis-card" aria-labelledby="mail-progress">
        <h3 id="mail-progress" ref={heading} tabIndex={-1}>
          寄送進度
        </h3>
        <p>{view.subject}</p>
        <p>
          狀態：<strong>{STATUS_LABEL[status]}</strong>
          {pauseReason && `（${PAUSE_LABEL[pauseReason]}）`}
        </p>
        <p className="vis-muted">確認於 {formatTime(view.confirmedAt)}</p>
        <dl className="mail-stats">
          {COUNT_LABELS.map(([key, label]) => (
            <div key={key}>
              <dt>{label}</dt>
              <dd>{counts[key]}</dd>
            </div>
          ))}
        </dl>
        {mine && runner.quota && (
          <p className="vis-muted">今日剩餘額度：{runner.quota.remaining}</p>
        )}
        <p role="status" aria-live="polite">
          {mine && runner.message}
          {active && runner.phase === 'running' && '寄送中…'}
        </p>
        <p role="status">{notice}</p>
        {stuck && !active && (
          <p className="vis-muted">
            沒有待寄的信。這封通知不會自動結束，請重試失敗的信或取消寄送。
          </p>
        )}
        {otherActive && (
          <p className="vis-muted">
            另一封通知正在寄送中，完成後才能操作寄送。
          </p>
        )}
        {env.blocked && <p className="mail-warn">{env.blocked}</p>}

        {/* 前三顆一律在場只切換停用，狀態改變時不會有按鈕遞補位置 */}
        <div className="vis-actions mail-actions">
          <ConfirmButton
            label="繼續寄送"
            question={`會接著寄出待寄的 ${counts.queued + counts.sending} 封，確定嗎？`}
            confirmText="確定繼續"
            open={asking === 'resume' && resumable}
            disabled={!resumable || !canSend}
            onOpen={() => setAsking('resume')}
            onCancel={() => setAsking(null)}
            onConfirm={resume}
          />
          <button
            type="button"
            className="vis-btn"
            disabled={!pausable || busy}
            onClick={() =>
              halt(pauseCampaign, '暫停失敗。', pauseFailedNote(target.label))
            }
          >
            暫停
          </button>
          <ConfirmButton
            label="取消寄送"
            question="取消後未寄出的信不會再寄，確定嗎？"
            confirmText="確定取消"
            open={asking === 'cancel' && cancellable}
            disabled={!cancellable || busy}
            onOpen={() => setAsking('cancel')}
            onCancel={() => setAsking(null)}
            onConfirm={() => {
              answer();
              halt(cancelCampaign, '取消失敗。');
            }}
          />
          {!active && status !== 'cancelled' && counts.failed > 0 && (
            <ConfirmButton
              label={`重試失敗的 ${counts.failed} 封`}
              question={
                status === 'paused'
                  ? '把失敗的信放回待寄，確定嗎？'
                  : `會重新寄出 ${counts.failed} 封，確定嗎？`
              }
              confirmText="確定重試"
              open={asking === 'retry'}
              disabled={!canSend}
              onOpen={() => setAsking('retry')}
              onCancel={() => setAsking(null)}
              onConfirm={() => {
                answer();
                retry();
              }}
            />
          )}
        </div>
        {status === 'paused' && (
          <p className="vis-muted">
            暫停超過 30 天會被系統取消，之後無法繼續或重試。
          </p>
        )}
        {live && (
          <p className="vis-muted">
            關閉這一頁會停止逐批寄送，重新開啟後可以接著寄。
            {target.label === '正式環境' && '沒有暫停的話，每日排程也會續寄。'}
          </p>
        )}
      </section>

      {detail && detail.failures.length > 0 && (
        <section className="vis-card" aria-labelledby="mail-failures">
          <h3 id="mail-failures">失敗與結果不明</h3>
          <p className="vis-muted">
            結果不明代表送出後無法確認結果，很可能已經寄達。這些信不會自動重寄，也沒有重寄入口。
          </p>
          <ul className="vis-list">
            {detail.failures.map((f) => (
              <li key={f.userId} className="vis-row">
                <span className="vis-row-title">
                  {f.username ?? `#${f.userId}`}
                  <span className="vis-muted">{f.email ?? '信箱已清除'}</span>
                  <span className="vis-tag">
                    {f.status === 'failed' ? '失敗' : '結果不明，很可能已寄達'}
                  </span>
                </span>
                <span className="vis-muted">
                  {f.error ?? '—'}（嘗試 {f.attempts} 次）
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
