/* global FileReader */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { Editor } from '@tiptap/core';
import React, { useState } from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

import { isNarratablePage } from '../../../narration/pages';
import NarrationSection, {
  narrationScriptFilename,
  type NarrationRef,
} from '../NarrationSection';
import { buildEditorExtensions } from '../editorExtensions';
import { downloadBlob } from '../exportMarkdown';
import { toError } from '../versions/versionApi';

vi.mock('../exportMarkdown', () => ({ downloadBlob: vi.fn() }));

const editors: Editor[] = [];
function makeEditor(content: string) {
  const editor = new Editor({
    element: null,
    extensions: buildEditorExtensions(),
    content,
  });
  editors.push(editor);
  return editor;
}

const readBlob = (blob: Blob) =>
  new Promise<string>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.readAsText(blob);
  });

beforeEach(() => {
  vi.mocked(downloadBlob).mockClear();
});

const props = {
  pagePath: 'history/fake',
  apiBase: '',
  saved: undefined,
  draft: undefined,
  revision: 0,
  onDraftChange: () => {},
};

afterEach(() => {
  vi.unstubAllGlobals();
  cleanup();
  editors.splice(0).forEach((e) => e.destroy());
  vi.useRealTimers();
});

describe('頁型判斷', () => {
  it('只有 history 的故事內文頁', () => {
    expect(isNarratablePage('history', 'section')).toBe(true);
    expect(isNarratablePage('history', 'arc')).toBe(true);
    expect(isNarratablePage('history', 'chapter')).toBe(true);
    for (const type of ['zone', 'page', 'homepage']) {
      expect(isNarratablePage('history', type)).toBe(false);
    }
    expect(isNarratablePage('storage', 'section')).toBe(false);
    expect(isNarratablePage('concepts', 'section')).toBe(false);
  });
});

describe('NarrationSection', () => {
  it('顯示句數與字數，內容變更後更新', () => {
    vi.useFakeTimers();
    const editor = makeEditor('<p>第一個假句子。第二個假句子。</p>');
    render(
      <NarrationSection {...props} editor={editor} pageId="history/fake" />
    );
    expect(screen.getByText('2 句 · 14 字')).toBeInTheDocument();

    act(() => {
      editor.commands.setContent('<p>換成一個假句子。</p>');
      vi.advanceTimersByTime(500);
    });
    expect(screen.getByText('1 句 · 8 字')).toBeInTheDocument();
  });

  it('沒有可朗讀內容時停用並說明', () => {
    const editor = makeEditor('<h2>只有標題</h2><p></p>');
    render(
      <NarrationSection {...props} editor={editor} pageId="history/fake" />
    );
    expect(screen.getByText('沒有可朗讀的內容')).toBeInTheDocument();
    const button = screen.getByRole('button', { name: '匯出朗讀稿' });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(downloadBlob).not.toHaveBeenCalled();
  });

  it('超長句顯示警告但仍可匯出', () => {
    const editor = makeEditor(
      `<div data-role="uep">${'假'.repeat(5001)}</div>`
    );
    render(
      <NarrationSection {...props} editor={editor} pageId="history/fake" />
    );
    expect(screen.getByRole('alert')).toHaveTextContent('超過單句上限');
    fireEvent.click(screen.getByRole('button', { name: '匯出朗讀稿' }));
    expect(downloadBlob).toHaveBeenCalledTimes(1);
  });

  it('下載目前編輯器內容的朗讀稿', async () => {
    const editor = makeEditor('<p>原本的假句子。</p>');
    render(
      <NarrationSection
        {...props}
        editor={editor}
        pageId="history/fake/sect.1"
      />
    );
    // 計數尚未更新時按下匯出，內容仍以編輯器為準
    act(() => {
      editor.commands.setContent(
        '<h2>假標題</h2><p>還沒儲存的假句子。</p><div data-role="uep">假台詞。</div>'
      );
    });
    fireEvent.click(screen.getByRole('button', { name: '匯出朗讀稿' }));

    expect(downloadBlob).toHaveBeenCalledTimes(1);
    const [blob, filename] = vi.mocked(downloadBlob).mock.calls[0];
    expect(filename).toMatch(
      /^narration-script_history-fake-sect\.1_\d{8}T\d{6}\.json$/
    );
    expect(JSON.parse(await readBlob(blob))).toEqual({
      schema: 1,
      pageId: 'history/fake/sect.1',
      units: [
        { i: 0, block: 0, text: '還沒儲存的假句子。' },
        { i: 1, block: 1, text: '假台詞。', role: 'uep' },
      ],
    });
  });

  it('檔名含頁面識別與時間', () => {
    expect(
      narrationScriptFilename('history/a b', new Date('2000-01-02T03:04:05Z'))
    ).toBe('narration-script_history-a-b_20000102T030405.json');
  });
});

const saved: NarrationRef = {
  audioKey: 'narration/x/a.mp3',
  manifestKey: 'narration/x/m.json',
  durationMs: 65_000,
};

const manifestFile = (pageId: string) => {
  const raw = JSON.stringify({
    schema: 1,
    pageId,
    durationMs: 1000,
    units: [{ text: '假句子。', startMs: 0, endMs: 900, block: 0 }],
  });
  const file = new File([raw], 'manifest.json', { type: 'application/json' });
  // jsdom 的 File 沒有 text()
  Object.defineProperty(file, 'text', { value: () => Promise.resolve(raw) });
  return file;
};

const version = (seq: number, name: string | null, bodyHash?: string) => ({
  id: seq * 10,
  seq,
  name,
  bodyHash,
});

function stubApi(
  status = { stale: false, missing: false },
  versions = [version(1, 'Base', 'h1'), version(2, null)],
  liveBodyHash = 'h1'
) {
  const fetchMock = vi.fn(async (url: string, init?: { method?: string }) => {
    const data = url.startsWith('/api/page-versions')
      ? { versions, liveBodyHash, counts: {} }
      : url.includes('/status/')
        ? status
        : url.includes('/manifest/')
          ? { manifestKey: 'narration/x/new.json', durationMs: 1000 }
          : { audioKey: 'narration/x/new.mp3' };
    return new Response(JSON.stringify({ ok: true, data }), {
      status: init?.method === 'PUT' ? 201 : 200,
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

/** 以受控方式掛載，草稿變更會反映回畫面 */
function Harness({
  initial,
  onChange,
}: {
  initial?: NarrationRef;
  onChange: (next: NarrationRef | null | undefined) => void;
}) {
  const [draft, setDraft] = useState<NarrationRef | null | undefined>();
  return (
    <NarrationSection
      {...props}
      editor={harnessEditor}
      pageId="history/fake"
      saved={initial}
      draft={draft}
      onDraftChange={(next) => {
        onChange(next);
        setDraft(next);
      }}
    />
  );
}
let harnessEditor: Editor;

function choose(pageId: string) {
  fireEvent.change(screen.getByLabelText('音檔（mp3）'), {
    target: {
      files: [new File(['x'], 'voice.mp3', { type: 'audio/mpeg' })],
    },
  });
  fireEvent.change(screen.getByLabelText('對照檔（JSON）'), {
    target: { files: [manifestFile(pageId)] },
  });
}

describe('有聲書上傳', () => {
  beforeEach(() => {
    harnessEditor = makeEditor('<p>假句子。</p>');
  });

  it('上傳對照檔與音檔後回報新指標', async () => {
    const fetchMock = stubApi();
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    expect(screen.getByRole('button', { name: '上傳音檔' })).toBeDisabled();
    choose('history/fake');
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: '上傳音檔' }));

    expect(await screen.findByText(/儲存後掛上/)).toBeInTheDocument();
    expect(onChange).toHaveBeenCalledWith({
      audioKey: 'narration/x/new.mp3',
      manifestKey: 'narration/x/new.json',
      durationMs: 1000,
      version: { id: 10, seq: 1 },
    });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      '/api/page-versions?page=history%2Ffake&bodyHash=1',
      '/api/narration/manifest/history/fake',
      '/api/narration/audio/history/fake',
    ]);
  });

  it('替換與取消', async () => {
    stubApi();
    const onChange = vi.fn();
    render(<Harness initial={saved} onChange={onChange} />);
    expect(screen.getByText('已掛載音檔 1:05')).toBeInTheDocument();
    choose('history/fake');
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: '替換音檔' }));
    expect(await screen.findByText(/儲存後掛上/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '取消音檔變更' }));
    expect(onChange).toHaveBeenLastCalledWith(undefined);
    expect(screen.getByText('已掛載音檔 1:05')).toBeInTheDocument();
  });

  it('移除已掛載的音檔', () => {
    stubApi();
    const onChange = vi.fn();
    render(<Harness initial={saved} onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: '移除音檔' }));
    expect(onChange).toHaveBeenCalledWith(null);
    expect(screen.getByText('音檔將移除，儲存後生效')).toBeInTheDocument();
  });

  it('pageId 不符時不送任何請求', async () => {
    const fetchMock = stubApi();
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    choose('history/other');
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: '上傳音檔' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      '對照檔屬於另一頁（history/other）'
    );
    expect(
      fetchMock.mock.calls.filter(([url]) => url.includes('/api/narration/'))
    ).toEqual([]);
    expect(onChange).not.toHaveBeenCalled();
  });

  const attached: NarrationRef = { ...saved, version: { id: 10, seq: 1 } };
  const settle = () => act(async () => {});

  it('內文與音檔版本不同時說明讀者聽到哪一版', async () => {
    stubApi(
      { stale: true, missing: false },
      [version(1, '初版', 'h1')],
      'changed'
    );
    render(<Harness initial={attached} onChange={() => {}} />);
    expect(
      await screen.findByText(/讀者聽到的是該版本的內容/)
    ).toHaveTextContent('目前內文與版本「初版」不同');
    expect(screen.getByText('音檔屬於版本「初版」（#1）')).toBeInTheDocument();
    expect(screen.getByText('已儲存的內文尚未命名')).toBeInTheDocument();
    expect(screen.getByText(/請先到版本紀錄把它命名/)).toBeInTheDocument();
  });

  it('內文相同且沒有更新版本時不提示', async () => {
    const fetchMock = stubApi(undefined, [version(1, '初版', 'h1')]);
    render(<Harness initial={attached} onChange={() => {}} />);
    await settle();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/narration/status/history/fake'
    );
    expect(
      screen.getByText('已儲存的內文對應版本「初版」（#1）')
    ).toBeInTheDocument();
    expect(screen.queryByText(/讀者聽到的是/)).toBeNull();
    expect(screen.queryByText(/仍沿用版本/)).toBeNull();
    expect(screen.queryByText(/請先到版本紀錄把它命名/)).toBeNull();
  });

  it('有更新的命名版本時提示仍沿用舊版，預設掛到內文相同的那一版', async () => {
    stubApi(
      undefined,
      [
        version(1, '初版', 'h1'),
        version(2, '二版', 'h2'),
        version(3, null),
        version(4, '四版', 'h4'),
      ],
      'h2'
    );
    const onChange = vi.fn();
    render(<Harness initial={attached} onChange={onChange} />);
    expect(
      await screen.findByText('已有更新的命名版本，音檔仍沿用版本「初版」')
    ).toBeInTheDocument();
    const select = screen.getByLabelText('目標版本') as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual([
      '四版（#4）',
      '二版（#2）',
      '初版（#1）',
    ]);
    expect(select.value).toBe('20');
    fireEvent.change(select, { target: { value: '40' } });
    choose('history/fake');
    fireEvent.click(screen.getByRole('button', { name: '替換音檔' }));
    await screen.findByText(/儲存後掛上/);
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ version: { id: 40, seq: 4 } })
    );
  });

  it('沒有相同內容的版本時預設最新的命名版本', async () => {
    stubApi(
      undefined,
      [version(1, '初版', 'h1'), version(2, '二版', 'h2')],
      'other'
    );
    render(<Harness onChange={() => {}} />);
    await settle();
    expect(screen.getByLabelText('目標版本')).toHaveValue('20');
  });

  it('沒有命名版本時不能上傳', async () => {
    stubApi(undefined, [version(1, null)], 'h1');
    render(<Harness onChange={() => {}} />);
    await settle();
    choose('history/fake');
    expect(screen.getByRole('button', { name: '上傳音檔' })).toBeDisabled();
    expect(screen.getByLabelText('目標版本')).toBeDisabled();
  });

  it('指向本機沒有的版本時照常顯示', async () => {
    stubApi({ stale: true, missing: false });
    render(
      <Harness
        initial={{ ...saved, version: { id: 999, seq: 9 } }}
        onChange={() => {}}
      />
    );
    expect(await screen.findByText(/版本資訊不在此環境/)).toBeInTheDocument();
    expect(screen.getByText(/讀者聽到的是/)).toHaveTextContent(
      '音檔對應的版本'
    );
    expect(screen.queryByText(/仍沿用版本/)).toBeNull();
    expect(screen.getByRole('button', { name: '移除音檔' })).toBeEnabled();
  });
});

describe('版本紀錄的取消命名錯誤', () => {
  it('掛著音檔的版本被拒時說明原因', () => {
    const error = toError(409, { code: 'narration_locked' });
    expect(error.code).toBe('narration_locked');
    expect(error.message).toContain('請先移除或替換音檔');
  });
});
