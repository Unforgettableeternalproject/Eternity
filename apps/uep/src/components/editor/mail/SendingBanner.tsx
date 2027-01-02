/** 逐批寄送的常駐提示：寄送中，以及迴圈自己停下後的原因 */
import { useEffect, useState } from 'react';

import { pauseCampaign } from './mailApi';
import { pauseFailedNote, scheduleNote } from './mailLogic';
import { ErrorNote, type MailEnv } from './mailShared';
import {
  getRunnerState,
  isSending,
  mayStillSend,
  stopSending,
  TARGET_CHANGED,
  touchRunner,
  type RunnerState,
} from './sendRunner';

export default function SendingBanner({
  env,
  runner,
}: {
  env: MailEnv;
  runner: RunnerState;
}) {
  const [error, setError] = useState<string | null>(null);
  const [closed, setClosed] = useState(false);
  const { guard, report, refreshOverview, target } = env;
  const sending = isSending(runner);
  // 環境切換的停下由整頁提示說明
  const stopped =
    !closed && runner.phase === 'stopped' && runner.error !== TARGET_CHANGED;

  useEffect(() => {
    if (!sending) return;
    setError(null);
    setClosed(false);
  }, [sending]);

  const pause = async () => {
    const id = runner.campaignId;
    if (!id || !guard()) return;
    setError(null);
    stopSending();
    const res = await pauseCampaign(id);
    // 等回覆的期間可能又開始寄送
    if (!res.ok && !isSending(getRunnerState())) {
      const note =
        res.error === 'invalid_state' ? '' : pauseFailedNote(target.label);
      setError(`暫停失敗。${report(res)}${note}`);
    }
    touchRunner();
    void refreshOverview();
  };

  if (!sending && !stopped && !error) return null;

  const subject = runner.campaign?.subject ?? runner.subject;
  const progress =
    runner.campaign &&
    ` · 已寄出 ${runner.campaign.counts.sent}／${runner.campaign.counts.total}`;

  return (
    <div className="mail-banner">
      <ErrorNote text={error} />
      {sending ? (
        <div
          className="vis-notice vis-toolbar"
          aria-label="寄送中"
          role="group"
        >
          <span>
            寄送中：{subject}
            {progress}
          </span>
          <button
            type="button"
            className="vis-btn"
            onClick={() => void pause()}
          >
            暫停寄送
          </button>
        </div>
      ) : (
        <div
          className="vis-notice vis-toolbar"
          aria-label={stopped ? '寄送已停下' : '暫停結果'}
          role="group"
        >
          <span role={stopped ? 'alert' : undefined}>
            {stopped && (
              <>
                寄送已停下：{subject}
                {progress}。{runner.message}
                {mayStillSend(runner) &&
                  `本頁沒有在逐批寄送，要按「繼續寄送」才會接著寄。伺服器端可能仍是寄送狀態。${scheduleNote(target.label)}`}
              </>
            )}
          </span>
          <button
            type="button"
            className="vis-btn"
            onClick={() => {
              setClosed(true);
              setError(null);
            }}
          >
            關閉
          </button>
        </div>
      )}
    </div>
  );
}
