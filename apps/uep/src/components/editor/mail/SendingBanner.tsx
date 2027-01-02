/** 逐批寄送的常駐提示：寄送中，以及迴圈自己停下後的原因 */
import { useEffect, useState } from 'react';

import { pauseCampaign } from './mailApi';
import {
  CRON_NOTE,
  CRON_PAUSE_FAILED_NOTE,
  pauseFailedNote,
  scheduleNote,
} from './mailLogic';
import type { MailEnv } from './mailShared';
import {
  campaignKey,
  cronWillResume,
  getRunnerState,
  isSending,
  mayStillSend,
  stopSending,
  subscribeSettled,
  TARGET_CHANGED,
  touchRunner,
  type RunnerState,
} from './sendRunner';

/** 一次暫停的結果，綁定按下當時的那一封 */
interface PauseResult {
  key: string;
  failed: boolean;
  text: string;
}

const runningKey = () => {
  const run = getRunnerState();
  return isSending(run) && run.origin && run.campaignId
    ? campaignKey(run.origin.base, run.campaignId)
    : null;
};

export default function SendingBanner({
  env,
  runner,
}: {
  env: MailEnv;
  runner: RunnerState;
}) {
  const [results, setResults] = useState<PauseResult[]>([]);
  const [closed, setClosed] = useState(false);
  const { guard, report, refreshOverview } = env;
  const sending = isSending(runner);
  // 環境切換的停下由整頁提示說明
  const stopped =
    !closed && runner.phase === 'stopped' && runner.error !== TARGET_CHANGED;
  const subject = runner.campaign?.subject ?? runner.subject;
  const label = runner.origin?.label ?? '';
  const cron = cronWillResume(runner);

  const drop = (key: string) =>
    setResults((list) => list.filter((item) => item.key !== key));

  useEffect(
    () =>
      subscribeSettled((key) =>
        setResults((list) =>
          list.filter((item) => item.key !== key || !item.failed)
        )
      ),
    []
  );

  // 同一封又開始寄了，先前的暫停結果就過時了
  useEffect(() => {
    if (!sending) return;
    setClosed(false);
    const key = runningKey();
    if (key) drop(key);
  }, [sending, runner.campaignId]);

  const pause = async () => {
    const id = runner.campaignId;
    const origin = runner.origin;
    if (!id || !origin || !guard()) return;
    // 回覆到達時 runner 可能已經換成另一封
    const key = campaignKey(origin.base, id);
    const name = `${label}的通知「${subject}」`;
    drop(key);
    // 已經停下時不清寄送狀態，請求失敗的話提示與按鈕要留著
    if (sending) stopSending();
    const res = await pauseCampaign(id);
    // 等回覆的期間同一封又開始寄送
    if (runningKey() !== key) {
      let text: string;
      if (res.ok) {
        const cronOff = label === '正式環境' ? '每日排程不會續寄這一封。' : '';
        text = `${name}已暫停。${cronOff}`;
        const run = getRunnerState();
        if (run.campaignId === id && run.origin?.base === origin.base) {
          stopSending();
        }
      } else if (res.error === 'invalid_state') {
        text = `${name}暫停失敗。${report(res)}`;
      } else if (sending) {
        text = `${name}暫停失敗。${report(res)}${pauseFailedNote(label)}`;
      } else {
        // 按下時是等排程續寄的暫停
        text = `${name}暫停沒有成功。${report(res)}${CRON_PAUSE_FAILED_NOTE}`;
      }
      setResults((list) => [
        ...list.filter((item) => item.key !== key),
        { key, failed: !res.ok, text },
      ]);
    }
    touchRunner();
    void refreshOverview();
  };

  if (!sending && !stopped && results.length === 0) return null;

  const progress =
    runner.campaign &&
    ` · 已寄出 ${runner.campaign.counts.sent}／${runner.campaign.counts.total}`;
  const pauseButton = (
    <button type="button" className="vis-btn" onClick={() => void pause()}>
      暫停寄送
    </button>
  );

  return (
    <div className="mail-banner">
      {results.map((result) => (
        <div
          key={result.key}
          className={`${result.failed ? 'vis-error' : 'vis-notice'} vis-toolbar`}
          aria-label="暫停結果"
          role="group"
        >
          <span role={result.failed ? 'alert' : 'status'}>{result.text}</span>
          <button
            type="button"
            className="vis-btn"
            onClick={() => drop(result.key)}
          >
            關閉訊息
          </button>
        </div>
      ))}
      {sending && (
        <div
          className="vis-notice vis-toolbar"
          aria-label="寄送中"
          role="group"
        >
          <span>
            寄送中：{subject}
            {progress}
          </span>
          {pauseButton}
        </div>
      )}
      {stopped && (
        <div
          className="vis-notice vis-toolbar"
          aria-label="寄送已停下"
          role="group"
        >
          <span role="alert">
            寄送已停下：{subject}
            {progress}。{runner.message}
            {cron && CRON_NOTE}
            {mayStillSend(runner) &&
              `本頁沒有在逐批寄送，要按「繼續寄送」才會接著寄。伺服器端可能仍是寄送狀態。${scheduleNote(label)}`}
          </span>
          {cron && pauseButton}
          <button
            type="button"
            className="vis-btn"
            onClick={() => setClosed(true)}
          >
            關閉
          </button>
        </div>
      )}
    </div>
  );
}
