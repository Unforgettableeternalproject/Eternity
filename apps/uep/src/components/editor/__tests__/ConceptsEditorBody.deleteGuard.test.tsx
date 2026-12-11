/**
 * ConceptsEditorBody — 刪除保護
 *
 * 刪除分類、角色區段要先確認；刪除帶 entityKey 的條目前要查引用，
 * 有引用時確認框改為警告版（仍可確定刪除），查詢失敗不阻擋但註明。
 */
import '@testing-library/jest-dom/vitest';
import { render, fireEvent, waitFor } from '@testing-library/react';
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import type {
  BrowserContent,
  DiffContent,
  DossierContent,
} from '../../concepts/types';
import ConceptsEditorBody, {
  type ConceptsEditorData,
} from '../ConceptsEditorBody';

const confirm = vi.fn();
const fetchMock = vi.fn();

function jsonRes(data: unknown) {
  return { ok: true, json: async () => ({ ok: true, data }) };
}

/** 依 URL 分流：usage 與 flags audit；未列出的端點回失敗 */
function stubApi(opts: {
  usage?: Record<string, unknown>;
  flags?: unknown[];
  fail?: boolean;
}) {
  fetchMock.mockImplementation(async (url: string) => {
    if (opts.fail) throw new Error('network');
    if (String(url).includes('/api/interlink/usage'))
      return jsonRes(opts.usage ?? { definitions: [], anchors: [] });
    if (String(url).includes('/api/flags/audit'))
      return jsonRes({ flags: opts.flags ?? [] });
    throw new Error(`unexpected ${url}`);
  });
}

beforeEach(() => {
  confirm.mockReset().mockResolvedValue(true);
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  (
    window as unknown as { __uepDialogManager: { confirm: typeof confirm } }
  ).__uepDialogManager = { confirm };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function dossierData(): DossierContent {
  return {
    variants: [
      {
        id: 'u',
        label: 'U',
        subcategories: [
          {
            label: '角色',
            groups: [
              {
                label: '',
                entries: [
                  { name: '凱奇', entityKey: 'kaichi' },
                  { name: '路人' },
                ],
              },
              { label: '組織', entries: [{ name: '議長' }] },
            ],
          },
          { label: '地點', groups: [{ label: '', entries: [] }] },
        ],
      },
    ],
  };
}

function setupDossier() {
  const onDataChange = vi.fn<(d: ConceptsEditorData) => void>();
  render(
    <ConceptsEditorBody
      accent="#2d6a4f"
      stackStyle="dossier"
      initialData={{
        stackStyle: 'dossier',
        contentBlockType: 'dossier',
        data: dossierData(),
      }}
      onDataChange={onDataChange}
      onDirty={vi.fn()}
      pageId="page-self"
    />
  );
  const subcats = () =>
    (onDataChange.mock.calls.at(-1)![0].data as DossierContent).variants[0]
      .subcategories;
  return { onDataChange, subcats };
}

describe('ConceptsEditorBody — 刪除分類確認', () => {
  it('訊息列出群組數與條目數，取消後不刪除', async () => {
    stubApi({});
    confirm.mockResolvedValue(false);
    const { onDataChange } = setupDossier();

    fireEvent.click(document.querySelectorAll('.ced-tab-del')[0]);
    await waitFor(() => expect(confirm).toHaveBeenCalled());

    const [message, options] = confirm.mock.calls[0];
    expect(message).toContain('2 個群組');
    expect(message).toContain('3 個條目');
    expect(options).toMatchObject({
      title: '刪除分類',
      confirmText: '刪除',
      cancelText: '取消',
    });
    expect(onDataChange).not.toHaveBeenCalled();
  });

  it('確定後才刪除；沒有 entityKey 的分類不查引用', async () => {
    stubApi({});
    const { subcats } = setupDossier();

    fireEvent.click(document.querySelectorAll('.ced-tab-del')[1]);
    await waitFor(() => expect(subcats()).toHaveLength(1));
    expect(subcats()[0].label).toBe('角色');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('分類內含 entityKey 且仍被引用 → 警告版，列出來源並仍可刪除', async () => {
    stubApi({
      usage: {
        definitions: [
          { area: 'echoes', pageId: 'e1', pageTitle: '凱奇之歌' },
          // 本頁自己的定義不算引用
          { area: 'concepts', pageId: 'page-self', pageTitle: '本頁' },
        ],
        anchors: [
          {
            pageId: 'h1',
            pageTitle: '第一章',
            anchorKind: 'embed',
            label: null,
          },
        ],
      },
      flags: [
        {
          name: 'kaichi:01',
          grantedBy: [
            { pageId: 'page-self', pageTitle: '本頁', area: 'concepts' },
          ],
          requiredBy: [{ pageId: 'h2', pageTitle: '第二章', area: 'history' }],
        },
        { name: 'other:01', grantedBy: [], requiredBy: [] },
      ],
    });
    const { subcats } = setupDossier();

    fireEvent.click(document.querySelectorAll('.ced-tab-del')[0]);
    await waitFor(() => expect(confirm).toHaveBeenCalled());

    const [message, options] = confirm.mock.calls[0];
    expect(message).toContain('共 3 筆');
    expect(message).toContain('Echoes 綁定：凱奇之歌');
    expect(message).toContain('History embed：第一章');
    expect(message).toContain('旗標 kaichi:01 要求：第二章');
    expect(message).not.toContain('本頁');
    expect(options.title).toContain('引用警告');
    await waitFor(() => expect(subcats()).toHaveLength(1));
  });
});

describe('ConceptsEditorBody — 刪除條目引用檢查', () => {
  function openEntry(name: string) {
    const row = Array.from(
      document.querySelectorAll<HTMLElement>('.ced-browser-file')
    ).find((el) => el.textContent?.includes(name))!;
    fireEvent.click(row);
  }

  it('查詢失敗不阻擋，但訊息註明無法確認引用', async () => {
    stubApi({ fail: true });
    const { subcats } = setupDossier();

    openEntry('凱奇');
    fireEvent.click(document.querySelector('.ced-del-btn')!);
    await waitFor(() => expect(confirm).toHaveBeenCalled());

    expect(confirm.mock.calls[0][0]).toContain('無法確認引用');
    await waitFor(() =>
      expect(subcats()[0].groups[0].entries.map((e) => e.name)).toEqual([
        '路人',
      ])
    );
  });

  it('無引用 → 一般確認框，標題不帶警告', async () => {
    stubApi({});
    setupDossier();

    openEntry('凱奇');
    fireEvent.click(document.querySelector('.ced-del-btn')!);
    await waitFor(() => expect(confirm).toHaveBeenCalled());

    expect(confirm.mock.calls[0][0]).not.toContain('引用');
    expect(confirm.mock.calls[0][1].title).toBe('刪除條目');
  });
});

describe('ConceptsEditorBody — 角色區段刪除確認', () => {
  function setupBrowser() {
    const content: BrowserContent = {
      profiles: [
        {
          name: '凱奇',
          sections: [
            { label: '外貌', content_html: '' },
            { label: '背景', content_html: '' },
          ],
        },
      ],
    } as BrowserContent;
    const onDataChange = vi.fn<(d: ConceptsEditorData) => void>();
    render(
      <ConceptsEditorBody
        accent="#2d6a4f"
        stackStyle="browser"
        initialData={{
          stackStyle: 'browser',
          contentBlockType: 'browser',
          data: content,
        }}
        onDataChange={onDataChange}
        onDirty={vi.fn()}
      />
    );
    fireEvent.click(document.querySelector('.ced-browser-file')!);
    const sections = () =>
      (onDataChange.mock.calls.at(-1)![0].data as BrowserContent).profiles[0]
        .sections;
    return { onDataChange, sections };
  }

  // 區段列的刪除鈕是面板內最後兩個 ced-del-btn 之一（角色本身的刪除鈕在最前）
  function sectionDelButtons() {
    return Array.from(document.querySelectorAll('.ced-del-btn')).slice(-2);
  }

  it('取消不刪除，確定才刪除', async () => {
    const { onDataChange, sections } = setupBrowser();

    confirm.mockResolvedValueOnce(false);
    fireEvent.click(sectionDelButtons()[0]);
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(confirm.mock.calls[0][0]).toContain('外貌');
    expect(confirm.mock.calls[0][1]).toMatchObject({ title: '刪除區段' });
    expect(onDataChange).not.toHaveBeenCalled();

    fireEvent.click(sectionDelButtons()[0]);
    await waitFor(() => expect(sections()).toHaveLength(1));
    expect(sections()![0].label).toBe('背景');
  });
});

describe('ConceptsEditorBody — Diff 刪除分類確認', () => {
  function setupDiff() {
    const content = {
      subcategories: [
        {
          label: '術語',
          sections: [
            { label: '', entries: [{ term: 'a', values: [''] }] },
            { label: '進階', entries: [{ term: 'b', values: [''] }] },
          ],
        },
        { label: '其他', sections: [{ label: '', entries: [] }] },
      ],
    } as unknown as DiffContent;
    const onDataChange = vi.fn<(d: ConceptsEditorData) => void>();
    render(
      <ConceptsEditorBody
        accent="#2d6a4f"
        stackStyle="diff"
        initialData={{
          stackStyle: 'diff',
          contentBlockType: 'diff',
          data: content,
        }}
        onDataChange={onDataChange}
        onDirty={vi.fn()}
      />
    );
    const subcats = () =>
      (onDataChange.mock.calls.at(-1)![0].data as DiffContent).subcategories;
    return { onDataChange, subcats };
  }

  it('訊息列出區段數與詞條數；取消不刪除，確定才刪除', async () => {
    const { onDataChange, subcats } = setupDiff();

    confirm.mockResolvedValueOnce(false);
    fireEvent.click(document.querySelectorAll('.ced-tab-del')[0]);
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(confirm.mock.calls[0][0]).toContain('2 個區段');
    expect(confirm.mock.calls[0][0]).toContain('2 個詞條');
    expect(confirm.mock.calls[0][1]).toMatchObject({ title: '刪除分類' });
    expect(onDataChange).not.toHaveBeenCalled();

    fireEvent.click(document.querySelectorAll('.ced-tab-del')[0]);
    await waitFor(() => expect(subcats()).toHaveLength(1));
    expect(subcats()[0].label).toBe('其他');
  });
});
