/** Lore Vault 登入鎖定狀態、登入紀錄與解除鎖定 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { isTestMode } from '../../lib/apiBase';
import {
  LOGIN_RESULTS,
  type LockState,
  type LoginLogData,
  type LoginLogItem,
  type LoginResult,
  type LoreVaultError,
  type LoreVaultReply,
  type UnlockData,
} from '../../lib/loreVault/types';

import './LoreVaultLockPanel.css';

const PAGE_SIZE = 50;
const TRUNCATE_AT = 24;

const RESULT_LABELS: Record<LoginResult, string> = {
  success: '登入成功',
  bad_credentials: '帳號或密碼錯誤',
  locked: '鎖定中被拒',
  no_account: '尚未設定帳號',
  unlock: '解除鎖定',
};

const resultLabel = (result: string) =>
  RESULT_LABELS[result as LoginResult] ?? `其他（${result}）`;

const LIMIT_NOTE =
  '遠端解除每 15 分鐘最多 5 次，另有每日上限（預設 10 次，台北時間換日重置）。';

function waitText(seconds: number): string {
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `${minutes} 分鐘`;
  const rest = minutes % 60;
  return `${Math.floor(minutes / 60)} 小時${rest ? ` ${rest} 分鐘` : ''}`;
}

/** 解除請求送出後發生這些錯誤時，上游可能已經完成解除 */
const UNCERTAIN_CODES: ReadonlySet<string> = new Set([
  'upstream_timeout',
  'upstream_unreachable',
  'upstream_invalid',
  'upstream_error',
]);

function unlockErrorText(error: LoreVaultError): string {
  const text = errorText(error);
  return UNCERTAIN_CODES.has(error.code)
    ? `${text}解除結果不明，以重新讀取的狀態為準。`
    : text;
}

function errorText({ code, retryAfter }: LoreVaultError): string {
  const later = retryAfter ? `約 ${waitText(retryAfter)}後可再試。` : '';
  switch (code) {
    case 'unauthenticated':
      return '需要以管理員帳號登入（本機的免登入模式不適用）。請登出後重新登入。';
    case 'forbidden':
      return '權限不足：只有最高管理員可以使用這項功能。';
    case 'not_configured':
      return '尚未設定 Lore Vault 的位址或權杖（或設定無效），功能停用中。';
    case 'server_misconfigured':
      return '伺服器缺少登入驗證設定，功能停用中。';
    case 'test_mode':
      return '測試環境下停用解除鎖定。';
    case 'invalid_operator':
      return '你的管理員帳號名稱無法記為操作者（需 1–55 個可列印字元且不含空白），無法從這裡解除鎖定。';
    case 'unlock_rate_limited':
      return `解除次數過多。${later}${LIMIT_NOTE}`;
    case 'unlock_daily_limit_reached':
      return `今日遠端解除次數已用完。${later}${LIMIT_NOTE}急需解鎖請在主機以指令操作。`;
    case 'unlock_remote_disabled':
      return 'Lore Vault 已停用遠端解除鎖定，需在主機上操作。';
    case 'upstream_rate_limited':
      return `請求過於頻繁。${later}`;
    case 'upstream_auth':
      return '設定問題：Lore Vault 拒絕了伺服器的憑證，請檢查權杖與 Access 設定。';
    case 'upstream_timeout':
      return 'Lore Vault 回應逾時。';
    case 'upstream_unreachable':
      return '連不上 Lore Vault。';
    case 'upstream_not_found':
      return '上游沒有這個端點，可能尚未部署。';
    case 'upstream_invalid':
    case 'upstream_error':
      return 'Lore Vault 回應異常。';
    default:
      return '請求失敗，請重新整理頁面後再試。';
  }
}

async function post<T>(
  action: 'login-log' | 'unlock',
  body: Record<string, unknown>
): Promise<LoreVaultReply<T>> {
  try {
    const res = await fetch(`/api/lore-vault/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
    });
    const reply = (await res.json()) as LoreVaultReply<T>;
    if (reply.ok === true || reply.error?.code) return reply;
    return { ok: false, error: { code: 'upstream_error' } };
  } catch {
    return { ok: false, error: { code: 'upstream_error' } };
  }
}

function formatTime(value: string | null): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('zh-TW', {
    timeZone: 'Asia/Taipei',
    hour12: false,
  });
}

/** 過長的未驗證字串先截斷，點一下看全文 */
function LongText({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const chars = [...text];
  if (chars.length <= TRUNCATE_AT) return <span>{text}</span>;
  return (
    <button
      type="button"
      className="lv-long"
      aria-expanded={open}
      title={open ? '收合' : '顯示全文'}
      onClick={() => setOpen((v) => !v)}
    >
      {open ? text : `${chars.slice(0, TRUNCATE_AT).join('')}…`}
    </button>
  );
}

export default function LoreVaultLockPanel(): React.JSX.Element {
  const [lock, setLock] = useState<LockState | null>(null);
  const [items, setItems] = useState<LoginLogItem[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [filter, setFilter] = useState<LoginResult | ''>('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<LoreVaultError | null>(null);
  const [testMode, setTestMode] = useState(isTestMode);
  const [confirming, setConfirming] = useState(false);
  const [unlocking, setUnlocking] = useState(false);
  const [unlockError, setUnlockError] = useState<LoreVaultError | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const mounted = useRef(true);
  const sequence = useRef(0);
  const busy = useRef(false);
  const filterRef = useRef(filter);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const stateTitleRef = useRef<HTMLHeadingElement>(null);
  const refocusTrigger = useRef(false);

  /** 不帶 `beforeSeq` 時重讀第一頁；較舊請求的回應一律丟棄 */
  const load = useCallback(async (beforeSeq?: number) => {
    const ticket = ++sequence.current;
    setLoading(true);
    setLoadError(null);
    const result = filterRef.current;
    const res = await post<LoginLogData>('login-log', {
      limit: PAGE_SIZE,
      ...(beforeSeq ? { before_seq: beforeSeq } : {}),
      ...(result ? { result: [result] } : {}),
    });
    if (!mounted.current || ticket !== sequence.current) return;
    setLoading(false);
    if (res.ok !== true) {
      setLoadError(res.error);
      // 讀不到現況時不留舊的鎖定狀態，避免依過期資料操作
      if (!beforeSeq) {
        setLock(null);
        setItems([]);
        setHasMore(false);
      }
      return;
    }
    setLock(res.data.lock);
    setItems((prev) =>
      beforeSeq ? [...prev, ...res.data.items] : res.data.items
    );
    setHasMore(res.data.has_more);
    if (res.data.testMode) setTestMode(true);
  }, []);

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
    };
  }, [load]);

  useEffect(() => {
    if (confirming) {
      backRef.current?.focus();
    } else if (refocusTrigger.current) {
      refocusTrigger.current = false;
      triggerRef.current?.focus();
    }
  }, [confirming]);

  const changeFilter = (next: LoginResult | '') => {
    setFilter(next);
    filterRef.current = next;
    setItems([]);
    setHasMore(false);
    void load();
  };

  const cancel = () => {
    refocusTrigger.current = true;
    setConfirming(false);
  };

  const unlock = async () => {
    if (busy.current) return;
    busy.current = true;
    setUnlocking(true);
    setUnlockError(null);
    setNotice(null);
    const res = await post<UnlockData>('unlock', {});
    busy.current = false;
    if (!mounted.current) return;
    setUnlocking(false);
    setConfirming(false);
    // 確認區即將移除，焦點移到狀態區標題
    stateTitleRef.current?.focus();
    if (res.ok !== true) {
      setUnlockError(res.error);
    } else {
      setLock(res.data.lock);
      setNotice(
        res.data.was_locked
          ? '已解除鎖定。'
          : '送出時並未鎖定，失敗次數已歸零。'
      );
    }
    // 失敗也重讀：逾時或回應異常時，解除可能已經生效
    await load();
  };

  const disabledReason = testMode
    ? '測試環境下停用解除鎖定。要操作請先離開測試環境。'
    : !lock
      ? '讀不到鎖定狀態，無法解除鎖定。'
      : !lock.locked
        ? '目前沒有鎖定，不需解除。解除會消耗次數限制並留下紀錄，因此停用。'
        : null;

  // 停用原因出現時收起確認區，避免狀態恢復後它自己冒出來
  if (confirming && disabledReason && !unlocking) setConfirming(false);

  return (
    <div className="lv">
      <h1 className="lv-title">Lore Vault 登入鎖定</h1>
      <p className="lv-note">
        此功能不分環境，操作的是同一個 Lore Vault。
        帳號欄可能含有誤輸入的密碼，請勿截圖或轉貼外流。
      </p>

      {loadError && (
        <div className="lv-alert" role="alert">
          {errorText(loadError)}
        </div>
      )}

      <section className="lv-card" aria-labelledby="lv-state-title">
        <h2
          id="lv-state-title"
          className="lv-card-title"
          ref={stateTitleRef}
          tabIndex={-1}
        >
          鎖定狀態
        </h2>
        {lock ? (
          <dl className="lv-state">
            <div>
              <dt>狀態</dt>
              <dd className={lock.locked ? 'lv-locked' : undefined}>
                {lock.locked ? '已鎖定' : '未鎖定'}
              </dd>
            </div>
            <div>
              <dt>鎖定時間（台北）</dt>
              <dd>
                {lock.locked && !lock.locked_at
                  ? '不明'
                  : formatTime(lock.locked_at)}
              </dd>
            </div>
            <div>
              <dt>今日失敗次數</dt>
              <dd>{lock.failures}</dd>
            </div>
            <div>
              <dt>剩餘次數</dt>
              <dd>{lock.remaining}</dd>
            </div>
            <div>
              <dt>失敗上限</dt>
              <dd>{lock.max_failures}</dd>
            </div>
          </dl>
        ) : (
          <p className="lv-muted">{loading ? '讀取中…' : '沒有資料。'}</p>
        )}

        <div className="lv-actions">
          <button
            type="button"
            ref={triggerRef}
            className="lv-btn"
            disabled={!!disabledReason || confirming || unlocking}
            aria-expanded={confirming}
            onClick={() => {
              setNotice(null);
              setUnlockError(null);
              setConfirming(true);
            }}
          >
            解除鎖定
          </button>
          <button
            type="button"
            className="lv-btn"
            disabled={loading || unlocking}
            onClick={() => void load()}
          >
            重新讀取
          </button>
        </div>
        {disabledReason && <p className="lv-muted">{disabledReason}</p>}

        {confirming && !disabledReason && (
          <div className="lv-confirm" role="group" aria-label="確認解除鎖定">
            <p>
              解除後，任何人都能再次嘗試登入 Lore
              Vault。請先看下方紀錄，確認失敗嘗試是自己人造成的。
            </p>
            <div className="lv-actions">
              <button
                type="button"
                ref={backRef}
                className="lv-btn"
                disabled={unlocking}
                onClick={cancel}
              >
                返回
              </button>
              <button
                type="button"
                className="lv-btn lv-btn--danger"
                disabled={unlocking}
                onClick={() => void unlock()}
              >
                {unlocking ? '解除中…' : '確定解除'}
              </button>
            </div>
          </div>
        )}

        <div aria-live="polite">
          {notice && <p className="lv-success">{notice}</p>}
          {unlockError && (
            <p className="lv-alert">{unlockErrorText(unlockError)}</p>
          )}
        </div>
      </section>

      <section className="lv-card" aria-labelledby="lv-log-title">
        <div className="lv-log-head">
          <h2 id="lv-log-title" className="lv-card-title">
            登入紀錄
          </h2>
          <label className="lv-filter">
            結果
            <select
              value={filter}
              onChange={(e) => changeFilter(e.target.value as LoginResult | '')}
            >
              <option value="">全部</option>
              {LOGIN_RESULTS.map((r) => (
                <option key={r} value={r}>
                  {RESULT_LABELS[r]}
                </option>
              ))}
            </select>
          </label>
        </div>

        {items.length > 0 ? (
          <div className="lv-table-wrap">
            <table className="lv-table">
              <thead>
                <tr>
                  <th scope="col">時間（台北）</th>
                  <th scope="col">IP</th>
                  <th scope="col">帳號</th>
                  <th scope="col">結果</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr key={item.seq}>
                    <td>{formatTime(item.at)}</td>
                    <td>
                      <LongText text={item.ip} />
                    </td>
                    <td>
                      {item.username === null ? (
                        '—'
                      ) : (
                        <LongText text={item.username} />
                      )}
                    </td>
                    <td>{resultLabel(item.result)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="lv-muted">{loading ? '讀取中…' : '沒有紀錄。'}</p>
        )}

        {hasMore && items.length > 0 && (
          <button
            type="button"
            className="lv-btn"
            disabled={loading}
            onClick={() => void load(items[items.length - 1].seq)}
          >
            {loading ? '讀取中…' : '載入更多'}
          </button>
        )}
      </section>
    </div>
  );
}
