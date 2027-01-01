import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import contract from '../../../../../../workers/content-api/src/__tests__/fixtures/guest-contract.json';

import {
  LOGIN_REQUIRED_EVENT,
  RESTRICTION_STORAGE_KEY,
} from '../../../lib/viewerState';
import ConceptsReader from '../../concepts/ConceptsReader';
import EchoesReader from '../../echoes/EchoesReader';
import HistoryReader from '../../history/HistoryReader';
import StorageReader from '../../storage/StorageReader';
import LoginMask from '../../ui/LoginMask';
import VisualsReader from '../../visuals/VisualsReader';
import { resolveZoneEmptyState } from '../zoneEmptyState';

interface Node {
  id: string;
  slug: string;
  title: string;
  pageType: string;
  sortOrder: number;
  metadata: Record<string, unknown>;
  children?: Node[];
  area?: string;
  status?: string;
}

function node(id: string, pageType: string, extra: Partial<Node> = {}): Node {
  return {
    id,
    slug: id.replace(/^[^/]+\//, ''),
    title: id,
    pageType,
    sortOrder: 0,
    status: 'published',
    metadata: {},
    children: [],
    ...extra,
  };
}

function stub(id: string, pageType: string, children: Node[] = []): Node {
  return node(id, pageType, {
    slug: '',
    title: '',
    metadata: { loginRequired: true },
    children,
  });
}

/** 依網址片段回應；沒列到的一律回空資料 */
function mockApi(routes: Record<string, unknown>) {
  const fetchMock = vi.fn(async (input: unknown) => {
    const url = String(input);
    const key = Object.keys(routes).find((k) => url.includes(k));
    return new Response(
      JSON.stringify({
        ok: true,
        viewer: 'guest',
        data: key ? routes[key] : null,
      }),
      { status: 200 }
    );
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function contentRequests(fetchMock: ReturnType<typeof mockApi>): string[] {
  return fetchMock.mock.calls.map((call) => String(call[0]));
}

const masks = () =>
  screen.queryAllByRole('button', { name: /^需要登入才能閱讀的內容/ });

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.localStorage.setItem(RESTRICTION_STORAGE_KEY, 'on');
  delete window.__uepViewer;
  vi.stubGlobal('scrollTo', () => {});
  Element.prototype.scrollIntoView = () => {};
  Element.prototype.scrollTo = () => {};
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  );
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
});

async function clickFirstMaskAndExpectLogin() {
  const listener = vi.fn();
  window.addEventListener(LOGIN_REQUIRED_EVENT, listener);
  masks()[0].click();
  expect(listener).toHaveBeenCalledTimes(1);
  window.removeEventListener(LOGIN_REQUIRED_EVENT, listener);
}

describe('訪客視圖：各區的遮罩存根', () => {
  it('全是遮罩的清單不蓋空狀態告示牌', () => {
    expect(
      resolveZoneEmptyState([stub('masked-1', 'stuff') as never], () => false)
    ).toBeNull();
  });

  it('Storage：房間清單的存根呈現為遮罩，公開條目照常可點', async () => {
    window.history.replaceState(null, '', '/storage?clearing=boxes');
    const fetchMock = mockApi({
      '/storage/tree': [
        node('storage/boxes', 'clearing', {
          title: '箱子',
          children: [
            node('storage/boxes/open', 'stuff', { title: '公開的紙箱' }),
            stub('masked-a', 'stuff'),
          ],
        }),
      ],
    });
    render(<StorageReader />);
    await waitFor(() => expect(masks()).toHaveLength(1));
    expect(screen.getByText('公開的紙箱')).toBeTruthy();
    await clickFirstMaskAndExpectLogin();
    expect(contentRequests(fetchMock).some((u) => u.includes('masked-'))).toBe(
      false
    );
  });

  it('Echoes：遮罩歌曲不顯示標題；歌曲標題依 spoilerLevel 遮蔽', async () => {
    window.history.replaceState(null, '', '/echoes?page=areas%2Fcat');
    mockApi({
      '/echoes/tree': [
        node('echoes', 'homepage', {
          children: [
            node('echoes/areas', 'cluster', {
              children: [
                node('echoes/areas/cat', 'category', {
                  title: '分類',
                  children: [
                    node('echoes/areas/cat/a', 'song', { title: '可以看的歌' }),
                    node('echoes/areas/cat/b', 'song', {
                      title: '劇透的歌名',
                      metadata: { spoilerLevel: 3 },
                    }),
                    stub('masked-s', 'song'),
                  ],
                }),
              ],
            }),
          ],
        }),
      ],
      '/content/echoes/areas/cat': {
        ...node('echoes/areas/cat', 'category', { title: '分類' }),
        content: [],
      },
    });
    render(<EchoesReader />);
    await waitFor(() => expect(masks()).toHaveLength(1));
    expect(screen.getByText('可以看的歌')).toBeTruthy();
    expect(screen.queryByText('劇透的歌名')).toBeNull();
    await clickFirstMaskAndExpectLogin();
  });

  it('Echoes：集群本身是遮罩時仍列出底下公開的分類', async () => {
    window.history.replaceState(null, '', '/echoes?cluster=areas');
    mockApi({
      '/echoes/tree': [
        node('echoes', 'homepage', {
          children: [
            stub('masked-c', 'cluster', [
              node('echoes/areas/cat', 'category', {
                title: '遮罩集群裡的公開分類',
              }),
            ]),
          ],
        }),
      ],
    });
    render(<EchoesReader />);
    await waitFor(() =>
      expect(screen.getByText('遮罩集群裡的公開分類')).toBeTruthy()
    );
  });

  it('Visuals：子分類裡的遮罩畫廊呈現為遮罩卡片', async () => {
    window.history.replaceState(null, '', '/visuals?subcat=profiles%2Fpeople');
    mockApi({
      '/visuals/tree': [
        node('visuals', 'homepage', {
          children: [
            node('visuals/profiles', 'division', {
              children: [
                node('visuals/profiles/people', 'subcategory', {
                  title: '人物',
                  children: [
                    node('visuals/profiles/people/a', 'gallery', {
                      title: '公開畫廊',
                    }),
                    stub('masked-g', 'gallery'),
                  ],
                }),
              ],
            }),
          ],
        }),
      ],
    });
    render(<VisualsReader />);
    await waitFor(() => expect(masks()).toHaveLength(1));
    expect(screen.getByText('公開畫廊')).toBeTruthy();
    await clickFirstMaskAndExpectLogin();
  });

  it('Visuals：深連結到不公開的子分類呈現遮罩而不是一直載入', async () => {
    window.history.replaceState(null, '', '/visuals?subcat=profiles%2Fsecret');
    mockApi({
      '/visuals/tree': [
        node('visuals', 'homepage', {
          children: [stub('masked-d', 'division')],
        }),
      ],
    });
    render(<VisualsReader />);
    await waitFor(() => expect(masks()).toHaveLength(1));
  });

  it('Concepts：分類清單的存根呈現為遮罩', async () => {
    window.history.replaceState(null, '', '/concepts?stack=server%2Frecords');
    mockApi({
      '/concepts/tree': [
        node('concepts', 'homepage', {
          children: [
            node('concepts/server/records', 'stack', {
              title: '紀錄',
              children: [
                node('concepts/server/records/open', 'page', {
                  title: '公開條目頁',
                }),
                stub('masked-p', 'page'),
              ],
            }),
          ],
        }),
      ],
    });
    render(<ConceptsReader />);
    await waitFor(() => expect(masks()).toHaveLength(1));
    expect(screen.getByText('公開條目頁')).toBeTruthy();
    await clickFirstMaskAndExpectLogin();
  });

  it('Concepts：攤平後的資料（無 revisions／gate）可直接閱讀', async () => {
    window.history.replaceState(
      null,
      '',
      '/concepts?page=server%2Frecords%2Fopen'
    );
    mockApi({
      '/content/concepts/tree': [
        node('concepts', 'homepage', {
          children: [node('concepts/server/records', 'stack')],
        }),
      ],
      '/content/concepts/server/records/open': node(
        'concepts/server/records/open',
        'page',
        {
          title: '公開條目頁',
          slug: 'server/records/open',
          metadata: { stack_style: 'dossier' },
          ...({
            content: [
              {
                id: 'b1',
                type: 'dossier',
                content: JSON.stringify({
                  variants: [
                    {
                      id: 'v',
                      label: '',
                      subcategories: [
                        {
                          label: '分類',
                          groups: [
                            {
                              label: '',
                              entries: [{ name: '攤平條目' }],
                            },
                          ],
                        },
                      ],
                    },
                  ],
                }),
              },
            ],
          } as Record<string, unknown>),
        }
      ),
    });
    render(<ConceptsReader />);
    await waitFor(() =>
      expect(screen.getAllByText('攤平條目').length).toBeGreaterThan(0)
    );
    expect(masks()).toHaveLength(0);
  });
});

/**
 * 同一份樣本由 content-api 的測試對實際回應斷言：Worker 改了形狀，那邊先紅；
 * 更新樣本後，這裡驗前台仍讀得懂。
 */
describe('訪客視圖：吃 Worker 的契約樣本', () => {
  const serve = (routes: Record<string, unknown>) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const url = String(input);
        const key = Object.keys(routes).find((k) => url.includes(k));
        return new Response(
          JSON.stringify(
            key ? routes[key] : { ok: true, viewer: 'guest', data: null }
          )
        );
      })
    );

  it('Storage：遮罩存根與公開條目', async () => {
    window.history.replaceState(null, '', '/storage?clearing=boxes');
    serve({ '/storage/tree': contract.storageTree });
    render(<StorageReader />);
    await waitFor(() => expect(masks()).toHaveLength(1));
    expect(screen.getByText('公開的紙箱')).toBeTruthy();
  });

  it('Echoes：歌曲的 spoilerLevel 與遮罩存根', async () => {
    window.history.replaceState(null, '', '/echoes?page=areas%2Fcat');
    serve({
      '/echoes/tree': contract.echoesTree,
      '/content/echoes/areas/cat': contract.echoesCategory,
    });
    render(<EchoesReader />);
    await waitFor(() => expect(masks()).toHaveLength(1));
    expect(screen.getByText('可以看的歌')).toBeTruthy();
    expect(screen.queryByText('劇透的歌名')).toBeNull();
  });

  it('Visuals：公開畫廊與遮罩畫廊', async () => {
    window.history.replaceState(null, '', '/visuals?subcat=profiles%2Fpeople');
    serve({ '/visuals/tree': contract.visualsTree });
    render(<VisualsReader />);
    await waitFor(() => expect(masks()).toHaveLength(1));
    expect(screen.getByText('公開畫廊')).toBeTruthy();
  });

  it('Concepts：樹上的存根與攤平後的條目', async () => {
    window.history.replaceState(
      null,
      '',
      '/concepts?page=server%2Frecords%2Fopen'
    );
    serve({
      '/concepts/tree': contract.conceptsTree,
      '/content/concepts/server/records/open': contract.conceptsPage,
    });
    render(<ConceptsReader />);
    await waitFor(() =>
      expect(screen.getAllByText('可見條目').length).toBeGreaterThan(0)
    );
    expect(screen.queryByText('藏住的條目')).toBeNull();
  });

  it('History：樹上的遮罩與公開段落', async () => {
    window.history.replaceState(null, '', '/history?page=c1%2Fa1%2Fopen');
    serve({
      '/content/history/tree': contract.historyTree,
      '/content/history/c1/a1/open': contract.historyPage,
    });
    render(<HistoryReader />);
    await waitFor(() => expect(screen.getByText('可讀的內文')).toBeTruthy());
    expect(masks().length).toBeGreaterThan(0);
  });

  it('login_required 的回應形狀', () => {
    expect(contract.loginRequired).toEqual({
      ok: false,
      error: 'login_required',
      viewer: 'guest',
    });
  });
});

it('多個遮罩的名稱彼此分得出來', () => {
  render(
    <>
      <LoginMask />
      <LoginMask />
    </>
  );
  const labels = masks().map((el) => el.getAttribute('aria-label'));
  expect(labels).toEqual([
    '需要登入才能閱讀的內容（第 1 項）',
    '需要登入才能閱讀的內容（第 2 項）',
  ]);
});

describe('訪客視圖：History', () => {
  const page = (id: string, title: string, pageType: string) =>
    node(id, pageType, { title, area: 'history' });
  const tree = [
    node('history/c1', 'chapter', {
      title: '第一章',
      children: [
        node('history/c1/a1', 'arc', {
          title: '第一卷',
          children: [
            page('history/c1/a1/open', '公開段落', 'section'),
            stub('masked-next', 'section'),
          ],
        }),
      ],
    }),
  ];
  const routes = {
    '/content/history/tree': tree,
    '/content/history/c1/a1/open': {
      ...page('history/c1/a1/open', '公開段落', 'section'),
      content: [{ id: 'b', type: 'rich_text', content: '<p>可讀的內文</p>' }],
    },
  };
  const onLogin = vi.fn();

  beforeEach(() => {
    onLogin.mockClear();
    window.addEventListener(LOGIN_REQUIRED_EVENT, onLogin);
  });
  afterEach(() => window.removeEventListener(LOGIN_REQUIRED_EVENT, onLogin));

  it('樹上呈現遮罩，「下一篇」指向需要登入', async () => {
    window.history.replaceState(null, '', '/history?page=c1%2Fa1%2Fopen');
    mockApi(routes);
    render(<HistoryReader />);
    await waitFor(() => expect(screen.getByText('可讀的內文')).toBeTruthy());
    expect(masks().length).toBeGreaterThan(0);
    const labels = masks().map((el) => el.getAttribute('aria-label'));
    expect(new Set(labels).size).toBe(labels.length);
    const next = screen.getByRole('button', { name: /需要登入(?!才能)/ });
    next.click();
    expect(onLogin).toHaveBeenCalledTimes(1);
  });

  it('深連結到不公開的頁面：開啟登入視窗', async () => {
    window.history.replaceState(null, '', '/history?page=c1%2Fa1%2Fsecret');
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input);
      return url.includes('/content/history/tree')
        ? new Response(
            JSON.stringify({ ok: true, viewer: 'guest', data: tree })
          )
        : new Response(
            JSON.stringify({
              ok: false,
              error: 'login_required',
              viewer: 'guest',
            }),
            { status: 403 }
          );
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<HistoryReader />);
    await waitFor(() => expect(onLogin).toHaveBeenCalled());
    expect(screen.queryByText('可讀的內文')).toBeNull();
  });
});

describe('遮罩不算進數量與序號', () => {
  const texts = (root: Element, selector: string) =>
    Array.from(root.querySelectorAll(selector), (el) =>
      (el.textContent ?? '').replace(/\s+/g, ' ').trim()
    );

  const song = (id: string) => node(id, 'song');
  const category = (id: string, children: Node[] = []) =>
    node(id, 'subcategory', { children });

  /** 掛上樣本樹；沒有遮罩時等同登入讀者看到的樹 */
  const echoesTree = (children: Node[]) => [
    node('echoes/plaza', 'page', {
      children: [node('echoes/areas', 'cluster', { children })],
    }),
  ];

  async function renderEchoesCluster(children: Node[]) {
    window.history.replaceState(null, '', '/echoes?cluster=areas');
    mockApi({ '/echoes/tree': echoesTree(children) });
    const { container } = render(<EchoesReader />);
    await waitFor(() =>
      expect(
        container.querySelector('.echoes-subcat-list')?.children.length
      ).toBeGreaterThan(0)
    );
    return container;
  }

  async function renderEchoesSongs(children: Node[]) {
    window.history.replaceState(null, '', '/echoes?page=areas%2Fcat');
    mockApi({
      '/echoes/tree': echoesTree([category('echoes/areas/cat', children)]),
      '/content/echoes/areas/cat': {
        ...category('echoes/areas/cat'),
        content: [],
      },
    });
    const { container } = render(<EchoesReader />);
    await waitFor(() =>
      expect(container.querySelector('.echoes-playlist')).toBeTruthy()
    );
    return container;
  }

  it('Echoes 集群頁：分類數、歌曲數與序號只算讀得到的', async () => {
    const container = await renderEchoesCluster([
      stub('masked-1', 'subcategory'),
      category('echoes/areas/a', [song('echoes/areas/a/s')]),
      stub('masked-2', 'subcategory', [song('echoes/areas/hidden/s')]),
      category('echoes/areas/b'),
    ]);
    // 遮罩容器本身不算分類，底下公開的歌曲讀得到所以照算
    expect(texts(container, '.echoes-cluster-subtitle')).toEqual([
      '2 categories · 2 echoes',
    ]);
    expect(texts(container, '.echoes-subcat-num')).toEqual(['01.', '02.']);
  });

  it('Echoes 集群頁：只有遮罩時是 0', async () => {
    const container = await renderEchoesCluster([
      stub('masked-1', 'subcategory'),
    ]);
    expect(texts(container, '.echoes-cluster-subtitle')).toEqual([
      '0 categories · 0 echoes',
    ]);
  });

  it('Echoes 歌單：歌曲數與序號跳過遮罩', async () => {
    const container = await renderEchoesSongs([
      stub('masked-1', 'song'),
      song('echoes/areas/cat/a'),
      stub('masked-2', 'song'),
      song('echoes/areas/cat/b'),
    ]);
    expect(texts(container, '.echoes-playlist-header')).toEqual(['♪ 2 echoes']);
    expect(texts(container, '.echoes-playlist-num')).toEqual(['01', '02']);
    expect(masks()).toHaveLength(2);
  });

  it('Echoes 歌單：只有遮罩時是 0', async () => {
    const container = await renderEchoesSongs([stub('masked-1', 'song')]);
    expect(texts(container, '.echoes-playlist-header')).toEqual(['♪ 0 echoes']);
    expect(texts(container, '.echoes-playlist-num')).toEqual([]);
  });

  it('Echoes：沒有遮罩的樹照原樣計數與編號', async () => {
    window.localStorage.removeItem(RESTRICTION_STORAGE_KEY);
    const cluster = await renderEchoesCluster([
      category('echoes/areas/a', [song('echoes/areas/a/s')]),
      category('echoes/areas/b', [song('echoes/areas/b/s')]),
    ]);
    expect(texts(cluster, '.echoes-cluster-subtitle')).toEqual([
      '2 categories · 2 echoes',
    ]);
    expect(texts(cluster, '.echoes-subcat-num')).toEqual(['01.', '02.']);
    cleanup();
    const list = await renderEchoesSongs([
      song('echoes/areas/cat/a'),
      song('echoes/areas/cat/b'),
    ]);
    expect(texts(list, '.echoes-playlist-header')).toEqual(['♪ 2 echoes']);
    expect(texts(list, '.echoes-playlist-num')).toEqual(['01', '02']);
  });

  const stuff = (id: string, sortOrder: number) =>
    node(id, 'stuff', { sortOrder });
  const maskedStuff = (id: string, sortOrder: number) => ({
    ...stub(id, 'stuff'),
    sortOrder,
  });
  const storageTree = (slug: string, children: Node[]) => [
    node('storage/homepage', 'homepage', {
      children: [node(`storage/${slug}`, 'clearing', { children })],
    }),
  ];

  async function renderClearing(slug: string, children: Node[]) {
    window.history.replaceState(null, '', `/storage?clearing=${slug}`);
    mockApi({ '/storage/tree': storageTree(slug, children) });
    const { container } = render(<StorageReader />);
    await waitFor(() =>
      expect(
        container.querySelector(
          '.sto-crate-card, .sto-folder-card, .uep-login-mask'
        )
      ).toBeTruthy()
    );
    return container;
  }

  async function renderRoomMap(children: Node[]) {
    window.history.replaceState(null, '', '/storage');
    mockApi({
      '/storage/tree': storageTree('boxes', children),
      '/content/storage/homepage': {
        content: [
          {
            id: 'map',
            type: 'storage-room-map',
            content: JSON.stringify({
              areas: [{ slug: 'boxes', name: '箱子', icon: '◰' }],
            }),
          },
        ],
      },
    });
    const { container } = render(<StorageReader />);
    await waitFor(() =>
      expect(container.querySelector('.sto-room-node-count')).toBeTruthy()
    );
    return container;
  }

  const entriesTotal = (container: HTMLElement) =>
    /\d+\/\d+ entries/.exec(container.textContent ?? '')?.[0];

  const mixed = () => [
    maskedStuff('masked-1', 0),
    stuff('storage/x/a', 1),
    maskedStuff('masked-2', 2),
    stuff('storage/x/b', 3),
  ];

  it('Storage 房間圖：數量只算讀得到的', async () => {
    const container = await renderRoomMap(mixed());
    expect(texts(container, '.sto-room-node-count')).toEqual(['2/2']);
  });

  it('Storage 房間圖：只有遮罩時是 0/0', async () => {
    const container = await renderRoomMap([maskedStuff('masked-1', 0)]);
    expect(texts(container, '.sto-room-node-count')).toEqual(['0/0']);
  });

  it('Storage 紙箱：總數與 EP 序號跳過遮罩', async () => {
    const container = await renderClearing('boxes', mixed());
    expect(entriesTotal(container)).toBe('2/2 entries');
    expect(texts(container, '.sto-crate-label')).toEqual([
      'EP · 01',
      'EP · 02',
    ]);
    expect(masks()).toHaveLength(2);
  });

  it('Storage 字條：FILE 與 # 序號跳過遮罩', async () => {
    const container = await renderClearing('extras', mixed());
    expect(entriesTotal(container)).toBe('2/2 entries');
    expect(texts(container, '.sto-folder-tab-label')).toEqual([
      'FILE 01',
      'FILE 02',
    ]);
    expect(texts(container, '.sto-folder-num')).toEqual(['#01', '#02']);
  });

  it('Storage：只有遮罩時總數是 0', async () => {
    const container = await renderClearing('boxes', [
      maskedStuff('masked-1', 0),
    ]);
    expect(entriesTotal(container)).toBe('0/0 entries');
    expect(texts(container, '.sto-crate-label')).toEqual([]);
  });

  it('Storage：沒有遮罩的樹照原樣計數與編號', async () => {
    window.localStorage.removeItem(RESTRICTION_STORAGE_KEY);
    const container = await renderClearing('extras', [
      stuff('storage/x/a', 0),
      stuff('storage/x/b', 1),
    ]);
    expect(entriesTotal(container)).toBe('2/2 entries');
    expect(texts(container, '.sto-folder-num')).toEqual(['#01', '#02']);
    cleanup();
    const map = await renderRoomMap([
      stuff('storage/boxes/a', 0),
      stuff('storage/boxes/b', 1),
    ]);
    expect(texts(map, '.sto-room-node-count')).toEqual(['2/2']);
  });

  it('Storage：靜態封存的條目仍佔序號', async () => {
    const container = await renderClearing('boxes', [
      stuff('storage/x/a', 0),
      maskedStuff('masked-1', 1),
      { ...stuff('storage/x/b', 2), metadata: { locked: true } },
      stuff('storage/x/c', 3),
    ]);
    expect(entriesTotal(container)).toBe('2/3 entries');
    expect(texts(container, '.sto-crate-label')).toEqual([
      'EP · 01',
      'EP · 03',
    ]);
  });

  const gallery = (id: string, group?: string) =>
    node(id, 'gallery', { metadata: group ? { group } : {} });
  const visualsTree = (subcats: Node[]) => [
    node('visuals/profiles', 'division', { children: subcats }),
  ];

  async function renderDivision(subcats: Node[]) {
    window.history.replaceState(null, '', '/visuals?division=profiles');
    mockApi({ '/visuals/tree': visualsTree(subcats) });
    const { container } = render(<VisualsReader />);
    await waitFor(() =>
      expect(
        container.querySelector('.visuals-division-stats')?.textContent
      ).toBeTruthy()
    );
    await waitFor(() => expect(screen.queryByText('尚無子分類')).toBeNull());
    return container;
  }

  async function renderGalleries(galleries: Node[], query = '') {
    window.history.replaceState(
      null,
      '',
      `/visuals?subcat=profiles%2Fpeople${query}`
    );
    mockApi({
      '/visuals/tree': visualsTree([
        node('visuals/profiles/people', 'subcategory', {
          children: galleries,
        }),
      ]),
    });
    const { container } = render(<VisualsReader />);
    await waitFor(() =>
      expect(container.querySelector('.visuals-subcat-meta')).toBeTruthy()
    );
    return container;
  }

  it('Visuals 分館：子分類數不含遮罩', async () => {
    const container = await renderDivision([
      node('visuals/profiles/people', 'subcategory'),
      stub('masked-1', 'subcategory'),
    ]);
    expect(texts(container, '.visuals-division-stats')).toEqual([
      '1 subcategories',
    ]);
  });

  it('Visuals 子分類：畫廊數、分組數與頁碼不含遮罩', async () => {
    const container = await renderGalleries([
      gallery('visuals/profiles/people/a', '甲'),
      stub('masked-1', 'gallery'),
    ]);
    expect(texts(container, '.visuals-subcat-meta')).toEqual([
      '1 galleries · 1 groups',
    ]);
    expect(texts(container, '.visuals-viewer-group-counter')).toEqual([
      '1 / 1',
    ]);
  });

  it('Visuals 子分類：只有遮罩時是 0 且沒有頁碼', async () => {
    const container = await renderGalleries([stub('masked-1', 'gallery')]);
    expect(texts(container, '.visuals-subcat-meta')).toEqual([
      '0 galleries · 0 groups',
    ]);
    expect(texts(container, '.visuals-viewer-group-counter')).toEqual(['—']);
    expect(masks()).toHaveLength(1);
  });

  it('Visuals：沒有遮罩的樹照原樣計數', async () => {
    window.localStorage.removeItem(RESTRICTION_STORAGE_KEY);
    const division = await renderDivision([
      node('visuals/profiles/people', 'subcategory'),
      node('visuals/profiles/places', 'subcategory'),
    ]);
    expect(texts(division, '.visuals-division-stats')).toEqual([
      '2 subcategories',
    ]);
    cleanup();
    const subcat = await renderGalleries([
      gallery('visuals/profiles/people/a', '甲'),
      gallery('visuals/profiles/people/b', '乙'),
    ]);
    expect(texts(subcat, '.visuals-subcat-meta')).toEqual([
      '2 galleries · 2 groups',
    ]);
    expect(texts(subcat, '.visuals-viewer-group-counter')).toEqual(['1 / 2']);
  });

  const conceptType = (id: string) => node(id, 'type');

  async function renderConceptsStack(children: Node[]) {
    window.history.replaceState(null, '', '/concepts?stack=server%2Frecords');
    mockApi({
      '/concepts/tree': [
        node('concepts/homepage', 'homepage', {
          children: [node('concepts/server/records', 'stack', { children })],
        }),
      ],
    });
    const { container } = render(<ConceptsReader />);
    await waitFor(() =>
      expect(
        container.querySelector('.conc-dir-row, .uep-login-mask')
      ).toBeTruthy()
    );
    return container;
  }

  const conceptCounts = (container: HTMLElement) => [
    ...texts(container, '.conc-stack-sync-badge'),
    ...texts(container, '.conc-dir-bar span:last-child'),
  ];

  it('Concepts 目錄：數量與序號跳過遮罩', async () => {
    const container = await renderConceptsStack([
      stub('masked-1', 'type'),
      conceptType('concepts/server/records/a'),
      stub('masked-2', 'type'),
      conceptType('concepts/server/records/b'),
    ]);
    expect(conceptCounts(container)).toEqual([
      '2 types · sync ok',
      '2 entries',
    ]);
    expect(texts(container, '.conc-dir-num')).toEqual(['01', '02']);
    expect(masks()).toHaveLength(2);
  });

  it('Concepts 目錄：只有遮罩時是 0', async () => {
    const container = await renderConceptsStack([stub('masked-1', 'type')]);
    expect(conceptCounts(container)).toEqual([
      '0 types · sync ok',
      '0 entries',
    ]);
    expect(texts(container, '.conc-dir-num')).toEqual([]);
  });

  it('Concepts：沒有遮罩的樹照原樣計數與編號', async () => {
    window.localStorage.removeItem(RESTRICTION_STORAGE_KEY);
    const container = await renderConceptsStack([
      conceptType('concepts/server/records/a'),
      conceptType('concepts/server/records/b'),
    ]);
    expect(conceptCounts(container)).toEqual([
      '2 types · sync ok',
      '2 entries',
    ]);
    expect(texts(container, '.conc-dir-num')).toEqual(['01', '02']);
  });

  it('Concepts：靜態封存的列仍佔序號', async () => {
    const container = await renderConceptsStack([
      conceptType('concepts/server/records/a'),
      stub('masked-1', 'type'),
      {
        ...conceptType('concepts/server/records/b'),
        metadata: { locked: true },
      },
    ]);
    expect(texts(container, '.conc-dir-num')).toEqual(['01', '02']);
  });
});
