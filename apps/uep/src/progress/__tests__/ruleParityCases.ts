/**
 * 可見性規則的共用測資。
 *
 * 前端（rulesParity.test.ts）與 Worker（content-api 的 shared-rules.test.ts）
 * 各用自己的入口執行同一組輸入，並比對同一份期望值。
 */
import type {
  applyRevisions,
  resolveDossierGroups,
} from '../../components/concepts/revision';
import type {
  ConceptsRevision,
  DossierGroup,
} from '../../components/concepts/types';
import type { evaluateGate, parseGateCondition } from '../gating';
import type { ProgressState } from '../types';

export interface RuleApi {
  evaluateGate: typeof evaluateGate;
  parseGateCondition: typeof parseGateCondition;
  applyRevisions: typeof applyRevisions;
  resolveDossierGroups: typeof resolveDossierGroups;
  createInitialState: () => ProgressState;
}

const revisions: ConceptsRevision[] = [
  {
    id: 'first',
    gate: { requiresFlags: ['a'] },
    patch: { set: { name: '第一版', tags: ['x'] } },
  },
  {
    id: 'blocked',
    gate: { requiresFlags: ['missing'] },
    patch: { set: { name: '不該出現' } },
  },
  {
    id: 'second',
    gate: null,
    patch: { set: { tags: ['y', 'z'] }, remove: ['note'] },
  },
];

const groups: DossierGroup[] = [
  { label: '公開群組', entries: [{ name: '甲' }] },
  {
    label: '鎖定群組',
    gate: { requiresFlags: ['missing'] },
    entries: [{ name: '乙' }],
  },
  {
    label: '旗標群組',
    gate: { requiresFlags: ['a'] },
    entries: [{ name: '丙', gate: { alwaysLocked: true } }, { name: '丁' }],
  },
];

export function runRuleCases(api: RuleApi) {
  const explorer: ProgressState = { ...api.createInitialState(), flags: ['a'] };
  const marked: ProgressState = { ...explorer, observerEver: true };
  const observer: ProgressState = { ...marked, view: 'observer' };
  const states = [explorer, marked, observer];
  const evaluate = (metadata: Record<string, unknown>) =>
    states.map((state) =>
      api.evaluateGate(state, api.parseGateCondition(metadata))
    );

  return {
    noGate: evaluate({}),
    requiresMet: evaluate({ gate: { requiresFlags: ['a'] } }),
    requiresMissing: evaluate({ requiresFlags: ['a', 'missing'] }),
    pristineOnly: evaluate({ gate: { pristineOnly: true } }),
    alwaysLocked: evaluate({ gate: { alwaysLocked: true } }),
    revised: api.applyRevisions(
      { name: '原名', tags: ['o1', 'o2', 'o3'], note: '備註' },
      revisions,
      explorer
    ) as Record<string, unknown>,
    groups: api
      .resolveDossierGroups(groups, explorer)
      .map((group) => [group.label, group.entries.map((entry) => entry.name)]),
  };
}

export const EXPECTED_RULE_RESULTS = {
  noGate: [true, true, true],
  requiresMet: [true, true, true],
  requiresMissing: [false, false, true],
  pristineOnly: [true, false, false],
  alwaysLocked: [false, false, true],
  revised: { name: '第一版', tags: ['y', 'z'] },
  groups: [
    ['公開群組', ['甲']],
    ['旗標群組', ['丁']],
  ],
};
