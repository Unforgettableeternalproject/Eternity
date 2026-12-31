import { fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import BatchExportDialog from '../BatchExportDialog';
import { downloadBlob } from '../exportMarkdown';

vi.mock('../exportMarkdown', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../exportMarkdown')>()),
  downloadBlob: vi.fn(),
}));

const tree = [
  {
    id: 'history/a',
    title: '父頁',
    slug: 'a',
    pageType: 'arc',
    children: [
      { id: 'history/a/b', title: '子頁', slug: 'b', pageType: 'section' },
    ],
  },
];

const stubFetch = (failing: string[]) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      failing.some((slug) => url.endsWith(`/history/${slug}`))
        ? new Response('{"ok":false,"error":"讀不到"}', { status: 500 })
        : new Response(
            JSON.stringify({
              ok: true,
              data: {
                title: 't',
                content: [{ type: 'rich_text', content: '<p>x</p>' }],
              },
            })
          )
    )
  );

const renderDialog = (isDirty = false) =>
  render(
    <BatchExportDialog
      area="history"
      apiBase=""
      accent="#000"
      tree={tree}
      isDirty={isDirty}
      onClose={() => {}}
    />
  );

const exportAll = () => {
  fireEvent.click(screen.getByText('全選'));
  fireEvent.click(screen.getByRole('button', { name: '匯出' }));
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.mocked(downloadBlob).mockClear();
});

describe('BatchExportDialog', () => {
  it('勾父頁連動子頁，未儲存時提示', () => {
    renderDialog(true);
    expect(screen.getByRole('alert')).toHaveTextContent('請先儲存');
    fireEvent.click(screen.getByRole('checkbox', { name: '父頁' }));
    expect(screen.getByText('已選 2 頁')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: '子頁' }));
    expect(screen.getByRole('checkbox', { name: '父頁' })).toBeChecked();
    expect(screen.getByText('已選 1 頁')).toBeInTheDocument();
  });

  it('部分失敗仍下載成功者並列出原因', async () => {
    stubFetch(['a/b']);
    renderDialog();
    exportAll();
    expect(await screen.findByText(/已下載 1 頁/)).toBeInTheDocument();
    expect(screen.getByText('子頁（a/b）：讀不到')).toBeInTheDocument();
    expect(downloadBlob).toHaveBeenCalledTimes(1);
  });

  it('全部失敗不產生檔案', async () => {
    stubFetch(['a', 'a/b']);
    renderDialog();
    exportAll();
    expect(await screen.findByText(/未產生檔案/)).toBeInTheDocument();
    expect(downloadBlob).not.toHaveBeenCalled();
  });

  it('匯出中關閉對話框不觸發下載', async () => {
    stubFetch([]);
    const { unmount } = renderDialog();
    exportAll();
    unmount();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(downloadBlob).not.toHaveBeenCalled();
  });

  it('匯出中按 Escape 不關閉', () => {
    stubFetch([]);
    const onClose = vi.fn();
    render(
      <BatchExportDialog
        area="history"
        apiBase=""
        accent="#000"
        tree={tree}
        isDirty={false}
        onClose={onClose}
      />
    );
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    exportAll();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
