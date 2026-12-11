import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, it, expect } from 'vitest';

const src = readFileSync(resolve(__dirname, '../StorageReader.tsx'), 'utf-8');

describe('Storage 繞過點改走共用 renderer', () => {
  it('不再有直接輸出 sto-prose 的 dangerouslySetInnerHTML', () => {
    expect(src).not.toMatch(/className="sto-prose"\s+dangerouslySetInnerHTML/);
  });
  it('兩處改呼叫 renderHtmlWithUep', () => {
    expect(src).toContain(
      "renderHtmlWithUep(block.content, `sc-${i}`, 'sto-prose')"
    );
    expect(src).toMatch(/renderHtmlWithUep\(el\.outerHTML/);
  });
});
