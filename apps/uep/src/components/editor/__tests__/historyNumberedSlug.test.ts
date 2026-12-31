import { describe, expect, it } from 'vitest';
import {
  getDefaultChildPageType,
  getHistoryNumberedSlug,
} from '../editorModeRegistry';

const STORY = 'history/passage/unforgettable_story';
const CHPT = `${STORY}/chpt.01`;
const ARC = `${CHPT}/arc.01`;

const page = (id: string, parentId: string, pageType: string) => ({
  id,
  parentId,
  pageType,
});

const slugFor = (
  parentId: string,
  pageType: string,
  title: string,
  pages: ReturnType<typeof page>[] = []
) => getHistoryNumberedSlug({ parentId, pageType, title, pages });

describe('getHistoryNumberedSlug', () => {
  it('空父頁從 01 起算', () => {
    expect(slugFor(STORY, 'chapter', '『新章』')).toBe('chpt.01');
    expect(slugFor(CHPT, 'arc', '新篇')).toBe('arc.01');
    expect(slugFor(ARC, 'section', '新節')).toBe('sect.01');
  });

  it('有缺號時取最大值 + 1', () => {
    const pages = [
      page(`${ARC}/sect.01`, ARC, 'section'),
      page(`${ARC}/sect.05`, ARC, 'section'),
    ];
    expect(slugFor(ARC, 'section', '新節', pages)).toBe('sect.06');
  });

  it('chpt.-1、chpt.s1 不參與編號，arc.00 視為 0', () => {
    const chapters = [
      page(`${STORY}/chpt.-1`, STORY, 'chapter'),
      page(`${STORY}/chpt.s1`, STORY, 'chapter'),
      page(`${STORY}/chpt.08`, STORY, 'chapter'),
    ];
    expect(slugFor(STORY, 'chapter', '斷章', chapters)).toBe('chpt.09');
    const arcs = [page(`${CHPT}/arc.00`, CHPT, 'arc')];
    expect(slugFor(CHPT, 'arc', '新篇', arcs)).toBe('arc.01');
  });

  it('父頁本身是特例編號時仍由父頁 id 組前綴', () => {
    const parent = `${STORY}/chpt.-1`;
    const arcs = [0, 1, 2].map((n) =>
      page(`${parent}/arc.0${n}`, parent, 'arc')
    );
    expect(slugFor(parent, 'arc', 'E.3　『尾聲』', arcs)).toBe('arc.03');
  });

  it('id 前綴與 parent 分岔時兩邊的編號都不重用', () => {
    const pages = [
      // 搬進來的頁：id 在別處，目前掛在本父頁
      page(`${CHPT}/sect.07`, ARC, 'section'),
      // 搬出去的頁：id 仍在本父頁底下
      page(`${ARC}/sect.09`, CHPT, 'section'),
    ];
    expect(slugFor(ARC, 'section', '新節', pages)).toBe('sect.10');
    expect(slugFor(ARC, 'section', '01-08 羽毛', pages)).toBe('sect.08');
  });

  it('標題編號未被佔用時優先採用', () => {
    const pages = [page(`${ARC}/sect.09`, ARC, 'section')];
    expect(slugFor(ARC, 'section', '01-06 同病相憐', pages)).toBe('sect.06');
    expect(slugFor(CHPT, 'arc', '03　『月桂的遺香』')).toBe('arc.03');
    expect(slugFor(CHPT, 'arc', '序　『你所追求的真實』')).toBe('arc.00');
  });

  it('標題編號已被佔用或篇號不符時退回最大值 + 1', () => {
    const pages = [page(`${ARC}/sect.06`, ARC, 'section')];
    expect(slugFor(ARC, 'section', '01-06 重複', pages)).toBe('sect.07');
    expect(slugFor(ARC, 'section', '02-03 他篇', pages)).toBe('sect.07');
    expect(slugFor(CHPT, 'arc', '2026年的事')).toBe('arc.01');
  });

  it('其他 pageType 不編號', () => {
    expect(slugFor(STORY, 'zone', '新區')).toBeNull();
    expect(slugFor(STORY, 'page', '新頁')).toBeNull();
  });
});

describe('getDefaultChildPageType — history 層級', () => {
  it('依父頁層級推導', () => {
    expect(getDefaultChildPageType('history', 'zone')).toBe('chapter');
    expect(getDefaultChildPageType('history', 'chapter')).toBe('arc');
    expect(getDefaultChildPageType('history', 'arc')).toBe('section');
    expect(getDefaultChildPageType('echoes', 'zone')).toBe('section');
  });
});
