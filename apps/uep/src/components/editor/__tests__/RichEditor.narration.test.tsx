import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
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

describe('RichEditor 存檔與有聲書指標', () => {
  const pointer = (name: string) => ({
    audioKey: `narration/x/${name}.mp3`,
    manifestKey: `narration/x/${name}.json`,
    durationMs: 1000,
  });
  const PAGE_URL = 'http://api.invalid/api/content/history/fake/sect.1';

  /** `latest` 為 null 代表存檔前重讀失敗 */
  function stubSave(latest: Record<string, unknown> | null) {
    const sent: Record<string, any>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
        if (url !== PAGE_URL) return new Promise(() => {});
        if (init?.method === 'PUT') {
          const body = JSON.parse(init.body!);
          sent.push(body.metadata);
          return new Response(
            JSON.stringify({ ok: true, data: { metadata: body.metadata } })
          );
        }
        return latest
          ? new Response(
              JSON.stringify({ ok: true, data: { metadata: latest } })
            )
          : new Response('{}', { status: 500 });
      })
    );
    return sent;
  }

  async function save(sent: unknown[], title: string) {
    const count = sent.length;
    fireEvent.change(screen.getByDisplayValue(/^假(頁面|標題)/), {
      target: { value: title },
    });
    const button = document.querySelector('.ned-btn-save')!;
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await waitFor(() => expect(sent).toHaveLength(count + 1));
    await waitFor(() => expect(button).not.toHaveClass('is-dirty'));
  }

  it('一般存檔沿用伺服器現值，不被開頁時的舊值蓋掉', async () => {
    const sent = stubSave({ narration: pointer('server') });
    mount('section', { narration: pointer('opened') });
    await screen.findByRole('button', { name: '匯出朗讀稿' });
    await save(sent, '假標題二');
    expect(sent[0].narration).toEqual(pointer('server'));
  });

  it('重讀失敗時沿用開頁的值', async () => {
    const sent = stubSave(null);
    mount('section', { narration: pointer('opened') });
    await screen.findByRole('button', { name: '匯出朗讀稿' });
    await save(sent, '假標題二');
    expect(sent[0].narration).toEqual(pointer('opened'));
  });

  it('移除後存檔不帶指標，之後重讀失敗也不會帶回來', async () => {
    const sent = stubSave(null);
    mount('section', { narration: pointer('opened') });
    fireEvent.click(await screen.findByRole('button', { name: '移除音檔' }));
    await save(sent, '假標題二');
    expect(sent[0]).not.toHaveProperty('narration');
    await save(sent, '假標題三');
    expect(sent[1]).not.toHaveProperty('narration');
  });

  it('移除時蓋掉伺服器底稿裡的指標', async () => {
    const sent = stubSave({ narration: pointer('server') });
    mount('section', { narration: pointer('server') });
    fireEvent.click(await screen.findByRole('button', { name: '移除音檔' }));
    await save(sent, '假標題二');
    expect(sent[0]).not.toHaveProperty('narration');
  });
});

describe('RichEditor 的音訊挑選器', () => {
  it('不列有聲書音檔', async () => {
    const asset = (key: string, originalName: string) => ({
      key,
      originalName,
      size: 10,
      contentType: 'audio/mpeg',
      referenced: true,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url !== '/api/assets?limit=500') return new Promise(() => {});
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              items: [
                asset('audio/a.mp3', '假配樂.mp3'),
                asset('narration/x/a.mp3', '假朗讀.mp3'),
              ],
            },
          })
        );
      })
    );
    mount('section');
    fireEvent.click(await screen.findByTitle('插入音訊'));
    expect(await screen.findByText('假配樂.mp3')).toBeInTheDocument();
    expect(screen.queryByText('假朗讀.mp3')).toBeNull();
  });
});
