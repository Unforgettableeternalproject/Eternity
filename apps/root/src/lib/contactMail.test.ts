import { describe, expect, it } from 'vitest';

import {
  escapeHtml,
  messagePlainText,
  sanitizeMessageHtml,
} from './contactMail';

describe('escapeHtml', () => {
  it('跳脫會被當成標記或屬性邊界的字元', () => {
    expect(escapeHtml(`<a href="x">&'</a>`)).toBe(
      '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;'
    );
  });
});

describe('sanitizeMessageHtml', () => {
  it('保留排版標籤並丟掉屬性', () => {
    expect(
      sanitizeMessageHtml(
        '<p style="color:red" onclick="x()">你好<strong class="a">世界</strong></p><ul><li>一</li></ul>'
      )
    ).toBe('<p>你好<strong>世界</strong></p><ul><li>一</li></ul>');
  });

  it('移除不在清單內的標籤，文字保留', () => {
    expect(
      sanitizeMessageHtml(
        '<p>前<script>alert(1)</script>後</p><img src=x onerror=alert(1)><iframe src="https://example.com"></iframe>'
      )
    ).toBe('<p>前alert(1)後</p>');
  });

  it('連結只留安全的位址，並重寫屬性', () => {
    expect(
      sanitizeMessageHtml(
        '<a target="_blank" href="https://example.com/a?b=1&amp;c=2" onclick="x()">連結</a>'
      )
    ).toBe(
      '<a href="https://example.com/a?b=1&amp;c=2" rel="noopener noreferrer nofollow">連結</a> (https://example.com/a?b=1&amp;c=2)'
    );
    expect(
      sanitizeMessageHtml('<a href="mailto:someone@example.com">信</a>')
    ).toBe(
      '<a href="mailto:someone@example.com" rel="noopener noreferrer nofollow">信</a> (mailto:someone@example.com)'
    );
  });

  it.each([
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    'data:text/html,<b>x</b>',
    '//example.com',
    ' https://example.com',
    'https://example.com/"onmouseover="x',
  ])('不安全的連結位址 %s 整個標籤移除', (href) => {
    const out = sanitizeMessageHtml(`<p><a href='${href}'>字</a></p>`);
    expect(out).not.toContain('<a');
    expect(out).not.toContain('</a>');
    expect(out).toContain('字');
  });

  it('沒有位址的連結移除', () => {
    expect(sanitizeMessageHtml('<a name="x">字</a>')).toBe('字');
  });

  it('沒有結尾的連結補上結尾', () => {
    expect(sanitizeMessageHtml('<a href="https://example.com">字')).toBe(
      '<a href="https://example.com" rel="noopener noreferrer nofollow">字</a> (https://example.com)'
    );
  });

  it('連結文字偽裝成別的網址時，實際位址仍以文字列出', () => {
    expect(
      sanitizeMessageHtml(
        '<a href="https://evil.example/x">https://bank.example</a>'
      )
    ).toContain('</a> (https://evil.example/x)');
  });

  it('重複的位址屬性只取第一個，且不留其他屬性', () => {
    expect(
      sanitizeMessageHtml(
        '<a href="https://example.com" href="javascript:alert(1)">字</a>'
      )
    ).toBe(
      '<a href="https://example.com" rel="noopener noreferrer nofollow">字</a> (https://example.com)'
    );
  });

  it('位址不加引號或含控制字元的連結移除', () => {
    expect(sanitizeMessageHtml('<a href=https://example.com>字</a>')).toBe(
      '字'
    );
    expect(
      sanitizeMessageHtml('<a href="https://example.com/\u0001">字</a>')
    ).toBe('字');
    expect(
      sanitizeMessageHtml('<a href="https://example.com/\u202e">字</a>')
    ).toBe('字');
  });

  it('零散的角括號不會變成標記', () => {
    expect(sanitizeMessageHtml('1 < 2 而且 3 > 2')).toBe(
      '1 &lt; 2 而且 3 &gt; 2'
    );
    expect(sanitizeMessageHtml('尾端 <script')).toBe('尾端 &lt;script');
  });

  it('已跳脫的文字維持原樣', () => {
    expect(sanitizeMessageHtml('<p>&lt;script&gt; &amp; 文字</p>')).toBe(
      '<p>&lt;script&gt; &amp; 文字</p>'
    );
  });

  it('標籤名稱大小寫與自閉合寫法', () => {
    expect(sanitizeMessageHtml('<P>甲<BR/>乙</P><hr />')).toBe(
      '<p>甲<br>乙</p><hr>'
    );
  });

  it('註解與宣告移除', () => {
    expect(sanitizeMessageHtml('甲<!-- x --><!DOCTYPE html>乙')).toBe('甲乙');
  });
});

describe('messagePlainText', () => {
  it('只有標記的訊息視為空的', () => {
    expect(messagePlainText('<p></p>')).toBe('');
    expect(messagePlainText('<p>&nbsp;</p><script></script>')).toBe('');
    expect(messagePlainText('<p> 內容 </p>')).toBe('內容');
  });
});
