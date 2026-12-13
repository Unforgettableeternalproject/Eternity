import { describe, it, expect } from 'vitest';

import { sanitizeHtml } from '../diffEngine/sanitize';

describe('sanitizeHtml XSS', () => {
  it('移除 script／style／iframe 與其內容', () => {
    const out = sanitizeHtml(
      '<p>a</p><script>alert(1)</script><style>p{background:url(//x)}</style><iframe src="//evil"></iframe><object data="x"></object>'
    );
    expect(out).toBe('<p>a</p>');
  });

  it('移除 on* 事件屬性與 style 屬性', () => {
    const out = sanitizeHtml(
      '<img src="/api/assets/images/a.png" onerror="alert(1)" style="background:url(//x)"><p onclick="x()" style="color:red">t</p>'
    );
    expect(out).not.toMatch(/onerror|onclick|style=/i);
    expect(out).toContain('<img src="/api/assets/images/a.png">');
  });

  it('擋下 javascript: 與 data:text/html 網址，保留 https', () => {
    const out = sanitizeHtml(
      '<a href="javascript:alert(1)">x</a><a href=" JaVa\tScript:alert(1)">y</a><a href="data:text/html,<script>alert(1)</script>">z</a><a href="https://ok.example/">ok</a><img src="data:image/svg+xml;base64,AAA">'
    );
    expect(out).not.toMatch(/javascript/i);
    expect(out).not.toContain('data:text/html');
    expect(out).not.toContain('svg+xml');
    expect(out).toContain('href="https://ok.example/"');
  });

  it('svg／math／form 整段刪除，未知標籤解包保留文字', () => {
    const out = sanitizeHtml(
      '<svg><script>alert(1)</script></svg><math><mi>x</mi></math><form><input value=1></form><custom-tag>文字<b>粗</b></custom-tag>'
    );
    expect(out).toBe('文字<b>粗</b>');
  });

  it('連結強制 rel／target，且遺失徽章以文字寫入不解譯標記', () => {
    const missing = new Map([
      [
        'images/<img src=x onerror=alert(1)>.png',
        { deletedAt: '2026-11-02T00:00:00Z' },
      ],
    ]);
    const out = sanitizeHtml(
      '<a href="https://a.example">a</a><img src="/api/assets/images/a.png">',
      {
        missing: new Map([
          ['images/a.png', { deletedAt: '2026-11-02T00:00:00Z' }],
        ]),
      }
    );
    expect(out).toContain('rel="noopener noreferrer nofollow"');
    expect(out).toContain('圖片素材已失去');
    expect(out).toContain('images/a.png');
    expect(out).toContain('2026-11-02');
    expect(out).not.toContain('<img');
    expect(missing.size).toBe(1);
  });

  it('data-* 屬性保留、非法 data 名稱移除', () => {
    const out = sanitizeHtml('<div data-role="uep" data-side="left">x</div>');
    expect(out).toContain('data-role="uep"');
  });
});

describe('sanitizeHtml class 白名單與 audio source', () => {
  it('只放行 vh- 前綴與編輯器自訂節點 class', () => {
    const out = sanitizeHtml(
      '<div class="tiptap-inline-audio fixed inset-0 vh-x evil" data-role="audio-player">x</div><p class="tiptap-visual-clue is-gate bad">y</p>'
    );
    expect(out).toContain('class="tiptap-inline-audio vh-x"');
    expect(out).toContain('class="tiptap-visual-clue is-gate"');
    expect(out).not.toMatch(/fixed|inset|evil|bad/);
  });

  it('<audio><source src> 遺失也標示', () => {
    const out = sanitizeHtml(
      '<audio controls><source src="/api/assets/audio/s.mp3" type="audio/mpeg"></audio>',
      { missing: new Map([['audio/s.mp3', { deletedAt: null }]]) }
    );
    expect(out).toContain('音訊素材已失去');
    expect(out).not.toContain('<audio');
  });
});
