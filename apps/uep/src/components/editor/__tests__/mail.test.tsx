/* global HTMLIFrameElement */

import '@testing-library/jest-dom/vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import MailManager from '../mail/MailManager';
import * as api from '../mail/mailApi';
import type {
  CampaignDetail,
  CampaignSummary,
  Candidate,
  DeliveryCounts,
  SendOutcome,
} from '../mail/mailApi';
import {
  errorText,
  LIMITS,
  resumeQuestion,
  RETRY_DELAYS_MS,
  todayRemaining,
} from '../mail/mailLogic';
import {
  getRunnerState,
  resetRunner,
  startSending,
  stopSending,
  touchRunner,
} from '../mail/sendRunner';

const env = vi.hoisted(() => ({
  target: { base: 'https://prod.example', label: '正式環境' },
}));

vi.mock('../visibility/targetEnv', () => ({
  currentTarget: () => ({ ...env.target }),
}));

vi.mock('../mail/mailApi', () => ({
  fetchOverview: vi.fn(),
  fetchCandidates: vi.fn(),
  fetchCampaigns: vi.fn(),
  fetchCampaign: vi.fn(),
  createCampaign: vi.fn(),
  updateCampaign: vi.fn(),
  deleteCampaign: vi.fn(),
  fetchPreview: vi.fn(),
  sendTest: vi.fn(),
  confirmCampaign: vi.fn(),
  sendNext: vi.fn(),
  pauseCampaign: vi.fn(),
  resumeCampaign: vi.fn(),
  cancelCampaign: vi.fn(),
  retryCampaign: vi.fn(),
  fetchSubscribers: vi.fn(),
  fetchSuppressions: vi.fn(),
  removeSuppression: vi.fn(),
}));

const mocked = vi.mocked(api);
const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const EMAIL = 'reader@example.com';
const BASE = 'https://prod.example';
const ORIGIN = { base: BASE, label: '正式環境' };

const ok = <T,>(data: T) => ({ ok: true, data });
const fail = (error: string, details?: api.MailResult<never>['details']) => ({
  ok: false,
  error,
  details,
});

const counts = (extra: Partial<DeliveryCounts> = {}): DeliveryCounts => ({
  total: 0,
  queued: 0,
  sending: 0,
  sent: 0,
  failed: 0,
  skipped: 0,
  unknown: 0,
  ...extra,
});

const summary = (extra: Partial<CampaignSummary> = {}): CampaignSummary => ({
  id: ID,
  subject: '一月通知',
  status: 'draft',
  pauseReason: null,
  createdBy: 'admin',
  createdAt: '2027-01-01T00:00:00.000Z',
  updatedAt: '2027-01-01T00:00:00.000Z',
  confirmedAt: null,
  completedAt: null,
  counts: counts(),
  ...extra,
});

const noFlags = { locked: false, gated: false, notPublic: false };

const detail = (extra: Partial<CampaignDetail> = {}): CampaignDetail => ({
  ...summary(),
  intro: '',
  items: [
    {
      pageId: 'a',
      label: '公告甲',
      title: '公告甲',
      area: 'storage',
      url: 'https://site.example/a',
      available: true,
      flags: noFlags,
    },
  ],
  failures: [],
  ...extra,
});

const candidate = (
  pageId: string,
  title: string,
  extra: Partial<Candidate> = {}
): Candidate => ({
  pageId,
  area: 'history',
  pageType: 'section',
  title,
  slug: pageId,
  url: `https://site.example/${pageId}`,
  updatedAt: '2027-01-01T00:00:00.000Z',
  lastNotifiedAt: null,
  changed: true,
  flags: noFlags,
  ...extra,
});

const quota = {
  day: new Date().toISOString().slice(0, 10),
  limit: 50,
  used: 5,
  remaining: 45,
};
const overview = { recipients: 12, quota, batchSize: 10, mailConfigured: true };

const report = (
  outcome: SendOutcome,
  campaign: Partial<CampaignSummary> = { status: 'sending' }
) => ok({ outcome, batch: null, campaign: summary(campaign), quota });

function defaults() {
  mocked.fetchOverview.mockResolvedValue(ok(overview));
  mocked.fetchCandidates.mockResolvedValue(
    ok({
      announcements: [candidate('a', '公告甲', { area: 'storage' })],
      content: [
        candidate('b', '章節乙'),
        candidate('c', '章節丙', {
          flags: { locked: true, gated: true, notPublic: true },
        }),
      ],
    })
  );
  mocked.fetchCampaigns.mockResolvedValue(ok({ campaigns: [summary()] }));
  mocked.fetchCampaign.mockResolvedValue(ok(detail()));
  mocked.createCampaign.mockResolvedValue(ok(detail()));
  mocked.updateCampaign.mockResolvedValue(ok(detail()));
  mocked.deleteCampaign.mockResolvedValue(ok({ id: ID }));
  mocked.fetchPreview.mockResolvedValue(
    ok({
      subject: '一月通知',
      html: '<p id="mail-body">內容</p><script>window.x=1</script>',
      text: '純文字內容',
    })
  );
  mocked.sendTest.mockResolvedValue(ok({ mailSent: true }));
  mocked.confirmCampaign.mockResolvedValue(
    ok({ campaign: summary({ status: 'sending' }) })
  );
  mocked.sendNext.mockResolvedValue(report('done', { status: 'done' }));
  mocked.pauseCampaign.mockResolvedValue(ok({ campaign: summary() }));
  mocked.resumeCampaign.mockResolvedValue(ok({ campaign: summary() }));
  mocked.cancelCampaign.mockResolvedValue(ok({ campaign: summary() }));
  mocked.retryCampaign.mockResolvedValue(
    ok({ queued: 1, campaign: summary() })
  );
  mocked.fetchSubscribers.mockResolvedValue(
    ok({
      counts: { pending: 0, active: 1, unsubscribed: 0, suppressed: 0 },
      subscribers: [
        {
          userId: 1,
          username: 'reader',
          alias: '讀者甲',
          accountActive: true,
          email: EMAIL,
          status: 'active',
          verifiedAt: null,
          updatedAt: '2027-01-01T00:00:00.000Z',
        },
      ],
    })
  );
  mocked.fetchSuppressions.mockResolvedValue(
    ok({
      suppressions: [
        {
          hashPrefix: 'abcdef012345',
          reason: 'bounce',
          createdAt: '2027-01-01T00:00:00.000Z',
        },
      ],
    })
  );
  mocked.removeSuppression.mockResolvedValue(ok({ removed: true }));
}

beforeEach(() => {
  env.target = { base: BASE, label: '正式環境' };
  vi.clearAllMocks();
  resetRunner();
  defaults();
});

afterEach(() => {
  cleanup();
  resetRunner();
  vi.useRealTimers();
});

const button = (name: string | RegExp) =>
  screen.getByRole('button', { name }) as HTMLButtonElement;
const click = (name: string | RegExp) => fireEvent.click(button(name));

/** 繼續寄送要就地確認才會開始 */
const resumeSending = () => {
  click('繼續寄送');
  click('確定繼續');
};

async function openNew() {
  render(<MailManager />);
  fireEvent.click(await screen.findByRole('button', { name: '新增通知' }));
  await screen.findByLabelText('公告甲');
}

async function openCampaign(value: CampaignDetail) {
  mocked.fetchCampaigns.mockResolvedValue(ok({ campaigns: [value] }));
  mocked.fetchCampaign.mockResolvedValue(ok(value));
  render(<MailManager />);
  fireEvent.click(await screen.findByRole('button', { name: value.subject }));
}

const openDraft = async (value: CampaignDetail = detail()) => {
  await openCampaign(value);
  await screen.findByRole('heading', { name: '編輯草稿' });
  await screen.findByRole('checkbox', { name: '章節乙' });
};

const openProgress = async (value: Partial<CampaignDetail>) => {
  await openCampaign(detail({ status: 'paused', ...value }));
  await screen.findByRole('heading', { name: '寄送進度' });
};

const checked = (name: string) =>
  (screen.getByRole('checkbox', { name }) as HTMLInputElement).checked;

describe('草稿與候選項目', () => {
  it('帶標記的項目有提示且預設不勾，全選有變動會略過', async () => {
    await openNew();
    expect(checked('章節丙')).toBe(false);
    expect(screen.getByText('封存')).toBeInTheDocument();
    expect(screen.getByText('有解鎖條件')).toBeInTheDocument();
    expect(screen.getByText('訪客讀不到')).toBeInTheDocument();
    expect(screen.getByText(/標題可能劇透/)).toBeInTheDocument();

    click('全選上次之後有變動的項目');
    expect([checked('公告甲'), checked('章節乙'), checked('章節丙')]).toEqual([
      true,
      true,
      false,
    ]);
    expect(
      screen.getByText('已加入 2 項，1 項帶有標記未勾選。')
    ).toBeInTheDocument();
  });

  it('儲存時省略空白的顯示文字', async () => {
    await openNew();
    fireEvent.click(screen.getByRole('checkbox', { name: '公告甲' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '章節乙' }));
    fireEvent.change(screen.getByLabelText('「章節乙」的顯示文字'), {
      target: { value: '新的一節' },
    });
    fireEvent.change(screen.getByLabelText(/^主旨/), {
      target: { value: ' 一月通知 ' },
    });
    click('儲存草稿');
    await waitFor(() =>
      expect(mocked.createCampaign).toHaveBeenCalledWith({
        subject: '一月通知',
        intro: '',
        items: [{ pageId: 'a' }, { pageId: 'b', label: '新的一節' }],
      })
    );
  });

  it('超過欄位上限時就地提示並停用儲存', async () => {
    await openNew();
    fireEvent.change(screen.getByLabelText(/^主旨/), {
      target: { value: 'x'.repeat(LIMITS.subject + 1) },
    });
    fireEvent.change(screen.getByLabelText(/^短引言/), {
      target: { value: 'x'.repeat(LIMITS.intro + 1) },
    });
    fireEvent.click(screen.getByRole('checkbox', { name: '公告甲' }));
    fireEvent.change(screen.getByLabelText('「公告甲」的顯示文字'), {
      target: { value: 'x'.repeat(LIMITS.label + 1) },
    });
    expect(
      screen.getByText(`主旨超過 ${LIMITS.subject} 字`)
    ).toBeInTheDocument();
    expect(screen.getByText(`引言超過 ${LIMITS.intro} 字`)).toBeInTheDocument();
    expect(
      screen.getByText(`有顯示文字超過 ${LIMITS.label} 字`)
    ).toBeInTheDocument();
    expect(button('儲存草稿')).toBeDisabled();
  });

  it('超過項目上限時提示', async () => {
    mocked.fetchCandidates.mockResolvedValue(
      ok({
        announcements: Array.from({ length: LIMITS.items + 1 }, (_, i) =>
          candidate(`p${i}`, `頁${i}`)
        ),
        content: [],
      })
    );
    render(<MailManager />);
    fireEvent.click(await screen.findByRole('button', { name: '新增通知' }));
    await screen.findByLabelText('頁0');
    click('全選上次之後有變動的項目');
    expect(screen.getByText(`項目超過 ${LIMITS.items} 個`)).toBeInTheDocument();
    expect(button('儲存草稿')).toBeDisabled();
  });

  it('不在候選清單的已存項目仍列出，無法寄出的會標明', async () => {
    const base = detail().items[0];
    await openDraft(
      detail({
        items: [
          base,
          {
            ...base,
            pageId: 'gone',
            title: null,
            label: '舊章節',
            url: null,
            area: null,
            flags: null,
            available: false,
          },
        ],
      })
    );
    expect(checked('舊章節')).toBe(true);
    expect(screen.getByText('頁面已消失')).toBeInTheDocument();
    expect(screen.getByText(/這個頁面已無法寄出/)).toBeInTheDocument();
  });

  it('有未儲存的變更時不能預覽、寄測試信與確認寄出', async () => {
    await openDraft();
    fireEvent.change(screen.getByLabelText('測試信收件信箱'), {
      target: { value: EMAIL },
    });
    expect(button('預覽')).toBeEnabled();
    fireEvent.change(screen.getByLabelText(/^主旨/), {
      target: { value: '改過' },
    });
    for (const name of ['預覽', '寄測試信', '確認寄出…']) {
      expect(button(name)).toBeDisabled();
    }
  });

  it('item_unavailable 顯示說明', async () => {
    mocked.updateCampaign.mockResolvedValue(
      fail('item_unavailable', { pageIds: ['a'] })
    );
    await openDraft();
    fireEvent.change(screen.getByLabelText(/^主旨/), {
      target: { value: '改過' },
    });
    click('儲存草稿');
    expect(await screen.findByText(/有項目已經無法寄出/)).toBeInTheDocument();
    expect(screen.getByText(/這個頁面已無法寄出/)).toBeInTheDocument();
  });

  it('刪除草稿要二次確認', async () => {
    await openDraft();
    click('刪除草稿');
    expect(mocked.deleteCampaign).not.toHaveBeenCalled();
    click('刪除');
    await waitFor(() => expect(mocked.deleteCampaign).toHaveBeenCalledWith(ID));
  });
});

describe('預覽、測試信與確認寄出', () => {
  const typeEmail = () =>
    fireEvent.change(screen.getByLabelText('測試信收件信箱'), {
      target: { value: EMAIL },
    });

  it('HTML 預覽放在不允許腳本的 iframe', async () => {
    await openDraft();
    click('預覽');
    const frame = (await screen.findByTitle(
      '信件 HTML 預覽'
    )) as HTMLIFrameElement;
    expect(frame.getAttribute('sandbox')).toBe('');
    expect(frame.getAttribute('srcdoc')).toContain('mail-body');
    expect(document.getElementById('mail-body')).toBeNull();
    expect(screen.getByText('純文字內容')).toBeInTheDocument();
  });

  it.each([
    ['已送出', ok({ mailSent: true }), '測試信已送出。'],
    ['無法確認', ok({ mailSent: false }), /無法確認測試信是否寄出/],
    ['信箱格式', fail('invalid_email'), /電子信箱格式不正確/],
    ['抑制名單', fail('suppressed'), /不再寄送名單上/],
    ['額度', fail('budget_exhausted'), /今天的寄信額度已用完/],
    ['項目失效', fail('item_unavailable'), /有項目已經無法寄出/],
  ])('測試信：%s', async (_name, response, text) => {
    mocked.sendTest.mockResolvedValue(response);
    await openDraft();
    typeEmail();
    click('寄測試信');
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(mocked.sendTest).toHaveBeenCalledWith(ID, EMAIL);
    expect(JSON.stringify(localStorage)).not.toContain(EMAIL);
    expect(window.location.href).not.toContain(EMAIL);
  });

  it('送出中的測試信按鈕停用', async () => {
    mocked.sendTest.mockReturnValue(new Promise(() => {}));
    await openDraft();
    typeEmail();
    click('寄測試信');
    expect(button('寄送中…')).toBeDisabled();
  });

  it('二次確認顯示人數、主旨與目標，確認後開始寄送', async () => {
    await openDraft();
    click('確認寄出…');
    const box = await screen.findByRole('group', { name: '確認寄出' });
    expect(box).toHaveTextContent('目標：正式環境');
    expect(box).toHaveTextContent('主旨：一月通知');
    expect(box).toHaveTextContent('收件人數：12');
    expect(mocked.confirmCampaign).not.toHaveBeenCalled();

    mocked.fetchCampaign.mockResolvedValue(ok(detail({ status: 'done' })));
    click('寄給 12 人');
    await screen.findByRole('heading', { name: '寄送進度' });
    expect(mocked.confirmCampaign).toHaveBeenCalledWith(ID, detail().updatedAt);
    await waitFor(() => expect(mocked.sendNext).toHaveBeenCalledTimes(1));
  });

  it.each([
    'no_items',
    'no_recipients',
    'item_unavailable',
    'not_draft',
    'invalid_state',
  ])('確認失敗：%s', async (code) => {
    mocked.confirmCampaign.mockResolvedValue(fail(code));
    await openDraft();
    click('確認寄出…');
    fireEvent.click(await screen.findByRole('button', { name: '寄給 12 人' }));
    expect(
      await screen.findByText(`確認寄出失敗。${errorText(fail(code))}`)
    ).toBeInTheDocument();
    expect(mocked.sendNext).not.toHaveBeenCalled();
  });

  it('草稿在別處改過時不進入確認', async () => {
    await openDraft();
    mocked.fetchCampaign.mockResolvedValue(
      ok(detail({ updatedAt: '2027-01-02T00:00:00.000Z', subject: '新主旨' }))
    );
    click('確認寄出…');
    expect(await screen.findByText(/草稿在其他地方改過/)).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: '確認寄出' })).toBeNull();
    expect(button('確認寄出…')).toBeDisabled();
  });

  it('stale_draft：重新載入草稿，重新預覽前不能再確認', async () => {
    mocked.confirmCampaign.mockResolvedValue(fail('stale_draft'));
    await openDraft();
    click('確認寄出…');
    const send = await screen.findByRole('button', { name: '寄給 12 人' });
    mocked.fetchCampaign.mockResolvedValue(
      ok(detail({ updatedAt: '2027-01-02T00:00:00.000Z', subject: '新主旨' }))
    );
    fireEvent.click(send);

    expect(await screen.findByDisplayValue('新主旨')).toBeInTheDocument();
    expect(screen.getByText(/草稿已在別處更新/)).toBeInTheDocument();
    expect(button('確認寄出…')).toBeDisabled();
    expect(mocked.sendNext).not.toHaveBeenCalled();

    click('預覽');
    await screen.findByTitle('信件 HTML 預覽');
    expect(button('確認寄出…')).toBeEnabled();
    expect(screen.queryByText(/草稿已在別處更新/)).toBeNull();
  });

  it('目標環境切換後不送出', async () => {
    await openDraft();
    typeEmail();
    env.target = { base: 'https://test.example', label: '測試環境' };
    click('寄測試信');
    expect(await screen.findByText(/目標環境已經切換/)).toBeInTheDocument();
    expect(mocked.sendTest).not.toHaveBeenCalled();
  });
});

describe('整頁狀態', () => {
  it('mail_schema_missing', async () => {
    mocked.fetchOverview.mockResolvedValue(fail('mail_schema_missing'));
    mocked.fetchCampaigns.mockResolvedValue(fail('mail_schema_missing'));
    render(<MailManager />);
    expect(
      await screen.findByRole('heading', { name: '寄信功能尚未啟用' })
    ).toBeInTheDocument();
    expect(screen.queryByRole('tablist')).toBeNull();
  });

  it('總覽回報未設定時停用寄送按鈕', async () => {
    mocked.fetchOverview.mockResolvedValue(
      ok({ ...overview, mailConfigured: false })
    );
    await openDraft();
    fireEvent.change(screen.getByLabelText('測試信收件信箱'), {
      target: { value: EMAIL },
    });
    expect(
      screen.getByRole('heading', { name: '寄信尚未設定' })
    ).toBeInTheDocument();
    expect(button('寄測試信')).toBeDisabled();
    expect(button('確認寄出…')).toBeDisabled();
    click('預覽');
    expect(await screen.findByTitle('信件 HTML 預覽')).toBeInTheDocument();
  });

  it('端點回 mail_not_configured 時出現整頁提示', async () => {
    mocked.fetchPreview.mockResolvedValue(fail('mail_not_configured'));
    await openDraft();
    click('預覽');
    expect(
      await screen.findByRole('heading', { name: '寄信尚未設定' })
    ).toBeInTheDocument();
    expect(button('確認寄出…')).toBeDisabled();
    expect(screen.queryByText(/預覽照常可用/)).toBeNull();
  });

  it('401 提示重新登入', async () => {
    mocked.fetchOverview.mockResolvedValue(fail('Unauthorized'));
    render(<MailManager />);
    expect(
      await screen.findByRole('link', { name: '重新登入' })
    ).toHaveAttribute('href', '/admin/logout');
  });

  it.each([
    ['invalid_json', /格式不正確/],
    ['not_found', /找不到這筆資料/],
    ['method_not_allowed', /不接受這個操作/],
  ])('讀取錯誤：%s', async (code, text) => {
    mocked.fetchCampaigns.mockResolvedValue(fail(code));
    render(<MailManager />);
    expect(await screen.findByText(text)).toBeInTheDocument();
  });

  it('其餘錯誤碼都有中文說明', () => {
    for (const code of [
      'not_draft',
      'not_confirmed',
      'campaign_cancelled',
      'campaign_paused',
      'invalid_state',
      'nothing_to_retry',
      'stale_draft',
    ]) {
      expect(errorText(fail(code))).not.toContain(code);
    }
    expect(
      errorText(fail('invalid_input', { field: 'expectedUpdatedAt' }))
    ).toMatch(/缺少草稿版本/);
    for (const field of ['subject', 'intro', 'items']) {
      expect(errorText(fail('invalid_input', { field }))).toMatch(/上限|最多/);
    }
  });
});

describe('逐批寄送', () => {
  const flush = () => vi.advanceTimersByTimeAsync(0);

  beforeEach(() => {
    vi.useFakeTimers();
  });

  it('sent 立刻續送，done 停止', async () => {
    mocked.sendNext
      .mockResolvedValueOnce(report('sent'))
      .mockResolvedValueOnce(report('sent'))
      .mockResolvedValueOnce(report('done', { status: 'done' }));
    startSending(ID, ORIGIN);
    await flush();
    expect(mocked.sendNext).toHaveBeenCalledTimes(3);
    expect(getRunnerState().phase).toBe('done');
  });

  it.each([
    'budget',
    'provider_quota',
    'rejected',
    'mail_unavailable',
  ] as const)('%s 停下並顯示原因', async (outcome) => {
    mocked.sendNext.mockResolvedValue(report(outcome));
    startSending(ID, ORIGIN);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(mocked.sendNext).toHaveBeenCalledTimes(1);
    expect(getRunnerState().phase).toBe('stopped');
    expect(getRunnerState().message).toBeTruthy();
  });

  it.each(['busy', 'rate_limited', 'uncertain'] as const)(
    '%s 依間隔重試到上限',
    async (outcome) => {
      mocked.sendNext.mockResolvedValue(report(outcome));
      startSending(ID, ORIGIN);
      await flush();
      for (const [i, delay] of RETRY_DELAYS_MS.entries()) {
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(mocked.sendNext).toHaveBeenCalledTimes(i + 1);
        await vi.advanceTimersByTimeAsync(1);
        expect(mocked.sendNext).toHaveBeenCalledTimes(i + 2);
      }
      expect(getRunnerState().phase).toBe('stopped');
    }
  );

  it('等待總長超過伺服器認領一批的時間', () => {
    expect(RETRY_DELAYS_MS.reduce((a, b) => a + b, 0)).toBeGreaterThan(120_000);
  });

  it('送出成功後重試次數歸零', async () => {
    mocked.sendNext
      .mockResolvedValueOnce(report('busy'))
      .mockResolvedValueOnce(report('sent'))
      .mockResolvedValueOnce(report('busy'))
      .mockResolvedValue(report('done', { status: 'done' }));
    startSending(ID, ORIGIN);
    await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS[0] * 2);
    expect(mocked.sendNext).toHaveBeenCalledTimes(4);
  });

  it('連線失敗視為稍後再試', async () => {
    mocked.sendNext
      .mockResolvedValueOnce(fail('TypeError: Failed to fetch'))
      .mockResolvedValue(report('done', { status: 'done' }));
    startSending(ID, ORIGIN);
    await flush();
    expect(mocked.sendNext).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS[0]);
    expect(getRunnerState().phase).toBe('done');
  });

  it.each([
    'not_confirmed',
    'campaign_cancelled',
    'campaign_paused',
    'Unauthorized',
    'mail_schema_missing',
    'not_found',
  ])('%s 不重試', async (code) => {
    mocked.sendNext.mockResolvedValue(fail(code));
    startSending(ID, ORIGIN);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(mocked.sendNext).toHaveBeenCalledTimes(1);
    expect(getRunnerState()).toMatchObject({ phase: 'stopped', error: code });
  });

  it('同一時間只有一個請求，停止後重新開始也要等它回來', async () => {
    let release: (value: ReturnType<typeof report>) => void = () => {};
    mocked.sendNext
      .mockReturnValueOnce(new Promise((resolve) => (release = resolve)))
      .mockResolvedValue(report('done', { status: 'done' }));
    startSending(ID, ORIGIN);
    startSending(ID, ORIGIN);
    expect(startSending('other', ORIGIN)).toBe(false);
    stopSending();
    startSending(ID, ORIGIN);
    await flush();
    expect(mocked.sendNext).toHaveBeenCalledTimes(1);
    release(report('sent'));
    await flush();
    expect(mocked.sendNext).toHaveBeenCalledTimes(2);
  });

  it('目標環境切換後不再送下一批', async () => {
    // 迴圈若停不下來，第二批回 done 讓它結束，斷言才跑得到
    mocked.sendNext.mockResolvedValue(report('done', { status: 'done' }));
    mocked.sendNext.mockImplementationOnce(async () => {
      env.target = { base: 'https://test.example', label: '測試環境' };
      return report('sent');
    });
    startSending(ID, ORIGIN);
    await flush();
    expect(mocked.sendNext).toHaveBeenCalledTimes(1);
    expect(getRunnerState().phase).toBe('stopped');
  });
});

describe('寄送進度與操作', () => {
  it('重新開啟時不自動寄送，按下後接著寄', async () => {
    await openProgress({ status: 'sending', counts: counts({ queued: 3 }) });
    expect(mocked.sendNext).not.toHaveBeenCalled();
    resumeSending();
    await waitFor(() => expect(mocked.sendNext).toHaveBeenCalledTimes(1));
    expect(mocked.resumeCampaign).not.toHaveBeenCalled();
  });

  it('額度暫停直接送下一批', async () => {
    await openProgress({ pauseReason: 'budget' });
    resumeSending();
    await waitFor(() => expect(mocked.sendNext).toHaveBeenCalledTimes(1));
    expect(mocked.resumeCampaign).not.toHaveBeenCalled();
  });

  it('手動暫停先解除再寄', async () => {
    await openProgress({ pauseReason: 'manual' });
    resumeSending();
    await waitFor(() => expect(mocked.sendNext).toHaveBeenCalledTimes(1));
    expect(mocked.resumeCampaign).toHaveBeenCalledWith(ID);
  });

  it('寄送中按暫停後不再送下一批', async () => {
    mocked.sendNext.mockReturnValue(new Promise(() => {}));
    await openProgress({ status: 'sending' });
    resumeSending();
    await act(async () => {});
    click('暫停');
    await waitFor(() => expect(mocked.pauseCampaign).toHaveBeenCalledWith(ID));
    expect(mocked.sendNext).toHaveBeenCalledTimes(1);
    expect(getRunnerState().phase).toBe('idle');
  });

  it('取消要二次確認', async () => {
    await openProgress({ pauseReason: 'manual' });
    click('取消寄送');
    expect(mocked.cancelCampaign).not.toHaveBeenCalled();
    click('確定取消');
    await waitFor(() => expect(mocked.cancelCampaign).toHaveBeenCalledWith(ID));
  });

  it('重試失敗的信並接著寄，失敗清單列出原因', async () => {
    await openProgress({
      status: 'done',
      counts: counts({ failed: 1 }),
      failures: [
        {
          userId: 1,
          username: 'reader',
          email: EMAIL,
          status: 'failed',
          error: 'validation_error (422)',
          attempts: 1,
        },
      ],
    });
    expect(screen.getByText(/validation_error/)).toBeInTheDocument();
    mocked.retryCampaign.mockResolvedValue(
      ok({ queued: 1, campaign: summary({ status: 'sending' }) })
    );
    click('重試失敗的 1 封');
    click('確定重試');
    await waitFor(() => expect(mocked.sendNext).toHaveBeenCalledTimes(1));
    expect(mocked.retryCampaign).toHaveBeenCalledWith(ID);
  });

  it('暫停中重試不會開始寄，提示要按繼續', async () => {
    mocked.retryCampaign.mockResolvedValue(
      ok({ queued: 1, campaign: summary({ status: 'paused' }) })
    );
    await openProgress({
      pauseReason: 'manual',
      counts: counts({ failed: 1 }),
    });
    click('重試失敗的 1 封');
    click('確定重試');
    expect(
      await screen.findByText(/1 封已放回待寄。目前仍是暫停狀態/)
    ).toBeInTheDocument();
    expect(mocked.sendNext).not.toHaveBeenCalled();
    expect(button('繼續寄送')).toBeEnabled();
  });

  it('供應商錯誤暫停且只剩失敗時，只能重試或取消', async () => {
    await openProgress({
      pauseReason: 'provider_error',
      counts: counts({ failed: 2 }),
    });
    expect(screen.getByText(/不會自動結束/)).toBeInTheDocument();
    expect(button('繼續寄送')).toBeDisabled();
    expect(button('重試失敗的 2 封')).toBeEnabled();
    expect(button('取消寄送')).toBeEnabled();
  });

  it('暫停的通知已無信可送時，繼續後顯示為完成', async () => {
    await openProgress({ pauseReason: 'budget' });
    mocked.fetchCampaign.mockResolvedValue(ok(detail({ status: 'done' })));
    resumeSending();
    expect(await screen.findByText('已完成')).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: '繼續寄送' })).toBeNull()
    );
    expect(screen.queryByRole('button', { name: '取消寄送' })).toBeNull();
  });

  it('暫停的通知在別處收尾後，重新讀取顯示為完成', async () => {
    await openProgress({ pauseReason: 'manual' });
    mocked.fetchCampaign.mockResolvedValue(ok(detail({ status: 'done' })));
    click('重新讀取');
    expect(await screen.findByText('已完成')).toBeInTheDocument();
  });

  it('結果不明標示為很可能已寄達，沒有重試按鈕', async () => {
    await openProgress({
      status: 'done',
      counts: counts({ unknown: 1 }),
      failures: [
        {
          userId: 1,
          username: null,
          email: null,
          status: 'unknown',
          error: null,
          attempts: 1,
        },
      ],
    });
    expect(screen.getByText('結果不明，很可能已寄達')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /重試/ })).toBeNull();
  });

  it('沒有可重試時顯示說明且不寄送', async () => {
    mocked.retryCampaign.mockResolvedValue(fail('nothing_to_retry'));
    await openProgress({ status: 'done', counts: counts({ failed: 1 }) });
    click('重試失敗的 1 封');
    click('確定重試');
    expect(await screen.findByText(/沒有可以重試的信/)).toBeInTheDocument();
    expect(mocked.sendNext).not.toHaveBeenCalled();
  });
});

describe('寄送狀態呈現在畫面上', () => {
  it('停下時顯示原因、重讀失敗清單並可繼續', async () => {
    await openProgress({ status: 'sending', counts: counts({ queued: 2 }) });
    mocked.sendNext.mockResolvedValue(
      report('rejected', { status: 'paused', pauseReason: 'provider_error' })
    );
    mocked.fetchCampaign.mockResolvedValue(
      ok(
        detail({
          status: 'paused',
          pauseReason: 'provider_error',
          counts: counts({ queued: 2, failed: 2 }),
          failures: [
            {
              userId: 1,
              username: 'reader',
              email: EMAIL,
              status: 'failed',
              error: 'validation_error (422)',
              attempts: 1,
            },
          ],
        })
      )
    );
    resumeSending();
    const banner = await screen.findByRole('group', { name: '寄送已停下' });
    expect(banner).toHaveTextContent(/寄信服務退回整批。查明原因/);
    // 伺服器端已經是暫停，不可說仍在寄送
    expect(banner).not.toHaveTextContent('仍是寄送狀態');
    expect(await screen.findByText(/validation_error/)).toBeInTheDocument();
    expect(button('繼續寄送')).toBeEnabled();
  });

  it('等待重試時顯示訊息', async () => {
    mocked.sendNext.mockResolvedValue(report('busy'));
    await openProgress({ status: 'sending' });
    resumeSending();
    expect(await screen.findByText(/5 秒後再試/)).toBeInTheDocument();
  });

  it('總覽讀取失敗不當成寄信未設定，可就地重讀', async () => {
    mocked.fetchOverview.mockResolvedValue(fail('TypeError: Failed to fetch'));
    await openDraft();
    expect(screen.queryByText(/寄信尚未設定/)).toBeNull();
    expect(screen.getByText(/尚未取得寄信狀態/)).toBeInTheDocument();
    mocked.fetchOverview.mockResolvedValue(ok(overview));
    click('重新讀取總覽');
    await waitFor(() => expect(button('確認寄出…')).toBeEnabled());

    mocked.fetchOverview.mockResolvedValue(fail('TypeError: Failed to fetch'));
    click('重新讀取總覽');
    expect(await screen.findByText(/讀取總覽失敗/)).toBeInTheDocument();
    expect(button('確認寄出…')).toBeEnabled();
  });
});

describe('訂閱者與不再寄送', () => {
  it('列出訂閱者', async () => {
    render(<MailManager />);
    fireEvent.click(screen.getByRole('tab', { name: '訂閱者' }));
    const section = (
      await screen.findByRole('heading', { name: '訂閱者' })
    ).closest('section')!;
    expect(await within(section).findByText(EMAIL)).toBeInTheDocument();
  });

  it.each([
    [true, '已解除。'],
    [false, '名單上沒有這個信箱。'],
  ])('解除名單：%s', async (removed, text) => {
    mocked.removeSuppression.mockResolvedValue(ok({ removed }));
    render(<MailManager />);
    fireEvent.click(screen.getByRole('tab', { name: '不再寄送' }));
    expect(await screen.findByText('abcdef012345')).toBeInTheDocument();
    expect(screen.getByText('退信')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('要解除的信箱'), {
      target: { value: EMAIL },
    });
    click('解除');
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(mocked.removeSuppression).toHaveBeenCalledWith(EMAIL);
  });
});

const PROD = { base: BASE, label: '正式環境' };
const TEST = { base: 'https://test.example', label: '測試環境' };
const BLOCKED = '目標環境已經切換，沒有送出任何變更。已重新讀取。';

describe('目標環境', () => {
  it('測試環境預覽、切到正式後按確認不會寄出', async () => {
    env.target = TEST;
    await openDraft();
    click('預覽');
    await screen.findByTitle('信件 HTML 預覽');
    click('確認寄出…');
    const send = await screen.findByRole('button', { name: '寄給 12 人' });
    env.target = PROD;
    fireEvent.click(send);
    expect(await screen.findByText(BLOCKED)).toBeInTheDocument();
    expect(mocked.confirmCampaign).not.toHaveBeenCalled();
  });

  it('儲存前切換環境不會寫入', async () => {
    await openDraft();
    fireEvent.change(screen.getByLabelText(/^主旨/), {
      target: { value: '改過' },
    });
    env.target = TEST;
    click('儲存草稿');
    expect(await screen.findByText(BLOCKED)).toBeInTheDocument();
    expect(mocked.updateCampaign).not.toHaveBeenCalled();
  });

  it('繼續寄送前切換環境不會寄', async () => {
    await openProgress({ pauseReason: 'budget' });
    env.target = TEST;
    resumeSending();
    expect(await screen.findByText(BLOCKED)).toBeInTheDocument();
    expect(mocked.sendNext).not.toHaveBeenCalled();
  });

  it.each([
    ['視窗取得焦點', () => fireEvent.focus(window)],
    ['分頁恢復可見', () => fireEvent(document, new Event('visibilitychange'))],
  ])('%s時重查環境並重讀，提示可關閉', async (_name, trigger) => {
    render(<MailManager />);
    fireEvent.click(screen.getByRole('tab', { name: '訂閱者' }));
    await screen.findByText(EMAIL);
    const reads = mocked.fetchSubscribers.mock.calls.length;
    env.target = TEST;
    act(() => {
      trigger();
    });
    expect(await screen.findByText('目標：測試環境')).toBeInTheDocument();
    await waitFor(() =>
      expect(mocked.fetchSubscribers.mock.calls.length).toBeGreaterThan(reads)
    );
    click('知道了');
    expect(screen.queryByText(/目標環境已經切換/)).toBeNull();
  });

  it('逐批寄送因環境切換停下時重讀畫面', async () => {
    // 迴圈若停不下來，第二批回 done 讓它結束
    mocked.sendNext.mockResolvedValue(report('done', { status: 'done' }));
    mocked.sendNext.mockImplementationOnce(async () => {
      env.target = TEST;
      return report('sent');
    });
    await openProgress({ status: 'sending' });
    resumeSending();
    expect(await screen.findByText(/已停止逐批寄送/)).toBeInTheDocument();
    expect(screen.getByText('目標：測試環境')).toBeInTheDocument();
    expect(mocked.sendNext).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['卸載', (unmount: () => void) => unmount()],
    ['pagehide', () => fireEvent(window, new Event('pagehide'))],
  ])('%s時停止逐批寄送', async (_name, leave) => {
    let release: (value: ReturnType<typeof report>) => void = () => {};
    mocked.sendNext.mockReturnValueOnce(
      new Promise((resolve) => (release = resolve))
    );
    const view = render(<MailManager />);
    act(() => {
      startSending(ID, ORIGIN);
    });
    act(() => {
      leave(view.unmount);
    });
    await act(async () => release(report('sent')));
    expect(getRunnerState().phase).toBe('idle');
    expect(mocked.sendNext).toHaveBeenCalledTimes(1);
  });
});

describe('暫停與常駐提示', () => {
  it.each(['budget', 'provider_quota'] as const)(
    '%s 暫停仍可手動暫停',
    async (pauseReason) => {
      await openProgress({ pauseReason });
      click('暫停');
      await waitFor(() =>
        expect(mocked.pauseCampaign).toHaveBeenCalledWith(ID)
      );
    }
  );

  it('暫停請求失敗時說明排程可能續寄', async () => {
    mocked.pauseCampaign.mockResolvedValue(fail('TypeError: Failed to fetch'));
    await openProgress({ status: 'sending' });
    click('暫停');
    expect(
      await screen.findByText(/可能仍在寄送，請重新讀取確認/)
    ).toHaveTextContent('正式環境的每日排程可能續寄');
  });

  it('返回清單後仍看得到寄送中，並可暫停', async () => {
    mocked.sendNext
      .mockResolvedValueOnce(
        report('sent', {
          status: 'sending',
          counts: counts({ total: 20, sent: 10 }),
        })
      )
      .mockReturnValue(new Promise(() => {}));
    await openProgress({ status: 'sending' });
    resumeSending();
    await act(async () => {});
    click('返回清單');
    const banner = screen.getByRole('group', { name: '寄送中' });
    expect(banner).toHaveTextContent('一月通知');
    expect(banner).toHaveTextContent('已寄出 10／20');
    click('暫停寄送');
    await waitFor(() => expect(mocked.pauseCampaign).toHaveBeenCalledWith(ID));
    expect(screen.queryByRole('group', { name: '寄送中' })).toBeNull();
    expect(getRunnerState().phase).toBe('idle');
  });

  it('另一封正在寄時，確認框事前提醒', async () => {
    mocked.sendNext.mockReturnValue(new Promise(() => {}));
    await openDraft();
    act(() => {
      startSending('other', ORIGIN, '另一封');
    });
    click('確認寄出…');
    expect(
      await screen.findByText(/這一封確認後需要自己按繼續/)
    ).toBeInTheDocument();
  });
});

describe('二段確認', () => {
  const twice = (name: string) => {
    const trigger = button(name);
    fireEvent.click(trigger);
    fireEvent.click(trigger);
    // 原按鈕仍在原位且停用，確認區排在它之後
    expect(trigger).toBeInTheDocument();
    expect(trigger).toBeDisabled();
    expect(button('返回')).toHaveFocus();
    expect(button('返回')).toHaveAccessibleDescription();
    expect(
      trigger.compareDocumentPosition(button('返回')) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    return trigger;
  };

  it('刪除草稿連點不會刪除，返回後焦點回原按鈕', async () => {
    await openDraft();
    const trigger = twice('刪除草稿');
    expect(mocked.deleteCampaign).not.toHaveBeenCalled();
    click('返回');
    expect(trigger).toHaveFocus();
  });

  it('存檔後再輸入，返回確認不會自己展開搶焦點', async () => {
    await openDraft();
    const subject = screen.getByLabelText(/^主旨/);
    fireEvent.change(subject, { target: { value: '改過' } });
    click('返回清單');
    click('儲存草稿');
    await screen.findByText('已儲存。');
    subject.focus();
    fireEvent.change(subject, { target: { value: '再改' } });
    expect(subject).toHaveFocus();
    expect(screen.queryByRole('button', { name: '放棄並返回' })).toBeNull();
  });

  it('確認寄出連點不會送出', async () => {
    await openDraft();
    const trigger = button('確認寄出…');
    fireEvent.click(trigger);
    await screen.findByRole('group', { name: '確認寄出' });
    fireEvent.click(trigger);
    expect(trigger).toBeDisabled();
    expect(button('返回')).toHaveFocus();
    expect(button('返回')).toHaveAccessibleDescription(/收件人數：12/);
    expect(mocked.confirmCampaign).not.toHaveBeenCalled();
    click('返回');
    expect(trigger).toHaveFocus();
  });

  it('取消寄送連點不會取消', async () => {
    await openProgress({ pauseReason: 'manual' });
    twice('取消寄送');
    expect(mocked.cancelCampaign).not.toHaveBeenCalled();
  });

  it('已完成的通知重試要二次確認', async () => {
    await openProgress({ status: 'done', counts: counts({ failed: 2 }) });
    twice('重試失敗的 2 封');
    expect(mocked.retryCampaign).not.toHaveBeenCalled();
    expect(mocked.sendNext).not.toHaveBeenCalled();
  });
});

describe('讀取與儲存', () => {
  it('儲存期間表單停用', async () => {
    mocked.updateCampaign.mockReturnValue(new Promise(() => {}));
    await openDraft();
    fireEvent.change(screen.getByLabelText(/^主旨/), {
      target: { value: '改過' },
    });
    click('儲存草稿');
    expect(screen.getByLabelText(/^主旨/)).toBeDisabled();
    expect(screen.getByLabelText(/^短引言/)).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: '章節乙' })).toBeDisabled();
  });

  it('儲存遇到 stale_draft 時保留輸入並可重讀', async () => {
    mocked.updateCampaign.mockResolvedValue(fail('stale_draft'));
    await openDraft();
    fireEvent.change(screen.getByLabelText(/^主旨/), {
      target: { value: '我改的' },
    });
    click('儲存草稿');
    expect(await screen.findByText(/草稿已在別處更新/)).toBeInTheDocument();
    expect(screen.getByDisplayValue('我改的')).toBeInTheDocument();
    mocked.fetchCampaign.mockResolvedValue(ok(detail({ subject: '別處改的' })));
    click('重新讀取草稿（放棄目前的變更）');
    expect(await screen.findByDisplayValue('別處改的')).toBeInTheDocument();
  });

  it('候選清單讀取失敗可重試', async () => {
    const list = await mocked.fetchCandidates();
    mocked.fetchCandidates.mockResolvedValue(
      fail('TypeError: Failed to fetch')
    );
    render(<MailManager />);
    fireEvent.click(await screen.findByRole('button', { name: '新增通知' }));
    expect(await screen.findByText(/讀取候選項目失敗/)).toBeInTheDocument();
    expect(screen.queryByText('讀取中…')).toBeNull();
    mocked.fetchCandidates.mockResolvedValue(list);
    click('重試');
    expect(await screen.findByLabelText('公告甲')).toBeInTheDocument();
  });

  it('重新檢查不丟掉未儲存的草稿', async () => {
    mocked.fetchOverview.mockResolvedValue(
      ok({ ...overview, mailConfigured: false })
    );
    await openDraft();
    fireEvent.change(screen.getByLabelText(/^主旨/), {
      target: { value: '尚未儲存' },
    });
    mocked.fetchOverview.mockResolvedValue(ok(overview));
    click('重新檢查');
    await waitFor(() =>
      expect(screen.queryByRole('heading', { name: '寄信尚未設定' })).toBeNull()
    );
    expect(screen.getByDisplayValue('尚未儲存')).toBeInTheDocument();
  });

  it('較舊的總覽回應晚到不覆蓋新值', async () => {
    let release: (value: unknown) => void = () => {};
    mocked.fetchOverview.mockReturnValueOnce(
      new Promise((resolve) => (release = resolve as never))
    );
    render(<MailManager />);
    mocked.fetchOverview.mockResolvedValue(ok({ ...overview, recipients: 33 }));
    click('重新讀取總覽');
    expect(await screen.findByText('33')).toBeInTheDocument();
    await act(async () => release(ok({ ...overview, recipients: 7 })));
    expect(screen.getByText('33')).toBeInTheDocument();
    expect(screen.queryByText('7')).toBeNull();
  });
});

describe('寄送提示在各子畫面', () => {
  const hang = () =>
    mocked.sendNext.mockReturnValue(new Promise(() => {}) as never);

  /** 開一封寄送中的通知並開始逐批寄送 */
  const startOnProgress = async () => {
    await openProgress({ status: 'sending', counts: counts({ queued: 3 }) });
    resumeSending();
    await act(async () => {});
  };

  it.each(['訂閱者', '不再寄送'])(
    '%s分頁籤仍顯示寄送中並可暫停',
    async (tab) => {
      hang();
      await startOnProgress();
      fireEvent.click(screen.getByRole('tab', { name: tab }));
      const banner = screen.getByRole('group', { name: '寄送中' });
      expect(banner.closest('[hidden]')).toBeNull();
      click('暫停寄送');
      await waitFor(() =>
        expect(mocked.pauseCampaign).toHaveBeenCalledWith(ID)
      );
    }
  );

  it('迴圈自己停下後保留原因直到關閉', async () => {
    mocked.sendNext.mockResolvedValue(fail('Unauthorized') as never);
    await startOnProgress();
    fireEvent.click(screen.getByRole('tab', { name: '訂閱者' }));
    const banner = await screen.findByRole('group', { name: '寄送已停下' });
    expect(banner.closest('[hidden]')).toBeNull();
    expect(banner).toHaveTextContent(errorText(fail('Unauthorized')));
    expect(banner).toHaveTextContent('伺服器端可能仍是寄送狀態');
    expect(banner).toHaveTextContent('正式環境的每日排程可能續寄');
    click('關閉');
    expect(screen.queryByRole('group', { name: '寄送已停下' })).toBeNull();
  });

  it('測試環境的提示不提排程', async () => {
    env.target = { base: 'https://test.example', label: '測試環境' };
    mocked.sendNext.mockResolvedValue(fail('Unauthorized') as never);
    await startOnProgress();
    const banner = await screen.findByRole('group', { name: '寄送已停下' });
    expect(banner).toHaveTextContent('伺服器端可能仍是寄送狀態');
    expect(banner).not.toHaveTextContent('排程');
  });

  it('測試環境的暫停失敗文案不提排程', async () => {
    env.target = { base: 'https://test.example', label: '測試環境' };
    hang();
    mocked.pauseCampaign.mockResolvedValue(fail('TypeError: x'));
    await startOnProgress();
    click('暫停寄送');
    expect(await screen.findByText(/暫停失敗/)).not.toHaveTextContent('排程');
  });

  it('寄過一批後回報已暫停，不說伺服器端仍在寄', async () => {
    mocked.sendNext
      .mockResolvedValueOnce(report('sent', { status: 'sending' }))
      .mockResolvedValue(fail('campaign_paused') as never);
    await startOnProgress();
    const banner = await screen.findByRole('group', { name: '寄送已停下' });
    expect(banner).toHaveTextContent(errorText(fail('campaign_paused')));
    expect(banner).not.toHaveTextContent('仍是寄送狀態');
    env.target = TEST;
    await act(async () => {
      fireEvent(window, new Event('focus'));
    });
    expect(screen.queryByText(/切換環境時，/)).toBeNull();
  });

  it('資料表未建立而停下時，提示與狀態卡並存', async () => {
    await openProgress({ status: 'sending', counts: counts({ queued: 3 }) });
    mocked.sendNext.mockResolvedValue(fail('mail_schema_missing') as never);
    mocked.fetchOverview.mockResolvedValue(fail('mail_schema_missing'));
    resumeSending();
    expect(
      await screen.findByRole('heading', { name: '寄信功能尚未啟用' })
    ).toBeInTheDocument();
    expect(
      screen.getByRole('group', { name: '寄送已停下' })
    ).toBeInTheDocument();
  });

  it('暫停失敗時說明，繼續寄送後清掉', async () => {
    hang();
    mocked.pauseCampaign.mockResolvedValue(fail('TypeError: x'));
    await startOnProgress();
    click('暫停寄送');
    expect(
      await screen.findByText(/暫停失敗。.*可能仍在寄送，請重新讀取確認/)
    ).toBeInTheDocument();
    await waitFor(() => expect(button('繼續寄送')).toBeEnabled());
    resumeSending();
    expect(screen.queryByText(/暫停失敗/)).toBeNull();
  });

  it('切換環境後按橫幅暫停不送請求，並說明原環境仍在寄', async () => {
    hang();
    await startOnProgress();
    env.target = TEST;
    click('暫停寄送');
    expect(mocked.pauseCampaign).not.toHaveBeenCalled();
    const note = screen.getByText(/要暫停請切回正式環境/);
    expect(note).toHaveTextContent(
      '切換環境時，正式環境的通知「一月通知」正在寄送中'
    );
    expect(note).toHaveTextContent('正式環境的每日排程可能續寄');
    expect(screen.queryByRole('group', { name: '寄送中' })).toBeNull();

    // 切回原環境後改說可以暫停
    env.target = { base: BASE, label: '正式環境' };
    await act(async () => {
      fireEvent(window, new Event('focus'));
    });
    expect(screen.getByText(/要暫停請從清單開啟它/)).toBeInTheDocument();
    click('關閉提示');
    expect(screen.queryByText(/切換環境時，/)).toBeNull();
  });

  it.each([
    ['回到分頁時發現', () => fireEvent(window, new Event('focus'))],
    ['下一批之前發現', undefined],
  ])('%s環境已切換，提示原環境仍在寄', async (_name, focus) => {
    mocked.sendNext.mockImplementationOnce(async () => {
      if (!focus) env.target = TEST;
      return report('sent');
    });
    hang();
    await startOnProgress();
    if (focus) {
      env.target = TEST;
      await act(async () => {
        focus();
      });
    }
    expect(await screen.findByText(/要暫停請切回正式環境/)).toBeInTheDocument();
    expect(mocked.pauseCampaign).not.toHaveBeenCalled();
  });

  it('自己停下之後才切換環境，仍提示原環境可能在寄', async () => {
    mocked.sendNext.mockResolvedValue(fail('Unauthorized') as never);
    await startOnProgress();
    await screen.findByRole('group', { name: '寄送已停下' });
    env.target = TEST;
    await act(async () => {
      fireEvent(window, new Event('focus'));
    });
    expect(screen.getByText(/要暫停請切回正式環境/)).toHaveTextContent(
      '可能仍在寄送狀態'
    );
  });

  it('測試環境切到正式環境時不提排程', async () => {
    env.target = { base: 'https://test.example', label: '測試環境' };
    hang();
    await startOnProgress();
    env.target = { base: BASE, label: '正式環境' };
    await act(async () => {
      fireEvent(window, new Event('focus'));
    });
    expect(screen.getByText(/要暫停請切回測試環境/)).not.toHaveTextContent(
      '排程'
    );
  });
});

describe('寄送按鈕', () => {
  const order = () =>
    ['繼續寄送', '暫停', '取消寄送'].map((name) => button(name));

  it('繼續寄送要二次確認，連點不會開始寄', async () => {
    await openProgress({ status: 'sending', counts: counts({ queued: 3 }) });
    const trigger = button('繼續寄送');
    fireEvent.click(trigger);
    fireEvent.click(trigger);
    expect(trigger).toBeDisabled();
    expect(button('返回')).toHaveFocus();
    expect(button('返回')).toHaveAccessibleDescription(/3 封/);
    expect(mocked.sendNext).not.toHaveBeenCalled();
    click('返回');
    expect(trigger).toHaveFocus();
    expect(mocked.sendNext).not.toHaveBeenCalled();
  });

  it('暫停後原位置不會換成別顆按鈕', async () => {
    mocked.sendNext.mockReturnValue(new Promise(() => {}) as never);
    await openProgress({ status: 'sending', counts: counts({ queued: 3 }) });
    resumeSending();
    const before = order();
    expect(before[0]).toBeDisabled();
    mocked.fetchCampaign.mockResolvedValue(
      ok(
        detail({
          status: 'paused',
          pauseReason: 'manual',
          counts: counts({ queued: 3 }),
        })
      )
    );
    click('暫停');
    await waitFor(() => expect(button('繼續寄送')).toBeEnabled());
    expect(order()).toEqual(before);
    expect(before[1]).toBeDisabled();
  });

  it('寄完且有失敗時，重試不會遞補到前面的位置', async () => {
    await openProgress({ status: 'done', counts: counts({ failed: 1 }) });
    const [resume, pause, cancel] = order();
    expect([resume, pause, cancel].every((b) => b.disabled)).toBe(true);
    expect(
      cancel.compareDocumentPosition(button('重試失敗的 1 封')) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it.each([
    ['取消寄送', '確定取消'],
    ['繼續寄送', '確定繼續'],
  ])('%s確認後焦點移到進度標題', async (open, confirm) => {
    await openProgress({ pauseReason: 'budget', status: 'paused' });
    mocked.sendNext.mockReturnValue(new Promise(() => {}) as never);
    click(open);
    await act(async () => {
      fireEvent.click(button(confirm));
    });
    expect(screen.getByRole('heading', { name: '寄送進度' })).toHaveFocus();
  });

  it('沒有收件人時確認鍵停用', async () => {
    mocked.fetchOverview.mockResolvedValue(ok({ ...overview, recipients: 0 }));
    await openDraft();
    click('確認寄出…');
    expect(
      await screen.findByRole('button', { name: '寄給 0 人' })
    ).toBeDisabled();
  });

  it('確認回報失敗但其實已寄出時，說明目前沒有在寄', async () => {
    await openDraft();
    mocked.confirmCampaign.mockResolvedValue(fail('TypeError: x') as never);
    click('確認寄出…');
    await screen.findByRole('button', { name: '寄給 12 人' });
    mocked.fetchCampaign.mockResolvedValue(ok(detail({ status: 'sending' })));
    click('寄給 12 人');
    const note = await screen.findByText(/目前沒有在逐批寄送/);
    expect(note).toHaveTextContent('正式環境的每日排程之後也會寄出');
    expect(mocked.sendNext).not.toHaveBeenCalled();
  });
});

describe('較舊的回應晚到', () => {
  const deferred = <T,>() => {
    let resolve: (value: T) => void = () => {};
    const promise = new Promise<T>((done) => (resolve = done));
    return { promise, resolve };
  };

  it('進度頁不覆蓋新值', async () => {
    await openProgress({ status: 'done' });
    const slow = deferred<unknown>();
    mocked.fetchCampaign.mockReturnValueOnce(slow.promise as never);
    mocked.fetchCampaign.mockResolvedValueOnce(
      ok(detail({ status: 'done', subject: '新的主旨' }))
    );
    click('重新讀取');
    click('重新讀取');
    await screen.findByText('新的主旨');
    await act(async () =>
      slow.resolve(ok(detail({ status: 'done', subject: '舊的主旨' })))
    );
    expect(screen.queryByText('舊的主旨')).toBeNull();
  });

  it('清單不覆蓋新值', async () => {
    render(<MailManager />);
    await act(async () => {});
    const slow = deferred<unknown>();
    mocked.fetchCampaigns.mockReturnValueOnce(slow.promise as never);
    mocked.fetchCampaigns.mockResolvedValueOnce(
      ok({ campaigns: [summary({ subject: '新的主旨' })] })
    );
    click('重新讀取');
    click('重新讀取');
    await screen.findByRole('button', { name: '新的主旨' });
    await act(async () =>
      slow.resolve(ok({ campaigns: [summary({ subject: '舊的主旨' })] }))
    );
    expect(screen.queryByText('舊的主旨')).toBeNull();
  });
});

describe('切換環境時請求還沒回來', () => {
  /** 請求掛住、切到測試環境並讓畫面先處理切換，再放行請求 */
  const switchDuring = async (release: () => void) => {
    env.target = TEST;
    await act(async () => {
      fireEvent(window, new Event('focus'));
    });
    await act(async () => release());
  };

  const held = (mock: { mockReturnValue: (value: never) => unknown }) => {
    let resolve: (value: unknown) => void = () => {};
    mock.mockReturnValue(new Promise((done) => (resolve = done)) as never);
    return (value: unknown) => () => resolve(value);
  };

  const expectProdLeft = async () => {
    const note = await screen.findByText(/切換環境時，/);
    expect(note).toHaveTextContent('正式環境的通知');
    expect(note).toHaveTextContent('正式環境的每日排程可能續寄');
    expect(screen.queryByText(/測試環境的通知/)).toBeNull();
    expect(mocked.sendNext).not.toHaveBeenCalled();
  };

  it('確認寄出', async () => {
    const release = held(mocked.confirmCampaign);
    await openDraft();
    click('確認寄出…');
    fireEvent.click(await screen.findByRole('button', { name: '寄給 12 人' }));
    await switchDuring(release(ok({ campaign: summary() })));
    await expectProdLeft();
  });

  it('繼續寄送（先解除暫停）', async () => {
    const release = held(mocked.resumeCampaign);
    await openProgress({
      pauseReason: 'manual',
      counts: counts({ queued: 3 }),
    });
    resumeSending();
    await switchDuring(release(ok({ campaign: summary() })));
    await expectProdLeft();
  });

  it('重試', async () => {
    const release = held(mocked.retryCampaign);
    await openProgress({ status: 'done', counts: counts({ failed: 1 }) });
    click('重試失敗的 1 封');
    click('確定重試');
    await switchDuring(
      release(ok({ queued: 1, campaign: summary({ status: 'sending' }) }))
    );
    await expectProdLeft();
  });
});

describe('額度用完由排程續寄', () => {
  const quotaStop = async (pauseReason: 'budget' | 'provider_quota') => {
    mocked.sendNext.mockResolvedValue(
      report(pauseReason, { status: 'paused', pauseReason })
    );
    await openProgress({ status: 'sending', counts: counts({ queued: 3 }) });
    resumeSending();
    return screen.findByRole('group', { name: '寄送已停下' });
  };
  const switchTo = async (next: typeof TEST) => {
    env.target = next;
    await act(async () => {
      fireEvent(window, new Event('focus'));
    });
  };

  it.each(['budget', 'provider_quota'] as const)(
    '%s：正式環境說明會自動續寄並可暫停',
    async (reason) => {
      const banner = await quotaStop(reason);
      expect(banner).toHaveTextContent('每日排程會自動續寄，不想寄要按暫停。');
      expect(banner).not.toHaveTextContent('才會接著寄');
      fireEvent.click(within(banner).getByRole('button', { name: '暫停寄送' }));
      await waitFor(() =>
        expect(mocked.pauseCampaign).toHaveBeenCalledWith(ID)
      );
    }
  );

  it('切換環境的提示也涵蓋這個狀態', async () => {
    await quotaStop('budget');
    await switchTo(TEST);
    const note = screen.getByText(/切換環境時，/);
    expect(note).toHaveTextContent('因額度用完暫停');
    expect(note).toHaveTextContent('不想寄要切回正式環境按「暫停」');
  });

  it('測試環境不提排程，切換後也不提示', async () => {
    env.target = TEST;
    const banner = await quotaStop('budget');
    expect(banner).not.toHaveTextContent('排程');
    expect(
      within(banner).queryByRole('button', { name: '暫停寄送' })
    ).toBeNull();
    await switchTo(ORIGIN);
    expect(screen.queryByText(/切換環境時，/)).toBeNull();
  });

  it('多筆提示並列，不互相覆蓋', async () => {
    mocked.sendNext.mockReturnValue(new Promise(() => {}) as never);
    render(<MailManager />);
    await act(async () => {});
    act(() => {
      startSending(ID, ORIGIN, '甲');
    });
    await switchTo(TEST);
    act(() => {
      startSending('other', TEST, '乙');
    });
    await switchTo(ORIGIN);
    expect(screen.getByText(/正式環境的通知「甲」/)).toBeInTheDocument();
    expect(screen.getByText(/測試環境的通知「乙」/)).toBeInTheDocument();
  });
});

describe('橫幅訊息綁定寄送對象', () => {
  const pending = () => {
    let resolve: (value: unknown) => void = () => {};
    mocked.pauseCampaign.mockReturnValue(
      new Promise((done) => (resolve = done)) as never
    );
    return () => act(async () => resolve(fail('TypeError: x')));
  };

  const start = async (id: string, subject: string) => {
    act(() => {
      startSending(id, ORIGIN, subject);
    });
    await act(async () => {});
  };

  beforeEach(() => {
    mocked.sendNext.mockReturnValue(new Promise(() => {}) as never);
  });

  it('回覆前改寄另一封，失敗訊息仍保留並標明是哪一封', async () => {
    const release = pending();
    render(<MailManager />);
    await act(async () => {});
    await start(ID, '甲');
    click('暫停寄送');
    // 乙的迴圈要先等甲的批次回覆，這裡只看提示
    await start('other', '乙');
    await release();
    const failure = screen.getByRole('group', { name: '暫停結果' });
    expect(failure).toHaveTextContent('正式環境的通知「甲」暫停失敗。');
    expect(screen.getByRole('group', { name: '寄送中' })).toHaveTextContent(
      '乙'
    );
    click('關閉訊息');
    expect(screen.queryByRole('group', { name: '暫停結果' })).toBeNull();
  });

  it('回覆前同一封又開始寄送，就不顯示失敗訊息', async () => {
    const release = pending();
    render(<MailManager />);
    await act(async () => {});
    await start(ID, '甲');
    click('暫停寄送');
    await start(ID, '甲');
    await release();
    expect(screen.queryByText(/暫停失敗/)).toBeNull();
  });

  it('另一封開始寄送不清掉既有訊息，切換環境後仍看得出環境', async () => {
    mocked.pauseCampaign.mockResolvedValue(fail('TypeError: x'));
    render(<MailManager />);
    await act(async () => {});
    await start(ID, '甲');
    await act(async () => click('暫停寄送'));
    await start('other', '乙');
    env.target = TEST;
    await act(async () => {
      fireEvent(window, new Event('focus'));
    });
    expect(screen.getByText(/暫停失敗/)).toHaveTextContent(
      '正式環境的通知「甲」'
    );
  });

  it('關閉過橫幅後，再次停下仍會顯示', async () => {
    mocked.sendNext.mockResolvedValue(fail('Unauthorized') as never);
    render(<MailManager />);
    await act(async () => {});
    await start(ID, '甲');
    click('關閉');
    expect(screen.queryByRole('group', { name: '寄送已停下' })).toBeNull();
    mocked.sendNext.mockReturnValueOnce(
      new Promise((resolve) =>
        setTimeout(() => resolve(fail('Unauthorized') as never), 0)
      ) as never
    );
    await start(ID, '甲');
    expect(
      await screen.findByRole('group', { name: '寄送已停下' })
    ).toBeInTheDocument();
  });
});

describe('操作列與確認句', () => {
  it.each([
    ['cancelled', 2],
    ['done', 0],
  ] as const)('%s 且沒有可做的事時整列不顯示', async (status, failed) => {
    await openProgress({ status, counts: counts({ failed }) });
    for (const name of ['繼續寄送', '暫停', '取消寄送', /重試失敗/]) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
  });

  it.each([
    [
      3,
      0,
      45,
      false,
      '待寄 3 封。今日剩餘額度 45 封，超過的之後再寄。確定嗎？',
    ],
    [
      3,
      2,
      null,
      false,
      '待寄 3 封，另有 2 封結果未確認，會再確認一次。受每日額度限制，超過的之後再寄。確定嗎？',
    ],
    [
      0,
      2,
      0,
      false,
      '有 2 封結果未確認，會再確認一次。今日剩餘額度 0 封，超過的之後再寄。確定嗎？',
    ],
    [0, 0, 45, true, '沒有待寄的信，繼續後這封通知會直接結束，確定嗎？'],
    [
      1,
      0,
      45,
      true,
      '待寄 1 封。今日剩餘額度 45 封，超過的之後再寄。只寄給白名單內的信箱。確定嗎？',
    ],
  ])(
    '確認句：待寄 %i、未確認 %i',
    (queued, unconfirmed, remaining, testEnv, text) => {
      expect(resumeQuestion({ queued, unconfirmed, remaining, testEnv })).toBe(
        text
      );
    }
  );

  it('跨日後不沿用先前的剩餘額度', () => {
    const quota = { day: '2027-01-02', remaining: 0 };
    expect(todayRemaining(quota, new Date('2027-01-02T23:59:59Z'))).toBe(0);
    expect(todayRemaining(quota, new Date('2027-01-03T00:00:00Z'))).toBeNull();
    expect(todayRemaining(undefined)).toBeNull();
  });

  it('確認句使用總覽已讀到的剩餘額度', async () => {
    await openProgress({ status: 'sending', counts: counts({ queued: 3 }) });
    click('繼續寄送');
    expect(button('返回')).toHaveAccessibleDescription(/今日剩餘額度 45 封/);
  });

  it('解除名單旁說明寄信服務的封鎖名單要另外移除', async () => {
    render(<MailManager />);
    await act(async () => {});
    fireEvent.click(screen.getByRole('tab', { name: '不再寄送' }));
    expect(screen.getByText(/Resend/)).toHaveTextContent('只會清除本站的名單');
  });
});

describe('進度頁的排程說明', () => {
  it.each(['budget', 'provider_quota'] as const)(
    '%s 暫停：正式環境說明會自動續寄',
    async (pauseReason) => {
      await openProgress({ pauseReason, counts: counts({ queued: 3 }) });
      expect(
        screen.getByText(/每日排程會自動續寄，不想寄要按暫停。/)
      ).toBeInTheDocument();
      expect(screen.queryByText(/沒有暫停的話/)).toBeNull();
    }
  );

  it('測試環境不提排程', async () => {
    env.target = TEST;
    await openProgress({ pauseReason: 'budget' });
    expect(screen.queryByText(/每日排程/)).toBeNull();
  });
});

describe('回覆到達時環境已經切換', () => {
  const held = (mock: { mockReturnValue: (value: never) => unknown }) => {
    let resolve: (value: unknown) => void = () => {};
    mock.mockReturnValue(new Promise((done) => (resolve = done)) as never);
    return (value: unknown) => act(async () => resolve(value));
  };
  const switchAndStartOther = async () => {
    env.target = TEST;
    await act(async () => {
      fireEvent(window, new Event('focus'));
    });
    mocked.sendNext.mockReturnValue(new Promise(() => {}) as never);
    act(() => {
      startSending('other', TEST, '乙');
    });
    await act(async () => {});
  };
  const expectStayed = () => {
    // 新環境那封照寄，不在新環境開原環境那封的進度頁
    expect(getRunnerState().campaignId).toBe('other');
    expect(getRunnerState().phase).toBe('running');
    expect(screen.queryByRole('heading', { name: '寄送進度' })).toBeNull();
    const note = screen.getByText(/切換環境時，/);
    expect(note).toHaveTextContent('正式環境的通知');
    expect(note).toHaveTextContent('要切回正式環境處理');
    expect(mocked.sendNext).toHaveBeenCalledTimes(1);
  };

  it('確認寄出', async () => {
    const release = held(mocked.confirmCampaign);
    await openDraft();
    click('確認寄出…');
    fireEvent.click(await screen.findByRole('button', { name: '寄給 12 人' }));
    await switchAndStartOther();
    await release(ok({ campaign: summary() }));
    expectStayed();
  });

  it('繼續寄送', async () => {
    const release = held(mocked.resumeCampaign);
    await openProgress({
      pauseReason: 'manual',
      counts: counts({ queued: 3 }),
    });
    resumeSending();
    await switchAndStartOther();
    await release(ok({ campaign: summary() }));
    expectStayed();
  });

  it('重試', async () => {
    const release = held(mocked.retryCampaign);
    await openProgress({ status: 'done', counts: counts({ failed: 1 }) });
    click('重試失敗的 1 封');
    click('確定重試');
    await switchAndStartOther();
    await release(ok({ queued: 1, campaign: summary({ status: 'sending' }) }));
    expectStayed();
  });

  it('本頁還沒發現切換時，也不在新環境開跑或跳頁', async () => {
    const release = held(mocked.confirmCampaign);
    await openDraft();
    click('確認寄出…');
    fireEvent.click(await screen.findByRole('button', { name: '寄給 12 人' }));
    env.target = TEST;
    await release(ok({ campaign: summary() }));
    expect(mocked.sendNext).not.toHaveBeenCalled();
    expect(screen.getByText('目標：測試環境')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: '寄送進度' })).toBeNull();
    expect(screen.getByText(/切換環境時，/)).toHaveTextContent(
      '本頁沒有接著寄'
    );
  });

  it('同一封的提示只更新不新增', async () => {
    mocked.sendNext.mockReturnValue(new Promise(() => {}) as never);
    render(<MailManager />);
    await act(async () => {});
    for (const subject of ['甲', '甲改']) {
      env.target = { base: BASE, label: '正式環境' };
      await act(async () => {
        fireEvent(window, new Event('focus'));
      });
      act(() => {
        startSending(ID, ORIGIN, subject);
      });
      env.target = TEST;
      await act(async () => {
        fireEvent(window, new Event('focus'));
      });
    }
    expect(screen.getByText(/切換環境時，/)).toHaveTextContent('甲改');
  });
});

describe('暫停結果', () => {
  const quotaStopped = async () => {
    mocked.sendNext.mockResolvedValue(
      report('budget', { status: 'paused', pauseReason: 'budget' })
    );
    await openProgress({ status: 'sending', counts: counts({ queued: 3 }) });
    resumeSending();
    return screen.findByRole('group', { name: '寄送已停下' });
  };
  const bannerPause = async () => {
    await act(async () => fireEvent.click(button('暫停寄送')));
  };

  it('額度停下後暫停失敗，提示與按鈕留著', async () => {
    await quotaStopped();
    mocked.pauseCampaign.mockResolvedValue(fail('TypeError: x'));
    await bannerPause();
    const result = screen.getByRole('group', { name: '暫停結果' });
    expect(result).toHaveTextContent('暫停沒有成功');
    expect(result).toHaveTextContent('每日排程仍會續寄，請再試一次');
    expect(result).not.toHaveTextContent('可能仍在寄送');
    expect(
      screen.getByRole('group', { name: '寄送已停下' })
    ).toBeInTheDocument();
    expect(button('暫停寄送')).toBeEnabled();
  });

  it('暫停成功後有回饋並可關閉', async () => {
    await quotaStopped();
    await bannerPause();
    const result = screen.getByRole('group', { name: '暫停結果' });
    expect(result).toHaveTextContent('已暫停。每日排程不會續寄這一封。');
    expect(screen.queryByRole('group', { name: '寄送已停下' })).toBeNull();
    click('關閉訊息');
    expect(screen.queryByRole('group', { name: '暫停結果' })).toBeNull();
  });

  it('測試環境的成功回饋不提排程', async () => {
    env.target = TEST;
    mocked.sendNext.mockReturnValue(new Promise(() => {}) as never);
    await openProgress({ status: 'sending' });
    resumeSending();
    await bannerPause();
    expect(
      screen.getByRole('group', { name: '暫停結果' })
    ).not.toHaveTextContent('排程');
  });

  it.each([
    ['從進度頁暫停成功', () => click('暫停')],
    ['重讀發現已暫停', () => click('重新讀取')],
  ])('%s後清掉先前的失敗訊息', async (_name, settle) => {
    mocked.sendNext.mockReturnValue(new Promise(() => {}) as never);
    mocked.pauseCampaign.mockResolvedValueOnce(fail('TypeError: x'));
    await openProgress({ status: 'sending', counts: counts({ queued: 3 }) });
    resumeSending();
    await bannerPause();
    await waitFor(() => expect(button('暫停')).toBeEnabled());
    expect(screen.getByText(/暫停失敗/)).toBeInTheDocument();
    mocked.fetchCampaign.mockResolvedValue(
      ok(detail({ status: 'paused', pauseReason: 'manual' }))
    );
    await act(async () => {
      settle();
    });
    expect(screen.queryByText(/暫停失敗/)).toBeNull();
  });
});

describe('暫停失敗訊息的其他情況', () => {
  it('清單重讀發現已暫停後清掉', async () => {
    mocked.sendNext.mockReturnValue(new Promise(() => {}) as never);
    mocked.pauseCampaign.mockResolvedValueOnce(fail('TypeError: x'));
    render(<MailManager />);
    await act(async () => {});
    mocked.fetchCampaigns.mockResolvedValue(
      ok({ campaigns: [summary({ status: 'sending' })] })
    );
    act(() => {
      startSending(ID, ORIGIN, '甲');
    });
    await act(async () => click('暫停寄送'));
    await act(async () => click('重新讀取'));
    expect(screen.getByText(/暫停失敗/)).toBeInTheDocument();
    mocked.fetchCampaigns.mockResolvedValue(
      ok({
        campaigns: [summary({ status: 'paused', pauseReason: 'manual' })],
      })
    );
    await act(async () => click('重新讀取'));
    expect(screen.queryByText(/暫停失敗/)).toBeNull();
  });

  it('進度頁暫停額度停下的信失敗時，說明排程仍會續寄', async () => {
    mocked.pauseCampaign.mockResolvedValue(fail('TypeError: x'));
    await openProgress({
      pauseReason: 'budget',
      counts: counts({ queued: 3 }),
    });
    await act(async () => click('暫停'));
    const note = screen.getByText(/暫停沒有成功/);
    expect(note).toHaveTextContent('每日排程仍會續寄，請再試一次');
    expect(note).not.toHaveTextContent('可能仍在寄送');
  });
});

describe('終態的操作列', () => {
  it('確認區開著時整列消失，焦點移到標題', async () => {
    await openProgress({ pauseReason: 'manual' });
    click('取消寄送');
    mocked.fetchCampaign.mockResolvedValue(ok(detail({ status: 'done' })));
    await act(async () => {
      click('重新讀取');
    });
    expect(screen.queryByRole('button', { name: '取消寄送' })).toBeNull();
    expect(screen.getByRole('heading', { name: '寄送進度' })).toHaveFocus();
  });

  it('操作還沒完成時不收掉操作列', async () => {
    mocked.cancelCampaign.mockReturnValue(new Promise(() => {}) as never);
    await openProgress({ pauseReason: 'manual' });
    click('取消寄送');
    click('確定取消');
    mocked.fetchCampaign.mockResolvedValue(ok(detail({ status: 'cancelled' })));
    await act(async () => touchRunner());
    expect(screen.getByText('已取消')).toBeInTheDocument();
    expect(button('取消寄送')).toBeDisabled();
  });
});
