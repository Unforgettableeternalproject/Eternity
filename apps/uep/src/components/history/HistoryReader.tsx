/* global FocusEvent */
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ZONES } from '../../data/zones';
import { getActiveTotalMs } from '../../lib/activityWatch';
import { resolvePageAlias } from '../../lib/pageAliases';
import { canonicalizePagePath, isSamePagePath } from '../../lib/pagePath';
import { ReaderShell } from '../zone/ReaderShell';
import UepDialogue from '../ui/UepDialogue';
import renderHtmlWithUep from '../ui/renderHtmlWithUep';
import renderInteractiveHtml from '../ui/renderInteractiveHtml';
import ZoneAtmosphere from '../ui/ZoneAtmosphere';
import { ZoneBreadcrumb } from '../zone/ZoneBreadcrumb';
import { ZonePrevNext } from '../zone/ZonePrevNext';
import { useScrollMemory } from '../zone/useScrollMemory';
import ZoneBootArt from '../zone/ZoneBootArt';
import { useZoneBootReady } from '../zone/useZoneBootReady';
import { ZoneStateDisplay } from '../zone/ZoneStateDisplay';
import { ZoneEmptyOverlay } from '../zone/ZoneEmptyOverlay';
import { resolveZoneEmptyState } from '../zone/zoneEmptyState';
import {
  useZoneRouter,
  pushUrl as zonePushUrl,
  replaceUrl as zoneReplaceUrl,
  clearUrl,
} from '../zone/useZoneRouter';
import {
  cascadeVisibilityFlags,
  withoutVisibilityFlags,
} from '../../progress/cascadeFlags';
import {
  isHidden,
  isLocked,
  getLockKind,
  isLoginMask,
  isProgressionChainHidden,
} from '../zone/contentVisibility';
import {
  useScanline,
  useProgress,
  buildProgressTreeAdapter,
  collectMarkers,
  getProgressManager,
  resolveResumeMarkerIdx,
  computeContentRatio,
  computeElementRatio,
  isFogApplicable,
  isNonScrollable,
  isWithinFogReach,
  limitFogAdvance,
  ratioToScrollTop,
  isDiagEnabled,
  publishFogDiag,
  PROGRESS_CHANGE_EVENT,
} from '../../progress';
import type {
  ProgressTreeAdapter,
  ProgressChangeDetail,
  MarkerPassedInfo,
} from '../../progress';
import {
  LOST_BOOKMARK_OPEN_GATE_EVENT,
  dismissLostBookmark,
  getIslandRuntime,
  isLostBookmarkVisible,
  mountLostBookmarkTestBridge,
  openLostBookmark,
  rollLostBookmark,
  isPhantomEligibleDivision,
  parsePhantomImages,
  focusClueImage,
  pushClueGallery,
  restoreFromClueSnapshot,
  UEP_PHANTOM_CLUE_CLEAR_EVENT,
  setClueWaitingCount,
  shouldMountIsland,
  useDesktopIslandViewport,
  useEntityDragSource,
  useIslandRuntimeState,
} from '../../islands';
import LostBookmarkGate from './LostBookmarkGate';
import { useEchoSpots } from './useEchoSpots';
import { useVisualClues, type VisualClueEntry } from './useVisualClues';
import HistoryFogOverlay, { FOG_SCROLLING_CLASS } from './HistoryFogOverlay';
import { useInscription } from './useInscription';
import { RestReminder } from './useRestReminder';
import VisualClueBookmarks from './VisualClueBookmarks';
import { fetchClueGallery } from './visualClueGallery';
import { deriveGalleryUnlockFlag, deriveImageUnlockFlag } from '../../visuals';
import { isGalleryUnlockedInZone } from '../visuals/visualsVisibility';
import { UEP_ENTITY_ACTIVE_ATTR, dispatchEntityActivate } from '../../embed';
import { useEntityRefUnlockChecker } from '../../islands/useEntityRefUnlock';
import { ensureContentAnchors } from '../../islands/storage/contentAnchors';
import { useSubpageTitle } from '../../utils/useSubpageTitle';
import './HistoryReader.css';
import { renderIcon } from '../editor/IconLibrary';
import { ChapterTimeline } from './ChapterTimeline';
import type {
  HomepageBlock,
  ZoneHeaderData,
  UepDialogueItem,
  ArchwayCard,
} from '../editor/homepage/types';
import { fromContentBlock } from '../editor/homepage/types';
import { renderHistoryBlocks } from './renderHistoryBlocks';
import { getApiBase } from '../../lib/apiBase';
import { contentFetch } from '../../lib/contentFetch';
import { useGuestView } from '../../lib/useGuestView';
import { isGuestPresentation, requestLogin } from '../../lib/viewerState';
import LoginMask from '../ui/LoginMask';
import type { LockKind } from '../zone/contentVisibility';

type PageStatus = 'synced' | 'modified' | 'local_only';
type PageType =
  | 'zone'
  | 'chapter'
  | 'arc'
  | 'section'
  | 'page'
  | 'cluster'
  | 'subcategory'
  | 'song'
  | 'homepage';

interface ContentBlock {
  id: string;
  type: string;
  content: string;
  attrs?: Record<string, unknown>;
}

interface PageTreeNode {
  id: string;
  title: string;
  slug: string;
  sortOrder: number;
  pageType: PageType;
  depth: number;
  status: PageStatus;
  metadata: Record<string, unknown>;
  children: PageTreeNode[];
}

interface Page {
  id: string;
  area: string;
  title: string;
  slug: string;
  sortOrder: number;
  content: ContentBlock[];
  metadata: Record<string, unknown>;
  parentId: string | null;
  depth: number;
  pageType: PageType;
  status: PageStatus;
  updatedAt: string;
}

const API_BASE = getApiBase();

/**
 * 側邊欄開合偏好（桌面）。
 *
 * ⚠️ 2026-07-26 由 `history-sidebar` 更名而來——本機清除改為掃描
 * `uep.` / `uep-` 命名空間（見 lib/uepStorage.ts），命名空間外的 key
 * 會在「重置本機身分」時被漏掉，變成跨帳號殘留的髒資料。
 * 舊 key 不做遷移：偏好重設一次的代價遠低於遷移程式碼的維護成本。
 */
const SIDEBAR_STATE_KEY = 'uep-history-sidebar';

/**
 * 迷霧追趕取樣的間隔（ms）。
 *
 * 速率上限讓迷霧線落在讀者位置後面一小段，而取樣只由捲動觸發——讀者
 * 停住（尤其已在頁底，再無捲動空間產生 scroll 事件）取樣就斷了，迷霧
 * 永遠追不上讀者，哨兵的「fogRatio >= 1」合取永遠不成立，頁面無法完成。
 * 所以推進後只要還沒追上就自己排下一次取樣；追上或被防 rush 閘門擋下
 * 時鏈自然終止。間隔要小於 fogGate 的 MAX_SAMPLE_ELAPSED_MS，否則
 * elapsed 被截斷會讓追趕變慢。
 */
const FOG_CATCHUP_INTERVAL_MS = 240;

/** 續讀跳轉進行中的旗標（sessionStorage）。更名理由同 SIDEBAR_STATE_KEY。 */
const READING_RESUME_JUMP_KEY = 'uep.reading-resume-jump';

function flattenTree(nodes: PageTreeNode[], acc: PageTreeNode[] = []) {
  for (const node of nodes) {
    if (isHidden(node)) continue;
    acc.push(node);
    flattenTree(node.children || [], acc);
  }
  return acc;
}

function buildAncestorMap(
  nodes: PageTreeNode[],
  ancestors: PageTreeNode[] = [],
  map = new Map<string, PageTreeNode[]>()
) {
  for (const node of nodes) {
    map.set(node.id, ancestors);
    buildAncestorMap(node.children || [], [...ancestors, node], map);
  }
  return map;
}

/**
 * 從 tree 找出節點與其直接父節點（迷霧適用性判定用）。
 * 進度頁的容器繼承只看直接父層（見 tree.isEffectiveProgressPage）。
 */
function findNodeWithParent(
  nodes: PageTreeNode[],
  id: string,
  parent: PageTreeNode | null = null
): { node: PageTreeNode; parent: PageTreeNode | null } | null {
  for (const node of nodes) {
    if (node.id === id) return { node, parent };
    const found = findNodeWithParent(node.children || [], id, node);
    if (found) return found;
  }
  return null;
}

function pageTypeLabel(type: PageType) {
  const labels: Record<PageType, string> = {
    zone: 'ZONE',
    chapter: 'CHPT',
    arc: 'ARC',
    section: 'SECT',
    page: 'PAGE',
    cluster: 'CLST',
    subcategory: 'SCAT',
    song: 'SONG',
    homepage: 'HOME',
  };
  return labels[type] || 'PAGE';
}

function slugifyHeading(text: string, index: number) {
  const base = text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
  return base || `section-${index + 1}`;
}

function resolveInternalLink(
  currentPageId: string,
  href: string,
  pages: PageTreeNode[]
) {
  let clean = href.replace(/\.md$/, '').replace(/\/$/, '');
  clean = clean.replace(/\/README$/, '').replace(/^\.?\//, '');
  clean = canonicalizePagePath(clean);

  const currentDir = currentPageId.includes('/')
    ? currentPageId.substring(0, currentPageId.lastIndexOf('/'))
    : currentPageId;

  // 候選 ID：優先當前頁面子頁，再同目錄，最後 history 根
  const candidates = [
    `${currentPageId}/${clean}`,
    `${currentDir}/${clean}`,
    `history/${clean.replace(/^history\//, '')}`,
  ].map(resolvePageAlias);

  // 第一輪：精確 ID 比對
  const exact = pages.find((p) => candidates.includes(p.id));
  if (exact) return exact;

  // 第二輪：限定在當前頁面後代範圍中做 suffix 比對
  const scopePrefix = `${currentPageId}/`;
  const scoped = pages.find(
    (p) =>
      p.id.startsWith(scopePrefix) &&
      (p.id.endsWith(`/${clean}`) || (!!p.slug && p.slug === clean))
  );
  if (scoped) return scoped;

  // 第三輪：同目錄範圍 fallback
  const dirPrefix = `${currentDir}/`;
  return (
    pages.find(
      (p) =>
        p.id.startsWith(dirPrefix) &&
        (p.id.endsWith(`/${clean}`) || (!!p.slug && p.slug === clean))
    ) || null
  );
}

export default function HistoryReader() {
  const [tree, setTree] = useState<PageTreeNode[]>([]);
  // 清理完成紀錄用：含隱藏頁、不帶鎖定與隱藏旗標
  const [sweepRoots, setSweepRoots] = useState<PageTreeNode[]>([]);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [treeLoading, setTreeLoading] = useState(true);
  const [treeError, setTreeError] = useState<string | null>(null);
  const [query, setQuery] = useState('');

  const [currentId, setCurrentId] = useState<string | null>(null);
  const [currentPage, setCurrentPage] = useState<Page | null>(null);
  const [articleHtml, setArticleHtml] = useState('');
  const [contentLoading, setContentLoading] = useState(false);
  const [contentError, setContentError] = useState<string | null>(null);
  const [transitionKey, setTransitionKey] = useState(0);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [zoneActiveTab, setZoneActiveTab] = useState<number | null>(null);

  // 首頁區塊資料（從 D1 homepage 頁面載入）
  const [homepageBlocks, setHomepageBlocks] = useState<HomepageBlock[]>([]);
  // boot 動畫解除狀態由統一 hook 管理
  const { contentReady, markContentReady, setNavPending } = useZoneBootReady();

  const contentRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  // 常規流內容的包裹層（.history-page-transition）——迷霧遮罩的量測
  // 觸發源。觀察它而非文章 prose：時間軸與導航等 prose 之外的區塊
  // 載入後也會撐高捲動範圍，只觀察 prose 會漏掉，讓遮罩短一截。
  const flowRef = useRef<HTMLDivElement>(null);
  // 掃描線文末哨兵（通過 = 頁面完成）
  const scanSentinelRef = useRef<HTMLDivElement>(null);
  const resumeJumpRef = useRef(false);
  const resumeJumpTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollVelocityRef = useRef(0);
  // 跨頁面導航的滾動位置記憶
  const { saveScroll, getSavedPosition, clearSavedPosition } = useScrollMemory(
    scrollRef,
    [currentId]
  );
  // 「回到上次閱讀位置」滾動軸標記
  const [scrollHint, setScrollHint] = useState<{
    targetTop: number;
    pct: number; // 0~100，標記在滾動軸上的百分比位置
    leaving?: boolean; // 消失動畫中
  } | null>(null);
  // 「一張遺落的書籤」儀式頁是否佔據內容區（S6-2，浮島解鎖儀式）
  const [bookmarkGateOpen, setBookmarkGateOpen] = useState(false);

  // 進度需先於 echo spot handler 建立：spot 授旗永遠執行，但播放/提示卡
  // 受 echoes 島掛載與 spoiler 狀態守門。
  const progress = useProgress();
  const guest = useGuestView();
  // entity 嵌入的條目級可點守門（「可點 ⟺ terminal 查得到內容」不變量）
  const isEntityRefUnlocked = useEntityRefUnlockChecker(progress);
  // 文內 entity 嵌入拖進展開的便條島 → 建立一張寫著該 entity 正名的便條
  const entityDrag = useEntityDragSource();
  // 迷霧線的唯讀鏡像（賦值在下方 fogRatio 計算處）：echo spot 與
  // visual clue 都要靠它分辨「rush protection 是否生效中」
  const fogRatioRef = useRef(1);
  const onEchoMarkerPassed = useEchoSpots({
    pageId: currentId,
    progress,
    apiBase: API_BASE,
    resumeJumpRef,
    scrollVelocityRef,
    fogRatioRef,
  });

  // 目前頁面 id 的鏡像：非同步反查落地時檢查是否仍在同一頁（競態防禦），
  // 以及捲動 listener 內取用（effect 只掛一次，不能吃 state）
  const currentIdRef = useRef(currentId);
  currentIdRef.current = currentId;

  /**
   * 這一頁適不適用 rush prevention 迷霧（S10-2）。
   *
   * 條件是「進度頁（含容器繼承）**或**本身有解鎖條件」——遮住一篇既不在
   * 進度鏈上、也不解鎖任何東西的文章，只是徒增閱讀阻力，迷霧沒有要保護
   * 的對象。判定放在這裡而非 scanline 內，因為「算不算進度頁」是 tree
   * 語意，掃描線不該自己重算一份。
   */
  const fogApplies = useMemo(() => {
    if (!currentId || guest) return false;
    const found = findNodeWithParent(tree, currentId);
    if (!found) return false;
    return isFogApplicable(
      found.node.metadata ?? null,
      found.parent?.metadata ?? null,
      progress.view
    );
  }, [currentId, tree, progress.view, guest]);

  /**
   * 迷霧線的推進取樣（S10-2）。
   *
   * ⚠️ 這是**唯一**的推進入口。主要來源是捲動而非標記點通過——標記稀疏
   * 的文章之間可以隔好幾屏，只靠 scanline 的閘門推進會讓迷霧留在原地被
   * 讀者捲過去；而且只有這裡有時間軸可以套速率上限。
   */
  const fogAppliesRef = useRef(false);
  fogAppliesRef.current = fogApplies;
  /** 文章內容是否已在畫面上；載入佔位與書籤儀式頁的捲動尺寸不能拿來取樣 */
  const articleReadyRef = useRef(false);
  articleReadyRef.current = Boolean(
    articleHtml && !contentLoading && !contentError && !bookmarkGateOpen
  );
  const lastFogSampleAtRef = useRef(0);
  /**
   * 記憶體中的迷霧線累積值——速率積分的基準，**不能**用持久化的
   * `fogRatio` 代替。
   *
   * ⚠️ store 有 0.5% 的寫入級距（見 FOG_RATIO_WRITE_STEP）。60fps 下
   * 每幀允許的推進量遠小於級距，若拿 store 現值當積分基準：這一幀算出
   * 的增量被級距丟棄 → 下一幀基準沒變、elapsed 又只有 16ms → 再次被
   * 丟棄……迷霧永遠不會前進。量化是「寫入頻率」的節流，不能兼任積分器。
   */
  const fogAccumRef = useRef(0);
  /** 追趕取樣的 timer（語意見 FOG_CATCHUP_INTERVAL_MS） */
  const fogCatchupTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 診斷用的取樣次數（見 scanlineDiag；診斷關閉時不會被讀） */
  const fogSampleCountRef = useRef(0);

  const sampleFog = useCallback(() => {
    // 捲動取樣與追趕取樣共用入口——先清掉排程中的追趕，避免雙鏈並行
    if (fogCatchupTimerRef.current) {
      clearTimeout(fogCatchupTimerRef.current);
      fogCatchupTimerRef.current = null;
    }
    // 必須在記錄取樣時間之前返回，否則進頁第一次不限速的額度會被耗掉
    if (!articleReadyRef.current) return;
    const pageId = currentIdRef.current;
    const el = scrollRef.current;
    const now = performance.now();
    const first = lastFogSampleAtRef.current === 0;
    const elapsed = first ? 0 : now - lastFogSampleAtRef.current;
    lastFogSampleAtRef.current = now;
    if (!fogAppliesRef.current || !pageId || !el) {
      /* 這頁不套用迷霧＝位置閘門一律放行，第四條路徑可以直接排除。
         沒有這筆發布的話 HUD 會顯示一組永遠是初始值的迷霧欄位，
         看起來像「迷霧卡在 0」，與真的卡住無法分辨 */
      if (isDiagEnabled()) publishFogDiag({ applies: false });
      return;
    }
    const state = getProgressManager().getState();
    if (state.completedPageIds.includes(pageId)) return;
    if (isNonScrollable(el.scrollHeight, el.clientHeight)) return;
    const ratio = computeContentRatio(
      el.scrollTop,
      el.clientHeight,
      el.scrollHeight
    );
    // 累積值與持久值取大：換頁或跨 session 回來時以 store 為起點
    const base = Math.max(fogAccumRef.current, state.fogRatio[pageId] ?? 0);
    // 跳躍門檻擋「單次瞬移」，速率上限擋「讀得多快」——快速捲動是連續
    // 多幀各走一小步，每步都過得了跳躍門檻，只有速率上限攔得住
    const withinReach = isWithinFogReach(
      ratio,
      base,
      el.clientHeight,
      el.scrollHeight
    );
    /* 診斷：迷霧不推進會讓掃描線的位置閘門擋掉所有標記，症狀與
       IntersectionObserver 失效完全一樣。把兩道閘的判定值各自暴露出來，
       才分得出是哪一邊卡住 */
    const diagOn = isDiagEnabled();
    if (diagOn) {
      publishFogDiag({
        applies: true,
        ratio: state.fogRatio[pageId] ?? 0,
        accum: Number(fogAccumRef.current.toFixed(4)),
        scrollRatio: Number(ratio.toFixed(4)),
        withinReach,
        sampleCount: (fogSampleCountRef.current += 1),
      });
    }
    if (!withinReach) {
      return;
    }
    // 進頁第一次取樣不限速：掃描線一載入就在視窗 80% 處，第一屏本來就
    // 該可讀，不能讓讀者一進來就對著整片霧等它慢慢散
    const next = first
      ? ratio
      : limitFogAdvance(ratio, base, elapsed, el.clientHeight, el.scrollHeight);
    if (diagOn) publishFogDiag({ limited: next });
    if (next == null || next <= fogAccumRef.current) return;
    fogAccumRef.current = next;
    // 首拍只建立積分基準，不寫進紀錄——讀者還沒動，進度就該是 0%。
    // 視覺與事件消費端各自以首屏線為下限（useInscription／overlay／
    // focusin／visual clue），第一屏的可讀性不依賴這筆寫入
    if (!first) getProgressManager().advanceFog(pageId, next);
    // 還沒追上讀者的合法位置 → 排下一次追趕。防 rush 語意不變：追趕的
    // 目標永遠是「讀者目前位置」且要先過跳躍門檻，跳太遠的人一步都不動
    if (next < ratio) {
      fogCatchupTimerRef.current = setTimeout(() => {
        fogCatchupTimerRef.current = null;
        sampleFog();
      }, FOG_CATCHUP_INTERVAL_MS);
    }
  }, []);

  // 換頁：重置速率積分與取樣時間，否則新頁面會沿用上一頁的累積值，
  // 且首次取樣不再被視為「進頁第一次」；上一頁排程中的追趕也要作廢
  useEffect(() => {
    fogAccumRef.current = 0;
    lastFogSampleAtRef.current = 0;
    return () => {
      if (fogCatchupTimerRef.current) {
        clearTimeout(fogCatchupTimerRef.current);
        fogCatchupTimerRef.current = null;
      }
    };
  }, [currentId]);

  // 最近捲動速度供 autoplay 防禦使用。停止 180ms 後歸零，避免使用者
  // 停下閱讀後仍被前一個快速 wheel 事件誤判。
  // 同一個 effect 兼管迷霧的推進取樣與捲動降級 body class（S10-2）——
  // 不另掛語意重疊的 listener。
  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    let lastTop = element.scrollTop;
    let lastAt = performance.now();
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    let fogRaf = 0;
    const onScroll = () => {
      const now = performance.now();
      const elapsed = Math.max(now - lastAt, 1);
      scrollVelocityRef.current =
        (Math.abs(element.scrollTop - lastTop) / elapsed) * 1000;
      lastTop = element.scrollTop;
      lastAt = now;
      document.body.classList.add(FOG_SCROLLING_CLASS);
      if (!fogRaf) {
        fogRaf = requestAnimationFrame(() => {
          fogRaf = 0;
          sampleFog();
        });
      }
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(() => {
        scrollVelocityRef.current = 0;
        document.body.classList.remove(FOG_SCROLLING_CLASS);
        // 停下來後補一次：慣性捲動的最後一段可能沒進到 rAF
        sampleFog();
      }, 180);
    };
    element.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      element.removeEventListener('scroll', onScroll);
      if (settleTimer) clearTimeout(settleTimer);
      if (fogRaf) cancelAnimationFrame(fogRaf);
      document.body.classList.remove(FOG_SCROLLING_CLASS);
    };
  }, [sampleFog]);

  // 進頁先取樣一次：掃描線一載入就在視窗 80% 處，第一屏本來就該是
  // 可讀的，不能讓讀者一進來就對著整片霧。
  useEffect(() => {
    if (!articleHtml || contentLoading) return;
    const id = requestAnimationFrame(() => sampleFog());
    return () => cancelAnimationFrame(id);
  }, [articleHtml, contentLoading, sampleFog]);

  // 迷霧線鏡像賦值——useVisualClues 的區間判定跑在 rAF 迴圈裡，
  // useEchoSpots 的誤觸分級在事件當下同步讀，都不能每次去 store 取值。
  // 不適用迷霧的頁面一律視為 1（散盡），下游全部照舊行為走。
  const fogRatio =
    currentId && fogApplies
      ? progress.completedPageIds.includes(currentId)
        ? 1
        : (progress.fogRatio[currentId] ?? 0)
      : 1;
  fogRatioRef.current = fogRatio;

  // 刻印顯影（S10-2 視覺 v2）：未達刻印線的內容區塊以淡墨痕呈現，
  // 掃過時播顯影動畫。邊界推進與事件遮蔽不歸它管，只是視覺消費端。
  useInscription({
    enabled: Boolean(
      fogApplies &&
      currentId &&
      articleHtml &&
      !contentLoading &&
      !contentError &&
      !bookmarkGateOpen
    ),
    fogRatio,
    scrollRef,
    flowRef,
    contentRef,
    contentKey: articleHtml,
  });

  /**
   * 迷霧線以下的可聚焦元素不得取得焦點（S10-2）。
   *
   * 遮罩的 `pointer-events` 只擋得住滑鼠——entity 嵌入帶 `tabindex=0`
   * 並監聽 Enter/Space，內部連結也是原生可聚焦，讀者按 Tab 就能穿過霧
   * 觸發底下的互聯。「凍結」的語意是事件視為不存在，不是看不清楚。
   */
  useEffect(() => {
    const el = contentRef.current;
    const scroller = scrollRef.current;
    if (!el || !scroller || fogRatio >= 1) return;
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLElement) || !el.contains(target)) return;
      // 首屏線下限與 useInscription 同一套：首拍不寫紀錄後 store 在捲動
      // 前是 0，但第一屏依契約可讀，裡面的可聚焦元素不該被彈開
      const floor = computeContentRatio(
        0,
        scroller.clientHeight,
        scroller.scrollHeight
      );
      const effective = Math.max(fogRatio, Math.min(floor, 1));
      if (computeElementRatio(target, scroller) <= effective) return;
      target.blur();
    };
    el.addEventListener('focusin', onFocusIn);
    return () => el.removeEventListener('focusin', onFocusIn);
  }, [fogRatio, articleHtml]);

  // 本次頁面造訪中「已點擊、尚未通過訖點」的 clue——通過訖點時觸發
  // 快照恢復；換頁時整組重置（恢復由 unmount 路徑兜底）。
  const clickedCluesRef = useRef(new Set<string>());
  // session dedupe（V-D.31）：點擊過且通過訖點的 clue 本次頁面活動
  // 不再出現；重新造訪頁面可再現（同 echo spot 手法）。
  const [dismissedClueIds, setDismissedClueIds] = useState<Set<string>>(
    () => new Set()
  );
  // 只撤下書籤（session dedupe 落定），不動 clue 生命週期。
  // 兩個時機共用：映射成功當下、通過訖點時。前者 clue 仍在進行中
  // （訖點恢復、gate 切圖都還要用 clickedCluesRef），所以顯示與
  // 生命週期必須分開。
  const hideClueBookmarks = useCallback((clueIds: string[]) => {
    if (clueIds.length === 0) return;
    setDismissedClueIds((prev) => {
      const next = new Set(prev);
      clueIds.forEach((id) => next.add(id));
      return next;
    });
    const pageId = currentIdRef.current;
    if (pageId) {
      for (const id of clueIds) {
        try {
          sessionStorage.setItem(
            `uep.visual-clue.dismissed.${pageId}.${id}`,
            '1'
          );
        } catch {
          // 隱私模式下 sessionStorage 可能不可寫；state Set 仍可去重。
        }
      }
    }
  }, []);

  // clue 落定：從已點擊集合移除（不再恢復快照、gate 失效）+ 撤下書籤。
  // 通過訖點與島 × 手動清除插播（#4 追加）共用。
  const dismissClues = useCallback(
    (clueIds: string[]) => {
      if (clueIds.length === 0) return;
      for (const id of clueIds) clickedCluesRef.current.delete(id);
      hideClueBookmarks(clueIds);
    },
    [hideClueBookmarks]
  );

  // 書籤點擊 → 反查現行 gallery → 快照目前投射 → 強制展示（V-D.30）
  const handleVisualClueClick = (clue: VisualClueEntry) => {
    const pageIdAtClick = currentId;
    // 點擊當下即登記——反查回應前就通過訖點時，end callback 才看得到
    // 這筆點擊（dismiss 正常落定），回應落地時亦以此判斷展示時機是否已過
    clickedCluesRef.current.add(clue.clueId);
    void fetchClueGallery(API_BASE, clue).then((gallery) => {
      // 反查期間換頁：不再屬於這次閱讀情境，放棄展示
      if (pageIdAtClick !== currentIdRef.current) return;
      // 反查期間已通過訖點（end callback 已 dismiss 這筆點擊）：
      // 展示時機已過，不再插播——投射不會殘留到離頁才恢復
      if (!clickedCluesRef.current.has(clue.clueId)) return;
      if (!gallery) {
        clickedCluesRef.current.delete(clue.clueId);
        window.__uepToastManager?.info('這個線索指向的畫廊已不存在。');
        return;
      }
      const images = parsePhantomImages(gallery.images);
      if (
        !isPhantomEligibleDivision(gallery.divisionId) ||
        images.length === 0
      ) {
        clickedCluesRef.current.delete(clue.clueId);
        window.__uepToastManager?.info('這個線索指向的畫廊目前無法展示。');
        return;
      }
      if (clue.imageId && !images.some((image) => image.id === clue.imageId)) {
        clickedCluesRef.current.delete(clue.clueId);
        window.__uepToastManager?.info('這個線索指定的圖片已不存在。');
        return;
      }
      // clue 授旗（V-D.32，對位 echo spot 推導旗標）：展示即授予
      // gallery 解鎖旗標；原未解鎖（本頁 gate 求值，無 tree——同
      // entity-song 已知限制；推導旗標已解鎖者不重複通知）則附解鎖提示
      const progressNow = getProgressManager().getState();
      const wasLocked = !isGalleryUnlockedInZone(
        {
          id: gallery.id,
          metadata: {
            entityKey: gallery.entityKey ?? null,
            gate: gallery.gate,
            locked: gallery.locked,
          },
        },
        progressNow
      );
      const grantedFlags = [
        deriveGalleryUnlockFlag(gallery.id, gallery.entityKey),
      ];
      const imageFlag = clue.imageId
        ? deriveImageUnlockFlag(gallery.id, clue.imageId)
        : null;
      if (imageFlag) grantedFlags.push(imageFlag);
      getProgressManager().grantFlags(grantedFlags);
      if (wasLocked) {
        window.__uepToastManager?.success(
          `「${gallery.title}」的封印解開了，收入浮動幻影的畫框。`
        );
      }
      if (imageFlag && !progressNow.flags.includes(imageFlag)) {
        window.__uepToastManager?.success(
          `「${clue.imageTitle || '指定圖片'}」已收入這座畫廊。`
        );
      }
      pushClueGallery({
        id: gallery.id,
        title: gallery.title,
        entityKey: gallery.entityKey ?? null,
        divisionId: gallery.divisionId ?? null,
        // gallery 閘快照——島依 progress 變化重驗（pristineOnly 可失效）
        gate: gallery.gate ?? null,
        locked: gallery.locked === true,
        images,
        initialImageId: clue.imageId || null,
        activeClueId: clue.clueId,
        source: 'clue',
        relatedHistoryIds: pageIdAtClick ? [pageIdAtClick] : [],
      });
      // 映射成功即撤下書籤：畫廊已經在島上了，插卡再留著只是重複入口。
      // 注意只隱藏、不動 clickedCluesRef——clue 仍在進行中，通過訖點
      // 還要恢復快照，gate 也還要能切圖。反查失敗的三條路徑不會走到
      // 這裡，書籤留著讓使用者能再試。
      hideClueBookmarks([clue.clueId]);
      // 島已展開（書籤僅於展開時渲染）——把焦點推到最上層
      getIslandRuntime().open('visuals');
    });
  };

  // 通過訖點 = clue 結束：已點擊者恢復快照 + session dedupe 落定
  // （掃描線 role callback 驅動）
  const onVisualClueMarkerPassed = (info: MarkerPassedInfo) => {
    if (info.role === 'visual-clue-gate') {
      const clueId = info.element.getAttribute('data-clue-id')?.trim() || '';
      const galleryId =
        info.element.getAttribute('data-gallery-id')?.trim() || '';
      const imageId = info.element.getAttribute('data-image-id')?.trim() || '';
      if (
        !clueId ||
        !galleryId ||
        !imageId ||
        !clickedCluesRef.current.has(clueId)
      ) {
        return;
      }
      // 授旗必須跟著實際切圖走：focusClueImage 只認「這個 clue 現在
      // 正在投射」的情境，島被手動接管或投射已換掉時回 false。先授旗
      // 再切圖會讓沒經由 clue 映射的圖片憑空解鎖——gate 是展示過程的
      // 一部分，展示沒發生就整條不作用。
      if (!focusClueImage(clueId, galleryId, imageId)) return;
      const imageFlag = deriveImageUnlockFlag(galleryId, imageId);
      const progressNow = getProgressManager().getState();
      getProgressManager().grantFlags([imageFlag]);
      if (!progressNow.flags.includes(imageFlag)) {
        const label =
          info.element.getAttribute('data-image-title')?.trim() || '指定圖片';
        window.__uepToastManager?.success(`「${label}」已顯現。`);
      }
      return;
    }
    if (info.role !== 'visual-clue-end') return;
    const clueId = info.element.getAttribute('data-clue-id')?.trim() || '';
    if (!clueId || !clickedCluesRef.current.has(clueId)) return;
    dismissClues([clueId]);
    restoreFromClueSnapshot();
  };

  // 島「清除投射」在 clue 插播中被按（#4 追加：雙向對應）：撤下所有
  // 進行中的 clue 書籤 + 復原插播前快照。復原邏輯集中在此（clue 生命
  // 週期擁有者），島端只透過 window 事件發請求。
  useEffect(() => {
    const onClueClear = () => {
      dismissClues(Array.from(clickedCluesRef.current));
      restoreFromClueSnapshot();
    };
    window.addEventListener(UEP_PHANTOM_CLUE_CLEAR_EVENT, onClueClear);
    return () =>
      window.removeEventListener(UEP_PHANTOM_CLUE_CLEAR_EVENT, onClueClear);
  }, [dismissClues]);

  // 換頁/離開文章：clue 插播中一律恢復快照（同 echo spot 離頁恢復），
  // 已點擊集合與 dedupe 重置——「重新造訪頁面可再現」的邊界即是
  // 頁面活動（sessionStorage 鍵一併清掉，同 echo spot 手法）
  useEffect(() => {
    clickedCluesRef.current = new Set();
    setDismissedClueIds(new Set());
    if (currentId) {
      const prefix = `uep.visual-clue.dismissed.${currentId}.`;
      try {
        for (let index = sessionStorage.length - 1; index >= 0; index -= 1) {
          const key = sessionStorage.key(index);
          if (key?.startsWith(prefix)) sessionStorage.removeItem(key);
        }
      } catch {
        // sessionStorage 不可用時 state 重置已足夠。
      }
    }
    return () => {
      restoreFromClueSnapshot();
    };
  }, [currentId]);

  // 掃描線：追蹤文章閱讀進度（Epic 2）。滾動容器是內層
  // .history-content div，root 必須指定 scrollRef 而非 viewport；
  // articleHtml 變更時 observer 整組重建。
  useScanline({
    fogApplies,
    pageId: currentId,
    containerRef: contentRef,
    sentinelRef: scanSentinelRef,
    rootRef: scrollRef,
    contentKey: articleHtml,
    // 觀測者不記錄進度：掃描線整組停用（切回探索者時 enabled 翻轉會重建）
    enabled: Boolean(
      currentId &&
      currentPage &&
      articleHtml &&
      !contentLoading &&
      !contentError &&
      !bookmarkGateOpen &&
      !guest &&
      progress.view !== 'observer'
    ),
    // echo spot 插播、visual clue 切圖 gate 與訖點共用同一條掃描線
    onMarkerPassed: (info) => {
      onEchoMarkerPassed(info);
      onVisualClueMarkerPassed(info);
    },
  });

  // Visual Clue 側邊書籤（S8 下半場 V-D）：掃描線在起訖區間內時浮現。
  // 守門：浮動幻影已掛載（探索者+已解鎖+未停用）才觀察；展開中才
  // 渲染書籤，收合時走 dock chip 閃爍提示；觀測者/未解鎖完全不出現。
  const islandState = useIslandRuntimeState();
  const visualsIslandOpen = Boolean(islandState.windows.visuals?.open);
  // resize／裝置旋轉即時重渲染（S8 手動驗收 #9 追加修復，同 IslandHost）
  const desktopViewport = useDesktopIslandViewport();
  const canShowVisualClues =
    desktopViewport && shouldMountIsland(progress, 'visuals');
  const activeVisualClues = useVisualClues({
    pageId: currentId,
    containerRef: contentRef,
    scrollRef,
    contentKey: articleHtml,
    enabled: Boolean(
      canShowVisualClues &&
      currentId &&
      currentPage &&
      articleHtml &&
      !contentLoading &&
      !contentError &&
      !bookmarkGateOpen
    ),
    fogRatioRef,
  });
  // session dedupe 過濾後實際可見的 clue（V-D.31）
  const visibleVisualClues = activeVisualClues.filter(
    (clue) => !dismissedClueIds.has(clue.clueId)
  );

  // 島收合中（已掛載但未展開）且區間內有 clue → dock chip 閃爍提示；
  // 展開瞬間計數歸零（chip 本來也會離開 dock），書籤自動重現
  const clueWaitingCount =
    canShowVisualClues && !visualsIslandOpen ? visibleVisualClues.length : 0;
  useEffect(() => {
    setClueWaitingCount(clueWaitingCount);
  }, [clueWaitingCount]);
  useEffect(() => () => setClueWaitingCount(0), []);

  const beginResumeJump = () => {
    resumeJumpRef.current = true;
    try {
      sessionStorage.setItem(READING_RESUME_JUMP_KEY, '1');
    } catch {
      // sessionStorage 不可用時 ref 仍足以保護當次跳轉。
    }
    const clear = () => {
      resumeJumpRef.current = false;
      try {
        sessionStorage.removeItem(READING_RESUME_JUMP_KEY);
      } catch {
        // no-op
      }
      if (resumeJumpTimerRef.current) {
        clearTimeout(resumeJumpTimerRef.current);
        resumeJumpTimerRef.current = null;
      }
    };
    scrollRef.current?.addEventListener('scrollend', clear, { once: true });
    if (resumeJumpTimerRef.current) clearTimeout(resumeJumpTimerRef.current);
    resumeJumpTimerRef.current = setTimeout(clear, 500);
  };

  useEffect(
    () => () => {
      if (resumeJumpTimerRef.current) clearTimeout(resumeJumpTimerRef.current);
    },
    []
  );

  // 閱讀時間統計（S6，History Island 的簡單統計用）：每次文章停留結束
  // （換頁/離開）時累計**活躍**時間。取 activityWatch 的累計快照相減，
  // 閒置、切分頁、視窗失焦的時間都已在來源端扣掉。
  //
  // S10-4 之前這裡是牆鐘差值配一個 30 分鐘上限——那個上限是掛機灌水的
  // 粗糙補丁（掛機 25 分鐘照樣全額計入），真正的閒置扣除上線後就退休了。
  // 留著會變成第二套判定，而且是比較笨的那套。
  useEffect(() => {
    if (!currentId) return undefined;
    const startActiveMs = getActiveTotalMs();
    return () => {
      getProgressManager().addReadingTime(getActiveTotalMs() - startActiveMs);
    };
  }, [currentId]);

  const flatPages = useMemo(() => flattenTree(tree, []), [tree]);
  const ancestorMap = useMemo(() => buildAncestorMap(tree), [tree]);

  // S9-A Codex #5 → 07/24 擴充：載入子頁時發佈 pageContext（label +
  // chapter/arc 祖先鏈）並更新 document.title——島 header 位置條與釘選
  // pageLabel 由路由解析而來，不從 title 倒推。放在 ancestorMap 之後
  // 才拿得到祖先鏈。
  useSubpageTitle(currentPage?.title ?? null, {
    trail: currentId
      ? (ancestorMap.get(currentId) ?? []).map((n) => n.title).filter(Boolean)
      : [],
  });
  // pageId → node 索引（進度鏈隱藏判定用）
  const pagesById = useMemo(() => {
    const map = new Map<string, PageTreeNode>();
    for (const page of flatPages) map.set(page.id, page);
    return map;
  }, [flatPages]);
  const resolvePageById = (pageId: string) => pagesById.get(pageId);

  // 遺落的書籤：每次「首次讀完一篇」roll 一次出現機率（S6-2）。
  // page-completed 信號只在 completedPageIds 首次新增時發出，
  // 跳章/重讀不會誤觸。
  useEffect(() => {
    const onProgressChange = (event: Event) => {
      const detail = (event as CustomEvent<ProgressChangeDetail>).detail;
      if (detail?.source !== 'page-completed') return;
      rollLostBookmark(detail.state);
    };
    window.addEventListener(PROGRESS_CHANGE_EVENT, onProgressChange);
    return () =>
      window.removeEventListener(PROGRESS_CHANGE_EVENT, onProgressChange);
  }, []);

  // 遺落的書籤測試 hook（S6-3，dev only）：機率制難以手動驗收，
  // 掛 window.__uepLostBookmarkTest 供 console 操作；openGate 事件
  // 直接開啟儀式頁。production build 為 no-op。
  useEffect(() => {
    const unmountBridge = mountLostBookmarkTestBridge();
    const onOpenGate = () => setBookmarkGateOpen(true);
    window.addEventListener(LOST_BOOKMARK_OPEN_GATE_EVENT, onOpenGate);
    return () => {
      unmountBridge();
      window.removeEventListener(LOST_BOOKMARK_OPEN_GATE_EVENT, onOpenGate);
    };
  }, []);

  // 書籤條目的插入錨點：最後閱讀頁所在的 chapter（跟隨閱讀進度，
  // 呼應「書架縫隙」——條目渲染在該 chapter 的樹項下方）
  const lostBookmarkAnchorId = useMemo(() => {
    if (!desktopViewport || !isLostBookmarkVisible(progress)) return null;
    const lastId = progress.lastVisitedPageId;
    if (!lastId) return null;
    const self = pagesById.get(lastId);
    if (!self) return null;
    if (self.pageType === 'chapter') return self.id;
    const chapter = (ancestorMap.get(lastId) || []).find(
      (a) => a.pageType === 'chapter'
    );
    return chapter ? chapter.id : self.id;
  }, [progress, pagesById, ancestorMap, desktopViewport]);

  // Progress tree adapter：把 PageTreeNode 樹接進 gating 的 tree 求值層
  // （effectiveGate / isEffectivelyCompleted 需要 sibling & 父層資訊）。
  // S6 起抽出為 progress/tree 的 buildProgressTreeAdapter 共用實作——
  // History Island 需要同一套求值語意（同層前一個進度頁、父容器繼承、
  // hidden/locked 排除、內容型 pageType 過濾）。
  const progressTree = useMemo<ProgressTreeAdapter>(
    () => buildProgressTreeAdapter(tree),
    [tree]
  );
  const unrestrictedTree = useMemo<ProgressTreeAdapter>(
    () => buildProgressTreeAdapter(sweepRoots),
    [sweepRoots]
  );

  const readablePages = useMemo(
    () =>
      flatPages.filter(
        (page) =>
          page.pageType !== 'page' &&
          !isLocked(page, progress, page.id, progressTree)
      ),
    [flatPages, progress, progressTree]
  );
  const pageLevelNodes = useMemo(
    () => flatPages.filter((page) => page.pageType === 'page'),
    [flatPages]
  );
  const currentIndex = currentId
    ? readablePages.findIndex((page) => page.id === currentId)
    : -1;
  const prevPage = currentIndex > 0 ? readablePages[currentIndex - 1] : null;
  const nextPage =
    currentIndex >= 0 && currentIndex < readablePages.length - 1
      ? readablePages[currentIndex + 1]
      : null;
  // 訪客：閱讀順序上的下一個項目若是遮罩，「下一篇」就指向它（需要登入）
  const followingNode =
    currentIndex >= 0
      ? flatPages
          .slice(flatPages.findIndex((page) => page.id === currentId) + 1)
          .find(
            (page) =>
              page.pageType !== 'page' &&
              // 底下還有可讀子頁的容器不算阻擋
              !(isLoginMask(page) && page.children?.length) &&
              (isLoginMask(page) ||
                !isLocked(page, progress, page.id, progressTree))
          )
      : undefined;
  const nextIsMasked = !!followingNode && isLoginMask(followingNode);
  const passageNode =
    pageLevelNodes.find((page) => page.id === 'history/passage') ||
    pageLevelNodes[0] ||
    null;
  const historyZone = ZONES.find((zone) => zone.id === 'history') || ZONES[0];
  const archNodes = useMemo(
    () =>
      (passageNode?.children || [])
        .filter((node) => node.pageType === 'zone')
        .slice(0, 3),
    [passageNode]
  );

  useEffect(() => {
    // 手機上預設收合側邊欄；桌面尊重 localStorage
    const isMobileNow = window.matchMedia('(max-width: 760px)').matches;
    if (isMobileNow) {
      setSidebarOpen(false);
    } else {
      const storedSidebar = localStorage.getItem(SIDEBAR_STATE_KEY);
      if (storedSidebar === 'closed') setSidebarOpen(false);
    }

    void fetchTree();
  }, []);

  // entity 啟動事件的消費端是 Terminal Island（S7-C 接管；
  // 監聽常駐 IslandHost，經 terminalBridge 轉交）——S4 的 Toast
  // 佔位 effect 已於此拆除。本元件只負責 dispatch（見 handleContentClick）。

  // === URL 路由（useZoneRouter 統一管理 deep link 與 popstate）===
  useZoneRouter({
    routes: [
      {
        param: 'page',
        handler: (value) => {
          // 統一用 slug（不帶 area prefix），同時向後相容帶 prefix 的舊連結
          const requestedId = canonicalizePagePath(
            value.startsWith('history/') ? value : ['history', value].join('/')
          );
          const aliasId = resolvePageAlias(requestedId);
          // 內容樹上確實有新 id 才改用，否則仍照原網址尋頁
          const renamed =
            aliasId !== requestedId && flatPages.some((p) => p.id === aliasId);
          const fullId = renamed ? aliasId : requestedId;
          // 舊網址就地換成新 slug：用 replace，返回鍵才不會退回舊網址
          if (renamed) {
            zoneReplaceUrl({ page: fullId.replace(/^history\//, '') });
          }
          const target = readablePages.find((p) => p.id === fullId);
          if (target) void loadPage(target, false);
          else if (isGuestPresentation()) {
            // 存根沒有 slug，查不到時交給 Worker 判定是否需要登入
            void contentFetch(`${API_BASE}/api/content/${fullId}`, undefined, {
              loginPrompt: true,
            }).finally(() => setNavPending(false));
          }
        },
      },
    ],
    onLanding: () => {
      setCurrentId(null);
      setCurrentPage(null);
      setArticleHtml('');
    },
    treeReady:
      tree.length > 0 &&
      (readablePages.length > 0 || flatPages.some(isLoginMask)),
    setBootNavPending: setNavPending,
  });

  // 目前頁面的閘門重新驗證：loadPage 只在進入時擋，若使用者已在
  // gated 頁內而狀態事後變化（觀測者切回探索者、進度重置、登入合併
  // 後旗標消失），gate 不再滿足時要踢回 landing，不讓內容殘留。
  useEffect(() => {
    if (!currentId) return;
    const node = pagesById.get(currentId);
    if (node && isLocked(node, progress, node.id, progressTree)) {
      setCurrentId(null);
      setCurrentPage(null);
      setArticleHtml('');
      setScrollHint(null);
      clearUrl();
      scrollRef.current?.scrollTo({ top: 0 });
    }
  }, [progress, currentId, pagesById, progressTree]);

  // 孤兒 complete 靜默清理：tree 載入或變動時掃一次，
  // 清除依賴不成立的 completed:* 旗標（測試模式手動蓋、匯入舊資料等）。
  // 鎖定與隱藏是暫時的，不因此清除。sweep 本身冪等，無孤兒時零副作用。
  useEffect(() => {
    if (!pagesById.size) return;
    getProgressManager().sweepOrphanCompletions(progressTree, unrestrictedTree);
  }, [pagesById, progressTree, unrestrictedTree]);

  // 節點狀態轉換動畫：追蹤上次 render 時每個節點的可見鎖定態，
  // progress 變化後比對觸發「露出」與「解鎖」入場動畫。第一次
  // mount 建立基線（不觸發動畫，避免頁面初載時整片亮起）。
  type NodeStatus = 'hidden' | LockKind | 'open';
  const prevStatuses = useRef<Map<string, NodeStatus>>(new Map());
  const [revealAnim, setRevealAnim] = useState<Set<string>>(new Set());
  const [unlockAnim, setUnlockAnim] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (!pagesById.size) return;
    const nextStatuses = new Map<string, NodeStatus>();
    const revealed = new Set<string>();
    const unlocked = new Set<string>();
    const baseline = prevStatuses.current.size === 0;
    for (const page of flatPages) {
      const chainHidden = isProgressionChainHidden(
        page,
        progress,
        resolvePageById,
        page.id,
        progressTree
      );
      const kind = chainHidden
        ? null
        : getLockKind(page, progress, page.id, progressTree);
      const status: NodeStatus = chainHidden ? 'hidden' : (kind ?? 'open');
      nextStatuses.set(page.id, status);
      if (baseline) continue;
      const prev = prevStatuses.current.get(page.id);
      if (prev === 'hidden' && status !== 'hidden') revealed.add(page.id);
      if ((prev === 'progression' || prev === 'flag') && status === 'open')
        unlocked.add(page.id);
    }
    prevStatuses.current = nextStatuses;
    if (revealed.size === 0 && unlocked.size === 0) return;
    setRevealAnim(revealed);
    setUnlockAnim(unlocked);
    // 動畫長度 ≈ 0.9s；動畫結束後清除 class（重複觸發時
    // React 會以新 Set 重掛 class，CSS animation 自然重播）
    const clear = window.setTimeout(() => {
      setRevealAnim(new Set());
      setUnlockAnim(new Set());
    }, 900);
    return () => window.clearTimeout(clear);
  }, [progress, flatPages, progressTree, pagesById]);

  // 載入首頁區塊資料，完成後通知 boot hook 解除動畫
  useEffect(() => {
    contentFetch(`${API_BASE}/api/content/history/homepage`)
      .then((r) => (r.ok ? r.json() : null))
      .then((json: any) => {
        if (!json?.ok || !json.data?.content) return;
        const raw =
          typeof json.data.content === 'string'
            ? JSON.parse(json.data.content)
            : json.data.content;
        if (Array.isArray(raw) && raw.length > 0) {
          setHomepageBlocks(raw.map(fromContentBlock));
        }
      })
      .catch(() => {})
      .finally(() => {
        // 通知 hook homepage 資料已就緒（安全超時由 hook 內部處理）
        markContentReady();
      });
  }, [markContentReady]);

  useEffect(() => {
    if (!contentRef.current) return;
    const root = contentRef.current;

    root.querySelectorAll<HTMLElement>('h2, h3').forEach((heading, index) => {
      if (!heading.id)
        heading.id = slugifyHeading(heading.textContent || '', index);
    });

    // S9-A.3：便條釘選錨點——補段落層級 data-uep-anchor-id
    // （h2/h3 slugify 的 id 是 URL 錨點語意，錨點 id 另一套 data-* 避免衝突）
    ensureContentAnchors(root);

    root
      .querySelectorAll<HTMLElement>('.tabs-container')
      .forEach((container) => {
        const buttons = Array.from(
          container.querySelectorAll<HTMLElement>('.tab-btn')
        );
        const panels = Array.from(
          container.querySelectorAll<HTMLElement>('.tab-panel')
        );
        buttons.forEach((button) => {
          button.addEventListener('click', () => {
            const tab = button.getAttribute('data-tab');
            buttons.forEach((btn) => btn.classList.remove('active'));
            button.classList.add('active');
            panels.forEach((panel) => {
              panel.style.display =
                panel.getAttribute('data-tab') === tab ? 'block' : 'none';
            });
          });
        });
      });
  }, [articleHtml]);

  async function fetchTree() {
    setTreeLoading(true);
    setTreeError(null);

    try {
      const res = await contentFetch(`${API_BASE}/api/content/history/tree`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as {
        ok: boolean;
        data: PageTreeNode[];
        error?: string;
      };
      if (!json.ok) throw new Error(json.error || 'API returned ok=false');

      const visibleRoots = cascadeVisibilityFlags(json.data || []).filter(
        (node) => !isHidden(node)
      );
      setSweepRoots(withoutVisibilityFlags(json.data || []));
      setTree(visibleRoots);
      setExpanded(new Set(visibleRoots.map((node) => node.id)));
    } catch (err) {
      setTreeError(err instanceof Error ? err.message : String(err));
    } finally {
      setTreeLoading(false);
    }
  }

  async function fetchPageById(id: string) {
    const res = await contentFetch(`${API_BASE}/api/content/${id}`, undefined, {
      loginPrompt: true,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = (await res.json()) as {
      ok: boolean;
      data: Page;
      error?: string;
    };
    if (!json.ok) throw new Error(json.error || 'API returned ok=false');
    return json.data;
  }

  async function loadPage(node: PageTreeNode, pushState = true) {
    // 閘門守衛：所有導航路徑（tree、zone tabs、文內連結、breadcrumb、
    // prev/next、deep link）都收斂到這裡，鎖定頁一律擋下。
    // tree/prev/next 各自有 UI 層排除，這裡是統一的最後防線。
    if (isLoginMask(node)) {
      requestLogin();
      return;
    }
    if (isLocked(node, progress, node.id, progressTree)) return;

    // 遺落的書籤：條目浮現時導航到「其他」頁面 = 忽視 → 消失並重置機率
    // （S6-2 定案）。回到同一頁（重新整理的 deep link）不算忽視。
    // 儀式頁若開著則一併關閉。
    setBookmarkGateOpen(false);
    const progressSnapshot = getProgressManager().getState();
    if (node.id !== progressSnapshot.lastVisitedPageId) {
      dismissLostBookmark(progressSnapshot);
    }

    // 導航前先儲存當前頁面的滾動位置。chapter 頁是目錄性質不應留紀錄，
    // 順手也把先前殘留清除，避免使用者切換視角後回到過期位置。
    const prevPageType = currentId
      ? pagesById.get(currentId)?.pageType
      : undefined;
    if (currentId && prevPageType !== 'chapter') {
      saveScroll(currentId);
    } else if (currentId) {
      clearSavedPosition(currentId);
    } else {
      saveScroll('landing');
    }
    setScrollHint(null);

    if (node.pageType === 'page') {
      setCurrentId(null);
      setCurrentPage(null);
      setArticleHtml('');
      clearUrl();
      // landing 頁不做滾動恢復提示，直接回頂
      scrollRef.current?.scrollTo({ top: 0 });
      if (node.children.length) {
        setExpanded((prev) => new Set([...prev, node.id]));
      }
      // deep link 進入 landing 頁時也要解除 boot pending
      setNavPending(false);
      return;
    }

    setCurrentId(node.id);
    setCurrentPage(null);
    setContentLoading(true);
    setContentError(null);
    setArticleHtml('');
    setZoneActiveTab(null);

    const ancestors = ancestorMap.get(node.id) || [];
    setExpanded(
      (prev) => new Set([...prev, ...ancestors.map((item) => item.id), node.id])
    );

    try {
      const page = await fetchPageById(node.id);
      setCurrentPage(page);
      setArticleHtml(renderHistoryBlocks(page.content));
      // 記錄最後造訪頁（S6-2 續讀顯示；與掃描線 pageMarkers 無關）
      getProgressManager().markPageVisited(node.id);
      // 一律先回到頂部，若有已儲存位置則在滾動軸顯示標記。
      // session 內用精確 scroll 位置；跨 session fallback 到
      // 掃描線 lastMarkerIdx 對應的標記點位置。
      scrollRef.current?.scrollTo({ top: 0 });
      const saved = getSavedPosition(node.id);
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          const el = scrollRef.current;
          if (!el) return;
          const targetTop = saved ?? resolveResumeTop(node.id, el);
          if (targetTop == null || targetTop <= 0) return;
          const scrollable = el.scrollHeight - el.clientHeight;
          const pct = scrollable > 0 ? (targetTop / scrollable) * 100 : 0;
          setScrollHint({ targetTop, pct: Math.min(pct, 95) });
        });
      });

      if (pushState) zonePushUrl({ page: node.id.replace(/^history\//, '') });
    } catch (err) {
      setContentError(err instanceof Error ? err.message : String(err));
    } finally {
      setContentLoading(false);
      setTransitionKey((k) => k + 1);
      setNavPending(false);
    }
  }

  /**
   * 跨 session 續讀，依完成狀態分流（S10-2）：
   *
   * | 頁面狀態 | 目標 | 依據 |
   * |---|---|---|
   * | 未完成（有迷霧） | 迷霧線＝最遠合法進度 | `fogRatio` |
   * | 已完成（重讀） | 上次停在哪 | `lastMarkerIdx` |
   *
   * 兩者對應互斥的狀態，各自都是該狀態下唯一有意義的答案：沒讀完的
   * 頁面「上次停在哪」不重要（讀者要的是接著往下推迷霧），讀完的頁面
   * 「最遠進度」永遠是文末（沒有資訊量）。
   */
  function resolveResumeTop(
    pageId: string,
    scrollEl: HTMLElement
  ): number | null {
    const state = getProgressManager().getState();
    if (!state.completedPageIds.includes(pageId)) {
      const fog = state.fogRatio[pageId] ?? 0;
      if (fog <= 0 || fog >= 1) return null;
      const top = ratioToScrollTop(
        fog,
        scrollEl.clientHeight,
        scrollEl.scrollHeight
      );
      return top > 0 ? top : null;
    }
    const idx = resolveResumeMarkerIdx(state, pageId);
    if (idx == null || !contentRef.current) return null;
    const marker = collectMarkers(contentRef.current)[idx];
    if (!marker) return null;
    const top =
      (marker.el as HTMLElement).getBoundingClientRect().top -
      scrollEl.getBoundingClientRect().top +
      scrollEl.scrollTop -
      120; // 標記點上方預留呼吸空間
    return top > 0 ? top : null;
  }

  function toggleSidebar() {
    setSidebarOpen((prev) => {
      const next = !prev;
      localStorage.setItem(SIDEBAR_STATE_KEY, next ? 'open' : 'closed');
      return next;
    });
  }

  function onArticleClick(event: React.MouseEvent<HTMLDivElement>) {
    const target = event.target as HTMLElement;

    // 已解鎖的 entity 標記：dispatch 啟動事件（浮島消費；S4 為 Toast 佔位）
    const entityEl = target.closest<HTMLElement>(`[${UEP_ENTITY_ACTIVE_ATTR}]`);
    if (entityEl) {
      event.preventDefault();
      dispatchEntityActivate(entityEl, currentId ?? undefined);
      return;
    }

    const navCard = target.closest<HTMLElement>('.content-card[data-nav-ref]');
    if (navCard) {
      const ref = navCard.dataset.navRef || '';
      const canonicalRef = resolvePageAlias(
        canonicalizePagePath(ref.replace(/\/$/, ''))
      );
      const match = flatPages.find(
        (page) =>
          page.id.endsWith(`/${canonicalRef}`) ||
          page.slug.endsWith(`/${canonicalRef}`) ||
          page.slug === canonicalRef
      );
      if (match && match.pageType !== 'page') {
        event.preventDefault();
        void loadPage(match);
      }
      return;
    }

    const link = target.closest<HTMLAnchorElement>('a[href]');
    if (!link || !currentId) return;

    const href = link.getAttribute('href') || '';
    if (
      href.startsWith('http') ||
      href.startsWith('#') ||
      href.startsWith('mailto:') ||
      href.startsWith('javascript:')
    )
      return;

    // 處理編輯器插入的內部頁面連結（@page:{pageId} 格式）
    if (href.startsWith('@page:')) {
      const pageId = resolvePageAlias(href.slice(6));
      const target = flatPages.find((p) => isSamePagePath(p.id, pageId));
      if (target && target.pageType !== 'page') {
        event.preventDefault();
        void loadPage(target);
      }
      return;
    }

    const resolved = resolveInternalLink(currentId, href, flatPages);
    if (resolved && resolved.pageType !== 'page') {
      event.preventDefault();
      void loadPage(resolved);
    }
  }

  /** entity 標記的鍵盤可及性：Enter / Space 等同點擊 */
  function onArticleKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const target = event.target as HTMLElement;
    if (!target.hasAttribute(UEP_ENTITY_ACTIVE_ATTR)) return;
    event.preventDefault();
    dispatchEntityActivate(target, currentId ?? undefined);
  }

  function toggleNode(id: string) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function returnToLanding() {
    // 目錄性質頁面（chapter）不記憶位置
    const prevPageType = currentId
      ? pagesById.get(currentId)?.pageType
      : undefined;
    if (currentId && prevPageType !== 'chapter') {
      saveScroll(currentId);
    } else if (currentId) {
      clearSavedPosition(currentId);
    } else {
      saveScroll('landing');
    }
    setScrollHint(null);
    setCurrentId(null);
    setCurrentPage(null);
    setArticleHtml('');
    setTransitionKey((k) => k + 1);
    clearUrl();
    scrollRef.current?.scrollTo({ top: 0 });
  }

  function isNodeVisible(node: PageTreeNode) {
    if (!query.trim()) return true;
    const needle = query.trim().toLowerCase();
    return (
      node.title.toLowerCase().includes(needle) ||
      node.slug.toLowerCase().includes(needle) ||
      node.children.some(isNodeVisible)
    );
  }

  function renderTree(nodes: PageTreeNode[], depth = 0): React.ReactNode {
    return nodes
      .filter((node) => !isHidden(node) && isNodeVisible(node))
      .flatMap((node) => {
        // 進度鏈隱藏：依賴頁本身仍鎖定的進度鎖頁面不顯示（循序漸進）
        if (
          isProgressionChainHidden(
            node,
            progress,
            resolvePageById,
            node.id,
            progressTree
          )
        ) {
          return [];
        }
        const children = (node.children || []).filter(
          (child) => !isHidden(child)
        );
        if (node.pageType === 'page' || node.pageType === 'homepage') {
          return renderTree(children, depth);
        }

        const hasChildren = children.length > 0;
        const masked = isLoginMask(node);
        const isExpanded =
          // 遮罩容器底下的公開頁要直接看得到
          (masked && hasChildren) ||
          expanded.has(node.id) ||
          Boolean(query.trim());
        const isCurrent = node.id === currentId;
        // 鎖定三態：static 原樣🔒 / progression 標題模糊 / flag 標題遮蔽
        const lockKind = getLockKind(node, progress, node.id, progressTree);
        const nodeLocked = lockKind !== null;
        // 鎖定容器不展開子樹（子節點已於下方 render 中 guard），
        // 一併收起 chevron 免得只按下無反應。
        const showChevron = hasChildren && !nodeLocked;

        if (masked) {
          return (
            <div className="history-tree-item" data-depth={depth} key={node.id}>
              <div className="history-tree-row">
                <span className="history-tree-spacer" />
                <LoginMask
                  variant="row"
                  className="history-tree-mask"
                  style={{ paddingLeft: `${Math.min(depth, 5) * 10 + 8}px` }}
                />
              </div>
              {hasChildren && (
                <div className="history-tree-children">
                  {renderTree(children, depth + 1)}
                </div>
              )}
            </div>
          );
        }

        const revealed = revealAnim.has(node.id);
        const unlocked = unlockAnim.has(node.id);
        const treeItem = (
          <div
            className={`history-tree-item${revealed ? ' is-revealed' : ''}${unlocked ? ' is-unlocked' : ''}`}
            data-depth={depth}
            key={node.id}
          >
            <div className="history-tree-row">
              {showChevron ? (
                <button
                  className="history-tree-chevron"
                  type="button"
                  aria-expanded={isExpanded}
                  aria-label={`${isExpanded ? '收合' : '展開'} ${node.title}`}
                  onClick={() => toggleNode(node.id)}
                >
                  {isExpanded ? '−' : '+'}
                </button>
              ) : (
                <span className="history-tree-spacer" />
              )}
              <button
                type="button"
                className={`history-tree-link ${isCurrent ? 'is-current' : ''}`}
                style={{
                  paddingLeft: `${Math.min(depth, 5) * 10 + 8}px`,
                  opacity: lockKind === 'static' ? 0.45 : undefined,
                  cursor: nodeLocked ? 'not-allowed' : undefined,
                }}
                onClick={() => {
                  if (!nodeLocked) void loadPage(node);
                }}
                disabled={nodeLocked}
              >
                {lockKind === 'static' ? (
                  <span className="history-tree-kind" style={{ opacity: 0.6 }}>
                    🔒
                  </span>
                ) : lockKind === 'progression' ? (
                  <span className="history-tree-kind" style={{ opacity: 0.6 }}>
                    ◌
                  </span>
                ) : lockKind === 'flag' ? (
                  <span className="history-tree-kind" style={{ opacity: 0.6 }}>
                    ❖
                  </span>
                ) : (
                  renderIcon(
                    node.metadata?.icon as string,
                    14,
                    'history-tree-icon'
                  ) || (
                    <span className="history-tree-kind">
                      {pageTypeLabel(node.pageType)}
                    </span>
                  )
                )}
                {lockKind === 'flag' ? (
                  <span className="history-tree-title history-tree-title--veiled">
                    ？？？
                  </span>
                ) : (
                  <span
                    className={`history-tree-title${
                      lockKind === 'progression'
                        ? ' history-tree-title--blurred'
                        : ''
                    }`}
                  >
                    {node.title}
                  </span>
                )}
              </button>
            </div>
            {hasChildren && isExpanded && !nodeLocked && (
              <div className="history-tree-children">
                {renderTree(children, depth + 1)}
              </div>
            )}
          </div>
        );

        // 遺落的書籤（S6-2）：條目插在最後閱讀頁所在 chapter 的下方縫隙
        if (node.id === lostBookmarkAnchorId) {
          return [treeItem, renderLostBookmarkEntry(depth)];
        }
        return treeItem;
      });
  }

  /** 「一張遺落的書籤」導航樹條目：特殊樣式，點擊開啟儀式頁 */
  function renderLostBookmarkEntry(depth: number) {
    return (
      <div
        className="history-tree-item history-tree-item--bookmark"
        data-depth={depth}
        key="lost-bookmark-entry"
      >
        <div className="history-tree-row">
          <span className="history-tree-spacer" />
          <button
            type="button"
            className={`history-tree-link history-tree-bookmark${bookmarkGateOpen ? ' is-current' : ''}`}
            style={{ paddingLeft: `${Math.min(depth, 5) * 10 + 8}px` }}
            onClick={() => setBookmarkGateOpen(true)}
            title="書架的縫隙裡，似乎夾著什麼……"
          >
            <span className="history-tree-kind" aria-hidden>
              🔖
            </span>
            <span className="history-tree-title">一張遺落的書籤</span>
          </button>
        </div>
      </div>
    );
  }

  /** 儀式完成：解鎖旅程之書並回到閱讀（內容區本來就停在上次閱讀頁）。
   *  解鎖收束的內容全在 `openLostBookmark`，這裡只負責關掉儀式頁 */
  function handleLostBookmarkOpen() {
    openLostBookmark();
    setBookmarkGateOpen(false);
  }

  const crumbs = currentId
    ? (
        [
          ...(ancestorMap.get(currentId) || []),
          flatPages.find((page) => page.id === currentId),
        ].filter(Boolean) as PageTreeNode[]
      ).filter((page) => page.pageType !== 'page' && !isLoginMask(page))
    : [];

  // Zone 分頁目錄（從 metadata.zoneTabs 讀取）
  const zoneTabsData = useMemo(() => {
    if (currentPage?.pageType !== 'zone' || !currentPage.metadata?.zoneTabs)
      return [] as { label: string; items: string[] }[];
    return currentPage.metadata.zoneTabs as {
      label: string;
      items: string[];
    }[];
  }, [currentPage]);
  const activeZoneTabIdx =
    zoneActiveTab !== null &&
    zoneActiveTab >= 0 &&
    zoneActiveTab < zoneTabsData.length
      ? zoneActiveTab
      : zoneTabsData.length > 0
        ? 0
        : -1;
  const zoneTabItems = useMemo(() => {
    if (activeZoneTabIdx < 0) return [] as PageTreeNode[];
    const tab = zoneTabsData[activeZoneTabIdx];
    return (tab?.items || [])
      .map((id: string) => flatPages.find((p) => p.id === id))
      .filter(Boolean) as PageTreeNode[];
  }, [activeZoneTabIdx, zoneTabsData, flatPages]);

  // 頁面空狀態：以全部分頁的項目合計判定——任一分頁有可見項目就不蓋，
  // 告示牌會連分頁列一起蓋住，只在所有分頁都沒東西可看時出現。
  // hidden 項目在 flatPages 已被剔除（視同不存在），進度鏈隱藏的項目仍屬
  // 「存在但未解鎖」。
  const zoneTabEmptyKind = useMemo(() => {
    if (treeLoading || contentLoading || contentError || !currentPage)
      return null;
    if (zoneTabsData.length === 0) return null;
    const ids = new Set(zoneTabsData.flatMap((tab) => tab?.items || []));
    const items = [...ids]
      .map((id) => flatPages.find((p) => p.id === id))
      .filter(Boolean) as PageTreeNode[];
    return resolveZoneEmptyState(
      items,
      (child) => getLockKind(child, progress, child.id, progressTree) === null
    );
  }, [
    treeLoading,
    contentLoading,
    contentError,
    currentPage,
    zoneTabsData,
    flatPages,
    progress,
    progressTree,
  ]);

  return (
    <ReaderShell zoneId="history" className="history-reader">
      {/* 休息提醒：判定全在 hook 內，這裡只是讓它落在提示層的 context 範圍
          內——ReaderNudgeProvider 掛在 ReaderShell 裡，而 HistoryReader 是
          ReaderShell 的父元件 */}
      <RestReminder />

      {/* 入場動畫 — 墨韻暈染 */}
      <div
        aria-hidden="true"
        className={`hist-boot ${contentReady ? 'is-ready' : ''}`}
      >
        <div className="hist-boot-ink hist-boot-ink--1" />
        <div className="hist-boot-ink hist-boot-ink--2" />
        <div className="hist-boot-ink hist-boot-ink--3" />
        <div className="hist-boot-ink hist-boot-ink--4" />
        <div className="hist-boot-drip hist-boot-drip--1" />
        <div className="hist-boot-drip hist-boot-drip--2" />
        <div className="hist-boot-stroke" />
        <ZoneBootArt zoneId="history" />
      </div>

      <div className="history-main">
        <ZoneAtmosphere zone={historyZone} intensity="subtle" />
        <div className="history-atmosphere" aria-hidden="true">
          {Array.from({ length: 12 }, (_, index) => {
            // 每個字一個固定但不同的 peak opacity（0.18–0.32）
            const peak = 0.18 + ((index * 7 + 3) % 15) / 100;
            return (
              <span
                key={index}
                style={
                  {
                    left: `${(index * 47) % 100}%`,
                    top: `${(index * 31) % 100}%`,
                    animationDelay: `${(index * 0.7) % 12}s`,
                    animationDuration: `${22 + (index % 9)}s`,
                    '--peak': peak,
                  } as React.CSSProperties
                }
              >
                {['史', '錄', '門', '章', '頁'][index % 5]}
              </span>
            );
          })}
        </div>

        <aside className={`history-sidebar ${sidebarOpen ? '' : 'is-closed'}`}>
          <div className="history-sidebar-head">
            <div>
              <div className="history-kicker">Volume I · HISTORY</div>
              <button
                className="history-sidebar-title"
                type="button"
                onClick={returnToLanding}
              >
                歷史典藏庫
              </button>
            </div>
            <button
              className="history-icon-button"
              type="button"
              onClick={toggleSidebar}
              aria-label="收合目錄"
            >
              ×
            </button>
          </div>

          <label className="history-search">
            <span>Search</span>
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜尋章節、段落..."
            />
          </label>

          <nav className="history-tree" aria-label="歷史典藏庫目錄">
            {treeLoading && (
              <ZoneStateDisplay kind="loading" message="正在讀取目錄..." />
            )}
            {treeError && (
              <ZoneStateDisplay
                kind="error"
                message={`目錄讀取失敗：${treeError}`}
                onRetry={() => void fetchTree()}
              />
            )}
            {!treeLoading && !treeError && renderTree(tree)}
          </nav>
        </aside>

        {/* 手機端側邊欄打開時的背景模糊遮罩 */}
        {sidebarOpen && (
          <div
            className="history-sidebar-backdrop"
            onClick={toggleSidebar}
            aria-hidden="true"
          />
        )}

        {!sidebarOpen && (
          <button
            className="history-sidebar-peek"
            type="button"
            onClick={toggleSidebar}
          >
            目錄
          </button>
        )}

        {/* 滾動軸旁的「上次閱讀位置」標記——掛在 .history-main（不滾動）
            而非滾動容器內，top:% 對映可視高度，像滾動軸上的書籤不隨內容捲動 */}
        {scrollHint && (
          <button
            type="button"
            className={`history-scroll-marker${scrollHint.leaving ? ' is-leaving' : ''}`}
            style={{ top: `${scrollHint.pct}%` }}
            title="回到上次閱讀位置"
            onClick={() => {
              if (scrollHint.leaving) return;
              beginResumeJump();
              scrollRef.current?.scrollTo({
                top: scrollHint.targetTop,
                behavior: 'smooth',
              });
              if (currentId) clearSavedPosition(currentId);
              // 播放消失動畫後移除
              setScrollHint((prev) =>
                prev ? { ...prev, leaving: true } : null
              );
              setTimeout(() => setScrollHint(null), 350);
            }}
          >
            <span className="history-scroll-marker-line" />
            <span className="history-scroll-marker-label">上次位置 ▸</span>
          </button>
        )}

        {/* Visual Clue 側邊插卡（V-D，#6 重新設計）：掛在不滾動的
            .history-main，內縮至文章右側留白、連接線探向內文右緣；
            多 clue 折疊成一疊 hover 展開。島展開中才渲染（收合走
            dock chip 提示） */}
        {visualsIslandOpen && (
          <VisualClueBookmarks
            clues={visibleVisualClues}
            onClueClick={handleVisualClueClick}
          />
        )}

        <div className="history-content" ref={scrollRef}>
          {/* rush prevention 迷霧（S10-2）：只在未完成、迷霧未散盡的
              文章頁掛載——已完成／短文／散盡時連 DOM 都不該存在 */}
          {fogRatio < 1 &&
            currentId &&
            articleHtml &&
            !contentLoading &&
            !bookmarkGateOpen && (
              <HistoryFogOverlay
                /* 換頁重掛：邊界補間不能從上一頁的位置滑過來 */
                key={currentId}
                ratio={fogRatio}
                scrollRef={scrollRef}
                flowRef={flowRef}
                contentKey={articleHtml}
              />
            )}
          <div
            key={transitionKey}
            ref={flowRef}
            className="history-page-transition"
          >
            {bookmarkGateOpen ? (
              /* 遺落的書籤儀式頁（S6-2）：暫時佔據內容區，
                 完成或導航離開後回到原本的頁面 */
              <LostBookmarkGate onOpen={handleLostBookmarkOpen} />
            ) : !currentId ? (
              <section className="history-landing">
                <div className="history-landing-inner">
                  {homepageBlocks.length > 0 ? (
                    /* ── 資料驅動：按區塊順序渲染 ── */
                    homepageBlocks.map((block) => {
                      if (block.hidden) return null;
                      switch (block.type) {
                        case 'zone-header': {
                          const d = block.data as ZoneHeaderData;
                          return (
                            <div key={block.id}>
                              <div className="history-kicker">
                                History / Passage
                              </div>
                              <h2 className="history-zone-title">{d.title}</h2>
                              {d.subtitle && <p>{d.subtitle}</p>}
                            </div>
                          );
                        }
                        case 'uep-dialogue': {
                          const items = block.data as UepDialogueItem[];
                          return (
                            <div key={block.id} className="history-uep-note">
                              {items.map((d, i) => (
                                <UepDialogue
                                  key={i}
                                  text={d.text}
                                  side={d.side}
                                  effects={d.effects as any}
                                />
                              ))}
                            </div>
                          );
                        }
                        case 'archway-grid': {
                          const cards = (block.data as { cards: ArchwayCard[] })
                            .cards;
                          return (
                            <div key={block.id} className="history-arch-grid">
                              {archNodes.map((node, index) => {
                                if (isLoginMask(node)) {
                                  return (
                                    <LoginMask
                                      key={node.id}
                                      className="history-arch-card"
                                    />
                                  );
                                }
                                const card = cards[index];
                                const isLocked = card && card.state !== 'open';
                                return (
                                  <button
                                    className={`history-arch-card ${isLocked ? 'is-locked' : ''}`}
                                    type="button"
                                    key={node.id}
                                    onClick={(e) => {
                                      if (isLocked) {
                                        // 紅光閃爍表示不可用
                                        const el = e.currentTarget;
                                        el.classList.add('is-denied');
                                        setTimeout(
                                          () =>
                                            el.classList.remove('is-denied'),
                                          600
                                        );
                                        return;
                                      }
                                      void loadPage(node);
                                    }}
                                    style={
                                      isLocked
                                        ? {
                                            filter: 'grayscale(1)',
                                            opacity: 0.55,
                                          }
                                        : undefined
                                    }
                                  >
                                    <span className="history-arch-index">
                                      {card?.tag ||
                                        ['U', 'E', 'P'][index] ||
                                        String(index + 1).padStart(2, '0')}
                                    </span>
                                    <span className="history-arch-title">
                                      {card?.name || node.title}
                                    </span>
                                    <span className="history-arch-meta">
                                      {card?.stateLabel ||
                                        `${node.children.length} entries / ${pageTypeLabel(node.pageType)}`}
                                    </span>
                                  </button>
                                );
                              })}
                            </div>
                          );
                        }
                        case 'hint-box': {
                          const text = (block.data as { text: string }).text;
                          return (
                            <div
                              key={block.id}
                              style={{
                                marginTop: 28,
                                padding: '14px 18px',
                                borderLeft: `3px solid ${historyZone.main}60`,
                                background: 'var(--bg-soft)',
                                fontFamily: 'var(--font-serif-tc)',
                                fontSize: 14,
                                color: 'var(--ink-soft)',
                                fontStyle: 'italic',
                                lineHeight: 1.8,
                              }}
                            >
                              {text}
                            </div>
                          );
                        }
                        case 'rich-text': {
                          const html = (block.data as { html: string }).html;
                          return (
                            <React.Fragment key={block.id}>
                              {renderHtmlWithUep(
                                html,
                                block.id,
                                'history-prose history-landing-prose'
                              )}
                            </React.Fragment>
                          );
                        }
                        default:
                          return null;
                      }
                    })
                  ) : treeError ? (
                    /* ── homepage 區塊未就緒：目錄讀取失敗時顯示錯誤 ── */
                    <div className="history-state">
                      目錄讀取失敗：{treeError}
                    </div>
                  ) : (
                    /* ── homepage 區塊載入中 ── */
                    <div className="history-state">正在讀取三向通道...</div>
                  )}
                </div>
              </section>
            ) : (
              <section className="history-reading">
                <ZoneBreadcrumb
                  segments={crumbs.map((crumb) => ({
                    label: crumb.title,
                    onClick: () => void loadPage(crumb),
                  }))}
                  color="var(--history-main)"
                  bordered
                />

                {/* 空狀態告示牌蓋住麵包屑以下的主內容區（文章與分頁目錄），
                    前後篇導航留在外面 */}
                <ZoneEmptyOverlay
                  kind={zoneTabEmptyKind}
                  seed={`history:${currentPage?.id ?? ''}`}
                  accent="var(--history-main)"
                >
                  <article className="history-article">
                    {contentLoading && (
                      <ZoneStateDisplay
                        kind="loading"
                        message="正在讀取內容..."
                        large
                      />
                    )}
                    {contentError && (
                      <ZoneStateDisplay
                        kind="error"
                        message={`內容讀取失敗：${contentError}`}
                        onRetry={
                          currentId
                            ? () => {
                                const node = flatPages.find(
                                  (page) => page.id === currentId
                                );
                                if (node) void loadPage(node);
                              }
                            : undefined
                        }
                        large
                      />
                    )}
                    {!contentLoading && !contentError && currentPage && (
                      <>
                        <header className="history-article-head">
                          <h2 className="history-article-title">
                            {renderIcon(
                              currentPage.metadata?.icon as string,
                              24,
                              'history-article-icon'
                            )}
                            {currentPage.title}
                          </h2>
                          {typeof currentPage.metadata?.description ===
                            'string' && (
                            <p>{currentPage.metadata.description}</p>
                          )}
                        </header>
                        <div
                          ref={contentRef}
                          onClick={onArticleClick}
                          onKeyDown={onArticleKeyDown}
                          {...entityDrag.handlers}
                        >
                          {renderInteractiveHtml(
                            articleHtml ||
                              '<p class="empty-notice">這篇內容目前是空的。</p>',
                            progress,
                            'article',
                            'history-prose',
                            isEntityRefUnlocked
                          )}
                        </div>
                        {entityDrag.ghost}
                        {/* 掃描線文末哨兵：通過 = 讀完整篇 */}
                        <div
                          ref={scanSentinelRef}
                          className="history-scan-sentinel"
                          aria-hidden="true"
                        />
                        {/* Chapter 頁自動時間軸目錄（列出 arc 子項依進度狀態呈現）。
                          arc 頁本身已是故事段落層，section 目錄由左側 tree 處理，
                          不再重複注入目錄——2026-07-03 修 #12。 */}
                        {currentPage.pageType === 'chapter' &&
                          (() => {
                            const containerNode = pagesById.get(currentPage.id);
                            if (!containerNode) return null;
                            return (
                              <ChapterTimeline
                                containerNode={containerNode}
                                childType="arc"
                                progress={progress}
                                progressTree={progressTree}
                                resolvePageById={resolvePageById}
                                onNavigate={(child) =>
                                  void loadPage(child as PageTreeNode)
                                }
                                currentId={currentId}
                              />
                            );
                          })()}
                      </>
                    )}
                  </article>

                  {/* Zone 分頁目錄（從 metadata 讀取） */}
                  {zoneTabsData.length > 0 && (
                    <div className="history-zone-tabs">
                      <div className="history-zone-tabs-bar">
                        {zoneTabsData.map((tab, i) => (
                          <button
                            key={i}
                            type="button"
                            className={`history-zone-tab ${activeZoneTabIdx === i ? 'active' : ''}`}
                            onClick={() => setZoneActiveTab(i)}
                          >
                            {tab.label}
                          </button>
                        ))}
                      </div>
                      <div className="history-zone-tabs-body">
                        {zoneTabItems.length === 0 ? (
                          <div className="history-zone-tabs-empty">
                            此分頁下尚無內容
                          </div>
                        ) : (
                          <ul className="history-zone-tab-list">
                            {zoneTabItems
                              .filter(
                                (child) =>
                                  !isProgressionChainHidden(
                                    child,
                                    progress,
                                    resolvePageById,
                                    child.id,
                                    progressTree
                                  )
                              )
                              .map((child) => {
                                const childKind = getLockKind(
                                  child,
                                  progress,
                                  child.id,
                                  progressTree
                                );
                                const childLocked = childKind !== null;
                                return (
                                  <li key={child.id}>
                                    <button
                                      type="button"
                                      className="history-zone-tab-link"
                                      style={
                                        childKind === 'static'
                                          ? {
                                              opacity: 0.45,
                                              cursor: 'not-allowed',
                                            }
                                          : childLocked
                                            ? { cursor: 'not-allowed' }
                                            : undefined
                                      }
                                      disabled={childLocked}
                                      onClick={() => void loadPage(child)}
                                    >
                                      {childLocked ? (
                                        <span className="history-zone-tab-link-icon">
                                          {childKind === 'static'
                                            ? '🔒'
                                            : childKind === 'progression'
                                              ? '◌'
                                              : '❖'}
                                        </span>
                                      ) : (
                                        renderIcon(
                                          child.metadata?.icon as string,
                                          14,
                                          'history-zone-tab-link-icon'
                                        ) || null
                                      )}
                                      {childKind === 'flag' ? (
                                        <span className="history-tree-title--veiled">
                                          ？？？
                                        </span>
                                      ) : (
                                        <span
                                          className={
                                            childKind === 'progression'
                                              ? 'history-tree-title--blurred'
                                              : undefined
                                          }
                                        >
                                          {child.title}
                                        </span>
                                      )}
                                    </button>
                                  </li>
                                );
                              })}
                          </ul>
                        )}
                      </div>
                    </div>
                  )}
                </ZoneEmptyOverlay>

                <ZonePrevNext
                  prev={
                    prevPage
                      ? {
                          title: prevPage.title,
                          onClick: () => void loadPage(prevPage),
                        }
                      : null
                  }
                  next={
                    nextIsMasked
                      ? {
                          title: '需要登入',
                          onClick: () => requestLogin(),
                        }
                      : nextPage
                        ? {
                            title: nextPage.title,
                            onClick: () => void loadPage(nextPage),
                          }
                        : null
                  }
                  accentColor="var(--history-main)"
                />
              </section>
            )}
          </div>
        </div>
      </div>
    </ReaderShell>
  );
}
