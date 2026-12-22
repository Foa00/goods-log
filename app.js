// Goods Log フロントエンド（書き直し版 v115）
// 部品構成: core（項目定義・admitWrite・日付判定）→ 画面 → 同期 → Gemini抽出 → リンク保管
// 書き込みはすべて admitWrite(existing, candidate, source) を通す。
// source: manual（手入力・フォーム確認）| mail | search | image | restore（読み込み復元）
// candidate は部分項目でよい。根拠文面は candidate.evidence、メール日時は candidate.mailDate、
// 総称メールの対象件数は candidate.targetCount、手入力として記録する項目は candidate.manualKeys、
// フォームで見て確認した項目は candidate.confirmedKeys に入れる（これらは項目として保存しない）。

const VERSION = 204;
const FIREBASE_VERSION = '12.6.0';
const hasDOM = typeof document !== 'undefined';
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => (globalThis.crypto?.randomUUID ? crypto.randomUUID() : 'id-' + Date.now() + '-' + Math.random().toString(16).slice(2));
const pad = n => String(n).padStart(2, '0');
const yen = n => (n == null || n === '' || isNaN(n) ? '—' : '¥' + Number(n).toLocaleString('ja-JP'));
const valuesEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---------- 日付（Asia/Tokyo 固定。日本に夏時間はないので +9時間で扱う） ----------
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
function jstParts(v) {
  const d = v instanceof Date ? v : new Date(v);
  if (isNaN(d)) return null;
  const x = new Date(d.getTime() + JST_OFFSET_MS);
  return { y: x.getUTCFullYear(), mo: x.getUTCMonth() + 1, d: x.getUTCDate(), h: x.getUTCHours(), mi: x.getUTCMinutes(), dow: x.getUTCDay() };
}
function jstToISO(y, mo, d, h = 0, mi = 0) {
  return new Date(Date.UTC(y, mo - 1, d, h, mi) - JST_OFFSET_MS).toISOString();
}
const dateKey = v => { const p = jstParts(v); return p ? `${p.y}-${pad(p.mo)}-${pad(p.d)}` : ''; };
const monthKey = v => { const p = jstParts(v); return p ? `${p.y}-${pad(p.mo)}` : ''; };
const todayKey = () => dateKey(new Date());
function fmtDate(v) { const p = jstParts(v); return p ? `${p.mo}月${p.d}日` : '—'; }
function fmtDateTime(v) {
  const p = jstParts(v); if (!p) return '—';
  const t = (p.h || p.mi) ? ` ${pad(p.h)}:${pad(p.mi)}` : '';
  return `${p.mo}月${p.d}日${t}`;
}
function toLocalInput(v) {
  const p = jstParts(v); if (!p) return '';
  return `${p.y}-${pad(p.mo)}-${pad(p.d)}T${pad(p.h)}:${pad(p.mi)}`;
}
// datetime-local / date の入力値は Asia/Tokyo の壁時計として読む
function fromLocalInput(v) {
  if (!v) return '';
  const m = String(v).match(/^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?/);
  if (!m) { const d = new Date(v); return isNaN(d) ? '' : d.toISOString(); }
  return jstToISO(+m[1], +m[2], +m[3], +(m[4] || 0), +(m[5] || 0));
}
// 候補の日付値を ISO にそろえる。日付だけ（YYYY-MM-DD）は時刻なし＝JST 0時。
function normalizeDateValue(v) {
  if (v == null || v === '') return '';
  if (v?.toDate) return v.toDate().toISOString();
  const s = String(v).trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return jstToISO(+m[1], +m[2], +m[3]);
  m = s.match(/^(\d{4})年(\d{1,2})月(\d{1,2})日(?:\s*(\d{1,2})[:時](\d{1,2})?分?)?$/);
  if (m) return jstToISO(+m[1], +m[2], +m[3], +(m[4] || 0), +(m[5] || 0));
  m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[T ](\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (m) return jstToISO(+m[1], +m[2], +m[3], +m[4], +m[5]); // タイムゾーンなしはJST
  const d = new Date(s);
  return isNaN(d) ? '' : d.toISOString();
}

// ---------- リマインド ----------
const REMINDER_OPTIONS = [['', '既定'], ['none', 'なし'], ['0', '開始時刻'], ['10', '10分前'], ['30', '30分前'], ['60', '1時間前'], ['1440', '1日前'], ['10080', '1週間前']];
const REMINDER_UNITS = [[10080, '週間'], [1440, '日'], [60, '時間'], [1, '分']];
function reminderLabel(v) {
  if (v == null || v === '') return '既定';
  const n = Number(v);
  if (n < 0) return 'なし';
  const preset = REMINDER_OPTIONS.find(([k]) => k === String(v));
  if (preset) return preset[1];
  for (const [u, l] of REMINDER_UNITS) if (n > 0 && n % u === 0) return `${n / u}${l}前`;
  return `${n}分前`;
}
const isPresetReminder = v => v == null || v === '' || Number(v) < 0 || REMINDER_OPTIONS.some(([k]) => k === String(v));
function reminderCustomParts(v) {
  const n = Math.max(0, Number(v) || 0);
  for (const [u] of REMINDER_UNITS) if (n > 0 && n % u === 0) return [n / u, u];
  return [n || 45, 1];
}

// ---------- 項目定義（Firestore互換。cloud が保存時の項目名） ----------
const STATUS_TO_CLOUD = { '予定': 'planned', '配送待ち': 'waiting', '購入済': 'purchased', '到着済': 'arrived' };
const STATUS_FROM_CLOUD = Object.fromEntries(Object.entries(STATUS_TO_CLOUD).map(([k, v]) => [v, k]));
const STATUS_RANK = { '予定': 0, '配送待ち': 1, '購入済': 2, '到着済': 3 };
const ITEM_FIELDS = [
  { key: 'name', cloud: 'name', type: 'string', label: '商品名', def: '', search: true, form: true, correction: true },
  { key: 'work', cloud: 'work', type: 'string', label: '作品', def: '', search: true, form: true, correction: true },
  { key: 'price', cloud: 'price', type: 'price', label: '値段', def: '', form: true, correction: true },
  { key: 'quantity', cloud: 'quantity', type: 'quantity', label: '個数', def: 1, form: true, correction: true },
  { key: 'image', cloud: 'imageUrl', cloudData: 'imageData', type: 'image', label: '画像', def: '' },
  { key: 'themeColor', cloud: 'themeColor', type: 'string', label: 'テーマ色', def: '#9fd0ff' },
  { key: 'method', cloud: 'purchaseMethod', type: 'method', label: '購入方法', def: 'online', correction: true, aliases: ['purchaseMethod'] },
  { key: 'status', cloud: 'status', type: 'status', label: '状態', def: '予定', form: true, correction: true },
  { key: 'saleStartAt', cloud: 'saleStartAt', type: 'datetime', label: '発売日', def: '', form: true, correction: true },
  { key: 'purchaseAt', cloud: 'purchaseDate', type: 'datetime', label: '購入日', def: '', form: true, dateOnly: true, correction: true, aliases: ['purchaseDate'] },
  { key: 'deliveryAt', cloud: 'deliveryDate', type: 'datetime', label: '配送予定', def: '', form: true, dateOnly: true, correction: true, aliases: ['deliveryDate'] },
  { key: 'deliveryText', cloud: 'deliveryEstimateText', type: 'string', label: '配送時期', def: '', form: true, correction: true, aliases: ['deliveryEstimateText'] },
  { key: 'eventAt', cloud: 'localDateTime', type: 'datetime', label: '日時', def: '', form: true, correction: true, aliases: ['localDateTime'] },
  { key: 'eventEndAt', cloud: 'localEndDateTime', type: 'datetime', label: '終了', def: '', form: true, aliases: ['localEndDateTime'] },
  { key: 'allDay', cloud: 'allDay', type: 'boolean', label: '終日', def: false },
  { key: 'place', cloud: 'place', type: 'string', label: '場所', def: '', search: true, form: true, correction: true },
  { key: 'shop', cloud: 'shop', type: 'string', label: '店名', def: '', search: true, form: true, correction: true },
  { key: 'orderNumber', cloud: 'orderNumber', type: 'string', label: '注文番号', def: '', search: true, form: true, correction: true },
  { key: 'sourceUrl', cloud: 'sourceUrl', type: 'url', label: '商品ページ', def: '', search: true, form: true, correction: true },
  { key: 'reminderMinutes', cloud: 'reminderMinutes', type: 'reminder', label: 'リマインド', def: null, form: true },
  { key: 'memo', cloud: 'memo', type: 'text', label: 'メモ', def: '', search: true, form: true, correction: true },
  // v120: 同じグループ内のドラッグ順。手入力（ドラッグ）だけが書き、自動経路では変えない
  { key: 'sortOrder', cloud: 'sortOrder', type: 'order', label: '並び順', def: null },
  { key: 'mailId', cloud: 'sourceMailId', type: 'string', label: 'メールID', def: '', aliases: ['sourceMailId'] },
  { key: 'createdAt', cloud: 'createdAt', type: 'datetime', label: '登録日', def: () => new Date().toISOString() },
  { key: 'updatedAt', cloud: 'updatedAt', type: 'datetime', label: '更新日', def: () => new Date().toISOString() },
  { key: 'deletedAt', cloud: 'deletedAt', type: 'datetime', label: '削除日', def: '' },
  { key: 'manualFields', cloud: 'manualFields', type: 'manual', label: '手動編集', def: () => ({}) },
  { key: 'provenance', cloud: 'provenance', type: 'provenance', label: '出典', def: () => ({}) },
];
const FIELD_BY_KEY = Object.fromEntries(ITEM_FIELDS.map(f => [f.key, f]));
// v102: 出典・手入力記録のキーはフロント名（image等）とクラウド名
// （imageUrl等）の両方で記録されてきた。読み書きでそろえないと、
// 裏側で付いた主画像記録をフロントが読めず、古い値で押し戻し得る。
const CLOUD_KEY_TO_FRONT = Object.fromEntries(
  ITEM_FIELDS.filter(f => f.cloud).map(f => [f.cloud, f.key]));
const frontFieldKey = k => FIELD_BY_KEY[k] ? k : (CLOUD_KEY_TO_FRONT[k] || k);
const cloudFieldKey = k => FIELD_BY_KEY[k]?.cloud || k;
const fieldLabel = key => FIELD_BY_KEY[key]?.label || key;
const fieldDefault = f => (typeof f.def === 'function' ? f.def() : f.def);

function normalizeManualFields(v, fallbackAt = '') {
  const out = {};
  if (Array.isArray(v)) {
    for (const k of v) {
      const key = frontFieldKey(k);
      if (FIELD_BY_KEY[key]) out[key] = fallbackAt || '';
    }
  } else if (v && typeof v === 'object') {
    for (const [k, t] of Object.entries(v)) {
      const key = frontFieldKey(k);
      if (FIELD_BY_KEY[key]) out[key] = t?.toDate ? t.toDate().toISOString() : String(t || '');
    }
  }
  return out;
}
// 出典: 項目ごとに {source, evidence, origin, at}。後から根拠を追えるようにする。
function normalizeProvenance(v) {
  const out = {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const [k, entry] of Object.entries(v)) {
    if (!entry || typeof entry !== 'object') continue;
    const key = frontFieldKey(k);
    const normalized = {
      source: String(entry.source || ''),
      evidence: String(entry.evidence || '').slice(0, 300),
      origin: String(entry.origin || '').slice(0, 300),
      at: entry.at?.toDate ? entry.at.toDate().toISOString() : String(entry.at || ''),
      // v99: 掃除・復旧で外した値。全グッズ・全項目で自動再入力を止めるために残す
      ...(entry.clearedValue != null && entry.clearedValue !== ''
        ? { clearedValue: String(entry.clearedValue).slice(0, 300) } : {}),
      // v102: 主画像として採用した記録。関連商品画像との区別に使う
      ...(entry.imageMain === true ? { imageMain: true } : {}),
      // v102: 画像自身の題名と商品ページ題名を分けて保持する
      ...(entry.imageLabel != null
        ? { imageLabel: String(entry.imageLabel).slice(0, 300) } : {}),
      ...(entry.imagePageTitle != null
        ? { imagePageTitle: String(entry.imagePageTitle).slice(0, 300) } : {}),
      ...(entry.imageVerifiedVersion != null
        ? { imageVerifiedVersion: Number(entry.imageVerifiedVersion) || 0 } : {}),
      // v151: 画像の内容確認（ロゴ・既定画像でないこと）の記録を落とさない
      ...(entry.imageContentVerifiedVersion != null
        ? { imageContentVerifiedVersion: Number(entry.imageContentVerifiedVersion) || 0 } : {}),
      ...(entry.imageFingerprint != null
        ? { imageFingerprint: String(entry.imageFingerprint).slice(0, 300) } : {}),
      // v155: 画像入力の工程（検索→商品ページ→正確なURL→絵の確認）を通った記録
      ...(entry.imageProcessVersion != null
        ? { imageProcessVersion: Number(entry.imageProcessVersion) || 0 } : {}),
      ...(Array.isArray(entry.rejectedImageUrls152)
        ? { rejectedImageUrls152: entry.rejectedImageUrls152
            .map((u) => String(u).slice(0, 300)).slice(-100) } : {}),
    };
    if (!out[key] || String(normalized.at) >= String(out[key].at)) {
      out[key] = normalized;
    }
  }
  return out;
}
function mergeProvenance(a, b) {
  const out = { ...normalizeProvenance(a) };
  for (const [k, entry] of Object.entries(normalizeProvenance(b))) {
    if (!out[k] || String(entry.at) >= String(out[k].at)) out[k] = entry;
  }
  return out;
}
function mergeManualFields(a, b) {
  const out = { ...normalizeManualFields(a) };
  for (const [k, t] of Object.entries(normalizeManualFields(b))) {
    if (!(k in out) || String(t) > String(out[k])) out[k] = t;
  }
  return out;
}
function coerceValue(f, v) {
  if (v === undefined || v === null) return fieldDefault(f);
  switch (f.type) {
    case 'price': { if (v === '') return ''; const n = Number(String(v).replace(/[^0-9.-]/g, '')); return isNaN(n) ? '' : n; }
    case 'quantity': { const n = Math.floor(Number(v)); return isNaN(n) || n < 1 ? 1 : Math.min(n, 9999); }
    case 'boolean': return v === true || v === 'true' || v === 1;
    case 'reminder': { if (v === '') return null; const n = Number(v); return isNaN(n) ? null : n; }
    case 'order': { if (v === '' || v === null) return null; const n = Number(v); return Number.isFinite(n) ? n : null; }
    case 'datetime': return v === '' ? '' : normalizeDateValue(v);
    case 'method': return v === 'local' ? 'local' : 'online';
    case 'status': return STATUS_FROM_CLOUD[v] || String(v).trim() || fieldDefault(f);
    case 'manual': return normalizeManualFields(v);
    case 'provenance': return normalizeProvenance(v);
    case 'text': return String(v);
    default: return String(v).trim();
  }
}
function normalizeItem(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = { id: src.id || uid() };
  for (const f of ITEM_FIELDS) {
    let v = src[f.key];
    if (v === undefined && f.key === 'image') {
      // v159: 内容確認済みで採用された画像URLがあるのに古い画像データが
      // 残っていると、採用した絵が画面に反映されない。手入力でない
      // 採用記録がある場合は画像URLを優先する。
      const prov159 = src.provenance?.imageUrl || src.provenance?.image;
      const adopted159 = prov159 && /^(image|search)$/.test(String(prov159.source || ''))
        && Number(prov159.imageContentVerifiedVersion || 0) >= 151
        && !src.manualFields?.image && !src.manualFields?.imageUrl;
      v = adopted159 && src.imageUrl ? src.imageUrl
        : (src.imageData || src.imageUrl);
    }
    if (v === undefined && f.aliases) for (const a of f.aliases) if (src[a] !== undefined) { v = src[a]; break; }
    out[f.key] = f.type === 'manual'
      ? normalizeManualFields(v, src.updatedAt?.toDate ? src.updatedAt.toDate().toISOString() : String(src.updatedAt || ''))
      : coerceValue(f, v);
  }
  return out;
}
function blankItem() {
  const now = new Date().toISOString();
  return normalizeItem({ id: uid(), createdAt: now, updatedAt: now });
}
function isEmptyValue(f, v) {
  if (f.type === 'quantity') return !(Number(v) >= 1);
  if (f.type === 'boolean') return v !== true;
  if (f.type === 'order') return v == null || !Number.isFinite(Number(v));
  if (f.type === 'reminder' || f.type === 'manual' || f.type === 'provenance') return v == null || (typeof v === 'object' && !Object.keys(v).length);
  return v == null || String(v).trim() === '';
}
const isMissing = (item, key) => isEmptyValue(FIELD_BY_KEY[key], item?.[key]);
const missingFields = (item, keys) => (keys || ITEM_FIELDS.map(f => f.key)).filter(k => FIELD_BY_KEY[k] && isMissing(item, k));
const itemQuantity = item => coerceValue(FIELD_BY_KEY.quantity, item?.quantity);
const itemTotal = item => (item?.price === '' || item?.price == null || isNaN(item.price) ? '' : Number(item.price) * itemQuantity(item));
const itemTotalValue = item => { const t = itemTotal(item); return t === '' ? 0 : t; };
function priceLabel(item, detail = false) {
  const total = itemTotal(item);
  if (total === '') return '—';
  const q = itemQuantity(item);
  if (q <= 1) return yen(total);
  return detail ? `${yen(total)}（${yen(item.price)} × ${q}個）` : `${yen(total)} ×${q}`;
}
// v123: 検索では表記のゆれを同一として扱う。ひらがな⇔カタカナ、英字の
// 大文字⇔小文字、全角⇔半角（英字・数字）、長音・記号・スペースの有無。
function normalizeSearchText(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[ァ-ヶ]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0x60))
    .replace(/[ー〜~・\s\u3000\-‐‑‒–—―_.,、。!！?？:：;；/／\\|｜&＆+＋*＊#＃@＠%％'’"“”`「」『』【】()（）\[\]{}<>＜＞=＝]/g, '');
}
const searchText = item => normalizeSearchText(
  ITEM_FIELDS.filter(f => f.search).map(f => String(item?.[f.key] ?? '')).join(' '));
const DIFF_EXCLUDE = new Set(['createdAt', 'updatedAt', 'manualFields', 'provenance']);
function diffItemKeys(base, item) {
  const a = normalizeItem(base), b = normalizeItem(item);
  return ITEM_FIELDS.filter(f => f.cloud && !DIFF_EXCLUDE.has(f.key) && !valuesEqual(a[f.key], b[f.key])).map(f => f.key);
}
function exportItem(item) {
  const n = normalizeItem(item), out = { id: n.id };
  for (const f of ITEM_FIELDS) out[f.key] = n[f.key];
  return out;
}
function importItem(raw) {
  const cloudShaped = raw && typeof raw === 'object' && ('purchaseMethod' in raw || 'imageUrl' in raw || 'imageData' in raw
    || 'deliveryDate' in raw || 'purchaseDate' in raw || 'localDateTime' in raw || 'sourceMailId' in raw || STATUS_FROM_CLOUD[raw.status]);
  return cloudShaped ? fromCloud(raw.id || uid(), raw) : normalizeItem(raw);
}

// ---------- 対象特定（名前の互換） ----------
const GENERIC_NAME_RE = /(まとめ発送予約対象商品|まとめ発送対象商品|予約対象商品|発送対象商品|対象商品|購入者限定|ご注文商品|注文商品)/;
const normNameKey = v => String(v || '').normalize('NFKC').toLowerCase()
  .replace(/[\s　・:：!！?？「」『』【】\[\]()（）\-_~〜.,、。/\\|｜'"&＆+＋*＊#＃@＠]/g, '');
const isGenericName = v => {
  const text = String(v || '').trim();
  if (!text) return true;
  if (!GENERIC_NAME_RE.test(text)) return false;
  // 「【購入者限定】」が飾りだけの実商品名は総称ではない
  const withoutBuyer = text.replace(/【購入者限定】|購入者限定/g, ' ');
  return GENERIC_NAME_RE.test(withoutBuyer) || normNameKey(withoutBuyer).length < 4;
};

function extractIssue(name) {
  const s = String(name || '').normalize('NFKC');
  const m = s.match(/(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月号/);
  return m ? { year: m[1] ? +m[1] : null, month: +m[2] } : null;
}
function extractVolume(name) {
  const s = String(name || '').normalize('NFKC')
    .replace(/\d{4}\s*年\s*\d{1,2}\s*月号/g, ' ').replace(/\d{1,2}\s*月号/g, ' ');
  let m = s.match(/第\s*(\d{1,3})\s*巻/) || s.match(/(\d{1,3})\s*巻/) || s.match(/vol\.?\s*(\d{1,3})/i);
  if (m) return +m[1];
  // 「死亡遊戯11」のような末尾の裸の巻数（英字+数字のイベント名などは除く）
  m = s.trim().match(/[^\dA-Za-z](\d{1,3})(?:\s*(?:巻|号|冊))?\s*$/);
  if (m && !/\d{4}$/.test(s.trim())) return +m[1];
  m = s.match(/[^\dA-Za-z](\d{1,3})\s+(?=[^\d\s])/);
  return m ? +m[1] : null;
}
const TYPE_TOKENS = ['デスクマット', 'タペストリー', 'アクリルジオラマ', 'アクリルスタンド', 'アクリルキーホルダー',
  'クリアファイル', '缶バッジ', 'キーホルダー', 'ポスター', 'フィギュア', 'ぬいぐるみ', 'リストバンド',
  '設定資料集', '画集', '小冊子', 'チケット', 'Tシャツ', 'トートバッグ', 'マグカップ', 'ステッカー', 'ブロマイド'];
const EDITION_TOKENS = ['特装版', '限定版', '初回限定版', '初回版', '豪華版', '完全版', '新装版', '通常版', '愛蔵版'];
const tokensIn = (name, list) => list.filter(t => String(name || '').includes(t));

const DECORATION_TOKENS = ['完全受注生産', '受注生産', '予約商品', '購入者限定',
  'メロンブックス限定', 'アニメイト限定', '有償特典', '描き下ろし', '公式', 'コミカライズ'];
function nameCore(name) {
  let s = normNameKey(name);
  s = s.replace(/\d{4}年\d{1,2}月号/g, '').replace(/\d{1,2}月号/g, '')
    .replace(/第\d+巻/g, '').replace(/\d+巻/g, '').replace(/vol\d+/g, '');
  for (const t of [...TYPE_TOKENS, ...EDITION_TOKENS, ...DECORATION_TOKENS]) s = s.split(normNameKey(t)).join('');
  return s.replace(/\d+$/g, '');
}
// 自動経路の改名は核を保った正式化だけ。核の置き換え（別作品・別商品）は許さない。
function renameAllowed(baseName, candName) {
  const a = nameCore(baseName), b = nameCore(candName);
  return a.length >= 2 && b.length >= 2 && b.includes(a);
}
// 既存 base に候補 cand の名前を当ててよいか。別号・別巻・別作品・版/特典違い・総称は別商品。
function nameCompatible(base, cand) {
  const baseName = base?.name || '', candName = cand?.name || '';
  if (!candName || isGenericName(candName)) return false;
  if (!baseName) return true;
  if (normNameKey(baseName) === normNameKey(candName)) return true;
  const ia = extractIssue(baseName), ib = extractIssue(candName);
  if (ia && ib && (ia.month !== ib.month || (ia.year && ib.year && ia.year !== ib.year))) return false;
  if (!!ia !== !!ib) return false;
  const va = extractVolume(baseName), vb = extractVolume(candName);
  if (va != null && vb != null && va !== vb) return false;
  // 商品種別・版は、片方にだけある場合も別商品として扱う（正式名は種別・版を落とさない）
  const ta = tokensIn(baseName, TYPE_TOKENS), tb = tokensIn(candName, TYPE_TOKENS);
  if ((ta.length || tb.length) && !ta.some(t => tb.includes(t))) return false;
  const ea = tokensIn(baseName, EDITION_TOKENS), eb = tokensIn(candName, EDITION_TOKENS);
  if ((ea.length || eb.length) && !ea.some(t => eb.includes(t))) return false;
  const coreA = nameCore(baseName), coreB = nameCore(candName);
  // 核が無い名前（種別だけ・総称だけ）は特定できない
  if (coreA.length < 2 || coreB.length < 2) return false;
  if (coreA === coreB) return true;
  const shorter = coreA.length <= coreB.length ? coreA : coreB;
  const longer = coreA.length <= coreB.length ? coreB : coreA;
  return shorter.length >= 3 && longer.includes(shorter)
    && shorter.length / longer.length >= 0.4;
}

// ---------- 根拠確認 ----------
const VAGUE_PERIOD_RE = /(上旬|中旬|下旬|月中|月末|年内|頃|ごろ)/;
const isVagueDeliveryText = t => {
  const s = String(t || '').trim();
  return !!s && (VAGUE_PERIOD_RE.test(s) || /^\d{4}年\d{1,2}月$/.test(s) || /^\d{4}\/\d{1,2}$/.test(s)
    || /^\d{1,2}月(中|末)$/.test(s));
};
function validDeliveryText(t) {
  t = String(t || '').trim();
  return t && !/(周|星期)/.test(t)
    && (/^(\d{4}年)?\d{1,2}月(\d{1,2}日|上旬|中旬|下旬|中|末)?(頃|ごろ)?$/.test(t)
      || /^\d{4}年内(頃|ごろ)?$/.test(t) || /^\d{4}\/\d{1,2}(\/\d{1,2})?$/.test(t)) ? t : '';
}
// 根拠文面中の日付をすべて拾う（年月日 / 年月日スラッシュ / 月日だけ）
function evidenceDates(text) {
  const s = String(text || '').normalize('NFKC');
  const out = [];
  const push = (y, mo, d, index, raw) => {
    const after = s.slice(index + raw.length, index + raw.length + 14);
    const tm = after.match(/^\s*(?:[（(][日月火水木金土][）)])?\s*(\d{1,2})[:時](\d{1,2})?分?/);
    out.push({ y: y ? +y : null, mo: +mo, d: +d, index, raw, time: tm ? { h: +tm[1], mi: +(tm[2] || 0) } : null });
  };
  let m;
  const re1 = /(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/g;
  while ((m = re1.exec(s))) push(m[1], m[2], m[3], m.index, m[0]);
  const re2 = /(\d{4})[/-](\d{1,2})[/-](\d{1,2})/g;
  while ((m = re2.exec(s))) push(m[1], m[2], m[3], m.index, m[0]);
  const re3 = /(?<!\d)(\d{1,2})\s*月\s*(\d{1,2})\s*日/g;
  while ((m = re3.exec(s))) {
    if (!out.some(o => m.index >= o.index && m.index < o.index + o.raw.length)) push(null, m[1], m[2], m.index, m[0]);
  }
  return out.sort((a, b) => a.index - b.index);
}
// 日付を支配する項目名。同じ文の中で最も近い項目名が日付の意味を決める。
// 締切・終了・期限・発送予定として書かれた日付は、別の項目の日付にしない。
const DATE_LABEL_DEFS = [
  { type: 'sale', re: /(販売開始|予約開始|受注開始|予約受付開始|発売日|発売予定日|リリース日|発売)/g },
  { type: 'salePeriod', re: /(販売期間|受注期間|予約期間)/g },
  { type: 'delivery', re: /(お届け予定日|お届け予定|到着予定日|到着予定|配達予定日|配達予定|配送予定日|お届け日|到着日|配達日)/g },
  { type: 'purchase', re: /(注文日|購入日|ご注文日|注文日時|購入日時|注文受付日|申込日|申し込み日|注文完了|購入完了|予約完了)/g },
  { type: 'eventEnd', re: /(終了日時|終了日|閉場|閉会)/g },
  { type: 'event', re: /(開催日時|開催日|イベント日|公演日|入場日|受取日|受け取り日|交換日|日時|日程|開催|入場|公演)/g },
  { type: 'shipping', re: /(発送予定日|発送予定|発送日|出荷予定日|出荷日)/g },
  { type: 'deadline', re: /(締切|締め切り|期限|受付終了|販売終了|予約終了|終了)/g },
];
function segmentAround(text, index) {
  const source = String(text || '');
  let start = 0, end = source.length;
  for (let i = index - 1; i >= 0; i--) if ('\n。；;'.includes(source[i])) { start = i + 1; break; }
  for (let j = index; j < source.length; j++) if ('\n。；;'.includes(source[j])) { end = j; break; }
  return { text: source.slice(start, end).trim(), start, end };
}
function segmentWithValue(evidence, value) {
  const source = String(evidence || '').normalize('NFKC');
  const needle = String(value || '').normalize('NFKC').trim();
  if (!source || !needle) return '';
  const index = source.indexOf(needle);
  if (index >= 0) return segmentAround(source, index).text.slice(0, 300);
  const key = normNameKey(needle);
  if (key.length >= 2) {
    for (const line of source.split('\n')) {
      if (normNameKey(line).includes(key)) return line.trim().slice(0, 300);
    }
  }
  return '';
}
// 候補日付が根拠文面で指定の意味として明記されているか。
// 戻り値は {segment, time}（根拠の文と時刻）or null。
function findEvidenceDate(evidence, candISO, type) {
  const p = jstParts(candISO);
  if (!p || !evidence) return null;
  const s = String(evidence).normalize('NFKC');
  const dates = evidenceDates(s);
  const labels = [];
  for (const def of DATE_LABEL_DEFS) {
    const re = new RegExp(def.re.source, 'g');
    let m;
    while ((m = re.exec(s))) labels.push({ type: def.type, index: m.index, end: m.index + m[0].length });
  }
  labels.sort((a, b) => a.index - b.index || b.end - a.end);
  const usable = labels.filter((label, i) => !labels.some((other, j) =>
    j !== i && other.index <= label.index && label.end <= other.end
    && (other.end - other.index) > (label.end - label.index)));
  for (let d = 0; d < dates.length; d++) {
    const occ = dates[d];
    if (occ.mo !== p.mo || occ.d !== p.d || (occ.y && occ.y !== p.y)) continue;
    const segment = segmentAround(s, occ.index);
    const inSegment = usable.filter(l => l.index >= segment.start && l.index < segment.end);
    let governing = null;
    for (const label of inSegment) {
      if (label.end > occ.index || occ.index - label.end > 48) continue;
      if (dates.some(o => o !== occ && o.index >= label.end && o.index < occ.index)) continue;
      if (!governing || label.index > governing.index) governing = label;
    }
    if (!governing) {
      governing = inSegment
        .filter(l => l.index >= occ.index + occ.raw.length
          && l.index - (occ.index + occ.raw.length) <= 12)
        .sort((a, b) => a.index - b.index)[0] || null;
    }
    if (!governing) continue;
    const beforeDate = s.slice(Math.max(segment.start, occ.index - 20), occ.index);
    const isRangeEnd = /(〜|～|~|から)\s*$/.test(beforeDate)
      && dates.some(o => o.index >= segment.start && o.index < occ.index);
    if (isRangeEnd && governing.type !== 'sale') continue;
    if (isRangeEnd && governing.end < occ.index - 4) continue;
    const afterDate = s.slice(occ.index + occ.raw.length, occ.index + occ.raw.length + 8);
    if (/^\s*(まで|締切|締め切り|期限)/.test(afterDate)) {
      const next = dates[d + 1];
      const rangeStart = governing.type === 'salePeriod' && next && next.index < segment.end
        && /(〜|～|~|から)/.test(s.slice(occ.index + occ.raw.length, next.index));
      if (!rangeStart) continue;
    }
    if (governing.type === type) {
      return { segment: segment.text.slice(0, 300), time: occ.time };
    }
    if (type === 'sale' && governing.type === 'salePeriod') {
      const next = dates[d + 1];
      if (next && next.index < segment.end
        && /(〜|～|~|から)/.test(s.slice(occ.index + occ.raw.length, next.index))) {
        return { segment: segment.text.slice(0, 300), time: occ.time };
      }
    }
  }
  return null;
}
const evidenceHas = (evidence, value) => {
  const v = String(value || '').normalize('NFKC').trim();
  return !!v && String(evidence || '').normalize('NFKC').includes(v);
};
// 価格が文の中で価格として明記されているか。合計・送料だけの文は商品価格にしない。
function priceEvidenceSegment(evidence, price, quantity = 1) {
  const s = String(evidence || '').normalize('NFKC');
  if (!s || price === '' || price == null) return '';
  const amounts = [Number(price), Number(price) * Math.max(1, quantity)];
  for (const m of s.matchAll(/([\d,]+)\s*円/g)) {
    if (!amounts.includes(Number(m[1].replace(/,/g, '')))) continue;
    const segment = segmentAround(s, m.index).text;
    if (/(合計|小計|送料|手数料|税額|ポイント)/.test(segment)
      && !/(価格|単価|商品代金|販売価格|定価)/.test(segment)) continue;
    return segment.slice(0, 300);
  }
  return '';
}
const evidenceHasPrice = (evidence, price, quantity = 1) =>
  !!priceEvidenceSegment(evidence, price, quantity);
// 商品名の核と判別子が根拠文面に明記されているか
function nameGroundedInEvidence(name, evidence) {
  const haystack = normNameKey(evidence);
  if (!name || !haystack) return false;
  if (haystack.includes(normNameKey(name))) return true;
  const core = nameCore(name);
  if (core.length < 2 || !haystack.includes(core)) return false;
  const issue = extractIssue(name);
  if (issue) {
    const issueText = String(name).match(/\d{4}\s*年\s*\d{1,2}\s*月号|\d{1,2}\s*月号/);
    if (!issueText || !haystack.includes(normNameKey(issueText[0]))) return false;
  }
  const volume = extractVolume(name);
  if (volume != null) {
    const ok = haystack.includes(`${volume}巻`) || haystack.includes(`第${volume}巻`)
      || haystack.includes(`vol${volume}`) || haystack.includes(`${core}${volume}`);
    if (!ok) return false;
  }
  for (const token of [...tokensIn(name, TYPE_TOKENS), ...tokensIn(name, EDITION_TOKENS),
    ...DECORATION_TOKENS.filter(t => String(name).includes(t))]) {
    if (!haystack.includes(normNameKey(token))) return false;
  }
  return true;
}
function statusEvidenceSegment(status, evidence) {
  const patterns = {
    '配送待ち': /(注文|予約|受注|発送|購入|申込|申し込み)/,
    '購入済': /(購入|注文|支払|当選|発券|交換|受取|受け取り)/,
    '到着済': /(配達完了|お届け完了|到着|受取完了|受け取り完了|配達しました|お届けしました)/,
  };
  const re = patterns[status];
  if (!re) return '';
  const m = String(evidence || '').normalize('NFKC').match(re);
  return m ? segmentAround(String(evidence).normalize('NFKC'), m.index).text.slice(0, 300) : null;
}
const SNS_HOST_RE = /(^|\.)(instagram\.com|x\.com|twitter\.com|threads\.(net|com)|facebook\.com|youtube\.com|youtu\.be|tiktok\.com|pixiv\.net)$/i;
const isSnsUrl = u => { try { return SNS_HOST_RE.test(new URL(u).hostname); } catch { return false; } };
const isBadImageUrl = u => {
  const s = String(u || '');
  if (!s) return true;
  if (s.startsWith('data:')) return false;
  if (isSnsUrl(s)) return true;
  try {
    if (/(^|\.)(cdninstagram\.com|fbcdn\.net|ytimg\.com)$/i.test(new URL(s).hostname)) return true;
  } catch { return true; }
  const key = s.toLowerCase().replace(/%20/g, ' ').replace(/[_\-.]+/g, ' ');
  return /(logo|icon|banner|mascot|favicon|no ?image|noimg|image ?not ?available|not ?available|unavailable|now ?printing|coming ?soon|placeholder|dummy ?(image|img)|default ?(image|img|ogp|share)|shop ?default|store ?default|(ogp|share|sns) ?(image|img|default)|assets\/(common|share)\/|site ?image|no ?photo)/i.test(key);
};

// ---------- 書き込みの共通入口 admitWrite ----------
const SEARCH_ALLOWED = new Set(['work', 'price', 'image', 'themeColor', 'saleStartAt', 'shop', 'sourceUrl', 'deliveryText']);
const IMAGE_ALLOWED = new Set(['image', 'themeColor']);
const MAIL_BLOCKED = new Set(['memo', 'reminderMinutes', 'themeColor', 'deletedAt', 'method', 'allDay']);

// candidate の項目を内部キーへそろえる（Firestore項目名でも受ける）。部分項目のまま返す。
function candidateFields(candidate) {
  const out = {};
  if (!candidate || typeof candidate !== 'object') return out;
  for (const f of ITEM_FIELDS) {
    let v = candidate[f.key];
    if (v === undefined && f.key === 'image') v = candidate.imageData ?? candidate.imageUrl;
    if (v === undefined && f.aliases) for (const a of f.aliases) if (candidate[a] !== undefined) { v = candidate[a]; break; }
    if (v !== undefined) out[f.key] = coerceValue(f, v);
  }
  return out;
}

function admitWrite(existing, candidate, source) {
  const accepted = [], rejected = [];
  const reject = (key, reason) => rejected.push({ key, reason });
  const fields = candidateFields(candidate);
  const evidence = String(candidate?.evidence || '');
  const manualKeys = new Set(candidate?.manualKeys || []);
  const confirmedKeys = new Set(candidate?.confirmedKeys || []);
  const isManual = source === 'manual';
  const isRestore = source === 'restore';
  const auto = !isManual && !isRestore;
  const base = existing ? normalizeItem(existing) : null;
  const manual = base ? normalizeManualFields(base.manualFields) : {};
  const mailAt = candidate?.mailDate || candidate?.evidenceAt || '';
  const stale = !!(base && mailAt && base.updatedAt && new Date(mailAt) < new Date(base.updatedAt));
  const restoreStale = !!(base && isRestore && candidate?.updatedAt && base.updatedAt
    && new Date(candidate.updatedAt) < new Date(base.updatedAt));

  // --- 1. 対象特定 ---
  if (base && candidate?.id && candidate.id !== base.id) {
    return { ok: false, item: base, accepted, rejected: [{ key: 'id', reason: '対象IDが一致しない' }], needsConfirmation: true };
  }
  // 根拠文面側の商品名が別商品なら、候補名が既存に寄せられていても当てない
  if (base && candidate?.evidenceName && !isGenericName(candidate.evidenceName)
    && base.name && !nameCompatible(base, { name: candidate.evidenceName })) {
    return { ok: false, item: base, accepted, rejected: [{ key: 'name', reason: '根拠文面が別商品' }], needsConfirmation: true };
  }
  if (!base) {
    if (auto && isGenericName(fields.name)) {
      return { ok: false, item: null, accepted, rejected: [{ key: 'name', reason: '総称のため対象を特定できない' }], needsConfirmation: true };
    }
    if (auto && !fields.name) {
      return { ok: false, item: null, accepted, rejected: [{ key: 'name', reason: '商品名がない' }], needsConfirmation: true };
    }
  } else if (auto || confirmedKeys.size || isRestore) {
    // 注文番号だけでは当てない。名前の互換が要る（総称は対象1件＋注文番号一致のときだけ）
    if (isGenericName(fields.name)) {
      const singleTarget = Number(candidate?.targetCount) === 1;
      const orderMatch = !!(fields.orderNumber && base.orderNumber && fields.orderNumber === base.orderNumber);
      if (!(singleTarget && orderMatch)) {
        return { ok: false, item: base, accepted, rejected: [{ key: 'name', reason: '総称のため確認が必要' }], needsConfirmation: true };
      }
      delete fields.name; // 総称名そのものは書き込まない
    } else if (fields.name && !nameCompatible(base, fields)) {
      return { ok: false, item: base, accepted, rejected: [{ key: 'name', reason: '別商品の名前' }], needsConfirmation: true };
    } else if (!fields.name && auto) {
      return { ok: false, item: base, accepted, rejected: [{ key: 'name', reason: '名前がないため対象を特定できない' }], needsConfirmation: true };
    }
    // 別作品の候補は当てない（名前が完全一致する場合の作品修正だけ除く）
    if (fields.work && base.work && fields.work !== base.work
      && !['合同誌', '創作'].includes(fields.work) && !['合同誌', '創作'].includes(base.work)
      && normNameKey(fields.name || '') !== normNameKey(base.name)) {
      return { ok: false, item: base, accepted, rejected: [{ key: 'work', reason: '別作品' }], needsConfirmation: true };
    }
  }

  const item = base ? { ...base } : blankItem();
  if (!base && candidate?.id) item.id = candidate.id;
  if (base) item.id = base.id;

  // 状態は購入方法の流れに合わせる（通販の購入済＝配送待ち、現地の配送待ち/到着済＝購入済）
  const method = fields.method || item.method;
  if (fields.status && auto) {
    if (method === 'online' && fields.status === '購入済') fields.status = '配送待ち';
    if (method === 'local' && ['配送待ち', '到着済'].includes(fields.status)) fields.status = '購入済';
  }
  // v122: 自動読み取りの場所は、材料の表記（placeRaw）が既存の場所・
  // イベントと同じものなら既存表記に寄せる。手入力・復元は変えない。
  let placeRaw = String(candidate?.placeRaw || '').trim();
  if (auto && fields.place) {
    const resolved = resolveKnownPlace(placeRaw || fields.place,
      candidate?.placeKnown, candidate?.knownPlaces || []);
    if (resolved) {
      if (!placeRaw) placeRaw = fields.place;
      fields.place = resolved;
    }
  }

  for (const f of ITEM_FIELDS) {
    const key = f.key;
    if (!(key in fields)) continue;
    if (['createdAt', 'updatedAt', 'manualFields', 'provenance'].includes(key)) continue;
    let value = fields[key];
    let provEvidence = '';
    const current = base ? base[key] : undefined;
    const userEdited = isManual && (manualKeys.has(key) || (!manualKeys.size && !confirmedKeys.size));
    const userConfirmed = isManual && confirmedKeys.has(key);
    // v120: ドラッグ順は本人のドラッグ（manualKeys）と読み込み復元だけが書く
    if (key === 'sortOrder' && base && !userEdited && !isRestore) {
      reject(key, '並び順はドラッグでだけ変える'); continue;
    }

    if (base && valuesEqual(current, value)) { accepted.push(key); continue; }
    // 自動経路は空欄で既存を消さない
    if (auto && base && isEmptyValue(f, value)) { reject(key, '空欄では上書きしない'); continue; }
    if (userConfirmed && !userEdited && base && isEmptyValue(f, value) && !isEmptyValue(f, current)) {
      reject(key, '確認フォームの空欄では消さない'); continue;
    }
    if (userConfirmed && !userEdited && base) {
      if (key === 'status' && (STATUS_RANK[value] ?? -1) < (STATUS_RANK[current] ?? 99)) {
        reject(key, '状態は前進のみ'); continue;
      }
      if (key === 'price' && !(Number(value) > 0) && Number(current) > 0) {
        reject(key, '0円以下の価格では置き換えない'); continue;
      }
      if (key === 'deliveryText' && isVagueDeliveryText(value)) {
        reject(key, '曖昧な時期は入れない'); continue;
      }
      if (key === 'image' && isBadImageUrl(value)) {
        reject(key, '画像候補が不適切'); continue;
      }
    }
    // 手入力項目は自動経路・確認だけの項目で書き換えない（状態の前進だけは通す）
    if (base && key in manual && !userEdited && !(key === 'status' && (STATUS_RANK[value] ?? -1) > (STATUS_RANK[current] ?? 99))) {
      reject(key, '手入力項目'); continue;
    }
    // 自動経路は既存値を置き換えない（空欄補完と状態の前進だけ）。
    // 正当な更新は確認フォーム（confirmedKeys）か手入力で通す。
    const mailOrderMatch = source === 'mail' && base?.orderNumber && evidence.includes(base.orderNumber);
    const formalName = key === 'name' && source === 'mail' && renameAllowed(current, value);
    const searchPrice = key === 'price' && source === 'search' && evidenceHasPrice(evidence, value, fields.quantity ?? item.quantity);
    if (auto && base && !isEmptyValue(f, current) && key !== 'status'
      && !valuesEqual(current, value) && !mailOrderMatch && !formalName && !searchPrice) {
      reject(key, '自動経路では既存値を置き換えない（空欄補完だけ）'); continue;
    }
    if (auto && stale && base && !isEmptyValue(f, current) && key !== 'status') {
      reject(key, '古い情報'); continue;
    }
    if (restoreStale && base && !isEmptyValue(f, current) && key !== 'status') {
      reject(key, '古いバックアップでは巻き戻さない'); continue;
    }
    // 経路ごとの許可範囲
    if (source === 'search' && base && !SEARCH_ALLOWED.has(key)) { reject(key, '検索では書き換えない'); continue; }
    if (source === 'image' && !IMAGE_ALLOWED.has(key)) { reject(key, '画像経路では書き換えない'); continue; }
    if (source === 'mail' && MAIL_BLOCKED.has(key) && (base || ['reminderMinutes', 'themeColor', 'allDay'].includes(key))) { reject(key, 'メールでは書き換えない'); continue; }
    if (auto && key === 'deletedAt') { reject(key, '自動では削除・復元しない'); continue; }

    // v99: 掃除・復旧で外した値は、全グッズ・全項目で自動経路から再び入れない
    // （League発売日の特例は、記録が残る前の既存汚染用に併せて残す）
    // v114: 発売日は根拠確認を通れば掃除記録があっても再び入れる
    // （誤画像の再入力防止は維持する）
    if (auto && base && !(key === 'saleStartAt' && source === 'search')) {
      const cleared = base.provenance?.[key];
      if (cleared && (/^(restore|cleanup|clear)/.test(String(cleared.source || ''))
        || key === 'image')
        && cleared.clearedValue != null && cleared.clearedValue !== '') {
        const same = f.type === 'datetime'
          ? dateKey(value) === dateKey(cleared.clearedValue)
          : String(value) === String(cleared.clearedValue);
        if (same) { reject(key, '掃除・復旧で外した値は自動で再び入れない'); continue; }
      }
    }
    // --- 2. 根拠確認 ---
    if (auto) {
      const evidenceUrls = candidate?.evidenceUrls || [];
      if (key === 'name') {
        if (base && base.name && value !== base.name && !renameAllowed(base.name, value)) {
          reject(key, '名前の核が変わる改名はしない（別作品・別商品）'); continue;
        }
        if ((!base || value !== base.name) && !nameGroundedInEvidence(value, evidence)) {
          reject(key, '商品名が根拠文面に明記されていない'); continue;
        }
        provEvidence = segmentWithValue(evidence, value) || value;
      }
      if (key === 'orderNumber') {
        if (!evidenceHas(evidence, value)) { reject(key, '注文番号が根拠文面に明記されていない'); continue; }
        provEvidence = segmentWithValue(evidence, value) || value;
      }
      if (key === 'saleStartAt') {
        // v98: 根拠不明として外した既知の日付は自動経路で再び入れない
        if (base && base.name === 'League of HATSUBOSHI' && Number(base.price) === 2357
          && dateKey(value) === '2026-12-28') {
          reject(key, '根拠不明として外した発売日は自動で再び入れない'); continue;
        }
        // v114: 予定・配送待ちでは根拠文面に結び付いた発売日を入れる
        if (source === 'search' && base &&
            !['予定', '配送待ち'].includes(base.status)) {
          reject(key, '到着済み等では検索で発売日を入れない'); continue;
        }
        // v117: 受注生産品・期間文脈の月末日は明示形でも発売日にしない
        if (saleDatePeriodEndSuspect({ name: base?.name || fields.name,
            saleStartAt: value,
            provenance: { saleStartAt: { evidence } } })) {
          reject(key, '月末日で期間末・締切由来の疑いがあるため発売日にしない'); continue;
        }
        const occ = findEvidenceDate(evidence, value, 'sale');
        if (!occ) { reject(key, '本文で発売日に結び付いた日付ではない（締切・期限含む）'); continue; }
        const p = jstParts(value);
        value = occ.time ? jstToISO(p.y, p.mo, p.d, occ.time.h, occ.time.mi) : jstToISO(p.y, p.mo, p.d);
        provEvidence = occ.segment;
      }
      if (key === 'deliveryAt') {
        const occ = findEvidenceDate(evidence, value, 'delivery');
        if (!occ) { reject(key, '本文でお届け予定に結び付いた具体日ではない'); continue; }
        const p = jstParts(value);
        value = jstToISO(p.y, p.mo, p.d);
        provEvidence = occ.segment;
      }
      if (key === 'deliveryText') {
        if (isVagueDeliveryText(value)) { reject(key, '曖昧な時期は入れない'); continue; }
        const m = String(value).match(/(\d{4})年(\d{1,2})月(\d{1,2})日/);
        const occ = m && findEvidenceDate(evidence, jstToISO(+m[1], +m[2], +m[3]), 'delivery');
        if (!occ) { reject(key, '本文でお届け予定に結び付いた具体日ではない'); continue; }
        provEvidence = occ.segment;
      }
      if (key === 'purchaseAt') {
        const sameAsMail = mailAt && dateKey(mailAt) === dateKey(value);
        const occ = findEvidenceDate(evidence, value, 'purchase');
        if (!sameAsMail && !occ) {
          reject(key, '購入日の明記がない（期限・締切含む）'); continue;
        }
        const p = jstParts(value);
        value = jstToISO(p.y, p.mo, p.d);
        provEvidence = occ ? occ.segment : '注文メールの日付';
      }
      if (key === 'eventAt' || key === 'eventEndAt') {
        const occ = findEvidenceDate(evidence, value, key === 'eventEndAt' ? 'eventEnd' : 'event');
        if (!occ) { reject(key, '本文で開催・入場日時に結び付いた日付ではない（締切・期限含む）'); continue; }
        const p = jstParts(value);
        value = occ.time ? jstToISO(p.y, p.mo, p.d, occ.time.h, occ.time.mi) : jstToISO(p.y, p.mo, p.d);
        provEvidence = occ.segment;
      }
      if (key === 'price') {
        if (!(Number(value) > 0)) { reject(key, '0円以下の価格は自動では入れない'); continue; }
        provEvidence = priceEvidenceSegment(evidence, value, fields.quantity ?? item.quantity);
        if (!provEvidence) {
          reject(key, '価格が根拠文面に明記されていない（合計・送料は商品価格ではない）'); continue;
        }
      }
      if (key === 'quantity' && Number(value) > 1) {
        const m = evidence.normalize('NFKC').match(
          new RegExp(`(?:数量|個数|点数)\\s*[:：]?\\s*${Number(value)}\\s*(?:個|点|冊|本)?|${Number(value)}\\s*(?:個|点|冊|本)`));
        if (!m) { reject(key, '個数が根拠文面に明記されていない'); continue; }
        provEvidence = segmentAround(evidence.normalize('NFKC'), m.index).text.slice(0, 300);
      }
      if (key === 'work') {
        if (normNameKey(value) === normNameKey(base?.name || fields.name || '')) { reject(key, '商品名そのままは作品名ではない'); continue; }
        if (/(コミックス|文庫|新書|レーベル|出版社|編集部|百合姫|一迅社|芳文社|講談社|集英社|小学館|KADOKAWA)/.test(String(value)) && !['合同誌','創作'].includes(value)) { reject(key, 'レーベル・出版社名は作品名ではない'); continue; }
        if (base?.work && value !== base.work && !['合同誌', '創作'].includes(value)
          && !['合同誌', '創作'].includes(base.work)) { reject(key, '別作品への書き換え'); continue; }
        if (!['合同誌', '創作'].includes(value)
          && !evidenceHas(evidence, value)
          && !nameCore(base?.name || fields.name || '').includes(normNameKey(value))) {
          reject(key, '作品名が根拠文面・商品名に明記されていない'); continue;
        }
        if (base && !base.work && !['合同誌', '創作'].includes(value)
          && !nameCore(base.name).includes(normNameKey(value))) {
          reject(key, '商品名に含まれない作品名は別作品'); continue;
        }
        provEvidence = segmentWithValue(evidence, value) || value;
      }
      if (key === 'image') {
        if (isBadImageUrl(value) || /(logo|ロゴ|icon|アイコン)/i.test(String(value)) || /(logo|ロゴ)/i.test(evidence.slice(0,200))) { reject(key, 'ロゴ・アイコンは商品画像ではない'); continue; }
        // 画像URLは根拠文面・入力URLに実在するものだけ（題名が根拠の検索経路を除く）
        const titleLike = evidence.length <= 200 ? evidence : '';
        if (!String(value).startsWith('data:')
          && !evidenceHas(evidence, value) && !evidenceUrls.includes(value)
          && !(source === 'image' && titleLike)) {
          reject(key, '根拠文面に実在しない画像URL'); continue;
        }
        const ei = extractIssue(titleLike), bi = extractIssue(base?.name || fields.name || '');
        if (ei && bi && ei.month !== bi.month) { reject(key, '別号の画像'); continue; }
        const evVol = extractVolume(titleLike), baseVol = extractVolume(base?.name || fields.name || '');
        if (evVol != null && baseVol != null && evVol !== baseVol) { reject(key, '別巻の画像'); continue; }
        // v99: 自動経路の画像は、題名・altが商品の核と合うものだけ入れる。
        // 題名が無い・合わない画像は未取得として再試行に回す（間違った画像を入れない）。
        if (!titleLike || nameCore(titleLike).length < 3
          || !nameCompatible({ name: base?.name || fields.name || '' }, { name: titleLike })) {
          reject(key, '画像の題名が商品と合わない'); continue;
        }
        provEvidence = titleLike || segmentWithValue(evidence, value) || value;
      }
      if (key === 'sourceUrl') {
        if (isSnsUrl(value)) { reject(key, 'SNSは商品ページではない'); continue; }
        if (!evidenceHas(evidence, value) && !evidenceUrls.includes(value)) {
          reject(key, '根拠文面・入力に実在しないリンク'); continue;
        }
        provEvidence = segmentWithValue(evidence, value) || value;
      }
      if (key === 'shop') {
        if (!evidenceHas(evidence, value)
          && !normNameKey(evidence).includes(normNameKey(value))) {
          reject(key, '根拠文面に明記されていない'); continue;
        }
        provEvidence = segmentWithValue(evidence, value) || value;
      }
      if (key === 'place') {
        const grounded = v => !!v && (evidenceHas(evidence, v)
          || normNameKey(evidence).includes(normNameKey(v)));
        if (grounded(value)) {
          provEvidence = segmentWithValue(evidence, value) || value;
        } else if (grounded(placeRaw)
          && (candidate?.knownPlaces || []).includes(value)) {
          // v122: 材料の表記が根拠にあり、寄せ先が既存一覧の表記なら通す
          provEvidence = segmentWithValue(evidence, placeRaw) || placeRaw;
        } else {
          reject(key, '根拠文面に明記されていない'); continue;
        }
      }
      if (key === 'memo') {
        if (!evidenceHas(evidence, value)) { reject(key, 'メモが根拠文面に明記されていない'); continue; }
        provEvidence = String(value).slice(0, 300);
      }
      if (key === 'method' && value === 'local') {
        if (!/(チケット|入場|リストバンド|現地|店頭|会場|受け取り|受取|交換)/
          .test(evidence + ' ' + (base?.name || fields.name || ''))) {
          reject(key, '現地購入の根拠が根拠文面に無い'); continue;
        }
        provEvidence = segmentWithValue(evidence, '入場') || '現地';
      }
      if (key === 'status') {
        const from = STATUS_RANK[current], to = STATUS_RANK[value];
        if (base && (from === undefined || to === undefined || to <= from)) { reject(key, '状態は前進のみ'); continue; }
        if (value !== '予定') {
          provEvidence = statusEvidenceSegment(value, evidence);
          if (!provEvidence) { reject(key, '状態の根拠が根拠文面に無い'); continue; }
        }
      }
    }
    if (isRestore && key === 'status' && base) {
      const from = STATUS_RANK[current], to = STATUS_RANK[value];
      if (from !== undefined && to !== undefined && to < from) { reject(key, '状態は前進のみ'); continue; }
    }

    // --- 3. 採用 ---
    const changedValue = !base || !valuesEqual(current, value);
    item[key] = value;
    accepted.push(key);
    if (changedValue && (auto || isManual)) {
      // v106: リンク先から読み取った値の出典（link等）は、確認フォーム保存で
      // manual に上書きしない。本人が直した項目だけ manual にする。
      const candProv = normalizeProvenance(candidate?.provenance)[key];
      const keepCandProv = isManual && candProv && !manualKeys.has(key) &&
        /^(link|search|image|mail)$/.test(String(candProv.source || ''));
      item.provenance = {
        ...normalizeProvenance(item.provenance),
        [key]: keepCandProv ? candProv : {
          source: isManual ? 'manual' : source,
          evidence: String(provEvidence || (isManual ? '手入力・確認' : '')).slice(0, 300),
          origin: String(candidate?.evidenceOrigin || '').slice(0, 300),
          at: new Date().toISOString(),
        },
      };
    }
  }

  // 手入力として記録する項目（新規は初期値と違う項目だけ。空欄の補完を妨げない）
  const now = new Date().toISOString();
  item.manualFields = mergeManualFields(base?.manualFields, candidate?.manualFields);
  item.provenance = mergeProvenance(base?.provenance, item.provenance);
  if (isManual) {
    let mark;
    if (manualKeys.size) mark = [...manualKeys];
    else if (confirmedKeys.size) mark = [];
    else if (!base) {
      const blank = blankItem();
      mark = accepted.filter(k => !valuesEqual(item[k], blank[k]));
    } else mark = accepted;
    for (const k of mark) if (FIELD_BY_KEY[k] && !DIFF_EXCLUDE.has(k)) item.manualFields[k] = now;
  }
  item.createdAt = base?.createdAt || item.createdAt || now;
  item.updatedAt = now;
  const ok = accepted.length > 0 || !base;
  return { ok, item: normalizeItem(item), accepted, rejected, needsConfirmation: false };
}

// ---------- 場所・リンク表示 ----------
function placeInfo(place) {
  const raw = String(place || '').trim();
  if (!raw) return { name: '', href: '', isMap: false, domain: '' };
  const m = raw.match(/https?:\/\/[^\s<>"']+/i);
  if (!m) return { name: raw, href: '', isMap: false, domain: '' };
  const href = m[0].replace(/[)\]、。]+$/, '');
  const rest = raw.replace(m[0], '').replace(/^[\s\-–—:：|｜]+|[\s\-–—:：|｜]+$/g, '').trim();
  let name = rest, isMap = false, domain = '';
  try {
    const u = new URL(href);
    domain = u.hostname.replace(/^www\./, '');
    isMap = /(^|\.)maps\.app\.goo\.gl$/i.test(u.hostname)
      || (/(^|\.)goo\.gl$/i.test(u.hostname) && /^\/maps/i.test(u.pathname))
      || (/(^|\.)google\.[a-z.]+$/i.test(u.hostname) && /^\/maps/i.test(u.pathname))
      || /^maps\.google\./i.test(u.hostname);
    if (!name) {
      const seg = u.pathname.split('/').filter(Boolean);
      const i = seg.findIndex(x => ['place', 'search', 'dir'].includes(x.toLowerCase()));
      if (i >= 0 && seg[i + 1] && !/^@/.test(seg[i + 1])) name = decodeURIComponent(seg[i + 1].replace(/\+/g, ' ')).trim();
      if (!name) name = (u.searchParams.get('q') || u.searchParams.get('query') || u.searchParams.get('destination') || u.searchParams.get('daddr') || '').trim();
      if (!name && isMap) {
        const dm = href.match(/!1s([^!&]+)/);
        if (dm) try { name = decodeURIComponent(dm[1].replace(/\+/g, ' ')).trim(); } catch { /* ignore */ }
      }
      if (!name && !isMap) {
        const last = seg[seg.length - 1] || '';
        if (last && !/^\d+$/.test(last) && !/\.(html?|php|aspx?)$/i.test(last)) {
          try { name = decodeURIComponent(last).replace(/[-_]+/g, ' ').trim(); } catch { /* ignore */ }
        }
      }
      if (/^-?\d+(\.\d+)?\s*,\s*-?\d+(\.\d+)?$/.test(name) || /^(maps|place|search|dir)$/i.test(name)) name = '';
    }
  } catch { /* URLでなければ名前だけ */ }
  return { name, href, isMap, domain };
}
const placeLabel = place => { const i = placeInfo(place); return i.name || (i.href ? (i.isMap ? 'マップ' : i.domain || 'リンク') : ''); };
// v122: 場所・イベント名の表記ゆれ統一。読み取りのときに既に登録されて
// いる場所の一覧を一緒に渡し、新しく読んだ場所が既存のどれかと同じ
// 場所・同じイベントなら、その表記に寄せる。どれとも違うなら材料の
// 表記のまま新しく入れる。材料に場所が無ければ一覧から作らない。
// 既存の登録（手入力含む）自体は書き換えない。
function knownPlacesFromItems(list) {
  const stats = new Map();
  (list || []).forEach((item, idx) => {
    if (!item || item.deletedAt) return;
    const label = placeLabel(item.place).trim();
    if (!label || label === 'マップ' || label === 'リンク' || label.length > 80) return;
    const cur = stats.get(label) || { label, count: 0, manualCount: 0, first: idx };
    cur.count++;
    if (item.manualFields && item.manualFields.place) cur.manualCount++;
    stats.set(label, cur);
  });
  // 本人が手入力した表記を優先し、次に多く使われている表記を前に置く
  return [...stats.values()]
    .sort((a, b) => (b.manualCount > 0) - (a.manualCount > 0)
      || b.count - a.count || a.first - b.first)
    .slice(0, 40).map(x => x.label);
}
const placeCoreLabel = v => String(v || '')
  .replace(/[（(【\[][^）)】\]]*[）)】\]]/g, '').trim();
// C109 / C110 のような英数字コードが両方にあり食い違う場合は別の回・別物
const placeCodeTokens = v => (String(v || '').normalize('NFKC').toLowerCase()
  .match(/[a-z]+\d+|\d+[a-z]+/g) || []).sort().join(',');
function placeCodesConflict(a, b) {
  const ca = placeCodeTokens(a), cb = placeCodeTokens(b);
  return !!(ca && cb && ca !== cb);
}
// rawPlace: 材料にあった表記。knownPlace: AIが「同じ」と判断した既存表記。
// knownPlace は一覧に実在するものだけ受ける（一覧に無い表記は作らない）。
function resolveKnownPlace(rawPlace, knownPlace, knownPlaces) {
  const raw = String(rawPlace || '').trim();
  if (!raw) return '';
  const list = [...new Set((knownPlaces || [])
    .map(v => String(v || '').trim()).filter(Boolean))];
  if (!list.length) return raw;
  const known = String(knownPlace || '').trim();
  if (known && list.includes(known) && !placeCodesConflict(raw, known)) return known;
  const rawLabel = placeLabel(raw) || raw;
  const rawKey = normNameKey(rawLabel);
  if (!rawKey) return raw;
  const usable = list.filter(v => !placeCodesConflict(rawLabel, v));
  const exact = usable.filter(v => normNameKey(placeLabel(v) || v) === rawKey);
  if (exact.length) return exact[0];
  const rawCore = normNameKey(placeCoreLabel(rawLabel));
  if (rawCore.length >= 3) {
    const core = usable.filter(v =>
      normNameKey(placeCoreLabel(placeLabel(v) || v)) === rawCore);
    if (core.length === 1) return core[0];
    if (core.length > 1) return raw; // 候補が複数なら寄せ先を決めない
  }
  const prefix = usable.filter(v => {
    const k = normNameKey(placeLabel(v) || v);
    const short = Math.min(k.length, rawKey.length);
    return short >= 4 && short / Math.max(k.length, rawKey.length) >= 0.6
      && (rawKey.startsWith(k) || k.startsWith(rawKey));
  });
  if (prefix.length === 1) return prefix[0];
  return raw;
}
const knownPlacesPromptLine = list => list && list.length
  ? `既存の場所・イベント一覧（優先順）: ${list.map((p, n) => `${n + 1}. ${p}`).join(' / ')}`
  : '既存の場所・イベント一覧: なし';
function placeHintHtml(place) {
  const pi = placeInfo(place);
  if (!pi.href) return '';
  const label = pi.isMap ? 'マップ ↗' : `${pi.domain || 'リンク'} ↗`;
  return `→ ${pi.name ? esc(pi.name) + '　' : ''}<a target="_blank" rel="noopener" href="${esc(pi.href)}">${esc(label)}</a>`;
}
const sourceHref = url => {
  url = String(url || '').trim();
  return !url ? '' : (/^https?:\/\//i.test(url) ? url : 'https://' + url);
};
const linkDomain = url => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } };

function fmtEventRange(item) {
  if (!item.eventAt) return '—';
  if (!item.eventEndAt) return item.allDay ? `${fmtDate(item.eventAt)}（終日）` : fmtDateTime(item.eventAt);
  const same = dateKey(item.eventAt) === dateKey(item.eventEndAt);
  if (item.allDay) return same ? `${fmtDate(item.eventAt)}（終日）` : `${fmtDate(item.eventAt)}〜${fmtDate(item.eventEndAt)}（終日）`;
  const e = jstParts(item.eventEndAt);
  return same ? `${fmtDateTime(item.eventAt)}〜${pad(e.h)}:${pad(e.mi)}` : `${fmtDateTime(item.eventAt)}〜${fmtDateTime(item.eventEndAt)}`;
}
// 詳細の行。日付は項目名どおりに表示する。
function detailRows(item) {
  const rows = [];
  const push = (key, text, extra = {}) => rows.push({ key, label: fieldLabel(key), text, ...extra });
  if (itemQuantity(item) > 1) push('quantity', `${itemQuantity(item)}個`);
  if (item.saleStartAt || item.method === 'online') {
    push('saleStartAt', item.saleStartAt
      ? (item.allDay ? `${fmtDate(item.saleStartAt)}（終日）` : fmtDateTime(item.saleStartAt)) : '—');
  }
  if (item.purchaseAt || item.method === 'online') push('purchaseAt', fmtDate(item.purchaseAt));
  if (item.deliveryAt || item.deliveryText || item.method === 'online') {
    push('deliveryAt', item.deliveryAt ? fmtDate(item.deliveryAt) : (validDeliveryText(item.deliveryText) || '—'));
  }
  if (item.eventAt || item.method === 'local') push('eventAt', fmtEventRange(item));
  const pi = placeInfo(item.place);
  if (!pi.name && !pi.href) push('place', '—');
  else if (pi.href && pi.isMap) push('place', pi.name, { mapHref: pi.href });
  else if (pi.href) push('place', '', { href: pi.href, linkText: `${pi.name || pi.domain || 'リンク'} ↗` });
  else push('place', pi.name, { mapHref: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(pi.name)}` });
  push('shop', item.shop || '—');
  push('orderNumber', item.orderNumber || '—');
  if (item.sourceUrl) {
    const href = sourceHref(item.sourceUrl);
    push('sourceUrl', '', { href, linkText: `${linkDomain(href) || '商品ページ'} ↗` });
  } else push('sourceUrl', '—');
  push('reminderMinutes', reminderLabel(item.reminderMinutes));
  push('memo', item.memo || '—');
  return rows;
}

// ---------- 予定・カレンダー ----------
function parseVague(text) {
  const m = String(text || '').match(/(\d{4})年(\d{1,2})月(上旬|中旬|下旬)?/);
  if (!m) return null;
  const y = +m[1], mo = +m[2];
  const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  const ranges = { '上旬': [1, 10], '中旬': [11, 20], '下旬': [21, last] };
  const r = ranges[m[3]] || [1, last];
  return { start: jstToISO(y, mo, r[0]), end: jstToISO(y, mo, r[1]) };
}
const parseVagueBand = text => (/(上旬|中旬|下旬)/.test(String(text || '')) ? parseVague(text) : null);

function relevantDate(item) {
  if (item.method !== 'online') return item.eventAt || null;
  if (item.status === '到着済') return item.deliveryAt || item.updatedAt || null;
  if (item.status === '配送待ち') return item.deliveryAt || parseVague(item.deliveryText)?.start || item.saleStartAt || null;
  return item.saleStartAt || item.deliveryAt || parseVague(item.deliveryText)?.start || null;
}
// 次の予定。日付が未定でも未完了グッズをホームから消さず「未定」として最後に並べる。
// 既知の日付を未定とは表示しない（過ぎた予定はその日付のまま出す）。
function isAnnouncementOnly(item, now = new Date()) {
  if (item.status !== '予定') return false;
  if (/(コミックス|文庫|レーベル|出版社|百合姫)/.test(String(item.work || ''))) return true;
  return !item.orderNumber && !item.purchaseAt && item.saleStartAt &&
    new Date(item.saleStartAt) < now;
}
function nextEvent(item, now = new Date()) {
  if (!item || item.deletedAt) return null;
  const events = [];
  if (item.method === 'online') {
    if (item.status === '予定' && item.saleStartAt) {
      events.push({ label: '販売', at: item.saleStartAt, dateOnly: !!item.allDay });
    }
    if (item.status !== '到着済' && (item.deliveryAt || validDeliveryText(item.deliveryText))) {
      events.push({ label: '到着', at: item.deliveryAt || '', dateOnly: true, text: validDeliveryText(item.deliveryText) });
    }
    if (!events.length && item.status === '配送待ち') events.push({ label: '到着', text: '配送予定未定' });
    if (!events.length && item.status === '予定') events.push({ label: '販売', text: '発売日未定' });
  } else if (item.status === '予定') {
    events.push(item.eventAt
      ? { label: '購入', at: item.eventAt, dateOnly: !!item.allDay }
      : { label: '購入', text: '日時未定' });
  }
  if (!events.length) return null;
  const startOfToday = jstToISO(...(() => { const p = jstParts(now); return [p.y, p.mo, p.d]; })());
  const dated = events.filter(e => e.at).sort((a, b) => new Date(a.at) - new Date(b.at));
  const future = dated.filter(e => new Date(e.at) >= new Date(startOfToday));
  if (future.length) return future[0];
  if (dated.length) return dated[dated.length - 1];
  return events[0];
}
const fmtEventAt = e => (e.dateOnly ? fmtDate(e.at) : fmtDateTime(e.at));
function eventText(e) {
  const label = e.label === '販売' ? '発売日' : e.label === '到着' ? '到着予定' : e.label === '購入' ? '予定' : e.label;
  if (e.at) return `${fmtEventAt(e)}　${label}`;
  if (/未定$/.test(e.text || '')) return e.text;
  return `${e.text || ''}　${label}`;
}
function unresolvedList(list, now = new Date()) {
  return list
    .filter(i => !i.deletedAt && !['購入済', '到着済'].includes(i.status) && !isAnnouncementOnly(i, now))
    .map(item => ({ item, ev: nextEvent(item, now) }))
    .filter(x => x.ev)
    .sort((a, b) => new Date(a.ev.at || '2999-01-01') - new Date(b.ev.at || '2999-01-01'));
}
// カレンダーのラベル（購/到/発/現）と、曖昧な配送時期の帯（既存データ表示用）
function calendarEventsFor(list) {
  const labels = {}, bands = {};
  const add = (at, label, item) => { const k = dateKey(at); if (k) (labels[k] ??= []).push({ label, item }); };
  for (const i of list.filter(x => !x.deletedAt)) {
    if (i.method === 'local' && i.eventAt) add(i.eventAt, `現${i.name || '名称未入力'}`, i);
    if (i.method === 'online') {
      if (['予定', '配送待ち'].includes(i.status) && i.saleStartAt) add(i.saleStartAt, `発${i.name || '名称未入力'}`, i);
      if (i.purchaseAt) add(i.purchaseAt, `購${i.name || '名称未入力'}`, i);
      if (i.deliveryAt) add(i.deliveryAt, `到${i.name || '名称未入力'}`, i);
      else {
        const v = parseVagueBand(validDeliveryText(i.deliveryText));
        if (v) {
          for (let t = new Date(v.start); t <= new Date(v.end); t = new Date(t.getTime() + 86400000)) {
            bands[dateKey(t)] = i.status === '配送待ち' ? 'yellow' : 'blue';
          }
        }
      }
    }
  }
  return { labels, bands };
}

// ---------- 集計 ----------
// 予定額: 到着するまで。配送予定未定も落とさず今月の予定額に入れる。
// 購入額: 到着した月（現地は購入した月）。
function summaryBucket(item, now = new Date()) {
  const currentMonth = monthKey(now);
  const isPurchased = ['購入済', '到着済'].includes(item.status);
  if (item.method === 'local') {
    const m = isPurchased
      ? monthKey(item.eventAt || item.purchaseAt || item.updatedAt || item.createdAt)
      : monthKey(item.eventAt);
    return {
      type: isPurchased ? 'purchased' : 'planned',
      month: m || currentMonth,
    };
  }
  if (isPurchased) {
    const m = monthKey(item.deliveryAt || item.purchaseAt || item.updatedAt || item.createdAt);
    return { type: 'purchased', month: m || currentMonth };
  }
  // 予定額は購入済・到着済になるまで今月に全額入れる（1グッズ1バケットで二重集計なし）。
  return { type: 'planned', month: currentMonth };
}
function summaryItemsFor(list, opts = {}, now = new Date()) {
  const { scope = 'month', mk = '', year = 0, type = '', work = null } = opts;
  const yearPrefix = year ? `${year}-` : '';
  return (list || []).filter(i => {
    if (!i || i.deletedAt) return false;
    const b = summaryBucket(i, now);
    if (scope === 'year') {
      if (!b.month.startsWith(yearPrefix)) return false;
    } else if (mk && b.month !== mk) {
      return false;
    }
    if (type && b.type !== type) return false;
    if (work != null) {
      const w = String(i.work || '').trim() || '作品未入力';
      if (w !== work) return false;
    }
    return true;
  });
}
function monthTotalsFor(list, mk, now = new Date()) {
  let planned = 0, purchased = 0;
  for (const i of list.filter(x => !x.deletedAt)) {
    const b = summaryBucket(i, now);
    if (b.month !== mk) continue;
    if (b.type === 'planned') planned += itemTotalValue(i); else purchased += itemTotalValue(i);
  }
  return { planned, purchased };
}
function yearTotalsFor(list, year, now = new Date()) {
  const prefix = `${year}-`;
  let planned = 0, purchased = 0;
  for (const i of list.filter(x => !x.deletedAt)) {
    const b = summaryBucket(i, now);
    if (!b.month.startsWith(prefix)) continue;
    if (b.type === 'planned') planned += itemTotalValue(i); else purchased += itemTotalValue(i);
  }
  return { planned, purchased };
}
// 作品別: 単独作品名 / 合同誌 / 創作。全額を1回だけ数える（分け合わない）。
function workTotalsFor(list, mk, now = new Date()) {
  const works = {};
  for (const i of summaryItemsFor(list, { scope: 'month', mk, type: 'purchased' }, now)) {
    const w = String(i.work || '').trim() || '作品未入力';
    works[w] = (works[w] || 0) + itemTotalValue(i);
  }
  return Object.entries(works).sort((a, b) => b[1] - a[1]);
}
function yearWorkTotalsFor(list, year, now = new Date()) {
  const works = {};
  for (const i of summaryItemsFor(list, { scope: 'year', year, type: 'purchased' }, now)) {
    const w = String(i.work || '').trim() || '作品未入力';
    works[w] = (works[w] || 0) + itemTotalValue(i);
  }
  return Object.entries(works).sort((a, b) => b[1] - a[1]);
}
function niceStep(max) {
  const raw = max / 4 || 1000, pow = 10 ** Math.floor(Math.log10(raw));
  for (const n of [1, 2, 2.5, 5, 10]) if (raw <= n * pow) return n * pow;
  return 10 * pow;
}

// ---------- 重複判定 ----------
function duplicateOf(candidate, list) {
  return list.find(i => {
    if (i.deletedAt || i.id === candidate.id) return false;
    if (!nameCompatible(i, candidate)) return false;
    if (normNameKey(i.name) === normNameKey(candidate.name)
      && (!i.work || !candidate.work || i.work === candidate.work)) return true;
    return (candidate.mailId && i.mailId === candidate.mailId)
      || (candidate.orderNumber && i.orderNumber === candidate.orderNumber)
      || (candidate.sourceUrl && i.sourceUrl === candidate.sourceUrl)
      || (candidate.price !== '' && candidate.price != null && +i.price === +candidate.price
        && dateKey(relevantDate(i) || '') === dateKey(relevantDate(candidate) || '')
        && dateKey(relevantDate(candidate) || '') !== '');
  });
}

// ---------- 状態・端末内保存 ----------
const DEFAULT_FILTERS = { status: ['予定', '配送待ち', '購入済', '到着済'], method: ['現地', '通販'] };
const storage = typeof localStorage !== 'undefined' ? localStorage : null;
const load = (k, fallback) => { try { return JSON.parse(storage?.getItem(k)) ?? fallback; } catch { return fallback; } };
const save = (k, v) => { try { storage?.setItem(k, JSON.stringify(v)); } catch { /* 容量超過などは同期側に任せる */ } };

let items = (Array.isArray(load('gl-items', [])) ? load('gl-items', []) : []).map(normalizeItem);
let links = (Array.isArray(load('gl-links', [])) ? load('gl-links', []) : []).map(x => normalizeLink(x));
const defaultSettings = () => ({
  firebaseConfig: '', vapidKey: '',
  geminiKey: '', geminiModel: '', geminiModelMode: '', geminiAutoBaseModel: '',
  geminiResolvedModel: '', geminiModelCheckedAt: 0,
  appliedImportedResetId: '',
  notification: {
    enabled: false,
    sale: { y: 0, mo: 0, d: 0, h: 1, mi: 0 },
    delivery: { y: 0, mo: 0, d: 1, h: 0, mi: 0 },
    local: { y: 0, mo: 0, d: 1, h: 0, mi: 0 },
  },
  filters: structuredClone(DEFAULT_FILTERS),
  linkFolderOrder: [],
  corrections: [],
  deviceId: uid(),
});
let settings = Object.assign(defaultSettings(), load('gl-settings', {}));
settings.notification = Object.assign(defaultSettings().notification, settings.notification || {});
settings.filters = Object.assign(structuredClone(DEFAULT_FILTERS), settings.filters || {});

const nowParts = jstParts(new Date());
let state = {
  tab: 'home', view: 'main',
  month: { y: nowParts.y, mo: nowParts.mo },
  summaryMonth: { y: nowParts.y, mo: nowParts.mo },
  summaryMode: 'month', summaryYear: nowParts.y, summaryYearMonth: nowParts.mo, summaryList: null,
  search: '', filter: { status: 'すべて', method: 'すべて', sort: '日付' },
  // v123: グループ見出しの開閉（端末内だけに覚える。同期データには入れない）
  collapsedGroups: (() => { const v = load('gl-collapsed-groups', {}); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; })(),
  detailId: null, candidates: null, originalCandidates: null, errors: [],
  duplicateChoices: {}, worksExpanded: false,
  authUser: null, syncState: 'この端末', pending: [],
  linkFolder: '', linkEditId: null, linkDraftUrl: '', linkDraft: null, linkEditBase: null,
  editBase: null, editing: false, registerDraft: null,
  overlayOpen: false, replaceNextNav: false, pendingSyncRender: false,
  pendingGeminiResolvedModel: '',
};
// v149: 開いた時点で端末内の最新写し（最後に同期した画面）をそのまま出す。
// サーバー確認は裏で進め、内容が変わったときだけ静かに描き直す。
// v115の「サーバー最新が届くまで空の画面」は、一瞬何も見えない画面と
// 再読み込みみたいな切り替わりになるためやめた（本人指示 2026-12-21）。
// v160: 開いた時に端末内の古い写しを一瞬出してから新しい情報へ
// 切り替わる形をなくす。同期設定がある端末では、サーバー最新が
// 届くまで古い情報を出さず地の色だけにし、届いた画面を最初に出す。
// 届かない場合（オフライン等）は上限時間で端末内の画面を出す。
// v161: 初期化の最後ではなく宣言時点で保持を決める。
let startupHold160 = !!settings.firebaseConfig;
let startupHoldTimer160 = null;
function shouldHoldStartup160(hasConfig, serverConfirmed, elapsedMs) {
  return !!hasConfig && !serverConfirmed && elapsedMs < 6000;
}
function releaseStartupHold160() {
  if (!startupHold160) return;
  startupHold160 = false;
  if (startupHoldTimer160) { clearTimeout(startupHoldTimer160); startupHoldTimer160 = null; }
  render();
}
let searchComposing = false; // v123: 日本語変換中は画面を作り直さない
let fb = null;
let unsubscribers = [];
let pickedImage = '';
let pickedFile = null; // { name, mimeType, data, text }
let attachMenuOpen = false;

const persistSettings = () => save('gl-settings', settings);
const persistItems = () => save('gl-items', items);
const persistLinks = () => save('gl-links', links);
// v112: 未送信の手入力だけを守るため、送信が確認できるまで項目を記録する。
// manualFields の時刻だけでは、送信済みの古い手入力と未送信を区別できず、
// クラウドで掃除された値を端末が押し戻して端末ごとに違う画面になっていた。
let pendingManual = load('gl-pending-manual', {});
if (!pendingManual || typeof pendingManual !== 'object' || Array.isArray(pendingManual)) pendingManual = {};
const persistPendingManual = () => save('gl-pending-manual', pendingManual);
function markPendingManual(id, keys) {
  if (!id || !keys?.length) return;
  pendingManual[id] = { ...(pendingManual[id] || {}) };
  for (const k of keys) pendingManual[id][k] = new Date().toISOString();
  persistPendingManual();
}
function clearPendingManual(id, keys) {
  if (!pendingManual[id]) return;
  if (!keys) delete pendingManual[id];
  else {
    for (const k of keys) delete pendingManual[id][k];
    if (!Object.keys(pendingManual[id]).length) delete pendingManual[id];
  }
  persistPendingManual();
}
function toast(msg) {
  if (!hasDOM) return;
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(t._h);
  t._h = setTimeout(() => t.classList.remove('show'), 2600);
}

// ---------- 戻る操作（履歴） ----------
// 画面の移り変わりを履歴に積み、戻る操作で前の画面へ戻る。同期の再描画では積まない。
function navSnapshot() {
  return {
    tab: state.tab, view: state.view,
    detailId: state.view === 'detail' ? state.detailId : null,
    summaryList: state.view === 'summaryList' ? state.summaryList : null,
    linkFolder: ['linkFolder', 'linkEdit'].includes(state.view) ? state.linkFolder : '',
    linkEditId: state.view === 'linkEdit' ? state.linkEditId : null,
    overlay: !!state.overlayOpen,
  };
}
const navKey = snap => JSON.stringify(snap);
let navStack = [navSnapshot()], navIndex = 0, navApplyingPop = false, navSuppressPop = 0;
function syncHistory() {
  if (!hasDOM || navApplyingPop) return;
  const snap = navSnapshot(), k = navKey(snap);
  if (k === navKey(navStack[navIndex])) { state.replaceNextNav = false; return; }
  // 既にある画面へ戻る場合は履歴を戻して積み直さない
  for (let i = navIndex - 1; i >= 0; i--) {
    if (navKey(navStack[i]) === k) {
      const dist = navIndex - i;
      navIndex = i;
      state.replaceNextNav = false;
      navSuppressPop++;
      try { history.go(-dist); } catch { navSuppressPop--; }
      return;
    }
  }
  if (state.replaceNextNav) {
    state.replaceNextNav = false;
    navStack[navIndex] = snap;
    try { history.replaceState({ glNav: navIndex, snap }, ''); } catch { /* ignore */ }
    return;
  }
  navStack = navStack.slice(0, navIndex + 1);
  navStack.push(snap);
  navIndex++;
  try { history.pushState({ glNav: navIndex, snap }, ''); } catch { /* ignore */ }
}
function goBack() {
  captureDrafts();
  if (navIndex > 0) { history.back(); return; }
  state.view = 'main';
  state.editing = false;
  render();
}
function onPopState(e) {
  if (navSuppressPop > 0) { navSuppressPop--; return; }
  const idx = e.state?.glNav, snap = e.state?.snap;
  if (idx == null || !snap) return;
  captureDrafts();
  navIndex = idx;
  state.tab = snap.tab;
  state.view = snap.view;
  state.detailId = snap.detailId;
  state.summaryList = snap.summaryList || null;
  state.linkFolder = snap.linkFolder;
  state.linkEditId = snap.linkEditId;
  const overlayEl = $('#overlay');
  state.overlayOpen = !!snap.overlay && !!overlayEl?.innerHTML;
  if (!state.overlayOpen && overlayEl) overlayEl.innerHTML = '';
  if (state.view === 'main') state.editing = false;
  navApplyingPop = true;
  render();
  navApplyingPop = false;
  const cur = navSnapshot();
  if (navKey(cur) !== navKey(navStack[navIndex])) {
    navStack[navIndex] = cur;
    try { history.replaceState({ glNav: navIndex, snap: cur }, ''); } catch { /* ignore */ }
  }
}
const EDITING_VIEWS = new Set(['register', 'confirm', 'linkEdit', 'notification', 'ai', 'account', 'filterEdit']);
function isEditingView() {
  if (!hasDOM) return false;
  if (EDITING_VIEWS.has(state.view)) return true;
  const a = document.activeElement;
  return !!(a && ['INPUT', 'TEXTAREA', 'SELECT'].includes(a.tagName) && a.type !== 'checkbox' && a.closest?.('#app'));
}
// 同期由来の再描画は静かに反映する:
// - 内容が変わっていなければ描き直さない（自分の保存の反響・同期状態だけの変化含む）
// - 編集中・オーバーレイ表示中・指が触れている間は保留し、操作を邪魔しない
// - スクロール位置と開いている画面は変えない（復元はアニメーションなし）
let pointerDownCount = 0;
let lastSyncSignature = '';
function syncSignature() {
  try {
    return JSON.stringify({
      view: state.view, tab: state.tab, detailId: state.detailId,
      month: state.month, summaryMonth: state.summaryMonth, summaryMode: state.summaryMode, summaryYear: state.summaryYear, summaryYearMonth: state.summaryYearMonth, summaryList: state.summaryList, search: state.search,
      filter: state.filter, linkFolder: state.linkFolder,
      items, links, pending: state.pending,
      notification: settings.notification, filters: settings.filters, linkFolderOrder: settings.linkFolderOrder,
      // v149: 同期状態・アカウントは設定系画面でだけ見える。メイン画面では
      // 同期の進行だけで全体を描き直さない（切り替わって見える原因）。
      syncState: ['settings', 'account'].includes(state.view) ? state.syncState : '',
      auth: ['settings', 'account'].includes(state.view) ? state.authUser?.email || '' : '',
    });
  } catch { return String(Date.now()); }
}
function shouldSyncRender(prev, next) { return prev !== next; }
function requestSyncRender() {
  if (!hasDOM) return false;
  if (isEditingView() || state.overlayOpen || pointerDownCount > 0 || searchComposing) {
    state.pendingSyncRender = true;
    return false;
  }
  const sig = syncSignature();
  if (!shouldSyncRender(lastSyncSignature, sig)) {
    state.pendingSyncRender = false;
    return false;
  }
  lastSyncSignature = sig;
  state.pendingSyncRender = false;
  const y = window.scrollY || 0;
  const activeId = document.activeElement?.id || '';
  render();
  if (y) window.scrollTo({ top: y, left: 0, behavior: 'instant' });
  if (activeId && document.activeElement?.id !== activeId) {
    document.getElementById(activeId)?.focus({ preventScroll: true });
  }
  return true;
}
function flushPendingSyncRender() {
  if (state.pendingSyncRender) requestSyncRender();
}
function captureDrafts() {
  if (!hasDOM) return;
  try {
    if (state.view === 'confirm' && state.candidates?.length === 1 && document.querySelector('[name="f-name"]')) {
      state.candidates[0] = readForm(state.candidates[0]);
    } else if (state.view === 'linkEdit') readLinkDraft();
    else if (state.view === 'register' && $('#sourceText')) {
      state.registerDraft = { source: $('#sourceText').value, target: $('#targetName')?.value.trim() || '' };
    }
  } catch { /* 下書き取得に失敗しても遷移は止めない */ }
}

// ---------- Geminiモデル（最新追随） ----------
// 「最新（自動）」は、同じ系統で後継と明記されたモデルへだけ乗り換える。
const GEMINI_LATEST = '__latest__';
const GEMINI_KNOWN_SUCCESSORS = { 'gemini-4-hydrogen': 'gemini-helium' };
const GEMINI_MODEL_CHECK_MS = 24 * 60 * 60 * 1000;
const geminiModelId = model => String(model?.name || model || '').replace(/^models\//, '').trim();
const geminiModelText = model => [geminiModelId(model), model?.displayName || '', model?.description || '', model?.version || ''].join(' ');
function isEligibleGeminiModel(model) {
  const id = geminiModelId(model).toLowerCase();
  const label = `${id} ${String(model?.displayName || '').toLowerCase()}`;
  const methods = model?.supportedGenerationMethods || model?.supportedActions || [];
  if (!id || !methods.includes('generateContent')) return false;
  if (/(preview|experimental|(^|[-_ ])exp($|[-_ ])|(^|[-_])live($|[-_])|imagen|image-generation|(^|[-_])image($|[-_])|audio|tts|speech|embedding|veo|lyria|robotics|computer-use|deep-research|aqa)/.test(label)) return false;
  if (/(image|audio|speech|video) generation model|text-to-(image|speech)|embedding model/i.test(model?.description || '')) return false;
  const outputs = model?.outputModalities || model?.supportedOutputModalities || [];
  if (outputs.length && !outputs.some(x => String(x).toUpperCase() === 'TEXT')) return false;
  return true;
}
function isSameGeminiLineage(candidateId, currentId) {
  const c = String(candidateId || '').toLowerCase(), cur = String(currentId || '').toLowerCase();
  if (!c || !cur || c === cur) return false;
  for (const family of ['carbon', 'neon', 'argon', 'titanium']) if (c.includes(family) && !cur.includes(family)) return false;
  if (cur.includes('flash-lite')) return c.includes('flash-lite');
  if (c.includes('flash-lite')) return false;
  if (c.includes('-pro') && !cur.includes('-pro')) return false;
  if (cur.includes('hydrogen') || cur.includes('helium')) return !/(flash|carbon|neon|argon|titanium)/.test(c);
  return true;
}
const GEMINI_ELEMENT_ORDER = ['hydrogen','helium','lithium','beryllium','boron',
  'carbon','nitrogen','oxygen','fluorine','neon','sodium','magnesium',
  'aluminium','aluminum','silicon','phosphorus','sulfur','chlorine','argon',
  'potassium','calcium','titanium','vanadium','chromium','manganese','iron',
  'cobalt','nickel','copper','zinc'];
function geminiModelRank(id) {
  const s = String(id || '').toLowerCase();
  const nums = (s.match(/\d+(?:\.\d+)?/g) || []).map(Number).filter(n => n < 100);
  let version = 0;
  nums.forEach((n, i) => { version += n / Math.pow(100, i); });
  let element = -1;
  GEMINI_ELEMENT_ORDER.forEach((e, i) => { if (s.includes(e)) element = i; });
  const snapshot = /-\d{3,}($|-)|-\d{4}-\d{2}/.test(s) ? 1 : 0;
  const alias = /-latest($|-)/.test(s) ? 1 : 0;
  return element >= 0 ? [1, element, version, -snapshot, -alias, -s.length]
    : [0, version, element, -snapshot, -alias, -s.length];
}
function compareGeminiModel(a, b) {
  const ra = geminiModelRank(a), rb = geminiModelRank(b);
  for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] - rb[i];
  return String(a).localeCompare(String(b));
}
function findGeminiSuccessor(models, currentId) {
  const eligible = (models || []).filter(isEligibleGeminiModel);
  const byId = new Map(eligible.map(m => [geminiModelId(m), m]));
  const known = GEMINI_KNOWN_SUCCESSORS[currentId];
  if (known && byId.has(known) && isSameGeminiLineage(known, currentId)) return known;
  const successorWords = /(succeeding|succeeds|successor|replaces|replacement for|後継|置き換え|置換)/i;
  const named = eligible
    .filter(m => {
      const id = geminiModelId(m), text = geminiModelText(m);
      return id !== currentId && isSameGeminiLineage(id, currentId)
        && successorWords.test(text) && text.toLowerCase().includes(String(currentId).toLowerCase());
    })
    .map(m => geminiModelId(m))
    .sort(compareGeminiModel);
  if (named.length) return named[named.length - 1];
  // v146: 後継の明記が無くても、同じ系統でより新しいモデルへ追随する。
  // 手動登録は高性能系、Flash Lite基準ならFlash Lite系の最新を選ぶ。
  const newer = eligible.map(m => geminiModelId(m))
    .filter(id => id !== currentId && isSameGeminiLineage(id, currentId)
      && compareGeminiModel(id, currentId) > 0)
    .sort(compareGeminiModel);
  return newer[newer.length - 1] || '';
}
function resolveGeminiSuccessor(models, baseModel, fallbackModel = '') {
  const eligibleIds = new Set((models || []).filter(isEligibleGeminiModel).map(geminiModelId));
  let current = baseModel || fallbackModel || 'gemini-4-hydrogen';
  const visited = new Set();
  for (let i = 0; i < 12; i++) {
    if (visited.has(current)) break;
    visited.add(current);
    const next = findGeminiSuccessor(models, current);
    if (next) { current = next; continue; }
    if (fallbackModel && fallbackModel !== current && !visited.has(fallbackModel)
        && compareGeminiModel(fallbackModel, current) > 0) { current = fallbackModel; continue; }
    break;
  }
  if (eligibleIds.has(current)) return current;
  if (fallbackModel && eligibleIds.has(fallbackModel)) return fallbackModel;
  return baseModel || fallbackModel || current;
}
function normalizeGeminiModelSettings() {
  if (settings.geminiModel === GEMINI_LATEST || settings.geminiModelMode === 'auto') {
    settings.geminiModelMode = 'auto';
    settings.geminiModel = GEMINI_LATEST;
    settings.geminiAutoBaseModel = settings.geminiAutoBaseModel || settings.geminiResolvedModel || 'gemini-4-hydrogen';
    settings.geminiResolvedModel = settings.geminiResolvedModel || settings.geminiAutoBaseModel;
  } else if (['gemini-4-hydrogen', 'gemini-helium'].includes(settings.geminiModel) && !settings.geminiModelMode) {
    settings.geminiModelMode = 'auto';
    settings.geminiAutoBaseModel = settings.geminiModel;
    settings.geminiResolvedModel = settings.geminiModel;
    settings.geminiModel = GEMINI_LATEST;
    settings.geminiModelCheckedAt = 0;
  } else if (settings.geminiModel) {
    settings.geminiModelMode = 'manual';
    settings.geminiResolvedModel = settings.geminiModel;
  }
}
normalizeGeminiModelSettings();
function effectiveGeminiModel() {
  if (settings.geminiModelMode === 'auto') return settings.geminiResolvedModel || settings.geminiAutoBaseModel || 'gemini-helium';
  return settings.geminiModel && settings.geminiModel !== GEMINI_LATEST ? settings.geminiModel : '';
}
function geminiModelLabel() {
  const model = effectiveGeminiModel();
  if (settings.geminiModelMode === 'auto') return `最新（自動）${model ? `: ${model}` : ''}`;
  return model || '未設定';
}
async function fetchGeminiModels(key = settings.geminiKey) {
  const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000', {
    headers: { 'x-goog-api-key': key },
  });
  if (!r.ok) throw new Error(`Gemini models ${r.status}`);
  const j = await r.json();
  return j.models || [];
}
let geminiModelRefreshPromise = null;
async function refreshGeminiModel(force = false) {
  if (!settings.geminiKey || settings.geminiModelMode !== 'auto') return effectiveGeminiModel();
  if (!force && settings.geminiModelCheckedAt && Date.now() - settings.geminiModelCheckedAt < GEMINI_MODEL_CHECK_MS) {
    return effectiveGeminiModel();
  }
  if (geminiModelRefreshPromise) return geminiModelRefreshPromise;
  geminiModelRefreshPromise = (async () => {
    try {
      const models = await fetchGeminiModels();
      const before = effectiveGeminiModel();
      const resolved = resolveGeminiSuccessor(models, settings.geminiAutoBaseModel, settings.geminiResolvedModel);
      settings.geminiResolvedModel = resolved;
      settings.geminiModelCheckedAt = Date.now();
      persistSettings();
      if (resolved !== before) requestSyncRender();
      return resolved;
    } catch (e) {
      console.warn('Geminiモデル確認に失敗しました', e);
      settings.geminiModelCheckedAt = Date.now();
      persistSettings();
      return effectiveGeminiModel();
    } finally { geminiModelRefreshPromise = null; }
  })();
  return geminiModelRefreshPromise;
}

// ---------- 保存（admitWrite経由）・Firestore変換 ----------
const isMailDerivedItem = item => !!String(item?.mailId || '').trim();
function applyImportedResetMarker(backupId) {
  if (!backupId || settings.appliedImportedResetId === backupId) return false;
  settings.appliedImportedResetId = backupId;
  items = items.filter(item => !isMailDerivedItem(item));
  persistSettings();
  persistItems();
  requestSyncRender();
  return true;
}
// item 全体を受け取り、base との差分だけを候補にして admitWrite へ渡す。
// 古い画面の空欄で補完済み項目を上書きしない。意図的に消した項目は差分に入るので消える。
async function saveItem(item, opts = {}) {
  const prev = items.find(i => i.id === item.id)
    || (opts.candidate?.id ? items.find(i => i.id === opts.candidate.id) : null) || null;
  const base = opts.base ? normalizeItem(opts.base) : prev;
  const next = normalizeItem(item);
  const source = opts.source || (opts.manual ? 'manual' : 'mail');
  let candidate;
  if (!prev && !opts.candidate) {
    candidate = { ...next };
  } else if (opts.candidate) {
    candidate = { ...opts.candidate };
  } else {
    const changed = opts.changedKeys || (base ? diffItemKeys(base, next) : []);
    candidate = {};
    for (const k of changed) candidate[k] = next[k];
    // 自動経路は対象特定のため名前も候補に入れる（同じ値なら書き換えにはならない）
    if (source !== 'manual' && next.name) candidate.name = next.name;
  }
  if (next.provenance) candidate.provenance = next.provenance;
  if (opts.evidence) candidate.evidence = opts.evidence;
  if (opts.evidenceOrigin) candidate.evidenceOrigin = opts.evidenceOrigin;
  if (opts.mailDate) candidate.mailDate = opts.mailDate;
  if (opts.targetCount != null) candidate.targetCount = opts.targetCount;
  if (opts.manualKeys) candidate.manualKeys = opts.manualKeys;
  if (opts.confirmedKeys) candidate.confirmedKeys = opts.confirmedKeys;
  const result = admitWrite(prev, candidate, source);
  if (!result.item) return result;
  const merged = result.item;
  const idx = items.findIndex(i => i.id === merged.id);
  if (idx >= 0) items[idx] = merged; else items.push(merged);
  persistItems();
  const cloudKeys = prev
    ? [...result.accepted.filter(k => !DIFF_EXCLUDE.has(k)),
      ...(result.accepted.length ? ['provenance'] : [])]
    : null;
  const pendingKeys = source === 'manual'
    ? [...new Set([...(opts.manualKeys || []), ...result.accepted.filter(k => !DIFF_EXCLUDE.has(k))])]
    : [];
  if (pendingKeys.length) markPendingManual(merged.id, pendingKeys);
  if (!prev || cloudKeys.length) {
    void cloudSave(merged, cloudKeys).then(ok => {
      if (ok && pendingKeys.length) clearPendingManual(merged.id, pendingKeys);
    });
  } else if (pendingKeys.length) clearPendingManual(merged.id, pendingKeys);
  return { ...result, item: merged };
}
// keys 指定時はその項目だけ（+manualFields・updatedAt）。null は全項目（新規・読み込み復元）。
function toCloud(item, keys = null) {
  const i = normalizeItem(item), out = { updatedAt: new Date() };
  for (const f of ITEM_FIELDS) {
    if (!f.cloud || f.key === 'updatedAt') continue;
    if (keys && f.key !== 'manualFields' && !keys.includes(f.key)) continue;
    if (keys && f.key === 'createdAt') continue;
    const v = i[f.key];
    if (f.type === 'image') {
      out[f.cloud] = v && !v.startsWith('data:') ? v : '';
      out[f.cloudData] = v && v.startsWith('data:') ? v : '';
    } else if (f.type === 'status') out[f.cloud] = STATUS_TO_CLOUD[v] || v;
    else if (f.type === 'datetime') out[f.cloud] = v ? new Date(v) : null;
    else if (f.type === 'manual') {
      out[f.cloud] = Object.fromEntries(
        Object.entries(v || {}).map(([k, t]) => [cloudFieldKey(k), t]));
    } else if (f.type === 'provenance') {
      out[f.cloud] = Object.fromEntries(
        Object.entries(v || {}).map(([k, entry]) => [cloudFieldKey(k), entry]));
    } else out[f.cloud] = v;
  }
  if (!keys && !out.createdAt) out.createdAt = new Date();
  return out;
}
function fromCloud(id, d = {}) {
  const raw = { id };
  for (const f of ITEM_FIELDS) {
    if (!f.cloud) continue;
    if (f.type === 'image') {
      const prov159 = d.provenance?.imageUrl || d.provenance?.image;
      const adopted159 = prov159 && /^(image|search)$/.test(String(prov159.source || ''))
        && Number(prov159.imageContentVerifiedVersion || 0) >= 151
        && !d.manualFields?.image && !d.manualFields?.imageUrl;
      raw[f.key] = adopted159 && d[f.cloud] ? d[f.cloud]
        : (d[f.cloudData] || d[f.cloud] || '');
    }
    else if (f.type === 'status') raw[f.key] = STATUS_FROM_CLOUD[d[f.cloud]] || d[f.cloud] || '';
    else raw[f.key] = d[f.cloud];
  }
  return normalizeItem(raw);
}
async function cloudSave(item, keys = null) {
  if (!fb || !state.authUser) return false;
  try {
    await fb.setDoc(fb.doc(fb.db, 'users', state.authUser.uid, 'goods', item.id), toCloud(item, keys), { merge: true });
    state.syncState = '同期済み';
    return true;
  } catch (e) {
    // オフライン編集は端末内とFirestoreの永続キャッシュに残り、接続回復時に送られる
    state.syncState = '同期待ち';
    console.warn(e);
    return false;
  }
}
// 同期スナップショットの取り込み。
// v103: サーバーで確認できた一覧（serverConfirmed）はクラウド最新を正とする。
// 端末側で守るのは、クラウドの手入力記録・出典記録より新しい未送信の手入力だけ。
// メール由来・自動補完の古い端末値（出典時刻が新しいだけのもの含む）は
// 表示にも再送にも使わない。これをしないと、起動のたびに各端末が自分の古い値を
// クラウドへ押し戻し、端末同士で上書きし合って表示がそろわない。
// Firestoreキャッシュ由来の一覧では従来どおり表示のつなぎにだけ使い、押し戻さない。

// v104: 端末側にだけ残った正しい画像を、クラウドの空白・ロゴ・誤画像で
// 消してしまわない。主画像として採用した記録があり、画像自身の題名または
// 根拠が商品と合い、クラウド側の画像記録より新しいものだけを強い出典とみなし、
// クラウドへ送って保存する。出典の弱い自動画像・古い空白・ロゴ・誤画像は送らない。
function strongLocalImage(local, cloud) {
  // v112: 表紙らしく見えるだけの端末画像は押し戻さない。誤画像（ボトムズ等）も
  // 表紙らしく見えるため、端末ごとに違う画像をクラウドへ押し合って
  // 画面がそろわなくなっていた。主画像記録＋画像題名の一致＋出典元があるもの、
  // または本人の手入力・リンク由来のものだけを強い画像として保存する。
  if (!local?.image || isBadImageUrl(local.image)) return false;
  const entry = local.provenance?.image;
  if (!entry) return false;
  const linkOrManual = /^(link|manual)$/.test(String(entry.source || ''));
  if (isSnsUrl(local.image) && !linkOrManual && !local.manualFields?.image) return false;
  if (entry.origin && isSnsUrl(entry.origin) && !linkOrManual) return false;
  const label = String(entry.imageLabel || '').trim();
  if (label && nameCore(label).length >= 3 &&
      !nameCompatible({ name: local.name }, { name: label })) return false;
  const strong = linkOrManual || !!local.manualFields?.image ||
    (entry.imageMain === true && label && nameCore(label).length >= 3 &&
      nameCompatible({ name: local.name }, { name: label }) &&
      String(entry.origin || '').trim());
  if (!strong) return false;
  const cloudEntry = cloud.provenance?.image;
  if (cloudEntry && /^(restore|cleanup|clear)/.test(String(cloudEntry.source || '')) &&
      cloudEntry.clearedValue &&
      // v114: clearedValue は300文字で切られるため、前方一致でも外した画像とみなす。
      // 完全一致だけだと長いURLの誤画像を端末が押し戻し続ける。
      String(local.image).startsWith(String(cloudEntry.clearedValue))) return false;
  if (cloudEntry?.at && entry.at && String(entry.at) <= String(cloudEntry.at) &&
      cloud.image && !isBadImageUrl(cloud.image)) return false;
  if (!cloud.image || isBadImageUrl(cloud.image)) return true;
  const cloudLabel = String(cloudEntry?.imageLabel || '').trim();
  return !!(cloudLabel && nameCore(cloudLabel).length >= 3 &&
    !nameCompatible({ name: cloud.name || local.name }, { name: cloudLabel }));
}
// v104: 端末側に届いた掃除・復旧記録（発売日28日の削除等）が、
// クラウド側で古い値に戻っていた場合に伝播させる。掃除記録がクラウド側の
// 記録より新しく、クラウド値が外した値そのもののときだけ空欄を送る。
function localClearedNewer(local, cloud, key) {
  const entry = local.provenance?.[key];
  if (!entry || !/^(restore|cleanup|clear)/.test(String(entry.source || ''))) return false;
  if (entry.clearedValue == null || entry.clearedValue === '') return false;
  const f = FIELD_BY_KEY[key];
  if (!f || !isEmptyValue(f, local[key]) || isEmptyValue(f, cloud[key])) return false;
  const same = f.type === 'datetime'
    ? dateKey(cloud[key]) === dateKey(entry.clearedValue)
    : String(cloud[key]) === String(entry.clearedValue);
  if (!same) return false;
  const cloudEntry = cloud.provenance?.[key];
  if (cloudEntry?.at && entry.at && String(entry.at) <= String(cloudEntry.at)) return false;
  const cm = cloud.manualFields?.[key];
  if (cm && entry.at && String(cm) > String(entry.at)) return false;
  return true;
}
// v110: クラウドの削除記録は墓標として扱う。本人が削除より後に
// 手入力で復元した場合だけ、空の deletedAt を押し戻してよい。
function isManualRestoreAfterDelete(local, cloud, pendingKeys) {
  const lm = local.manualFields?.deletedAt;
  // v112: 未送信として記録された復元だけを守る。送信済みの古い記録では復活させない。
  if (pendingKeys && !pendingKeys.includes('deletedAt')) return false;
  return !!(lm && cloud.deletedAt && !local.deletedAt &&
    String(lm) > String(cloud.deletedAt));
}
// v110: 配送待ち等へ検索のついでに入った発売日、根拠の無い発売日は
// 端末表示でも残さない。メール・手入力の発売日は守る。
// v117: 月末日で受注生産・期間・締切文脈に当たる発売日は、明示的な
// 発売日の形で保存されていても期間末・締切由来の疑いとして未定に戻す。
function saleDatePeriodEndSuspect(item) {
  const p = jstParts(item?.saleStartAt);
  if (!p) return false;
  const lastDay = new Date(Date.UTC(p.y, p.mo, 0)).getUTCDate();
  if (p.d !== lastDay) return false;
  if (/(完全受注生産|受注生産|受注販売|受注商品)/.test(String(item.name || ''))) return true;
  const entry = item.provenance?.saleStartAt;
  return /(受注期間|予約期間|販売期間|受付期間|締切|締め切り|期限|受付終了|販売終了|予約終了|期間終了|発売記念)/
    .test(`${entry?.evidence || ''} ${entry?.origin || ''}`);
}
function shouldClearSaleStart(item) {
  if (!item.saleStartAt) return false;
  if (item.manualFields?.saleStartAt) return false;
  if (saleDatePeriodEndSuspect(item)) return true;
  if (item.status === '予定') return false;
  const entry = item.provenance?.saleStartAt;
  // 根拠不明として外した既知の日付は表示でも残さない
  if (item.name === 'League of HATSUBOSHI' && Number(item.price) === 2357 &&
      dateKey(item.saleStartAt) === '2026-12-28') return true;
  // v114: 根拠文面がある発売日は検索由来でも消さない
  return !String(entry?.evidence || '').trim();
}
function mergeCloudItem(localRaw, cloudRaw, opts = {}) {
  if (!localRaw) return { item: cloudRaw, pushKeys: [] };
  // v102: 出典・手入力記録のキー表記（image/imageUrl等）をそろえてから比べる
  const local = normalizeItem(localRaw);
  const cloud = normalizeItem(cloudRaw);
  if (cloud.deletedAt && !local.deletedAt &&
      !isManualRestoreAfterDelete(local, cloud, opts.pendingManualKeys)) {
    // キャッシュ由来でも削除済みカードを復活表示・再送しない
    return { item: cloud, pushKeys: [] };
  }
  if (opts.serverConfirmed) {
    const item = normalizeItem(cloud);
    const pushKeys = [];
    const unsentManualAt = key => {
      // v112: 未送信記録にある項目だけが未送信手入力。記録が無い端末の
      // manualFields は送信済みとして扱い、クラウド最新を正とする。
      if (opts.pendingManualKeys && !opts.pendingManualKeys.includes(key)) return '';
      const lm = local.manualFields?.[key];
      if (!lm) return '';
      const cm = cloud.manualFields?.[key] || '';
      if (cm && String(lm) <= String(cm)) return '';
      const cloudEntry = cloud.provenance?.[key];
      if (cloudEntry?.at && String(lm) <= String(cloudEntry.at)) return '';
      return String(lm);
    };
    item.manualFields = { ...normalizeManualFields(cloud.manualFields) };
    item.provenance = { ...normalizeProvenance(cloud.provenance) };
    for (const f of ITEM_FIELDS) {
      if (['createdAt', 'updatedAt', 'manualFields', 'provenance'].includes(f.key)) continue;
      if (f.key === 'deletedAt' && cloud.deletedAt &&
          !isManualRestoreAfterDelete(local, cloud, opts.pendingManualKeys)) continue;
      const lm = unsentManualAt(f.key);
      if (!lm) continue;
      item.manualFields[f.key] = lm;
      if (!valuesEqual(local[f.key], cloud[f.key])) {
        item[f.key] = local[f.key];
        pushKeys.push(f.key);
        const localEntry = local.provenance?.[f.key];
        if (localEntry?.source === 'manual') item.provenance[f.key] = localEntry;
      } else if (!pushKeys.includes('manualFields')) {
        pushKeys.push('manualFields');
      }
    }
    // v104: 強い出典のある端末画像と、新しい掃除記録だけはクラウドへ送る。
    // それ以外の自動値は従来どおりクラウド最新を正とし、古い空白・ロゴ・
    // 誤画像・古い日付ラベルを押し戻さない。
    if (opts.allowPushback !== false && !pushKeys.includes('image') && strongLocalImage(local, cloud) &&
        !valuesEqual(local.image, cloud.image)) {
      item.image = local.image;
      item.provenance.image = local.provenance.image;
      if (local.sourceUrl && !isSnsUrl(local.sourceUrl) &&
          local.provenance.image.origin &&
          String(local.sourceUrl) === String(local.provenance.image.origin)) {
        item.sourceUrl = local.sourceUrl;
        if (!pushKeys.includes('sourceUrl')) pushKeys.push('sourceUrl');
      }
      pushKeys.push('image');
    }
    for (const f of ITEM_FIELDS) {
      if (['createdAt', 'updatedAt', 'manualFields', 'provenance'].includes(f.key)) continue;
      if (pushKeys.includes(f.key)) continue;
      if (opts.allowPushback !== false && localClearedNewer(local, cloud, f.key)) {
        item[f.key] = local[f.key];
        item.provenance[f.key] = local.provenance[f.key];
        pushKeys.push(f.key);
      }
    }
    // v106: 根拠記録も手入力記録も無い発売日が配送待ち等に付いていたら、
    // 根拠のない日付として全端末で外し、掃除記録をクラウドへ送る。
    // 予定の発売日（手入力・出典あり含む）は従来どおり守る。
    if (shouldClearSaleStart(item) && !pushKeys.includes('saleStartAt')) {
      item.provenance.saleStartAt = {
        source: 'cleanup', evidence: '根拠のない発売日を外した', origin: '',
        at: new Date().toISOString(), clearedValue: String(item.saleStartAt).slice(0, 300),
      };
      item.saleStartAt = '';
      pushKeys.push('saleStartAt');
    }
    item.createdAt = cloud.createdAt || local.createdAt;
    item.updatedAt = pushKeys.length ? new Date().toISOString() : cloud.updatedAt;
    return { item, pushKeys };
  }
  // v99: クラウド側の値に新しい出典記録（復旧・手入力・根拠付き取り込み）がある項目は、
  // 端末側の古い壊れた値（別商品名・ロゴ画像など）で押し戻さない。
  // 出典記録の無いクラウド値だけでは別商品名への書き換え事故を疑い、従来どおり手元を守る。
  const cloudFieldTrusted = key => {
    const cm = cloud.manualFields?.[key], lm = local.manualFields?.[key] || '';
    if (cm && String(cm) > String(lm)) return true;
    const entry = cloud.provenance?.[key];
    if (!entry || !/^(restore|cleanup|clear|manual|mail|search|image)/.test(String(entry.source || ''))) return false;
    if (!String(entry.evidence || '').trim()) return false;
    if (lm && String(lm) > String(entry.at || '')) return false;
    const localEntry = local.provenance?.[key];
    if (localEntry?.at && String(localEntry.at) > String(entry.at || '')) return false;
    return true;
  };
  // v102: 端末側の出典記録の方が新しい項目は、古いクラウド値
  // （空白・ロゴ・誤画像含む）で上書きしない。逆にクラウド側の
  // 出典記録が新しければ、端末の古い誤値を押し戻さない。
  const localFieldNewer = key => {
    const lm = local.manualFields?.[key], cm = cloud.manualFields?.[key] || '';
    if (lm && String(lm) > String(cm)) {
      const cloudEntry = cloud.provenance?.[key];
      if (!cloudEntry?.at || String(lm) > String(cloudEntry.at)) return true;
    }
    const entry = local.provenance?.[key];
    if (!entry || !/^(restore|cleanup|clear|manual|mail|search|image)/.test(String(entry.source || ''))) return false;
    if (!String(entry.evidence || '').trim() || !entry.at) return false;
    const cloudEntry = cloud.provenance?.[key];
    if (cloudEntry?.at && String(entry.at) <= String(cloudEntry.at)) return false;
    if (cm && String(cm) > String(entry.at)) return false;
    return true;
  };
  const cloudClearedEntry = key => {
    const entry = cloud.provenance?.[key];
    if (!entry || !/^(restore|cleanup|clear)/.test(String(entry.source || ''))) return null;
    const f = FIELD_BY_KEY[key];
    if (!f || !isEmptyValue(f, cloud[key])) return null;
    const lm = local.manualFields?.[key];
    if (lm && String(lm) > String(entry.at || '')) return null;
    const localEntry = local.provenance?.[key];
    if (localEntry?.at && String(localEntry.at) > String(entry.at || '')) return null;
    return entry;
  };
  // クラウド側が別商品名に変わっている場合は自動経路の書き換え事故を疑い、手元を守って押し戻す。
  // 別端末で本人が改名した場合・復旧記録がある場合はクラウド側を受け入れる。
  const manualRename = cloudFieldTrusted('name');
  if (local.name && cloud.name && !nameCompatible(local, cloud) && !manualRename) {
    // 名前だけ手元を守る。他項目（価格・画像・リンク等）はクラウドの掃除・更新を受け入れ、
    // 古い手元値を押し戻して復活させない。出典記録のあるクラウド値はそのまま受け入れる。
    const item = normalizeItem(cloud);
    item.name = local.name;
    const pushKeys = ['name'];
    if (Number(local.price) > 0 && !cloudFieldTrusted('price')) { item.price = local.price; pushKeys.push('price'); }
    // 別商品名に変わったクラウドの作品名・画像も受け入れない（空への掃除・出典記録ありは受け入れる）
    if (local.work && local.work !== cloud.work && !cloudFieldTrusted('work')
      && !cloudClearedEntry('work')) { item.work = local.work; pushKeys.push('work'); }
    if (local.image && local.image !== cloud.image && !cloudFieldTrusted('image')
      && !cloudClearedEntry('image')) { item.image = local.image; pushKeys.push('image'); }
    item.manualFields = mergeManualFields(cloud.manualFields, local.manualFields);
    item.provenance = mergeProvenance(local.provenance, cloud.provenance);
    return { item, pushKeys };
  }
  const item = normalizeItem(cloud), pushKeys = [];
  item.provenance = mergeProvenance(local.provenance, cloud.provenance);
  // v98/v99: クラウド側で項目を外した記録（restore*/cleanup*/clear*）がある場合、
  // 端末側に残った古い値を表示にも再送にも使わない。本人がその後に手入力した場合は守る。
  const cloudCleared = key => !!cloudClearedEntry(key);
  // v110: クラウドで発売日が空になり更新時刻も新しい場合は、
  // スマホ側に残った古い発売日を表示・再送しない。
  const cloudSaleStartCleared = () => {
    if (cloud.saleStartAt || !local.saleStartAt) return false;
    if (shouldClearSaleStart(local)) return true;
    const localAt = String(local.manualFields?.saleStartAt ||
      local.provenance?.saleStartAt?.at || '');
    return !!(cloud.updatedAt && localAt &&
      String(cloud.updatedAt) >= localAt);
  };
  // 名前が空になった・価格が0円になったクラウド値では手元を消さない（外した記録がある場合を除く）
  if (local.name && !cloud.name && !cloudCleared('name')) { item.name = local.name; pushKeys.push('name'); }
  if (Number(local.price) > 0 && !(Number(cloud.price) > 0) && !cloudCleared('price')
    && !(cloud.manualFields?.price && String(cloud.manualFields.price) > String(local.manualFields?.price || ''))) {
    item.price = local.price;
    if (!pushKeys.includes('price')) pushKeys.push('price');
  }
  // v102: 端末側の出典記録が新しい項目と、空白・ロゴのクラウド画像は
  // 端末の正しい値を残して押し戻す。クラウドで外した記録が新しい場合は
  // cloudCleared が優先し、古い端末値を復活させない。
  for (const f of ITEM_FIELDS) {
    if (['createdAt', 'updatedAt', 'manualFields', 'provenance'].includes(f.key)) continue;
    if (valuesEqual(local[f.key], cloud[f.key])) continue;
    if (f.key === 'saleStartAt' && cloudSaleStartCleared()) continue;
    if (cloudCleared(f.key) || cloudFieldTrusted(f.key)) continue;
    const cloudBlankOrBadImage = f.key === 'image' && local.image &&
      !isBadImageUrl(local.image) &&
      (!cloud.image || isBadImageUrl(cloud.image));
    if (localFieldNewer(f.key) || cloudBlankOrBadImage) {
      item[f.key] = local[f.key];
      if (!pushKeys.includes(f.key)) pushKeys.push(f.key);
    }
  }
  for (const f of ITEM_FIELDS) {
    if (['createdAt', 'updatedAt', 'manualFields', 'provenance'].includes(f.key)) continue;
    if (pushKeys.includes(f.key)) continue;
    if (f.key === 'saleStartAt' && cloudSaleStartCleared()) continue;
    if (f.key === 'deletedAt' && cloud.deletedAt) continue;
    if (cloudCleared(f.key) || cloudFieldTrusted(f.key)) continue;
    const lm = local.manualFields?.[f.key], cm = cloud.manualFields?.[f.key];
    if (lm === undefined) continue;
    if (cm !== undefined && String(lm) <= String(cm)) continue;
    if (cloud.updatedAt && String(cloud.updatedAt) > String(lm)) continue;
    if (!valuesEqual(local[f.key], cloud[f.key])) { item[f.key] = local[f.key]; pushKeys.push(f.key); }
    else if (!pushKeys.includes('manualFields')) pushKeys.push('manualFields');
  }
  if (shouldClearSaleStart(item)) {
    item.saleStartAt = '';
    if (!pushKeys.includes('saleStartAt')) pushKeys.push('saleStartAt');
  }
  item.manualFields = mergeManualFields(cloud.manualFields, local.manualFields);
  item.createdAt = cloud.createdAt || local.createdAt;
  item.updatedAt = pushKeys.length ? new Date().toISOString() : (cloud.updatedAt || local.updatedAt);
  return { item, pushKeys };
}
// v99: サーバーで確認できた一覧を正として端末内一覧と突き合わせる。
// - クラウドに無いメール由来カードは、端末キャッシュに残った古い写しとして表示・再送しない
//   （メール由来カードの原本はクラウド側にしか生まれない）。
// - 以前クラウドにあった（knownCloudIds）カードがサーバー一覧から消えていれば、
//   別端末・掃除で消えたものとして端末側も落とす。
// - クラウドに無い手入力カード（オフラインで作った等）は守って送る。
// serverConfirmed でない（Firestoreキャッシュ由来の）一覧では、落とす・送るの判断をしない。
function reconcileCloudItems(localItems, cloudItems, knownCloudIds = [], serverConfirmed = false, pendingManualMap = null) {
  const localById = new Map((localItems || []).map(x => [x.id, x]));
  const known = new Set(knownCloudIds || []);
  const pushes = [];
  const merged = (cloudItems || []).map(c => {
    // v112: キャッシュ由来でも表示はクラウド写しを正とする。端末の古い値を
    // 混ぜると、サーバー確認が届くまで（届かなければずっと）端末ごとに違う。
    // 押し戻し・落とす判断だけをサーバー確認時に限る。
    const r = mergeCloudItem(localById.get(c.id), c, {
      serverConfirmed: true, allowPushback: serverConfirmed,
      pendingManualKeys: pendingManualMap ? Object.keys(pendingManualMap[c.id] || {}) : undefined,
    });
    if (serverConfirmed && r.pushKeys.length) pushes.push(r);
    return r.item;
  });
  const cloudIds = new Set((cloudItems || []).map(c => c.id));
  const kept = [], droppedIds = [], uploadIds = [];
  for (const x of localItems || []) {
    if (cloudIds.has(x.id)) continue;
    if (!serverConfirmed) { kept.push(x); continue; }
    // v103: 未送信の手入力・手動作成カードは、メール由来でも守って送る。
    // 以前クラウドにあったカードが消えていれば、削除・掃除として落とす。
    const hasManual = pendingManualMap
      ? Object.keys(pendingManualMap[x.id] || {}).length > 0
      : Object.keys(normalizeManualFields(x.manualFields)).length > 0;
    if (known.has(x.id) || isGenericName(x.name) ||
        (isMailDerivedItem(x) && !hasManual)) { droppedIds.push(x.id); continue; }
    kept.push(x);
    uploadIds.push(x.id);
  }
  return { items: [...merged, ...kept], pushes, droppedIds, uploadIds, cloudIds: [...cloudIds] };
}
// v99: 新しいService Workerへの切り替えで再読み込みしてよいか。
// 起動直後でまだ操作していないとき、またはバックグラウンドから戻った直後で
// まだ触っていないときだけ。編集中・オーバーレイ・指が触れている・長押し中は禁止。
function shouldReloadForSwUpdate(opts = {}) {
  if (opts.alreadyReloaded) return false;
  if (opts.editing || opts.overlayOpen || opts.pointerDown || opts.longPressActive) return false;
  // v106: 起動直後のスクロール・タップ程度の操作では切り替えを止めない。
  // 編集中・オーバーレイ・指が触れている・長押し中は上の判定で止める。
  if (opts.phase === 'startup') return true;
  if (opts.phase === 'foreground') return !!opts.resumed;
  return false;
}
// v103: 再読み込み済みの記録は「旧コードの版」ごとに分ける。
// Service WorkerのURLは版が変わっても同じため、URLだけで記録すると
// 一度切り替えた端末が次の版で二度と切り替わらなくなる。
function swReloadKey(controllerUrl, version = VERSION) {
  return `${controllerUrl || ''}@v${version}`;
}
function parseSwVersion(text) {
  const m = String(text || '').match(/goods-log-v(\d+)/);
  return m ? Number(m[1]) : 0;
}
function parseFirebaseConfig(text) {
  if (!text) return null;
  try { const j = JSON.parse(text); if (j.apiKey && j.projectId) return j; } catch { /* JS形式も受ける */ }
  const out = {};
  const re = /(apiKey|authDomain|projectId|storageBucket|messagingSenderId|appId|measurementId)\s*:\s*["']([^"']+)["']/g;
  let m;
  while ((m = re.exec(text))) out[m[1]] = m[2];
  return out.apiKey && out.projectId ? out : null;
}
// v99: クラウド一覧の取り込み。serverConfirmed（サーバーから取れた一覧）のときだけ
// 端末内だけに残った古いカードを落とし、手入力の押し戻し・新規送信を行う。
// Firestoreキャッシュ由来の一覧は表示のつなぎにだけ使い、古い値でクラウドを上書きしない。
let knownCloudGoodsIds = Array.isArray(load('gl-cloud-goods-ids', [])) ? load('gl-cloud-goods-ids', []) : [];
let goodsServerConfirmed = false;
function applyGoodsCloud(cloud, serverConfirmed) {
  // v112: サーバー最新を取り込んだ後に、古いキャッシュ由来の一覧で
  // 表示を巻き戻さない。getDocsFromServer と onSnapshot の到着順は不定で、
  // 後から届いたキャッシュが端末の古い値を復活させていた。
  // v115: サーバー未確認のキャッシュ一覧では表示を決めない。
  if (!serverConfirmed) return;
  goodsServerConfirmed = true;
  const r = reconcileCloudItems(items, cloud, knownCloudGoodsIds, serverConfirmed, pendingManual);
  items = r.items;
  if (serverConfirmed) {
    knownCloudGoodsIds = r.cloudIds;
    save('gl-cloud-goods-ids', knownCloudGoodsIds);
    const upload = new Set(r.uploadIds);
    items.filter(x => upload.has(x.id)).forEach(x => {
      void cloudSave(x).then(ok => { if (ok) clearPendingManual(x.id); });
    });
    r.pushes.forEach(x => {
      void cloudSave(x.item,
        [...new Set([...x.pushKeys.filter(k => k !== 'manualFields'), 'provenance'])])
        .then(ok => { if (ok) clearPendingManual(x.item.id, x.pushKeys); });
    });
    state.syncState = '同期済み';
  }
  persistItems();
  if (startupHold160) { startupHold160 = false; if (startupHoldTimer160) { clearTimeout(startupHoldTimer160); startupHoldTimer160 = null; } }
  requestSyncRender();
  render();
}
let lastServerRefreshAt = 0;
// v99: 同期開始時・前面復帰時にサーバーの最新を直接取りに行く。
// 永続キャッシュの古い写し（消えた発売日など）が残り続けるのを防ぐ。
async function refreshGoodsFromServer(force = false) {
  if (!fb || !state.authUser || typeof fb.getDocsFromServer !== 'function') return false;
  const now = Date.now();
  if (!force && now - lastServerRefreshAt < 15000) return false;
  lastServerRefreshAt = now;
  // v114: サーバー確認が届かないと端末の古い写しのままになるため、
  // 失敗したら間隔を空けて数回まで取り直す。諦めた場合は同期状態に出す。
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const snap = await fb.getDocsFromServer(
        fb.collection(fb.db, 'users', state.authUser.uid, 'goods'));
      applyGoodsCloud(snap.docs.map(d => fromCloud(d.id, d.data())), true);
      return true;
    } catch (e) {
      console.warn(e);
      if (attempt < 3) await new Promise(r => setTimeout(r, 2000 * (attempt + 1)));
    }
  }
  lastServerRefreshAt = 0;
  if (!goodsServerConfirmed) {
    state.syncState = '同期待ち';
    requestSyncRender();
  }
  return false;
}
async function initFirebase() {
  if (!settings.firebaseConfig) { releaseStartupHold160(); return; }
  const config = parseFirebaseConfig(settings.firebaseConfig);
  if (!config) { state.syncState = 'Firebase設定エラー'; releaseStartupHold160(); return; }
  settings.firebaseConfig = JSON.stringify(config);
  persistSettings();
  try {
    // v116: 起動直後にクラウド最新へ届くまでを短くするため並行取得する
    const [appMod, authMod, fsMod] = await Promise.all([
      import(`https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-app.js`),
      import(`https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-auth.js`),
      import(`https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-firestore.js`),
    ]);
    const app = appMod.initializeApp(config);
    let db;
    try {
      // v114: Firestoreの永続キャッシュは使わない。端末ごとに古い写しと
      // 未送信の書き込みが残り、サーバー最新が届かない端末では表示が
      // そろわなくなっていた。表示のつなぎは localStorage（gl-items）で足り、
      // 正はサーバーから取り直した一覧だけにする。
      db = fsMod.initializeFirestore(app, {
        localCache: fsMod.memoryLocalCache(),
      });
    } catch { db = fsMod.getFirestore(app); }
    fb = { app, auth: authMod.getAuth(app), db, ...authMod, ...fsMod };
    state.syncState = 'ログイン待ち';
    fb.onAuthStateChanged(fb.auth, user => {
      state.authUser = user;
      goodsServerConfirmed = false;
      for (const u of unsubscribers) try { u(); } catch { /* ignore */ }
      unsubscribers = [];
      if (!user) {
        state.syncState = 'ログイン待ち';
        releaseStartupHold160();
        requestSyncRender(); return;
      }
      state.syncState = '同期中';
      unsubscribers.push(fb.onSnapshot(fb.collection(fb.db, 'users', user.uid, 'goods'), snap => {
        const cloud = snap.docs.map(d => fromCloud(d.id, d.data()));
        // キャッシュ由来の一覧では落とす・送るの判断をしない（古い写しの押し戻し防止）
        applyGoodsCloud(cloud, !snap.metadata?.fromCache);
      }, e => { state.syncState = '同期エラー'; console.warn(e); }));
      void refreshGoodsFromServer(true);
      unsubscribers.push(fb.onSnapshot(
        fb.collection(fb.db, 'users', user.uid, 'pendingConfirmations'),
        snap => {
          state.pending = snap.docs.map(d => ({ id: d.id, ...d.data() })).filter(x => x.status === 'pending');
          if (state.view === 'gmail') requestSyncRender();
        },
        () => { /* 確認待ちが読めなくても本体は止めない */ },
      ));
      unsubscribers.push(fb.onSnapshot(fb.collection(fb.db, 'users', user.uid, 'links'), snap => {
        const cloud = snap.docs.map(d => fromCloudLink(d.id, d.data()));
        const localById = new Map(links.map(x => [x.id, x]));
        const pushes = [];
        const merged = cloud.map(c => {
          const r = mergeCloudLink(localById.get(c.id), c);
          if (r.pushKeys.length) pushes.push(r);
          return r.item;
        });
        const localOnly = links.filter(x => !cloud.some(c => c.id === x.id));
        links = [...merged, ...localOnly];
        if (!snap.metadata?.fromCache) {
          localOnly.forEach(x => void cloudSaveLink(x));
          pushes.forEach(r => void cloudSaveLink(r.item, r.pushKeys));
        }
        persistLinks();
        requestSyncRender();
      }, e => console.warn(e)));
      unsubscribers.push(fb.onSnapshot(fb.doc(fb.db, 'users', user.uid, 'settings', 'app'), snap => {
        const d = snap.data();
        if (d?.importedGoodsResetBackupId) applyImportedResetMarker(d.importedGoodsResetBackupId);
        let settingsChanged = false;
        if (d?.notificationLead) {
          const conv = v => ({ y: v.years || 0, mo: v.months || 0, d: v.days || 0, h: v.hours || 0, mi: v.minutes || 0 });
          settings.notification.sale = conv(d.notificationLead.saleStart || {});
          settings.notification.delivery = conv(d.notificationLead.delivery || {});
          settings.notification.local = conv(d.notificationLead.local || {});
          settingsChanged = true;
        }
        if (Array.isArray(d?.linkFolderOrder)) {
          const incoming = d.linkFolderOrder.map(x => String(x || '').trim()).filter(Boolean);
          if (!valuesEqual(settings.linkFolderOrder || [], incoming)) {
            settings.linkFolderOrder = incoming;
            settingsChanged = true;
          }
        }
        if (settingsChanged) {
          persistSettings();
          requestSyncRender();
        }
      }, () => { /* ignore */ }));
      void saveNotificationSettings(false);
      requestSyncRender();
    });
  } catch (e) {
    state.syncState = 'Firebase接続エラー';
    releaseStartupHold160();
    console.warn(e);
  }
}
async function saveNotificationSettings(show = true) {
  persistSettings();
  if (fb && state.authUser) {
    const lead = v => ({ years: +v.y || 0, months: +v.mo || 0, days: +v.d || 0, hours: +v.h || 0, minutes: +v.mi || 0 });
    try {
      await fb.setDoc(fb.doc(fb.db, 'users', state.authUser.uid, 'settings', 'app'), {
        notificationsEnabled: !!settings.notification.enabled,
        notificationLead: {
          saleStart: lead(settings.notification.sale),
          delivery: lead(settings.notification.delivery),
          local: lead(settings.notification.local),
        },
      }, { merge: true });
    } catch (e) { console.warn(e); }
  }
  if (show) toast('保存しました');
}
async function enableNotifications() {
  const isPhone = /Android|iPhone|iPad/i.test(navigator.userAgent) || matchMedia('(display-mode: standalone)').matches;
  if (!isPhone) { toast('通知はスマホだけです'); return; }
  if (!('Notification' in window)) { toast('通知に対応していません'); return; }
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') { toast('通知が許可されていません'); render(); return; }
  settings.notification.enabled = true;
  persistSettings();
  if (fb && state.authUser && settings.vapidKey) {
    try {
      const msgMod = await import(`https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-messaging.js`);
      const messaging = msgMod.getMessaging(fb.app);
      const reg = await navigator.serviceWorker.register(
        `sw.js?config=${encodeURIComponent(settings.firebaseConfig)}`, { updateViaCache: 'none' });
      const token = await msgMod.getToken(messaging, { vapidKey: settings.vapidKey, serviceWorkerRegistration: reg });
      await fb.setDoc(fb.doc(fb.db, 'users', state.authUser.uid, 'devices', settings.deviceId), {
        fcmToken: token, platform: 'smartphone', notificationsEnabled: true, updatedAt: new Date(),
      }, { merge: true });
      toast('通知をオンにしました');
    } catch (e) { console.warn(e); toast('通知登録に失敗しました'); }
  } else toast('通知をオンにしました');
  await saveNotificationSettings(false);
  render();
}

// ---------- リンク保管 ----------
const LINK_FIELDS = ['url', 'title', 'folder', 'account', 'kind', 'memo', 'domain', 'previewImage', 'previewStatus', 'previewManual', 'sortOrder', 'deletedAt'];
function normalizeLink(raw = {}) {
  const iso = v => (v?.toDate ? v.toDate().toISOString() : v || '');
  const url = raw.url || '';
  return {
    id: raw.id || uid(), url, title: raw.title || '',
    folder: raw.folder || 'イベント・ショップ', account: raw.account || '',
    kind: raw.kind || '', memo: raw.memo || '',
    domain: raw.domain || linkDomain(url),
    previewImage: raw.previewImage || '',
    previewStatus: raw.previewStatus || 'pending',
    previewManual: !!raw.previewManual,
    sortOrder: (raw.sortOrder == null || raw.sortOrder === '' || !Number.isFinite(Number(raw.sortOrder))) ? null : Number(raw.sortOrder),
    createdAt: iso(raw.createdAt) || new Date().toISOString(),
    updatedAt: iso(raw.updatedAt) || new Date().toISOString(),
    deletedAt: iso(raw.deletedAt),
  };
}
const normalizeLinkUrl = url => {
  url = String(url || '').trim();
  return url && !/^https?:\/\//i.test(url) ? 'https://' + url : url;
};
function linkAccountFromUrl(url) {
  try {
    const u = new URL(url);
    if (/(^|\.)(x|twitter)\.com$/i.test(u.hostname)) {
      const seg = u.pathname.split('/').filter(Boolean)[0];
      if (seg && !['home', 'search', 'explore', 'notifications', 'messages', 'i'].includes(seg)) return '@' + seg;
    }
  } catch { /* ignore */ }
  return '';
}
const linkMeta = link => [link.account, link.kind, link.domain || linkDomain(link.url)].filter(Boolean).join('　');
function linkPreviewHtml(link) {
  const tone = ['', 'pink', 'yellow'][[...String(link?.folder || link?.title || '')].reduce((a, c) => a + c.charCodeAt(0), 0) % 3];
  return link?.previewImage
    ? `<span class="link-preview"><img draggable="false" decoding="async" src="${esc(link.previewImage)}" alt=""></span>`
    : `<span class="link-preview ${tone}">${esc(link?.domain || linkDomain(link?.url) || 'リンク')}</span>`;
}
function knownLinkFolders() {
  const works = [...new Set(items.filter(i => !i.deletedAt).map(i => String(i.work || '').trim()).filter(Boolean))];
  const fromLinks = [...new Set(links.filter(l => !l.deletedAt).map(l => l.folder || 'イベント・ショップ'))];
  return [...new Set([...fromLinks, ...works, '合同誌', '創作', 'イベント・ショップ'])];
}
function sortLinksInFolder(arr) {
  return (arr || []).slice().sort((a, b) => manualOrderCompare(a, b) || (new Date(b.createdAt) - new Date(a.createdAt)));
}
function linkFolders() {
  const map = {};
  for (const l of links.filter(x => !x.deletedAt)) (map[l.folder || 'イベント・ショップ'] ??= []).push(l);
  for (const f of knownLinkFolders()) map[f] ??= [];
  const order = Array.isArray(settings.linkFolderOrder) ? settings.linkFolderOrder : [];
  const orderIdx = name => { const i = order.indexOf(name); return i >= 0 ? i : Infinity; };
  return Object.entries(map)
    .map(([name, arr]) => {
      const sorted = sortLinksInFolder(arr);
      return { name, links: sorted, latest: sorted[0] };
    })
    .filter(f => f.links.length || items.some(i => !i.deletedAt && i.work === f.name))
    .sort((a, b) => {
      const ia = orderIdx(a.name), ib = orderIdx(b.name);
      if (ia !== ib) return ia - ib;
      return new Date(b.latest?.createdAt || 0) - new Date(a.latest?.createdAt || 0) || a.name.localeCompare(b.name, 'ja');
    });
}
async function saveLinkFolderOrder(orderedNames) {
  const clean = [...new Set((orderedNames || []).map(x => String(x || '').trim()).filter(Boolean))];
  const prev = Array.isArray(settings.linkFolderOrder) ? settings.linkFolderOrder : [];
  const rest = prev.filter(n => n && !clean.includes(n));
  settings.linkFolderOrder = [...clean, ...rest];
  persistSettings();
  if (fb && state.authUser) {
    try {
      await fb.setDoc(fb.doc(fb.db, 'users', state.authUser.uid, 'settings', 'app'), {
        linkFolderOrder: settings.linkFolderOrder,
      }, { merge: true });
      state.syncState = '同期済み';
    } catch (e) {
      state.syncState = '同期待ち';
      console.warn(e);
    }
  }
}
function blankLink() {
  const now = new Date().toISOString();
  return normalizeLink({ id: uid(), url: state.linkDraftUrl || '', folder: state.linkFolder || '', createdAt: now, updatedAt: now });
}
function readLinkDraft() {
  const d = state.linkDraft;
  if (!d || !hasDOM) return d;
  const g = id => document.getElementById(id)?.value;
  if (g('link-url') !== undefined) {
    d.url = g('link-url');
    d.title = g('link-title').trim();
    d.folder = g('link-folder').trim();
    d.account = g('link-account').trim();
    d.kind = g('link-kind');
    d.memo = g('link-memo').trim();
  }
  return d;
}
function xStatusParts(url) {
  try {
    const u = new URL(String(url || '').trim());
    if (!/(^|\.)(x|twitter|fxtwitter|vxtwitter|fixupx|fixvx)\.com$/i.test(u.hostname)) return null;
    const m = u.pathname.match(/\/(?:status|statuses)\/(\d+)/) || u.pathname.match(/^\/i\/web\/status\/(\d+)/);
    if (!m) return null;
    const user = (u.pathname.match(/^\/([^/]+)\/status\//) || [])[1] || '';
    return { user: user === 'i' ? '' : user, id: m[1] };
  } catch { return null; }
}
function xMediaImage(t) {
  if (!t || typeof t !== 'object') return '';
  const pools = [t.mediaURLs, t.media?.photos, t.media?.all, t.media_extended, t.mediaDetails,
    t.extended_entities?.media, t.entities?.media];
  for (const pool of pools) {
    if (!Array.isArray(pool)) continue;
    for (const m of pool) {
      const u = typeof m === 'string' ? m
        : (m?.url || m?.media_url_https || m?.media_url || m?.thumbnail_url || m?.preview_image_url || '');
      if (u && /pbs\.twimg\.com|video\.twimg\.com/.test(u) && !/\.mp4($|\?)/.test(u)) return u;
      if (u && m?.type === 'photo') return u;
    }
  }
  return t.card?.image?.url || t.card?.image || t.quote?.media?.photos?.[0]?.url
    || t.quoted_status?.media?.photos?.[0]?.url || '';
}
async function fetchXPreview(link) {
  const parts = xStatusParts(link.url);
  if (!parts) return { title: '', image: '' };
  const paths = [`/status/${parts.id}`];
  if (parts.user) paths.push(`/${encodeURIComponent(parts.user)}/status/${parts.id}`);
  let title = '';
  for (const base of ['https://api.fxtwitter.com', 'https://api.vxtwitter.com']) {
    for (const path of paths) {
      try {
        const r = await fetchWithTimeout(base + path, {}, 12000);
        if (!r.ok) continue;
        const j = await r.json();
        const t = j.tweet || j;
        const image = xMediaImage(t);
        title = title || String(t.text || '').replace(/https:\/\/t\.co\/\S+/g, '').trim().slice(0, 90);
        if (image) return { title, image };
        // 画像なしで止めず、別の経路も試す
      } catch { /* 次の経路へ */ }
    }
  }
  return { title, image: '' };
}
async function fetchLinkPreview(link) {
  link.domain = linkDomain(link.url);
  link.account = link.account || linkAccountFromUrl(link.url);
  try {
    let title = '', image = '';
    if (xStatusParts(link.url)) {
      const x = await fetchXPreview(link);
      title = x.title; image = x.image;
      if (!title) {
        try {
          const r = await fetch('https://publish.twitter.com/oembed?url=' + encodeURIComponent(link.url));
          if (r.ok) {
            const j = await r.json();
            const doc = new DOMParser().parseFromString(j.html || '', 'text/html');
            title = doc.body.textContent.trim().slice(0, 90);
          }
        } catch { /* ignore */ }
      }
    }
    if (!image && !xStatusParts(link.url)) {
      try {
        const r = await fetch(link.url, { mode: 'cors' });
        if (r.ok) {
          const html = await r.text();
          const doc = new DOMParser().parseFromString(html, 'text/html');
          title = title || doc.querySelector('meta[property="og:title"]')?.content || doc.title || '';
          image = doc.querySelector('meta[property="og:image"]')?.content
            || doc.querySelector('meta[name="twitter:image"]')?.content || '';
          if (image) { try { image = new URL(image, link.url).href; } catch { /* ignore */ } }
        }
      } catch { /* CORSで読めないページはプレビューなし */ }
    }
    if (title && (!link.title || /pic\.twitter\.com/.test(link.title))) link.title = title.trim();
    if (image && !link.previewManual) link.previewImage = image;
    link.previewStatus = link.previewManual ? 'manual' : link.previewImage ? 'done' : 'pending';
  } catch {
    link.previewStatus = link.previewManual ? 'manual' : 'pending';
  }
  if (!link.title) link.title = [link.account, link.kind, link.domain].filter(Boolean).join(' ') || 'リンク';
  return link;
}
const linkPreviewRetried = new Map();
function queueLinkPreviewBackfill() {
  if (!hasDOM) return;
  const now = Date.now();
  const targets = links
    .filter(l => !l.deletedAt && !l.previewImage && !l.previewManual && (now - (linkPreviewRetried.get(l.id) || 0) > 60000))
    .slice(0, 5);
  if (!targets.length) return;
  targets.forEach(l => linkPreviewRetried.set(l.id, now));
  (async () => {
    let changed = false;
    for (const l of targets) {
      const base = structuredClone(l);
      const before = l.previewImage + '|' + l.title;
      await fetchLinkPreview(l);
      if (l.previewImage + '|' + l.title !== before) { changed = true; await saveLink(l, { base }); }
    }
    if (changed) requestSyncRender();
  })();
}
const diffLinkKeys = (base, link) => {
  const a = normalizeLink(base), b = normalizeLink(link);
  return LINK_FIELDS.filter(k => !valuesEqual(a[k], b[k]));
};
// リンクも部分更新: 変更項目だけを最新データへ重ねて送る
async function saveLink(link, opts = {}) {
  const prev = links.find(x => x.id === link.id) || null;
  const base = opts.base ? normalizeLink(opts.base) : prev;
  const next = normalizeLink(link);
  const changed = (!prev || opts.full) ? null : (base ? diffLinkKeys(base, next) : []);
  const merged = prev ? normalizeLink(prev) : next;
  if (prev && changed) for (const k of changed) merged[k] = next[k];
  if (!prev) Object.assign(merged, next);
  merged.id = next.id;
  merged.createdAt = prev?.createdAt || next.createdAt;
  merged.updatedAt = new Date().toISOString();
  const idx = links.findIndex(x => x.id === merged.id);
  if (idx >= 0) links[idx] = merged; else links.push(merged);
  persistLinks();
  if (changed === null || changed.length) void cloudSaveLink(merged, changed);
  return merged;
}
async function cloudSaveLink(link, keys = null) {
  if (!fb || !state.authUser) return;
  const payload = { updatedAt: new Date() };
  for (const k of LINK_FIELDS) {
    if (keys && !keys.includes(k)) continue;
    payload[k] = k === 'previewManual' ? !!link[k]
      : k === 'sortOrder' ? (link[k] == null || !Number.isFinite(Number(link[k])) ? null : Number(link[k]))
        : k === 'deletedAt' ? (link.deletedAt ? new Date(link.deletedAt) : null)
          : (link[k] || '');
  }
  if (!keys) payload.createdAt = new Date(link.createdAt);
  try {
    await fb.setDoc(fb.doc(fb.db, 'users', state.authUser.uid, 'links', link.id), payload, { merge: true });
    state.syncState = '同期済み';
  } catch (e) { state.syncState = '同期待ち'; console.warn(e); }
}
const fromCloudLink = (id, d) => normalizeLink({ id, ...d });
function mergeCloudLink(local, cloud) {
  if (!local) return { item: cloud, pushKeys: [] };
  if (String(local.updatedAt) > String(cloud.updatedAt)) return { item: local, pushKeys: diffLinkKeys(cloud, local) };
  return { item: cloud, pushKeys: [] };
}

// ---------- 画面 ----------
const statusClass = s => (s === '配送待ち' ? 'yellow' : ['購入済', '到着済'].includes(s) ? 'pink' : s === '予定' ? 'blue' : 'custom');
const autoColor = s => (/配送|発送|待ち|輸送/.test(s) ? 'yellow' : /済|完了|到着|購入/.test(s) ? 'pink' : /予定|未|販売/.test(s) ? 'blue' : 'custom');
// v109: 画像の代表色に合わせたグラデーション背景。
// 青い画像は青基調、赤い画像は赤基調。ただし鮮やかな色をそのまま使わず、
// アプリ背景（#ECECEA）に寄せた淡く落ち着いた色味にする。
// 色が取れない・画像なしは従来の背景。
const DEFAULT_THEME = '#9fd0ff';
const themeColorCache = new Map();
try {
  const saved = JSON.parse(storage?.getItem('gl-theme-colors') || '{}');
  for (const [k, v] of Object.entries(saved)) if (/^#[0-9a-f]{6}$/i.test(v)) themeColorCache.set(k, v);
} catch {}
function rgbToHex(r, g, b) {
  return '#' + [r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
}
function hexToRgb(hex) {
  const m = /^#([0-9a-f]{6})$/i.exec(String(hex || ''));
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
// 画素列から代表色を取る。白・黒・透明に近い画素は除き、
// 色相ごとに鮮やかさで重み付けして一番特徴のある色を選ぶ。
function dominantColorFromPixels(data) {
  const buckets = new Map();
  for (let i = 0; i + 3 < data.length; i += 16) {
    const r = data[i], g = data[i + 1], b = data[i + 2], a = data[i + 3];
    if (a < 128) continue;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), sat = mx - mn;
    if (mx < 45 || mn > 235 || sat < 28) continue;
    const hue = Math.round(((Math.atan2(Math.sqrt(3) * (g - b), 2 * r - g - b) * 180 / Math.PI) + 360) % 360 / 15);
    const cur = buckets.get(hue) || { r: 0, g: 0, b: 0, w: 0 };
    const w = sat * sat;
    cur.r += r * w; cur.g += g * w; cur.b += b * w; cur.w += w;
    buckets.set(hue, cur);
  }
  let best = null;
  for (const v of buckets.values()) if (!best || v.w > best.w) best = v;
  if (!best) return '';
  return rgbToHex(best.r / best.w, best.g / best.w, best.b / best.w);
}
// 代表色の色味だけを残し、彩度・明度をアプリ背景（#ECECEA）に寄せる。
// 鮮やかな赤・青でも、ケバケバしくならない淡いグラデーションにする。
const APP_BG_RGB = [236, 236, 234]; // #ECECEA
function rgbToHsl([r, g, b]) {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2;
  if (mx === mn) return [0, 0, l];
  const d = mx - mn;
  const s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
  let h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, s, l];
}
function hslToRgb(h, s, l) {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const seg = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x]
    : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return seg.map(v => (v + m) * 255);
}
function softThemeStop(hex, saturation, lightness, bgMix) {
  const rgb = hexToRgb(hex) || hexToRgb(DEFAULT_THEME);
  const [hue] = rgbToHsl(rgb);
  const soft = hslToRgb(hue, saturation, lightness);
  // アプリ背景を混ぜて、背景から浮かない色に寄せる
  return rgbToHex(...soft.map((v, i) => v + (APP_BG_RGB[i] - v) * bgMix));
}
function gradientForColor(hex) {
  const light = softThemeStop(hex, 0.16, 0.93, 0.55);
  const mid = softThemeStop(hex, 0.22, 0.87, 0.35);
  const deep = softThemeStop(hex, 0.28, 0.80, 0.18);
  return `linear-gradient(160deg,${light} 0%,${mid} 55%,${deep} 100%)`;
}
function themeColorFor(item) {
  if (!item?.image) return '';
  return themeColorCache.get(item.image)
    || (item.themeColor && item.themeColor !== DEFAULT_THEME ? item.themeColor : '');
}
function themeStyle(item) {
  if (!item?.image) return 'background:linear-gradient(180deg,#f2f7fc,#dceaf6)';
  const c = themeColorFor(item);
  if (!c) { queueThemeColor(item.image); return `background:${gradientForColor(DEFAULT_THEME)}`; }
  return `background:${gradientForColor(c)}`;
}
const themeColorPending = new Set();
const themeColorFailed = new Set();
function queueThemeColor(src) {
  if (!src || typeof Image === 'undefined' || themeColorCache.has(src) || themeColorPending.has(src) || themeColorFailed.has(src)) return;
  themeColorPending.add(src);
  const img = new Image();
  if (!src.startsWith('data:')) img.crossOrigin = 'anonymous';
  img.onload = () => {
    themeColorPending.delete(src);
    try {
      const c = document.createElement('canvas');
      c.width = c.height = 48;
      const x = c.getContext('2d', { willReadFrequently: true });
      x.drawImage(img, 0, 0, 48, 48);
      const color = dominantColorFromPixels(x.getImageData(0, 0, 48, 48).data);
      if (!color) return;
      themeColorCache.set(src, color);
      try {
        const saved = Object.fromEntries([...themeColorCache.entries()].slice(-200));
        storage?.setItem('gl-theme-colors', JSON.stringify(saved));
      } catch {}
      // 同じ画像を使う表示だけ背景を差し替える（再描画で操作を邪魔しない）
      document.querySelectorAll('[data-theme-src]').forEach(el => {
        if (el.dataset.themeSrc === src) el.style.background = gradientForColor(color);
      });
      // 保存済みグッズのテーマ色もそろえ、同期で他端末へ伝わる形にする
      let changed = false;
      for (const it of items) {
        if (it.image === src && it.themeColor !== color) { it.themeColor = color; changed = true; }
      }
      if (changed) persistItems();
    } catch { themeColorFailed.add(src); /* CORS等で色が取れない画像は従来背景のまま */ }
  };
  img.onerror = () => { themeColorPending.delete(src); themeColorFailed.add(src); };
  img.src = src;
}
const imageHtml = (item, cls = '') => (item?.image
  ? `<img draggable="false" decoding="async" class="${cls}" src="${esc(item.image)}" alt="">`
  : `<div class="no-image ${cls}">画像なし</div>`);
function nav(settingsOnly = false) {
  const tabs = [['home', 'ホーム'], ['goods', 'グッズ'], ['summary', '集計']]
    .map(([k, l]) => `<button data-tab="${k}" class="${state.tab === k && state.view === 'main' ? 'active' : ''}">${l}</button>`).join('');
  const fab = ['home', 'goods'].includes(state.tab) && state.view === 'main'
    ? '<button class="fab" data-register aria-label="登録">＋</button>' : '';
  return `<nav class="bottom-nav${settingsOnly ? ' settings-nav' : ''}">${tabs}<button class="nav-settings" data-settings>設定</button></nav>${fab}`;
}
const topbar = (title, back = false, right = '') =>
  `<header class="topbar">${back ? '<button class="icon-btn" data-back aria-label="戻る">‹</button>' : ''}<h1>${esc(title)}</h1><span class="spacer"></span>${right}</header>`;
const settingsButton = '<button class="text-btn top-settings" data-settings>設定</button>';
function scheduleCard(x) {
  const i = x.item, e = x.ev;
  const sub = i.method === 'local' ? placeLabel(i.place) + (placeInfo(i.place).href ? ' ↗' : '') : (i.work || '');
  return `<button class="schedule-card" data-detail="${i.id}" data-longpress="home">
    <span class="thumb" data-theme-src="${esc(i.image || '')}" style="${themeStyle(i)}">${imageHtml(i)}</span>
    <span style="min-width:0"><h3>${esc(i.name || '名称未入力')}</h3>
    <p>${esc(eventText(e))}</p><p>${esc(sub)}</p></span>
    <span class="price">${priceLabel(i)}</span></button>`;
}
const addMonths = (ym, diff) => {
  const total = ym.y * 12 + (ym.mo - 1) + diff;
  return { y: Math.floor(total / 12), mo: (total % 12) + 1 };
};
const ymKey = ym => `${ym.y}-${pad(ym.mo)}`;

function renderHome() {
  const un = unresolvedList(items);
  const next = un[0];
  const mk = ymKey(state.month);
  const monthUn = un.filter(x => (!x.ev.at || monthKey(x.ev.at) === mk) && x.item.id !== next?.item.id);
  const completed = items
    .filter(i => !i.deletedAt && ['購入済', '到着済'].includes(i.status) && monthKey(relevantDate(i)) === mk)
    .map(item => ({ item, ev: { label: item.status, at: relevantDate(item) } }));
  const { y, mo } = state.month;
  const firstDow = jstParts(jstToISO(y, mo, 1)).dow; // 日曜始まり
  const daysInMonth = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  const cellCount = Math.ceil((firstDow + daysInMonth) / 7) * 7;
  const { labels, bands } = calendarEventsFor(items);
  let cells = '';
  for (let n = 0; n < cellCount; n++) {
    const at = new Date(new Date(jstToISO(y, mo, 1)).getTime() + (n - firstDow) * 86400000);
    const p = jstParts(at);
    const k = dateKey(at);
    const ev = labels[k] || [];
    cells += `<button class="day ${p.mo !== mo ? 'other' : ''} ${k === todayKey() ? 'today' : ''}" data-day="${k}">
      <span class="day-num">${p.d}</span>
      ${ev.slice(0, 3).map(e => `<span class="day-label ${statusClass(e.item.status)}">${esc(e.label)}</span>`).join('')}
      ${ev.length > 3 ? '<span class="cal-more">⋮</span>' : ''}
      ${bands[k] ? `<span class="cal-band ${bands[k]}"></span>` : ''}</button>`;
  }
  return `<div class="shell">${topbar('ホーム', false, settingsButton)}<div class="home-grid"><section>
    <div class="section-title">次の予定</div>
    ${next ? scheduleCard(next) : '<div class="empty"><strong>予定はありません</strong>＋で追加</div>'}
    <div class="calendar-head"><h2>${y}年${mo}月</h2>
      <div class="month-nav"><button data-month="-1">‹</button><button data-month="1">›</button></div></div>
    <div class="calendar" id="calendar">
      ${['日', '月', '火', '水', '木', '金', '土'].map((d, i) => `<div class="weekday ${i === 0 ? 'sun' : ''}">${d}</div>`).join('')}
      ${cells}</div></section>
    <section class="home-side"><div class="section-title">今後の予定</div><div id="upcoming">
      ${monthUn.length ? monthUn.map(scheduleCard).join('') : '<div class="empty">この月の予定はありません</div>'}
      ${completed.length ? `<div class="section-title">完了</div>${completed.map(scheduleCard).join('')}` : ''}
    </div></section></div>${renderLinksSection()}</div>${nav()}`;
}

function groupLabel(item) {
  // v134: 購入済み・到着済みは日付で分けず「購入済み」1カテゴリ。
  if (isCompletedGoods(item)) return '購入済み';
  if (item.method === 'online' && item.status === '配送待ち') {
    if (item.deliveryAt) return `${fmtDate(item.deliveryAt)}　到着予定`;
    const dt = validDeliveryText(item.deliveryText);
    return dt ? `${dt}　到着予定` : '配送予定未定';
  }
  const d = relevantDate(item);
  const base = d ? fmtDate(d) : '日付未定';
  if (item.method === 'local' && item.place && d) return `${base}　${placeLabel(item.place)}`;
  return base;
}
// v121: グッズ欄全体の並び（日付順）。
// 上から日付が早い順 → 配送予定未定 → 日付未定（日時が何もないもの）→
// 購入済み・到着済み（新しい順で、下へ古いものが続く）。
// 同じグループ内は v120 のまま、登録した並び・同じ作品の隣り合わせ・
// ドラッグ順を保つ。登録順・金額の順は今までどおり。
const isCompletedGoods = item => ['購入済', '到着済'].includes(item?.status);
function validGoodsDate(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : value;
}
function firstGoodsDate(item, keys) {
  for (const key of keys) {
    const value = validGoodsDate(item?.[key]);
    if (value) return value;
  }
  return '';
}
function anyGoodsDate(item) {
  const dates = ['eventAt', 'eventEndAt', 'saleStartAt', 'purchaseAt', 'deliveryAt']
    .map(key => validGoodsDate(item?.[key]))
    .filter(Boolean)
    .sort((a, b) => new Date(a) - new Date(b));
  return dates[0] || '';
}
function completedGoodsDate(item) {
  // 到着済みは到着日、購入済みは購入日を「最新」の基準にする。
  // 無ければ予定日・発売日、それも無ければ更新・登録の新しい順に落とす。
  const explicit = item?.status === '到着済'
    ? firstGoodsDate(item, ['deliveryAt', 'purchaseAt', 'eventAt', 'saleStartAt', 'eventEndAt'])
    : firstGoodsDate(item, ['purchaseAt', 'deliveryAt', 'eventAt', 'saleStartAt', 'eventEndAt']);
  return {
    explicit,
    sortAt: explicit || firstGoodsDate(item, ['updatedAt', 'createdAt']),
  };
}
function goodsGroupInfo(item) {
  if (isCompletedGoods(item)) {
    // v134: 購入済み・到着済みは全部「購入済み」1カテゴリ（日付で分けない）。
    const { sortAt } = completedGoodsDate(item);
    return {
      section: 3, label: '購入済み', sortAt, completedUndated: true,
      key: '3:購入済み',
    };
  }
  if (item.method === 'online' && item.status === '配送待ち') {
    if (validGoodsDate(item.deliveryAt)) {
      const label = `${fmtDate(item.deliveryAt)}　到着予定`;
      return {
        section: 0, label, sortAt: item.deliveryAt, completedUndated: false,
        key: `0:${dateKey(item.deliveryAt)}:${label}`,
      };
    }
    const deliveryText = validDeliveryText(item.deliveryText);
    if (deliveryText) {
      const label = `${deliveryText}　到着予定`;
      const sortAt = parseVague(deliveryText)?.start || '';
      return {
        section: 0, label, sortAt, completedUndated: false,
        key: `0:${dateKey(sortAt)}:${label}`,
      };
    }
    return {
      section: 1, label: '配送予定未定', sortAt: '', completedUndated: false,
      key: '1:配送予定未定',
    };
  }
  const deliveryText = validDeliveryText(item.deliveryText);
  const date = validGoodsDate(relevantDate(item)) || anyGoodsDate(item);
  if (!date && deliveryText) {
    const label = `${deliveryText}　到着予定`;
    const sortAt = parseVague(deliveryText)?.start || '';
    return {
      section: 0, label, sortAt, completedUndated: false,
      key: `0:${dateKey(sortAt)}:${label}`,
    };
  }
  if (!date) {
    return {
      section: 2, label: '日付未定', sortAt: '', completedUndated: false,
      key: '2:日付未定',
    };
  }
  const label = item.method === 'local' && item.place
    ? `${fmtDate(date)}　${placeLabel(item.place)}`
    : fmtDate(date);
  return {
    section: 0, label, sortAt: date, completedUndated: false,
    key: `0:${dateKey(date)}:${label}`,
  };
}
function goodsWorkKey(item) {
  const work = String(item?.work || '').trim();
  // 作品未入力・合同誌・創作は作品名ではないので、まとめて隣り合わせにしない
  if (!work || work === '合同誌' || work === '創作') return '';
  return normNameKey(work);
}
function registrationCompare(a, b) {
  const diff = new Date(a.createdAt || 0) - new Date(b.createdAt || 0);
  if (diff) return diff;
  return String(a.id || '').localeCompare(String(b.id || ''));
}
// v126: 同じ作品・一会計（同じ注文番号）はバラバラにせずまとめる。
function goodsOrderKey(item) {
  const order = String(item?.orderNumber || '').trim();
  return order ? `order:${order}` : '';
}
// 登録した並びを土台に、同じ作品名を隣り合わせにする。
// 作品の位置は、その作品で最初に登録したものの位置。作品内では
// 同じ会計（注文番号）をひとまとまりにし、会計内は登録順。
// 作品未入力・合同誌・創作は、v120までどおりまとめない。
function defaultGoodsOrder(list) {
  const registered = [...(list || [])].sort(registrationCompare);
  const clusterKey = item => goodsWorkKey(item) || `id:${item.id}`;
  const accountKey = item => `${clusterKey(item)}|${goodsOrderKey(item)
    || `id:${item.id}`}`;
  const clusterFirstAt = new Map();
  const accountFirstAt = new Map();
  registered.forEach((item, index) => {
    if (!clusterFirstAt.has(clusterKey(item))) {
      clusterFirstAt.set(clusterKey(item), index);
    }
    if (!accountFirstAt.has(accountKey(item))) {
      accountFirstAt.set(accountKey(item), index);
    }
  });
  return registered.sort((a, b) =>
    (clusterFirstAt.get(clusterKey(a)) - clusterFirstAt.get(clusterKey(b)))
    || (accountFirstAt.get(accountKey(a)) - accountFirstAt.get(accountKey(b)))
    || registrationCompare(a, b));
}
function manualOrderCompare(a, b) {
  const ao = a?.sortOrder, bo = b?.sortOrder;
  const ah = ao != null && Number.isFinite(Number(ao));
  const bh = bo != null && Number.isFinite(Number(bo));
  if (ah && bh) return Number(ao) - Number(bo);
  if (ah !== bh) return ah ? -1 : 1;
  return 0;
}
function goodsDateCompare(a, b) {
  const ai = goodsGroupInfo(a), bi = goodsGroupInfo(b);
  if (ai.section !== bi.section) return ai.section - bi.section;
  const at = ai.sortAt ? new Date(ai.sortAt).getTime() : null;
  const bt = bi.sortAt ? new Date(bi.sortAt).getTime() : null;
  if (at != null && bt != null && at !== bt) {
    // 未完了は早い順、購入済み・到着済みは新しい順
    return ai.section === 3 ? bt - at : at - bt;
  }
  if ((at == null) !== (bt == null)) return at == null ? 1 : -1;
  if (ai.key !== bi.key) return ai.label.localeCompare(bi.label, 'ja');
  return registrationCompare(a, b);
}
function goodsSortCompare(a, b, mode) {
  if (mode !== '金額' && mode !== '登録順') {
    return goodsDateCompare(a, b) || manualOrderCompare(a, b);
  }
  const primary = mode === '金額'
    ? itemTotalValue(b) - itemTotalValue(a)
    : new Date(b.createdAt) - new Date(a.createdAt);
  return primary || manualOrderCompare(a, b);
}
// 同じグループ内の表示順（日付順のとき）。
// ドラッグ順があるものをその順に並べ、無いもの（後から追加したもの等）は、
// 同じ作品名があればその最後の次へ、無ければ末尾へ、登録した並びで入れる。
function orderGoodsGroup(list) {
  const fallback = defaultGoodsOrder(list);
  const fallbackIndex = new Map(fallback.map((item, index) => [item.id, index]));
  const hasManual = item => item?.sortOrder != null && Number.isFinite(Number(item.sortOrder));
  const ordered = fallback.filter(hasManual)
    .sort((a, b) => (Number(a.sortOrder) - Number(b.sortOrder))
      || (fallbackIndex.get(a.id) - fallbackIndex.get(b.id)));
  if (!ordered.length) return fallback;
  const result = [...ordered];
  for (const item of fallback.filter(i => !hasManual(i))) {
    const key = goodsWorkKey(item);
    const orderKey = goodsOrderKey(item);
    let insertAt = -1;
    // v126: 同じ作品・一会計の最後の次へ。無ければ同じ作品の最後の次へ。
    if (orderKey) {
      for (let i = result.length - 1; i >= 0; i--) {
        if (goodsOrderKey(result[i]) === orderKey
          && goodsWorkKey(result[i]) === key) { insertAt = i + 1; break; }
      }
    }
    if (insertAt < 0 && key) {
      for (let i = result.length - 1; i >= 0; i--) {
        if (goodsWorkKey(result[i]) === key) { insertAt = i + 1; break; }
      }
    }
    if (insertAt >= 0) result.splice(insertAt, 0, item);
    else result.push(item);
  }
  return result;
}
// v134: 購入済みカテゴリの中は新しい順（到着日／購入日）。
// ドラッグ順がある場合はその順を保つ。同じ日の分は登録した並び。
function orderCompletedUndatedGroup(list) {
  const hasManual = item => item?.sortOrder != null && Number.isFinite(Number(item.sortOrder));
  if ((list || []).some(hasManual)) return orderGoodsGroup(list);
  return [...(list || [])].sort((a, b) => {
    const at = completedGoodsDate(a).sortAt, bt = completedGoodsDate(b).sortAt;
    const ad = at ? new Date(at).getTime() : 0, bd = bt ? new Date(bt).getTime() : 0;
    if (ad !== bd) return bd - ad;
    return registrationCompare(a, b);
  });
}
// v134: ネット通販で一会計・同じ作品・同じ状態のものは、隣に並べるの
// ではなく1枚のカードにまとめて表示する。データは商品ごとのまま持ち、
// 合計・集計は今までどおり商品ごとに数える（二重に数えない）。
function goodsBundleKey(item) {
  if (!item || item.method !== 'online') return '';
  const order = goodsOrderKey(item), work = goodsWorkKey(item);
  if (!order || !work) return '';
  return [order, work, item.status || '', normNameKey(item.shop || '')].join('|');
}
function bundleGoodsCards(list) {
  const bundles = new Map();
  for (const item of list || []) {
    const key = goodsBundleKey(item);
    if (!key) continue;
    if (!bundles.has(key)) bundles.set(key, []);
    bundles.get(key).push(item);
  }
  const placed = new Set(), cards = [];
  for (const item of list || []) {
    if (placed.has(item.id)) continue;
    const key = goodsBundleKey(item);
    const members = key ? bundles.get(key) : null;
    if (!members || members.length < 2) {
      cards.push({ item, items: [item], total: itemTotalValue(item), bundle: false });
      placed.add(item.id);
      continue;
    }
    members.forEach(m => placed.add(m.id));
    const rep = members.find(m => m.image) || members[0];
    cards.push({
      item: rep, items: members, bundle: true,
      total: members.reduce((sum, m) => sum + itemTotalValue(m), 0),
    });
  }
  return cards;
}
function bundleMembersOf(item, all) {
  const key = goodsBundleKey(item);
  if (!key) return [];
  const members = (all || []).filter(i => !i.deletedAt && goodsBundleKey(i) === key);
  return members.length >= 2 ? members : [];
}
// v129: 同じ作品・一会計（同じ注文番号）は、登録順・金額の並びでも
// バラバラにせず、その会計で最初に出た位置にまとめる。会計内は
// その並びの順のまま。注文番号が無いものは今までどおり。
function clusterSameCheckoutOrder(list) {
  const result = [];
  const placed = new Set();
  for (const item of list || []) {
    if (placed.has(item.id)) continue;
    result.push(item);
    placed.add(item.id);
    const orderKey = goodsOrderKey(item);
    const workKey = goodsWorkKey(item);
    if (!orderKey || !workKey) continue;
    for (const other of list || []) {
      if (placed.has(other.id)) continue;
      if (goodsOrderKey(other) === orderKey
        && goodsWorkKey(other) === workKey) {
        result.push(other);
        placed.add(other.id);
      }
    }
  }
  return result;
}
function goodsGroups(list, mode = '日付') {
  if (mode !== '日付') {
    const sorted = [...(list || [])].sort((a, b) => goodsSortCompare(a, b, mode));
    const groups = {};
    for (const i of sorted) (groups[groupLabel(i)] ??= []).push(i);
    return Object.entries(groups).map(([label, arr]) =>
      [label, clusterSameCheckoutOrder(arr), `label:${label}`]);
  }
  const groups = new Map();
  for (const item of list || []) {
    const info = goodsGroupInfo(item);
    if (!groups.has(info.key)) groups.set(info.key, { ...info, items: [] });
    groups.get(info.key).items.push(item);
  }
  const entries = [...groups.values()].map(group => {
    const ordered = group.completedUndated
      ? orderCompletedUndatedGroup(group.items)
      : orderGoodsGroup(group.items);
    const firstRegistered = [...group.items].sort(registrationCompare)[0];
    const sortTimes = group.items
      .map(item => goodsGroupInfo(item).sortAt)
      .filter(Boolean)
      .map(value => new Date(value).getTime())
      .filter(Number.isFinite);
    const sortAt = sortTimes.length
      ? new Date(group.section === 3 ? Math.max(...sortTimes) : Math.min(...sortTimes)).toISOString()
      : group.sortAt;
    return { ...group, sortAt, items: ordered, firstRegistered };
  });
  entries.sort((a, b) => {
    if (a.section !== b.section) return a.section - b.section;
    const at = a.sortAt ? new Date(a.sortAt).getTime() : null;
    const bt = b.sortAt ? new Date(b.sortAt).getTime() : null;
    if (at != null && bt != null && at !== bt) {
      return a.section === 3 ? bt - at : at - bt;
    }
    if ((at == null) !== (bt == null)) return at == null ? 1 : -1;
    // 同じ日付のグループ同士は、先に登録したグループから
    return registrationCompare(a.firstRegistered, b.firstRegistered)
      || a.label.localeCompare(b.label, 'ja');
  });
  return entries.map(group => [group.label, group.items, group.key]);
}
// ドラッグ中の挿入位置。rects はドラッグ中カード以外のカードの矩形（表示順）。
function dragInsertIndex(rects, x, y) {
  for (let i = 0; i < rects.length; i++) {
    const r = rects[i];
    if (y < r.top) return i;
    if (y <= r.bottom && x < (r.left + r.right) / 2) return i;
  }
  return rects.length;
}
// 検索・フィルターで一部だけ見えているときも、見えていない同じグループの
// 位置はそのままに、見えている分だけ新しい順へ差し替える。
function mergeVisibleOrder(fullIds, visibleIds) {
  const visible = new Set(visibleIds);
  let next = 0;
  return (fullIds || []).map(id => (visible.has(id) ? visibleIds[next++] : id));
}
function renderGoods() {
  let list = items.filter(i => !i.deletedAt);
  const q = normalizeSearchText(state.search);
  if (q) list = list.filter(i => searchText(i).includes(q));
  if (state.filter.status !== 'すべて') list = list.filter(i => i.status === state.filter.status);
  if (state.filter.method !== 'すべて') list = list.filter(i => i.method === (state.filter.method === '通販' ? 'online' : 'local'));
  const groups = goodsGroups(list, state.filter.sort);
  const filterIcon = '<svg class="filter-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M3.75 6.75h16.5M3.75 12h16.5m-16.5 5.25h16.5"/></svg>';
  return `<div class="shell">${topbar('グッズ', false, settingsButton)}
    <div class="searchbar"><span aria-hidden="true">⌕</span>
      <input id="search" placeholder="商品名・作品名・店名" value="${esc(state.search)}">
      <button class="filter-btn" data-filter aria-label="フィルター">${filterIcon}</button></div>
    ${list.length ? groups.map(([g, arr, gkey]) => {
      const collapsed = !q && !!state.collapsedGroups[gkey || g];
      return `
      <div class="group-head"><h2><button type="button" class="group-toggle" data-group-toggle="${esc(gkey || g)}" aria-expanded="${collapsed ? 'false' : 'true'}" aria-label="${esc(g)}を${collapsed ? '開く' : '閉じる'}"><span class="group-chevron${collapsed ? ' closed' : ''}" aria-hidden="true">⌄</span>${esc(g)}</button></h2><span>${yen(arr.reduce((s, i) => s + itemTotalValue(i), 0))}</span></div>
      ${collapsed ? '' : `<div class="goods-grid">${bundleGoodsCards(arr).map(card => { const i = card.item; return `
        <button class="goods-card" data-detail="${i.id}" data-longpress="goods"${card.bundle ? ` data-bundle-ids="${card.items.map(m => encodeURIComponent(m.id)).join(',')}"` : ''}>
          <span class="goods-image" data-theme-src="${esc(i.image || '')}" style="${themeStyle(i)}">${imageHtml(i)}</span>
          <span class="goods-text"><h3>${esc(card.bundle ? `${i.work || i.name || '名称未入力'}　${card.items.length}点` : (i.name || '名称未入力'))}</h3><p>${esc(card.bundle ? 'まとめて表示' : (i.work || '—'))}</p>
          <span class="goods-bottom"><span class="muted">${card.bundle ? yen(card.total) : priceLabel(i)}</span>
          <span class="pill ${statusClass(i.status)}">${esc(i.status)}</span></span></span>
        </button>`; }).join('')}</div>`}`;
    }).join('')
      : '<div class="empty" style="margin-top:24px"><strong>グッズはありません</strong>＋で追加</div>'}
    </div>${nav()}`;
}

function renderSummary() {
  const isYear = state.summaryMode === 'year';
  const base = state.summaryMonth, mk = ymKey(base);
  const year = state.summaryYear || base.y;
  const focusMo = state.summaryYearMonth || nowParts.mo;
  const tot = isYear ? yearTotalsFor(items, year) : monthTotalsFor(items, mk);
  const currentMk = monthKey(new Date());
  const latestImage = work => items
    .filter(i => !i.deletedAt && (String(i.work || '').trim() || '作品未入力') === work && i.image)
    .sort((a, b) => new Date(relevantDate(b) || 0) - new Date(relevantDate(a) || 0))[0]?.image;

  let periodHead = '';
  let graphHtml = '';
  if (isYear) {
    const months12 = [...Array(12)].map((_, idx) => {
      const mo = idx + 1;
      const mKey = `${year}-${pad(mo)}`;
      return { mo, mKey, value: monthTotalsFor(items, mKey).purchased };
    });
    const step = niceStep(Math.max(...months12.map(x => x.value), 1000));
    const max = step * 4;
    const focused = months12[focusMo - 1] || months12[0];
    periodHead = `<div class="summary-month"><h2>${year}年</h2>
      <div class="month-nav"><button data-summary-year="-1" aria-label="前年">‹</button><button data-summary-year="1" aria-label="翌年">›</button></div></div>`;
    graphHtml = `<div class="section-title">月別（${year}年）</div>
      <div class="year-focus">
        <div class="year-focus-left"><span class="year-focus-month">${year}年${focused.mo}月</span><strong class="year-focus-amount">${yen(focused.value)}</strong></div>
        <button type="button" class="year-focus-link" data-summary-month-detail="${focused.mKey}">内訳を見る ›</button>
      </div>
      <div class="graph-wrap"><div class="graph year-graph">
        ${[0, 1, 2, 3, 4].map(n => `<div class="gridline" style="bottom:${40 + n * 54}px"><span>${yen(step * n)}</span></div>`).join('')}
        <div class="bars year-bars">${months12.map(x => `
          <button type="button" class="bar-slot-btn ${x.mo === focused.mo ? 'active' : ''}" data-year-bar="${x.mo}" aria-label="${x.mo}月 ${yen(x.value)}">
            <div class="bar ${x.mo === focused.mo ? 'selected' : ''}" style="height:${x.value ? Math.max(3, x.value / max * 216) : 0}px"></div>
            <span class="bar-month">${x.mo}</span>
          </button>`).join('')}
        </div></div></div>`;
  } else {
    const months6 = [...Array(6)].map((_, idx) => {
      const ym = addMonths(base, idx - 5);
      const mKey = ymKey(ym);
      return { ym, mKey, label: `${ym.mo}月`, value: monthTotalsFor(items, mKey).purchased, current: mKey === currentMk, selected: mKey === mk };
    });
    const step = niceStep(Math.max(...months6.map(x => x.value), 1000));
    const max = step * 4;
    periodHead = `<div class="summary-month"><h2>${base.y}年${base.mo}月</h2>
      <div class="month-nav"><button data-summary-month="-1" aria-label="前月">‹</button><button data-summary-month="1" aria-label="翌月">›</button></div></div>`;
    graphHtml = `<div class="section-title">月別</div>
      <div class="graph-wrap"><div class="graph">
        ${[0, 1, 2, 3, 4].map(n => `<div class="gridline" style="bottom:${72 + n * 54}px"><span>${yen(step * n)}</span></div>`).join('')}
        <div class="bars">${months6.map(x => `
          <button type="button" class="bar-slot-btn" data-bar-month="${x.mKey}" aria-label="${x.ym.y}年${x.ym.mo}月 ${yen(x.value)}">
            <div class="bar ${x.selected ? 'selected' : (x.current ? 'current' : '')}" style="height:${x.value ? Math.max(3, x.value / max * 216) : 0}px"></div>
            <span class="bar-amount">${yen(x.value)}</span><span class="bar-month">${x.label}</span>
          </button>`).join('')}
        </div></div></div>`;
  }

  const sorted = isYear ? yearWorkTotalsFor(items, year) : workTotalsFor(items, mk);
  const shown = state.worksExpanded ? sorted : sorted.slice(0, 3);
  const other = sorted.slice(3).reduce((s, x) => s + x[1], 0);
  return `<div class="shell">${topbar('集計', false, settingsButton)}
    <div class="segmented summary-mode">
      <button type="button" data-summary-mode="month" class="${!isYear ? 'active' : ''}">月</button>
      <button type="button" data-summary-mode="year" class="${isYear ? 'active' : ''}">年</button>
    </div>
    ${periodHead}
    <div class="totals">
      <button type="button" class="total planned total-btn" data-summary-open="planned">
        <span class="total-head"><span>予定額</span><span class="total-chev">›</span></span><strong>${yen(tot.planned)}</strong>
      </button>
      <button type="button" class="total purchased total-btn" data-summary-open="purchased">
        <span class="total-head"><span>購入額</span><span class="total-chev">›</span></span><strong>${yen(tot.purchased)}</strong>
      </button></div>
    ${graphHtml}
    <div class="section-title">作品別</div>
    ${shown.length ? shown.map(([w, v]) => {
      const img = latestImage(w);
      return `<button type="button" class="work-row work-row-btn" data-summary-work="${esc(w)}">${img ? `<span class="bg" style="background-image:url('${esc(img)}')"></span><span class="veil"></span>` : ''}<span>${esc(w)}</span><span class="work-right"><strong>${yen(v)}</strong><span class="work-chev">›</span></span></button>`;
    }).join('') : '<div class="empty">購入額はありません</div>'}
    ${sorted.length > 3 && !state.worksExpanded
      ? `<button type="button" class="work-row other-btn" data-works-expand><span>その他…</span><strong>${yen(other)}</strong></button>` : ''}
    </div>${nav()}`;
}
function renderSummaryList() {
  const info = state.summaryList;
  if (!info) return renderSummary();
  const list = summaryItemsFor(items, info)
    .sort((a, b) => itemTotalValue(b) - itemTotalValue(a) || new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
  const total = list.reduce((s, i) => s + itemTotalValue(i), 0);
  return `<div class="shell">${topbar(info.title || '内訳', true)}
    <div class="summary-list-head"><span>${list.length}件</span><strong>${yen(total)}</strong></div>
    ${list.length ? list.map(i => `
      <button type="button" class="schedule-card summary-list-card" data-detail="${i.id}" data-longpress="goods">
        <span class="thumb" data-theme-src="${esc(i.image || '')}" style="${themeStyle(i)}">${imageHtml(i)}</span>
        <span style="min-width:0;flex:1"><h3>${esc(i.name || '名称未入力')}</h3>
          <div class="summary-list-meta">
            <span class="pill ${statusClass(i.status)}">${esc(i.status)}</span>
            <span class="muted small">${esc(i.work || '作品未入力')}</span>
          </div>
        </span>
        <span class="price">${priceLabel(i)}</span>
      </button>`).join('')
      : '<div class="empty">該当するグッズはありません</div>'}
    </div>${nav()}`;
}

function renderDetail() {
  const i = items.find(x => x.id === state.detailId);
  if (!i) return renderGoods();
  const online = i.method === 'online';
  const rows = detailRows(i);
  return `<div class="shell"><div class="detail-wrap">
    ${topbar('詳細', true, `<button class="text-btn" data-edit="${i.id}">編集</button>`)}
    <div class="detail-image" data-theme-src="${esc(i.image || '')}" style="${themeStyle(i)}">${imageHtml(i)}</div>
    <div class="detail-head"><div><h2>${esc(i.name || '名称未入力')}</h2>
      <div class="muted">${esc(i.work || '—')}</div></div>
      <div class="price">${priceLabel(i, true)}</div></div>
    <span class="pill ${statusClass(i.status)}">${esc(i.status)}</span>
    ${(() => { const members = bundleMembersOf(i, items); if (!members.length) return '';
      const total = members.reduce((sum, m) => sum + itemTotalValue(m), 0);
      return `<div class="section-title">まとめ　${members.length}点　${yen(total)}</div>
      ${members.map(m => `<button class="schedule-card" data-detail="${m.id}">
        <span class="thumb" data-theme-src="${esc(m.image || '')}" style="${themeStyle(m)}">${imageHtml(m)}</span>
        <span style="min-width:0"><h3>${esc(m.name || '名称未入力')}</h3>
        <p>${esc(m.work || '—')}</p></span>
        <span class="price">${priceLabel(m)}</span></button>`).join('')}`; })()}
    <dl class="detail-rows">${rows.map(r => `
      <div class="detail-row"><dt>${esc(r.label)}</dt><dd>
        ${r.href ? `<a class="detail-link" target="_blank" rel="noopener" href="${esc(r.href)}">${esc(r.linkText)}</a>` : esc(r.text)}
        ${r.mapHref ? `<a class="map-link" target="_blank" rel="noopener" href="${esc(r.mapHref)}">マップ ↗</a>` : ''}
      </dd></div>`).join('')}</dl>
    ${i.status === '予定' && !online ? `<button class="primary" data-complete="${i.id}">購入済にする</button>` : ''}
    ${online && i.status === '配送待ち' ? `<button class="primary" data-complete="${i.id}">到着済にする</button>` : ''}
    ${online && i.status === '予定' ? `<button class="primary" data-bought="${i.id}">購入済にする</button>` : ''}
    </div></div>`;
}

function renderLinksSection() {
  queueLinkPreviewBackfill();
  const folders = linkFolders();
  return `<section class="links-section">
    <div class="links-head"><div class="section-title">リンク</div>
      <button class="text-btn" data-link-add>＋ 追加</button></div>
    ${folders.length ? `<div class="link-folders">${folders.map(f => `
      <button class="link-folder" data-link-folder="${esc(f.name)}">
        ${linkPreviewHtml(f.latest || { folder: f.name })}
        <span class="link-main"><h3>${esc(f.name)}</h3></span>
        <span class="link-count">${f.links.length}件</span><span class="link-chevron">›</span>
      </button>`).join('')}</div>`
      : '<div class="empty">リンクはありません<br>＋で追加</div>'}
    </section>`;
}
function renderLinkFolder() {
  queueLinkPreviewBackfill();
  const folder = state.linkFolder || 'イベント・ショップ';
  const arr = sortLinksInFolder(links
    .filter(l => !l.deletedAt && (l.folder || 'イベント・ショップ') === folder));
  return `<div class="shell">
    ${topbar(folder, true, '<button class="text-btn" data-link-add>＋ 追加</button>')}
    <div class="link-paste"><input id="linkPaste" placeholder="リンクを貼り付け" value="${esc(state.linkDraftUrl || '')}"></div>
    ${arr.length ? `<div class="link-list">${arr.map(l => `
      <div class="link-row" data-link-longpress="${l.id}">${linkPreviewHtml(l)}
        <a class="link-main" draggable="false" href="${esc(l.url)}" target="_blank" rel="noopener" style="text-decoration:none;color:inherit">
          <h3>${esc(l.title || l.domain || 'リンク')}</h3>
          <p>${esc(linkMeta(l))}${l.memo ? '　' + esc(l.memo) : ''}</p></a>
        <span class="link-actions"><button data-link-edit="${l.id}">編集</button>
          <button class="danger" data-link-delete="${l.id}">削除</button></span>
        <span class="link-open">↗</span></div>`).join('')}</div>`
      : '<div class="empty">リンクはありません<br>＋で追加</div>'}
    </div>${nav()}`;
}
function renderLinkEdit() {
  if (!state.linkDraft) {
    const existing = links.find(x => x.id === state.linkEditId);
    state.linkDraft = structuredClone(existing || blankLink());
    if (state.linkEditBase == null) state.linkEditBase = existing ? structuredClone(existing) : null;
  }
  const l = state.linkDraft;
  const folders = knownLinkFolders();
  return `<div class="shell"><div class="form-wrap">
    ${topbar(state.linkEditId ? 'リンク編集' : 'リンク追加', true)}
    <div class="form-image">${linkPreviewHtml(l)}</div>
    <div class="field"><label>URL</label><input id="link-url" inputmode="url" value="${esc(l.url)}" placeholder="https://"></div>
    <div class="field"><label>タイトル</label><input id="link-title" value="${esc(l.title)}" placeholder="未入力でも可"></div>
    <div class="field"><label>フォルダ</label><input id="link-folder" list="linkFolders" value="${esc(l.folder)}" placeholder="作品名">
      <datalist id="linkFolders">${folders.map(f => `<option value="${esc(f)}">`).join('')}</datalist></div>
    <div class="field"><label>アカウント</label><input id="link-account" value="${esc(l.account)}" placeholder="@example"></div>
    <div class="field"><label>種別</label><select id="link-kind">
      ${['', 'ブックマーク', 'いいね', 'RT', '商品', 'その他'].map(k => `<option value="${k}" ${k === l.kind ? 'selected' : ''}>${k || '未選択'}</option>`).join('')}
      </select></div>
    <div class="field"><label>${fieldLabel('memo')}</label><textarea id="link-memo" style="min-height:80px">${esc(l.memo)}</textarea></div>
    <div class="field"><label>画像を編集</label>
      <div class="button-row"><button type="button" class="secondary" data-link-pick-image>ファイルから選ぶ</button>
      ${l.previewImage ? '<button type="button" class="secondary danger" data-link-image-delete>削除</button>' : ''}</div>
      <div class="button-row"><input id="linkImageUrlInput" placeholder="画像URL"
        value="${l.previewImage && !l.previewImage.startsWith('data:') ? esc(l.previewImage) : ''}"
        style="flex:1;border:1px solid var(--line);border-radius:14px;padding:13px 15px;background:#f7f7f4;outline:none;font-size:16px;min-width:0">
      <button type="button" class="secondary" data-link-image-url-apply>反映</button></div></div>
    ${!l.previewImage && !l.previewManual && l.previewStatus === 'pending' ? '<p class="muted small">プレビュー未取得</p>' : ''}
    <button class="primary" data-link-save>保存する</button></div></div>`;
}

// 編集フォーム。項目順: 商品名、作品、値段+個数（ここだけ横並び）、現地/オンライン、状態、終日、
// 日付、場所、配送時期、店名、注文番号、リマインド、商品ページURL、メモ、画像。折りたたまない。
function itemForm(i, prefix = 'f') {
  const online = i.method === 'online';
  const statuses = [...new Set([...settings.filters.status, i.status].filter(Boolean))];
  const row = (label, inner) => `<div class="cal-row"><span class="cal-label">${label}</span><div class="cal-value">${inner}</div></div>`;
  const inp = (key, value, attrs = '') => `<input name="${prefix}-${key}" value="${esc(value)}" aria-label="${fieldLabel(key)}" ${attrs}>`;
  const ph = (key, value, placeholder, attrs = '') =>
    `<div class="cal-row cal-ph"><input name="${prefix}-${key}" value="${esc(value)}" placeholder="${placeholder}" aria-label="${placeholder}" ${attrs}></div>`;
  const when = (key, label, type, value) =>
    row(label, `<input type="${type}" name="${prefix}-${key}" value="${value}" aria-label="${label}">`);
  const dateVal = v => (v ? dateKey(v) : '');
  const whenVal = v => (i.allDay ? dateVal(v) : toLocalInput(v));
  const placeRow = `<div class="cal-row cal-ph place-wrap">
    <input name="${prefix}-place" value="${esc(i.place)}" placeholder="場所" aria-label="場所">
    <div class="place-hint" data-place-hint>${placeHintHtml(i.place)}</div></div>`;
  const customReminder = !isPresetReminder(i.reminderMinutes);
  const [remNum, remUnit] = reminderCustomParts(customReminder ? i.reminderMinutes : 45);
  const remCurrent = i.reminderMinutes == null ? '' : Number(i.reminderMinutes) < 0 ? 'none'
    : customReminder ? 'custom' : String(i.reminderMinutes);
  const reminderRow = row(fieldLabel('reminderMinutes'), `
    <span class="cal-select"><select name="${prefix}-reminderMinutes" data-reminder-select aria-label="${fieldLabel('reminderMinutes')}">
      ${REMINDER_OPTIONS.map(([v, l]) => `<option value="${v}" ${remCurrent === v ? 'selected' : ''}>${l}</option>`).join('')}
      <option value="custom" ${remCurrent === 'custom' ? 'selected' : ''}>自由に選ぶ</option></select></span>
    <span class="cal-reminder-custom" data-reminder-custom ${customReminder ? '' : 'hidden'}>
      <input name="${prefix}-reminderCustomValue" type="number" min="0" inputmode="numeric" value="${remNum}" aria-label="リマインドの数値">
      <span class="cal-select"><select name="${prefix}-reminderCustomUnit" aria-label="リマインドの単位">
        ${REMINDER_UNITS.slice().reverse().map(([u, l]) => `<option value="${u}" ${remUnit === u ? 'selected' : ''}>${l}</option>`).join('')}
      </select></span><span class="cal-unit">前</span></span>`);
  return `<div class="cal-group">
    <div class="cal-title">
      <div class="cal-image" data-theme-src="${esc(i.image || '')}" style="${themeStyle(i)}">${imageHtml(i)}</div>
      <div class="cal-title-fields">
        <input name="${prefix}-name" value="${esc(i.name)}" placeholder="商品名" aria-label="商品名" class="cal-name">
        <input name="${prefix}-work" value="${esc(i.work)}" placeholder="作品" aria-label="作品" class="cal-work">
        <div class="cal-title-price">
          <label class="cal-num cal-num-price">${inp('price', i.price, 'inputmode="numeric" pattern="[0-9]*" enterkeyhint="done" onfocus="this.select()" class="cal-price" placeholder="値段"')}<span class="cal-unit">円</span></label>
          <label class="cal-num"><span class="cal-sublabel">個数</span>${inp('quantity', itemQuantity(i), 'inputmode="numeric" pattern="[0-9]*" enterkeyhint="done" onfocus="this.select()" class="cal-qty"')}</label>
        </div>
      </div>
    </div>
    ${row('購入方法', `<div class="segmented cal-segmented">
      <button type="button" data-method="local" class="${!online ? 'active' : ''}">現地</button>
      <button type="button" data-method="online" class="${online ? 'active' : ''}">通販</button></div>`)}
    ${row(fieldLabel('status'), `<span class="cal-select"><select name="${prefix}-status" aria-label="${fieldLabel('status')}">
      ${statuses.map(s => `<option ${s === i.status ? 'selected' : ''}>${esc(s)}</option>`).join('')}</select></span>`)}
    ${row('終日', `<button type="button" class="cal-switch-btn" data-allday-toggle aria-label="終日">
      <span class="switch ${i.allDay ? 'on' : ''}"></span></button>`)}
    ${online
      ? when('saleStartAt', fieldLabel('saleStartAt'), i.allDay ? 'date' : 'datetime-local', whenVal(i.saleStartAt))
        + when('purchaseAt', fieldLabel('purchaseAt'), 'date', dateVal(i.purchaseAt))
        + when('deliveryAt', fieldLabel('deliveryAt'), 'date', dateVal(i.deliveryAt))
      : when('eventAt', '開始', i.allDay ? 'date' : 'datetime-local', whenVal(i.eventAt))
        + when('eventEndAt', '終了', i.allDay ? 'date' : 'datetime-local', whenVal(i.eventEndAt))}
    ${placeRow}
    ${online ? row('配送時期', inp('deliveryText', i.deliveryText, 'placeholder="2026年12月25日"')) : ''}
    ${ph('shop', i.shop || '', '店名')}
    ${ph('orderNumber', i.orderNumber || '', '注文番号')}
    ${reminderRow}
    ${ph('sourceUrl', i.sourceUrl || '', '商品ページURL', 'inputmode="url"')}
    <div class="cal-row cal-memo"><textarea name="${prefix}-memo" placeholder="メモ" aria-label="メモ">${esc(i.memo)}</textarea></div>
    ${row('画像', `<button type="button" class="secondary cal-btn" data-pick-image>画像を選ぶ</button>
      ${i.image ? '<button type="button" class="secondary danger cal-btn" data-image-delete>削除</button>' : ''}
      <input id="imageUrlInput" placeholder="画像URL" aria-label="画像URL" class="cal-imgurl"
        value="${i.image && !i.image.startsWith('data:') ? esc(i.image) : ''}">
      <button type="button" class="secondary cal-btn" data-image-url-apply>反映</button>`)}
  </div>`;
}
function readForm(i, prefix = 'f') {
  const out = normalizeItem(i);
  for (const f of ITEM_FIELDS) {
    if (!f.form) continue;
    const el = document.querySelector(`[name="${prefix}-${f.key}"]`);
    if (!el) continue; // 購入方法で表示されていない日付項目は既存値を保持する
    const v = el.value;
    if (f.type === 'datetime') out[f.key] = v ? fromLocalInput(v) : '';
    else if (f.type === 'reminder') {
      if (v === 'custom') {
        const num = Math.max(0, Number(document.querySelector(`[name="${prefix}-reminderCustomValue"]`)?.value) || 0);
        const unit = Number(document.querySelector(`[name="${prefix}-reminderCustomUnit"]`)?.value) || 1;
        out[f.key] = num * unit;
      } else out[f.key] = v === '' || v == null ? null : v === 'none' ? -1 : Number(v);
    } else out[f.key] = coerceValue(f, v);
  }
  if (out.eventAt && out.eventEndAt && new Date(out.eventEndAt) < new Date(out.eventAt)) out.eventEndAt = out.eventAt;
  if (pickedImage) out.image = pickedImage;
  out.updatedAt = new Date().toISOString();
  return out;
}

function renderRegister() {
  const draft = state.registerDraft || {};
  const fileHtml = pickedFile
    ? `<div class="picked-file"><span class="picked-file-name">${esc(pickedFile.name)}</span><button type="button" class="picked-file-clear" data-clear-doc aria-label="ファイルを外す">×</button></div>` : '';
  const imagePreviewHtml = pickedImage
    ? `<div class="picked-image" data-theme-src="${esc(pickedImage)}" style="${themeStyle({ image: pickedImage })}"><img draggable="false" decoding="async" src="${pickedImage}" alt=""><button type="button" class="picked-image-clear" data-clear-image aria-label="画像を消す">×</button></div>` : '';
  return `<div class="shell"><div class="form-wrap compact-form">${topbar('登録', true)}
    <div class="field source-box">
      <textarea id="sourceText" placeholder="リンクや文章を貼り付け">${esc(draft.source || '')}</textarea>
      <div class="attach-wrap">
        <div class="attach-menu" data-attach-menu${attachMenuOpen ? '' : ' hidden'}>
          <button type="button" data-pick-image>画像</button>
          <button type="button" data-pick-doc>ファイル</button>
        </div>
        <button type="button" class="attach-plus" data-attach-toggle aria-label="添付" aria-expanded="${attachMenuOpen ? 'true' : 'false'}">＋</button>
      </div></div>
    <div id="pickedPreview">${fileHtml}${imagePreviewHtml}</div>
    <div class="field"><input id="targetName" placeholder=" " aria-label="商品名（任意）" value="${esc(draft.target || '')}">
      <label>商品名（任意）</label></div>
    <button class="primary" data-extract>読み取る</button></div></div>`;
}
function duplicateWarning(idx) {
  return `<div class="warning"><h3>⚠ 確認</h3><p>同じ商品が登録されています</p>
    <div class="button-row">
      <button class="secondary" data-dup-choice="${idx}:update">既存を更新</button>
      <button class="secondary" data-dup-choice="${idx}:separate">別に登録</button>
    </div></div>`;
}
function renderConfirm() {
  const arr = state.candidates || [];
  const errorsHtml = state.errors.length
    ? `<div class="warning"><h3>⚠ 一部読み取れませんでした</h3><ul>${state.errors.map(e => `<li>${esc(e)}</li>`).join('')}</ul></div>` : '';
  if (arr.length !== 1) {
    return `<div class="shell"><div class="form-wrap">${topbar('登録内容', true)}
      <h2>${arr.length}件見つかりました</h2><p class="muted">登録するもの</p>
      ${errorsHtml}
      ${arr.map((i, idx) => {
        const dup = duplicateOf(i, items);
        return `<label class="check-row"><input type="checkbox" data-candidate="${idx}" checked>
          ${i.image ? `<img draggable="false" decoding="async" data-theme-src="${esc(i.image)}" style="${themeStyle(i)}" src="${esc(i.image)}" alt="">` : '<span class="mini">画像なし</span>'}
          <span><h3>${esc(i.name || '名称未入力')}</h3><p>${esc(i.work || '')}　${priceLabel(i)}</p></span></label>
          ${dup ? duplicateWarning(idx) + `<p class="small">${state.duplicateChoices[idx] === 'update' ? '既存を更新します' : state.duplicateChoices[idx] === 'separate' ? '別に登録します' : 'どちらか選択'}</p>` : ''}`;
      }).join('')}
      <button class="primary" data-save-candidates>登録する</button></div></div>`;
  }
  const i = arr[0];
  const dup = state.editing ? null : duplicateOf(i, items);
  return `<div class="shell"><div class="form-wrap">${topbar(state.editing ? '編集' : '登録', true)}
    ${errorsHtml}
    ${dup ? duplicateWarning(0) : ''}
    <form id="itemForm" class="cal-form">${itemForm(i)}</form>
    ${state.errors.length ? `<div class="button-row">
      <button type="button" class="secondary" data-pick-image>画像を編集</button>
      <button type="button" class="secondary" data-back-register>文章を貼り直す</button></div>` : ''}
    <button class="primary" data-save-candidates>${state.editing ? '保存する' : state.errors.length ? 'そのまま登録' : '登録する'}</button>
    </div></div>`;
}
function renderFilter() {
  const group = (label, key, opts) => `<div class="section-title">${label}</div>
    <div class="chips">${opts.map(o => `<button class="chip ${state.filter[key] === o ? 'active' : ''}" data-filter-set="${key}:${esc(o)}">${esc(o)}</button>`).join('')}</div>`;
  return `<div class="shell"><div class="form-wrap">
    ${topbar('フィルター', true, '<button class="text-btn" data-filter-edit>編集</button>')}
    ${group('状態', 'status', ['すべて', ...settings.filters.status])}
    ${group('購入方法', 'method', ['すべて', ...settings.filters.method])}
    ${group('並べ替え', 'sort', ['日付', '登録順', '金額'])}
    <button class="primary" data-back>完了</button></div></div>`;
}

const settingsRow = (label, value, action) =>
  `<button class="settings-row" data-setting="${action}">${label}<span>${esc(value)}</span><span class="chev">›</span></button>`;
function renderSettings() {
  return `<div class="shell"><div class="settings-wrap">${topbar('設定', true)}
    ${settingsRow('アカウント', state.authUser ? state.authUser.email || 'ログイン中' : '未ログイン', 'account')}
    ${settingsRow('Gmail連携', 'Apps Script', 'gmail')}
    ${settingsRow('過去メール', '未到着のみ', 'gmail')}
    ${settingsRow('通知', settings.notification.enabled ? 'オン' : 'オフ', 'notification')}
    ${settingsRow('フィルター編集', '', 'filterEdit')}
    ${settingsRow('AI', geminiModelLabel(), 'ai')}
    ${settingsRow('ゴミ箱', String(items.filter(i => i.deletedAt).length), 'trash')}
    ${settingsRow('データを書き出す', '', 'export')}
    ${settingsRow('データを読み込む', '', 'import')}
    ${state.authUser ? '<button class="settings-row" data-logout>ログアウト</button>' : ''}
    <p class="muted small">同期：${esc(state.syncState)}</p></div></div>${nav(true)}`;
}
function leadInputs(key, label) {
  const v = settings.notification[key];
  return `<div class="field"><label>${label}</label><div class="lead-grid">
    ${[['y', '年'], ['mo', '月'], ['d', '日'], ['h', '時'], ['mi', '分']]
      .map(([k, l]) => `<label>${l}<input type="number" min="0" data-lead="${key}:${k}" value="${v[k] || 0}"></label>`).join('')}
    </div></div>`;
}
function renderNotification() {
  const perm = 'Notification' in window ? Notification.permission : 'unsupported';
  return `<div class="shell"><div class="settings-wrap">${topbar('通知', true)}
    <div class="note"><h3>通知先</h3><p>このスマホ</p></div>
    <button class="settings-row" data-notification-toggle>通知
      <span>${settings.notification.enabled ? 'オン' : 'オフ'}</span>
      <span class="switch ${settings.notification.enabled ? 'on' : ''}"></span></button>
    ${leadInputs('sale', '発売日')}${leadInputs('delivery', '配送予定')}${leadInputs('local', '現地の予定')}
    <div class="field"><label>通知時刻</label>
      <div class="note" style="margin:0"><p>年 / 月 / 日 / 時 / 分<br>通知するタイミング</p></div></div>
    ${perm === 'denied' ? '<div class="warning"><h3>許可されていない場合</h3><p>Android設定から許可してください</p></div>' : ''}
    <button class="primary" data-save-notification>保存する</button></div></div>${nav(true)}`;
}
function renderAI() {
  return `<div class="shell"><div class="settings-wrap">${topbar('AI', true)}
    <div class="field"><label>Gemini APIキー</label>
      <input id="geminiKey" type="password" value="${esc(settings.geminiKey)}" autocomplete="off"></div>
    <div class="field"><label>モデル</label><select id="geminiModel">
      <option value="${GEMINI_LATEST}" ${settings.geminiModelMode === 'auto' ? 'selected' : ''}>${esc(geminiModelLabel().startsWith('最新') ? geminiModelLabel() : '最新（自動）')}</option>
      <option value="" ${!settings.geminiModel ? 'selected' : ''}>未選択</option>
      ${settings.geminiModelMode === 'manual' && settings.geminiModel ? `<option selected>${esc(settings.geminiModel)}</option>` : ''}
      </select></div>
    <button class="secondary" data-load-models>モデルを読み込む</button>
    <button class="primary" data-save-ai>保存する</button>
    <p class="muted small">APIキーはこの端末だけに保存します。</p></div></div>${nav(true)}`;
}
function renderAccount() {
  return `<div class="shell"><div class="settings-wrap">${topbar('アカウント', true)}
    <div class="note"><h3>${state.authUser ? 'ログイン中' : '未ログイン'}</h3>
      <p>${esc(state.authUser?.email || 'Firebase設定後、Googleでログインできます')}</p></div>
    <div class="field"><label>Firebase設定</label>
      <textarea id="firebaseConfig" class="codebox" placeholder='{"apiKey":"...","authDomain":"...","projectId":"...","appId":"...","messagingSenderId":"..."}'>${esc(settings.firebaseConfig)}</textarea></div>
    <div class="field"><label>Web Push証明書キー</label><input id="vapidKey" value="${esc(settings.vapidKey)}"></div>
    <button class="secondary" data-save-firebase>保存する</button>
    <button class="primary" data-login>Googleでログイン</button></div></div>${nav(true)}`;
}
function renderGmail() {
  const pendingHtml = state.pending?.length ? `<div class="section-title">確認</div>${state.pending.map(p => (
    p.type === 'generic-name'
      ? `<div class="warning"><h3>⚠ 確認</h3>
          <p>${esc(p.message || '商品名が特定できません')}（${esc(p.candidate?.name || '商品名不明')}）</p>
          <div class="button-row"><button class="secondary" data-pending="${p.id}:dismiss">閉じる</button></div></div>`
      : `<div class="warning"><h3>⚠ 確認</h3><p>同じ商品が登録されています（${esc(p.candidate?.name || 'この商品')}）</p>
          <div class="button-row">
            <button class="secondary" data-pending="${p.id}:update">既存を更新</button>
            <button class="secondary" data-pending="${p.id}:separate">別に登録</button>
          </div></div>`)).join('')}` : '';
  return `<div class="shell"><div class="settings-wrap">${topbar('Gmail連携', true)}
    <div class="note"><h3>Apps Script</h3><p>5分おきに注文・発送・到着メールを確認します。</p></div>
    <div class="note"><h3>過去メール</h3><p>未到着のみ</p></div>
    <p class="muted">初期設定は、同梱の手順書に沿ってApps Scriptへコードを貼り、許可と鍵の登録を行います。</p>
    ${pendingHtml}</div></div>${nav(true)}`;
}
function renderFilterEdit() {
  const list = (key, label) => `<div class="section-title">${label}</div>
    ${settings.filters[key].map((v, idx) => `<div class="check-row">
      <span class="pill ${autoColor(v)}">${esc(v)}</span><span style="flex:1"></span>
      <button class="text-btn danger" data-filter-delete="${key}:${idx}">削除</button></div>`).join('')}
    <div class="field"><label>追加</label><input id="add-${key}" placeholder="分類名"></div>
    <button class="secondary" data-filter-add="${key}">追加する</button>`;
  return `<div class="shell"><div class="settings-wrap">${topbar('フィルター編集', true)}
    ${list('status', '状態')}${list('method', '購入方法')}
    <button class="primary" data-back>完了</button></div></div>${nav(true)}`;
}
function renderTrash() {
  const arr = items.filter(i => i.deletedAt);
  return `<div class="shell"><div class="settings-wrap">${topbar('ゴミ箱', true)}
    ${arr.length ? arr.map(i => `<div class="check-row">
      ${i.image ? `<img draggable="false" decoding="async" data-theme-src="${esc(i.image)}" style="${themeStyle(i)}" src="${esc(i.image)}" alt="">` : '<span class="mini">画像なし</span>'}
      <span style="flex:1"><h3>${esc(i.name || '名称未入力')}</h3><p>${esc(i.work || '')}</p></span>
      <button class="secondary" data-restore="${i.id}">復元</button></div>`).join('')
      : '<div class="empty">ゴミ箱は空です</div>'}
    </div></div>${nav(true)}`;
}
// v147: 画面が切り替わったら一番上から表示する。一覧を下まで
// スクロールした状態で短い詳細（まとめ詳細など）へ移ると、前の
// スクロール位置が残って詳細の一番下に張り付いていた。同じ画面の
// 再描画（同期・検索・開閉）では位置を変えず、戻る操作では
// その画面で見ていた位置へ戻す。
function screenKey147(st) {
  return [st.view,
    st.view === 'main' ? st.tab : '',
    st.view === 'detail' ? st.detailId : '',
    st.view === 'summaryList' ? JSON.stringify(st.summaryList || '') : '',
    ['linkFolder', 'linkEdit'].includes(st.view) ? st.linkFolder : '',
    st.view === 'linkEdit' ? st.linkEditId : ''].join('|');
}
function scrollOnScreenChange147(prevKey, nextKey, isPop) {
  if (!prevKey || prevKey === nextKey) return 'keep';
  return isPop ? 'restore' : 'top';
}
let lastRenderedScreenKey = '';
const screenScrollMemory = {};
function render() {
  // v160: サーバー最新が届くまでは古い情報を出さない（地の色だけ）。
  if (startupHold160) { const el = $('#app'); if (el) el.innerHTML = ''; return; }
  let html = '';
  if (state.view === 'detail') html = renderDetail();
  else if (state.view === 'summaryList') html = renderSummaryList();
  else if (state.view === 'register') html = renderRegister();
  else if (state.view === 'confirm') html = renderConfirm();
  else if (state.view === 'filter') html = renderFilter();
  else if (state.view === 'settings') html = renderSettings();
  else if (state.view === 'notification') html = renderNotification();
  else if (state.view === 'ai') html = renderAI();
  else if (state.view === 'account') html = renderAccount();
  else if (state.view === 'gmail') html = renderGmail();
  else if (state.view === 'filterEdit') html = renderFilterEdit();
  else if (state.view === 'trash') html = renderTrash();
  else if (state.view === 'linkFolder') html = renderLinkFolder();
  else if (state.view === 'linkEdit') html = renderLinkEdit();
  else html = state.tab === 'goods' ? renderGoods() : state.tab === 'summary' ? renderSummary() : renderHome();
  const nextScreenKey = screenKey147(state);
  const scrollAction = scrollOnScreenChange147(
    lastRenderedScreenKey, nextScreenKey, navApplyingPop);
  if (scrollAction !== 'keep' && lastRenderedScreenKey) {
    screenScrollMemory[lastRenderedScreenKey] = window.scrollY || 0;
  }
  const searchEl = document.activeElement?.id === 'search' ? document.activeElement : null;
  const searchCaret = searchEl ? [searchEl.selectionStart, searchEl.selectionEnd] : null;
  syncHistory();
  $('#app').innerHTML = html;
  bind();
  lastRenderedScreenKey = nextScreenKey;
  if (scrollAction === 'top') {
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
  } else if (scrollAction === 'restore') {
    window.scrollTo({ top: screenScrollMemory[nextScreenKey] || 0,
      left: 0, behavior: 'instant' });
  }
  lastSyncSignature = syncSignature();
  const s = $('#search');
  if (s && searchEl) {
    s.focus({ preventScroll: true });
    const [a, b] = searchCaret || [s.value.length, s.value.length];
    try { s.setSelectionRange(Math.min(a ?? s.value.length, s.value.length), Math.min(b ?? s.value.length, s.value.length)); } catch { /* ignore */ }
  }
}

// ---------- 画像・Gemini手入力抽出 ----------
function compressImage(file) {
  return new Promise((resolve, reject) => {
    const img = new Image(), url = URL.createObjectURL(file);
    img.onload = () => {
      const max = 900, scale = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * scale);
      c.height = Math.round(img.height * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      resolve(c.toDataURL('image/jpeg', 0.82));
    };
    img.onerror = reject;
    img.src = url;
  });
}
function themeFromImage(data) {
  return new Promise(resolve => {
    if (!data) return resolve(DEFAULT_THEME);
    const img = new Image();
    if (!String(data).startsWith('data:')) img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        const c = document.createElement('canvas');
        c.width = c.height = 48;
        const x = c.getContext('2d', { willReadFrequently: true });
        x.drawImage(img, 0, 0, 48, 48);
        resolve(dominantColorFromPixels(x.getImageData(0, 0, 48, 48).data) || DEFAULT_THEME);
      } catch { resolve(DEFAULT_THEME); }
    };
    img.onerror = () => resolve(DEFAULT_THEME);
    img.src = data;
  });
}
// 抽出結果を根拠文面でふるいにかける。貼り付け文がある場合は admitWrite の根拠確認を通し、
// リンクだけの入力（ページ本文は手元にない）は確認画面で本人が見る前提でそのまま出す。
function readFileBase64(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result || '').split(',')[1] || '');
    r.onerror = reject;
    r.readAsDataURL(file);
  });
}
function sanitizeExtracted(candidate, source, knownPlaces) {
  const fullSource = pickedFile?.text ? `${source || ''}\n${pickedFile.text}` : String(source || '');
  const evidenceUrls = fullSource.match(/https?:\/\/\S+/g) || [];
  const evidence = fullSource.replace(/https?:\/\/\S+/g, '').trim();
  const places = knownPlaces || knownPlacesFromItems(items);
  const item = normalizeItem({ ...blankItem(), ...candidate });
  if (evidence.length < 20 || (pickedFile && pickedFile.text == null)) {
    if (isBadImageUrl(item.image)) item.image = '';
    if (isSnsUrl(item.sourceUrl)) item.sourceUrl = '';
    if (isVagueDeliveryText(item.deliveryText)) item.deliveryText = '';
    // v122: リンクだけの入力でも場所の表記ゆれは既存表記に寄せる
    // （確認画面で本人が見る前提。場所が無ければ作らない）
    item.place = resolveKnownPlace(item.place, candidate?.placeKnown, places);
    return item;
  }
  const result = admitWrite(null, {
    ...candidate, evidence, evidenceUrls,
    placeRaw: candidate?.place || '', knownPlaces: places,
  }, 'mail');
  if (result.item) return result.item;
  // 総称・名前なしは確認画面で直してもらう（根拠のない項目は持ち込まない）
  return normalizeItem({ ...blankItem(), name: candidate.name || '', image: pickedImage || '' });
}

// ---------- v105: リンク先の読み取り ----------
// 本質: リンクを貼って商品名を書いたら、リンク先の文章と画像の中から
// その商品に対応する情報だけを抜く。取得はGeminiなしで行い、
// 文章・画像が取れたときだけ1回の呼び出しで全項目を抜く。
const firstUrlInText = text => (String(text || '').match(/https?:\/\/[^\s<>"']+/) || [''])[0].replace(/[)\]、。]+$/, '');
const isBlockedLinkUrl = url => {
  try { return /(^|\.)(instagram\.com|threads\.(net|com))$/i.test(new URL(url).hostname); }
  catch { return true; }
};
const plainSearchUrl = target => 'https://www.google.com/search?q=' + encodeURIComponent(String(target || '').trim()) + '&hl=ja';
function xImagesFromTweet(t) {
  const out = [];
  const pools = [t?.media?.photos, t?.media?.all, t?.media_extended, t?.mediaDetails,
    t?.extended_entities?.media, t?.entities?.media, t?.mediaURLs];
  for (const pool of pools) {
    if (!Array.isArray(pool)) continue;
    for (const m of pool) {
      const u = typeof m === 'string' ? m
        : (m?.url || m?.media_url_https || m?.media_url || m?.thumbnail_url || m?.preview_image_url || '');
      if (u && !/\.mp4($|\?)/.test(u) && !out.includes(u)) out.push(u);
    }
  }
  const card = t?.card?.image?.url || t?.card?.image || '';
  if (card && !out.includes(card)) out.push(card);
  return out;
}
function xContentFromApi(json, url) {
  const t = json?.tweet || json;
  if (!t || typeof t !== 'object') return null;
  // v119: 引用投稿の文章・画像もリンク先の情報として含める
  const quoted = t.quote || t.qrt || t.quoted_tweet || null;
  const altOf = u => {
    const pools = [t.media_extended, quoted?.media_extended];
    for (const pool of pools) {
      if (!Array.isArray(pool)) continue;
      const m = pool.find(x => (x?.url || x?.thumbnail_url) === u);
      if (m?.altText || m?.alt_text) return String(m.altText || m.alt_text);
    }
    return '';
  };
  const text = [t.text || t.full_text || '', quoted?.text || quoted?.full_text || '']
    .map(x => String(x).trim()).filter(Boolean).join('\n');
  const urls = [...xImagesFromTweet(t), ...(quoted ? xImagesFromTweet(quoted) : [])];
  const images = [...new Set(urls)].map(u => ({ url: u, alt: altOf(u) }));
  if (!text && !images.length) return null;
  return { url, kind: 'x', title: text.slice(0, 120), text, images };
}
const decodeHtmlEntities = s => String(s || '')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&nbsp;/g, ' ')
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
function metaContentFromHtml(html, key) {
  const re = new RegExp(`<meta[^>]+(?:property|name)=["']${key.replace(':', '\\:')}["'][^>]*>`, 'i');
  const tag = String(html || '').match(re)?.[0] || '';
  return decodeHtmlEntities(tag.match(/content=["']([^"']*)["']/i)?.[1] || '');
}
function pageContentFromHtml(html, url, targetsInput) {
  const source = String(html || '');
  const targets = (Array.isArray(targetsInput) ? targetsInput : splitTargets(targetsInput || ''))
    .map(t => String(t || '').trim()).filter(Boolean);
  const title = metaContentFromHtml(source, 'og:title')
    || decodeHtmlEntities(source.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] || '').trim();
  const description = metaContentFromHtml(source, 'og:description')
    || metaContentFromHtml(source, 'description');
  const body = decodeHtmlEntities(source
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ').trim();
  // v124: 商品が大量にあるページでは、材料を先頭で切ると指定商品が
  // 文章にも画像一覧にも入らない。指定商品の出現箇所の前後を材料にし、
  // 画像は指定商品の近くにあるものを優先する（altが無い画像も候補にする）。
  const candidates = [];
  const addCandidate = (raw, alt, pos, mainLike, tagMainLike) => {
    if (!raw) return;
    let u = decodeHtmlEntities(raw);
    try { u = new URL(u, url).href; } catch { return; }
    if (isBlockedLinkUrl(u) || isBadImageUrl(u)) return;
    if (candidates.some(i => i.url === u)) return;
    candidates.push({ url: u, alt: decodeHtmlEntities(alt || ''), pos, mainLike: !!mainLike, tagMainLike: !!tagMainLike });
  };
  addCandidate(metaContentFromHtml(source, 'og:image'), metaContentFromHtml(source, 'og:image:alt'), -2, true);
  addCandidate(metaContentFromHtml(source, 'twitter:image'), '', -1, true);
  for (const m of source.matchAll(/<img[^>]+>/gi)) {
    const tag = m[0];
    if (/(related|recommend|carousel|おすすめ|関連)/i.test(tag)) continue;
    const srcset = tag.match(/\b(?:data-srcset|srcset)=["']([^"']+)["']/i)?.[1] || '';
    const srcsetFirst = srcset.split(',').map(x => x.trim().split(/\s+/)[0]).filter(Boolean).pop() || '';
    const src = tag.match(/\bsrc=["']([^"']+)["']/i)?.[1]
      || tag.match(/\bdata-src=["']([^"']+)["']/i)?.[1]
      || tag.match(/\bdata-original=["']([^"']+)["']/i)?.[1]
      || tag.match(/\bdata-lazy-src=["']([^"']+)["']/i)?.[1]
      || srcsetFirst || '';
    const alt = tag.match(/\balt=["']([^"']*)["']/i)?.[1] || '';
    addCandidate(src, alt, m.index,
      /(main|product|cover|item)/i.test(tag) || /(_main|\/main[._/-])/i.test(src),
      /(main|product|cover|item)/i.test(tag));
  }
  const targetPositions = [];
  for (const t of targets) {
    let i = source.indexOf(t);
    while (i >= 0 && targetPositions.length < 20) {
      targetPositions.push(i);
      i = source.indexOf(t, i + t.length);
    }
  }
  let images;
  if (targets.length && targetPositions.length) {
    const score = c => {
      if (c.pos < 0) {
        // 多商品ページのog画像はイベント全体の絵が多い。指定商品名が
        // altに無いものは後回しにする。
        return targets.some(t => c.alt.includes(t)) ? -100000 : 900000;
      }
      let best = Infinity;
      for (const tp of targetPositions) {
        // 商品画像は名前・値段の直前に並ぶことが多い。名前より後ろの
        // 画像は次の商品の可能性が高いので重く見る。
        const d = c.pos <= tp ? tp - c.pos : (c.pos - tp) + 60000;
        if (d < best) best = d;
      }
      if (c.mainLike) best -= 20000;
      if (targets.some(t => c.alt.includes(t))) best -= 20000;
      return best;
    };
    images = candidates.slice().sort((a, b) => score(a) - score(b)).slice(0, 8)
      .sort((a, b) => a.pos - b.pos)
      .map(({ url: u, alt }) => ({ url: u, alt }));
  } else {
    // v124: 対応する部分が見つからなければ絞り込まず、今までどおり
    // og画像・twitter画像と、altがある／主画像らしい印のある画像を
    // 出現順に渡す（今できている読み取りを壊さない）。
    images = candidates
      .filter(c => c.pos < 0 || c.alt.trim() || c.tagMainLike)
      .sort((a, b) => a.pos - b.pos)
      .slice(0, 8).map(({ url: u, alt }) => ({ url: u, alt }));
  }
  let textBody = body;
  if (body.length > 16000) {
    const windows = [];
    for (const t of targets) {
      let i = body.indexOf(t);
      while (i >= 0 && windows.length < 12) {
        windows.push(body.slice(Math.max(0, i - 1200), i + t.length + 1800));
        i = body.indexOf(t, i + t.length);
      }
    }
    if (windows.length) {
      // 対応する部分が見つかったときだけ絞り込む。冒頭（題名・概要）と
      // 末尾（イベント概要・会場・日程）も残す。
      textBody = [body.slice(0, 1500), ...windows, body.slice(-1500)]
        .filter(Boolean).join(' … ').slice(0, 16000);
    }
    // 見つからなければ絞り込まず、今までどおり全体を渡す（上限は従来どおり）。
  }
  const text = [title, description, textBody].filter(Boolean).join('\n').slice(0, 16000);
  if (!text && !images.length) return null;
  return { url, kind: 'page', title, text, images };
}
const fetchWithTimeout = (url, opts = {}, ms = 15000) => {
  const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), ms) : null;
  return fetch(url, { ...opts, ...(ctl ? { signal: ctl.signal } : {}) })
    .finally(() => { if (timer) clearTimeout(timer); });
};
async function fetchXContent(url) {
  const parts = xStatusParts(url);
  if (!parts) return null;
  const paths = [`/status/${parts.id}`];
  if (parts.user) paths.push(`/${encodeURIComponent(parts.user)}/status/${parts.id}`);
  for (const base of ['https://api.fxtwitter.com', 'https://api.vxtwitter.com']) {
    for (const path of paths) {
      try {
        const r = await fetchWithTimeout(base + path, {}, 12000);
        if (!r.ok) continue;
        const content = xContentFromApi(await r.json(), url);
        if (content?.images.length) return content;
        if (content && !fetchXContent._textOnly) fetchXContent._textOnly = content;
      } catch { /* 次の経路へ */ }
    }
  }
  const textOnly = fetchXContent._textOnly; fetchXContent._textOnly = null;
  if (textOnly) return textOnly;
  try {
    const r = await fetchWithTimeout('https://publish.twitter.com/oembed?url=' + encodeURIComponent(url), {}, 12000);
    if (r.ok) {
      const j = await r.json();
      const text = decodeHtmlEntities(String(j.html || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
      if (text) return { url, kind: 'x', title: text.slice(0, 120), text, images: [] };
    }
  } catch { /* 取れない場合は検索経路へ */ }
  return null;
}
// v125: 取得成否の理由を返す（失敗しても黙って空欄にしない）。
async function fetchLinkContent(url, targets) {
  if (!url || isBlockedLinkUrl(url)) return { content: null, reason: '読み取り対象外のリンク' };
  if (xStatusParts(url)) {
    const content = await fetchXContent(url);
    return { content, reason: content ? '' : 'X投稿を取得できませんでした' };
  }
  try {
    const r = await fetchWithTimeout(url, { mode: 'cors' }, 15000);
    if (!r.ok) return { content: null, reason: `リンク先を直接取得できませんでした（HTTP ${r.status}）` };
    const content = pageContentFromHtml(await r.text(), url, targets);
    return { content, reason: content ? '' : 'リンク先から文章・画像を取り出せませんでした' };
  } catch (e) {
    return { content: null, reason: `リンク先を直接取得できませんでした（${e?.name === 'AbortError' ? '時間切れ' : 'CORS等の取得エラー'}）` };
  }
}
// v125: AIの返答が説明文付き・コードフェンス付きでもJSON部分を取り出す。
// ツール併用時はJSON指定が効かず説明文付きで返ることがあり、従来は
// 解釈できず黙って空欄になっていた。
function parseExtractedJson(text) {
  const raw = String(text || '').trim();
  if (!raw) return { items: [], errors: [], parseFailed: true };
  const tries = [raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '')];
  const a = raw.indexOf('{'), b = raw.lastIndexOf('}');
  if (a >= 0 && b > a) tries.push(raw.slice(a, b + 1));
  const a2 = raw.indexOf('['), b2 = raw.lastIndexOf(']');
  if (a2 >= 0 && b2 > a2) tries.push(raw.slice(a2, b2 + 1));
  for (const t of tries) {
    for (const cand of [t, t.replace(/,\s*([}\]])/g, '$1')]) {
      try {
        const v = JSON.parse(cand);
        if (Array.isArray(v)) return { items: v, errors: [] };
        if (v && Array.isArray(v.items)) return { items: v.items, errors: v.errors || [] };
        if (v && (v.name || v.price != null)) return { items: [v], errors: [] };
      } catch { /* 次の候補へ */ }
    }
  }
  return { items: [], errors: ['読み取り結果を解釈できませんでした'], parseFailed: true };
}
async function imageInlinePart(url) {
  try {
    const r = await fetchWithTimeout(url, { mode: 'cors' }, 20000);
    if (!r.ok) return null;
    const buf = await r.arrayBuffer();
    if (!buf.byteLength || buf.byteLength > 4 * 1024 * 1024) return null;
    const bytes = new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    const mimeType = r.headers.get('content-type')?.split(';')[0]
      || (/\.png($|\?)/i.test(url) ? 'image/png' : /\.webp($|\?)/i.test(url) ? 'image/webp' : 'image/jpeg');
    if (!/^image\//.test(mimeType)) return null;
    return { inlineData: { mimeType, data: btoa(bin) } };
  } catch { return null; }
}
// v119: 商品名を「、」等で区切って複数書いたら、それぞれを対象にする。
// 商品名の中に含まれる「・」では割らない。
function splitTargets(target) {
  const parts = String(target || '').split(/[、,，\n]+/).map(x => x.trim()).filter(Boolean);
  return [...new Set(parts)];
}
// v119: 抽出結果を対象ごとに割り当てる。対象が1件で結果も1件なら、
// 画像内の表記が本人の商品名と多少違ってもその商品として受ける
// （名前は本人の指定どおりにそろえる）。複数対象では名前の対応を優先し、
// 件数が一致すれば順番でも割り当てる。対応しない結果は混ぜない。
function mapExtractedToTargets(rawItems, targets) {
  const items = (Array.isArray(rawItems) ? rawItems : []).filter(Boolean);
  if (!targets.length) return items.map(x => ({ target: '', raw: x }));
  const used = new Set();
  const out = targets.map((target, pos) => {
    let idx = items.findIndex((x, i) => !used.has(i) && selectExtractedForTarget([x], target).length);
    if (idx < 0 && targets.length === 1 && items.length === 1) idx = 0;
    if (idx < 0 && items.length === targets.length) {
      if (!used.has(pos)) idx = pos;
    }
    if (idx >= 0) used.add(idx);
    return { target, raw: idx >= 0 ? items[idx] : null };
  });
  return out;
}
// 指定商品に対応する候補だけを残す。複数商品が混ざっても指定以外は登録しない。
function selectExtractedForTarget(rawItems, target) {
  const items = Array.isArray(rawItems) ? rawItems.filter(Boolean) : [];
  if (!target) return items;
  const matched = items.filter(x => {
    const name = String(x?.name || '').trim();
    return name && (nameCompatible({ name: target }, { name })
      || normNameKey(name).includes(normNameKey(target))
      || normNameKey(target).includes(normNameKey(name)));
  });
  return matched.length ? matched.slice(0, 1) : [];
}
const digitsIn = s => String(s || '').normalize('NFKC').replace(/[^0-9]/g, '');
// v124: 取得できた文章に「指定商品名 … 単品 ￥700」のように値段が
// すぐ後ろに書かれている場合は、AIの読み取りが空でもその値段を入れる。
// 商品名から離れた値段や、別の商品の値段は拾わない。
function deterministicPriceFromText(text, target) {
  const body = String(text || '').normalize('NFKC');
  const name = String(target || '').normalize('NFKC').trim();
  if (!body || !name) return null;
  let i = body.indexOf(name);
  while (i >= 0) {
    const window = body.slice(i + name.length, i + name.length + 120);
    const single = window.match(/単品\s*[￥¥]?\s*([0-9][0-9,]*)\s*(?:円)?/);
    const m = single || window.match(/[￥¥]\s*([0-9][0-9,]*)|([0-9][0-9,]*)\s*円/);
    const value = m ? Number(String(m[1] || m[2] || '').replace(/,/g, '')) : 0;
    if (value > 0) {
      return { price: value, evidence: body.slice(i, i + name.length + 120).trim() };
    }
    i = body.indexOf(name, i + name.length);
  }
  return null;
}
// リンク先から抜いた候補のふるい。値段・日付は文章か画像の転記根拠にあるものだけ。
// 画像はリンク先に実在し、ロゴ・別商品でないものだけ。確認画面で本人が見る前提。
function sanitizeLinkExtracted(candidate, content, target, knownPlaces, diag) {
  const item = normalizeItem({ ...blankItem(), ...candidate });
  const evidence = [content?.text || '', candidate?.evidence || '', candidate?.imageEvidence || ''].join('\n');
  if (target) item.name = candidate?.name && selectExtractedForTarget([candidate], target).length
    ? candidate.name : target;
  if (!(Number(item.price) > 0) || !digitsIn(evidence).includes(String(Math.trunc(Number(item.price))))) {
    if (Number(item.price) > 0 && diag) {
      diag.push(`${target || item.name}: 値段${Math.trunc(Number(item.price))}円は根拠文面に無かったため入れませんでした`);
    }
    item.price = null;
  }
  // v124: AIが値段を返さなくても、取得した文章に指定商品名のすぐ後ろへ
  // 値段が書かれていれば入れる（根拠はその文面）。
  let deterministicEvidence = '';
  if (!(Number(item.price) > 0) && target && content?.text) {
    const found = deterministicPriceFromText(content.text, target);
    if (found) { item.price = found.price; deterministicEvidence = found.evidence; }
  }
  for (const key of ['saleStartAt', 'purchaseAt', 'deliveryAt', 'eventAt', 'eventEndAt']) {
    if (!item[key]) continue;
    const p = jstParts(item[key]);
    const forms = [`${p.y}年${p.mo}月${p.d}日`, `${p.mo}月${p.d}日`, `${p.mo}/${p.d}`,
      `${p.y}-${String(p.mo).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`];
    if (!forms.some(f => evidence.normalize('NFKC').includes(f))) { item[key] = ''; continue; }
    // v106: 日付だけ根拠にあり時刻の根拠が無ければ、00:00等の時刻を付けない。
    const timeForms = [`${p.h}:${String(p.mi).padStart(2, '0')}`,
      `${p.h}時${p.mi ? `${p.mi}分` : ''}`];
    if ((p.h || p.mi) && !timeForms.some(f => evidence.normalize('NFKC').includes(f))) {
      item[key] = jstToISO(p.y, p.mo, p.d);
      if (key === 'eventAt' || key === 'saleStartAt') item.allDay = true;
    } else if (!p.h && !p.mi && (key === 'eventAt' || key === 'saleStartAt')) {
      item.allDay = true;
    }
  }
  if (isVagueDeliveryText(item.deliveryText)) item.deliveryText = '';
  const fetchedImages = (content?.images || []).map(i => i.url);
  const chosen = candidate?.imageUrl || candidate?.image || '';
  const urlPath = u => { try { const x = new URL(u); return x.origin + x.pathname; } catch { return String(u || ''); } };
  const byIndex = Number.isInteger(candidate?.imageIndex) && candidate.imageIndex >= 1
    ? fetchedImages[candidate.imageIndex - 1] : '';
  const matched = fetchedImages.find(u => u === chosen || urlPath(u) === urlPath(chosen)) || byIndex;
  // v106: AIが画像URLを返さなくても、リンク先の画像が1枚だけなら指定商品の
  // 画像として採用する。複数枚でも、画像転記根拠に商品名・値段があるときは
  // 先頭（お品書き等）を採用する。ロゴ・別商品と分かるものは入れない。
  const evidenceMentionsTarget = !!target && normNameKey(evidence).includes(normNameKey(target));
  const fallback = fetchedImages.length === 1 ? fetchedImages[0]
    : (fetchedImages.length && (evidenceMentionsTarget || candidate?.imageEvidence)
      ? fetchedImages[0] : '');
  // v124: urlContext・検索でAIが返した画像URLは、根拠文面に指定商品が
  // 出てくる場合だけ受ける（実在確認できないURLの誤採用を防ぐ）。
  const pseudoKind = content?.kind === 'link' || content?.kind === 'search';
  // v125: リンク自体を読んだ場合、候補の名前が指定商品と対応し、画像URLが
  // リンク先と同一ドメインなら、根拠文面に商品名が無くても受ける
  // （確認画面で本人が見る前提。別ドメイン・別商品は従来どおり弾く）。
  const sameOriginImage = content?.kind === 'link' && chosen && content?.url
    && urlPath(chosen).split('/').slice(0, 3).join('/') === urlPath(content.url).split('/').slice(0, 3).join('/')
    && (!target || selectExtractedForTarget([candidate], target).length > 0);
  const adopted = pseudoKind && !(evidenceMentionsTarget || candidate?.imageEvidence || sameOriginImage)
    ? '' : (matched || fallback);
  if (pseudoKind && chosen && !adopted && diag) {
    diag.push(`${target || item.name}: 画像は根拠文面に指定商品が無かったため入れませんでした`);
  }
  item.image = pickedImage || (adopted && !isBadImageUrl(adopted) ? adopted : '');
  item.sourceUrl = content && !isSnsUrl(content.url) ? content.url : '';
  if (item.work && normNameKey(item.work) === normNameKey(item.name)) item.work = '';
  // v122: 場所・イベント名の表記ゆれは既存表記に寄せる。
  // 材料に場所が無ければ空欄のまま（一覧から作らない）。
  item.place = resolveKnownPlace(item.place, candidate?.placeKnown,
    knownPlaces || knownPlacesFromItems(items));
  const now = new Date().toISOString();
  item.provenance = { ...normalizeProvenance(item.provenance) };
  for (const key of ['name', 'price', 'image', 'saleStartAt', 'eventAt', 'place']) {
    if (item[key] != null && item[key] !== '') {
      item.provenance[key] = {
        source: 'link', evidence: String((key === 'price' && deterministicEvidence) || candidate?.evidence || candidate?.imageEvidence || content?.title || item.name || '').slice(0, 300),
        origin: String(content?.url || '').slice(0, 300), at: now,
        ...(key === 'image' ? { imageMain: true, imageLabel: String(item.name || target || '').slice(0, 300) } : {}),
      };
    }
  }
  return item;
}

async function geminiExtract(source, target) {
  const errors = [];
  const targets = splitTargets(target);
  const linkUrl = firstUrlInText(source);
  // v105: まずリンク先の文章と画像をGeminiなしで取得する
  const diag = [];
  const fetched = linkUrl ? await fetchLinkContent(linkUrl, targets) : { content: null, reason: '' };
  const content = fetched.content;
  if (linkUrl && !isBlockedLinkUrl(linkUrl)) {
    diag.push(content
      ? `リンク先を直接取得できました（文章${content.text.length}文字・画像${content.images.length}枚）`
      : fetched.reason);
    if (content && targets.length && !targets.some(t => content.text.includes(t))) {
      diag.push('取得した文章に指定商品名がありませんでした');
    }
  }
  if (linkUrl && isBlockedLinkUrl(linkUrl)) errors.push('このリンクは読み取り対象外です');
  const blankFor = t => content
    ? sanitizeLinkExtracted({ name: t || content.title }, content, t)
    : normalizeItem({ ...blankItem(), name: t || '', image: pickedImage });
  if (!settings.geminiKey || !effectiveGeminiModel()) {
    errors.push('AIが未設定です');
    return { items: (targets.length ? targets : ['']).map(blankFor), errors };
  }
  await refreshGeminiModel();
  const call = async b => {
    const r = await fetchWithTimeout(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(effectiveGeminiModel())}:generateContent`,
      { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': settings.geminiKey }, body: JSON.stringify(b) },
      90000);
    if (!r.ok) {
      const text = await r.text().catch(() => '');
      let msg = text.slice(0, 200);
      try { msg = JSON.parse(text)?.error?.message || msg; } catch { /* そのまま */ }
      throw new Error(`HTTP ${r.status}: ${String(msg).slice(0, 200)}`);
    }
    return r.json();
  };
  const parseJson = (json, label) => {
    const cand = json?.candidates?.[0];
    const text = cand?.content?.parts?.map(p => p.text || '').join('') || '';
    const parsed = parseExtractedJson(text);
    const statuses = (cand?.urlContextMetadata?.urlMetadata || [])
      .map(m => m?.urlRetrievalStatus).filter(Boolean);
    if (statuses.length) diag.push(`${label}: リンク先の取得状態 ${statuses.join(' / ')}`);
    if (json?.promptFeedback?.blockReason) diag.push(`${label}: 返答が止められました（${json.promptFeedback.blockReason}）`);
    if (parsed.parseFailed) {
      diag.push(`${label}: 返答をJSONとして読めませんでした${cand?.finishReason ? `（${cand.finishReason}）` : ''}${text ? `「${text.slice(0, 80)}…」` : '（返答が空）'}`);
    } else if (!parsed.items.length) {
      diag.push(`${label}: 返答は読めましたが商品が0件でした`);
    }
    return parsed;
  };
  // 呼び出しエラー・解釈失敗を理由付きで残し、JSON指定なしで1回だけ再試行する。
  const callExtract = async (body, label) => {
    try {
      const parsed = parseJson(await call(body), label);
      if (!parsed.parseFailed) return parsed;
    } catch (e) {
      diag.push(`${label}: 呼び出しエラー（${String(e?.message || e).slice(0, 200)}）`);
    }
    if (!body.generationConfig) return null;
    const retry = { ...body };
    delete retry.generationConfig;
    try {
      const parsed = parseJson(await call(retry), label);
      return parsed.parseFailed ? null : parsed;
    } catch (e) {
      diag.push(`${label}: 再試行もエラー（${String(e?.message || e).slice(0, 200)}）`);
      return null;
    }
  };
  const rules = `規則:
- 場所・イベント名の統一: placeには材料にある表記をそのまま入れる。placeKnownには、既存の場所・イベント一覧の中で同じ場所・同じイベントを指すものがあれば、その表記を一覧からそのまま写す。無ければ空欄。一覧に無い表記をplaceKnownに作らない。材料に場所・イベントの明記が無ければplaceもplaceKnownも空欄にする（一覧から推測しない）。略称と正式名、イベント名と会場名、表記ゆれのように同じものを指す場合は同じとしてよいが、別の場所・別のイベント・別の回（回数や番号が違うもの）は寄せない。一覧で複数当てはまる場合は上の方を選ぶ。
- 商品名指定は本人が付けた名前で、材料（文章・画像）の中の表記と多少違ってもよい。表記が完全一致しないことだけを理由に「無い」としない。指定商品に対応する商品が材料にあれば、その情報だけを抜き、nameは指定どおりに返す。
- 商品名指定が複数ある場合は、指定ごとに1件ずつ、指定の順番で返す。材料に複数商品があっても、指定以外の商品の情報を混ぜない。対応する商品が本当に見つからない指定だけ、その件の項目を空欄にする（他の指定は通常どおり抜く）。
- リンク先の情報すべてが材料。文章だけでなく添付画像（お品書き等）の中の文字も読み、指定商品の値段・内容・日付を抜く。画像から読んだ値は、そのまま転記した文面をimageEvidenceに入れる。文章から読んだ値は根拠文面をevidenceに入れる。
- 分からない項目は空欄。材料に明記されていない値は作らない。日付は項目名（発売日・開催日・お届け予定など）と結び付いて書かれている場合だけ。締切・終了・期限・発送予定の日付を別の項目に入れない。
- 販売開始は発売日と同じ扱いでsaleStartAtに入れる。現地販売・イベント頒布はmethodをlocal、開催日をeventAtに入れる。期間表記は開始側だけ。
- deliveryAt/deliveryTextには、お届け予定・到着予定として具体的な届く日が書かれている場合だけ入れる。曖昧な時期（上旬・中旬・下旬・月中・月末・年内・年月だけ）は空欄にする。
- 日付だけ書かれていて時刻がない場合は、時刻を付けずYYYY-MM-DDで返す。
- 商品名指定が無い場合は、材料にある商品ごとにitemsを分ける。合同誌・複数作品をまとめたものはworkを「合同誌」、創作は「創作」とする。
- 値段は円の数値（1個あたり）。個数はquantity、店名・サークル名はshop、場所はplace。
- imageUrlとimageIndex（画像一覧の番号、1始まり）は、リンク先の画像一覧の中から指定商品に対応するものだけを返す。指定商品が写っている画像・指定商品が載っているお品書き画像は対応する画像として返す。ロゴ・別商品だけの画像は入れない。対応する画像が無ければ空欄。`;
  const format = `形式: {"items":[{"name":"","work":"","price":null,"quantity":1,"shop":"","method":"online|local","status":"予定|配送待ち|購入済|到着済","eventAt":"","place":"","placeKnown":"","saleStartAt":"","purchaseAt":"","deliveryAt":"","deliveryText":"","memo":"","sourceUrl":"","orderNumber":"","imageUrl":"","imageIndex":null,"evidence":"","imageEvidence":""}],"errors":[]}`;
  const targetLine = targets.length
    ? `商品名指定（${targets.length}件）: ${targets.map((t, n) => `${n + 1}. ${t}`).join(' / ')}`
    : '商品名指定: なし';
  // v122: 既に登録されてる場所・イベント名の一覧を読み取りに一緒に渡す
  const knownPlaces = knownPlacesFromItems(items);

  // v124: リンク先を直接取得できない場合（CORS等）や、取得できても
  // 値段・画像が抜けなかった場合は、リンク自体をurlContextで開いて
  // 文章と画像から抜く。商品名だけの検索へ直行しない（一般的な商品名では
  // 対象を特定できず、リンク先にある情報が全部落ちるため）。
  const urlContextExtract = async (onlyTargets) => {
    const list = (onlyTargets && onlyTargets.length ? onlyTargets : targets);
    const line = list.length
      ? `商品名指定（${list.length}件）: ${list.map((t, n) => `${n + 1}. ${t}`).join(' / ')}`
      : '商品名指定: なし';
    const prompt = `Goods Logの登録用に、次のリンク先を開いて、文章と画像の両方からグッズを抽出してください。JSONだけを返してください。
${format}
${rules}
- リンク先のページ・投稿の中にある商品が大量でも、指定商品に対応するものだけを抜く。指定商品の名前・値段・画像がページの後半にあっても探す。
- imageUrlには、リンク先の中で指定商品に対応する画像の実際のURLを入れる（お品書き画像・商品画像）。ロゴ・別商品だけの画像は入れない。対応する画像のURLが分からなければ空欄。
- 値段・日付は、リンク先の文章か画像の中で指定商品と結び付いて書かれているものだけを入れ、その文面をevidence（画像ならimageEvidence）に転記する。
${line}
${knownPlacesPromptLine(knownPlaces)}
リンク: ${linkUrl}
入力文:
${source}`;
    const body = {
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json' },
      tools: [{ urlContext: {} }],
    };
    // ツール併用でJSON指定が受け付けられない・説明文付きで返る場合は
    // 指定なしで再試行する（理由はdiagに残る）。
    return callExtract(body, 'リンク自体の読み取り');
  };

  // --- 1回目: リンク先の文章＋画像すべて（取れた分）で抜く ---
  let parsed = { items: [], errors: [] };
  let parsedViaUrlContext = false;
  let inlineFailed = false;
  if (content || !linkUrl) {
    const fileNote = pickedFile
      ? `\n添付ファイル: ${pickedFile.name}（ファイル内の文字から商品名・値段・個数・店名・注文番号・日付・URL等を抽出してください。記載がない項目は空欄にし、ファイル内リンク先へのアクセスや推測はしない）`
      : '';
    const material = content
      ? `リンク先（${content.url}）の文章:
${content.text}
リンク先の画像（添付画像と同順、番号付き）:
${content.images.map((i, n) => `${n + 1}. ${i.url}${i.alt ? ` （${i.alt}）` : ''}`).join(' / ') || 'なし'}${fileNote}`
      : `入力:
${source}${fileNote}`;
    const prompt = `Goods Logの登録用に、材料からグッズを抽出してください。JSONだけを返してください。
${format}
${rules}
${targetLine}
${knownPlacesPromptLine(knownPlaces)}
修正履歴: ${JSON.stringify(settings.corrections.slice(-20))}
材料:
${material}
入力文:
${source}`;
    const parts = [{ text: prompt }];
    if (pickedImage) {
      const [meta, data] = pickedImage.split(',');
      parts.push({ inlineData: { mimeType: meta.match(/:(.*?);/)[1], data } });
    }
    if (pickedFile) {
      if (pickedFile.text != null) {
        parts.push({ text: `添付ファイル（${pickedFile.name}）の内容:\n${pickedFile.text.slice(0, 30000)}` });
      } else if (pickedFile.data) {
        parts.push({ inlineData: { mimeType: pickedFile.mimeType || 'application/pdf', data: pickedFile.data } });
      }
    }
    // v119: リンク先の画像は最大8枚まで、番号ラベル付きで全部渡す。
    // v124: 取得できなかった画像がある場合にツール併用で呼び出し全体を
    // 失敗させない。抜けなかった項目は後段でリンク自体を読み直して補う。
    if (content?.images.length) {
      const inline = await Promise.all(content.images.slice(0, 8).map(i => imageInlinePart(i.url)));
      let inlineOk = 0;
      inline.forEach((part, n) => {
        if (part) { parts.push({ text: `画像${n + 1}:` }, part); inlineOk++; }
        else inlineFailed = true;
      });
      if (inlineFailed) diag.push(`リンク先の画像${inline.length}枚中${inline.length - inlineOk}枚を取得できませんでした`);
    }
    const body = { contents: [{ parts }], generationConfig: { responseMimeType: 'application/json' } };
    parsed = (await callExtract(body, 'リンク先の文章・画像の読み取り')) || parsed;
  } else if (linkUrl && !isBlockedLinkUrl(linkUrl)) {
    // v124: 直接取得できなかったリンクは、リンク自体を開いて読む。
    const viaUrl = await urlContextExtract();
    if (viaUrl?.items?.length) { parsed = viaUrl; parsedViaUrlContext = true; }
  }

  const buildItems = rawItems => mapExtractedToTargets(rawItems, targets).map(({ target: t, raw }) => {
    if (!raw) return blankFor(t);
    const candidate = { ...raw, name: t || raw.name || '', themeColor: DEFAULT_THEME };
    const item = content
      ? sanitizeLinkExtracted(candidate, content, t, knownPlaces, diag)
      : parsedViaUrlContext
        ? sanitizeLinkExtracted(candidate, {
            url: linkUrl, kind: 'link', title: t || '',
            text: [raw.evidence || '', raw.imageEvidence || ''].join('\n'),
            images: raw.imageUrl ? [{ url: raw.imageUrl, alt: t || '' }] : [],
          }, t, knownPlaces, diag)
        : sanitizeExtracted({ ...candidate, image: pickedImage || raw.imageUrl || raw.image || '' }, source, knownPlaces);
    if (pickedImage && targets.length <= 1) item.image = pickedImage;
    // v122: 同じ読み取りの中で先に決まった場所表記へ後続も寄せる
    const label = placeLabel(item.place).trim();
    if (label && !knownPlaces.includes(label)) knownPlaces.push(label);
    return item;
  });
  let arr = buildItems(parsed.items || []);

  // 後段の結果で空欄だけを埋める（先に取れた項目は守る）。
  // 値段・日付・画像は根拠文面でふるいにかける。
  const fillFromParsed = (rawItems, lackingList, sourceLabel) => {
    if (!rawItems?.length) return 0;
    const mapped = mapExtractedToTargets(rawItems, lackingList.map(x => x.target));
    let filled = 0;
    mapped.forEach(({ target: t, raw }) => {
      if (!raw) return;
      const idx = targets.indexOf(t);
      if (idx < 0) return;
      const pseudo = {
        url: sourceLabel === 'link' ? linkUrl : (raw.sourceUrl || ''),
        kind: sourceLabel, title: t,
        text: [raw.evidence || '', raw.imageEvidence || ''].join('\n'),
        images: raw.imageUrl ? [{ url: raw.imageUrl, alt: t }] : [],
      };
      const found = sanitizeLinkExtracted({ ...raw, name: t, themeColor: DEFAULT_THEME }, pseudo, t, knownPlaces, diag);
      const cur = arr[idx];
      for (const k of ['work', 'price', 'shop', 'place', 'saleStartAt', 'eventAt', 'eventEndAt',
        'deliveryAt', 'deliveryText', 'memo', 'sourceUrl', 'image']) {
        if ((cur[k] == null || cur[k] === '') && found[k] != null && found[k] !== '') {
          cur[k] = found[k];
          if (found.provenance?.[k]) cur.provenance[k] = { ...found.provenance[k], source: sourceLabel };
          filled++;
        }
      }
      if (cur.eventAt && !cur.allDay && found.allDay) cur.allDay = true;
      const label = placeLabel(cur.place).trim();
      if (label && !knownPlaces.includes(label)) knownPlaces.push(label);
    });
    return filled;
  };
  const lackingOf = () => arr.map((item, n) => ({ item, target: targets[n] || '' }))
    .filter(({ item, target: t }) => t && (!(Number(item.price) > 0) || !item.image));

  // --- 2回目: 値段・画像が抜けなかった指定は、リンク自体を読み直す ---
  // 取得できても画像が渡せなかった／材料から対象が漏れた場合に、
  // 「読み取れない」で終わらせない。
  if (linkUrl && content && !isBlockedLinkUrl(linkUrl) && lackingOf().length) {
    const viaUrl = await urlContextExtract(lackingOf().map(x => x.target));
    if (viaUrl?.items?.length) fillFromParsed(viaUrl.items, lackingOf(), 'link');
  }

  // --- 3回目: それでも読み取れなかった指定は、商品名そのまま検索へ回す ---
  const lacking = lackingOf();
  if (lacking.length) {
    const searchPrompt = `Goods Logの登録用に、次の商品を商品名そのままで検索し、商品ページ本文まで読んで情報を抽出してください。JSONだけを返してください。
${format}
${rules}
- 検索は商品名そのまま（言葉を足さない）。検索結果の見出し・要約だけでなく商品ページ本文で確認できた値だけを入れ、根拠文面をevidenceに入れる。
- imageUrlは、対象商品そのものの商品ページのメイン画像だけ。ロゴ・別商品・店の既定画像は入れない。
${linkUrl ? `- 元のリンクは ${linkUrl} です。検索語には足さず、同じ商品かどうかを判断する材料にだけ使う。元のリンク先と違う商品の情報は入れない。` : ''}
商品名指定（${lacking.length}件）: ${lacking.map((x, n) => `${n + 1}. ${x.target}`).join(' / ')}
${knownPlacesPromptLine(knownPlaces)}
検索: ${lacking.map(x => plainSearchUrl(x.target)).join(' / ')}`;
    const searchBody = {
      contents: [{ parts: [{ text: searchPrompt }] }],
      generationConfig: { responseMimeType: 'application/json' },
      tools: [{ googleSearch: {} }, { urlContext: {} }],
    };
    let searchParsed = await callExtract(searchBody, '商品名検索の読み取り');
    if (!searchParsed?.items?.length) {
      searchBody.tools = [{ urlContext: {} }];
      delete searchBody.generationConfig;
      searchParsed = (await callExtract(searchBody, '商品名検索の読み取り（検索なし）')) || searchParsed;
    }
    if (searchParsed?.items?.length && fillFromParsed(searchParsed.items, lacking, 'search')) {
      errors.push('リンク先から読み取れなかった項目は、商品名で検索して補いました');
    }
  }
  if (!arr.length) arr = [blankFor(targets[0] || '')];
  for (const item of arr) {
    if (item.image) item.themeColor = await themeFromImage(item.image);
    for (const k of missingFields(item, ['name', 'price', 'image'])) {
      errors.push(`${item.name ? `${item.name}: ` : ''}${fieldLabel(k)}が分かりません`);
    }
  }
  const stillLacking = arr.some(item => !(Number(item.price) > 0) || !item.image);
  if (stillLacking && diag.length) {
    errors.push(...[...new Set(diag)].map(d => `理由: ${d}`));
  }
  if (diag.length) console.warn('[Goods Log] 読み取りの経過', diag);
  return { items: arr, errors: [...new Set([...errors, ...(parsed.errors || [])])] };
}

// ---------- 長押しプレビュー・シート ----------
// プレビューは画像・名前・場所・価格・日時・メモ・詳細だけ。PCの右クリックも長押しと同じ。
function resetOverlayScroll147() {
  // v147: シート・プレビューは開いたら一番上から表示する
  $$('#overlay .sheet, #overlay .preview-card, #overlay .overlay-backdrop')
    .forEach(el => { el.scrollTop = 0; });
}
function closeOverlay() {
  $('#overlay').innerHTML = '';
  state.overlayOpen = false;
  syncHistory();
  setTimeout(flushPendingSyncRender, 0);
}
function showPreview(item) {
  state.overlayOpen = true;
  syncHistory();
  const e = nextEvent(item);
  const when = e ? eventText(e) : (relevantDate(item) ? fmtDateTime(relevantDate(item)) : '—');
  const pi = placeInfo(item.place);
  $('#overlay').innerHTML = `<div class="overlay-backdrop" data-close-overlay>
    <div class="preview-card">
      <h2>${esc(item.name || '名称未入力')}</h2>
      <div class="preview-price">${priceLabel(item, true)}</div>
      <div class="preview-body"><span class="preview-thumb" data-theme-src="${esc(item.image || '')}" style="${themeStyle(item)}">${imageHtml(item, 'mini')}</span>
        <dl class="preview-info">
          <dt>日時</dt><dd>${esc(when)}</dd>
          <dt>場所</dt><dd>${esc(placeLabel(item.place) || '—')}${pi.href ? ` <a class="map-link" target="_blank" rel="noopener" href="${esc(pi.href)}">${pi.isMap ? 'マップ ↗' : 'リンク ↗'}</a>` : ''}</dd>
          <dt>メモ</dt><dd>${esc(item.memo || '—')}</dd>
        </dl></div>
      <button class="primary" data-preview-detail="${item.id}">詳細</button>
    </div></div>`;
  resetOverlayScroll147();
  $('[data-close-overlay]').onclick = closeOverlay;
  $('.preview-card').onclick = e2 => e2.stopPropagation();
  $('[data-preview-detail]').onclick = () => {
    $('#overlay').innerHTML = '';
    state.overlayOpen = false;
    state.replaceNextNav = true;
    state.detailId = item.id;
    state.view = 'detail';
    render();
  };
}
// v129: シート（編集・削除メニュー）も、ホームのプレビューと同じく
// 黒いところ（シートの外）をタップしたら戻れるようにする。
function bindSheetBackdropClose() {
  const backdrop = $('.sheet-backdrop');
  if (!backdrop) return;
  backdrop.onclick = e => { if (e.target === backdrop) closeOverlay(); };
}
// v134: まとめカードの長押しは、代表1点だけの編集・削除にしない。
// 中身（各商品）へ進む入口にする。各商品の編集・削除はその詳細から。
function showBundleSheet(item) {
  state.overlayOpen = true;
  syncHistory();
  $('#overlay').innerHTML = `<div class="sheet-backdrop"><div class="sheet">
    <button data-bundle-detail>中身を見る</button>
    <button class="cancel" data-sheet-cancel>キャンセル</button></div></div>`;
  resetOverlayScroll147();
  bindSheetBackdropClose();
  $('[data-sheet-cancel]').onclick = closeOverlay;
  $('[data-bundle-detail]').onclick = () => {
    $('#overlay').innerHTML = '';
    state.overlayOpen = false;
    state.replaceNextNav = true;
    state.detailId = item.id;
    state.view = 'detail';
    render();
  };
}
function showSheet(item) {
  state.overlayOpen = true;
  syncHistory();
  $('#overlay').innerHTML = `<div class="sheet-backdrop"><div class="sheet">
    <button data-sheet-edit>編集</button>
    <button class="danger" data-sheet-delete>削除</button>
    <button class="cancel" data-sheet-cancel>キャンセル</button></div></div>`;
  resetOverlayScroll147();
  bindSheetBackdropClose();
  $('[data-sheet-cancel]').onclick = closeOverlay;
  $('[data-sheet-edit]').onclick = () => {
    $('#overlay').innerHTML = '';
    state.overlayOpen = false;
    state.replaceNextNav = true;
    startEdit(item);
  };
  $('[data-sheet-delete]').onclick = async () => {
    $('#overlay').innerHTML = '';
    state.overlayOpen = false;
    syncHistory();
    const base = structuredClone(item);
    await saveItem({ ...item, deletedAt: new Date().toISOString() },
      { base, manual: true, manualKeys: ['deletedAt'] });
    toast('ゴミ箱へ移動しました');
    render();
  };
}
function showLinkSheet(link) {
  state.overlayOpen = true;
  syncHistory();
  $('#overlay').innerHTML = `<div class="sheet-backdrop"><div class="sheet">
    <button data-link-sheet-edit>編集</button>
    <button class="danger" data-link-sheet-delete>削除</button>
    <button class="cancel" data-link-sheet-cancel>キャンセル</button></div></div>`;
  resetOverlayScroll147();
  bindSheetBackdropClose();
  $('[data-link-sheet-cancel]').onclick = closeOverlay;
  $('[data-link-sheet-edit]').onclick = () => {
    $('#overlay').innerHTML = '';
    state.overlayOpen = false;
    state.replaceNextNav = true;
    state.linkEditId = link.id;
    state.linkDraft = null;
    state.linkEditBase = structuredClone(link);
    state.view = 'linkEdit';
    render();
  };
  $('[data-link-sheet-delete]').onclick = async () => {
    $('#overlay').innerHTML = '';
    state.overlayOpen = false;
    syncHistory();
    await saveLink({ ...link, deletedAt: new Date().toISOString() }, { base: structuredClone(link) });
    toast('削除しました');
    render();
  };
}
function startEdit(item) {
  if (!item) return;
  const base = normalizeItem(item);
  state.editBase = structuredClone(base);
  state.candidates = [structuredClone(base)];
  state.originalCandidates = null;
  state.errors = [];
  state.duplicateChoices = {};
  state.editing = true;
  state.view = 'confirm';
  pickedImage = '';
  render();
}
function startAddOnDate(key) {
  const i = blankItem();
  i.method = 'local';
  i.status = '予定';
  i.eventAt = fromLocalInput(key);
  i.allDay = true;
  state.candidates = [i];
  state.originalCandidates = null;
  state.editBase = null;
  state.errors = [];
  state.duplicateChoices = {};
  state.editing = false;
  state.view = 'confirm';
  pickedImage = '';
  render();
}
function showDaySheet(key) {
  const seen = new Set();
  const entries = (calendarEventsFor(items).labels[key] || [])
    .filter(e => !seen.has(e.item.id) && seen.add(e.item.id));
  if (!entries.length) { startAddOnDate(key); return; }
  state.overlayOpen = true;
  syncHistory();
  const p = jstParts(fromLocalInput(key));
  $('#overlay').innerHTML = `<div class="sheet-backdrop"><div class="sheet" style="max-height:72vh;overflow:auto">
    <button data-day-add>追加（${p.mo}月${p.d}日）</button>
    ${entries.map((e, idx) => `<button data-day-edit="${idx}">編集：${esc(e.label)}</button>`).join('')}
    <button class="cancel" data-day-cancel>キャンセル</button></div></div>`;
  resetOverlayScroll147();
  bindSheetBackdropClose();
  $('[data-day-cancel]').onclick = closeOverlay;
  $('[data-day-add]').onclick = () => {
    $('#overlay').innerHTML = '';
    state.overlayOpen = false;
    state.replaceNextNav = true;
    startAddOnDate(key);
  };
  $$('[data-day-edit]').forEach(b => {
    b.onclick = () => {
      $('#overlay').innerHTML = '';
      state.overlayOpen = false;
      state.replaceNextNav = true;
      startEdit(entries[Number(b.dataset.dayEdit)].item);
    };
  });
}
let dayLongPressAt = 0;
// 長押し判定: 指が少しでも動いたら（スクロール開始）長押しもタップも取り消す。
// 要素の外へ指が出ても、再描画で要素が差し替わっても取り消せるよう、
// 移動・スクロールは window で受ける。contextmenu も同じ判定を通す。
const LONG_PRESS_MOVE_LIMIT = 10;
function longPressMoved(sx, sy, x, y) {
  return Math.hypot(x - sx, y - sy) > LONG_PRESS_MOVE_LIMIT;
}
const LONG_PRESS_MS = 500;
// contextmenu の発火判定。タッチ/ペンは長押し保持中（押してから500ms以上・未移動）だけ。
// 指を離した後に届く contextmenu は通常タップなので発火させない（詳細へ進む）。
// マウス右クリックだけ即時。
function longPressContextMenuAllowed({ pointerType, heldMs, moved, stillDown }) {
  if (pointerType === 'mouse') return true;
  return !!stillDown && !moved && heldMs >= LONG_PRESS_MS;
}
let activeLongPress = null;
function cancelActiveLongPress(byMove = false) {
  if (!activeLongPress) return;
  clearTimeout(activeLongPress.timer);
  if (byMove) activeLongPress.markCancelled?.();
  activeLongPress = null;
}
if (typeof window !== 'undefined') {
  window.addEventListener('pointermove', e => {
    const a = activeLongPress;
    if (a && e.pointerId === a.pointerId && longPressMoved(a.sx, a.sy, e.clientX, e.clientY)) {
      a.moved = true;
      cancelActiveLongPress(true);
    }
  }, true);
  window.addEventListener('touchmove', e => {
    const a = activeLongPress;
    const t = e.touches[0];
    if (a && t && longPressMoved(a.sx, a.sy, t.clientX, t.clientY)) {
      a.moved = true;
      cancelActiveLongPress(true);
    }
  }, { capture: true, passive: true });
  // スクロールが始まったら長押し・タップは無効。
  window.addEventListener('scroll', () => cancelActiveLongPress(true), true);
  window.addEventListener('wheel', () => cancelActiveLongPress(true), { capture: true, passive: true });
}

// v107: スマホでホーム・グッズ・集計を横スワイプで移動する。
// カレンダー上の月スワイプ、縦スクロール、長押しと競合させない。
const TAB_ORDER = ['home', 'goods', 'summary'];
function tabSwipeTarget({ tab, dx, dy, durationMs, inCalendar, inFormControl, overlayOpen, view }) {
  if (view !== 'main' || overlayOpen || inCalendar || inFormControl) return '';
  if (durationMs > 800) return '';
  if (Math.abs(dx) < 70 || Math.abs(dx) < Math.abs(dy) * 2) return '';
  const index = TAB_ORDER.indexOf(tab);
  if (index < 0) return '';
  const next = index + (dx < 0 ? 1 : -1);
  return TAB_ORDER[next] || '';
}
// v120: グッズ欄のドラッグ並び替え（同じグループ内だけ）。
// PCはマウスで押して動かすと始まる。スマホは少し長く押してから動かすと始まる
// （すぐ動かしたらスクロール・横スワイプ、そのまま押し続けたら今までの長押し）。
// 並べ替えが「日付」のときだけ効く。登録順・金額の順は今までどおり壊さない。
const GOODS_DRAG_ARM_MS = 280;
const GOODS_DRAG_MOVE_PX = 8;
let goodsDrag = null;
let lastGoodsDragEndedAt = 0;
function positionGoodsDragClone(press) {
  if (!press.clone) return;
  press.clone.style.left = `${press.x - press.offsetX}px`;
  press.clone.style.top = `${press.y - press.offsetY}px`;
}
function updateGoodsDragPlaceholder(press) {
  const others = [...press.grid.children].filter(el => el !== press.card);
  const rects = others.map(el => el.getBoundingClientRect());
  const idx = dragInsertIndex(rects, press.x, press.y);
  const ref = others[idx] || null;
  if (ref !== press.card.nextElementSibling) press.grid.insertBefore(press.card, ref);
}
function goodsDragAutoScroll(press) {
  if (!press.dragging || goodsDrag !== press) return;
  const edge = 72;
  let dy = 0;
  if (press.y < edge) dy = -Math.ceil((edge - press.y) / 6);
  else if (press.y > window.innerHeight - edge) {
    dy = Math.ceil((press.y - (window.innerHeight - edge)) / 6);
  }
  if (dy) {
    window.scrollBy(0, dy);
    updateGoodsDragPlaceholder(press);
  }
  press.raf = requestAnimationFrame(() => goodsDragAutoScroll(press));
}
function startGoodsDrag(press) {
  if (state.overlayOpen) { goodsDrag = null; return false; }
  cancelActiveLongPress(true);
  const rect = press.card.getBoundingClientRect();
  press.offsetX = press.sx - rect.left;
  press.offsetY = press.sy - rect.top;
  const clone = press.card.cloneNode(true);
  clone.removeAttribute('data-detail');
  clone.removeAttribute('data-longpress');
  clone.classList.remove('drag-armed');
  clone.classList.add('goods-drag-clone');
  clone.style.width = `${rect.width}px`;
  clone.style.height = `${rect.height}px`;
  document.body.appendChild(clone);
  press.clone = clone;
  press.card.classList.remove('drag-armed');
  press.card.classList.add('drag-placeholder');
  document.body.classList.add('goods-dragging');
  press.dragging = true;
  try { press.card.setPointerCapture(press.pointerId); } catch { /* ignore */ }
  try { navigator.vibrate?.(10); } catch { /* ignore */ }
  positionGoodsDragClone(press);
  updateGoodsDragPlaceholder(press);
  press.raf = requestAnimationFrame(() => goodsDragAutoScroll(press));
  return true;
}
async function saveGoodsOrder(visibleIds, draggedId) {
  const dragged = items.find(i => i.id === draggedId);
  if (!dragged) return;
  const full = goodsGroups(items.filter(i => !i.deletedAt), '日付')
    .find(([, arr]) => arr.some(i => i.id === draggedId));
  const fullIds = full ? full[1].map(i => i.id) : visibleIds;
  const orderedIds = mergeVisibleOrder(fullIds, visibleIds);
  for (let index = 0; index < orderedIds.length; index++) {
    const item = items.find(i => i.id === orderedIds[index]);
    const sortOrder = index * 1024;
    if (!item || item.sortOrder === sortOrder) continue;
    await saveItem({ ...item, sortOrder },
      { base: structuredClone(item), manual: true, manualKeys: ['sortOrder'] });
  }
}
function finishGoodsDrag(press, drop) {
  clearTimeout(press.armTimer);
  cancelAnimationFrame(press.raf);
  const wasDragging = press.dragging;
  const visibleIds = wasDragging
    ? [...press.grid.children].flatMap(el => el.dataset.bundleIds
      ? el.dataset.bundleIds.split(',').map(decodeURIComponent)
      : [el.dataset.detail]).filter(Boolean) : [];
  const draggedId = press.card.dataset.detail;
  press.clone?.remove();
  press.card.classList.remove('drag-armed', 'drag-placeholder');
  document.body.classList.remove('goods-dragging');
  goodsDrag = null;
  if (!wasDragging) return;
  lastGoodsDragEndedAt = Date.now();
  const y = window.scrollY || 0;
  const done = () => {
    render();
    if (y) window.scrollTo({ top: y, left: 0, behavior: 'instant' });
  };
  if (drop) void saveGoodsOrder(visibleIds, draggedId).then(done, done);
  else done();
}
function bindGoodsDrag() {
  if (state.view !== 'main' || state.tab !== 'goods' || state.filter.sort !== '日付') return;
  $$('.goods-grid .goods-card').forEach(card => {
    card.addEventListener('pointerdown', e => {
      if (e.button !== 0 || goodsDrag || state.overlayOpen) return;
      const grid = card.closest('.goods-grid');
      if (!grid || grid.children.length < 2) return;
      const press = {
        card, grid, pointerId: e.pointerId, pointerType: e.pointerType || '',
        sx: e.clientX, sy: e.clientY, x: e.clientX, y: e.clientY,
        armed: e.pointerType === 'mouse', dragging: false, clone: null,
        offsetX: 0, offsetY: 0, raf: 0, armTimer: null,
      };
      goodsDrag = press;
      if (!press.armed) {
        press.armTimer = setTimeout(() => {
          if (goodsDrag !== press || press.dragging || state.overlayOpen) return;
          press.armed = true;
          card.classList.add('drag-armed');
          try { navigator.vibrate?.(10); } catch { /* ignore */ }
        }, GOODS_DRAG_ARM_MS);
      }
    });
  });
}
if (typeof window !== 'undefined') {
  window.addEventListener('pointermove', e => {
    const press = goodsDrag;
    if (!press || e.pointerId !== press.pointerId) return;
    press.x = e.clientX;
    press.y = e.clientY;
    if (!press.dragging) {
      if (Math.hypot(press.x - press.sx, press.y - press.sy) <= GOODS_DRAG_MOVE_PX) return;
      if (!press.armed || state.overlayOpen) {
        // 押してすぐ動いたらスクロール・横スワイプ。ドラッグにはしない
        clearTimeout(press.armTimer);
        press.card.classList.remove('drag-armed');
        goodsDrag = null;
        return;
      }
      if (!startGoodsDrag(press)) return;
    }
    e.preventDefault();
    positionGoodsDragClone(press);
    updateGoodsDragPlaceholder(press);
  }, { passive: false });
  // スマホでドラッグ中に画面がスクロールしないようにする
  window.addEventListener('touchmove', e => {
    if (goodsDrag?.dragging || goodsDrag?.armed) e.preventDefault();
  }, { passive: false });
  const endGoodsDrag = drop => e => {
    const press = goodsDrag;
    if (!press || e.pointerId !== press.pointerId) return;
    finishGoodsDrag(press, drop);
  };
  window.addEventListener('pointerup', endGoodsDrag(true));
  window.addEventListener('pointercancel', endGoodsDrag(false));
  window.addEventListener('keydown', e => {
    if (e.key === 'Escape' && goodsDrag?.dragging) finishGoodsDrag(goodsDrag, false);
  });
}
// v204: リンクフォルダ（ホーム下）＆カテゴリ内リンクのドラッグ並び替え。
// PCはマウスで押して動かすと開始。スマホは少し長く押してから動かすと開始
// （すぐ動かしたらスクロール・横スワイプ、そのまま押し続けたら長押しメニュー）。
let linkDrag = null;
let lastLinkDragEndedAt = 0;
function positionLinkDragClone(press) {
  if (!press.clone) return;
  press.clone.style.left = `${press.x - press.offsetX}px`;
  press.clone.style.top = `${press.y - press.offsetY}px`;
}
function updateLinkDragPlaceholder(press) {
  const others = [...press.container.children].filter(el => el !== press.el);
  const rects = others.map(el => el.getBoundingClientRect());
  const idx = dragInsertIndex(rects, press.x, press.y);
  const ref = others[idx] || null;
  if (ref !== press.el.nextElementSibling) press.container.insertBefore(press.el, ref);
}
function linkDragAutoScroll(press) {
  if (!press.dragging || linkDrag !== press) return;
  const edge = 72;
  let dy = 0;
  if (press.y < edge) dy = -Math.ceil((edge - press.y) / 6);
  else if (press.y > window.innerHeight - edge) {
    dy = Math.ceil((press.y - (window.innerHeight - edge)) / 6);
  }
  if (dy) {
    window.scrollBy(0, dy);
    updateLinkDragPlaceholder(press);
  }
  press.raf = requestAnimationFrame(() => linkDragAutoScroll(press));
}
function startLinkDrag(press) {
  if (state.overlayOpen) { linkDrag = null; return false; }
  cancelActiveLongPress(true);
  const rect = press.el.getBoundingClientRect();
  press.offsetX = press.sx - rect.left;
  press.offsetY = press.sy - rect.top;
  const clone = press.el.cloneNode(true);
  clone.removeAttribute('data-link-folder');
  clone.removeAttribute('data-link-longpress');
  clone.classList.remove('drag-armed');
  clone.classList.add('link-drag-clone');
  clone.style.width = `${rect.width}px`;
  clone.style.height = `${rect.height}px`;
  document.body.appendChild(clone);
  press.clone = clone;
  press.el.classList.remove('drag-armed');
  press.el.classList.add('drag-placeholder');
  document.body.classList.add('link-dragging');
  press.dragging = true;
  try { press.el.setPointerCapture(press.pointerId); } catch { /* ignore */ }
  try { navigator.vibrate?.(10); } catch { /* ignore */ }
  positionLinkDragClone(press);
  updateLinkDragPlaceholder(press);
  press.raf = requestAnimationFrame(() => linkDragAutoScroll(press));
  return true;
}
async function saveLinkItemsOrder(orderedIds) {
  for (let index = 0; index < orderedIds.length; index++) {
    const link = links.find(l => l.id === orderedIds[index]);
    const sortOrder = index * 1024;
    if (!link || link.sortOrder === sortOrder) continue;
    await saveLink({ ...link, sortOrder }, { base: structuredClone(link) });
  }
}
function finishLinkDrag(press, drop) {
  clearTimeout(press.armTimer);
  cancelAnimationFrame(press.raf);
  const wasDragging = press.dragging;
  const keys = wasDragging
    ? [...press.container.children].map(el =>
      press.kind === 'folder' ? el.dataset.linkFolder : el.dataset.linkLongpress).filter(Boolean)
    : [];
  press.clone?.remove();
  press.el.classList.remove('drag-armed', 'drag-placeholder');
  document.body.classList.remove('link-dragging');
  linkDrag = null;
  if (!wasDragging) return;
  lastLinkDragEndedAt = Date.now();
  const y = window.scrollY || 0;
  const done = () => {
    render();
    if (y) window.scrollTo({ top: y, left: 0, behavior: 'instant' });
  };
  if (drop) {
    const task = press.kind === 'folder'
      ? saveLinkFolderOrder(keys)
      : saveLinkItemsOrder(keys);
    void task.then(done, done);
  } else {
    done();
  }
}
function bindLinkDrag() {
  const attachDrag = (selector, containerSelector, kind) => {
    $$(selector).forEach(el => {
      el.addEventListener('pointerdown', e => {
        if (e.button !== 0 || linkDrag || goodsDrag || state.overlayOpen) return;
        if (kind === 'item' && e.target.closest('button')) return;
        const container = el.closest(containerSelector);
        if (!container || container.children.length < 2) return;
        const press = {
          el, container, kind, pointerId: e.pointerId, pointerType: e.pointerType || '',
          sx: e.clientX, sy: e.clientY, x: e.clientX, y: e.clientY,
          armed: e.pointerType === 'mouse', dragging: false, clone: null,
          offsetX: 0, offsetY: 0, raf: 0, armTimer: null,
        };
        linkDrag = press;
        if (!press.armed) {
          press.armTimer = setTimeout(() => {
            if (linkDrag !== press || press.dragging || state.overlayOpen) return;
            press.armed = true;
            el.classList.add('drag-armed');
            try { navigator.vibrate?.(10); } catch { /* ignore */ }
          }, GOODS_DRAG_ARM_MS);
        }
      });
      if (kind === 'item') {
        el.querySelector('a.link-main')?.addEventListener('click', e => {
          if (Date.now() - lastLinkDragEndedAt < 600) {
            e.preventDefault();
            e.stopPropagation();
          }
        });
      }
    });
  };
  if (state.view === 'main' && state.tab === 'home') {
    attachDrag('.link-folders .link-folder', '.link-folders', 'folder');
  } else if (state.view === 'linkFolder') {
    attachDrag('.link-list .link-row', '.link-list', 'item');
  }
}
if (typeof window !== 'undefined') {
  window.addEventListener('pointermove', e => {
    const press = linkDrag;
    if (!press || e.pointerId !== press.pointerId) return;
    press.x = e.clientX;
    press.y = e.clientY;
    if (!press.dragging) {
      if (Math.hypot(press.x - press.sx, press.y - press.sy) <= GOODS_DRAG_MOVE_PX) return;
      if (!press.armed || state.overlayOpen) {
        clearTimeout(press.armTimer);
        press.el.classList.remove('drag-armed');
        linkDrag = null;
        return;
      }
      if (!startLinkDrag(press)) return;
    }
    e.preventDefault();
    positionLinkDragClone(press);
    updateLinkDragPlaceholder(press);
  }, { passive: false });
  window.addEventListener('touchmove', e => {
    if (linkDrag?.dragging || linkDrag?.armed) e.preventDefault();
  }, { passive: false });
  const endLinkDrag = drop => e => {
    const press = linkDrag;
    if (!press || e.pointerId !== press.pointerId) return;
    finishLinkDrag(press, drop);
  };
  window.addEventListener('pointerup', endLinkDrag(true));
  window.addEventListener('pointercancel', endLinkDrag(false));
  window.addEventListener('keydown', e => {
    if (e.key === 'Escape' && linkDrag?.dragging) finishLinkDrag(linkDrag, false);
  });
}
function bindLongPress() {
  const attach = (el, fire, ignoreButtons = false) => {
    let fired = false, cancelledAt = 0, lastPointerType = '' ;
    const doFire = () => {
      fired = true;
      try { navigator.vibrate?.(10); } catch { /* ignore */ }
      fire();
    };
    el.addEventListener('contextmenu', e => {
      e.preventDefault();
      if (fired) return;
      if (ignoreButtons && e.target.closest('button')) return;
      const a = activeLongPress;
      // 指が動いた／スクロールで取り消した直後の contextmenu は発火させない。
      if (Date.now() - cancelledAt < 800) return;
      if (a && a.el !== el) return;
      if (a && (a.moved || longPressMoved(a.sx, a.sy, e.clientX, e.clientY))) {
        cancelledAt = Date.now();
        cancelActiveLongPress(true);
        return;
      }
      // タッチ/ペンは長押し保持中だけ。指を離した後（通常タップ）の
      // contextmenu は発火させず、クリックで詳細へ進ませる。
      // PC右クリック（マウス）は今までどおり即時。
      const pointerType = a?.pointerType || lastPointerType;
      if (!longPressContextMenuAllowed({
        pointerType,
        heldMs: a ? Date.now() - a.startedAt : 0,
        moved: !!a?.moved,
        stillDown: !!a && a.el === el,
      })) return;
      cancelActiveLongPress();
      doFire();
    });
    el.addEventListener('pointerdown', e => {
      if (e.button !== 0 || (ignoreButtons && e.target.closest('button'))) return;
      lastPointerType = e.pointerType || '';
      fired = false;
      cancelActiveLongPress();
      // 暗黙のポインタキャプチャを外し、指が要素外へ出たら自然に取り消す。
      try { el.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
      const press = {
        el, pointerId: e.pointerId, pointerType: e.pointerType || '', sx: e.clientX, sy: e.clientY,
        scrollY: window.scrollY, startedAt: Date.now(), moved: false, timer: null,
        markCancelled: () => { cancelledAt = Date.now(); },
      };
      press.timer = setTimeout(() => {
        if (activeLongPress !== press || press.moved || !el.isConnected) return;
        if (Math.abs(window.scrollY - press.scrollY) > 2) return;
        activeLongPress = null;
        doFire();
      }, LONG_PRESS_MS);
      activeLongPress = press;
    });
    el.addEventListener('pointermove', e => {
      const a = activeLongPress;
      if (a && a.el === el && longPressMoved(a.sx, a.sy, e.clientX, e.clientY)) {
        a.moved = true;
        cancelledAt = Date.now();
        cancelActiveLongPress(true);
      }
    });
    ['pointerup', 'pointerleave', 'pointercancel'].forEach(ev => el.addEventListener(ev, () => {
      if (activeLongPress?.el === el) cancelActiveLongPress();
    }));
    el.addEventListener('click', e => {
      // 長押し発火後・スクロール取り消し直後のクリックはタップとして扱わない。
      if (fired || Date.now() - cancelledAt < 500) {
        e.preventDefault(); e.stopImmediatePropagation(); fired = false;
      }
    }, true);
  };
  $$('[data-longpress]').forEach(el => attach(el, () => {
    const item = items.find(i => i.id === el.dataset.detail);
    if (!item) return;
    if (el.dataset.longpress === 'home') showPreview(item);
    else if (el.dataset.bundleIds) showBundleSheet(item);
    else showSheet(item);
  }));
  $$('[data-link-longpress]').forEach(el => attach(el, () => {
    const link = links.find(l => l.id === el.dataset.linkLongpress);
    if (link && !link.deletedAt) showLinkSheet(link);
  }, true));
  $$('[data-day]').forEach(el => attach(el, () => {
    dayLongPressAt = Date.now();
    showDaySheet(el.dataset.day);
  }));
}

// ---------- イベント ----------
function bind() {
  $$('[data-tab]').forEach(b => b.onclick = () => { state.tab = b.dataset.tab; state.view = 'main'; render(); });
  $$('[data-detail]').forEach(b => b.onclick = () => {
    if (Date.now() - lastGoodsDragEndedAt < 600) return; // ドラッグ直後のクリックで詳細を開かない
    state.detailId = b.dataset.detail; state.view = 'detail'; render();
  });
  $$('[data-back]').forEach(b => b.onclick = goBack);
  $$('[data-settings]').forEach(b => b.onclick = () => { state.view = 'settings'; render(); });
  $$('[data-register]').forEach(b => b.onclick = () => { pickedImage = ''; pickedFile = null; attachMenuOpen = false; state.view = 'register'; render(); });
  $$('[data-month]').forEach(b => b.onclick = () => { state.month = addMonths(state.month, Number(b.dataset.month)); render(); });
  $$('[data-summary-mode]').forEach(b => b.onclick = () => {
    state.summaryMode = b.dataset.summaryMode;
    if (state.summaryMode === 'year') {
      state.summaryYear = state.summaryMonth.y;
      state.summaryYearMonth = state.summaryMonth.mo;
    } else {
      state.summaryMonth = { y: state.summaryYear || state.summaryMonth.y, mo: state.summaryYearMonth || state.summaryMonth.mo };
    }
    state.worksExpanded = false;
    render();
  });
  $$('[data-summary-month]').forEach(b => b.onclick = () => {
    state.summaryMonth = addMonths(state.summaryMonth, Number(b.dataset.summaryMonth));
    state.summaryYear = state.summaryMonth.y;
    state.summaryYearMonth = state.summaryMonth.mo;
    state.worksExpanded = false;
    render();
  });
  $$('[data-summary-year]').forEach(b => b.onclick = () => {
    state.summaryYear = (state.summaryYear || nowParts.y) + Number(b.dataset.summaryYear);
    state.worksExpanded = false;
    render();
  });
  $$('[data-bar-month]').forEach(b => b.onclick = () => {
    const [y, mo] = b.dataset.barMonth.split('-').map(Number);
    if (!y || !mo) return;
    if (state.summaryMonth.y === y && state.summaryMonth.mo === mo) {
      state.summaryList = { title: `${y}年${mo}月 購入額`, scope: 'month', mk: b.dataset.barMonth, type: 'purchased' };
      state.view = 'summaryList';
    } else {
      state.summaryMonth = { y, mo };
      state.worksExpanded = false;
    }
    render();
  });
  $$('[data-year-bar]').forEach(b => b.onclick = () => {
    const mo = Number(b.dataset.yearBar);
    if (!mo) return;
    state.summaryYearMonth = mo;
    render();
  });
  $$('[data-summary-month-detail]').forEach(b => b.onclick = () => {
    const mk = b.dataset.summaryMonthDetail;
    const [y, mo] = mk.split('-').map(Number);
    state.summaryList = { title: `${y}年${mo}月 購入額`, scope: 'month', mk, type: 'purchased' };
    state.view = 'summaryList';
    render();
  });
  $$('[data-summary-open]').forEach(b => b.onclick = () => {
    const type = b.dataset.summaryOpen;
    const label = type === 'planned' ? '予定額' : '購入額';
    if (state.summaryMode === 'year') {
      const y = state.summaryYear || state.summaryMonth.y;
      state.summaryList = { title: `${y}年 ${label}`, scope: 'year', year: y, type };
    } else {
      const { y, mo } = state.summaryMonth;
      state.summaryList = { title: `${y}年${mo}月 ${label}`, scope: 'month', mk: ymKey(state.summaryMonth), type };
    }
    state.view = 'summaryList';
    render();
  });
  $$('[data-summary-work]').forEach(b => b.onclick = () => {
    const work = b.dataset.summaryWork;
    if (state.summaryMode === 'year') {
      const y = state.summaryYear || state.summaryMonth.y;
      state.summaryList = { title: `${y}年 ${work}`, scope: 'year', year: y, type: 'purchased', work };
    } else {
      const { y, mo } = state.summaryMonth;
      state.summaryList = { title: `${y}年${mo}月 ${work}`, scope: 'month', mk: ymKey(state.summaryMonth), type: 'purchased', work };
    }
    state.view = 'summaryList';
    render();
  });
  $$('[data-day]').forEach(b => b.onclick = () => {
    if (Date.now() - dayLongPressAt < 800) return;
    document.getElementById('upcoming')?.scrollIntoView({ behavior: 'auto', block: 'start' });
  });
  const search = $('#search');
  if (search) {
    // v123: 変換中（composition）に画面を作り直すと入力欄が消えて変換が
    // 即決定されてしまう。変換が終わってから検索を反映する。
    search.addEventListener('compositionstart', () => { searchComposing = true; });
    search.addEventListener('compositionend', () => {
      searchComposing = false;
      state.search = search.value;
      render();
      flushPendingSyncRender();
    });
    search.oninput = e => {
      if (searchComposing || e.isComposing) return;
      state.search = search.value;
      render();
    };
  }
  $$('[data-group-toggle]').forEach(b => b.onclick = () => {
    const key = b.dataset.groupToggle;
    if (state.collapsedGroups[key]) delete state.collapsedGroups[key];
    else state.collapsedGroups[key] = true;
    save('gl-collapsed-groups', state.collapsedGroups);
    const y = window.scrollY || 0;
    render();
    if (y) window.scrollTo({ top: y, left: 0, behavior: 'instant' });
  });
  $$('input[name$="-place"]').forEach(el => {
    el.oninput = () => {
      const h = el.closest('.place-wrap')?.querySelector('[data-place-hint]');
      if (h) h.innerHTML = placeHintHtml(el.value);
    };
  });
  $$('[data-filter]').forEach(b => b.onclick = () => { state.view = 'filter'; render(); });
  $$('[data-filter-set]').forEach(b => b.onclick = () => {
    const [k, v] = b.dataset.filterSet.split(/:(.*)/s).filter(Boolean);
    state.filter[k] = v;
    render();
  });
  $$('[data-filter-edit]').forEach(b => b.onclick = () => { state.view = 'filterEdit'; render(); });
  $$('[data-works-expand]').forEach(b => b.onclick = () => { state.worksExpanded = true; render(); });
  $$('[data-edit]').forEach(b => b.onclick = () => startEdit(items.find(i => i.id === b.dataset.edit)));
  $$('[data-complete]').forEach(b => b.onclick = async () => {
    const i = items.find(x => x.id === b.dataset.complete);
    if (!i) return;
    const next = { ...i, status: i.method === 'online' ? '到着済' : '購入済' };
    await saveItem(next, { base: structuredClone(i), manual: true, manualKeys: ['status'] });
    render();
  });
  $$('[data-bought]').forEach(b => b.onclick = async () => {
    const i = items.find(x => x.id === b.dataset.bought);
    if (!i) return;
    const next = { ...i, status: '配送待ち', purchaseAt: i.purchaseAt || jstToISO(...(() => { const p = jstParts(new Date()); return [p.y, p.mo, p.d]; })()) };
    await saveItem(next, { base: structuredClone(i), manual: true, manualKeys: ['status', 'purchaseAt'] });
    render();
  });
  $$('[data-attach-toggle]').forEach(b => b.onclick = e => {
    e.preventDefault();
    e.stopPropagation();
    attachMenuOpen = !attachMenuOpen;
    const menu = $('[data-attach-menu]');
    if (menu) menu.hidden = !attachMenuOpen;
    b.setAttribute('aria-expanded', attachMenuOpen ? 'true' : 'false');
  });
  $$('[data-pick-image]').forEach(b => b.onclick = e => {
    e.preventDefault();
    attachMenuOpen = false;
    const menu = $('[data-attach-menu]');
    if (menu) menu.hidden = true;
    $('#fileInput').click();
  });
  $$('[data-pick-doc]').forEach(b => b.onclick = e => {
    e.preventDefault();
    attachMenuOpen = false;
    const menu = $('[data-attach-menu]');
    if (menu) menu.hidden = true;
    $('#docInput').click();
  });
  $$('[data-clear-doc]').forEach(b => b.onclick = () => { pickedFile = null; captureDrafts(); render(); });
  $$('[data-clear-image]').forEach(b => b.onclick = () => { pickedImage = ''; captureDrafts(); render(); });
  $$('[data-image-delete]').forEach(b => b.onclick = () => {
    if (state.candidates?.length === 1) {
      state.candidates[0] = readForm(state.candidates[0]);
      state.candidates[0].image = '';
      pickedImage = '';
    }
    render();
  });
  $$('[data-image-url-apply]').forEach(b => b.onclick = () => {
    const url = $('#imageUrlInput')?.value.trim();
    if (!url) { toast('画像URLを入力してください'); return; }
    if (state.candidates?.length === 1) {
      state.candidates[0] = readForm(state.candidates[0]);
      state.candidates[0].image = url;
      pickedImage = '';
    }
    render();
  });
  const form = $('#itemForm');
  if (form) form.onsubmit = e => e.preventDefault();
  $$('[data-extract]').forEach(b => b.onclick = async () => {
    b.disabled = true;
    b.textContent = '読み取り中';
    const source = $('#sourceText').value, target = $('#targetName').value.trim();
    state.registerDraft = { source, target };
    const res = await geminiExtract(source, target);
    state.candidates = res.items;
    state.originalCandidates = structuredClone(res.items);
    state.editBase = null;
    state.errors = res.errors;
    state.duplicateChoices = {};
    state.editing = false;
    state.view = 'confirm';
    render();
  });
  $$('[data-reminder-select]').forEach(sel => {
    sel.onchange = () => {
      const custom = sel.closest('.cal-row')?.querySelector('[data-reminder-custom]');
      if (custom) custom.hidden = sel.value !== 'custom';
    };
  });
  $$('[data-allday-toggle]').forEach(b => b.onclick = () => {
    const cur = readForm(state.candidates[0]);
    cur.allDay = !cur.allDay;
    if (cur.allDay) {
      const atMidnight = v => (v ? fromLocalInput(dateKey(v)) : '');
      cur.eventAt = atMidnight(cur.eventAt);
      cur.eventEndAt = atMidnight(cur.eventEndAt);
      cur.saleStartAt = atMidnight(cur.saleStartAt);
    }
    state.candidates[0] = cur;
    render();
  });
  $$('[data-method]').forEach(b => b.onclick = () => {
    const cur = readForm(state.candidates[0]);
    cur.method = b.dataset.method;
    if (cur.method === 'online') {
      if (!cur.saleStartAt && cur.eventAt) cur.saleStartAt = cur.eventAt;
      if (cur.status === '購入済') cur.status = '配送待ち';
    } else if (!cur.eventAt) cur.eventAt = cur.saleStartAt || cur.deliveryAt || '';
    state.candidates[0] = cur;
    render();
  });
  $$('[data-dup-choice]').forEach(b => b.onclick = () => {
    const [idx, choice] = b.dataset.dupChoice.split(':');
    if (state.candidates?.length === 1) state.candidates[0] = readForm(state.candidates[0]);
    state.duplicateChoices[idx] = choice;
    render();
  });
  $$('[data-back-register]').forEach(b => b.onclick = () => { state.view = 'register'; render(); });
  $$('[data-save-candidates]').forEach(b => b.onclick = saveCandidates);
  $$('[data-setting]').forEach(b => b.onclick = () => {
    const a = b.dataset.setting;
    if (a === 'export') exportData();
    else if (a === 'import') $('#importInput').click();
    else { state.view = a; render(); }
  });
  $$('[data-notification-toggle]').forEach(b => b.onclick = async () => {
    if (settings.notification.enabled) {
      settings.notification.enabled = false;
      if (fb && state.authUser) {
        await fb.setDoc(fb.doc(fb.db, 'users', state.authUser.uid, 'devices', settings.deviceId),
          { notificationsEnabled: false, updatedAt: new Date() }, { merge: true }).catch(() => {});
      }
      await saveNotificationSettings(false);
      render();
    } else await enableNotifications();
  });
  $$('[data-save-notification]').forEach(b => b.onclick = async () => {
    $$('[data-lead]').forEach(inp => {
      const [k, f] = inp.dataset.lead.split(':');
      settings.notification[k][f] = Number(inp.value) || 0;
    });
    await saveNotificationSettings();
    render();
  });
  $$('[data-save-ai]').forEach(b => b.onclick = async () => {
    settings.geminiKey = $('#geminiKey').value.trim();
    const selected = $('#geminiModel').value;
    if (selected === GEMINI_LATEST) {
      if (settings.geminiModelMode !== 'auto') {
        settings.geminiAutoBaseModel = settings.geminiModel && settings.geminiModel !== GEMINI_LATEST
          ? settings.geminiModel : 'gemini-4-hydrogen';
        settings.geminiResolvedModel = state.pendingGeminiResolvedModel || settings.geminiAutoBaseModel;
        settings.geminiModelCheckedAt = state.pendingGeminiResolvedModel ? Date.now() : 0;
      }
      settings.geminiModelMode = 'auto';
      settings.geminiModel = GEMINI_LATEST;
    } else if (selected) {
      settings.geminiModelMode = 'manual';
      settings.geminiModel = selected;
      settings.geminiResolvedModel = selected;
    } else {
      settings.geminiModelMode = '';
      settings.geminiModel = '';
      settings.geminiResolvedModel = '';
    }
    persistSettings();
    toast('保存しました');
    await refreshGeminiModel(true);
    render();
  });
  $$('[data-load-models]').forEach(b => b.onclick = async () => {
    settings.geminiKey = $('#geminiKey').value.trim();
    if (!settings.geminiKey) { toast('APIキーを入力してください'); return; }
    const selectedBefore = $('#geminiModel').value;
    b.disabled = true;
    try {
      const rawModels = await fetchGeminiModels();
      const models = rawModels
        .filter(m => (m.supportedGenerationMethods || m.supportedActions || []).includes('generateContent'))
        .map(geminiModelId);
      const base = settings.geminiModelMode === 'auto'
        ? (settings.geminiAutoBaseModel || 'gemini-4-hydrogen')
        : (settings.geminiModel && settings.geminiModel !== GEMINI_LATEST ? settings.geminiModel : 'gemini-4-hydrogen');
      const resolved = resolveGeminiSuccessor(rawModels, base, settings.geminiResolvedModel);
      state.pendingGeminiResolvedModel = resolved;
      if (settings.geminiModelMode === 'auto') {
        settings.geminiResolvedModel = resolved;
        settings.geminiModelCheckedAt = Date.now();
        persistSettings();
      }
      $('#geminiModel').innerHTML =
        `<option value="${GEMINI_LATEST}" ${selectedBefore === GEMINI_LATEST ? 'selected' : ''}>最新（自動）: ${esc(resolved)}</option>`
        + `<option value="" ${!selectedBefore ? 'selected' : ''}>未選択</option>`
        + models.map(m => `<option ${m === selectedBefore ? 'selected' : ''}>${esc(m)}</option>`).join('');
      toast('モデルを読み込みました');
    } catch { toast('モデルを読み込めませんでした'); }
    b.disabled = false;
  });
  $$('[data-save-firebase]').forEach(b => b.onclick = () => {
    const parsed = parseFirebaseConfig($('#firebaseConfig').value.trim());
    if (!parsed) { toast('Firebase設定を確認してください'); return; }
    settings.firebaseConfig = JSON.stringify(parsed);
    settings.vapidKey = $('#vapidKey').value.trim();
    persistSettings();
    toast('保存しました');
    location.reload();
  });
  $$('[data-login]').forEach(b => b.onclick = async () => {
    if (!fb) { toast('Firebase設定を保存してください'); return; }
    try {
      await fb.signInWithPopup(fb.auth, new fb.GoogleAuthProvider());
      render();
    } catch (e) { toast('ログインできませんでした'); console.warn(e); }
  });
  $$('[data-logout]').forEach(b => b.onclick = async () => {
    await fb?.signOut(fb.auth);
    state.view = 'main';
    state.replaceNextNav = true;
    render();
  });
  $$('[data-filter-add]').forEach(b => b.onclick = () => {
    const key = b.dataset.filterAdd, v = $('#add-' + key).value.trim();
    if (v && !settings.filters[key].includes(v)) {
      settings.filters[key].push(v);
      persistSettings();
      render();
    }
  });
  $$('[data-filter-delete]').forEach(b => b.onclick = () => {
    const [key, idx] = b.dataset.filterDelete.split(':');
    settings.filters[key].splice(Number(idx), 1);
    persistSettings();
    render();
  });
  $$('[data-restore]').forEach(b => b.onclick = async () => {
    const i = items.find(x => x.id === b.dataset.restore);
    if (!i) return;
    await saveItem({ ...i, deletedAt: '' },
      { base: structuredClone(i), manual: true, manualKeys: ['deletedAt'] });
    render();
  });
  $$('[data-pending]').forEach(b => b.onclick = async () => {
    const [pid, choice] = b.dataset.pending.split(':');
    const p = state.pending.find(x => x.id === pid);
    if (!p) return;
    const cand = fromCloud(uid(), p.candidate || {});
    const existing = choice === 'update' && p.existingGoodsId
      ? items.find(i => i.id === p.existingGoodsId) : null;
    if (choice === 'update' && existing) {
      // メール由来の候補は根拠つきで共通入口へ。手入力項目は守られる
      await saveItem(cand, {
        base: existing, source: 'mail',
        candidate: { ...cand, id: existing.id },
        evidence: p.evidence || p.candidate?.evidence || '',
        evidenceOrigin: p.evidenceOrigin || '',
        mailDate: p.mailDate?.toDate ? p.mailDate.toDate().toISOString() : (p.mailDate || ''),
        targetCount: p.targetCount ?? p.candidate?.targetCount,
      });
    } else if (choice === 'separate') {
      await saveItem(cand, {
        source: 'mail',
        evidence: p.evidence || p.candidate?.evidence || '',
        evidenceOrigin: p.evidenceOrigin || '',
        mailDate: p.mailDate?.toDate ? p.mailDate.toDate().toISOString() : (p.mailDate || ''),
      });
    }
    if (fb && state.authUser) {
      await fb.deleteDoc(fb.doc(fb.db, 'users', state.authUser.uid, 'pendingConfirmations', pid)).catch(() => {});
    }
    state.pending = state.pending.filter(x => x.id !== pid);
    render();
  });
  $$('[data-link-folder]').forEach(b => b.onclick = () => {
    if (Date.now() - lastLinkDragEndedAt < 600) return;
    state.linkFolder = b.dataset.linkFolder;
    state.linkDraftUrl = '';
    state.view = 'linkFolder';
    render();
  });
  $$('[data-link-add]').forEach(b => b.onclick = () => {
    state.linkEditId = null;
    state.linkDraft = null;
    state.linkEditBase = null;
    state.linkDraftUrl = $('#linkPaste')?.value.trim() || state.linkDraftUrl || '';
    state.view = 'linkEdit';
    render();
  });
  const linkPaste = $('#linkPaste');
  if (linkPaste) linkPaste.onkeydown = e => {
    if (e.key === 'Enter') {
      state.linkDraftUrl = linkPaste.value.trim();
      state.linkEditId = null;
      state.linkDraft = null;
      state.linkEditBase = null;
      state.view = 'linkEdit';
      render();
    }
  };
  $$('[data-link-edit]').forEach(b => b.onclick = () => {
    state.linkEditId = b.dataset.linkEdit;
    state.linkDraft = null;
    state.linkEditBase = structuredClone(links.find(x => x.id === b.dataset.linkEdit) || null);
    state.view = 'linkEdit';
    render();
  });
  $$('[data-link-delete]').forEach(b => b.onclick = async () => {
    const l = links.find(x => x.id === b.dataset.linkDelete);
    if (!l) return;
    await saveLink({ ...l, deletedAt: new Date().toISOString() }, { base: structuredClone(l) });
    toast('削除しました');
    render();
  });
  $$('[data-link-pick-image]').forEach(b => b.onclick = e => {
    e.preventDefault();
    readLinkDraft();
    $('#fileInput').click();
  });
  $$('[data-link-image-delete]').forEach(b => b.onclick = () => {
    readLinkDraft();
    state.linkDraft.previewImage = '';
    state.linkDraft.previewManual = true;
    state.linkDraft.previewStatus = 'manual';
    render();
  });
  $$('[data-link-image-url-apply]').forEach(b => b.onclick = () => {
    const url = $('#linkImageUrlInput')?.value.trim();
    if (!url) { toast('画像URLを入力してください'); return; }
    readLinkDraft();
    state.linkDraft.previewImage = url;
    state.linkDraft.previewManual = true;
    state.linkDraft.previewStatus = 'manual';
    render();
  });
  $$('[data-link-save]').forEach(b => b.onclick = async () => {
    readLinkDraft();
    const l = structuredClone(state.linkDraft || blankLink());
    l.url = normalizeLinkUrl(l.url);
    if (!l.url) { toast('URLを入力してください'); return; }
    l.folder = l.folder || 'イベント・ショップ';
    b.disabled = true;
    b.textContent = '保存中';
    await fetchLinkPreview(l);
    const saved = await saveLink(l, { base: state.linkEditBase });
    state.linkEditBase = null;
    state.linkFolder = saved.folder;
    state.linkDraftUrl = '';
    state.linkDraft = null;
    state.view = 'linkFolder';
    state.replaceNextNav = true;
    render();
  });
  bindLongPress();
  bindGoodsDrag();
  bindLinkDrag();
  let touchX = null, touchY = null;
  const cal = $('#calendar');
  if (cal) {
    cal.ontouchstart = e => { touchX = e.touches[0].clientX; touchY = e.touches[0].clientY; };
    cal.ontouchend = e => {
      const dx = e.changedTouches[0].clientX - touchX;
      const dy = e.changedTouches[0].clientY - touchY;
      // 縦スクロールでは月を送らない。横がはっきり勝つ場合だけ。
      if (Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(dy) * 1.5) {
        state.month = addMonths(state.month, dx < 0 ? 1 : -1);
        render();
      }
    };
  }
  // v107: 3画面の横スワイプ。カレンダー内は月送り、入力欄・オーバーレイ・
  // 画面端（戻るジェスチャ）は対象外。長押しは移動で既に取り消される。
  const appRoot = $('#app');
  if (appRoot && state.view === 'main') {
    let swipeStart = null;
    appRoot.ontouchstart = e => {
      if (e.touches.length !== 1) { swipeStart = null; return; }
      const t = e.touches[0];
      swipeStart = {
        x: t.clientX, y: t.clientY, at: Date.now(),
        inCalendar: !!e.target.closest('#calendar'),
        inFormControl: !!e.target.closest('input, textarea, select, .bottom-nav'),
        edge: t.clientX < 24 || t.clientX > window.innerWidth - 24,
      };
    };
    appRoot.ontouchend = e => {
      if (goodsDrag?.dragging || Date.now() - lastGoodsDragEndedAt < 600 || linkDrag?.dragging || Date.now() - lastLinkDragEndedAt < 600) { swipeStart = null; return; }
      const start = swipeStart;
      swipeStart = null;
      if (!start || start.edge || window.innerWidth > 899) return;
      const t = e.changedTouches[0];
      const target = tabSwipeTarget({
        tab: state.tab,
        dx: t.clientX - start.x,
        dy: t.clientY - start.y,
        durationMs: Date.now() - start.at,
        inCalendar: start.inCalendar,
        inFormControl: start.inFormControl,
        overlayOpen: state.overlayOpen,
        view: state.view,
      });
      if (!target) return;
      cancelActiveLongPress(true);
      state.tab = target;
      state.view = 'main';
      render();
    };
    appRoot.ontouchcancel = () => { swipeStart = null; };
  }
}

// 登録・編集の保存。フォームで見た項目は confirmedKeys、本人が直した項目は manualKeys として
// 共通入口へ渡す。既存更新でも別商品名・手入力項目は書き換わらない。
async function saveCandidates() {
  const single = state.candidates?.length === 1;
  const entries = (state.candidates || [])
    .map((item, idx) => ({ item, idx }))
    .filter(({ idx }) => single || document.querySelector(`[data-candidate="${idx}"]`)?.checked);
  for (const { item: raw, idx } of entries) {
    const i = single ? readForm(raw) : normalizeItem(raw);
    const orig = state.originalCandidates?.[idx] ? normalizeItem(state.originalCandidates[idx]) : null;
    if (orig && single) {
      const diff = {};
      for (const f of ITEM_FIELDS.filter(f => f.correction)) {
        if (!valuesEqual(orig[f.key], i[f.key])) diff[f.key] = { from: orig[f.key], to: i[f.key] };
      }
      if (Object.keys(diff).length) { settings.corrections.push(diff); persistSettings(); }
    }
    if (i.image) i.themeColor = await themeFromImage(i.image);
    const formKeys = ITEM_FIELDS.filter(f => f.form).map(f => f.key).concat(['method', 'allDay', 'image', 'themeColor']);
    const userEditedKeys = single && orig
      ? formKeys.filter(k => !valuesEqual(orig[k], i[k]))
      : single && !state.editing
        ? formKeys.filter(k => !isEmptyValue(FIELD_BY_KEY[k], i[k]))
        : [];
    const dup = state.editing ? null : duplicateOf(i, items);
    if (dup && state.duplicateChoices[idx] === 'update') {
      const candidate = {};
      for (const k of formKeys) candidate[k] = i[k];
      candidate.id = dup.id;
      await saveItem({ ...dup, ...candidate }, {
        base: dup, source: 'manual', candidate,
        manualKeys: userEditedKeys,
        confirmedKeys: formKeys.filter(k => !userEditedKeys.includes(k)),
      });
    } else if (state.editing) {
      const changed = diffItemKeys(state.editBase, i);
      await saveItem(i, { base: state.editBase, manual: true, manualKeys: changed });
    } else if (single) {
      const clearedKeys = orig
        ? ITEM_FIELDS.filter(f => !isEmptyValue(f, orig[f.key]) && isEmptyValue(f, i[f.key])).map(f => f.key)
        : [];
      await saveItem(i, {
        manual: true,
        manualKeys: [...new Set([...userEditedKeys, ...clearedKeys])],
        confirmedKeys: formKeys.filter(k => !userEditedKeys.includes(k)),
      });
    } else {
      // 複数候補は抽出値のまま登録する。手入力として記録しないので後から補完できる
      await saveItem(i, { manual: true, manualKeys: [], confirmedKeys: formKeys });
    }
  }
  pickedImage = '';
  pickedFile = null;
  attachMenuOpen = false;
  state.editBase = null;
  state.registerDraft = null;
  state.view = 'main';
  state.tab = 'goods';
  state.replaceNextNav = true;
  toast(state.editing ? '保存しました' : '登録しました');
  state.editing = false;
  render();
}

// ---------- 書き出し・読み込み ----------
function exportData() {
  const payload = {
    version: 2,
    exportedAt: new Date().toISOString(),
    items: items.map(exportItem),
    links,
    // APIキー・Firebase設定は端末内だけのものなので書き出さない
    settings: { notification: settings.notification, filters: settings.filters, linkFolderOrder: settings.linkFolderOrder || [] },
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'goods-log.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
function normalizeImportedSettings(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  if (raw.notification && typeof raw.notification === 'object') {
    const lead = v => ({ y: +v?.y || 0, mo: +v?.mo || 0, d: +v?.d || 0, h: +v?.h || 0, mi: +v?.mi || 0 });
    out.notification = {
      enabled: !!raw.notification.enabled,
      sale: lead(raw.notification.sale),
      delivery: lead(raw.notification.delivery),
      local: lead(raw.notification.local),
    };
  }
  if (raw.filters && typeof raw.filters === 'object') {
    const list = (v, fallback) => {
      const arr = Array.isArray(v) ? [...new Set(v.map(x => String(x).trim()).filter(Boolean))] : [];
      return arr.length ? arr : structuredClone(fallback);
    };
    out.filters = {
      status: list(raw.filters.status, DEFAULT_FILTERS.status),
      method: list(raw.filters.method, DEFAULT_FILTERS.method),
    };
  }
  if (Array.isArray(raw.linkFolderOrder)) {
    out.linkFolderOrder = [...new Set(raw.linkFolderOrder.map(x => String(x || '').trim()).filter(Boolean))];
  }
  return Object.keys(out).length ? out : null;
}
async function importData(file) {
  const j = JSON.parse(await file.text());
  if (!j || !Array.isArray(j.items)) throw new Error('items missing');
  const byId = new Map();
  for (const raw of j.items) { const item = importItem(raw); byId.set(item.id, item); }
  const importedItems = [...byId.values()];
  const importedLinks = Array.isArray(j.links) ? j.links.map(normalizeLink) : null;
  const importedSettings = normalizeImportedSettings(j.settings);
  const lines = [
    `グッズ ${importedItems.length}件を読み込みます。`,
    `現在のグッズ ${items.length}件と置き換えます。`,
  ];
  if (importedLinks) lines.push(`リンク ${importedLinks.length}件も置き換えます（現在 ${links.length}件）。`);
  if (importedSettings) lines.push('通知・フィルター設定も復元します。');
  lines.push('よろしいですか？');
  if (!confirm(lines.join('\n'))) return false;
  // 読み込みも共通入口を通す。同じIDでも別商品に置き換わる候補は既存を守る
  const nextItems = [];
  for (const imported of importedItems) {
    const existing = items.find(i => i.id === imported.id) || null;
    const result = admitWrite(existing, { ...imported }, 'restore');
    nextItems.push(result.item || existing || imported);
  }
  const importedIds = new Set(importedItems.map(i => i.id));
  const removed = items.filter(i => !importedIds.has(i.id) && !i.deletedAt)
    .map(i => ({ ...i, deletedAt: new Date().toISOString() }));
  items = [...nextItems, ...removed];
  if (importedLinks) links = importedLinks;
  if (importedSettings) {
    if (importedSettings.notification) settings.notification = importedSettings.notification;
    if (importedSettings.filters) settings.filters = importedSettings.filters;
    if (importedSettings.linkFolderOrder) settings.linkFolderOrder = importedSettings.linkFolderOrder;
    persistSettings();
  }
  persistItems();
  persistLinks();
  for (const i of items) void cloudSave(i);
  if (importedLinks) for (const l of links) void cloudSaveLink(l);
  if (importedSettings?.notification) void saveNotificationSettings(false);
  toast(`読み込みました（グッズ${nextItems.length}件）`);
  render();
  return true;
}

// ---------- 起動 ----------
function init() {
  // v99: 新版切替の再読み込み前に保存した表示位置を戻す（見た目・並びは変えない）
  let restoreScrollY = 0;
  try {
    const saved = JSON.parse(sessionStorage.getItem('gl-ui-restore') || 'null');
    sessionStorage.removeItem('gl-ui-restore');
    if (saved) {
      if (['home', 'goods', 'summary'].includes(saved.tab)) state.tab = saved.tab;
      if (saved.month?.y && saved.month?.mo) state.month = saved.month;
      if (saved.summaryMonth?.y && saved.summaryMonth?.mo) state.summaryMonth = saved.summaryMonth;
      if (saved.view === 'detail' && saved.detailId
        && items.some(x => x.id === saved.detailId && !x.deletedAt)) {
        state.view = 'detail';
        state.detailId = saved.detailId;
      }
      restoreScrollY = Number(saved.scrollY) || 0;
      navStack = [navSnapshot()];
      navIndex = 0;
    }
  } catch { /* ignore */ }
  try { history.replaceState({ glNav: 0, snap: navStack[0] }, ''); } catch { /* ignore */ }
  window.addEventListener('popstate', onPopState);
  // v99: 操作したかどうか（新版切替の再読み込み可否に使う）
  const bootAt = Date.now();
  let userInteracted = false, interactedSinceResume = false, lastResumeAt = 0, hiddenAt = 0;
  const markInteracted = () => { userInteracted = true; interactedSinceResume = true; };
  document.addEventListener('pointerdown', markInteracted, true);
  document.addEventListener('keydown', markInteracted, true);
  document.addEventListener('wheel', markInteracted, { capture: true, passive: true });
  document.addEventListener('pointerdown', () => { pointerDownCount++; }, true);
  const pointerDone = () => {
    pointerDownCount = Math.max(0, pointerDownCount - 1);
    if (!pointerDownCount) { setTimeout(flushPendingSyncRender, 0); try { schedulePendingSwReload(); } catch { /* 初期化前 */ } }
  };
  document.addEventListener('pointerup', pointerDone, true);
  document.addEventListener('pointercancel', pointerDone, true);
  document.addEventListener('contextmenu', e => {
    if (e.target.closest('[data-longpress],[data-link-longpress],[data-day]')) e.preventDefault();
  });
  $('#fileInput').addEventListener('change', async e => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    pickedImage = await compressImage(f);
    if (state.view === 'linkEdit' && state.linkDraft) {
      readLinkDraft();
      state.linkDraft.previewImage = pickedImage;
      state.linkDraft.previewManual = true;
      state.linkDraft.previewStatus = 'manual';
      render();
    } else if (state.view === 'confirm' && state.candidates?.length === 1) {
      state.candidates[0] = readForm(state.candidates[0]);
      state.candidates[0].image = pickedImage;
      state.candidates[0].themeColor = await themeFromImage(pickedImage);
      render();
    } else if (state.view === 'register') {
      captureDrafts();
      render();
    }
  });
  document.addEventListener('click', e => {
    if (!attachMenuOpen || e.target.closest('.attach-wrap')) return;
    attachMenuOpen = false;
    const menu = $('[data-attach-menu]');
    if (menu) menu.hidden = true;
    $('[data-attach-toggle]')?.setAttribute('aria-expanded', 'false');
  });
  $('#docInput').addEventListener('change', async e => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    if (f.size > 10 * 1024 * 1024) { toast('ファイルは10MBまでにしてください'); return; }
    try {
      if (/^image\//.test(f.type)) {
        pickedImage = await compressImage(f);
      } else if (/^text\//.test(f.type) || /\.(txt|eml|csv|md)$/i.test(f.name)) {
        pickedFile = { name: f.name, mimeType: f.type || 'text/plain', data: '', text: await f.text() };
      } else {
        const data = await readFileBase64(f);
        pickedFile = { name: f.name, mimeType: f.type || 'application/pdf', data, text: null };
      }
      captureDrafts();
      render();
    } catch (err) {
      console.warn(err);
      toast('ファイルを読み込めませんでした');
    }
  });
  $('#importInput').addEventListener('change', async e => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    try { await importData(f); }
    catch (err) { console.warn(err); toast('読み込めませんでした'); }
  });
  // v99: 新版への切り替えは起動直後・前面復帰直後の操作前だけ行う。
  // スクロール中・編集中・長押し中・オーバーレイ表示中は再読み込みせず、
  // 次に前面へ戻ったときまで待つ（goods-log93で止めた「操作中の再読み込み」はしない）。
  let swRegistration = null, pendingSwReload = false, pendingSwTimer = null;
  const schedulePendingSwReload = () => {
    if (!pendingSwReload || pendingSwTimer) return;
    pendingSwTimer = setTimeout(() => {
      pendingSwTimer = null;
      if (!tryReloadForSwUpdate(Date.now() - bootAt < 30000 ? 'startup' : 'foreground')) {
        schedulePendingSwReload();
      }
    }, 1500);
  };
  const tryReloadForSwUpdate = phase => {
    if (!pendingSwReload) return false;
    const controllerUrl = navigator.serviceWorker?.controller?.scriptURL || '';
    let alreadyReloaded = false;
    try { alreadyReloaded = sessionStorage.getItem('gl-sw-reloaded-for') === swReloadKey(controllerUrl); } catch { /* ignore */ }
    const ok = shouldReloadForSwUpdate({
      phase,
      interacted: userInteracted,
      resumed: phase === 'foreground' && Date.now() - lastResumeAt < 15000,
      interactedSinceResume,
      editing: isEditingView(),
      overlayOpen: state.overlayOpen,
      pointerDown: pointerDownCount > 0,
      longPressActive: !!activeLongPress,
      alreadyReloaded,
    });
    if (!ok) return false;
    try {
      sessionStorage.setItem('gl-sw-reloaded-for', swReloadKey(controllerUrl));
      sessionStorage.setItem('gl-ui-restore', JSON.stringify({
        tab: state.tab, view: state.view, detailId: state.detailId,
        month: state.month, summaryMonth: state.summaryMonth,
        scrollY: window.scrollY || 0,
      }));
    } catch { /* ignore */ }
    location.reload();
    return true;
  };
  if ('serviceWorker' in navigator) {
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController) return;
      pendingSwReload = true;
      if (!tryReloadForSwUpdate(Date.now() - bootAt < 30000 ? 'startup' : 'foreground')) {
        schedulePendingSwReload();
      }
    });
    // 版番号付きURLにすると古い画面が古いSWしか確認しなくなるため、URLは固定する
    const swUrl = settings.firebaseConfig
      ? `sw.js?config=${encodeURIComponent(settings.firebaseConfig)}`
      : 'sw.js';
    navigator.serviceWorker.register(swUrl, { updateViaCache: 'none' })
      .then(r => {
        swRegistration = r;
        const noteWaiting = () => {
          if (!r.waiting || !navigator.serviceWorker.controller) return;
          pendingSwReload = true;
          try { r.waiting.postMessage({ type: 'SKIP_WAITING' }); } catch { /* ignore */ }
          if (!tryReloadForSwUpdate(Date.now() - bootAt < 30000 ? 'startup' : 'foreground')) {
            schedulePendingSwReload();
          }
        };
        r.addEventListener('updatefound', () => {
          const worker = r.installing;
          worker?.addEventListener('statechange', () => {
            if (worker.state === 'installed') noteWaiting();
          });
        });
        noteWaiting();
        return r.update().then(noteWaiting);
      }).catch(() => {});
    // v106: 待機・切り替え通知が来なくても、配信中の版が今より新しければ
    // 操作していない隙に一度だけ再読み込みして新版へ切り替える。
    fetch('sw.js', { cache: 'no-store' }).then(r => r.ok ? r.text() : '')
      .then(text => {
        if (parseSwVersion(text) > VERSION) {
          pendingSwReload = true;
          if (!tryReloadForSwUpdate('startup')) schedulePendingSwReload();
        }
      }).catch(() => {});
  }
  // v99: 前面へ戻ったらサーバーの最新を取り直し、新版があれば操作前に切り替える
  const onForeground = () => {
    lastResumeAt = Date.now();
    interactedSinceResume = false;
    void refreshGoodsFromServer();
    if (swRegistration) void swRegistration.update().catch(() => {});
    tryReloadForSwUpdate('foreground');
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { hiddenAt = Date.now(); return; }
    if (document.visibilityState === 'visible' && hiddenAt) onForeground();
  });
  window.addEventListener('pageshow', e => { if (e.persisted) onForeground(); });
  window.addEventListener('online', () => { void refreshGoodsFromServer(true); });
  window.addEventListener('focus', () => { void refreshGoodsFromServer(); });
  // v114: 開いたままでもサーバー最新へそろい続けるよう、表示中は定期的に取り直す
  setInterval(() => {
    if (document.visibilityState === 'visible') void refreshGoodsFromServer();
  }, 60000);
  persistSettings();
  // v160: 同期設定がある場合はサーバー最新まで古い画面を出さない。
  startupHold160 = shouldHoldStartup160(!!settings.firebaseConfig, false, 0);
  if (startupHold160) {
    startupHoldTimer160 = setTimeout(releaseStartupHold160, 6000);
  }
  render();
  if (restoreScrollY) window.scrollTo({ top: restoreScrollY, left: 0, behavior: 'instant' });
  void initFirebase();
  void refreshGeminiModel();
}
if (hasDOM) init();

export {
  VERSION, ITEM_FIELDS, FIELD_BY_KEY, STATUS_RANK,
  admitWrite, nameCompatible, renameAllowed, nameCore, isGenericName, extractIssue, extractVolume,
  normalizeItem, blankItem, exportItem, importItem, toCloud, fromCloud,
  mergeCloudItem, reconcileCloudItems, shouldReloadForSwUpdate, shouldHoldStartup160, swReloadKey, parseSwVersion, duplicateOf, detailRows, nextEvent, relevantDate, shouldSyncRender,
  calendarEventsFor, summaryBucket, monthTotalsFor, workTotalsFor,
  reminderLabel, priceLabel, itemTotalValue, validDeliveryText, isVagueDeliveryText,
  findEvidenceDate, evidenceDates, resolveGeminiSuccessor, isEligibleGeminiModel, longPressMoved, longPressContextMenuAllowed, tabSwipeTarget,
  normalizeLink, dateKey, firstUrlInText, isBlockedLinkUrl, plainSearchUrl,
  goodsGroups, goodsSortCompare, goodsGroupInfo, completedGoodsDate, normalizeSearchText, searchText,
  manualOrderCompare, dragInsertIndex, mergeVisibleOrder,
  screenKey147, scrollOnScreenChange147,
  defaultGoodsOrder, orderGoodsGroup, goodsWorkKey, goodsOrderKey, clusterSameCheckoutOrder,
  goodsBundleKey, bundleGoodsCards, bundleMembersOf, orderCompletedUndatedGroup,
  dominantColorFromPixels, gradientForColor, themeStyle, xContentFromApi, pageContentFromHtml, deterministicPriceFromText, parseExtractedJson, selectExtractedForTarget, splitTargets, mapExtractedToTargets, sanitizeLinkExtracted, sanitizeExtracted, knownPlacesFromItems, resolveKnownPlace, monthKey, jstParts, jstToISO, fromLocalInput,
};
