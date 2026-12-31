/** 條目與版本的 `sourcePageIds`：四種內容模型在編輯流程中不得遺失 */
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import ConceptsEditorBody, {
  parseConceptsEditorData,
  serializeConceptsContent,
  type ConceptsEditorData,
  type StackStyle,
} from '../ConceptsEditorBody';

const SOURCE = ['history/passage/a'];
const REVISIONS = [
  {
    id: 'r1',
    gate: null,
    sourcePageIds: ['history/passage/b'],
    patch: {},
  },
];

/** 帶來源頁與版本的條目 */
const entry = (extra: Record<string, unknown>) => ({
  ...extra,
  sourcePageIds: [...SOURCE],
  revisions: REVISIONS,
});

interface Model {
  style: StackStyle;
  type: string;
  data: unknown;
  focus: string;
  /** 條目詳情欄裡用來改名的輸入框目前值 */
  nameValue: string;
  /** 從存檔結果取出那個條目 */
  pick: (data: any) => any;
}

const chronoDefs = [{ id: 'main', icon: 'a', label: '主線', style: 'flat' }];

const MODELS: Model[] = [
  {
    style: 'dossier',
    type: 'dossier',
    data: {
      variants: [
        {
          id: 'default',
          label: 'DEFAULT',
          subcategories: [
            {
              label: '分類',
              groups: [
                {
                  label: '群組',
                  entries: [entry({ name: '甲', basic: {}, content_html: '' })],
                },
              ],
            },
          ],
        },
      ],
    },
    focus: '0.0.0.0',
    nameValue: '甲',
    pick: (d) => d.variants[0].subcategories[0].groups[0].entries[0],
  },
  {
    style: 'browser',
    type: 'browser_profile',
    data: {
      profiles: [
        entry({
          name: '乙',
          categories: [],
          avatar: '',
          basic: {},
          sections: [],
        }),
      ],
    },
    focus: '0',
    nameValue: '乙',
    pick: (d) => d.profiles[0],
  },
  {
    style: 'chrono',
    type: 'chronograph',
    data: {
      fieldDefs: chronoDefs,
      periods: [
        entry({
          era: 'AE',
          yearNum: 1,
          year: 'AE 1',
          title: '丙',
          fields: {},
        }),
      ],
    },
    focus: '0',
    nameValue: '丙',
    pick: (d) => d.periods[0],
  },
  {
    style: 'diff',
    type: 'diff_table',
    data: {
      subcategories: [
        {
          label: '分類',
          sections: [
            {
              label: '',
              valueLabels: ['英文'],
              entries: [entry({ term: '丁', values: ['x'] })],
            },
          ],
        },
      ],
    },
    focus: '0.0.0',
    nameValue: '丁',
    pick: (d) => d.subcategories[0].sections[0].entries[0],
  },
];

function open(style: StackStyle, type: string, data: unknown, focus: string) {
  window.history.replaceState(null, '', `?focus=${focus}`);
  const onDataChange = vi.fn();
  const initialData = parseConceptsEditorData(
    [{ id: 'content', type, content: JSON.stringify(data) }],
    { stack_style: style }
  );
  render(
    <ConceptsEditorBody
      accent="#000"
      stackStyle={style}
      initialData={initialData}
      onDataChange={onDataChange}
      onDirty={vi.fn()}
    />
  );
  /** 最後一次回傳內容經存檔序列化再讀回 */
  return () => {
    const calls = onDataChange.mock.calls;
    const latest = calls[calls.length - 1][0] as ConceptsEditorData;
    return JSON.parse(serializeConceptsContent(latest)[0].content);
  };
}

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ ok: true, data: [] })))
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe.each(MODELS)('$style 的來源頁', (model) => {
  it('改動條目其他欄位後存檔，條目與版本的來源頁都保留', () => {
    const saved = open(model.style, model.type, model.data, model.focus);
    const inputs = screen.getAllByDisplayValue(model.nameValue);
    fireEvent.change(inputs[inputs.length - 1], {
      target: { value: '改名' },
    });

    const result = model.pick(saved());
    expect(JSON.stringify(result)).toContain('改名');
    expect(result.sourcePageIds).toEqual(SOURCE);
    expect(result.revisions[0].sourcePageIds).toEqual(['history/passage/b']);
  });

  it('移除最後一個來源頁時，欄位整個從內容拿掉', () => {
    const saved = open(model.style, model.type, model.data, model.focus);
    fireEvent.click(
      screen.getByRole('button', { name: /移除來源頁 history\/passage\/a/ })
    );

    const result = model.pick(saved());
    expect('sourcePageIds' in result).toBe(false);
    expect(result.revisions[0].sourcePageIds).toEqual(['history/passage/b']);
  });
});

describe('舊格式時間軸的轉換', () => {
  const kept = {
    sourcePageIds: SOURCE,
    revisions: REVISIONS,
    gate: { requiresFlags: ['x'] },
  };

  it.each([
    [
      '有欄位定義、時期尚無紀元',
      {
        fieldDefs: chronoDefs,
        periods: [{ year: 'AE 1', subtitle: '舊題', ...kept }],
      },
    ],
    [
      '最舊的 sections 格式',
      { periods: [{ year: 'AE 1', subtitle: '舊題', ...kept }] },
    ],
  ])('%s：保留閘門、版本與來源頁', (_name, data) => {
    const saved = open('chrono', 'chronograph', data, '0');
    const titles = screen.getAllByDisplayValue('舊題');
    fireEvent.change(titles[titles.length - 1], {
      target: { value: '新標題' },
    });

    expect(saved().periods[0]).toMatchObject(kept);
  });
});
