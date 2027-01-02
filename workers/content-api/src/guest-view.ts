/**
 * 訪客視圖：把資料庫列轉成訪客可見的回應。
 *
 * 所有輸出欄位以白名單重建；內文清洗失敗或仍有殘留時整段不回。
 */

import {
  createGuestContext,
  type ConceptsGuestPage,
  type GuestContext,
} from './guest-context';
import { isReadableRow, NO_GATES, type GuestGates } from './guest-readable';
import { dropForeignNarration, publicNarrationMeta } from './narration-keys';
import { createIdMasker } from './viewer-access';
import type { GuestFlags } from './guest-gate';
import { guestImages, guestSpoilerLevel } from './guest-zones';
import {
  applyCascade,
  cascadeRows,
  isExcludedRow,
  isHiddenMeta,
  parseMetadata,
  resolveAncestors,
} from './visibility';
import type { Env, PageRow } from './types';

type Dict = Record<string, unknown>;

/** 投影需要的欄位（不含 content） */
export const GUEST_ROW_COLS =
  'id, area, title, slug, sort_order, status, source_file, parent_id, depth, page_type, metadata, updated_at, deleted_at, is_public';

function isDict(value: unknown): value is Dict {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export { isReadableRow, NO_GATES, type GuestGates };

export async function readableConceptsIds(
  context: GuestContext
): Promise<ReadonlySet<string>> {
  return new Set((await context.concepts()).keys());
}

// ===== 跨頁引用的解析 =====

export interface GuestRefs {
  /** 訪客可讀的頁面 id */
  has(pageId: string): boolean;
  /** History 導覽卡的 `data-nav-ref` 是否指向可讀頁面 */
  hasNavRef(ref: string): boolean;
  /** 置物空間房間圖的 `slug` 是否指向可讀頁面 */
  hasStorageSlug(slug: string): boolean;
  /** 網址是否為本站的某一個內容頁（路徑本身就帶著 slug） */
  isSitePageUrl(url: string): boolean;
}

const AREA_PATH = 'history|echoes|visuals|concepts|storage|portal';
/** 各區首頁恆公開，指向它們的路徑不帶任何頁面資訊 */
const AREA_ROOT_PATH = new RegExp(`^/(?:(?:${AREA_PATH})/?)?$`);
const AREA_PAGE_PATH = new RegExp(`^/((?:${AREA_PATH})/[^?#]+?)/?$`);
/** 網址任一處帶出「區域名/頁面」或區域首頁加查詢字串 */
const PAGE_REFERENCE = new RegExp(
  `(?:^|[/=])(?:${AREA_PATH})(?:/[^/?#&]|/?\\?)`,
  'i'
);

/** 本站網域沿用 CORS 允許清單（`*.` 代表任意子網域） */
function siteHostMatcher(allowedOrigins: string): (host: string) => boolean {
  const hosts = allowedOrigins
    .split(',')
    .map((origin) =>
      origin
        .trim()
        .replace(/^[a-z]+:\/\//i, '')
        .toLowerCase()
    )
    .filter(Boolean);
  return (host) =>
    hosts.some((allowed) =>
      allowed.startsWith('*.')
        ? host.endsWith(allowed.slice(1))
        : host === allowed
    );
}

export function guestRefsFromRows(
  rows: PageRow[],
  allowedOrigins = '',
  gates: GuestGates = NO_GATES
): GuestRefs {
  const readable = rows.filter((row) => isReadableRow(row, gates));
  const ids = new Set(readable.map((row) => row.id));
  const isSiteHost = siteHostMatcher(allowedOrigins);
  return {
    has: (pageId) => ids.has(pageId),
    hasNavRef: (ref) => {
      const target = ref.replace(/\/$/, '');
      if (!target) return false;
      return readable.some(
        (row) =>
          row.area === 'history' &&
          (row.slug === target ||
            row.slug.endsWith(`/${target}`) ||
            row.id.endsWith(`/${target}`))
      );
    },
    hasStorageSlug: (slug) =>
      readable.some((row) => row.area === 'storage' && row.slug === slug),
    isSitePageUrl: (value) => {
      try {
        const url = new URL(value);
        if (!isSiteHost(url.host.toLowerCase())) return false;
        return PAGE_REFERENCE.test(
          decodeURIComponent(url.pathname + url.search)
        );
      } catch {
        return true;
      }
    },
  };
}

/** 所有區域的投影欄位；跨頁引用可能指向任何一區 */
export async function loadGuestRows(db: D1Database): Promise<PageRow[]> {
  const { results } = await db
    .prepare(
      `SELECT ${GUEST_ROW_COLS} FROM pages WHERE deleted_at IS NULL ORDER BY sort_order ASC, id ASC`
    )
    .all<PageRow>();
  return cascadeRows(results || []);
}

export async function loadGuestRefs(env: Env): Promise<GuestRefs> {
  return guestRefsFromRows(
    await loadGuestRows(env.CONTENT_DB),
    env.ALLOWED_ORIGINS
  );
}

// ===== 內文清洗 =====

/*
 * `data-role` 分類。新增節點類型時預設移除，確認是純呈現才加入保留清單。
 *
 * | data-role         | 來源               | 處理 | 性質                        |
 * | ----------------- | ------------------ | ---- | --------------------------- |
 * | narrator          | 對話編輯器         | 保留 | 旁白段落                    |
 * | you               | 對話編輯器         | 保留 | 第二人稱段落                |
 * | uep               | 對話／富文本編輯器 | 保留 | U.E.P 對話框                |
 * | sfx               | 對話編輯器         | 保留 | 音效字                      |
 * | break             | 對話編輯器         | 保留 | 場景分隔線                  |
 * | audio-player      | 富文本編輯器       | 保留 | 內嵌音訊                    |
 * | echo-spot         | 富文本編輯器       | 移除 | 指向 Echoes 歌曲            |
 * | progress-marker   | 富文本編輯器       | 移除 | 授予進度旗標                |
 * | visual-clue-start | 富文本編輯器       | 移除 | 指向 Visuals 畫廊（起點）   |
 * | visual-clue-gate  | 富文本編輯器       | 移除 | 視覺線索的進度關卡          |
 * | visual-clue-end   | 富文本編輯器       | 移除 | 指向 Visuals 畫廊（終點）   |
 */
const PRESENTATION_ROLES = new Set([
  'narrator',
  'you',
  'uep',
  'sfx',
  'break',
  'audio-player',
]);
const PRESENTATION_ATTRS = new Set([
  'data-role',
  'data-side',
  'data-src',
  'data-label',
]);

/** 整個元素連同內容移除 */
const DROPPED_ELEMENTS = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'base',
  'meta',
  'link',
]);

/** 指向頁面或文件的屬性 */
const LINK_ATTRS = new Set([
  'href',
  'xlink:href',
  'action',
  'formaction',
  'cite',
  'background',
  'ping',
  'longdesc',
]);
/** 指向媒體資源的屬性 */
const MEDIA_ATTRS = new Set(['src', 'poster', 'data', 'data-src']);

const HTTP_URL = /^https?:\/\//i;

function isAllowedLink(raw: string, refs: GuestRefs): boolean {
  const value = raw.trim();
  if (value.startsWith('#') || /^mailto:/i.test(value)) return true;
  if (value.startsWith('@page:')) return refs.has(value.slice(6));
  return HTTP_URL.test(value) && !refs.isSitePageUrl(value);
}

function isAllowedMedia(raw: string): boolean {
  const value = raw.trim();
  return (
    HTTP_URL.test(value) ||
    value.startsWith('/api/assets/') ||
    /^data:(image|audio|video)\//i.test(value)
  );
}

function isAllowedSrcset(raw: string): boolean {
  return raw
    .split(',')
    .map((candidate) => candidate.trim().split(/\s+/)[0])
    .filter(Boolean)
    .every(isAllowedMedia);
}

/** 清洗後不得出現的屬性名稱 */
const FORBIDDEN_ATTR =
  /[\s/]data-(ref|uep-|entity-key|story-key|target-|song-|gallery-|image-|clue-id|spot-id|grants-flags|spoiler-)[a-z-]*/i;
const ROLE_VALUE = /[\s/]data-role\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;
/** 開始或結束標籤，吃到引號外的第一個 `>` 之前 */
const TAG_SCAN = /<(\/?)[a-zA-Z](?:"[^"]*"|'[^']*'|[^>"'])*/g;

/**
 * 輸出前的最後防線：不依賴解析器認不認得該標籤，對整串再掃一次。
 * 未閉合的標籤、帶屬性的結束標籤、殘留註解、禁用的屬性或 role 都算。
 */
function hasResidue(html: string): boolean {
  if (html.includes('<!--')) return true;
  for (const match of html.matchAll(TAG_SCAN)) {
    const [tag, closing] = match;
    if (html[match.index + tag.length] !== '>') return true;
    if (closing && !/^<\/[\w:-]+\s*$/.test(tag)) return true;
    if (FORBIDDEN_ATTR.test(tag.replace(/"[^"]*"|'[^']*'/g, '""'))) {
      return true;
    }
    for (const role of tag.matchAll(ROLE_VALUE)) {
      if (!PRESENTATION_ROLES.has(role[1] ?? role[2] ?? role[3])) return true;
    }
  }
  return false;
}

function cleanElement(el: Element, refs: GuestRefs): void {
  const role = el.getAttribute('data-role');
  if (
    DROPPED_ELEMENTS.has(el.tagName) ||
    (role !== null && !PRESENTATION_ROLES.has(role))
  ) {
    el.remove();
    return;
  }
  if (el.hasAttribute('data-uep-entity') || el.hasAttribute('data-uep-cue')) {
    el.removeAndKeepContent();
    return;
  }
  for (const [name, value] of [...el.attributes]) {
    if (name.startsWith('data-')) {
      const kept =
        (role !== null && PRESENTATION_ATTRS.has(name)) ||
        (name === 'data-nav-ref' && refs.hasNavRef(value));
      if (!kept || (name === 'data-src' && !isAllowedMedia(value))) {
        el.removeAttribute(name);
      }
    } else if (LINK_ATTRS.has(name)) {
      if (!isAllowedLink(value, refs)) {
        el.removeAttribute(name);
        // 連結的提示文字常是目標頁標題
        el.removeAttribute('title');
        el.removeAttribute('aria-label');
      }
    } else if (
      name === 'srcdoc' ||
      (MEDIA_ATTRS.has(name) && !isAllowedMedia(value)) ||
      (name === 'srcset' && !isAllowedSrcset(value)) ||
      (name === 'style' && /url\s*\(|@import|\\|&/i.test(value))
    ) {
      el.removeAttribute(name);
    }
  }
}

export async function sanitizeGuestHtml(
  html: string,
  refs: GuestRefs
): Promise<string> {
  if (!html.includes('<')) return html;
  try {
    const rewriter = new HTMLRewriter()
      .on('*', {
        element(el) {
          cleanElement(el, refs);
        },
        comments(comment) {
          comment.remove();
        },
      })
      .onDocument({
        comments(comment) {
          comment.remove();
        },
      });
    const out = await rewriter
      .transform(
        new Response(html, {
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        })
      )
      .text();
    return hasResidue(out) ? '' : out;
  } catch {
    return '';
  }
}

/** 字串可能是 HTML，也可能是包著 HTML 的 JSON（首頁區塊） */
async function cleanString(value: string, refs: GuestRefs): Promise<string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return sanitizeGuestHtml(value, refs);
  }
  if (parsed && typeof parsed === 'object') {
    return JSON.stringify(await cleanValue(parsed, refs));
  }
  return sanitizeGuestHtml(value, refs);
}

/** 首頁區塊的結構化欄位：`href` 是導覽連結，`slug` 是置物空間的房間 */
function cleanField(
  key: string,
  value: string,
  refs: GuestRefs
): string | null {
  if (key === 'href') {
    const target = value.trim();
    const pageId = AREA_PAGE_PATH.exec(target)?.[1];
    return AREA_ROOT_PATH.test(target) ||
      (pageId !== undefined && refs.has(pageId)) ||
      isAllowedLink(target, refs)
      ? value
      : '';
  }
  if (key === 'slug') return refs.hasStorageSlug(value) ? value : '';
  return null;
}

async function cleanValue(value: unknown, refs: GuestRefs): Promise<unknown> {
  if (typeof value === 'string') return cleanString(value, refs);
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) out.push(await cleanValue(item, refs));
    return out;
  }
  if (isDict(value)) {
    const out: Dict = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] =
        (typeof item === 'string' ? cleanField(key, item, refs) : null) ??
        (await cleanValue(item, refs));
    }
    return out;
  }
  return value;
}

/** Concepts 的結構化條目區塊，可見度不以頁面為單位，不隨頁面送出 */
const ENTRY_BLOCK_TYPES = new Set([
  'dossier',
  'browser_profile',
  'chronograph',
  'diff_table',
]);
const BLOCK_ATTRS = ['level', 'alt', 'variant'];

export async function sanitizeGuestContent(
  raw: string,
  refs: GuestRefs
): Promise<unknown[]> {
  try {
    const blocks = JSON.parse(raw) as unknown;
    if (!Array.isArray(blocks)) return [];
    const out: unknown[] = [];
    for (const block of blocks) {
      if (!isDict(block) || typeof block.content !== 'string') continue;
      if (ENTRY_BLOCK_TYPES.has(String(block.type))) continue;
      const attrs = isDict(block.attrs) ? block.attrs : {};
      if (attrs.hidden) continue;
      out.push({
        id: block.id,
        type: block.type,
        content: await cleanString(block.content, refs),
        attrs: pickScalars(attrs, BLOCK_ATTRS),
      });
    }
    return out;
  } catch {
    return [];
  }
}

// ===== metadata 白名單 =====

const SCALAR_KEYS = [
  'hidden',
  'icon',
  'description',
  'category',
  'stack_style',
  'type_group',
  'era',
  'subtitle',
  'spoilerLevel',
  'coverImage',
  'audioFile',
  'layout',
  'group',
  'subcategory',
  'date',
  'version',
  'author',
  'hint',
];
const AUDIO_META_KEYS = [
  'size',
  'duration',
  'bitrate',
  'format',
  'title',
  'genre',
  'year',
  'album',
  'artist',
];
const IMAGE_KEYS = [
  'id',
  'file',
  'caption',
  'sortOrder',
  'isSpriteSheet',
  'frameWidth',
  'frameHeight',
  'frameCount',
  'columns',
  'rows',
  'fps',
  'basePixelSize',
];
const SUBCATEGORY_KEYS = ['id', 'label', 'icon', 'description', 'hidden'];

function pickScalars(source: Dict, keys: readonly string[]): Dict {
  const out: Dict = {};
  for (const key of keys) {
    const value = source[key];
    if (['string', 'number', 'boolean'].includes(typeof value)) {
      out[key] = value;
    }
  }
  return out;
}

/** 條件通過的圖片才送出（第一張恆隨畫廊開放） */
function publicImages(images: unknown[], flags: GuestFlags): Dict[] {
  return guestImages(images, flags).map((image) => ({
    ...pickScalars(image, IMAGE_KEYS),
    ...(isDict(image.animations) ? { animations: image.animations } : {}),
  }));
}

const NO_FLAGS: GuestFlags = new Set();

/** 各劇透等級仍可送出的欄位以外全部剝除 */
function applySpoilerLevel(out: Dict, meta: Dict, flags: GuestFlags): void {
  if (!Array.isArray(meta.spoilerRevisions)) return;
  const level = guestSpoilerLevel(meta, flags);
  out.spoilerLevel = level;
  if (level === 0) return;
  delete out.appreciation;
  delete out.hint;
  delete out.description;
  out.appreciationLocked =
    typeof meta.appreciationLocked === 'string' ? meta.appreciationLocked : '';
  if (level >= 2) {
    delete out.subtitle;
    // 前台在這個等級只顯示曲名、位元率與長度；格式欄以遮字呈現
    if (isDict(out.audioMeta)) {
      const audio = out.audioMeta;
      out.audioMeta = {
        ...pickScalars(audio, ['title', 'bitrate', 'duration']),
        ...(audio.format ? { format: '???' } : {}),
      };
    }
  }
  if (level === 3) {
    delete out.audioFile;
    delete out.audioMeta;
    delete out.coverImage;
  }
}

export function guestMetadata(
  meta: Dict,
  refs: GuestRefs,
  flags: GuestFlags = NO_FLAGS
): Dict {
  const out = pickScalars(meta, SCALAR_KEYS);
  if (isDict(meta.audioMeta)) {
    out.audioMeta = pickScalars(meta.audioMeta, AUDIO_META_KEYS);
  }
  if (Array.isArray(meta.appreciation)) {
    out.appreciation = meta.appreciation.filter((v) => typeof v === 'string');
  }
  applySpoilerLevel(out, meta, flags);
  if (meta.narration !== undefined) {
    const { narration } = publicNarrationMeta({ narration: meta.narration });
    if (narration) out.narration = narration;
  }
  if (Array.isArray(meta.images)) {
    out.images = publicImages(meta.images, flags);
  }
  if (Array.isArray(meta.subcategories)) {
    out.subcategories = meta.subcategories
      .filter(isDict)
      .filter((item) => item.hidden !== true)
      .map((item) => pickScalars(item, SUBCATEGORY_KEYS));
  }
  if (Array.isArray(meta.zoneTabs)) {
    out.zoneTabs = meta.zoneTabs
      .filter(isDict)
      .map((tab) => ({
        label: tab.label,
        items: Array.isArray(tab.items)
          ? tab.items.filter(
              (id): id is string => typeof id === 'string' && refs.has(id)
            )
          : [],
      }))
      .filter((tab) => tab.items.length > 0);
  }
  return out;
}

// ===== 樹與列表 =====

interface SourceNode {
  row: PageRow;
  meta: Dict;
  readable: boolean;
  children: SourceNode[];
}

interface ProjectedNode {
  source: SourceNode;
  /** 投影後在同層的序號；原始 `sort_order` 的間距會透露被省略的節點數 */
  order: number;
  children: ProjectedNode[];
}

/** 這些類型在前台不以節點呈現（子節點直接攤在原層） */
const TRANSPARENT_TYPES = new Set(['page', 'homepage']);

function buildSourceForest(rows: PageRow[], gates: GuestGates): SourceNode[] {
  const nodes = new Map<string, SourceNode>();
  for (const row of rows) {
    if (isExcludedRow(row)) continue;
    const meta = parseMetadata(row.metadata) ?? {};
    nodes.set(row.id, {
      row,
      meta,
      readable: isReadableRow(row, gates),
      children: [],
    });
  }
  // 父節點不在清單中的子頁連同子樹省略
  const roots: SourceNode[] = [];
  for (const node of nodes.values()) {
    if (!node.row.parent_id) roots.push(node);
    else nodes.get(node.row.parent_id)?.children.push(node);
  }
  return roots;
}

/** 自己可讀，或有可讀的後代 */
function isReachable(node: SourceNode): boolean {
  return node.readable || node.children.some(isReachable);
}

/** 非公開且隱藏的節點連同子樹省略 */
function present(nodes: SourceNode[]): SourceNode[] {
  return nodes
    .filter((node) => node.readable || !isHiddenMeta(node.meta))
    .sort(
      (a, b) =>
        a.row.sort_order - b.row.sort_order || a.row.id.localeCompare(b.row.id)
    );
}

function isTransparent(node: SourceNode): boolean {
  return TRANSPARENT_TYPES.has(node.row.page_type);
}

/** 前台同一視覺層實際呈現的節點序列：透明容器展開、隱藏節點不計 */
function visibleChain(nodes: SourceNode[]): SourceNode[] {
  return present(nodes).flatMap((node) => {
    if (isHiddenMeta(node.meta)) return [];
    return isTransparent(node) ? visibleChain(node.children) : [node];
  });
}

/**
 * History 以外區域的裁剪：可達節點全部保留；不可達節點在同一層每種類型只
 * 保留第一個不帶子節點的遮罩存根。前台依類型把同層節點切成不同清單，因此
 * 不跨類型合併。
 */
function projectCollapsed(nodes: SourceNode[]): ProjectedNode[] {
  const stubbedTypes = new Set<string>();
  return present(nodes).flatMap((source) => {
    if (isReachable(source)) {
      return [
        { source, order: 0, children: projectCollapsed(source.children) },
      ];
    }
    if (stubbedTypes.has(source.row.page_type)) return [];
    stubbedTypes.add(source.row.page_type);
    return [{ source, order: 0, children: [] }];
  });
}

/**
 * History 的裁剪：以前台攤平後的序列為準，每一段連續的可達節點之後只保留
 * 一個不帶子節點的遮罩存根，其後的非公開節點省略；整層都不可達時只保留
 * 第一個。跨透明容器算同一段。
 */
function projectTrimmed(nodes: SourceNode[]): ProjectedNode[] {
  const chain = visibleChain(nodes);
  const first = chain.some(isReachable) ? null : chain[0];
  let afterVisible = false;

  const walk = (level: SourceNode[]): ProjectedNode[] => {
    const out: ProjectedNode[] = [];
    for (const source of present(level)) {
      const push = (children: ProjectedNode[]) =>
        out.push({ source, order: 0, children });
      if (isHiddenMeta(source.meta)) {
        // 能走到這裡的隱藏節點必為可讀；前台不呈現，不影響序列
        push(projectTrimmed(source.children));
      } else if (isTransparent(source)) {
        const children = walk(source.children);
        if (source.readable || children.length > 0) push(children);
      } else if (isReachable(source)) {
        push(projectTrimmed(source.children));
        afterVisible = true;
      } else if (afterVisible || source === first) {
        push([]);
        afterVisible = false;
      }
    }
    return out;
  };
  return walk(nodes);
}

function numberLevels(nodes: ProjectedNode[]): ProjectedNode[] {
  nodes.forEach((node, index) => {
    node.order = index;
    numberLevels(node.children);
  });
  return nodes;
}

/** 只有清單裡真的有條目頁、歌曲或畫廊時才需要算旗標與條目可見性 */
async function gatesFor(
  rows: PageRow[],
  context: GuestContext
): Promise<GuestGates> {
  const concepts = rows.some(
    (row) => row.area === 'concepts' && row.page_type === 'type'
  );
  const zones = rows.some(
    (row) => row.area === 'echoes' || row.area === 'visuals'
  );
  return {
    concepts: concepts ? await readableConceptsIds(context) : NO_GATES.concepts,
    flags: zones ? await context.flags() : NO_GATES.flags,
  };
}

/** 條目頁的頁面說明不屬於任何條目，不送 */
export function pageMetadata(
  row: PageRow,
  meta: Dict,
  refs: GuestRefs,
  flags: GuestFlags
): Dict {
  const out = guestMetadata(meta, refs, flags);
  if (row.area === 'concepts' && row.page_type === 'type') {
    delete out.description;
    delete out.hint;
    delete out.subtitle;
  }
  return out;
}

/** tree、list、單頁共用的投影 */
function projectArea(
  rows: PageRow[],
  area: string,
  gates: GuestGates
): ProjectedNode[] {
  const forest = buildSourceForest(rows, gates);
  return numberLevels(
    area === 'history' ? projectTrimmed(forest) : projectCollapsed(forest)
  );
}

function indexById(nodes: ProjectedNode[]): Map<string, ProjectedNode> {
  const map = new Map<string, ProjectedNode>();
  const walk = (level: ProjectedNode[]) => {
    for (const node of level) {
      map.set(node.source.row.id, node);
      walk(node.children);
    }
  };
  walk(nodes);
  return map;
}

async function stubFields(
  { source: node, order }: ProjectedNode,
  maskedParentId: string | null,
  mask: (id: string) => Promise<string>
) {
  return {
    id: await mask(node.row.id),
    parentId: maskedParentId,
    area: node.row.area,
    depth: node.row.depth,
    pageType: node.row.page_type,
    sortOrder: order,
    title: '',
    slug: '',
    metadata: {
      loginRequired: true,
      ...pickScalars(node.meta, ['category', 'stack_style']),
    },
  };
}

/** 父節點的對外 id：不可讀的父節點一律用代號 */
async function publicParentId(
  parentId: string | null,
  refs: GuestRefs,
  mask: (id: string) => Promise<string>
): Promise<string | null> {
  if (!parentId) return null;
  return refs.has(parentId) ? parentId : mask(parentId);
}

export async function guestTree(
  sourceRows: PageRow[],
  area: string,
  env: Env,
  context: GuestContext = createGuestContext(env.CONTENT_DB)
): Promise<unknown[]> {
  const rows = await Promise.all(
    cascadeRows(sourceRows).map(dropForeignNarration)
  );
  const mask = await createIdMasker(env);
  const gates = await gatesFor(rows, context);
  const { flags } = gates;
  const refs = guestRefsFromRows(rows, env.ALLOWED_ORIGINS, gates);
  const serialize = async (nodes: ProjectedNode[]): Promise<unknown[]> => {
    const out: unknown[] = [];
    for (const node of nodes) {
      const { row, meta, readable } = node.source;
      const nested = await serialize(node.children);
      if (!readable) {
        const parentId = await publicParentId(row.parent_id, refs, mask);
        out.push({
          ...(await stubFields(node, parentId, mask)),
          children: nested,
        });
        continue;
      }
      out.push({
        id: row.id,
        title: row.title,
        slug: row.slug,
        sortOrder: node.order,
        pageType: row.page_type,
        depth: row.depth,
        status: row.status,
        metadata: pageMetadata(row, meta, refs, flags),
        updatedAt: row.updated_at,
        children: nested,
      });
    }
    return out;
  };
  return serialize(projectArea(rows, area, gates));
}

export async function guestList(
  sourceRows: PageRow[],
  area: string,
  env: Env,
  context: GuestContext = createGuestContext(env.CONTENT_DB)
): Promise<unknown[]> {
  const rows = cascadeRows(sourceRows);
  const mask = await createIdMasker(env);
  const gates = await gatesFor(rows, context);
  const refs = guestRefsFromRows(rows, env.ALLOWED_ORIGINS, gates);
  const kept = indexById(projectArea(rows, area, gates));

  const out: unknown[] = [];
  for (const row of rows) {
    const node = kept.get(row.id);
    if (!node) continue;
    const parentId = await publicParentId(row.parent_id, refs, mask);
    if (!node.source.readable) {
      out.push(await stubFields(node, parentId, mask));
      continue;
    }
    out.push({
      id: row.id,
      area: row.area,
      title: row.title,
      slug: row.slug,
      sortOrder: node.order,
      status: row.status,
      sourceFile: null,
      parentId,
      depth: row.depth,
      pageType: row.page_type,
      updatedAt: row.updated_at,
      deletedAt: null,
    });
  }
  return out;
}

// ===== 單頁 =====

/** 條目頁只送攤平後的結構化區塊；頁面上不屬於任何條目的文字不送 */
async function conceptsContent(
  page: ConceptsGuestPage,
  refs: GuestRefs
): Promise<unknown[]> {
  for (const holder of page.flat.htmlHolders) {
    holder.content_html = await sanitizeGuestHtml(holder.content_html, refs);
  }
  return [
    {
      id: page.block.id,
      type: page.block.type,
      content: JSON.stringify(page.flat.data),
      attrs: {},
    },
  ];
}

/** 歌曲有劇透鏈、畫廊有圖片條件時，送出的內容才隨旗標改變 */
function dependsOnFlags(area: string, meta: Dict): boolean {
  if (area === 'echoes') return Array.isArray(meta.spoilerRevisions);
  return (
    area === 'visuals' &&
    Array.isArray(meta.images) &&
    meta.images.some(
      (image) =>
        isDict(image) &&
        !!(image.lockGate || image.partialGate || image.initialState)
    )
  );
}

/** 單頁回應中隨內容而異的部分；公開資產引用也由這裡抽取 */
export async function guestPageBody(
  row: PageRow,
  context: GuestContext,
  refs: GuestRefs
): Promise<{ content: unknown[]; metadata: Dict }> {
  const meta = parseMetadata(row.metadata) ?? {};
  const flags = dependsOnFlags(row.area, meta)
    ? await context.flags()
    : NO_FLAGS;
  const metadata = pageMetadata(row, meta, refs, flags);
  if (row.area === 'concepts' && row.page_type === 'type') {
    const page = (await context.concepts()).get(row.id);
    return {
      content: page ? await conceptsContent(page, refs) : [],
      metadata,
    };
  }
  // 歌曲未降到最低等級前，頁面內文不送
  const sealed = row.area === 'echoes' && guestSpoilerLevel(meta, flags) > 0;
  return {
    content: sealed ? [] : await sanitizeGuestContent(row.content, refs),
    metadata,
  };
}

/** 呼叫端須先以 isReadableRow 確認可讀 */
export async function guestPage(
  sourceRow: PageRow,
  env: Env,
  context: GuestContext = createGuestContext(env.CONTENT_DB),
  preloadedRows?: PageRow[]
): Promise<{ content: unknown[]; metadata: Dict } & Dict> {
  const allRows = preloadedRows ?? (await loadGuestRows(env.CONTENT_DB));
  const cascade = resolveAncestors(allRows);
  const row = await dropForeignNarration(
    applyCascade([sourceRow], cascade)[0] ?? sourceRow
  );
  const rows = applyCascade(allRows, cascade);
  const meta = parseMetadata(row.metadata) ?? {};
  // 只在本頁屬於該區或提到該區頁面時才算，避免每個單頁請求都攤平全部條目
  const mentions = (zone: string) =>
    row.area === zone ||
    row.content.includes(zone) ||
    row.metadata.includes(zone);
  const gates: GuestGates = {
    concepts: mentions('concepts')
      ? await readableConceptsIds(context)
      : NO_GATES.concepts,
    flags:
      mentions('echoes') || row.area === 'visuals'
        ? await context.flags()
        : NO_GATES.flags,
  };
  const refs = guestRefsFromRows(rows, env.ALLOWED_ORIGINS, gates);
  const projected = indexById(
    projectArea(
      rows.filter((item) => item.area === row.area),
      row.area,
      gates
    )
  );
  const body = await guestPageBody(row, context, refs);

  const parent = rows.find((item) => item.id === row.parent_id);
  const parentId = parent
    ? await publicParentId(parent.id, refs, await createIdMasker(env))
    : null;

  return {
    id: row.id,
    area: row.area,
    title: row.title,
    slug: row.slug,
    // 不在投影內（掛在非公開隱藏容器下）時沒有同層可言
    sortOrder: projected.get(row.id)?.order ?? 0,
    content: body.content,
    sourceFile: null,
    baseContentHash: null,
    status: row.status,
    metadata: body.metadata,
    parentId,
    depth: row.depth,
    pageType: row.page_type,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: null,
  };
}
