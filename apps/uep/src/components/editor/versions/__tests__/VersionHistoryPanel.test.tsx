/* global RequestInit, RequestInfo */
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

import VersionHistoryPanel from '../VersionHistoryPanel';

const HTML =
  '<p>舊內容</p><img src="/api/assets/images/gone.png"><div data-role="audio-player" data-src="/api/assets/audio/gone.mp3"></div><script>window.__xss=1</script>';

interface Routes {
  restore: (body: Record<string, unknown>) => { status: number; body: unknown };
  assets: { key: string; exists: boolean; deletedAt?: string }[];
}

function installFetch(routes: Routes) {
  const calls: { url: string; init?: RequestInit }[] = [];
  globalThis.fetch = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      const json = (status: number, body: unknown) => ({
        ok: status < 300,
        status,
        json: async () => body,
      });
      if (url.startsWith('/api/page-versions?')) {
        return json(200, {
          ok: true,
          data: {
            versions: [
              {
                id: 2,
                seq: 2,
                name: null,
                source: 'editor',
                actor: 'admin:a',
                createdAt: '2026-12-01T00:00:00Z',
                updatedAt: '2026-12-01T00:00:00Z',
                sizeBytes: 1,
                isCurrent: true,
                contentHash: 'live-hash',
              },
              {
                id: 1,
                seq: 1,
                name: '初稿',
                source: 'editor',
                actor: 'admin:a',
                createdAt: '2026-11-01T00:00:00Z',
                updatedAt: '2026-11-01T00:00:00Z',
                sizeBytes: 1,
                isCurrent: false,
                contentHash: 'old-hash',
              },
            ],
            drift: false,
            counts: { unnamed: 1, named: 1 },
            liveHash: 'live-hash',
          },
        });
      }
      if (url === '/api/page-versions/1') {
        return json(200, {
          ok: true,
          data: {
            id: 1,
            seq: 1,
            name: '初稿',
            title: 'T',
            source: 'editor',
            actor: '',
            createdAt: '2026-11-01T00:00:00Z',
            updatedAt: '2026-11-01T00:00:00Z',
            sizeBytes: 1,
            isCurrent: false,
            snapshot: {
              title: 'T',
              content: [{ id: 'content', type: 'rich_text', content: HTML }],
              metadata: {},
              pageType: 'section',
            },
            assets: routes.assets.map((a) => ({
              ...a,
              path: 'content[0].content',
            })),
          },
        });
      }
      if (url === '/api/page-versions/2') {
        return json(200, {
          ok: true,
          data: {
            id: 2,
            seq: 2,
            name: null,
            title: 'T',
            source: 'editor',
            actor: '',
            createdAt: '2026-12-01T00:00:00Z',
            updatedAt: '2026-12-01T00:00:00Z',
            sizeBytes: 1,
            isCurrent: true,
            snapshot: {
              title: 'T',
              content: [
                { id: 'content', type: 'rich_text', content: '<p>新內容</p>' },
              ],
              metadata: {},
              pageType: 'section',
            },
            assets: [],
          },
        });
      }
      if (url === '/api/page-versions/1/restore') {
        const r = routes.restore(JSON.parse(String(init?.body)));
        return json(r.status, r.body);
      }
      if (url.startsWith('/api/content/history/')) {
        return json(200, {
          data: {
            title: 'T',
            content: [
              { id: 'content', type: 'rich_text', content: '<p>新內容</p>' },
            ],
            metadata: {},
            pageType: 'section',
          },
        });
      }
      if (url.startsWith('/api/assets')) {
        return json(200, {
          ok: true,
          data: {
            items: [
              {
                key: 'images/new.png',
                contentType: 'image/png',
                originalName: 'new.png',
              },
            ],
          },
        });
      }
      return json(404, { ok: false });
    }
  ) as unknown as typeof fetch;
  return calls;
}

const baseProps = {
  apiBase: '',
  area: 'history',
  pageSlug: 'ch1',
  pageId: 'history/ch1',
  modeContext: {
    area: 'history',
    zoneId: 'history',
    pageType: 'section',
    pageSlug: 'ch1',
  },
  isDirty: false,
  onClose: () => {},
};

let confirmMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  confirmMock = vi.fn().mockResolvedValue(true);
  (window as unknown as { __uepDialogManager: unknown }).__uepDialogManager = {
    confirm: confirmMock,
    prompt: vi.fn().mockResolvedValue('名稱'),
    alert: vi.fn(),
  };
  (window as unknown as { __uepToastManager: unknown }).__uepToastManager = {
    success: vi.fn(),
    error: vi.fn(),
  };
});

describe('VersionHistoryPanel', () => {
  it('命名版本置頂，檢視舊版時圖片與內嵌音訊顯示素材已失去，script 被消毒', async () => {
    installFetch({
      restore: () => ({ status: 200, body: { ok: true, data: {} } }),
      assets: [
        {
          key: 'images/gone.png',
          exists: false,
          deletedAt: '2026-11-02T00:00:00Z',
        },
        { key: 'audio/gone.mp3', exists: false },
      ],
    });
    const { container } = render(<VersionHistoryPanel {...baseProps} />);
    await screen.findByText('已命名（不會被淘汰）');
    fireEvent.click((await screen.findAllByText('#1'))[0].closest('button')!);
    await screen.findByText(/圖片素材已失去/);
    expect(screen.getByText(/內嵌音訊素材已失去/)).toBeInTheDocument();
    expect(screen.getAllByText('images/gone.png').length).toBeGreaterThan(0);
    expect(container.querySelector('script')).toBeNull();
    expect((window as unknown as { __xss?: number }).__xss).toBeUndefined();
  });

  it('exists 為 null（無法確認）不標遺失', async () => {
    installFetch({
      restore: () => ({ status: 200, body: { ok: true, data: {} } }),
      assets: [{ key: 'images/gone.png', exists: null as unknown as boolean }],
    });
    render(<VersionHistoryPanel {...baseProps} />);
    await screen.findByText('已命名（不會被淘汰）');
    fireEvent.click((await screen.findAllByText('#1'))[0].closest('button')!);
    await screen.findByText('比較：版本 #1 → 現況');
    expect(screen.queryByText(/素材已失去/)).toBeNull();
  });

  it('有遺失素材：復原並重新接上 → 送出 assetRemap 與 expectedLiveHash', async () => {
    const restore = vi.fn(() => ({
      status: 200,
      body: { ok: true, data: {}, version: { id: 3, seq: 3 } },
    }));
    installFetch({
      restore,
      assets: [{ key: 'images/gone.png', exists: false }],
    });
    const onRestored = vi.fn();
    render(<VersionHistoryPanel {...baseProps} onRestored={onRestored} />);
    await screen.findByText('已命名（不會被淘汰）');
    fireEvent.click((await screen.findAllByText('#1'))[0].closest('button')!);
    await screen.findByText(/圖片素材已失去/);
    fireEvent.click(screen.getByText('復原此版本'));
    await screen.findByText('復原到版本 #1？');
    expect(screen.getByText('第 1 張圖片')).toBeInTheDocument();
    fireEvent.click(screen.getByText('選擇替代素材'));
    fireEvent.click(await screen.findByText('new.png'));
    fireEvent.click(screen.getByText('復原並重新接上'));
    await waitFor(() => expect(onRestored).toHaveBeenCalled());
    expect(restore).toHaveBeenCalledWith({
      expectedLiveHash: 'live-hash',
      assetRemap: { 'images/gone.png': 'images/new.png' },
    });
  });

  it('仍然復原遇 409 hash 不符：對話框內顯示可讀錯誤、不導頁', async () => {
    installFetch({
      restore: () => ({
        status: 409,
        body: {
          ok: false,
          error: 'expectedLiveHash mismatch',
          code: 'live_changed',
        },
      }),
      assets: [{ key: 'images/gone.png', exists: false }],
    });
    const onRestored = vi.fn();
    render(<VersionHistoryPanel {...baseProps} onRestored={onRestored} />);
    await screen.findByText('已命名（不會被淘汰）');
    fireEvent.click((await screen.findAllByText('#1'))[0].closest('button')!);
    await screen.findByText(/圖片素材已失去/);
    fireEvent.click(screen.getByText('復原此版本'));
    fireEvent.click(await screen.findByText('仍然復原'));
    await screen.findByText(/請重新整理版本列表/);
    expect(onRestored).not.toHaveBeenCalled();
  });

  it('無遺失素材：dirty 先確認捨棄，再確認復原；409 顯示在面板橫幅', async () => {
    installFetch({
      restore: () => ({
        status: 409,
        body: {
          ok: false,
          error: 'entityKey「x」已被「另一頁」使用',
          conflict: {
            field: 'entityKey',
            conflictingPageId: 'history/b',
            conflictingPageTitle: '另一頁',
          },
        },
      }),
      assets: [],
    });
    render(<VersionHistoryPanel {...baseProps} isDirty />);
    await screen.findByText('已命名（不會被淘汰）');
    fireEvent.click((await screen.findAllByText('#1'))[0].closest('button')!);
    await screen.findByText('比較：版本 #1 → 現況');
    fireEvent.click(screen.getByText('復原此版本'));
    await screen.findByText(/〈另一頁〉/);
    expect(confirmMock).toHaveBeenCalledTimes(2);
    expect(confirmMock.mock.calls[0][0]).toContain('未存檔');
  });
  it('Esc：有 UepDialog 開著或已 preventDefault 時面板不關閉；否則關閉', async () => {
    installFetch({
      restore: () => ({ status: 200, body: { ok: true, data: {} } }),
      assets: [],
    });
    const onClose = vi.fn();
    render(<VersionHistoryPanel {...baseProps} onClose={onClose} />);
    await screen.findByText('已命名（不會被淘汰）');
    const ev = new KeyboardEvent('keydown', {
      key: 'Escape',
      cancelable: true,
    });
    ev.preventDefault();
    window.dispatchEvent(ev);
    expect(onClose).not.toHaveBeenCalled();

    // 命名 prompt 開著（尚未結束）
    let resolvePrompt: (v: string | null) => void = () => {};
    (
      window as unknown as { __uepDialogManager: { prompt: unknown } }
    ).__uepDialogManager.prompt = vi.fn(
      () =>
        new Promise((r) => {
          resolvePrompt = r;
        })
    );
    fireEvent.click(screen.getAllByText('命名')[0]);
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })
    );
    expect(onClose).not.toHaveBeenCalled();
    resolvePrompt(null);
    await new Promise((r) => setTimeout(r, 10));
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('復原失敗只出現一處錯誤（不再同時 toast 與橫幅）', async () => {
    installFetch({
      restore: () => ({
        status: 409,
        body: { ok: false, error: 'x', code: 'live_changed' },
      }),
      assets: [],
    });
    render(<VersionHistoryPanel {...baseProps} />);
    await screen.findByText('已命名（不會被淘汰）');
    fireEvent.click((await screen.findAllByText('#1'))[0].closest('button')!);
    await screen.findByText('比較：版本 #1 → 現況');
    fireEvent.click(screen.getByText('復原此版本'));
    await screen.findByText(/請重新整理版本列表/);
    const toast = (
      window as unknown as {
        __uepToastManager: { error: ReturnType<typeof vi.fn> };
      }
    ).__uepToastManager;
    expect(toast.error).not.toHaveBeenCalled();
    expect(screen.getAllByText(/請重新整理版本列表/)).toHaveLength(1);
  });

  it('面板開著時編輯器存檔事件會重新載入列表與現況', async () => {
    const calls = installFetch({
      restore: () => ({ status: 200, body: { ok: true, data: {} } }),
      assets: [],
    });
    render(<VersionHistoryPanel {...baseProps} />);
    await screen.findByText('已命名（不會被淘汰）');
    const count = () =>
      calls.filter((c) => c.url.startsWith('/api/page-versions?')).length;
    const before = count();
    window.dispatchEvent(new Event('concepts-editor-saved'));
    await waitFor(() => expect(count()).toBe(before + 1));
    expect(
      calls.filter((c) => c.url.startsWith('/api/content/history/')).length
    ).toBeGreaterThanOrEqual(2);
  });

  it('素材挑選器：以 prefix 分頁載入並可載入更多', async () => {
    const calls = installFetch({
      restore: () => ({ status: 200, body: { ok: true, data: {} } }),
      assets: [{ key: 'images/gone.png', exists: false }],
    });
    const base = globalThis.fetch as unknown as (
      u: string,
      i?: RequestInit
    ) => Promise<unknown>;
    globalThis.fetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith('/api/assets')) {
          calls.push({ url });
          const more = url.includes('cursor=c1');
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              data: more
                ? {
                    items: [
                      {
                        key: 'images/p2.png',
                        contentType: 'image/png',
                        originalName: 'p2.png',
                      },
                    ],
                    hasMore: false,
                  }
                : {
                    items: [
                      {
                        key: 'images/p1.png',
                        contentType: 'image/png',
                        originalName: 'p1.png',
                      },
                    ],
                    cursor: 'c1',
                    hasMore: true,
                  },
            }),
          };
        }
        return base(url, init);
      }
    ) as unknown as typeof fetch;
    render(<VersionHistoryPanel {...baseProps} />);
    await screen.findByText('已命名（不會被淘汰）');
    fireEvent.click((await screen.findAllByText('#1'))[0].closest('button')!);
    await screen.findByText(/圖片素材已失去/);
    fireEvent.click(screen.getByText('復原此版本'));
    fireEvent.click(await screen.findByText('選擇替代素材'));
    await screen.findByText('p1.png');
    fireEvent.click(screen.getByText('載入更多'));
    await screen.findByText('p2.png');
    const urls = calls
      .filter((c) => c.url.startsWith('/api/assets'))
      .map((c) => c.url);
    expect(urls[0]).toContain('prefix=images%2F');
    expect(urls[0]).toContain('limit=100');
    expect(urls[1]).toContain('cursor=c1');
  });

  it('不自動選版本；點選後出現比較檢視，返回編輯與 Esc 只收起檢視、不關面板', async () => {
    installFetch({
      restore: () => ({ status: 200, body: { ok: true, data: {} } }),
      assets: [],
    });
    const onClose = vi.fn();
    render(<VersionHistoryPanel {...baseProps} onClose={onClose} />);
    await screen.findByText('已命名（不會被淘汰）');
    expect(screen.queryByLabelText('版本比較')).toBeNull();
    fireEvent.click((await screen.findAllByText('#1'))[0].closest('button')!);
    await screen.findByText('比較：版本 #1 → 現況');
    fireEvent.click(screen.getByText('← 返回編輯'));
    expect(screen.queryByLabelText('版本比較')).toBeNull();
    fireEvent.click((await screen.findAllByText('#1'))[0].closest('button')!);
    await screen.findByText('比較：版本 #1 → 現況');
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })
    );
    await waitFor(() => expect(screen.queryByLabelText('版本比較')).toBeNull());
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('VersionHistoryPanel Base 版本', () => {
  function installBaseFetch() {
    const calls: { url: string; init?: RequestInit }[] = [];
    const mk = (
      id: number,
      name: string | null,
      isBase: boolean,
      isCurrent = false
    ) => ({
      id,
      seq: id,
      name,
      isBase,
      source: 'editor',
      actor: '',
      createdAt: '2026-11-0' + id + 'T00:00:00Z',
      updatedAt: '2026-11-0' + id + 'T00:00:00Z',
      sizeBytes: 1,
      isCurrent,
    });
    globalThis.fetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, init });
        const json = (status: number, body: unknown) => ({
          ok: status < 300,
          status,
          json: async () => body,
        });
        if (url.startsWith('/api/page-versions?')) {
          return json(200, {
            ok: true,
            data: {
              versions: [
                mk(1, 'Base', true),
                mk(2, '二稿', false),
                mk(3, null, false, true),
              ],
              drift: false,
              counts: { unnamed: 1, named: 2 },
              liveHash: 'h',
            },
          });
        }
        if (/^\/api\/page-versions\/\d+$/.test(url) && !init?.method) {
          const id = Number(url.split('/').pop());
          return json(200, {
            ok: true,
            data: {
              ...mk(id, null, false),
              snapshot: { title: 'T', content: [], metadata: {} },
              assets: [],
            },
          });
        }
        if (init?.method === 'PATCH') return json(200, { ok: true, data: {} });
        if (url.startsWith('/api/content/')) {
          return json(200, {
            data: { title: 'T', content: [], metadata: {} },
          });
        }
        return json(404, { ok: false });
      }
    ) as unknown as typeof fetch;
    return calls;
  }

  it('Base 顯示 BASE 標籤且不可取消命名；其他命名版本可設為 Base', async () => {
    installBaseFetch();
    render(<VersionHistoryPanel {...baseProps} />);
    await screen.findByText('已命名（不會被淘汰）');
    expect(screen.getAllByText('BASE')).toHaveLength(1);
    expect(screen.getByText('Base 不可取消命名')).toBeInTheDocument();
    // 取消命名只剩非 Base 的命名版本；設為 Base 出現在 #2 與未命名的 #3
    expect(screen.getAllByText('取消命名')).toHaveLength(1);
    expect(screen.getAllByText('設為 Base')).toHaveLength(2);
  });

  it('命名版本設為 Base：確認後送出 PATCH { base: true }', async () => {
    const calls = installBaseFetch();
    render(<VersionHistoryPanel {...baseProps} />);
    await screen.findByText('已命名（不會被淘汰）');
    fireEvent.click(screen.getAllByText('設為 Base')[0]);
    await waitFor(() =>
      expect(calls.some((c) => c.init?.method === 'PATCH')).toBe(true)
    );
    const patch = calls.find((c) => c.init?.method === 'PATCH')!;
    expect(patch.url).toBe('/api/page-versions/2');
    expect(JSON.parse(String(patch.init?.body))).toEqual({ base: true });
  });

  it('未命名版本設為 Base：先 prompt 名稱，一併送出 name', async () => {
    const calls = installBaseFetch();
    render(<VersionHistoryPanel {...baseProps} />);
    await screen.findByText('已命名（不會被淘汰）');
    fireEvent.click(screen.getAllByText('設為 Base')[1]);
    await waitFor(() =>
      expect(calls.some((c) => c.init?.method === 'PATCH')).toBe(true)
    );
    const patch = calls.find((c) => c.init?.method === 'PATCH')!;
    expect(patch.url).toBe('/api/page-versions/3');
    expect(JSON.parse(String(patch.init?.body))).toEqual({
      base: true,
      name: '名稱',
    });
  });

  it('比較對象下拉有 Base 選項，選用後比較 Base 版本', async () => {
    installBaseFetch();
    render(<VersionHistoryPanel {...baseProps} />);
    await screen.findByText('已命名（不會被淘汰）');
    fireEvent.click((await screen.findAllByText('#3'))[0].closest('button')!);
    const select = (await screen.findByLabelText(
      '比較對象'
    )) as HTMLSelectElement;
    expect([...select.options].map((o) => [o.value, o.textContent])).toEqual([
      ['live', '現況（伺服器）'],
      ['base', 'Base（版本 #1・Base）'],
      ['2', '版本 #2・二稿'],
    ]);
    fireEvent.change(select, { target: { value: 'base' } });
    await screen.findByText(/比較：版本 #3 → Base（版本 #1）/);
  });
});
