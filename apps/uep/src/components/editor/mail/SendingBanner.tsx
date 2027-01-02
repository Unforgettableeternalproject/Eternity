/** 逐批寄送中的常駐提示 */
import { useState } from 'react';

import { pauseCampaign } from './mailApi';
import { PAUSE_FAILED_NOTE } from './mailLogic';
import { ErrorNote, type MailEnv } from './mailShared';
import {
  isSending,
  stopSending,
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
  const { guard, report, refreshOverview } = env;
  const campaign = runner.campaign;

  const pause = async () => {
    const id = runner.campaignId;
    if (!id || !guard()) return;
    setError(null);
    stopSending();
    const res = await pauseCampaign(id);
    if (!res.ok) {
      const note = res.error === 'invalid_state' ? '' : PAUSE_FAILED_NOTE;
      setError(`暫停失敗。${report(res)}${note}`);
    }
    touchRunner();
    void refreshOverview();
  };

  return (
    <>
      <ErrorNote text={error} />
      {isSending(runner) && (
        <div
          className="vis-notice vis-toolbar"
          aria-label="寄送中"
          role="group"
        >
          <span>
            寄送中：{campaign?.subject ?? runner.subject}
            {campaign &&
              ` · 已寄出 ${campaign.counts.sent}／${campaign.counts.total}`}
          </span>
          <button
            type="button"
            className="vis-btn"
            onClick={() => void pause()}
          >
            暫停寄送
          </button>
        </div>
      )}
    </>
  );
}
