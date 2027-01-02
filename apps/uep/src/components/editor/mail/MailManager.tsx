/** 後台「通知信」頁 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';

import { currentTarget } from '../visibility/targetEnv';

import CampaignList from './CampaignList';
import DraftEditor from './DraftEditor';
import OverviewPanel from './OverviewPanel';
import ProgressView from './ProgressView';
import SendingBanner from './SendingBanner';
import SubscribersPanel from './SubscribersPanel';
import SuppressionsPanel from './SuppressionsPanel';
import { fetchOverview, type MailOverview, type MailResult } from './mailApi';
import { errorText, scheduleNote } from './mailLogic';
import type { MailEnv } from './mailShared';
import {
  getRunnerState,
  campaignKey,
  cronWillResume,
  isSending,
  mayStillSend,
  stopSending,
  subscribeRunner,
  TARGET_CHANGED,
  type RunnerState,
} from './sendRunner';
import '../visibility/Visibility.css';
import './Mail.css';

const TABS = [
  { id: 'campaigns', label: '通知信' },
  { id: 'subscribers', label: '訂閱者' },
  { id: 'suppressions', label: '不再寄送' },
] as const;

type View =
  | { kind: 'list' }
  | { kind: 'draft'; id: string | null }
  | { kind: 'progress'; id: string; note?: string };

/** 切換環境時還沒了結的一封信，內容是切換當下的事實 */
interface LeftBehind {
  key: string;
  base: string;
  label: string;
  subject: string;
  /**
   * sending：正在寄送；accepted：伺服器已接受但本頁沒有接著寄；
   * maybe：伺服器端可能仍在寄；cron：等排程續寄
   */
  state: 'sending' | 'accepted' | 'maybe' | 'cron';
}

function leftBehindOf(run: RunnerState): LeftBehind | null {
  if (!run.origin || !run.campaignId) return null;
  const state =
    isSending(run) || run.error === TARGET_CHANGED
      ? 'sending'
      : run.phase !== 'stopped'
        ? null
        : cronWillResume(run)
          ? 'cron'
          : mayStillSend(run)
            ? 'maybe'
            : null;
  if (!state) return null;
  return {
    key: campaignKey(run.origin.base, run.campaignId),
    base: run.origin.base,
    label: run.origin.label,
    subject: run.campaign?.subject ?? run.subject,
    state,
  };
}

function leftBehindText(item: LeftBehind, currentBase: string) {
  const here = item.base === currentBase;
  const how = here ? '從清單開啟它按「暫停」' : `切回${item.label}按「暫停」`;
  const head = `切換環境時，${item.label}的通知「${item.subject}」`;
  if (item.state === 'cron') {
    return `${head}因額度用完暫停。每日排程會自動續寄，不想寄要${how}。`;
  }
  if (item.state === 'accepted') {
    const where = here ? '可以從清單開啟它處理' : `要切回${item.label}處理`;
    return `${head}已確認寄出或繼續，目前是寄送狀態，本頁沒有接著寄。${where}。${scheduleNote(item.label)}`;
  }
  const status = item.state === 'sending' ? '正在寄送中' : '可能仍在寄送狀態';
  return `${head}${status}。要暫停請${how}。${scheduleNote(item.label)}`;
}

const addLeft = (list: LeftBehind[], left: LeftBehind) => [
  ...list.filter((item) => item.key !== left.key),
  left,
];

export default function MailManager() {
  const [tab, setTab] = useState<string>(TABS[0].id);
  const [view, setView] = useState<View>({ kind: 'list' });
  const [target, setTarget] = useState(currentTarget);
  /** 只有最後一次總覽讀取可以更新畫面 */
  const overviewSeq = useRef(0);
  /** 換環境時遞增，整個內容重新掛載 */
  const [epoch, setEpoch] = useState(0);
  const [overview, setOverview] = useState<MailOverview | null>(null);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [schemaMissing, setSchemaMissing] = useState(false);
  const [notConfigured, setNotConfigured] = useState(false);
  const [authLost, setAuthLost] = useState(false);
  const [notice, setNotice] = useState('');
  const [leftBehind, setLeftBehind] = useState<LeftBehind[]>([]);
  const targetRef = useRef(target);
  const runner = useSyncExternalStore(
    subscribeRunner,
    getRunnerState,
    getRunnerState
  );
  const sending = isSending(runner);

  const report = useCallback((res: MailResult<unknown>) => {
    if (res.error === 'mail_schema_missing') setSchemaMissing(true);
    if (res.error === 'mail_not_configured') setNotConfigured(true);
    if (res.error === 'Unauthorized') setAuthLost(true);
    return errorText(res);
  }, []);

  const refreshOverview = useCallback(async () => {
    const seq = ++overviewSeq.current;
    const res = await fetchOverview();
    if (seq !== overviewSeq.current) return res.data ?? null;
    if (res.ok && res.data) {
      setOverview(res.data);
      setOverviewError(null);
      setSchemaMissing(false);
      setAuthLost(false);
      return res.data;
    }
    // 保留上一次讀到的值：背景重讀失敗不代表寄信設定有變
    setOverviewError(`讀取總覽失敗。${report(res)}`);
    return null;
  }, [report]);

  const reload = useCallback(() => {
    targetRef.current = currentTarget();
    setTarget(targetRef.current);
    setView({ kind: 'list' });
    setOverview(null);
    setOverviewError(null);
    setSchemaMissing(false);
    setNotConfigured(false);
    setEpoch((n) => n + 1);
    void refreshOverview();
  }, [refreshOverview]);

  const switchTarget = useCallback(
    (message: string) => {
      // 停止會清掉寄送狀態，要先記下；環境取自發起當下
      const left = leftBehindOf(getRunnerState());
      if (left) {
        setLeftBehind((list) => addLeft(list, left));
      }
      stopSending();
      reload();
      setNotice(message);
    },
    [reload]
  );

  const guard = useCallback(() => {
    if (currentTarget().base === targetRef.current.base) return true;
    switchTarget('目標環境已經切換，沒有送出任何變更。已重新讀取。');
    return false;
  }, [switchTarget]);

  const arrived = useCallback<MailEnv['arrived']>(
    (origin, { id, subject, state }) => {
      if (currentTarget().base === origin.base) return true;
      if (state) {
        const left = {
          key: campaignKey(origin.base, id),
          base: origin.base,
          label: origin.label,
          subject,
          state,
        };
        setLeftBehind((list) => addLeft(list, left));
      }
      // 本頁還停在原環境時才需要重讀；已經換過的話，新環境的寄送不受影響
      if (currentTarget().base !== targetRef.current.base) {
        switchTarget('目標環境已經切換，畫面已重新讀取。');
      }
      return false;
    },
    [switchTarget]
  );

  /** 重讀設定狀態，不重掛內容，未儲存的草稿保留 */
  const recheck = () => {
    if (!guard()) return;
    setSchemaMissing(false);
    setNotConfigured(false);
    void refreshOverview();
  };

  useEffect(() => {
    void refreshOverview();
    // 離開頁面後不再送下一批
    return () => stopSending();
  }, [refreshOverview]);

  // Test Mode 可能在別的分頁切換，回到這一頁時重查
  useEffect(() => {
    const check = () => {
      if (currentTarget().base === targetRef.current.base) return;
      switchTarget('目標環境已經切換，畫面已重新讀取，未儲存的內容不保留。');
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') check();
    };
    // 從瀏覽器快取還原的頁面不可接著跑計時器
    const onPageHide = () => stopSending();
    window.addEventListener('focus', check);
    window.addEventListener('pagehide', onPageHide);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('focus', check);
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [switchTarget]);

  // 逐批寄送停下來後更新額度
  useEffect(() => {
    if (sending) return;
    if (runner.error === TARGET_CHANGED) {
      switchTarget('目標環境已經切換，已停止逐批寄送並重新讀取。');
      return;
    }
    if (runner.error) report({ ok: false, error: runner.error });
    if (runner.phase !== 'idle') void refreshOverview();
  }, [
    sending,
    runner.phase,
    runner.error,
    report,
    refreshOverview,
    switchTarget,
  ]);

  const env: MailEnv = {
    target,
    overview,
    blocked:
      notConfigured || overview?.mailConfigured === false
        ? '寄信尚未設定，無法寄送。'
        : overview
          ? null
          : '尚未取得寄信狀態，暫時無法寄送。',
    guard,
    arrived,
    report,
    refreshOverview,
  };
  const unconfigured = notConfigured || overview?.mailConfigured === false;
  const back = () => {
    setView({ kind: 'list' });
    void refreshOverview();
  };

  return (
    <div className="vis mail">
      <p className="vis-target">目標：{target.label}</p>
      {/* 必須是捲動容器的直接子元素，捲到下方才黏得住 */}
      <SendingBanner env={env} runner={runner} />
      <div aria-live="polite">
        {notice && (
          <div className="vis-notice vis-toolbar">
            <span>{notice}</span>
            <button
              type="button"
              className="vis-btn"
              onClick={() => setNotice('')}
            >
              知道了
            </button>
          </div>
        )}
        {leftBehind.map((item) => (
          <div key={item.key} className="vis-error vis-toolbar">
            <span>{leftBehindText(item, target.base)}</span>
            <button
              type="button"
              className="vis-btn"
              onClick={() =>
                setLeftBehind((list) =>
                  list.filter((other) => other.key !== item.key)
                )
              }
            >
              關閉提示
            </button>
          </div>
        ))}
        {authLost && (
          <div className="vis-error">
            登入已失效。請另開分頁到{' '}
            <a href="/admin/logout" target="_blank" rel="noopener">
              重新登入
            </a>
            ，再回到這一頁操作。
          </div>
        )}
      </div>

      {schemaMissing ? (
        <section className="vis-card mail-state" role="alert">
          <h3>寄信功能尚未啟用</h3>
          <p>{target.label}的寄信資料表還沒建立。</p>
          <p className="vis-muted">
            套用 content-api 的資料庫 migration 後再重新檢查。
          </p>
          <button type="button" className="vis-btn" onClick={recheck}>
            重新檢查
          </button>
        </section>
      ) : (
        <div key={epoch}>
          {unconfigured && (
            <section className="vis-card mail-state" role="alert">
              <h3>寄信尚未設定</h3>
              <p>{target.label}缺少寄信需要的金鑰、寄件者或網址設定。</p>
              <p className="vis-muted">
                {overview?.mailConfigured === false
                  ? '測試信與寄送停用，草稿的編輯與預覽照常可用。'
                  : '測試信與寄送停用。'}
              </p>
              <button type="button" className="vis-btn" onClick={recheck}>
                重新檢查
              </button>
            </section>
          )}
          <div className="vis-tabs" role="tablist">
            {TABS.map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={tab === t.id}
                className={`vis-tab${tab === t.id ? ' active' : ''}`}
                onClick={() => setTab(t.id)}
              >
                {t.label}
              </button>
            ))}
          </div>

          {/* 切換分頁籤時保留未儲存的草稿 */}
          <div hidden={tab !== 'campaigns'}>
            {overviewError && (
              <div className="vis-error" role="alert">
                {overviewError}
              </div>
            )}
            <OverviewPanel env={env} />
            {view.kind === 'list' && (
              <CampaignList
                env={env}
                reloadKey={sending ? -1 : runner.revision}
                onNew={() => setView({ kind: 'draft', id: null })}
                onOpen={(c) =>
                  setView({
                    kind: c.status === 'draft' ? 'draft' : 'progress',
                    id: c.id,
                  })
                }
              />
            )}
            {view.kind === 'draft' && (
              <DraftEditor
                key={view.id ?? 'new'}
                env={env}
                initialId={view.id}
                onBack={back}
                onLeft={(id, note) => setView({ kind: 'progress', id, note })}
              />
            )}
            {view.kind === 'progress' && (
              <ProgressView
                key={view.id}
                env={env}
                id={view.id}
                initialNotice={view.note}
                onBack={back}
              />
            )}
          </div>
          {tab === 'subscribers' && <SubscribersPanel env={env} />}
          {tab === 'suppressions' && <SuppressionsPanel env={env} />}
        </div>
      )}
    </div>
  );
}
