import { cleanup, render, screen } from '@testing-library/react';
import React from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

import RichEditor from '../RichEditor';

beforeEach(() => {
  // 接線測試不需要任何遠端資料：所有請求都停在未完成狀態
  vi.stubGlobal(
    'fetch',
    vi.fn(() => new Promise(() => {}))
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function mount(pageType: string, metadata: Record<string, unknown> = {}) {
  render(
    <RichEditor
      initialContent="<p>自編的假句子。</p>"
      initialTitle="假頁面"
      apiBase="http://api.invalid"
      area="history"
      pageSlug="fake/sect.1"
      pageStatus="synced"
      zoneId="history"
      initialPageType={pageType}
      initialMetadata={metadata}
    />
  );
}

const exportButton = () => screen.queryByRole('button', { name: '匯出朗讀稿' });

describe('RichEditor 的有聲書區塊', () => {
  it('小說內文頁出現', async () => {
    mount('section');
    expect(
      await screen.findByRole('button', { name: '匯出朗讀稿' })
    ).toBeEnabled();
  });

  it('分區入口頁不出現', async () => {
    mount('zone');
    await screen.findByText('inspector');
    expect(exportButton()).toBeNull();
  });

  it('被遮蔽的內容不出現', async () => {
    mount('section', { redacted: true });
    await screen.findByText('inspector');
    expect(exportButton()).toBeNull();
  });
});
