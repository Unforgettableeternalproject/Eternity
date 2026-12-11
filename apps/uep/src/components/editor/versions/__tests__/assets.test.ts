import { describe, it, expect } from 'vitest';

import {
  assetTypeOfKey,
  buildAssetRemap,
  buildMissingMap,
  groupMissingAssets,
} from '../assetStatus';
import {
  assetKeyFromUrl,
  describeHtmlAssetKey,
  extractHtmlAssets,
} from '../diffEngine/htmlAssets';
import { sanitizeHtml } from '../diffEngine/sanitize';
import { getVersionAdapter } from '../versionAdapterRegistry';
import type { AssetRefStatus, PageSnapshot } from '../types';

const HTML =
  '<p>前</p><img src="/api/assets/images/a%20b.png"><p>中</p>' +
  '<div data-role="audio-player" data-src="/api/assets/audio/song.mp3" data-label="歌"></div>' +
  '<img src="/api/assets/images/c.png"><audio src="/api/assets/audio/clip.mp3"></audio>';

const snapshot: PageSnapshot = {
  title: 't',
  content: [{ id: 'content', type: 'rich_text', content: HTML }],
  metadata: {},
  pageType: 'section',
  parentId: null,
  depth: 1,
};

describe('HTML 素材抽取', () => {
  it('assetKeyFromUrl 處理 URL／裸 key／編碼', () => {
    expect(assetKeyFromUrl('/api/assets/images/a%20b.png')).toBe(
      'images/a b.png'
    );
    expect(
      assetKeyFromUrl('https://x.example/api/assets/audio/z.mp3?v=1')
    ).toBe('audio/z.mp3');
    expect(assetKeyFromUrl('images/raw.png')).toBe('images/raw.png');
    expect(assetKeyFromUrl('https://other.example/pic.png')).toBeNull();
  });

  it('依文件順序列出 img／inline-audio／audio', () => {
    const refs = extractHtmlAssets(HTML);
    expect(refs.map((r) => [r.kind, r.ordinal, r.key])).toEqual([
      ['image', 1, 'images/a b.png'],
      ['inline-audio', 1, 'audio/song.mp3'],
      ['image', 2, 'images/c.png'],
      ['audio', 1, 'audio/clip.mp3'],
    ]);
  });

  it('describeAssetRef：第 N 張圖片／內嵌音訊', () => {
    const adapter = getVersionAdapter('default');
    expect(
      adapter.describeAssetRef('content[0].content', snapshot, 'images/c.png')
    ).toBe('第 2 張圖片');
    expect(
      adapter.describeAssetRef('content[0].content', snapshot, 'audio/song.mp3')
    ).toBe('內嵌音訊');
    expect(describeHtmlAssetKey(HTML, 'images/nope.png')).toBe(
      'images/nope.png'
    );
    expect(adapter.describeAssetRef('metadata.images[2].file', snapshot)).toBe(
      '第 3 張圖片'
    );
  });
});

describe('素材遺失', () => {
  const assets: AssetRefStatus[] = [
    {
      key: 'images/c.png',
      path: 'content[0].content',
      exists: false,
      deletedAt: '2026-11-02T08:00:00Z',
    },
    {
      key: 'audio/song.mp3',
      path: 'content[0].content',
      exists: false,
      deletedAt: null,
    },
    { key: 'images/a b.png', path: 'content[0].content', exists: true },
  ];

  it('渲染舊版：img 與內嵌音訊位置顯示徽章、原 key、刪除日期', () => {
    const out = sanitizeHtml(HTML, { missing: buildMissingMap(assets) });
    expect(out).toContain('圖片素材已失去');
    expect(out).toContain('內嵌音訊素材已失去');
    expect(out).toContain('images/c.png');
    expect(out).toContain('2026-11-02');
    expect(out).toContain('src="/api/assets/images/a%20b.png"');
  });

  it('遺失清單：人話描述與素材類型', () => {
    const groups = groupMissingAssets(
      assets,
      snapshot,
      getVersionAdapter('default')
    );
    expect(groups.map((g) => [g.key, g.type, g.description])).toEqual([
      ['images/c.png', 'image', '第 2 張圖片'],
      ['audio/song.mp3', 'audio', '內嵌音訊'],
    ]);
    expect(assetTypeOfKey('files/x.pdf')).toBe('file');
  });

  it('assetRemap：只含已選且不同的項目；合成快照流程', () => {
    expect(
      buildAssetRemap({
        'images/c.png': 'images/new.png',
        'audio/song.mp3': null,
        'images/same.png': 'images/same.png',
      })
    ).toEqual({ 'images/c.png': 'images/new.png' });
  });
});

import { SOURCE_LABELS, sourceLabel } from '../VersionList';

describe('版本來源顯示', () => {
  it('涵蓋後端 VersionSource 所有值，未知值原樣顯示', () => {
    expect(Object.keys(SOURCE_LABELS).sort()).toEqual(
      [
        'baseline',
        'editor',
        'flag-rename',
        'manual',
        'patch',
        'pre-restore',
        'restore',
        'sync',
      ].sort()
    );
    expect(sourceLabel('pre-restore')).toBe('復原前自動保存');
    expect(sourceLabel('future-source')).toBe('future-source');
  });
});
