import { describe, it, expect } from 'vitest';

import { buildNarrationScript, extractScriptUnits } from '../extract';
import { MIN_SENTENCE_CHARS, splitSentences } from '../sentences';

const texts = (html: string) => extractScriptUnits(html).map((u) => u.text);

describe('斷句', () => {
  it('依句末標點切句，各段相接即原文', () => {
    const input = '第一個假句子。第二個假句子！第三個假句子？第四個假句子…';
    const out = splitSentences(input);
    expect(out).toEqual([
      '第一個假句子。',
      '第二個假句子！',
      '第三個假句子？',
      '第四個假句子…',
    ]);
    expect(out.join('')).toBe(input);
  });

  it('後引號與後括號併入前句', () => {
    expect(splitSentences('「這是一句假話。」他接著說了別的。')).toEqual([
      '「這是一句假話。」',
      '他接著說了別的。',
    ]);
    expect(splitSentences('『外層「內層假話！」』後面還有一句。')).toEqual([
      '『外層「內層假話！」』',
      '後面還有一句。',
    ]);
    expect(splitSentences('（括號裡的假話？）括號外的假話。')).toEqual([
      '（括號裡的假話？）',
      '括號外的假話。',
    ]);
  });

  it('連續標點視為同一個斷點', () => {
    expect(splitSentences('怎麼會這樣？！後面的假句子。……」')).toEqual([
      '怎麼會這樣？！',
      '後面的假句子。……」',
    ]);
  });

  it('過短句併入下一句，區塊末尾併入前一句', () => {
    expect(splitSentences('好。這是後面的假句子。')).toEqual([
      '好。這是後面的假句子。',
    ]);
    expect(splitSentences('這是前面的假句子。嗯。')).toEqual([
      '這是前面的假句子。嗯。',
    ]);
    expect(splitSentences('嗯。')).toEqual(['嗯。']);
    const edge = '一'.repeat(MIN_SENTENCE_CHARS - 1) + '。';
    expect(splitSentences(`${edge}後面的假句子。`)).toEqual([
      edge,
      '後面的假句子。',
    ]);
  });

  it('⋯ 也是句末標點', () => {
    expect(splitSentences('第一個假句子⋯⋯第二個假句子⋯')).toEqual([
      '第一個假句子⋯⋯',
      '第二個假句子⋯',
    ]);
  });

  it('半形驚嘆號與問號不斷句', () => {
    expect(splitSentences('第一個假句子!第二個假句子?')).toHaveLength(1);
  });

  it('換行（br）斷句', () => {
    expect(texts('<p>沒有標點的第一行<br>沒有標點的第二行</p>')).toEqual([
      '沒有標點的第一行',
      '沒有標點的第二行',
    ]);
  });
});

describe('區塊與朗讀範圍', () => {
  it('區塊邊界硬斷句，短句不跨區塊合併', () => {
    expect(extractScriptUnits('<p>好。</p><p>行。</p>')).toEqual([
      { i: 0, block: 0, text: '好。' },
      { i: 1, block: 1, text: '行。' },
    ]);
  });

  it('標題、功能節點、播放器、圖片、分隔線、程式區塊不朗讀也不占區塊序號', () => {
    const html = [
      '<h1>假標題一</h1><h2>假標題二</h2>',
      '<p>第一段假內文。</p>',
      '<div data-role="progress-marker" data-label="x">標記文字</div>',
      '<div data-role="echo-spot">回聲文字</div>',
      '<div data-role="visual-clue-start">線索文字</div>',
      '<div data-role="visual-clue-gate"></div>',
      '<div data-role="visual-clue-end"></div>',
      '<div data-role="audio-player" data-src="a.mp3">播放器文字</div>',
      '<img src="a.png" alt="圖片替代文字"><hr>',
      '<figure><figcaption>圖說文字</figcaption></figure>',
      '<pre><code>const a = 1;</code></pre>',
      '<p>第二段假內文。</p>',
    ].join('');
    expect(extractScriptUnits(html)).toEqual([
      { i: 0, block: 0, text: '第一段假內文。' },
      { i: 1, block: 1, text: '第二段假內文。' },
    ]);
  });

  it('引用、清單、表格、連結、行內程式與 entity／cue 文字都朗讀', () => {
    const html =
      '<blockquote><p>引用裡的假句子。</p></blockquote>' +
      '<ul><li><p>清單裡的假項目</p></li></ul>' +
      '<table><tbody><tr><td><p>表格左邊假格</p></td><th><p>表格右邊假格</p></th></tr></tbody></table>' +
      '<p><span data-uep-entity="character" data-ref="entity:a">假角色</span>唱了<span data-uep-cue="song" data-ref="x">假歌曲</span>，<a href="#">假連結</a>與<code>假代號</code>。</p>';
    expect(texts(html)).toEqual([
      '引用裡的假句子。',
      '清單裡的假項目',
      '表格左邊假格',
      '表格右邊假格',
      '假角色唱了假歌曲，假連結與假代號。',
    ]);
  });

  it('U.E.P 對話整個氣泡為一句', () => {
    const html =
      '<div data-role="uep">第一句假台詞。第二句假台詞！<br>換行後的<strong>假台詞</strong>。</div>';
    expect(texts(html)).toEqual([
      '第一句假台詞。第二句假台詞！ 換行後的假台詞。',
    ]);
  });

  it('只有對話氣泡內的句子帶 role，氣泡內的巢狀段落也算', () => {
    const units = extractScriptUnits(
      '<p>氣泡外的假句子。</p>' +
        '<div data-role="uep"><p>氣泡內的假段落。</p><p>另一個假段落。</p></div>' +
        '<blockquote><div data-role="uep">引用裡的假台詞。</div><p>引用裡的假句子。</p></blockquote>'
    );
    expect(units.map((u) => u.role)).toEqual([
      undefined,
      'uep',
      'uep',
      undefined,
    ]);
    expect(units.filter((u) => 'role' in u)).toHaveLength(2);
  });

  it('氣泡內的段落之間留一個空白，仍是同一句', () => {
    expect(
      texts(
        '<div data-role="uep"><p>假台詞第一段</p><p>第二段。</p><ul><li>還有</li></ul></div>'
      )
    ).toEqual(['假台詞第一段 第二段。 還有']);
  });

  it('實體字元解碼，全形與半形空白收斂', () => {
    const html =
      '<p>\u3000\u3000甲&amp;乙&lt;丙&gt;&nbsp;&nbsp;丁\u3000戊   己。</p>';
    expect(texts(html)).toEqual(['甲&乙<丙> 丁 戊 己。']);
  });

  it('只有標點的段落保留為一句，空段落略過', () => {
    const html =
      '<p></p><p>……</p><p> &nbsp; \u3000</p><p><br></p><p>……</p><p><strong></strong></p>';
    expect(extractScriptUnits(html)).toEqual([
      { i: 0, block: 0, text: '……' },
      { i: 1, block: 1, text: '……' },
    ]);
  });

  it('空內容回傳空陣列', () => {
    expect(extractScriptUnits('')).toEqual([]);
    expect(extractScriptUnits('<p></p>')).toEqual([]);
    expect(extractScriptUnits('<h2>只有標題</h2><hr>')).toEqual([]);
  });

  it('朗讀稿標頭', () => {
    expect(buildNarrationScript('history/x', [])).toEqual({
      schema: 1,
      pageId: 'history/x',
      units: [],
    });
  });
});
