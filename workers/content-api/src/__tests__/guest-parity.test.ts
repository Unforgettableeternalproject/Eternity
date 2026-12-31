import { describe, expect, it } from 'vitest';

import { resolveSpoilerLevel } from '../../../../apps/uep/src/audio/spoilerResolver';
import { createInitialState } from '../../../../apps/uep/src/progress/types';
import { resolveImageState } from '../../../../apps/uep/src/visuals/threeState';
import { guestImages, guestSpoilerLevel } from '../guest-zones';

/**
 * Worker 重寫的兩條鏈不得比前台寬鬆：同一份測資，Worker 的結果對照
 * 「空進度的探索者持有同一組旗標」的前台結果。
 */

const FLAG_SETS: string[][] = [[], ['a'], ['b'], ['a', 'b']];

const GATES: unknown[] = [
  undefined,
  null,
  {},
  { requiresFlags: [] },
  { requiresFlags: ['a'] },
  { requiresFlags: ['b'] },
  { requiresFlags: ['a', 'b'] },
  { pristineOnly: true },
  { alwaysLocked: true },
  { alwaysLocked: true, requiresFlags: ['a'] },
];

const explorer = (flags: string[]) => ({
  ...createInitialState(),
  view: 'explorer' as const,
  flags,
});

describe('劇透等級', () => {
  const revisions = GATES.filter((gate) => gate !== undefined);
  const chains: unknown[][] = [[]];
  for (const l3 of [undefined, ...revisions]) {
    for (const l2 of [undefined, ...revisions]) {
      for (const l1 of [undefined, ...revisions]) {
        chains.push(
          [l3, l2, l1].flatMap((gate, i) =>
            gate === undefined ? [] : [{ sourceLevel: 3 - i, gate }]
          )
        );
      }
    }
  }
  chains.push([{ targetLevel: 0, gate: { requiresFlags: ['a'] } }]);
  chains.push([{ targetLevel: 2, gate: { requiresFlags: ['a'] } }]);

  it.each(FLAG_SETS)('旗標 %j', (...flags) => {
    for (const chain of chains) {
      const worker = guestSpoilerLevel(
        { spoilerRevisions: chain },
        new Set(flags)
      );
      const front = resolveSpoilerLevel(chain as never, explorer(flags));
      expect(worker, JSON.stringify(chain)).toBeGreaterThanOrEqual(front);
    }
  });
});

describe('圖片三態', () => {
  const images: Record<string, unknown>[] = [];
  for (const initialState of [
    undefined,
    'locked',
    'partial',
    'unlocked',
    'bogus',
  ]) {
    for (const lockGate of GATES) {
      for (const partialGate of GATES) {
        images.push({ initialState, lockGate, partialGate, sortOrder: 1 });
      }
    }
  }
  // 前台把無法辨識的狀態視為解鎖；Worker 一律不送
  it.each(FLAG_SETS)('旗標 %j', (...flags) => {
    for (const image of images) {
      const visible =
        guestImages([{ sortOrder: 0 }, image], new Set(flags)).length === 2;
      if (!visible) continue;
      expect(
        resolveImageState(image as never, false, explorer(flags)),
        JSON.stringify(image)
      ).toBe('unlocked');
    }
  });
});
