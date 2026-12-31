/* global AbortController */
import { Editor } from '@tiptap/core';
import { unzipSync, strFromU8 } from 'fflate';
import { describe, expect, it, vi } from 'vitest';

import {
  assignZipFilenames,
  buildExportTree,
  buildExportZip,
  buildZipFilename,
  collectExportable,
  exportStoredPage,
  runBatchExport,
  toggleSelection,
} from '../batchExport';
import { buildEditorExtensions } from '../editorExtensions';
import { htmlToMarkdown } from '../editorHelpers';
import { EntitySuggest } from '../EntitySuggestExtension';
import { buildExportFilename, buildMarkdownExport } from '../exportMarkdown';
import { resolveEditorSourceHtml } from '../pageContent';
import { UEP_CUE_ATTR, UEP_REF_ATTR } from '../../../embed/marks';
import {
  ECHO_SPOT_ROLE,
  PROGRESS_MARKER_ROLE,
  VISUAL_CLUE_END_ROLE,
  VISUAL_CLUE_GATE_ROLE,
  VISUAL_CLUE_START_ROLE,
} from '../../../progress/markers';

const rich = (content: string) => [
  { id: 'content', type: 'rich_text', content },
];

const pageResponse = (data: unknown, status = 200) =>
  new Response(JSON.stringify({ ok: status === 200, data }), { status });

describe('buildMarkdownExport', () => {
  it('front matter 只跳脫 title 與 description 的雙引號', () => {
    const { filename, content } = buildMarkdownExport({
      html: '<p>內文</p>',
      title: '他說"好"',
      slug: 'arc.01/sect.02',
      area: 'history',
      pageType: 'section',
      icon: 'book',
      description: '"引言"',
      exportedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(filename).toBe('arc.01_sect.02.md');
    expect(content).toBe(
      [
        '---',
        'title: "他說\\"好\\""',
        'slug: "arc.01/sect.02"',
        'area: "history"',
        'pageType: "section"',
        'icon: "book"',
        'description: "\\"引言\\""',
        'exportedAt: "2026-01-01T00:00:00.000Z"',
        '---',
        '內文\n',
      ].join('\n')
    );
  });

  it('省略空的 icon／description，空 slug 用 page.md', () => {
    const { content } = buildMarkdownExport({
      html: '',
      title: '',
      slug: 'a',
      area: 'history',
      pageType: 'section',
    });
    expect(content).not.toContain('icon:');
    expect(content).not.toContain('description:');
    expect(buildExportFilename('')).toBe('page.md');
  });
});

/** 模擬單頁匯出：掛載在 DOM 上的編輯器 getHTML() */
function exportViaMountedEditor(blocks: unknown[], modeId: string) {
  const element = document.createElement('div');
  document.body.appendChild(element);
  const editor = new Editor({
    element,
    extensions: buildEditorExtensions([
      EntitySuggest.configure({ fetchEntries: async () => [] }),
    ]),
    content: resolveEditorSourceHtml(blocks as any[], modeId),
  });
  // 觸發 transaction，讓 appendTransaction 類的正規化發生
  editor.commands.focus('end');
  editor.commands.setTextSelection(1);
  const html = editor.getHTML();
  editor.destroy();
  element.remove();
  return html;
}

describe('批次匯出與單頁匯出一致', () => {
  const cases: [string, unknown[]][] = [
    [
      '未正規化的 HTML',
      rich(
        '<h4>小標</h4>\n  <div><p>包在  div\n裡</p></div>\n<p><b>粗</b><i>斜</i> <font>字</font></p><section>區段</section>尾端'
      ),
    ],
    [
      '清單、引用、程式碼、連結、圖片、表格',
      rich(
        '<ul><li>甲<ul><li>乙</li></ul></li></ul><ol><li><p>一</p></li></ol><blockquote>引</blockquote><pre><code>a &lt; b</code></pre><p><a href="@page:history/x">連結</a></p><img src="/api/assets/a.png" alt="圖"><table><tr><th>欄</th></tr><tr><td>值</td></tr></table><hr>'
      ),
    ],
    [
      '自訂節點與標記',
      rich(
        '<div data-role="uep" data-side="right"><p>對話</p></div><div data-role="audio-player" data-src="/a.mp3" data-label="曲"></div><p><span data-uep-entity="term" data-ref="x">詞</span></p>'
      ),
    ],
    [
      '進度標記、回聲點、視覺線索、cue、換行與樣式',
      rich(
        [
          `<div data-role="${PROGRESS_MARKER_ROLE}" data-label="標"></div>`,
          `<div data-role="${ECHO_SPOT_ROLE}" data-spot-id="s1" data-song-id="m1"></div>`,
          `<div data-role="${VISUAL_CLUE_START_ROLE}" data-clue-id="c1" data-target-key="k"></div>`,
          '<p>前<br>後</p>',
          `<div data-role="${VISUAL_CLUE_GATE_ROLE}" data-clue-id="c1"></div>`,
          `<div data-role="${VISUAL_CLUE_END_ROLE}" data-clue-id="c1"></div>`,
          `<p style="text-align: center"><span style="color: #ff0000">紅</span><mark>亮</mark><span ${UEP_CUE_ATTR}="song" ${UEP_REF_ATTR}="y">曲</span></p>`,
        ].join('')
      ),
    ],
    [
      '舊版多區塊',
      [
        { id: '1', type: 'heading', content: '標題', attrs: { level: 2 } },
        { id: '2', type: 'paragraph', content: '段落' },
        { id: '3', type: 'divider', content: '' },
      ],
    ],
    ['空內容', rich('')],
  ];

  it.each(cases)('%s', async (_name, blocks) => {
    const meta = { icon: 'book', description: '說明' };
    const batch = await exportStoredPage(
      '',
      'history',
      'arc.01/sect.01',
      undefined,
      vi.fn(async () =>
        pageResponse({
          title: '標題',
          pageType: 'section',
          content: blocks,
          metadata: meta,
        })
      )
    );
    const single = buildMarkdownExport({
      html: exportViaMountedEditor(blocks, 'default'),
      title: '標題',
      slug: 'arc.01/sect.01',
      area: 'history',
      pageType: 'section',
      ...meta,
    }).content;
    const strip = (s: string) => s.replace(/exportedAt: ".*"/, '');
    expect(strip(batch)).toBe(strip(single));
  });

  it('fixture 的自訂節點與標記確實被 schema 解析', () => {
    for (const [, blocks] of cases.filter(([name]) => name.includes('標'))) {
      const html = exportViaMountedEditor(blocks, 'default');
      expect(html).toContain(`${UEP_REF_ATTR}=`);
    }
    const html = exportViaMountedEditor(cases[3][1], 'default');
    expect(html).toContain('tiptap-progress-marker');
    expect(html).toContain('data-spot-id="s1"');
    expect(html).toContain(`data-role="${VISUAL_CLUE_END_ROLE}"`);
    expect(html).toContain(`${UEP_CUE_ATTR}="song"`);
  });

  it('儲存內容未經正規化時，直接轉換的結果會不同', () => {
    const raw = resolveEditorSourceHtml(cases[0][1] as any[], 'default');
    expect(htmlToMarkdown(raw)).not.toBe(
      htmlToMarkdown(exportViaMountedEditor(cases[0][1], 'default'))
    );
  });

  it('concepts.type 只匯出引言區塊', async () => {
    const md = await exportStoredPage(
      '',
      'concepts',
      'a/b',
      undefined,
      async () =>
        pageResponse({
          title: 't',
          pageType: 'type',
          content: [
            { id: 'intro', type: 'rich_text', content: '<p>引言</p>' },
            { id: 'data', type: 'dossier', content: '{"x":1}' },
          ],
        })
    );
    expect(md.endsWith('---\n引言\n')).toBe(true);
  });
});

describe('exportStoredPage 失敗情境', () => {
  const run = (res: Response) =>
    exportStoredPage('', 'history', 'x', undefined, async () => res);

  it('HTTP 錯誤、非 JSON、存根、內容缺失都拋錯', async () => {
    await expect(
      run(new Response('{"ok":false,"error":"Not found"}', { status: 404 }))
    ).rejects.toThrow('Not found');
    await expect(run(new Response('<html>', { status: 502 }))).rejects.toThrow(
      'HTTP 502'
    );
    await expect(
      run(pageResponse({ content: [], metadata: { redacted: true } }))
    ).rejects.toThrow('重新登入');
    await expect(run(pageResponse({ title: 't' }))).rejects.toThrow('格式不符');
  });
});

describe('勾選樹', () => {
  const node = (id: string, pageType: string, children: any[] = []) => ({
    id,
    title: id,
    slug: id,
    pageType,
    children,
  });
  const tree = buildExportTree('storage', [
    node('storage/zone-page', 'page', [
      node('storage/boxes', 'clearing', [node('storage/boxes/talk', 'stuff')]),
      node('storage/extras', 'clearing', [node('storage/extras/a', 'stuff')]),
    ]),
  ]);
  const [boxes, extras] = tree;

  it('略過 page 節點、依 slug 判斷不支援的頁型', () => {
    expect(tree.map((n) => n.id)).toEqual(['storage/boxes', 'storage/extras']);
    expect(boxes.children[0].pageSlug).toBe('boxes/talk');
    expect(boxes.children[0].disabledReason).toContain('dialogue mode');
    expect(extras.children[0].disabledReason).toBeNull();
  });

  it('隱藏型別不列出', () => {
    expect(buildExportTree('echoes', [node('echoes/s', 'song')])).toHaveLength(
      0
    );
  });

  it('勾父頁連動後代、略過不可匯出；取消子頁不影響父頁', () => {
    const all = toggleSelection(new Set(), extras, true);
    expect([...all]).toEqual(['storage/extras', 'storage/extras/a']);
    const partial = toggleSelection(all, extras.children[0], false);
    expect([...partial]).toEqual(['storage/extras']);
    expect([...toggleSelection(new Set(), boxes, true)]).toEqual([
      'storage/boxes',
    ]);
    expect(toggleSelection(all, extras, false).size).toBe(0);
    expect(collectExportable(tree)).toHaveLength(3);
  });
});

describe('runBatchExport', () => {
  const pages = Array.from({ length: 10 }, (_, i) => ({
    title: `T${i}`,
    pageSlug: `p${i}`,
  }));

  it('限制並行數、保留順序並彙整失敗', async () => {
    let active = 0;
    let peak = 0;
    const progress: number[] = [];
    const { files, failures } = await runBatchExport(
      pages,
      async (slug) => {
        peak = Math.max(peak, ++active);
        await new Promise((r) => setTimeout(r, slug === 'p0' ? 20 : 1));
        active--;
        if (slug === 'p3') throw new Error('壞了');
        return slug;
      },
      (done) => progress.push(done),
      undefined,
      3
    );
    expect(peak).toBe(3);
    expect(progress.at(-1)).toBe(10);
    expect(files.map((f) => f.content)).toEqual(
      pages.map((p) => p.pageSlug).filter((s) => s !== 'p3')
    );
    expect(failures).toEqual([{ title: 'T3', pageSlug: 'p3', reason: '壞了' }]);
  });

  it('中止後不再抓下一頁', async () => {
    const abort = new AbortController();
    const exportPage = vi.fn(async () => {
      abort.abort();
      return '';
    });
    await runBatchExport(pages, exportPage, undefined, abort.signal, 1);
    expect(exportPage).toHaveBeenCalledTimes(1);
  });
});

describe('zip', () => {
  it('撞名加序號（含大小寫差異與既有序號）', () => {
    expect(assignZipFilenames(['a/b', 'a_b', 'A_B', 'a_b_2'])).toEqual([
      'a_b.md',
      'a_b_2.md',
      'A_B_3.md',
      'a_b_2_2.md',
    ]);
  });

  it('中文檔名與內容可還原', async () => {
    const zip = await buildExportZip([
      { filename: '章節_一.md', content: '內容' },
    ]);
    const files = unzipSync(zip);
    expect(strFromU8(files['章節_一.md'])).toBe('內容');
  });

  it('檔名含 area 與本地日期時間', () => {
    expect(buildZipFilename('history', new Date(2026, 0, 2, 3, 4, 5))).toBe(
      'history_20260102-030405.zip'
    );
  });
});

describe('匯出輸出不含 media token', () => {
  const content = [
    {
      id: 'b1',
      type: 'rich_text',
      content:
        '<p><img src="/api/assets/images/a.png?mt=123.sig"></p>' +
        '<p><a href="/api/assets/files/b.pdf?v=1&mt=123.sig">附件</a></p>' +
        '<p><a href="https://elsewhere.test/?mt=8">外站</a></p>',
    },
  ];
  const fetchPage = async () =>
    pageResponse({ title: 't', pageType: 'section', content, metadata: {} });
  const check = (markdown: string) => {
    expect(markdown).toContain('/api/assets/images/a.png');
    expect(markdown).not.toContain('123.sig');
    expect(markdown).toContain('https://elsewhere.test/?mt=8');
  };

  it('單頁', async () => {
    check(await exportStoredPage('', 'history', 'a', undefined, fetchPage));
  });

  it('批次', async () => {
    const { files, failures } = await runBatchExport(
      [
        { title: 'a', pageSlug: 'a' },
        { title: 'b', pageSlug: 'b' },
      ],
      (slug) => exportStoredPage('', 'history', slug, undefined, fetchPage)
    );
    expect(failures).toEqual([]);
    expect(files).toHaveLength(2);
    files.forEach((file) => check(file.content));
  });

  it('讀到訪客視圖時不產出檔案', async () => {
    const guest = async () =>
      new Response(
        JSON.stringify({ ok: true, viewer: 'guest', data: { content } })
      );
    await expect(
      exportStoredPage('', 'history', 'a', undefined, guest)
    ).rejects.toThrow('訪客視圖');
  });
});
