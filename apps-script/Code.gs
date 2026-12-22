/**
* Goods Log - Apps Script background worker（2026-12-20 書き直し）
*
* 役割（5分おきトリガー runGoodsLogWorker）:
* 1. 通知（販売開始 / 配送予定 / 現地日時）→ FCM
* 2. 新着メール取り込み（Gmail → Gemini抽出 → admitWrite_ → Firestore）
* 3. 情報検索 / 画像検索（商品ページ特定 → 抽出 → admitWrite_ → 保存。
* 検索と反映は同じ実行で続ける。候補集めで終わらせない）
* 4. 過去メール再取り込み（未到着だけ）
* 重い工程は1回の実行で最大2つ。ログには実際に増えた・変わったものだけ書く
* （試行・候補・確認を完了と数えない）。
*
* 書き込みの共通入口:
* グッズ内容への書き込みは全経路（manual / mail / search / image / restore）
* admitWrite_(existing, candidate, source, evidence) 1つを通す。
* 判定は3段: 対象特定 → 根拠確認 → 採用。
* 処理済みメール・確認待ち・通知済み・補完の次回時刻などの簿記は
* グッズ内容ではないので入口の外で書く。
*
* Firestore契約（フロントと共有。現行形式互換）:
* users/{USER_UID}/goods/{goodsId} グッズ本体（ITEM_FIELDS相当）
* users/{USER_UID}/settings/app 通知設定など
* users/{USER_UID}/devices/{deviceId} { fcmToken, platform, notificationsEnabled}
* users/{USER_UID}/pendingConfirmations/{id} 確認待ち
* users/{USER_UID}/processedMails/{mailId} 処理済みメール
*
* 秘密情報はコードに書かず Script Properties から読むだけ。
* 日付の意味:
* 販売開始 = 発売日。予約開始/販売開始/受注開始の明記があればそちら。
* 期間表記は開始側だけ。締切・終了は入れない。
* 購入日 = 注文日。まとめ発送で変わったら最新メールで更新する。
* 配送予定 = お届け予定等の明記がある具体日だけ。発売日・発送予定日・
* 曖昧時期（上旬/中旬/下旬/月中/月末/年内/年月だけ）は入れない。
* 日付だけ根拠なら時刻を付けない（09:00を作らない）。Asia/Tokyoの日付。
*/

/* ============================== 設定 ============================== */

// Script Properties の名前（現行契約のまま。値はここに書かない）
var CONFIG_KEYS = {
  FIREBASE_PROJECT_ID: 'FIREBASE_PROJECT_ID',
  USER_UID: 'USER_UID',
  SERVICE_ACCOUNT_EMAIL: 'SERVICE_ACCOUNT_EMAIL',
  SERVICE_ACCOUNT_PRIVATE_KEY: 'SERVICE_ACCOUNT_PRIVATE_KEY',
  GEMINI_API_KEY: 'GEMINI_API_KEY',
  GEMINI_MODEL: 'GEMINI_MODEL',
  GEMINI_WORKER_MODEL: 'GEMINI_WORKER_MODEL',
  GEMINI_MODEL_RESOLVED: 'GEMINI_MODEL_RESOLVED',
  GEMINI_MODEL_RESOLVED_FOR: 'GEMINI_MODEL_RESOLVED_FOR',
  GEMINI_WORKER_MODEL_RESOLVED: 'GEMINI_WORKER_MODEL_RESOLVED',
  GEMINI_WORKER_MODEL_RESOLVED_FOR: 'GEMINI_WORKER_MODEL_RESOLVED_FOR',
  GEMINI_MODELS_CHECKED_AT: 'GEMINI_MODELS_CHECKED_AT',
  GEMINI_MODELS_RESOLVER: 'GEMINI_MODELS_RESOLVER',
  TIME_ZONE: 'TIME_ZONE',
  LAST_GMAIL_CHECK_EPOCH: 'LAST_GMAIL_CHECK_EPOCH',
  RUNTIME_DATE: 'RUNTIME_DATE',
  RUNTIME_MS_TODAY: 'RUNTIME_MS_TODAY',
  RESET_IN_PROGRESS: 'RESET_IN_PROGRESS',
  FETCH_PENDING: 'FETCH_PENDING_JSON',
  FETCH_BLOCKED_HOSTS: 'FETCH_BLOCKED_HOSTS_JSON',
  FETCH_COUNT_DAY188: 'FETCH_COUNT_DAY188',
  FETCH_QUOTA_BLOCKED_UNTIL188: 'FETCH_QUOTA_BLOCKED_UNTIL188'
};

var MAX_STAGES_PER_RUN = 2; // 重い工程は1回最大2つ
var SECOND_STAGE_START_LIMIT_MS = 60 * 1000; // 2工程目を始める期限
var DAILY_RUNTIME_SOFT_LIMIT_MS = 75 * 60 * 1000; // 超えたら通知以外は間引く
var DEFAULT_WORKER_MODEL = 'gemini-3.5-flash-lite'; // 日常モデルはFlash-Lite系
var DEFAULT_MANUAL_MODEL = 'gemini-helium'; // 手動は高性能系の最新へ追随（146）
// v147: 自前上限120回/日は本当の上限（Flash Lite系500回・高性能系20回、
// AI Studio画面で確認）と合っておらず、自己制限で休止していた。
// 上限はモデル系統に合わせて決める（geminiDailyLimit_）。新モデルへ
// 追随（146）しても、系統で上限が付いてくる。
var GEMINI_429_BACKOFF_MINUTES = [1, 2, 5, 10]; // v148: 60/500での429は1分あたり制限。短く待って再開する
var MIN_IMAGE_MAX_DIMENSION = 300;
var MIN_IMAGE_MIN_DIMENSION = 180;
var MANUAL_GEMINI_RUN = false; // 手動実行だけ間隔を待たない
// v107: UrlFetchAppには取得タイムアウトが無い。1実行の取得予算と、
// 取得前記録＋中断ホスト除外で、応答のないホストに全体を止めさせない。
var FETCH_BUDGET_MS_PER_RUN = 120 * 1000;
var FETCH_RUN_SOFT_LIMIT_MS = 240 * 1000;
// v158: 1件が取得予算を使い切って残りが開始されない形を止める。
// 対象ごとに取得時間・経過時間の枠を分け、枠を使い切ったら次回へ
// 回して次の対象を開始する（全体予算は上の2つで守る）。
var FETCH_BUDGET_MS_PER_ITEM158 = 12 * 1000; // v166: 1件を小さくし全対象を開始させる
var FETCH_WALL_MS_PER_ITEM158 = 25 * 1000; // v166
var FETCH_BLOCK_INTERRUPTED_MS = 6 * 60 * 60 * 1000;
var FETCH_RUN_STATE = null;
// v188: 取得予算は時間だけだった。5分おきに最大16件の第一波を
// 件をまたいで開くため、時間内でもUrlFetchの1日上限を使い切った。
// 取得回数を共通入口で数え、1実行・1件・1日の上限を守る。
// v189: 188の「1日6000回」は根拠のない低い自己制限だった（v147の
// Gemini120回/日と同じ誤り）。本当の上限は無料アカウントで
// 1日20,000回。補完だけでなくFirestore・Gemini・通知・トークン等
// 全てのUrlFetchを同じカウンタで数え、補完は「20,000回から、
// その日の残り時間に必須処理が使う分だけを差し引いた残り」まで
// 使える。必須分の見積もり（コードから数えた最大値）:
//  1実行（5分おき・1日288回）あたり
//   通知設定の読み取り1＋通知の範囲検索3＋グッズ一覧1＝5回
//   メール工程1つ（再試行検索2＋処理済み確認2＋処理済み記録2
//    ＋グッズ反映1＋Gemini1）＝最大8回
//   合計13回/実行。加えてトークン更新（50分キャッシュ）と
//   Geminiモデル一覧（1日1回）。
// 残り時間分だけを差し引くので、時刻が進むほど差し引きは減り、
// 1日の終わりには20,000回ギリギリまで補完に使える。
// v190: 189の1実行80回固定は、5分おきだと1日23,040回になり、
// 早い時間に使い切って後半止まる配分だった。1日の補完枠
// （20,000回から必須分を差し引いた残り）を、その日の残り実行数
// （5分おき）で割って、その実行で使える回数を決める。開始時点の
// 例: 補完枠約16,226回 ÷ 残り288回 ＝ 1実行56回。使わなかった分は
// 残り枠に残るため、次回以降の配分がその分だけ増える（繰り越し）。
// 開始件数は配分 ÷ 1件10回（切り上げ）。ただし1実行の時間枠
// （壁時計240秒 ÷ 1件25秒 ＝ 10件）を超えて開始しても処理が
// 終わらず、開いた応答が無駄になるため、開始は時間枠でも切る。
// v192: UrlFetch上限の休止は、根拠のない固定時刻（翌太平洋深夜）
// まで止め続けていた。必須取得（Firestore・Gemini・トークン・
// モデル一覧・FCM）が応答を返した時点でUrlFetch自体は復活して
// いるため、その時点で休止を解除し保存も消す。上限エラーが
// 再発したら再び休止し、次回確認は本人指示の1時間おきに合わせ
// 1時間後とする。同じ実行の中で立てた休止は、その実行の必須取得
// 成功では解除しない（解除と再発を同じ実行で繰り返さない）。
// v191: 補完枠は1日15,000回で調整する（本人指示）。必須分の最大
// 約3,774回と合わせても約18,774回で、上限20,000回まで約1,226回
// 余る。15,000回は補完だけの枠なので、必須取得と混ざらないよう
// 補完分を別に数える。均等配分（残り実行数で割り、使わなかった分
// は後へ回す）は190のまま。開始時点は15,000÷288＝1実行52回、
// 開始は52÷1件10回の切り上げで6件。
var URLFETCH_DAILY_LIMIT189 = 20000;
var COMPLEMENT_FETCH_DAILY_LIMIT191 = 15000;
var ESSENTIAL_FETCH_PER_RUN189 = 13;
var FETCH_COUNT_PER_ITEM188 = 10;

var MAIL_SEARCH_TERMS = [
  '注文', 'ご注文', '発送', '配送', '配達', 'お届け', '到着',
  '予約', '受注', '当選', '抽選', '支払い', '申込', '申し込み', '申込み',
  'チケット', '入場', '交換', '発券', '受取', '受け取り', '店頭',
  'order', 'shipped', 'shipping', 'delivery', 'delivered',
  'reservation', 'ticket', 'lottery', 'payment'
];

/** 初回に1回だけ手動実行する。5分トリガーを作り直し、既定値を入れる。 */
function setup() {
  var props = PropertiesService.getScriptProperties();
  var defaults = {};
  defaults[CONFIG_KEYS.GEMINI_MODEL] = DEFAULT_MANUAL_MODEL;
  defaults[CONFIG_KEYS.GEMINI_WORKER_MODEL] = DEFAULT_WORKER_MODEL;
  defaults[CONFIG_KEYS.TIME_ZONE] = 'Asia/Tokyo';
  Object.keys(defaults).forEach(function (key) {
      if (!props.getProperty(key)) props.setProperty(key, defaults[key]);
  });
  if (!props.getProperty(CONFIG_KEYS.LAST_GMAIL_CHECK_EPOCH)) {
    // 初回は「今から先」だけを見る（過去メール遡りは停止済み）。
    props.setProperty(CONFIG_KEYS.LAST_GMAIL_CHECK_EPOCH,
      String(Math.floor(Date.now() / 1000)));
  }
  ScriptApp.getProjectTriggers().forEach(function (trigger) {
      if (trigger.getHandlerFunction() === 'runGoodsLogWorker') {
        ScriptApp.deleteTrigger(trigger);
    }
  });
  ScriptApp.newTrigger('runGoodsLogWorker').timeBased().everyMinutes(5).create();

  var missing = missingRequiredProperties_();
  Logger.log('5分おきトリガーを作成しました。');
  if (missing.length) {
    Logger.log('未設定の Script Properties: ' + missing.join(', '));
  } else {
    Logger.log('必須プロパティは揃っています。validateConfig() で接続確認できます。');
  }
}

/** 設定と接続を確認する。メールは処理しない。 */
function validateConfig() {
  var missing = missingRequiredProperties_();
  if (missing.length) {
    Logger.log('未設定: ' + missing.join(', '));
    return { ok: false, missing: missing};
  }
  var token = getGoogleAccessToken_();
  Logger.log('サービスアカウントのアクセストークン取得: ' + (token? 'OK': 'NG'));
  Logger.log('通知設定: ' + JSON.stringify(getNotificationSettings_()));
  resolveGeminiModels_(true);
  var worker = workerModel_();
  Logger.log('日常モデル: ' + worker + '（本日 ' + geminiUsageToday_(worker) +
    '/' + geminiDailyLimit_(worker) + '回）');
  Logger.log('手動・高精度モデル: ' + manualModel_());
  return { ok:!!token, missing: []};
}

function missingRequiredProperties_() {
  var props = PropertiesService.getScriptProperties();
  return [
    CONFIG_KEYS.FIREBASE_PROJECT_ID,
    CONFIG_KEYS.USER_UID,
    CONFIG_KEYS.SERVICE_ACCOUNT_EMAIL,
    CONFIG_KEYS.SERVICE_ACCOUNT_PRIVATE_KEY,
    CONFIG_KEYS.GEMINI_API_KEY
  ].filter(function (key) { return!props.getProperty(key);});
}

function prop_(key) {
  return PropertiesService.getScriptProperties().getProperty(key) || '';
}

function timeZone_() {
  return prop_(CONFIG_KEYS.TIME_ZONE) || 'Asia/Tokyo';
}

/* ============================== core: 項目と正規化 ============================== */

// グッズ内容の項目（Firestore名）。フロント ITEM_FIELDS の cloud 名と同一。
var GOODS_FIELDS = [
  'name', 'work', 'price', 'quantity', 'imageUrl', 'imageData', 'imageStatus', 'themeColor',
  'purchaseMethod', 'status', 'saleStartAt', 'purchaseDate', 'deliveryDate',
  'deliveryEstimateText', 'localDateTime', 'localEndDateTime', 'allDay',
  'place', 'shop', 'orderNumber', 'sourceUrl', 'reminderMinutes', 'memo',
  'sourceMailId', 'sortOrder', 'createdAt', 'updatedAt', 'deletedAt', 'manualFields', 'provenance'
];
var DATE_ONLY_FIELDS = { purchaseDate: true, deliveryDate: true};
var STATUS_RANK = { planned: 0, waiting: 1, purchased: 2, arrived: 3};
// manualFields のキーはフロント側キーで記録されることがあるので両方読む
var MANUAL_FIELD_ALIASES = {
  image: 'imageUrl', method: 'purchaseMethod', purchaseAt: 'purchaseDate',
  deliveryAt: 'deliveryDate', deliveryText: 'deliveryEstimateText',
  eventAt: 'localDateTime', eventEndAt: 'localEndDateTime', mailId: 'sourceMailId'
};

function normalizeText_(value) {
  return String(value == null? '': value).normalize('NFKC').trim();
}

/** 比較用キー: 空白・記号を落として小文字化する。 */
function nameKey_(value) {
  return normalizeText_(value).toLowerCase()
  .replace(/[\s　・:：!！?？「」『』\[\]()（）\-_~〜.,、。/\\|｜'"&＆+＋*＊#＃@＠]/g, '');
}

/**
 * v122: 場所・イベント名の表記ゆれ統一（フロントと同仕様）。
 * 読み取りのときに既に登録されてる場所の一覧を一緒に渡し、新しく
 * 読んだ場所が既存のどれかと同じ場所・同じイベントなら、その表記に
 * 寄せる。どれとも違うなら材料の表記のまま。材料に場所が無ければ
 * 一覧から作らない。既存の登録（手入力含む）自体は書き換えない。
 */
function placeLabel_(place) {
  var raw = String(place || '').trim();
  if (!raw) return '';
  var rest = raw.replace(/https?:\/\/[^\s<>"']+/gi, '')
    .replace(/^[\s\-–—:：|｜]+|[\s\-–—:：|｜]+$/g, '').trim();
  return rest;
}
function knownPlacesFromGoods_(goodsList) {
  var stats = {};
  var order = [];
  (goodsList || []).forEach(function (goods, idx) {
    if (!goods || goods.deletedAt) return;
    var label = placeLabel_(goods.place);
    if (!label || label === 'マップ' || label === 'リンク' ||
        label.length > 80) return;
    if (!stats[label]) {
      stats[label] = { label: label, count: 0, manualCount: 0, first: idx };
      order.push(label);
    }
    stats[label].count++;
    if (manualFieldSet_(goods).place) stats[label].manualCount++;
  });
  return order.map(function (label) { return stats[label]; })
    .sort(function (a, b) {
      return (b.manualCount > 0) - (a.manualCount > 0) ||
        b.count - a.count || a.first - b.first;
    })
    .slice(0, 40)
    .map(function (x) { return x.label; });
}
function placeCoreLabel_(value) {
  return String(value || '')
    .replace(/[（(【\[][^）)】\]]*[）)】\]]/g, '').trim();
}
function placeCodeTokens_(value) {
  var m = String(value || '').normalize('NFKC').toLowerCase()
    .match(/[a-z]+\d+|\d+[a-z]+/g) || [];
  return m.sort().join(',');
}
function placeCodesConflict_(a, b) {
  var ca = placeCodeTokens_(a), cb = placeCodeTokens_(b);
  return !!(ca && cb && ca !== cb);
}
function resolveKnownPlace_(rawPlace, knownPlace, knownPlaces) {
  var raw = String(rawPlace || '').trim();
  if (!raw) return '';
  var list = [];
  (knownPlaces || []).forEach(function (v) {
    var s = String(v || '').trim();
    if (s && list.indexOf(s) < 0) list.push(s);
  });
  if (!list.length) return raw;
  var known = String(knownPlace || '').trim();
  if (known && list.indexOf(known) >= 0 &&
      !placeCodesConflict_(raw, known)) return known;
  var rawLabel = placeLabel_(raw) || raw;
  var rawKey = nameKey_(rawLabel);
  if (!rawKey) return raw;
  var usable = list.filter(function (v) {
    return !placeCodesConflict_(rawLabel, v);
  });
  var exact = usable.filter(function (v) {
    return nameKey_(placeLabel_(v) || v) === rawKey;
  });
  if (exact.length) return exact[0];
  var rawCore = nameKey_(placeCoreLabel_(rawLabel));
  if (rawCore.length >= 3) {
    var core = usable.filter(function (v) {
      return nameKey_(placeCoreLabel_(placeLabel_(v) || v)) === rawCore;
    });
    if (core.length === 1) return core[0];
    if (core.length > 1) return raw;
  }
  var prefix = usable.filter(function (v) {
    var k = nameKey_(placeLabel_(v) || v);
    var short = Math.min(k.length, rawKey.length);
    return short >= 4 && short / Math.max(k.length, rawKey.length) >= 0.6 &&
      (rawKey.indexOf(k) === 0 || k.indexOf(rawKey) === 0);
  });
  if (prefix.length === 1) return prefix[0];
  return raw;
}

var GENERIC_NAME_RE =
  /(まとめ発送予約対象商品|まとめ発送対象商品|予約対象商品|発送対象商品|対象商品|購入者限定|ご注文商品|注文商品|予約商品|発送商品)/;

/** 総称・手続き文句の名前か。商品を特定できない名前は当てない・作らない。 */
function isGenericGoodsName_(name) {
  var text = normalizeText_(name);
  if (!text) return true;
  if (GENERIC_NAME_RE.test(text)) {
    // 「【購入者限定】」が飾りとして付いただけの実商品名は総称ではない
    // （デスクマット等が補完対象から外れてしまうため）。
    // それ以外の総称文句（対象商品等）を含む名前は総称として扱う。
    var withoutBuyer = text.replace(/【購入者限定】|購入者限定/g, ' ');
    if (!GENERIC_NAME_RE.test(withoutBuyer) &&
        nameCore_(withoutBuyer).length >= 4) return false;
    return true;
  }
  // 「C109イベント」「○○イベント」だけのような、実商品を指さない名前
  if (/イベント$/.test(text) && text.length <= 12) return true;
  return false;
}

/** 号（2027年2月号 / 2月号）の判別子。無ければ null。 */
function issueDiscriminator_(name) {
  var text = normalizeText_(name);
  var m = text.match(/(\d{4})\s*年\s*(\d{1,2})\s*月号/);
  if (m) return m[1] + '-' + Number(m[2]);
  m = text.match(/(?:^|[^\d])(\d{1,2})\s*月号/);
  if (m) return 'month-' + Number(m[1]);
  return null;
}

/** 巻（第11巻 / 11巻 / vol.11 / 末尾の裸の数字）の判別子。無ければ null。 */
function volumeDiscriminator_(name) {
  var text = normalizeText_(name)
  .replace(/\d{4}\s*年\s*\d{1,2}\s*月号/g, ' ')
  .replace(/\d{1,2}\s*月号/g, ' ');
  var m = text.match(/第\s*(\d{1,3})\s*巻/) ||
    text.match(/(?:^|[\s　・:：!！?？「」『』【】\[\]()（）\-_~〜])(\d{1,3})\s*巻/) ||
    text.match(/vol\.?\s*(\d{1,3})/i);
  if (m) return Number(m[1]);
  // 「死亡遊戯で飯を食う。 11」のような末尾の裸の数字（年・価格・型番は除く）
  var bare = text
  .replace(/\d{4}\s*年/g, ' ')
  .replace(/\d[\d,]*\s*円/g, ' ')
  .replace(/[A-Za-z]\d{2,}/g, ' ')
  .replace(/[A-Za-z]\d/g, ' ');
  m = bare.match(/(?:^|[\s　・:：!！?？「」『』\[\]()（）\-_~〜.,、。/\\|｜])(\d{1,3})(?=\s*$|\s*[『「【])/);
  if (m) return Number(m[1]);
  // v134: 「作品名 4 A3タペストリー付き…」のように巻数の後に版表記が
  // 続く題名でも巻として読む（全10種・3点等の個数表記は除く）。
  m = bare.match(/[\s　](\d{1,3})[\s　]+(?![\d年月日種個点枚本円])/);
  return m ? Number(m[1]) : null;
}

// 版・特典・商品種別の判別子。両方にあって重ならなければ別商品。
var EDITION_TOKENS = [
  '特装版', '限定版', '通常版', '初回限定', '初回生産', '特典付き', '特典付',
  'アクリルスタンド', 'アクリルジオラマ', 'デスクマット', 'タペストリー',
  'クリアファイル', '缶バッジ', 'キーホルダー', 'ポスター', 'フィギュア',
  'ぬいぐるみ', 'リストバンド', '設定資料集', '画集', '小冊子', 'Tシャツ',
  '午前入場', 'アーリー入場', '一般入場'
];

function editionTokens_(name) {
  var text = normalizeText_(name);
  return EDITION_TOKENS.filter(function (token) { return text.indexOf(token) >= 0;});
}

// v111: 商品種別の判別子。作品名が合うだけでは同じ商品ではない。
// 同じ作品のBlu-ray・別グッズ等のページを、設定資料集等の商品ページとして
// 特定しないために使う。print（コミック・小説等）は既定の書籍形態として扱う。
var PRODUCT_TYPE_DEFS_ = [
  ['bluray', /blu[- ]?ray|ブルーレイ/i],
  ['dvd', /(?:^|[^a-z])dvd(?:[^a-z]|$)/i],
  ['cd', /(?:^|[^a-z])cd(?:[^a-z]|$)|サウンドトラック|ドラマcd/i],
  ['setting', /設定資料集|資料集/],
  ['artbook', /画集|イラスト集|写真集|ファンブック/],
  ['guide', /ガイドブック|公式ガイド|攻略本/],
  ['booklet', /小冊子|ブックレット|パンフレット/],
  ['deskmat', /デスクマット|マウスパッド/],
  ['acrylic-stand', /アクリルスタンド|アクスタ/],
  ['acrylic', /アクリルジオラマ|アクリルキーホルダー|アクリルブロック/],
  ['tapestry', /タペストリー/],
  ['clearfile', /クリアファイル/],
  ['badge', /缶バッジ|缶バッチ/],
  ['keyholder', /キーホルダー/],
  ['poster', /ポスター/],
  ['figure', /フィギュア|ねんどろいど/],
  ['plush', /ぬいぐるみ/],
  ['tshirt', /tシャツ/i],
  ['towel', /タオル/],
  ['sticker', /ステッカー/],
  ['card', /トレーディングカード|ブロマイド|ポストカード/],
  ['bag', /トートバッグ|ポーチ/],
  ['mug', /マグカップ|タンブラー/],
  ['calendar', /カレンダー/],
  ['fukubukuro', /福袋/],
  ['ticket', /入場券|チケット|リストバンド|午前入場|アーリー入場|一般入場/],
  ['print', /コミック|単行本|小説|文庫|新書|ムック|同人誌/]
];
function productTypes_(text) {
  var value = normalizeText_(text);
  return PRODUCT_TYPE_DEFS_.filter(function (def) {
    return def[1].test(value);
  }).map(function (def) { return def[0]; });
}
function strongProductTypes_(text) {
  return productTypes_(text).filter(function (type) {
    return type !== 'print';
  });
}
/** ページ側に、対象と重ならない強い種別が明記されているか（別商品の明示）。 */
function productTypeConflict_(goodsName, pageText) {
  var goodsTypes = productTypes_(goodsName);
  var pageTypes = strongProductTypes_(pageText);
  if (!pageTypes.length) return false;
  return !pageTypes.some(function (type) {
    return goodsTypes.indexOf(type) >= 0;
  });
}
/**
 * 種別が合わないか。対象に強い種別があるのにページ題名に無ければ、
 * 作品名だけ合う別商品ページの可能性があるため合わないものとする。
 * 対象に種別が無くページだけ強い種別（Blu-ray等）でも合わない。
 * printだけの違いは既定形態として許す。
 */
function productTypeMismatch_(goodsName, pageText) {
  var goodsTypes = strongProductTypes_(goodsName);
  var pageTypes = strongProductTypes_(pageText);
  if (!goodsTypes.length && !pageTypes.length) return false;
  if (!goodsTypes.length || !pageTypes.length) return true;
  return !goodsTypes.some(function (type) {
    return pageTypes.indexOf(type) >= 0;
  });
}

/**
* 名前の核: 版・特典・商品種別・総称の飾りと号・巻を落とした、作品・商品を指す部分。
* 核が空（「デスクマット」「予約商品」だけ等）の名前は商品を特定できない。
*/
var NAME_DECORATION_TOKENS = [
  '完全受注生産', '受注生産', '予約商品', '購入者限定', 'メロンブックス限定',
  'アニメイト限定', '限定版', '特装版', '通常版', '初回限定', '初回生産',
  '特典付き', '特典付', '有償特典', '描き下ろし', '公式', 'コミカライズ'
];
function nameCore_(name) {
  var core = nameKey_(name)
    .replace(/\d{4}年\d{1,2}月号/g, '')
    .replace(/\d{1,2}月号/g, '')
    .replace(/第\d+巻/g, '')
    .replace(/\d+巻/g, '')
    .replace(/vol\d+/g, '');
  NAME_DECORATION_TOKENS.concat(EDITION_TOKENS).forEach(function (token) {
    core = core.split(nameKey_(token)).join('');
  });
  return core.replace(/\d+$/g, '');
}

/**
* 名前の互換判定。別号・別巻・版/特典違い・別作品・別商品は互換でない。
* 核（作品・商品を指す部分）が一致するか、一方が他方を含む正式名・略称だけ互換。
* 種別語だけ・短い語1つの一致では当てない（デスクマット同士、League同士等）。
*/
function nameCompatible_(existingName, candidateName) {
  var a = normalizeText_(existingName);
  var b = normalizeText_(candidateName);
  if (!a || !b || isGenericGoodsName_(b)) return false;
  var keyA = nameKey_(a);
  var keyB = nameKey_(b);
  if (!keyA || !keyB) return false;
  if (keyA === keyB) return true;

  var issueA = issueDiscriminator_(a);
  var issueB = issueDiscriminator_(b);
  if (issueA && issueB && issueA !== issueB) return false;
  // 号のある商品に、号の無い別名を当てない（逆も同じ）
  if (!!issueA !== !!issueB) return false;
  var volA = volumeDiscriminator_(a);
  var volB = volumeDiscriminator_(b);
  if (volA !== null && volB !== null && volA !== volB) return false;
  var edA = editionTokens_(a);
  var edB = editionTokens_(b);
  if (edA.length && edB.length &&
    !edA.some(function (token) { return edB.indexOf(token) >= 0; })) return false;
  // v111: 両方に商品種別が明記され重ならなければ別商品
  // （設定資料集とBlu-ray、デスクマットとタペストリー等）。
  if (strongProductTypes_(a).length && strongProductTypes_(b).length &&
      productTypeMismatch_(a, b)) return false;

  var coreA = nameCore_(a);
  var coreB = nameCore_(b);
  // 核が無い名前（種別だけ・総称だけ）は特定できないので当てない
  if (coreA.length < 2 || coreB.length < 2) return false;
  if (coreA === coreB) return true;
  // 正式名・略称: 短い方の核が長い方の核に含まれ、短い方が十分に特徴的
  var shorter = coreA.length <= coreB.length ? coreA : coreB;
  var longer = coreA.length <= coreB.length ? coreB : coreA;
  if (shorter.length >= 3 && longer.indexOf(shorter) >= 0 &&
    shorter.length / longer.length >= 0.4) return true;
  return false;
}

/**
* 自動経路の改名として許すか。核の置き換え（別作品・別商品への改名）は許さず、
* 核を保ったまま飾りが増える正式化だけ許す。
*/
function renameAllowed_(existingName, candidateName) {
  var coreA = nameCore_(existingName);
  var coreB = nameCore_(candidateName);
  if (coreA.length < 3 || coreB.length < 3) return false;
  return coreB.indexOf(coreA) >= 0;
}

/** 作品名の互換。既存作品と違う作品名は当てない。 */

/** 作品名ではないレーベル・出版社・媒体名か。 */
function isLabelWork_(work) {
  var w = normalizeText_(work);
  if (!w) return false;
  // v133: 【グッズ-Tシャツ】のような商品カテゴリ接頭辞は作品名ではない。
  if (/^グッズ[-・]/.test(w) || /^(アパレル|雑貨|文具|書籍|コミック|グッズ)$/.test(w)) return true;
  return /(コミックス|文庫|新書|レーベル|出版社|出版|書店|ブックス|マガジン編集部|編集部|百合姫|電撃文庫|角川|一迅社|芳文社|講談社|集英社|小学館|スクウェア・エニックス|KADOKAWA)/.test(w) &&
    !/(合同誌|創作)/.test(w);
}
/** メールから新規登録してよい根拠（購入・申込・当選・発送・到着）があるか。発売案内・新刊案内だけでは登録しない。 */
function mailCreateEvidence_(evidence, candidate) {
  var text = String((evidence && evidence.mailText) || '');
  var type = evidence && evidence.mailType;
  if (type === 'order' || type === 'shipping' || type === 'delivery') return true;
  if (type === 'planned' && /(抽選|申込|申し込み|当選|落選|支払い待ち|お支払い|交換|発券|予約完了|注文完了|ご注文|購入完了)/.test(text)) return true;
  return /(ご注文ありがとう|注文を受け付け|注文完了|予約を受け付け|予約完了|申込を受け付け|申し込みを受け付け|当選|発送しました|発送のお知らせ|お届け完了|配達完了|購入完了|支払い完了|お支払いが完了)/.test(text);
}
function workCompatible_(existing, candidateWork) {
  var work = normalizeText_(candidateWork);
  if (!work || isLabelWork_(work)) return false;
  var keyB = nameKey_(work);
  if (keyB.length < 2) return false;
  var existingWork = normalizeText_(existing && existing.work);
  if (existingWork) {
    var keyA = nameKey_(existingWork);
    if (keyA === keyB) return true;
    var shorter = keyA.length <= keyB.length ? keyA : keyB;
    var longer = keyA.length <= keyB.length ? keyB : keyA;
    return shorter.length >= 3 && longer.indexOf(shorter) >= 0 &&
      shorter.length / longer.length >= 0.5;
  }
  // 既存作品が空でも、商品名の核に含まれない作品名は別作品として当てない。
  // （デスクマットに別作品名、League of HATSUBOSHIに別作品名が入った事故）
  if (work === '合同誌' || work === '創作') return true;
  var core = nameCore_(existing && existing.name);
  return core.length >= 2 && core.indexOf(keyB) >= 0;
}

function manualFieldSet_(goods) {
  var set = {};
  var raw = goods && goods.manualFields;
  if (Array.isArray(raw)) {
    raw.forEach(function (key) { set[MANUAL_FIELD_ALIASES[key] || key] = true;});
  } else if (raw && typeof raw === 'object') {
    Object.keys(raw).forEach(function (key) {
        set[MANUAL_FIELD_ALIASES[key] || key] = true;
    });
  }
  return set;
}

function isEmptyValue_(value) {
  return value === null || value === undefined ||
    (typeof value === 'string' && value.trim() === '');
}

function valuesEqual_(a, b) {
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  }
  return JSON.stringify(a) === JSON.stringify(b);
}

/* ============================== core: 日付と根拠 ============================== */

/** Date を Asia/Tokyo の年月日・時刻に分解する。 */
function jstParts_(date) {
  var shifted = new Date(date.getTime() + 9 * 60 * 60 * 1000);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes()
  };
}

/** Asia/Tokyo の日付だけの Date（その日の0時）を作る。時刻は付けない。 */
function jstDateOnly_(year, month, day) {
  return new Date(Date.UTC(year, month - 1, day, -9, 0, 0));
}

function jstDateTime_(year, month, day, hour, minute) {
  return new Date(Date.UTC(year, month - 1, day, (hour || 0) - 9, minute || 0, 0));
}

/**
* 候補の日付値を Date にする。
* '2026-12-25' / '2026年12月25日' は Asia/Tokyo の日付として扱う。
* 時刻付き文字列にタイムゾーンが無ければ Asia/Tokyo の時刻として扱う。
*/
function parseCandidateDate_(value) {
  if (!value) return null;
  if (value instanceof Date) return isNaN(value.getTime())? null: value;
  if (typeof value === 'number') {
    var fromNumber = new Date(value);
    return isNaN(fromNumber.getTime())? null: fromNumber;
  }
  var text = normalizeText_(value);
  var m = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T](\d{1,2}):(\d{2}))?/);
  if (m) {
    if (m[4]!== undefined &&!/(Z|[+-]\d{2}:?\d{2})$/.test(text)) {
      return jstDateTime_(Number(m[1]), Number(m[2]), Number(m[3]),
        Number(m[4]), Number(m[5]));
    }
    if (m[4] === undefined) return jstDateOnly_(Number(m[1]), Number(m[2]), Number(m[3]));
    var parsed = new Date(text);
    return isNaN(parsed.getTime())? null: parsed;
  }
  m = text.match(/^(\d{4})年(\d{1,2})月(\d{1,2})日(?:\s*(\d{1,2})[:時](\d{2})?分?)?/);
  if (m) {
    return m[4]!== undefined
    ? jstDateTime_(Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5] || 0))
    : jstDateOnly_(Number(m[1]), Number(m[2]), Number(m[3]));
  }
  var fallback = new Date(text);
  return isNaN(fallback.getTime())? null: fallback;
}

/** 根拠文面から具体的な日付をすべて拾う（年月だけ・曖昧時期は拾わない）。 */
function evidenceDates_(text, referenceYear) {
  var source = normalizeText_(text);
  var found = [];
  var patterns = [
    /(\d{4})年(\d{1,2})月(\d{1,2})日(?:\s*(\d{1,2})[:時](\d{2})?分?)?/g,
    /(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T](\d{1,2}):(\d{2}))?/g,
    /(?:^|[^\d])(\d{1,2})月(\d{1,2})日(?:\s*(\d{1,2})[:時](\d{2})?分?)?/g
  ];
  patterns.forEach(function (pattern, patternIndex) {
      var m;
      while ((m = pattern.exec(source))!== null) {
        var year, month, day, hour, minute;
        if (patternIndex < 2) {
          year = Number(m[1]); month = Number(m[2]); day = Number(m[3]);
          hour = m[4]!== undefined? Number(m[4]): null;
          minute = m[5]!== undefined? Number(m[5]): 0;
      } else {
          if (!referenceYear) continue;
          year = referenceYear; month = Number(m[1]); day = Number(m[2]);
          hour = m[3]!== undefined? Number(m[3]): null;
          minute = m[4]!== undefined? Number(m[4]): 0;
      }
        if (month < 1 || month > 12 || day < 1 || day > 31) continue;
        found.push({
          year: year, month: month, day: day, hour: hour, minute: minute,
          index: m.index, length: m[0].length
      });
    }
  });
  // 同じ位置の重複（年月日と月日）を除き、出現順に並べる
  found.sort(function (a, b) { return a.index - b.index || b.length - a.length;});
  var deduped = [];
  found.forEach(function (item) {
      var overlaps = deduped.some(function (kept) {
        return item.index < kept.index + kept.length &&
        kept.index < item.index + item.length;
    });
      if (!overlaps) deduped.push(item);
  });
  return deduped;
}

function sameJstDay_(date, ymd) {
  var parts = jstParts_(date);
  return parts.year === ymd.year && parts.month === ymd.month && parts.day === ymd.day;
}

var VAGUE_PERIOD_RE =
  /(上旬|中旬|下旬|月中|月末|月初|年内|頃|ごろ|予定時期|発送時期|お届け時期)/;

/**
* 根拠引用の実在照合と、日付と項目名の結び付き判定（goods-log97）。
* Geminiが返した根拠文面は、そのままでは信用しない。引用が実際のメール本文・
* 商品ページ本文に実在し、かつ本文の中でその日付が項目名（発売日／お届け予定／
* 注文日など）に結び付いて書かれている場合だけ採用する。
* 締切・終了・期限・発送予定として書かれた日付は、別の項目の日付にしない。
*/
function evidenceKey_(text) {
  return normalizeText_(text).toLowerCase()
    .replace(/[〜～~]/g, '~')
    .replace(/[\s　]/g, '')
    .replace(/[：:]/g, ':')
    .replace(/[（(]/g, '(').replace(/[）)]/g, ')');
}

/** 引用文が本文に実在するか（空白・全角半角・波ダッシュのゆれは許す）。 */
function quoteInBody_(quote, body) {
  var q = evidenceKey_(quote);
  if (q.length < 4) return false;
  return evidenceKey_(body).indexOf(q) >= 0;
}

/** 本文を文・行に分け、指定位置を含む文を返す。 */
function segmentAround_(text, index) {
  var source = String(text || '');
  var start = 0;
  var end = source.length;
  for (var i = index - 1; i >= 0; i--) {
    if ('\n。；;'.indexOf(source[i]) >= 0) { start = i + 1; break; }
  }
  for (var j = index; j < source.length; j++) {
    if ('\n。；;'.indexOf(source[j]) >= 0) { end = j; break; }
  }
  return { text: source.slice(start, end).trim(), start: start, end: end };
}

/** 値を含む文を本文から探す（出典として保存する根拠文面）。無ければ空文字。 */
function segmentWithValue_(body, value) {
  var source = normalizeText_(body);
  var needle = normalizeText_(value);
  if (!source || !needle) return '';
  var index = source.indexOf(needle);
  if (index < 0) {
    var key = nameKey_(needle);
    if (key.length >= 2 && nameKey_(source).indexOf(key) >= 0) {
      // 表記ゆれで位置が取れない場合は、値を含む行を大まかに探す
      var lines = source.split('\n');
      for (var i = 0; i < lines.length; i++) {
        if (nameKey_(lines[i]).indexOf(key) >= 0) return lines[i].trim().slice(0, 300);
      }
    }
    return '';
  }
  return segmentAround_(source, index).text.slice(0, 300);
}

// 日付を支配する項目名。最も近い項目名が候補の意味を決める。
var DATE_LABEL_DEFS_ = [
  { type: 'sale', re: /(販売開始|予約開始|受注開始|予約受付開始|発売日|発売予定日|発売開始|リリース日)/g },
  { type: 'salePeriod', re: /(販売期間|受注期間|予約期間)/g },
  { type: 'delivery', re: /(お届け予定日|お届け予定|到着予定日|到着予定|配達予定日|配達予定|配送予定日|お届け日|到着日|配達日)/g },
  { type: 'purchase', re: /(注文日|購入日|ご注文日|注文日時|購入日時|注文受付日|申込日|申し込み日|注文完了|購入完了|予約完了)/g },
  { type: 'eventEnd', re: /(終了日時|終了日|閉場|閉会)/g },
  { type: 'event', re: /(開催日時|開催日|イベント日|公演日|入場日|受取日|受け取り日|交換日|日時|日程|開催|入場|公演)/g },
  { type: 'shipping', re: /(発送予定日|発送予定|発送日|出荷予定日|出荷日)/g },
  { type: 'deadline', re: /(締切|締め切り|期限|受付終了|販売終了|予約終了|終了)/g }
];

function dateLabelsIn_(text) {
  var labels = [];
  DATE_LABEL_DEFS_.forEach(function (def) {
    var re = new RegExp(def.re.source, 'g');
    var m;
    while ((m = re.exec(text)) !== null) {
      labels.push({ type: def.type, text: m[0], index: m.index, end: m.index + m[0].length });
    }
  });
  labels.sort(function (a, b) { return a.index - b.index || b.end - a.end; });
  // 「発売日」の中の「発売」など、重なる短い項目名は落とす
  return labels.filter(function (label, i) {
    return !labels.some(function (other, j) {
      return j !== i && other.index <= label.index && label.end <= other.end &&
        (other.end - other.index) > (label.end - label.index);
    });
  });
}

/**
* 本文の中で候補日付が指定の意味（sale/delivery/purchase/event/eventEnd）として
* 書かれているか。同じ文の中で最も近い項目名が意味を決め、締切・終了・期限・
* 発送予定の文脈、期間表記の終了側は採用しない。
* @return {{segment:string, occurrence:Object}|null}
*/
function dateBinding_(body, candidateDate, type) {
  var text = normalizeText_(body);
  if (!text || !candidateDate) return null;
  // v117: 同じ日付が期間の終わり・締切としても出る場合は発売日にしない
  if (type === 'sale' && dateAlsoPeriodEnd_(text, candidateDate)) return null;
  var year = jstParts_(candidateDate).year;
  var dates = evidenceDates_(text, year);
  var labels = dateLabelsIn_(text);
  for (var d = 0; d < dates.length; d++) {
    var occ = dates[d];
    if (!sameJstDay_(candidateDate, occ)) continue;
    var segment = segmentAround_(text, occ.index);
    // v115: 表組みでは項目名と日付が別行になる（発売日\n2026年…）。
    // 直前行の項目名も、距離が近く間に別の日付が無ければ結び付ける。
    var inSegment = labels.filter(function (label) {
      return label.index >= segment.start - 60 && label.index < segment.end + 24;
    });
    // 直前の項目名（間に別の日付が無いもの）がこの日付を支配する
    var governing = null;
    inSegment.forEach(function (label) {
      if (label.end > occ.index) return;
      if (occ.index - label.end > 80) return;
      var otherDateBetween = dates.some(function (other) {
        return other !== occ && other.index >= label.end && other.index < occ.index;
      });
      if (!otherDateBetween && (!governing || label.index > governing.index)) {
        governing = label;
      }
    });
    if (!governing && type === 'sale' &&
        /^\s*発売(?!記念|中|済|元|日)/.test(
          text.slice(occ.index + occ.length, occ.index + occ.length + 8))) {
      // 「12月25日発売」の形だけ。発売記念・発売中・発売元は発売日ではない
      return { segment: segment.text.slice(0, 300), occurrence: occ };
    }
    if (!governing) {
      // 「12月25日発売」「12月25日にお届け予定」のように直後に項目名がある形
      var following = inSegment.filter(function (label) {
        return label.index >= occ.index + occ.length &&
          label.index - (occ.index + occ.length) <= 16;
      }).sort(function (a, b) { return a.index - b.index; })[0];
      if (following) governing = following;
    }
    if (!governing) continue;
    // 期間表記の終了側（〜12月31日）は開始日ではない
    var beforeDate = text.slice(Math.max(segment.start, occ.index - 20), occ.index);
    var isRangeEnd = /(〜|～|~|から)\s*$/.test(beforeDate) &&
      dates.some(function (other) {
        return other.index >= segment.start && other.index < occ.index;
      });
    if (isRangeEnd && governing.type !== 'sale') continue;
    if (isRangeEnd && governing.end < occ.index - 4) continue;
    // 日付の直後の「まで」は締切・期限の文脈
    var afterDate = text.slice(occ.index + occ.length, occ.index + occ.length + 8);
    if (/^\s*(まで|締切|終了)/.test(afterDate) && governing.type === 'salePeriod') {
      // 期間の開始側が「〜終了日まで」と続く形だけは開始として受ける
      var nextDate = dates[d + 1];
      if (!(nextDate && /(〜|～|~|から)/.test(
        text.slice(occ.index + occ.length, nextDate.index)))) continue;
    } else if (/^\s*(まで|締切|締め切り|期限)/.test(afterDate)) {
      continue;
    }
    // v116: 同じ文に締切・期限・期間終了の文脈があり、明示的な
    // 発売日・販売開始の項目名が支配していない日付は発売日にしない
    // （受注期間の終わり・予約締切を発売日として拾っていた）。
    if (type === 'sale' && governing.type !== 'sale' && governing.type !== 'salePeriod' &&
        /(締切|締め切り|期限|受付終了|販売終了|予約終了|期間終了|受注期間|予約期間|販売期間)/.test(segment.text)) {
      continue;
    }
    if (governing.type === type) {
      return { segment: segment.text.slice(0, 300), occurrence: occ };
    }
    if (type === 'sale' && governing.type === 'salePeriod') {
      // 期間表記は開始側だけ。次に終了側の日付が続く場合だけ採用する
      var next = dates[d + 1];
      if (next && next.index < segment.end &&
        /(〜|～|~|から)/.test(text.slice(occ.index + occ.length, next.index))) {
        return { segment: segment.text.slice(0, 300), occurrence: occ };
      }
    }
  }
  return null;
}

/**
* 販売開始の根拠確認。本文の中で販売開始/予約開始/受注開始/発売日に
* 結び付いた日付だけ。期間表記は開始側だけ。締切・終了・期限は入れない。
*/

/** その月の最終日か（期間末・月末プレースホルダの疑い判定用）。 */
function isMonthEndDate_(date) {
  if (!date) return false;
  var p = jstParts_(date);
  return p.day === new Date(Date.UTC(p.year, p.month, 0)).getUTCDate();
}
/**
 * v117: 月末日の発売日が期間末・締切由来の疑いか。
 * 受注生産品の月末日、または根拠・本文に受注期間・予約期間・締切等の
 * 文脈がある月末日は、明示的な「発売日：月末日」の形で書かれていても
 * 期間の終わり・未定月のプレースホルダである可能性を消せないため、
 * 発売日として入れず未定のままにする（手入力は対象外）。
 */
function saleDatePeriodEndSuspect_(goodsName, contextText, candidateDate) {
  if (!isMonthEndDate_(candidateDate)) return false;
  if (/(完全受注生産|受注生産|受注販売|受注商品)/.test(String(goodsName || ''))) {
    return true;
  }
  return /(受注期間|予約期間|販売期間|受付期間|締切|締め切り|期限|受付終了|販売終了|予約終了|期間終了|発売記念)/
    .test(String(contextText || ''));
}
/**
 * v117: 同じ日付が本文の別の場所で期間の終わり・締切として出ていないか。
 * 明示的な発売日の形と期間末の形が同じ日付で両方ある場合は、
 * どちらか決められないため発売日にしない。
 */
function dateAlsoPeriodEnd_(body, candidateDate) {
  var text = normalizeText_(body);
  if (!text || !candidateDate) return false;
  var dates = evidenceDates_(text, jstParts_(candidateDate).year);
  for (var d = 0; d < dates.length; d++) {
    var occ = dates[d];
    if (!sameJstDay_(candidateDate, occ)) continue;
    var segment = segmentAround_(text, occ.index);
    var beforeDate = text.slice(Math.max(segment.start, occ.index - 20), occ.index);
    var afterDate = text.slice(occ.index + occ.length, occ.index + occ.length + 10);
    var isRangeEnd = /(〜|～|~|から)\s*$/.test(beforeDate) &&
      dates.some(function (other) {
        return other.index >= segment.start && other.index < occ.index;
      });
    if (isRangeEnd) return true;
    if (/^\s*(まで|締切|締め切り|期限|受付終了|販売終了|予約終了|終了)/.test(afterDate) &&
        /(受注期間|予約期間|販売期間|受付期間|締切|締め切り|期限|期間)/.test(segment.text)) {
      return true;
    }
    // 締切・期間終了の項目名が直前に支配している日付
    var labels = dateLabelsIn_(text).filter(function (label) {
      return label.end <= occ.index && occ.index - label.end <= 48 &&
        label.index >= segment.start - 60;
    });
    var governing = labels.sort(function (a, b) { return b.index - a.index; })[0];
    if (governing && governing.type === 'deadline') return true;
    if (governing && governing.type === 'salePeriod' &&
        dates.some(function (other) {
          return other.index >= governing.end && other.index < occ.index;
        })) return true;
  }
  return false;
}

/**
* 配送予定の根拠確認。本文の中でお届け予定/到着予定/配達予定に
* 結び付いた具体日だけ。発売日・発送予定日・曖昧時期は入れない。
*/
function deliveryEvidenceOk_(evidenceText, candidateDate) {
  return !!dateBinding_(evidenceText, candidateDate, 'delivery');
}

/** 配送時期テキストは、具体日＋お届け予定の明記があるときだけ記録する。 */
function deliveryTextOk_(text) {
  var value = normalizeText_(text);
  if (!value || VAGUE_PERIOD_RE.test(value)) return false;
  var dates = evidenceDates_(value, new Date().getFullYear());
  if (!dates.length) return false;
  var date = jstDateOnly_(dates[0].year, dates[0].month, dates[0].day);
  return deliveryEvidenceOk_(value, date);
}

/**
* 購入日の根拠確認。引用がメール本文に実在し、注文日/購入日に結び付いた
* 日付か、注文確定メール自体の日付だけ。購入期限・締切の日付は入れない。
*/
function purchaseEvidenceOk_(evidence, candidateDate) {
  if (!candidateDate) return false;
  var quote = normalizeText_(evidence && evidence.purchaseEvidence);
  var body = String((evidence && evidence.mailText) || '');
  if (quote) {
    if (body && !quoteInBody_(quote, body)) return false;
    if (dateBinding_(body || quote, candidateDate, 'purchase')) return true;
    // 引用だけあって本文が無い場合は、引用内の結び付きで判定する
    if (!body && dateBinding_(quote, candidateDate, 'purchase')) return true;
  } else if (body && dateBinding_(body, candidateDate, 'purchase')) {
    return true;
  }
  var mailDate = evidence && evidence.mailDate
    ? parseCandidateDate_(evidence.mailDate) : null;
  if (mailDate) {
    var a = jstParts_(candidateDate);
    var b = jstParts_(mailDate);
    return a.year === b.year && a.month === b.month && a.day === b.day;
  }
  return false;
}

/** 根拠文面に時刻の明記が無ければ、日付だけ（Asia/Tokyo 0時）にそろえる。 */
function stripUngroundedTime_(date, evidenceText) {
  var parts = jstParts_(date);
  if (parts.hour === 0 && parts.minute === 0) return jstDateOnly_(parts.year, parts.month, parts.day);
  var dates = evidenceDates_(evidenceText || '', parts.year);
  var grounded = dates.some(function (item) {
      return sameJstDay_(date, item) && item.hour!== null &&
      item.hour === parts.hour && (item.minute || 0) === parts.minute;
  });
  return grounded? date: jstDateOnly_(parts.year, parts.month, parts.day);
}

/** 注文番号がメール件名・本文にそのまま明記されているか。 */
function orderNumberInMail_(orderNumber, mailText) {
  var value = normalizeText_(orderNumber).replace(/[\s　]/g, '');
  if (!value) return false;
  return normalizeText_(mailText).replace(/[\s　]/g, '').indexOf(value) >= 0;
}


/**
* 価格が本文の文の中で価格として明記されているか。
* 合計・小計・送料・手数料だけの文の金額は商品価格にしない。
*/
function priceEvidenceSegment_(price, text) {
  var amount = Math.round(Number(price));
  if (!amount || amount <= 0) return '';
  var source = normalizeText_(text);
  var plain = String(amount);
  var comma = plain.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  var re = new RegExp('(?:[¥￥]\\s*)?(' + plain + '|' + comma + ')\\s*円?', 'g');
  var m;
  while ((m = re.exec(source)) !== null) {
    var hasYen = /円/.test(m[0]) || /[¥￥]/.test(m[0]);
    var segment = segmentAround_(source, m.index).text;
    if (!hasYen && !/(価格|税込|本体|定価|販売価格|金額|単価)/.test(segment)) continue;
    if (/(合計|小計|送料|手数料|税額|ポイント)/.test(segment) &&
        !/(価格|単価|商品代金|販売価格|定価)/.test(segment)) continue;
    return segment.slice(0, 300);
  }
  return '';
}

/**
* 商品名が本文に根拠を持つか。核（作品・商品を指す部分）と、号・巻・版・特典の
* 判別子が本文に明記されている場合だけ。飾りを推測で足した名前は通さない。
* チケット名のように部品が本文に散らばっている場合は部品ごとに照合する。
*/
function nameGroundedInBody_(name, body) {
  var text = normalizeText_(name);
  var haystack = nameKey_(body);
  if (!text || !haystack) return false;
  if (haystack.indexOf(nameKey_(text)) >= 0) return true;
  var core = nameCore_(text);
  if (core.length < 2 || haystack.indexOf(core) < 0) return false;
  var issue = issueDiscriminator_(text);
  if (issue) {
    var issueText = text.match(/\d{4}\s*年\s*\d{1,2}\s*月号|\d{1,2}\s*月号/);
    if (!issueText || haystack.indexOf(nameKey_(issueText[0])) < 0) return false;
  }
  var volume = volumeDiscriminator_(text);
  if (volume !== null) {
    var volumeOk = haystack.indexOf(volume + '巻') >= 0 ||
      haystack.indexOf('第' + volume + '巻') >= 0 ||
      haystack.indexOf('vol' + volume) >= 0 ||
      haystack.indexOf(core + volume) >= 0;
    if (!volumeOk) return false;
  }
  var tokens = editionTokens_(text).concat(
    NAME_DECORATION_TOKENS.filter(function (token) {
      return text.indexOf(token) >= 0;
    }));
  for (var i = 0; i < tokens.length; i++) {
    if (haystack.indexOf(nameKey_(tokens[i])) < 0) return false;
  }
  return true;
}

// v134: site:検索用の実ドメイン。SHOP_DOMAINS_は差出人照合用の部分文字列で、
// site:animate のような形では商品ページに届かなかった。
var SHOP_SITE_DOMAINS_ = [
  [/メロンブックス/, 'melonbooks.co.jp'], [/Amazon/i, 'amazon.co.jp'],
  [/楽天/, 'rakuten.co.jp'], [/アニメイト/, 'animate-onlineshop.jp'],
  [/とらのあな/, 'toranoana.jp'], [/ゲーマーズ/, 'gamers.co.jp'],
  [/駿河屋/, 'suruga-ya.jp'], [/あみあみ/, 'amiami.jp'],
  [/ヨドバシ/, 'yodobashi.com'], [/ビックカメラ/, 'biccamera.com'],
  [/セブンネット/, '7net.omni7.jp'], [/HMV/i, 'hmv.co.jp'],
  [/AMNIBUS/i, 'amnibus.com']
];
var SHOP_DOMAINS_ = [
  [/メロンブックス/, 'melonbooks'], [/Amazon/i, 'amazon'], [/楽天/, 'rakuten'],
  [/アニメイト/, 'animate'], [/とらのあな/, 'toranoana'], [/ゲーマーズ/, 'gamers'],
  [/駿河屋/, 'suruga-ya'], [/あみあみ/, 'amiami'], [/ヨドバシ/, 'yodobashi'],
  [/ビックカメラ/, 'biccamera'], [/セブンネット/, '7net'], [/HMV/i, 'hmv'],
  [/AMNIBUS/i, 'amnibus.com']
];

/** 店名がメール件名・本文・差出人に明記されているか（既知ドメインも可）。 */
function shopGrounded_(shop, evidence) {
  var name = normalizeText_(shop);
  if (!name) return false;
  var haystack = nameKey_((evidence.mailText || '') + ' ' +
    (evidence.mailFrom || '') + ' ' + (evidence.mailSubject || ''));
  if (haystack.indexOf(nameKey_(name)) >= 0) return true;
  var from = String(evidence.mailFrom || '').toLowerCase();
  return SHOP_DOMAINS_.some(function (pair) {
    return pair[0].test(name) && from.indexOf(pair[1]) >= 0;
  });
}

/** 個数が本文に明記されているか。1個は既定値として根拠なしでも受ける。 */
function quantityEvidenceSegment_(quantity, body) {
  var n = Math.floor(Number(quantity));
  if (n <= 1) return '';
  var source = normalizeText_(body);
  var re = new RegExp('(?:数量|個数|点数)\\s*[:：]?\\s*' + n + '\\s*(?:個|点|冊|本)?' +
    '|' + n + '\\s*(?:個|点|冊|本)');
  var m = source.match(re);
  return m ? segmentAround_(source, m.index).text.slice(0, 300) : null;
}

/** 状態の前進が本文の文面に根拠を持つか。 */
function statusEvidenceSegment_(status, body) {
  var source = normalizeText_(body);
  var patterns = {
    waiting: /(注文|予約|受注|発送|購入|申込|申し込み)/,
    purchased: /(購入|注文|支払|当選|発券|交換|受取|受け取り)/,
    arrived: /(配達完了|お届け完了|到着|受取完了|受け取り完了|配達しました|お届けしました)/
  };
  var re = patterns[status];
  if (!re) return '';
  var m = source.match(re);
  return m ? segmentAround_(source, m.index).text.slice(0, 300) : null;
}

function isSnsUrl_(url) {
  var host = String(url || '').replace(/^https?:\/\//i, '').split('/')[0].toLowerCase();
  return /(^|\.)(instagram\.com|cdninstagram\.com|x\.com|twitter\.com|twimg\.com|threads\.net|threads\.com|facebook\.com|fb\.com|fbcdn\.net|youtube\.com|youtu\.be|ytimg\.com|tiktok\.com|nicovideo\.jp|bilibili\.com|weibo\.com|pinterest\.[a-z.]+|tumblr\.com|reddit\.com|discord\.com|discord\.gg|line\.me|note\.com|pixiv\.net)$/
  .test(host);
}

// v116: 店の既定画像（No image available 等）は、URL・alt・title の
// 区切り文字（空白・%20・_・-・.）のゆれで判定をすり抜けていた。
// 区切りをそろえてから判定し、noimg・image not available 等も弾く。
function imageLabelKey_(url, alt) {
  return (String(url || '') + ' ' + String(alt || '')).toLowerCase()
    .replace(/%20/g, ' ').replace(/[_\-.]+/g, ' ');
}
function isPlaceholderImage_(url, alt) {
  var text = imageLabelKey_(url, alt);
  return /(placeholder|no ?image|noimg|no ?photo|image ?not ?available|not ?available|unavailable|dummy|blank|spacer|coming ?soon|now ?printing|under ?construction|準備中|画像なし|画像準備中|no ?picture)/
  .test(text);
}

function isShopDefaultImage_(url, alt) {
  var text = imageLabelKey_(url, alt);
  return /(logo|banner|icon|favicon|mascot|character ?shop|shop ?staff|default ?(image|img|ogp|share)|common\/|header|footer|(ogp|share|sns) ?(image|img|default)|assets\/(common|share)\/|site ?image|no ?photo|no ?image|noimg)/
  .test(text);
}

// v118: 拡張子もファイル名も無く、識別子だけの汎用画像配信URL
// （image_view/<ISBN>、/img/<コード> 等）は、表紙が無い店では
// 「No image available」等の既定画像が同じURLで返る。URL・altだけでは
// 表紙か既定画像か区別できないため、主画像記録があっても検証済みに
// せず、別ページの表紙で置き換えられる再検索対象に残す。
function isGenericImageEndpoint_(url) {
  var path = String(url || '').replace(/^https?:\/\/[^/]+/i, '')
    .replace(/[?#].*$/, '');
  if (/\.(jpe?g|png|gif|webp|avif|bmp)$/i.test(path)) return false;
  var segments = path.split('/').filter(function (part) { return part; });
  if (!segments.length) return false;
  var last = segments[segments.length - 1];
  return /^\d{6,}$/.test(last) ||
    /(image[_-]?view|img[_-]?view|cover[_-]?view|thumbnail[_-]?view)$/i
      .test(segments.join('/'));
}
function urlHost_(url) {
  return String(url || '').replace(/^https?:\/\//i, '').split('/')[0]
    .toLowerCase();
}
function shopDomainFor_(shop) {
  var domain = '';
  SHOP_DOMAINS_.forEach(function (pair) {
    if (pair[0].test(normalizeText_(shop))) domain = pair[1];
  });
  return domain;
}
function isOfficialProductHost_(url) {
  return /(ichijinsha\.|kadokawa\.|shueisha\.|kodansha\.|square-enix\.|goodsmile\.|bandai\.|kotobukiya\.|alter-web\.|maxfactory\.|nintendo\.|sony\.|official)/i
    .test(urlHost_(url));
}
/** 出典記録はフロント側キー（image等）でも記録されるため両方読む。 */
function provenanceEntry_(g, field) {
  var prov = (g && g.provenance) || {};
  if (prov[field]) return prov[field];
  var aliases = { imageUrl: 'image', purchaseDate: 'purchaseAt',
    deliveryDate: 'deliveryAt', deliveryEstimateText: 'deliveryText',
    localDateTime: 'eventAt', localEndDateTime: 'eventEndAt',
    purchaseMethod: 'method', sourceMailId: 'mailId' };
  return aliases[field] ? prov[aliases[field]] : null;
}
/**
 * 画像と商品の結び付きの強さ（v102）。
 * 画像自身の題名が合う／画像URLにISBN・JANが入る／購入店・公式の
 * 商品ページ由来、のどれかがあるほど強い。ページ題名だけが根拠で
 * 別小売店由来の画像は弱く、検証済み扱いにしない。
 */
function imageBindingStrength_(goods, imageUrl, label, originUrl, isMainRecord) {
  var strength = 0;
  var text = normalizeText_(label || '');
  if (text && goods && goods.name && nameCore_(text).length >= 3 &&
      nameCompatible_(goods.name, text)) strength += 3;
  var ids = goods ? identifiersFromGoods_(goods) : [];
  var urlDigits = String(imageUrl || '').replace(/-/g, '');
  if (ids.some(function (id) { return urlDigits.indexOf(id) >= 0; })) {
    strength += 2;
  }
  var shopDomain = goods ? shopDomainFor_(goods.shop) : '';
  if (shopDomain && urlHost_(originUrl).indexOf(shopDomain) >= 0) {
    strength += 2;
  } else if (isOfficialProductHost_(originUrl)) {
    strength += 2;
  }
  if (isMainRecord) strength += 3;
  return strength;
}
function existingImageBindingStrength_(g) {
  var prov = provenanceEntry_(g, 'imageUrl') || {};
  return imageBindingStrength_(g, g && g.imageUrl,
    prov.imageLabel || (g && (g.imageTitle || g.imageAlt)) || '',
    prov.origin || '', prov.imageMain === true);
}

// v101/v102: 既存画像の判定（全グッズ共通）。
// keep: 手入力、または主画像として採用した記録（imageMain）があり、
//   画像自身の題名も別商品を指していない
// bad: ロゴ・アイコン・店の既定画像・SNS・題名/altが別商品（明らかに誤り）
// unverified: 根拠記録が無い／主画像と確認できない。表紙・商品写真らしい
//   画像は出典記録が無いだけで先に消して空白にせず、正しい置き換え候補が
//   確認できるまで保持して検証・置き換えの対象にする。手入力画像は守る。
// v136: 画像題名・altが作品名だけ・巻付き作品名・店名・汎用語のときは
// 別商品の証拠ではない。核の包含で重なっていれば誤画像にしない
// （入れた主画像が次の掃除で外され、画面が画像なしに戻る形を止める）。
function imageLabelOverlapsGoods136_(goodsName, label) {
  var text = normalizeText_(label);
  if (!text) return true;
  if (/^(商品画像|画像|写真|メイン画像|メロンブックス|アニメイト|AMNIBUS|楽天市場|Amazon)$/i.test(text)) return true;
  var coreLabel = nameCore_(text);
  var coreGoods = nameCore_(goodsName || '');
  if (!coreLabel || !coreGoods) return false;
  if (coreGoods.indexOf(coreLabel) >= 0 || coreLabel.indexOf(coreGoods) >= 0) return true;
  // 判別部分（キャラ名等）が題名に含まれる場合も重なっている
  return distinctiveNameTokens136_({ name: goodsName }).some(function (token) {
    return nameKey_(text).indexOf(nameKey_(token)) >= 0;
  });
}
function distinctiveNameTokens136_(goods) {
  var name = normalizeText_(goods && goods.name);
  var work = normalizeText_(goods && goods.work);
  var tokens = name.replace(/【[^】]*】/g, ' ').replace(/[『「]([^』」]+)[』」]/g, ' $1 ')
    .split(/[\s　・:：!！?？()（）\[\]/／|｜&＆+＋]+/)
    .map(function (t) { return normalizeText_(t).replace(/^(arti-?mate|artimate)$/i, '')
      .replace(/(レディース|メンズ|ユニセックス)$/, ''); })
    .filter(function (t) {
      if (!t || t.length < 2) return false;
      if (work && nameKey_(t) === nameKey_(work)) return false;
      if (/^(レディース|メンズ|ユニセックス|サイズ|Free|BIG|シルエット|着用|先生|デザイン|描き下ろし|限定|公式|商品|画像)$/i.test(t)) return false;
      if (/(Tシャツ|デザイン|先生|描き下ろし|シルエット)/.test(t)) return false;
      if (strongProductTypes_(t).length && nameCore_(t).length < 3) return false;
      return true;
    });
  return tokens.filter(function (t, i) { return tokens.indexOf(t) === i; });
}
/** v159: 別商品の形（メンズ／レディース、単品／BOX等）の食い違い。
 * v157で正式名の飾りとして判別語から外したため、レディース商品に
 * メンズ商品ページが特定候補として保持され、絵を取る経路が
 * 別商品のページで止まり続けていた。形の指定が商品名にある場合は
 * 判別部分として扱い、逆の形だけが明記された題名・要約は別商品。 */
function variantConflict159_(goods, text) {
  var name = normalizeText_(goods && goods.name);
  var hay = normalizeText_(text);
  if (!name || !hay) return false;
  var pairs = [['メンズ', 'レディース'], ['男性用', '女性用'],
    ['男の子', '女の子']];
  for (var i = 0; i < pairs.length; i++) {
    var a = pairs[i][0], b = pairs[i][1];
    if (name.indexOf(a) >= 0 && hay.indexOf(b) >= 0 &&
        hay.indexOf(a) < 0) return true;
    if (name.indexOf(b) >= 0 && hay.indexOf(a) >= 0 &&
        hay.indexOf(b) < 0) return true;
  }
  // BOX商品に単品だけのページ、単品商品にBOXだけのページは別商品。
  // 両方明記されたページ（単品・BOX併記）は従来どおり価格で区別する。
  if (/BOX/i.test(name) && hay.indexOf('単品') >= 0 &&
      !/BOX/i.test(hay)) return true;
  if (name.indexOf('単品') >= 0 && /BOX/i.test(hay) &&
      hay.indexOf('単品') < 0) return true;
  return false;
}
function labelHasForeignDiscriminator137_(g, label) {
  if (variantConflict159_(g, label)) return true;
  var nameKey = nameKey_(g && g.name);
  var workKey = nameKey_(g && g.work);
  // 巻・号の違い
  var vols = String(label || '').match(/(\d+)\s*(巻|号)/g) || [];
  for (var i = 0; i < vols.length; i++) {
    if (nameKey.indexOf(nameKey_(vols[i])) < 0) return true;
  }
  // v139: 画像題名の判別語（キャラ名・別作品名等）が商品名・作品名の
  // どちらにも無ければ別商品の画像。主画像記録があっても守らない
  // （「アレン&ティム A」がポストカードBOXに入った形）。
  var text = normalizeText_(label);
  if (!text) return false;
  // v140: 一部が重なっていても、別キャラ・別作品の判別語が混ざれば
  // 別商品の画像（League of Legends、社美胡入り近江汐莉用など）。
  if (/^(商品画像|画像|写真|メイン画像|SAMPLE|サンプル)$/i.test(text)) return false;
  var tokens = text.replace(/【[^】]*】/g, ' ')
    .split(/[\s　・:：!！?？()（）\[\]/／|｜&＆+＋]+/)
    .filter(function (t) { return t && nameCore_(t).length >= 2 &&
      !/^(SAMPLE|サンプル|画像|写真|商品|A|B|C|アニメイト|メロンブックス|melonbooks|animate|AMNIBUS|通販|公式|限定|Homepage|ホームページ|arti-?mate|artimate)$/i.test(t) &&
      // v157: 正式名の飾り（デザイナー名＋デザイン・描き下ろし・着用
      // BIGシルエット・私服ver・レディース・サイズ等）は別キャラの
      // 判別語ではない。登録名が短い商品で正しい商品ページまで
      // 「別商品」として弾き、検索できても未特定になっていた。
      !/(デザイン|描き下ろし|シルエット|着用|私服|レディース|メンズ|ユニセックス|サイズ|フリー|free|ver\.?|先生|監修|コラボ|イラスト|表紙|原作|アニメ|グッズ|発売|予約|受注|特典|同梱|セット|単品|限定版|復刻)/i.test(t) &&
      // v195: 画像の寸法・形式の表記（melonbooks image width 450等）は
      // 商品の判別語ではない。形・寸法で主画像を落とさない（共通判定）。
      !/^(width|height|image|img|photo|picture|thumbnail|thumb|main|product|item|goods|detail|px|cm|mm|jpg|jpeg|png|gif|webp|\d+|\d+x\d+)$/i.test(t) &&
      !strongProductTypes_(t).length; });
  if (!tokens.length) return false;
  // v193: alt・題名自体が商品を特定している場合、原作名等の余分な
  // 語だけでは別判別語にしない（全経路で同じ判定にそろえる）。
  if (labelForeignButIdentified193_(g, text)) return false;
  return tokens.some(function (t) {
    var k = nameKey_(t);
    return nameKey.indexOf(k) < 0 && workKey.indexOf(k) < 0;
  });
}
/** v193: 主画像のalt・題名に、商品名・作品名に無い語（原作名・
 * ジャンル名等）が混ざるだけで主画像候補を落としていた。合同誌・
 * 創作は作品名が空・合同誌のため、altに原作名が入ると必ず
 * 「別判別語」になり、注文由来の正しい商品ページ（商品ID一致）の
 * 主画像1枚が「主画像と確認できず」で毎回落ちていた。
 * alt自体が商品を特定している（商品名と互換、または判別部分を
 * 含む）場合は、余分な語だけでは別商品の証拠にしない。形違い・
 * 別巻・別号の明記は従来どおり別商品として弾く。altが汎用題名＋
 * 別作品名だけで商品を特定していない場合は通さない。 */
function labelForeignButIdentified193_(goods, label) {
  var text = normalizeText_(label);
  if (!goods || !text) return false;
  if (variantConflict159_(goods, text)) return false;
  var vols193 = text.match(/(\d+)\s*(巻|号)/g) || [];
  for (var i193 = 0; i193 < vols193.length; i193++) {
    if (nameKey_(goods.name).indexOf(nameKey_(vols193[i193])) < 0) {
      return false;
    }
  }
  // 判別部分が1つだけ重なる形（League of Legends等）は通さない。
  // 名前の核の比率だけでも通さない（League of …同士で重なるため）。
  var tokens193 = distinctiveNameTokens136_(goods).filter(function (t) {
    return nameCore_(t).length >= 3;
  });
  var hits193 = tokens193.filter(function (t) {
    return nameKey_(text).indexOf(nameKey_(t)) >= 0;
  });
  return hits193.length >= 2 &&
    hits193.length * 2 >= tokens193.length;
}
/** v148: 画像題名・出典ページ題名に、種別・作品名だけではない判別部分
 * （キャラ名・巻・固有名）があるか。汎用題名（トレーディングポストカード等）
 * だけでは、別商品の主画像でも重なって見えるため完了の根拠にしない。 */
function distinctiveLabelEvidence148_(g, text) {
  var hay = nameKey_(text);
  if (!hay) return false;
  var workKey = nameKey_(g && g.work);
  var tokens = distinctiveNameTokens136_(g).filter(function (t) {
    // v153: BOX・単品・セット・全○種・私服ver等の「形」だけの語は
    // 商品の判別根拠にしない。題名にBOXがあるだけで別作品・別商品の
    // 主画像（アレン&ティム A）が完了扱いになり、補完対象から外れた。
    if (/^(box|単品|セット|全\d+種|\d+種|トレーディング|ランダム|私服ver\.?|ver\.?|限定|公式|描き下ろし|表紙イラスト|原作イラスト|イラスト|a|b|c)$/i.test(t)) return false;
    return !(workKey && workKey.indexOf(nameKey_(t)) >= 0) &&
      !strongProductTypes_(t).length;
  });
  if (tokens.some(function (t) { return hay.indexOf(nameKey_(t)) >= 0; })) return true;
  var issue = issueDiscriminator_(g && g.name);
  if (issue && issueDiscriminator_(text) === issue) return true;
  var vol153 = volumeDiscriminator_(g && g.name);
  return vol153 !== null && volumeDiscriminator_(text) === vol153;
}
/** v175: 作品名一致の根拠は、題名・画像題名・altにある作品名・判別部分か、
 * 本文の説明冒頭の『作品名』より明記だけにする。前はページ全文
 * （stripHtmlで最大10万字。店のメニュー・カテゴリ・関連商品・おすすめを
 * 含む）に作品名が一度でも出れば一致とみなしていたため、別作品ページでも
 * メニュー等の作品名で通り、別作品（D.Gray-man）の絵が採用・完了扱いに
 * なって残り続けた。本文に素の作品名があるだけでは根拠にしない。
 * 最初の『X』よりが別作品なら、題名に作品名・判別部分が無い限り
 * 別作品明記として弾く。形（汎用題名の重なり）では判断しない。 */
function quotedWork175_(text) {
  var m = String(text || '').match(/『([^』]{2,60})』\s*より/);
  return m ? normalizeText_(m[1]) : '';
}
function workEvidence175_(goods, titleText, bodyText) {
  var work = normalizeText_(goods && goods.work);
  // v186: 合同誌・創作は作品名で照合できないため、前は無条件に一致と
  // みなしていた。そのため別同人誌のページ・絵まで通り、完了していた
  // 表紙が別作品の絵に切り替わった。商品名そのものの判別部分が
  // 題名・画像題名か、本文の説明一文にある場合だけ一致とする。
  if (!work || /^(合同誌|創作)$/.test(work)) {
    if (distinctiveLabelEvidence148_(goods, titleText) ||
        nameCompatible_(goods && goods.name, titleText)) {
      return { ok: true, foreign: '' };
    }
    var seg186 = String(bodyText || '').split(/[。\n]/);
    for (var i186 = 0; i186 < seg186.length; i186++) {
      if (seg186[i186] && seg186[i186].length <= 300 &&
          distinctiveLabelEvidence148_(goods, seg186[i186])) {
        return { ok: true, foreign: '' };
      }
    }
    return { ok: false, foreign: '' };
  }
  var workKey = nameKey_(work);
  var titleKey = nameKey_(titleText);
  if (titleKey.indexOf(workKey) >= 0 ||
      distinctiveLabelEvidence148_(goods, titleText)) {
    return { ok: true, foreign: '' };
  }
  var quoted = quotedWork175_(bodyText);
  if (quoted) {
    var quotedKey = nameKey_(quoted);
    if (quotedKey.indexOf(workKey) >= 0 ||
        workKey.indexOf(quotedKey) >= 0) return { ok: true, foreign: '' };
    return { ok: false, foreign: quoted };
  }
  // 説明文の一文の中で作品名と判別部分が結び付いている場合も根拠にする。
  // メニュー・カテゴリの羅列は一文が長く、作品名だけが並ぶため通らない。
  var segments175 = String(bodyText || '').split(/[。\n]/);
  for (var si175 = 0; si175 < segments175.length; si175++) {
    var seg175 = segments175[si175];
    if (!seg175 || seg175.length > 300) continue;
    if (nameKey_(seg175).indexOf(workKey) >= 0 &&
        distinctiveLabelEvidence148_(goods, seg175)) {
      return { ok: true, foreign: '' };
    }
  }
  return { ok: false, foreign: '' };
}
/** v193: 別商品・作品名・形・巻号の判定はここ1か所に寄せる。
 * 前は各経路（検索・画像検索・Gemini・既知ページ・書込入口・
 * 既存画像判定）が、別判別語・形違い・作品名明記をそれぞれ組み
 * 合わせて判定していたため、1か所を直しても別の場所の同じ条件で
 * 落ち続けた。経路ごとの取得方法は残し、判定だけこの共通判定を
 * 通す。入力は {label, title, body}（どれか1つでもよい）。
 * 戻り値: foreign=別商品と分かる積極的な証拠があるか、
 * reason=形違い／別判別語／別作品明記／別巻・別号、
 * workOk=作品名明記・判別部分の根拠があるか。 */
function otherProductVerdict193_(goods, texts) {
  texts = texts || {};
  var label = normalizeText_(texts.label || '');
  var title = normalizeText_(texts.title || '');
  var body = String(texts.body || '');
  var joined = [label, title].filter(Boolean).join(' ');
  var work = workEvidence175_(goods, joined, body);
  var variant = !!(joined && variantConflict159_(goods, joined));
  var foreignLabel = !!((label &&
      labelHasForeignDiscriminator137_(goods, label)) ||
    (title && labelHasForeignDiscriminator137_(goods, title)));
  var volIssue = false;
  if (joined && goods) {
    var vol193 = volumeDiscriminator_(goods.name);
    var issue193 = issueDiscriminator_(goods.name);
    volIssue = !!((vol193 !== null &&
        volumeDiscriminator_(joined) !== null &&
        volumeDiscriminator_(joined) !== vol193) ||
      (issue193 && issueDiscriminator_(joined) &&
        issueDiscriminator_(joined) !== issue193));
  }
  var reason = variant ? '形違い'
    : foreignLabel ? '別判別語'
    : work.foreign ? '別作品明記'
    : volIssue ? '別巻・別号' : '';
  return { foreign: !!reason, reason: reason, variant: variant,
    foreignLabel: foreignLabel, volIssue: volIssue,
    workOk: work.ok, foreignWork: work.foreign };
}
/** v184: 完了済みを記録不足だけで未確認に戻さない。
 * 173〜175で完了条件を厳しくしたとき、主画像として採用済みで画面に
 * 正しく出ている絵まで、作品名明記・一致・内容確認の記録が無いという
 * 理由だけで未確認・最優先対象に戻した。完了済みが毎回時間枠を使い、
 * 違う画像が開始すらされなかった。記録の不在は違う証拠ではない。
 * 違う画像として対象に残すのは、別商品と確定して覚えたページが出典の
 * 場合と、出典と商品リンクが同じ店の別の商品詳細で、判別部分・
 * 作品名明記・一致・識別子のどれも無い場合だけにする。 */
function imageSuspect184_(g) {
  var prov = provenanceEntry_(g, 'imageUrl') || {};
  var origin = normalizeText_(prov.origin);
  if (origin && isRejectedPage165_(g, origin)) return true;
  if (!origin || !normalizeText_(g && g.sourceUrl)) return false;
  if (!isProductDetailUrl143_(origin) ||
      !isProductDetailUrl143_(g.sourceUrl)) return false;
  var originKey = canonicalDetailKey169_(origin);
  var sourceKey = canonicalDetailKey169_(g.sourceUrl);
  if (!originKey || !sourceKey || originKey === sourceKey) return false;
  if (originKey.split('/')[0] !== sourceKey.split('/')[0]) return false;
  var label = normalizeText_(prov.imageLabel || g.imageTitle || g.imageAlt);
  if (prov.imageWorkEvidence175 === true ||
      Number(prov.imageConsensus179 && prov.imageConsensus179.count || 0) >= 2 ||
      distinctiveLabelEvidence148_(g, label) ||
      distinctiveLabelEvidence148_(g, prov.imagePageTitle) ||
      distinctiveLabelEvidence148_(g, prov.evidence) ||
      identifiersFromGoods_(g).some(function (id) {
        return normalizeText_(g.imageUrl).replace(/-/g, '').indexOf(id) >= 0;
      })) return false;
  return true;
}
function existingImageVerdict_(g) {
  if (!g || (!normalizeText_(g.imageUrl) && !normalizeText_(g.imageData))) return 'none';
  var manual = manualFieldSet_(g);
  if (manual.imageUrl || manual.imageData) return 'keep';
  if (normalizeText_(g.imageData)) return 'keep';
  var url = normalizeText_(g.imageUrl);
  var prov = provenanceEntry_(g, 'imageUrl');
  var title = normalizeText_(g.imageTitle || '');
  var alt = normalizeText_(g.imageAlt || '');
  // v105: 本人が貼ったリンク（X投稿等）から読み取った画像は、出典記録が
  // link/manual のときだけ守る。自動検索で拾ったSNS画像は従来どおり外す。
  var linkImage = prov && /^(link|manual)$/.test(String(prov.source || ''));
  // v140: 一覧・作品ページ由来の画像は主画像記録があっても誤画像。
  // 一覧の先頭画像（別商品）を掴んだまま居座る形を止める。
  if (!linkImage && prov && isListPage140_(prov.origin)) return 'bad';
  // v141: 出典originが残っていない誤画像でも、商品リンク自体が一覧・
  // 作品ページで画像題名の記録が無ければ、一覧の先頭画像を掴んだ疑い
  // として誤画像にし、掃除で外して再検索に戻す（要確認のまま居座らせない）。
  if (!linkImage && prov && /^(image|search)$/.test(String(prov.source || '')) &&
      isListPage140_(g.sourceUrl) &&
      !normalizeText_(prov.imageLabel || title || alt)) return 'bad';
  if (!linkImage && prov && normalizeText_(prov.imagePageTitle) &&
      otherProductVerdict193_(g, { title: prov.imagePageTitle }).foreignLabel &&
      !imageLabelOverlapsGoods136_(g.name, prov.imagePageTitle)) return 'bad';
  if (((isSnsUrl_(url) && !linkImage)) || isPlaceholderImage_(url, alt + ' ' + title) || isShopDefaultImage_(url, alt + ' ' + title) ||
      /(logo|ロゴ|icon|アイコン)/i.test(url + ' ' + title + ' ' + alt) ||
      /lh3\.googleusercontent\.com\/d\//i.test(url)) return 'bad';
  // v102: 出典に残した画像自身の題名が別作品・別号・別巻なら、
  // 主画像記録があっても検証済みにしない（誤画像の居座り防止）。
  var label = normalizeText_((prov && prov.imageLabel) || title || alt);
  // v137: 特定済みページの主画像として入れた記録があり、根拠が商品と
  // 重なる画像は、altの言い方が違うだけで掃除で外さない（保存したのに
  // 画面が画像なしに戻る形）。別キャラ・別巻の判別部分が題名に明記され
  // 商品名に無い場合は従来どおり誤画像にする。
  var mainRecord137 = !!(prov && prov.imageMain === true &&
    /^(image|search)$/.test(String(prov.source || '')) &&
    normalizeText_(prov.evidence) &&
    (nameCompatible_(g.name, prov.evidence) ||
     imageLabelOverlapsGoods136_(g.name, prov.evidence)));
  if (label && !linkImage &&
      otherProductVerdict193_(g, { label: label }).foreign) {
    return 'bad';
  }
  if (label && nameCore_(label).length >= 3 && g.name &&
      !nameCompatible_(g.name, label) &&
      !imageLabelOverlapsGoods136_(g.name, label) &&
      !(mainRecord137 &&
        !otherProductVerdict193_(g, { label: label }).foreign)) {
    return 'bad';
  }
  // v111: 出典ページ・画像題名に、対象と重ならない強い種別
  // （Blu-ray等）が明記された画像は別商品由来として外し、再検索に戻す。
  // 本人が貼ったリンク由来の画像は守る。
  if (!linkImage && prov) {
    var typeSources = [label, prov.imagePageTitle, prov.origin];
    for (var ti = 0; ti < typeSources.length; ti++) {
      if (typeSources[ti] && productTypeConflict_(g.name, typeSources[ti])) {
        return 'bad';
      }
    }
    // 対象の種別が出典ページ題名にも画像題名にも無い主画像記録は、
    // 作品名だけ合う別商品ページ由来の可能性があるため検証済みにしない。
    // 表示は保持したまま再検証・置き換え対象にする（空白化しない）。
    // v184: 種別明記の不在だけでは未確認に戻さない（別種別の明記は上でbad）。
  }
  // v186: 主画像そのものと確認済みなら完了。記録不足で戻さない。
  if (prov && prov.imageMainConfirmed186 === true) return 'keep';
  // v101以前はページ題名を画像の根拠にしていたため、関連商品画像でも
  // evidence が商品名と合ってしまった。主画像として採用した記録がある
  // ものだけ keep にし、旧記録の画像は unverified として検証し直す。
  // v118: 汎用画像配信URLは、特定済みページで再確認した記録
  // （imageVerifiedVersion）が無い限り keep にしない。既定画像が
  // 主画像記録付きで居座り、再検索対象から外れる形を止める。
  // v184: ロゴ配信口でも、内容確認記録の不在だけで完了済みを戻さない。
  // 新規採用時は従来どおり絵そのものを確認してから入れる。
  // v154: 画像入力の工程そのものを直す。完了は、形だけの語（BOX等）や
  // 題名の重なりでは決めない。本人が画像に辿り着いた手段と同じ工程
  // （商品名で検索→特定済み商品ページ→ページに実在する主画像URLを
  // 正確に取る→絵そのものを取得してロゴ・既定画像でないことを確かめる
  // →駄目なら取り直し、同じURLを繰り返さない）を通り、絵そのものの
  // 内容確認記録（imageContentVerifiedVersion）がある場合だけ keep。
  // 題名・alt・識別子の重なりは、別商品を弾くための補助であって
  // 完了の根拠にはしない。内容確認が無い自動画像は unverified
  // （表示は保持し、正しい候補で置き換える／同じ絵なら裏付けを付ける）。
  // 本人が貼ったリンク・手入力の画像は本人の指定として従来どおり守る。
  var pictureVerified154 =
    Number((prov && prov.imageContentVerifiedVersion) || 0) >= 151 ||
    /^(manual|link)$/.test(String((prov && prov.source) || ''));
  // v173: 内容確認記録は「ロゴ・既定画像でない」確認であって、その絵が
  // この商品だという根拠ではない。前は汎用題名（トレーディング
  // ポストカード等）の重なり＋内容確認スタンプだけでkeepになり、
  // 別作品ページの主画像（赤い絵）が完了扱いになって補完対象から
  // 外れ、開始にすら入らなかった。keepは、特定済み商品ページから
  // 取った記録（imageIdentifiedPage173）か、画像題名・ページ題名・
  // 根拠に判別部分があるか、画像URLに識別子が入る場合だけにする。
  // 根拠が無い自動画像は表示を保持したまま未確認（疑わしい場合は
  // 最優先）として再確認・置き換え対象に残す。
  // v174: 特定済みページ記録だけでは作品一致の根拠にしない。
  // v175: 174の作品名一致記録も完了の根拠にしない。174はページ全文に
  // 作品名が出れば一致とみなしていたため、別作品の絵にその記録が付いて
  // 完了扱いになり残り続けた。175の根拠（題名・画像題名の作品名・
  // 判別部分、本文の『作品名』より明記）で採用した記録
  // （imageWorkEvidence175）か、判別部分・識別子がある場合だけにする。
  // 記録の無い既存の絵は表示保持のまま未確認・最優先で置き換え対象。
  var identifiedBasis173 = !!(prov &&
    (prov.imageWorkEvidence175 === true ||
     Number(prov.imageConsensus179 && prov.imageConsensus179.count || 0) >= 2 ||
     distinctiveLabelEvidence148_(g, label) ||
     distinctiveLabelEvidence148_(g, prov.imagePageTitle) ||
     distinctiveLabelEvidence148_(g, prov.evidence) ||
     identifiersFromGoods_(g).some(function (id) {
       return url.replace(/-/g, '').indexOf(id) >= 0;
     })));
  // v184: 一度主画像として採用され完了した絵は、後から厳しくした
  // 記録（作品名明記・一致・内容確認）の不在だけで未確認に戻さない。
  // 対象に残すのは、別商品と確定した出典・別詳細出典（imageSuspect184_）
  // や別判別語・ロゴ・一覧など、違うと分かる積極的な証拠がある場合だけ。
  // 新規採用の入口（作品名明記・一致・絵の確認）は従来どおり厳しくする。
  if (!imageSuspect184_(g) && prov &&
      /^(image|search|manual|link)$/.test(String(prov.source || '')) &&
      normalizeText_(prov.evidence) && g.name &&
      (nameCompatible_(g.name, prov.evidence) ||
       imageLabelOverlapsGoods136_(g.name, prov.evidence)) &&
      !otherProductVerdict193_(g, { label: label }).foreign &&
      (prov.imageCompleted184 === true ||
       (pictureVerified154 && identifiedBasis173) ||
       // 主画像として採用済みで、判別部分・識別子のどれか
       // がある完了済みは、作品名明記・一致の記録が無くても戻さない。
       // 汎用題名だけで判別根拠が何も無い絵は、別作品の汎用題名と
       // 区別できないため疑わしい未確認として対象に残す。
       (prov.imageMain === true && identifiedBasis173))) return 'keep';
  return 'unverified';
}

/* ============================== core: 共通入口 admitWrite_ ============================== */

// 経路ごとに書いてよい項目。検索では名前・注文番号・購入日を書き換えない。
var SOURCE_WRITABLE_FIELDS = {
  manual: GOODS_FIELDS.slice(),
  restore: GOODS_FIELDS.slice(),
  mail: [
    'name', 'work', 'price', 'quantity', 'purchaseMethod', 'status',
    'saleStartAt', 'purchaseDate', 'deliveryDate', 'deliveryEstimateText',
    'localDateTime', 'localEndDateTime', 'allDay', 'place', 'shop',
    'orderNumber', 'sourceUrl', 'memo', 'identifiers'
  ],
  search: [
    'work', 'price', 'saleStartAt', 'sourceUrl', 'imageUrl', 'identifiers'
  ],
  image: ['imageUrl', 'sourceUrl', 'identifiers']
};

/**
* グッズ内容への書き込みの共通入口。
*
* @param {Object|null} existing 既存グッズ（新規なら null）
* @param {Object} candidate 書きたい項目（Firestore名）
* @param {string} source manual | mail | search | image | restore
* @param {Object} evidence 根拠。主なもの:
*   mailText, mailDate, purchaseEvidence, saleStartEvidence, deliveryEvidence,
*   productPageIdentified, productPageText, productPageTitle, productPageUrl,
*   imageTitle, imageAlt, genericTargetOk（総称メールで対象1件＋注文番号一致）
* @return {{action:string, fields:Object, changed:string[], rejected:Object}}
*   action: create | update | reject（別商品へ当てない）| pending（確認待ち）
*   fields: 採用した項目だけ。changed: 実際に変わる項目。
*/
function admitWrite_(existing, candidate, source, evidence) {
  candidate = candidate || {};
  evidence = evidence || {};
  var rejected = {};
  var fields = {};
  var provenance = {};
  var isCreate = !existing;
  var manual = source === 'manual' || source === 'restore';

  // --- 1. 対象特定 ---
  var candidateName = normalizeText_(candidate.name);
  if (isCreate) {
    if (!candidateName || isGenericGoodsName_(candidateName)) {
      return { action: 'pending', fields: {}, changed: [],
        rejected: { name: '総称・空の名前では新規作成しない' } };
    }
  } else if (candidateName && !isGenericGoodsName_(candidateName)) {
    if (!nameCompatible_(existing.name, candidateName)) {
      // 種別だけの短い名前（核が無い）同士は特定できない。注文番号がメールに
      // 明記され一致する場合だけ、名前・価格等は触らず状態・配送予定の
      // 空欄補完に限って進める。それ以外はどの項目も当てない。
      var coreEmpty = nameCore_(existing.name).length < 2 ||
        nameCore_(candidateName).length < 2;
      var orderInMail = !!(existing.orderNumber &&
        (!candidate.orderNumber ||
          String(existing.orderNumber) === String(candidate.orderNumber)) &&
        String(evidence.mailText || '').indexOf(String(existing.orderNumber)) >= 0);
      if (!(coreEmpty && orderInMail && source === 'mail')) {
        return { action: 'reject', fields: {}, changed: [],
          rejected: { name: '名前が互換でない（別商品）' } };
      }
      evidence = Object.assign({}, evidence, { coreEmptyRestricted: true });
      candidate = Object.assign({}, candidate);
      delete candidate.name;
      rejected.name = '核の無い名前では改名しない';
    }
  } else if (candidateName && isGenericGoodsName_(candidateName)) {
    // 総称メールは対象1件＋注文番号一致のときだけ（呼び出し側が確認して渡す）
    if (!evidence.genericTargetOk) {
      return { action: 'pending', fields: {}, changed: [],
        rejected: { name: '総称メールは対象1件＋注文番号一致のときだけ' } };
    }
    rejected.name = '総称名は書き込まない';
    candidate = Object.assign({}, candidate);
    delete candidate.name;
  }

  var writable = SOURCE_WRITABLE_FIELDS[source] || [];
  var manualFields = manual ? {} : manualFieldSet_(existing);
  var mailDate = evidence.mailDate ? parseCandidateDate_(evidence.mailDate) : null;
  var lastMailAt = existing && existing.lastMailAt
  ? parseCandidateDate_(existing.lastMailAt) : null;
  // 古いメールで巻き戻さない（空欄補完と状態の前進だけ許す）。
  // 過去メール再取り込みも同じ: 既存商品を別名・別価格・別日付に置き換えない。
  // 検索・画像も空欄補完だけ（特定を誤っても既存値を壊さない）。
  var orderMatch = !!(existing && existing.orderNumber &&
    (!candidate.orderNumber || String(existing.orderNumber) === String(candidate.orderNumber)) &&
    String(evidence.mailText || '').indexOf(String(existing.orderNumber)) >= 0);
  var exactName = !!(existing && candidateName &&
    nameKey_(existing.name) === nameKey_(candidateName));
  var mailMayUpdate = source === 'mail' && !evidence.pastScan &&
    (orderMatch || (exactName && (!candidate.orderNumber || !existing.orderNumber))) &&
    (['order','shipping','delivery'].indexOf(evidence.mailType) >= 0 ||
     /(注文番号|まとめ発送|発送しました|お届け予定)/.test(String(evidence.mailText || ''))) &&
    (!mailDate || !lastMailAt || mailDate.getTime() >= lastMailAt.getTime());
  var fillOnly = !isCreate && !mailMayUpdate &&
    (source === 'mail' || source === 'search' || source === 'image');

  Object.keys(candidate).forEach(function (field) {
      var value = candidate[field];
      if (isEmptyValue_(value)) return;
      // v98: 本人が根拠不明と確認した既知の日付は自動経路で再び入れない。
      if (!manual && field === 'saleStartAt' && existing &&
        normalizeText_(existing.name) === 'League of HATSUBOSHI' &&
        Number(existing.price) === 2357) {
        var candDay = '';
        var candDate = parseCandidateDate_(value);
        if (candDate) {
          var cp = jstParts_(candDate);
          candDay = cp.year + '-' + ('0' + cp.month).slice(-2) + '-' +
            ('0' + cp.day).slice(-2);
        }
        if (candDay === '2026-12-28') {
          rejected[field] = '根拠不明として外した発売日は自動で再び入れない';
          return;
        }
      }
      // v99: 掃除・復旧で外した値は、全グッズ・全項目で自動経路から再び入れない
      // v114: 発売日・画像は、特定済み商品ページの根拠で再び確認できた
      // 場合は掃除記録があっても入れる（掃除で外れた根拠ある情報が
      // 二度と戻らない形にしない）。根拠不明として外した既知の日付は
      // 上の専用ガードで止める。
      var evidenceBackedReadd = (field === 'saleStartAt' || field === 'imageUrl') &&
        (source === 'search' || source === 'image') &&
        evidence && evidence.productPageIdentified;
      // v139: 誤画像として掃除で外した同じ画像URLは、特定ページ根拠が
      // あっても再び入れない（外す→同じ画像が戻る空回りと誤画像復活防止）。
      if (field === 'imageUrl' && existing &&
          provenanceEntry_(existing, field) &&
          /^(cleanup|clear)/.test(String(
            provenanceEntry_(existing, field).source || ''))) {
        evidenceBackedReadd = false;
      }
      if (!manual && existing && provenanceEntry_(existing, field) &&
          !evidenceBackedReadd) {
        var clearedEntry = provenanceEntry_(existing, field);
        if ((/^(restore|cleanup|clear)/.test(String(clearedEntry.source || '')) ||
            field === 'imageUrl') &&
            clearedEntry.clearedValue != null && clearedEntry.clearedValue !== '') {
          var candDate2 = parseCandidateDate_(value);
          var clearedDate = parseCandidateDate_(clearedEntry.clearedValue);
          var sameCleared = (candDate2 && clearedDate)
            ? candDate2.getTime() === clearedDate.getTime() ||
              (function () {
                var a = jstParts_(candDate2), b = jstParts_(clearedDate);
                return a.year === b.year && a.month === b.month && a.day === b.day;
              })()
            : String(value) === String(clearedEntry.clearedValue);
          if (sameCleared) {
            rejected[field] = '掃除・復旧で外した値は自動で再び入れない';
            return;
          }
        }
      }
      if (!manual && field === 'imageUrl' && existing &&
          isRejectedImage152_(existing, value)) {
        rejected[field] = '不採用・やり直しで外した画像URLは自動で再び入れない';
        return;
      }
      if (writable.indexOf(field) < 0) {
        rejected[field] = source + '経路では書けない項目';
        return;
    }
      if (evidence.coreEmptyRestricted &&
        ['status', 'deliveryDate'].indexOf(field) < 0) {
        rejected[field] = '核の無い名前では状態・配送予定以外を当てない';
        return;
    }
      if (manualFields[field] || (field === 'imageUrl' && manualFields.imageData)) {
        rejected[field] = '手入力項目は自動経路で書き換えない';
        return;
    }
      // v201: 完了済み（imageStatus === 'done' / 手入力 / 本人リンク）の画像は
      // 自動経路で絶対に切り替えない。入口はここ1つにそろえる。
      // やり直し（redo）・未取得（pending）だけ置き換えを許す。
      if (field === 'imageUrl' && existing &&
          normalizeText_(existing.imageUrl) &&
          normalizeText_(existing.imageUrl) !== normalizeText_(value) &&
          imageComplete200_(existing)) {
        rejected[field] = '完了済み画像は切り替えない（v201完了判定）';
        return;
      }
      var replaceUnverifiedImage = field === 'imageUrl' &&
        (source === 'image' || source === 'search') &&
        existing && !imageComplete200_(existing);
      if (fillOnly && field !== 'status' && field !== 'identifiers' &&
        !replaceUnverifiedImage &&
        !isEmptyValue_(existing[field]) &&
        !valuesEqual_(existing[field], value)) {
        rejected[field] = source === 'mail'
          ? '過去・古いメールでは既存値を置き換えない（空欄補完だけ）'
          : '検索・画像では既存値を置き換えない（空欄補完だけ）';
        return;
    }

      // --- 2. 根拠確認（項目ごと） ---
      var admitted = admitField_(field, value, {
        existing: existing, candidate: candidate, source: source,
        evidence: evidence, manual: manual
    });
      if (!admitted.ok) {
        rejected[field] = admitted.reason;
        return;
    }
      fields[field] = admitted.value;
      provenance[field] = {
        source: source,
        evidence: String(admitted.evidence || '').slice(0, 300),
        origin: String(evidence.origin || evidence.productPageUrl ||
          evidence.mailSubject || '').slice(0, 300),
        at: new Date().toISOString()
      };
      if (field === 'imageUrl' && evidence.imageIsMain === true) {
        provenance[field].imageMain = true;
        // v102: 画像自身の題名と商品ページ題名を分けて残す。後から
        // 別作品画像が主画像記録付きで残っていないか判定できるようにする。
        provenance[field].imageLabel =
          normalizeText_(evidence.imageLabel || evidence.imageAlt || '')
            .slice(0, 300);
        provenance[field].imagePageTitle =
          normalizeText_(evidence.productPageTitle || '').slice(0, 300);
        provenance[field].imageVerifiedVersion = 118;
        if (evidence.imageMainKind197) {
          provenance[field].imageMainKind197 = evidence.imageMainKind197;
        }
      }
      if (field === 'imageUrl' &&
          (replaceUnverifiedImage || evidence.imageReplaceUnverified === true) &&
          existing && normalizeText_(existing.imageUrl) &&
          normalizeText_(existing.imageUrl) !== normalizeText_(value)) {
        // 置き換えた旧画像（誤画像の可能性）を自動で再び入れない
        provenance[field].clearedValue =
          normalizeText_(existing.imageUrl).slice(0, 300);
      }
  });

  // --- 3. 採用 ---
  if (isCreate) {
    if (source === 'mail' && !mailCreateEvidence_(evidence, candidate)) {
      return { action: 'reject', fields: {}, changed: [],
        rejected: Object.assign({}, rejected, { name: '購入・申込・当選・発送・到着の根拠が無いメールでは新規登録しない' }) };
    }
    if (!fields.name) {
      return { action: 'pending', fields: {}, changed: [], rejected: rejected };
    }
    if (!fields.status) fields.status = 'planned';
    if (!fields.purchaseMethod) fields.purchaseMethod = 'online';
    if (!fields.quantity) fields.quantity = 1;
    var createProvenance = {};
    Object.keys(fields).forEach(function (field) {
      if (provenance[field]) createProvenance[field] = provenance[field];
    });
    return { action: 'create', fields: fields,
      changed: Object.keys(fields), rejected: rejected,
      provenance: createProvenance };
  }
  var changed = Object.keys(fields).filter(function (field) {
      return !valuesEqual_(existing[field], fields[field]);
  });
  var admittedFields = {};
  var changedProvenance = {};
  changed.forEach(function (field) {
    admittedFields[field] = fields[field];
    if (provenance[field]) changedProvenance[field] = provenance[field];
  });
  if (evidence.coreEmptyRestricted && !changed.length) {
    return { action: 'reject', fields: {}, changed: [], rejected: rejected,
      provenance: {} };
  }
  return { action: 'update', fields: admittedFields, changed: changed,
    rejected: rejected, provenance: changedProvenance };
}

/** 項目1つの根拠確認。通れば {ok:true, value:正規化した値}。 */
function admitField_(field, value, ctx) {
  var existing = ctx.existing;
  var source = ctx.source;
  var evidence = ctx.evidence;
  function ok(v, evidenceText) {
    return { ok: true, value: v, evidence: evidenceText || '' };
  }
  var body = source === 'search' || source === 'image'
    ? String(evidence.productPageText || '') + '\n' +
      String(evidence.productPageTitle || '')
    : String(evidence.mailText || '');
  function ng(reason) { return { ok: false, reason: reason }; }
  if (ctx.manual) return ok(normalizeFieldValue_(field, value, evidence));

  switch (field) {
    case 'name': {
      var nm = normalizeText_(value);
      if (existing && existing.name && nm !== existing.name) {
        var keyNew = nameKey_(nm), keyOld = nameKey_(existing.name);
        var dup = keyOld && keyNew.split(keyOld).length > 2;
        if (dup || nm.length > existing.name.length * 1.8 + 20) {
          return ng('入れ子・重複した商品名は書き込まない');
        }
        if (source === 'mail' && evidence.mailType !== 'order' &&
            evidence.mailType !== 'shipping' && evidence.mailType !== 'delivery') {
          return ng('案内メールでは商品名を書き換えない');
        }
        // 核の置き換えは、注文番号が一致しても改名として許さない
        if (!renameAllowed_(existing.name, nm)) {
          return ng('名前の核が変わる改名はしない（別作品・別商品）');
        }
      }
      // 新規・改名では、名前の核と判別子が本文に明記されている場合だけ
      if ((!existing || nm !== existing.name) &&
          !nameGroundedInBody_(nm, body)) {
        return ng('商品名が本文に明記されていない');
      }
      return ok(nm, segmentWithValue_(body, nm) ||
        segmentWithValue_(body, nameCore_(nm)) || nm);
    }

    case 'work': {
      var work = normalizeText_(value);
      if (isLabelWork_(work)) return ng('レーベル・出版社名は作品名ではない');
      var goodsNameForWork = existing ? existing.name : (evidence.goodsName || '');
      if (goodsNameForWork && nameKey_(work) === nameKey_(goodsNameForWork)) return ng('商品名そのままは作品名ではない');
      if (existing && !workCompatible_(existing, work)) {
        return ng('既存の作品と違う作品名（商品名に含まれない作品名含む）');
      }
      if (source === 'search' && !evidence.productPageIdentified) {
        return ng('特定済み商品ページが無い');
      }
      if (work !== '合同誌' && work !== '創作' &&
          nameKey_(body).indexOf(nameKey_(work)) < 0 &&
          nameCore_(goodsNameForWork).indexOf(nameKey_(work)) < 0) {
        return ng('本文・商品名に作品名の明記が無い');
      }
      return ok(work, segmentWithValue_(body, work) || work);
    }

    case 'price': {
      var price = Number(String(value).replace(/[^0-9.]/g, ''));
      if (!price || price <= 0) return ng('価格が不正');
      price = Math.round(price);
      if (source === 'search' && !evidence.productPageIdentified) {
        return ng('特定済み商品ページが無い');
      }
      var priceSegment = priceEvidenceSegment_(price, body);
      if (!priceSegment) {
        return ng('本文に価格の明記が無い（合計・送料の金額は商品価格ではない）');
      }
      if (existing && existing.price && Number(existing.price) !== price) {
        var orderOk = evidence.mailType === 'order' && existing.orderNumber &&
          String(evidence.mailText || '').indexOf(String(existing.orderNumber)) >= 0;
        if (!orderOk) return ng('既存価格と違う価格は注文確定メール（注文番号一致）でだけ更新する');
      }
      return ok(price, priceSegment);
    }

    case 'quantity': {
      var quantity = Math.floor(Number(value));
      if (!quantity || quantity < 1 || quantity > 9999) return ng('個数が不正');
      var quantitySegment = quantityEvidenceSegment_(quantity, body);
      if (quantitySegment === null) {
        return ng('個数が本文に明記されていない');
      }
      return ok(quantity, quantitySegment);
    }

    case 'status': {
      var status = normalizeText_(value);
      if (!(status in STATUS_RANK)) return ng('状態が不正');
      if (existing && STATUS_RANK[status] < STATUS_RANK[existing.status || 'planned']) {
        return ng('状態は前進のみ');
      }
      if (status !== 'planned' &&
          (!existing || status !== existing.status)) {
        var statusSegment = statusEvidenceSegment_(status, body);
        if (!statusSegment) {
          return ng('状態の根拠が本文に無い');
        }
        return ok(status, statusSegment);
      }
      return ok(status, '');
    }

    case 'purchaseMethod': {
      if (value !== 'online' && value !== 'local') return ng('購入方法が不正');
      if (value === 'local') {
        var localText = body + ' ' + (existing ? existing.name : '') + ' ' +
          (evidence.goodsName || '');
        if (!/(チケット|入場|リストバンド|現地|店頭|会場|受け取り|受取|交換)/.test(localText)) {
          return ng('現地購入の根拠が本文に無い');
        }
        return ok(value, segmentWithValue_(body, '入場') ||
          segmentWithValue_(body, '現地') || '現地');
      }
      return ok(value, '');
    }

    case 'shop': {
      var shop = normalizeText_(value);
      if (!shopGrounded_(shop, evidence)) {
        return ng('店名がメール件名・本文・差出人に明記されていない');
      }
      return ok(shop, segmentWithValue_(body, shop) ||
        String(evidence.mailFrom || shop));
    }

    case 'place': {
      var place = normalizeText_(value);
      if (nameKey_(body).indexOf(nameKey_(place)) >= 0 ||
          body.indexOf(place) >= 0) {
        return ok(place, segmentWithValue_(body, place) || place);
      }
      // v122: 材料の表記（placeRaw）が本文にあり、寄せ先が既存一覧の
      // 表記なら通す。一覧に無い表記・根拠の無い場所は入れない。
      var placeRaw = normalizeText_(evidence.placeRaw);
      if (placeRaw &&
          (nameKey_(body).indexOf(nameKey_(placeRaw)) >= 0 ||
            body.indexOf(placeRaw) >= 0) &&
          (evidence.knownPlaces || []).indexOf(place) >= 0) {
        return ok(place, segmentWithValue_(body, placeRaw) || placeRaw);
      }
      return ng('場所が本文に明記されていない');
    }

    case 'memo': {
      var memo = normalizeText_(value);
      if (!quoteInBody_(memo, body)) {
        return ng('メモが本文に明記されていない');
      }
      return ok(memo, memo.slice(0, 300));
    }

    case 'allDay': {
      // 終日は、現地日時に時刻の明記が無い場合だけ自動で付ける
      var localCandidate = ctx.candidate && ctx.candidate.localDateTime;
      if (!localCandidate) return ng('現地日時の根拠が無い終日は入れない');
      var localBinding = dateBinding_(body, parseCandidateDate_(localCandidate),
        'event');
      if (!localBinding || localBinding.occurrence.hour !== null) {
        return ng('時刻の明記が無い現地日時の根拠が無い');
      }
      return ok(value === true, localBinding.segment);
    }

    case 'orderNumber': {
      var orderNumber = normalizeText_(value);
      if (!orderNumberInMail_(orderNumber, evidence.mailText)) {
        return ng('注文番号がメール本文に明記されていない');
      }
      return ok(orderNumber, segmentWithValue_(body, orderNumber) || orderNumber);
    }

    case 'saleStartAt': {
      var saleStart = parseCandidateDate_(value);
      if (!saleStart) return ng('発売日が不正な日付');
      if (source === 'search') {
        if (!evidence.productPageIdentified) {
          return ng('特定済み商品ページが無い');
        }
        // v114: 予定・配送待ちでは、特定済み商品ページ本文に発売日が
        // 結び付いて明記されていれば入れる（根拠判定は下で行う）。
        // 到着済み等では検索で発売日を増やさない。
        if (existing && existing.status &&
            ['planned', 'waiting'].indexOf(existing.status) < 0) {
          return ng('到着済み等では検索で発売日を入れない');
        }
      }
      // v117: 受注生産品・期間文脈の月末日は、明示的な発売日の形でも
      // 期間末・締切由来の疑いとして入れず未定のままにする。
      if (saleDatePeriodEndSuspect_(
          (existing && existing.name) || evidence.goodsName || '',
          body + ' ' + normalizeText_(evidence.saleStartEvidence), saleStart)) {
        return ng('月末日で期間末・締切由来の疑いがあるため発売日にしない');
      }
      var saleQuote = normalizeText_(evidence.saleStartEvidence);
      if (saleQuote && !quoteInBody_(saleQuote, body)) {
        return ng('根拠文面が本文に実在しない');
      }
      var saleBinding = dateBinding_(body, saleStart, 'sale');
      if (!saleBinding) {
        return ng('本文で発売日に結び付いた日付ではない（期間の終わり・締切・期限含む）');
      }
      return ok(stripUngroundedTime_(saleStart, saleBinding.segment),
        saleBinding.segment);
    }

    case 'deliveryDate': {
      var delivery = parseCandidateDate_(value);
      if (!delivery) return ng('配送予定が不正な日付');
      var deliveryQuote = normalizeText_(evidence.deliveryEvidence);
      if (deliveryQuote && !quoteInBody_(deliveryQuote, body)) {
        return ng('根拠文面が本文に実在しない');
      }
      var deliveryBinding = dateBinding_(body, delivery, 'delivery');
      if (!deliveryBinding) {
        return ng('本文でお届け予定に結び付いた具体日ではない');
      }
      var parts = jstParts_(delivery);
      return ok(jstDateOnly_(parts.year, parts.month, parts.day),
        deliveryBinding.segment);
    }

    case 'deliveryEstimateText': {
      var deliveryText = normalizeText_(value);
      if (!deliveryTextOk_(deliveryText)) {
        return ng('曖昧な配送時期は記録しない');
      }
      var textDates = evidenceDates_(deliveryText, new Date().getFullYear());
      var textDate = jstDateOnly_(textDates[0].year, textDates[0].month,
        textDates[0].day);
      var textQuote = normalizeText_(evidence.deliveryEvidence);
      if (textQuote && !quoteInBody_(textQuote, body)) {
        return ng('根拠文面が本文に実在しない');
      }
      var textBinding = dateBinding_(body, textDate, 'delivery');
      if (!textBinding) {
        return ng('本文でお届け予定に結び付いた具体日ではない');
      }
      return ok(deliveryText, textBinding.segment);
    }

    case 'purchaseDate': {
      var purchase = parseCandidateDate_(value);
      if (!purchase) return ng('購入日が不正な日付');
      if (!purchaseEvidenceOk_(evidence, purchase)) {
        return ng('注文日の明記も注文メールの日付でもない（根拠文面の実在含む）');
      }
      var purchaseBinding = dateBinding_(body, purchase, 'purchase');
      var p = jstParts_(purchase);
      return ok(jstDateOnly_(p.year, p.month, p.day),
        purchaseBinding ? purchaseBinding.segment
          : '注文メールの日付 ' + p.year + '年' + p.month + '月' + p.day + '日');
    }

    case 'localDateTime':
    case 'localEndDateTime': {
      var local = parseCandidateDate_(value);
      if (!local) return ng('現地日時が不正な日付');
      var localBinding2 = dateBinding_(body, local,
        field === 'localEndDateTime' ? 'eventEnd' : 'event');
      if (!localBinding2) {
        return ng('本文で開催・入場日時に結び付いた日付ではない（締切・期限含む）');
      }
      return ok(stripUngroundedTime_(local, localBinding2.segment),
        localBinding2.segment);
    }

    case 'imageUrl': {
      var imageUrl = normalizeText_(value);
      if (!/^https?:\/\//i.test(imageUrl)) return ng('画像URLが不正');
      if (isSnsUrl_(imageUrl)) return ng('SNS画像は入れない');
      if (/(logo|ロゴ|icon|アイコン)/i.test(imageUrl + ' ' + (evidence.imageTitle||'') + ' ' + (evidence.imageAlt||'') + ' ' + (evidence.imageLabel||''))) return ng('ロゴ・アイコンは商品画像ではない');
      if (isPlaceholderImage_(imageUrl, evidence.imageAlt)) {
        return ng('プレースホルダ画像は入れない');
      }
      if (isShopDefaultImage_(imageUrl, evidence.imageAlt)) {
        return ng('店の既定画像は入れない');
      }
      // 画像は特定済み商品ページに実際に載っていた主画像だけ。
      // 関連商品・おすすめ・別商品カルーセルの画像は採用しない。
      if (!evidence.productPageIdentified) {
        return ng('特定済み商品ページが無い');
      }
      if (evidence.imageRelated === true) {
        return ng('関連商品・おすすめの画像は入れない');
      }
      var pageImages = evidence.productPageImages || [];
      if (pageImages.indexOf(imageUrl) < 0) {
        return ng('商品ページに実在しない画像URL');
      }
      var goodsName = existing ? existing.name : evidence.goodsName;
      // 画像自身の題名・alt。ページ題名で代用しない（関連商品画像でも
      // ページ題名は合ってしまうため）。
      var imageLabel = normalizeText_(evidence.imageLabel ||
        evidence.imageAlt || '');
      var imageTitle0 = normalizeText_(evidence.imageTitle ||
        evidence.productPageTitle);
      // v193: 別判別語・形違い・別巻号・作品名明記は共通判定1回だけ。
      var verdict193 = otherProductVerdict193_(
        { name: goodsName, work: existing && existing.work },
        { label: [imageLabel, evidence.imageAlt].join(' '),
          title: [evidence.productPageTitle, imageTitle0].join(' '),
          body: evidence.productPageText });
      if (imageLabel && goodsName && nameCore_(imageLabel).length >= 3 &&
          !nameCompatible_(goodsName, imageLabel) &&
          !imageLabelOverlapsGoods136_(goodsName, imageLabel) &&
          !(evidence.imageIsMain === true && !verdict193.foreign)) {
        return ng('画像の題名・altが商品と合わない（別作品・別号・別巻）');
      }
      if (imageLabel && goodsName && verdict193.foreignLabel) {
        return ng('画像の題名・altに別商品の判別語がある');
      }
      var labelCompatible = !!(imageLabel && goodsName &&
        (nameCompatible_(goodsName, imageLabel) ||
         imageLabelOverlapsGoods136_(goodsName, imageLabel)));
      if (evidence.imageIsMain !== true && !labelCompatible) {
        return ng('主画像と確認できない画像は入れない（関連商品等の可能性）');
      }
      var imageTitle = imageTitle0;
      // v171: 特定済み商品ページの主画像（og:image等）を、題名が
      // 種別だけの汎用題名（例: トレーディングポストカード｜店名）で
      // 商品名と重ならないというだけで書込拒否していた。ページの特定は
      // 作品名・種別・価格・判別部分・出典一致で既に済んでおり、題名の
      // 重なりの不在は別商品の証拠ではない。選ばれた主画像が毎回捨てられ
      // 「補完未取得」で既存の誤画像が残り続ける根本だった。別キャラ・
      // 別商品の判別語、形違い、別巻・別号が題名に明記された場合だけ弾く。
      if (imageTitle && goodsName && !nameCompatible_(goodsName, imageTitle) &&
          !imageLabelOverlapsGoods136_(goodsName, imageTitle) &&
          !(evidence.imageIsMain === true &&
            evidence.productPageIdentified === true &&
            !verdict193.foreign)) {
        return ng('商品ページの題名が商品と合わない（別号・別巻・別作品）');
      }
      if (!imageLabel && !imageTitle) {
        return ng('商品と結び付く根拠が無い画像');
      }
      // v111: og:image等でも、商品ページ題名・URLの種別が対象と
      // 合わなければ採用しない。ISBN/JAN一致の裏付けがある場合だけ、
      // 題名に種別が無いページでも受ける。
      if (goodsName && evidence.productPageTitle &&
          productTypeConflict_(goodsName,
            evidence.productPageTitle + ' ' +
            (evidence.productPageUrl || ''))) {
        return ng('商品ページの種別が対象と違う（別商品ページ）');
      }
      // v171: 種別の明記が題名に無いことも、特定済みページの主画像では
      // 別商品の証拠にしない（種別違いの明記は上のconflict判定で弾く）。
      if (goodsName && evidence.productPageTitle &&
          productTypeMismatch_(goodsName, evidence.productPageTitle) &&
          evidence.identifierMatched !== true &&
          !(evidence.imageIsMain === true &&
            evidence.productPageIdentified === true)) {
        return ng('商品ページ題名に商品種別の明記が無い（作品名だけでは特定しない）');
      }
      // v175: 作品名一致の根拠は題名・画像題名・altの作品名・判別部分か、
      // 本文の『作品名』より明記だけ（workEvidence175_）。前はページ全文に
      // 作品名が出れば一致とみなし、店のメニュー・関連商品にある作品名で
      // 別作品ページの主画像が通っていた。読めない既知ページという理由でも
      // 根拠なしには通さない（形・保持の有無で判断しない）。識別子一致だけ
      // はその商品そのものなので通す。
      var work174 = normalizeText_(existing && existing.work);
      if ((source === 'image' || source === 'search') && work174) {
        var ev175 = { ok: verdict193.workOk,
          foreign: verdict193.foreignWork };
        var workOk175 = ev175.ok ||
          evidence.identifierMatched === true ||
          identifiersFromGoods_(existing || {}).some(function (id) {
            return imageUrl.replace(/-/g, '').indexOf(id) >= 0;
          });
        if (!workOk175) {
          // v179: 別作品明記は候補にもしない。作品名明記の不在だけなら、
          // 見比べの候補として集める場合に限り通す（単独では採用しない。
          // 他経路と一致数が勝った場合だけ採用する）。本命経路だけ厳しく
          // して他経路と合わなくなる形をやめ、全経路同じ判定にそろえる。
          if (ev175.foreign) {
            return ng('別作品明記のページの画像（『' + ev175.foreign +
              '』より）');
          }
          if (evidence.consensusVote179 !== true) {
            return ng('作品名の一致根拠が無い画像（別作品の可能性）');
          }
        }
      }
      return ok(imageUrl, imageLabel || imageTitle);
    }

    case 'sourceUrl': {
      var sourceUrl = normalizeText_(value);
      if (!/^https?:\/\//i.test(sourceUrl)) return ng('商品ページURLが不正');
      if (isSnsUrl_(sourceUrl)) return ng('SNSは商品ページにしない');
      if (source === 'search' || source === 'image') {
        if (!evidence.productPageIdentified ||
          normalizeText_(evidence.productPageUrl) !== sourceUrl) {
          return ng('特定済み商品ページのURLではない');
        }
        return ok(sourceUrl, evidence.productPageTitle || sourceUrl);
      }
      if (source === 'mail') {
        // メールにそのまま明記されたURLだけ。店名からURLを作らない。
        if (body.indexOf(sourceUrl) < 0) {
          return ng('メールに明記されていないリンクは入れない');
        }
        var shopName = normalizeText_((existing && existing.shop) || evidence.shop || '');
        var host = (sourceUrl.match(/^https?:\/\/([^/]+)/i) || [])[1] || '';
        var shopDomain = '';
        SHOP_DOMAINS_.forEach(function (pair) {
          if (pair[0].test(shopName)) shopDomain = pair[1];
        });
        if (shopDomain && host.toLowerCase().indexOf(shopDomain) < 0) {
          return ng('店名と違うサイトのリンクは商品ページではない');
        }
        return ok(sourceUrl, segmentWithValue_(body, sourceUrl) || sourceUrl);
      }
      return ng('出典の無いリンクは入れない');
    }

    case 'identifiers': {
      var list = (Array.isArray(value) ? value : [value])
      .map(function (item) { return normalizeText_(item).replace(/-/g, ''); })
      .filter(function (item) { return item.length >= 8; });
      var haystack = normalizeText_(body).replace(/-/g, '');
      list = list.filter(function (item) { return haystack.indexOf(item) >= 0; });
      if (!list.length) return ng('本文に明記された識別子が無い');
      var merged = ((existing && existing.identifiers) || []).slice();
      list.forEach(function (item) {
          if (merged.indexOf(item) < 0) merged.push(item);
      });
      return ok(merged, segmentWithValue_(body, list[0]) || list[0]);
    }

    default:
    // 根拠確認の無い項目を自動経路で書かない
    return ng('自動経路では根拠確認の無い項目を書かない');
  }
}

function normalizeFieldValue_(field, value, evidence) {
  if (field === 'price') return Math.round(Number(value) || 0);
  if (field === 'quantity') return Math.max(1, Math.floor(Number(value) || 1));
  // v120: ドラッグ順は数値のまま。自動経路の書き込み許可には入れていない
  if (field === 'sortOrder') { var n = Number(value); return isFinite(n) ? n : null; }
  if (DATE_ONLY_FIELDS[field] || field === 'saleStartAt' ||
    field === 'localDateTime' || field === 'localEndDateTime' ||
    field === 'createdAt' || field === 'updatedAt' || field === 'deletedAt') {
    var date = parseCandidateDate_(value);
    if (!date) return value;
    return DATE_ONLY_FIELDS[field]
    ? jstDateOnly_(jstParts_(date).year, jstParts_(date).month, jstParts_(date).day)
    : date;
  }
  return typeof value === 'string' ? normalizeText_(value) : value;
}

/**
* 候補を当てる既存グッズを探す（対象特定の前段）。
* 注文番号だけでは当てない。総称は対象1件＋注文番号一致のときだけ。
* @return {{kind:string, existing:Object|null, genericTargetOk:boolean, reason:string}}
*   kind: one（1件に特定）| none（新規）| pending（確認待ち）
*/
function findTarget_(goodsList, candidate, evidence) {
  candidate = candidate || {};
  evidence = evidence || {};
  var name = normalizeText_(candidate.name);
  var orderNumber = normalizeText_(candidate.orderNumber);
  var alive = (goodsList || []).filter(function (goods) { return !goods.deletedAt; });

  if (!name || isGenericGoodsName_(name)) {
    if (!orderNumber) {
      return { kind: 'pending', existing: null, genericTargetOk: false,
        reason: '総称メールで注文番号が無い' };
    }
    var byOrder = alive.filter(function (goods) {
        return normalizeText_(goods.orderNumber) === orderNumber;
    });
    if (byOrder.length === 1) {
      return { kind: 'one', existing: byOrder[0], genericTargetOk: true, reason: '' };
    }
    return { kind: 'pending', existing: null, genericTargetOk: false,
      reason: byOrder.length > 1
      ? '総称メールの対象が複数ある'
      : '総称メールの対象が見つからない' };
  }

  var compatible = alive.filter(function (goods) {
      return nameCompatible_(goods.name, name);
  });
  if (compatible.length === 1) {
    return { kind: 'one', existing: compatible[0], genericTargetOk: false, reason: '' };
  }
  if (compatible.length > 1) {
    // 名前だけでは複数当たる場合、注文番号一致で1件に絞れるときだけ当てる
    var narrowed = orderNumber ? compatible.filter(function (goods) {
        return normalizeText_(goods.orderNumber) === orderNumber;
    }) : [];
    if (narrowed.length === 1) {
      return { kind: 'one', existing: narrowed[0], genericTargetOk: false, reason: '' };
    }
    return { kind: 'pending', existing: narrowed[0] || compatible[0],
      genericTargetOk: false, reason: '同じ商品が複数登録されている' };
  }
  // 名前が合う既存が無い。注文番号が同じ別商品があっても当てず、新規にする
  return { kind: 'none', existing: null, genericTargetOk: false, reason: '' };
}

/* ============================== Firestore REST ============================== */

function firestoreBase_() {
  return 'https://firestore.googleapis.com/v1/projects/' +
    encodeURIComponent(prop_(CONFIG_KEYS.FIREBASE_PROJECT_ID)) +
    '/databases/(default)/documents/users/' +
    encodeURIComponent(prop_(CONFIG_KEYS.USER_UID));
}

function firestoreFetch_(url, options) {
  options = options || {};
  options.muteHttpExceptions = true;
  options.headers = options.headers || {};
  options.headers.Authorization = 'Bearer ' + getGoogleAccessToken_();
  noteEssentialFetch189_();
  var response = UrlFetchApp.fetch(url, options);
  noteEssentialFetchSuccess192_();
  var code = response.getResponseCode();
  var text = response.getContentText();
  if (code === 404) return null;
  if (code < 200 || code >= 300) {
    throw new Error('Firestore ' + code + ': ' + text.slice(0, 300));
  }
  return text ? JSON.parse(text) : null;
}

function firestoreGet_(path) {
  var doc = firestoreFetch_(firestoreBase_() + '/' + path, { method: 'get' });
  return doc ? decodeDocument_(doc) : null;
}

function firestoreList_(collection) {
  var documents = [];
  var pageToken = '';
  do {
    var url = firestoreBase_() + '/' + collection + '?pageSize=300' +
      (pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : '');
    var result = firestoreFetch_(url, { method: 'get' });
    if (!result) break;
    documents = documents.concat(result.documents || []);
    pageToken = result.nextPageToken || '';
  } while (pageToken);
  return documents.map(decodeDocument_);
}

/** ドット記法のキー（notificationSent.saleStart など）も受け付ける部分更新。 */
function firestorePatch_(path, fields) {
  var nested = {};
  Object.keys(fields).forEach(function (key) {
      var parts = key.split('.');
      var cursor = nested;
      for (var i = 0; i < parts.length - 1; i++) {
        cursor[parts[i]] = cursor[parts[i]] || {};
        cursor = cursor[parts[i]];
    }
      cursor[parts[parts.length - 1]] = fields[key];
  });
  var mask = Object.keys(fields).map(function (key) {
      return 'updateMask.fieldPaths=' + encodeURIComponent(key);
  }).join('&');
  return firestoreFetch_(firestoreBase_() + '/' + path + '?' + mask, {
      method: 'patch',
      contentType: 'application/json',
      payload: JSON.stringify({ fields: encodeFields_(nested) })
  });
}

function firestoreQueryEquals_(collection, field, value) {
  return firestoreRunQuery_(collection, {
      fieldFilter: {
        field: { fieldPath: field },
        op: 'EQUAL',
        value: encodeValue_(value)
    }
  });
}

function firestoreQueryRange_(collection, field, lower, upper) {
  return firestoreRunQuery_(collection, {
      compositeFilter: {
        op: 'AND',
        filters: [
        { fieldFilter: { field: { fieldPath: field },
            op: 'GREATER_THAN_OR_EQUAL', value: encodeValue_(lower) } },
        { fieldFilter: { field: { fieldPath: field },
            op: 'LESS_THAN_OR_EQUAL', value: encodeValue_(upper) } }
      ]
    }
  });
}

function firestoreRunQuery_(collection, where) {
  var result = firestoreFetch_(firestoreBase_() + ':runQuery', {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: collection }],
          where: where,
          limit: 100
      }
    })
  });
  if (!result) return [];
  return result.filter(function (row) { return row.document; })
  .map(function (row) { return decodeDocument_(row.document); });
}

function decodeDocument_(doc) {
  var out = decodeFields_(doc.fields || {});
  out.id = String(doc.name || '').split('/').pop();
  return out;
}

function decodeFields_(fields) {
  var out = {};
  Object.keys(fields).forEach(function (key) { out[key] = decodeValue_(fields[key]); });
  return out;
}

function decodeValue_(value) {
  if (!value) return null;
  if ('stringValue' in value) return value.stringValue;
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return Number(value.doubleValue);
  if ('booleanValue' in value) return value.booleanValue;
  if ('timestampValue' in value) return new Date(value.timestampValue);
  if ('nullValue' in value) return null;
  if ('mapValue' in value) return decodeFields_(value.mapValue.fields || {});
  if ('arrayValue' in value) return (value.arrayValue.values || []).map(decodeValue_);
  return null;
}

function encodeFields_(fields) {
  var out = {};
  Object.keys(fields).forEach(function (key) { out[key] = encodeValue_(fields[key]); });
  return out;
}

function encodeValue_(value) {
  if (value === null || value === undefined) return { nullValue: null };
  if (value instanceof Date) return { timestampValue: value.toISOString() };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'number') {
    return Number.isInteger(value)
    ? { integerValue: String(value) }
    : { doubleValue: value };
  }
  if (Array.isArray(value)) {
    return { arrayValue: { values: value.map(encodeValue_) } };
  }
  if (typeof value === 'object') {
    return { mapValue: { fields: encodeFields_(value) } };
  }
  return { stringValue: String(value) };
}

/** サービスアカウントJWTでアクセストークンを取る（鍵は Script Properties）。 */
function getGoogleAccessToken_() {
  var cache = CacheService.getScriptCache();
  var cached = cache.get('googleAccessToken');
  if (cached) return cached;

  var now = Math.floor(Date.now() / 1000);
  var header = { alg: 'RS256', typ: 'JWT' };
  var claim = {
    iss: prop_(CONFIG_KEYS.SERVICE_ACCOUNT_EMAIL),
    scope: [
      'https://www.googleapis.com/auth/datastore',
      'https://www.googleapis.com/auth/firebase.messaging'
    ].join(' '),
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600
  };
  var unsigned = base64Url_(JSON.stringify(header)) + '.' +
    base64Url_(JSON.stringify(claim));
  var privateKey = prop_(CONFIG_KEYS.SERVICE_ACCOUNT_PRIVATE_KEY).replace(/\\n/g, '\n');
  var signature = Utilities.computeRsaSha256Signature(unsigned, privateKey);
  var jwt = unsigned + '.' +
    Utilities.base64EncodeWebSafe(signature).replace(/=+$/, '');

  noteEssentialFetch189_();
  var response = UrlFetchApp.fetch('https://oauth2.googleapis.com/token', {
      method: 'post',
      payload: {
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: jwt
    },
      muteHttpExceptions: true
  });
  noteEssentialFetchSuccess192_();
  var code = response.getResponseCode();
  if (code < 200 || code >= 300) {
    throw new Error('アクセストークン取得失敗 ' + code + ': ' +
      response.getContentText().slice(0, 300));
  }
  var token = JSON.parse(response.getContentText()).access_token;
  cache.put('googleAccessToken', token, 50 * 60);
  return token;
}

function base64Url_(text) {
  return Utilities.base64EncodeWebSafe(text).replace(/=+$/, '');
}

function hashId_(text) {
  var digest = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256, text, Utilities.Charset.UTF_8);
  return digest.map(function (byte) {
      var hex = (byte < 0 ? byte + 256 : byte).toString(16);
      return hex.length === 1 ? '0' + hex : hex;
  }).join('').slice(0, 32);
}

/* ============================== Gemini運用 ============================== */
/*
* 日常モデルはFlash-Lite系。上限はモデル系統に合わせる（v147:
* Flash Lite系500回/日・高性能系20回/日）。最小間隔はRPM guardだけ
* （Flash Lite系5秒・高性能系15秒）で、残り回数の配分計算では止めない。
* 429はretryDelayがあればそれを優先し、無ければ10→15→30→最大60分停止。
* 日次枠の429は次のリセットまで止める。モデルは1日1回、一覧で実在確認し、
* 設定モデルが無くなっていたら同系統（日常はFlash-Lite）の後継へ寄せる。
*/

function configuredManualModel_() {
  return prop_(CONFIG_KEYS.GEMINI_MODEL) || DEFAULT_MANUAL_MODEL;
}

function configuredWorkerModel_() {
  // v146: 自動補完の基準はFlash Lite系。設定値が別系統なら基準として
  // 使わず、Flash Lite系の最新を一覧から選ぶ（固定ではない）。
  var configured = prop_(CONFIG_KEYS.GEMINI_WORKER_MODEL) || DEFAULT_WORKER_MODEL;
  return /flash-lite/i.test(configured) ? configured : DEFAULT_WORKER_MODEL;
}

var GEMINI_MODEL_RESOLUTION_ = null;
var GEMINI_MODEL_CHECK_MS = 24 * 60 * 60 * 1000;
var GEMINI_RESOLVER_VERSION_ = '147';

function isEligibleGeminiModel_(model) {
  var id = String((model && model.name) || '').replace(/^models\//, '').toLowerCase();
  var label = id + ' ' + String((model && model.displayName) || '').toLowerCase();
  var methods = (model && (model.supportedGenerationMethods ||
    model.supportedActions)) || [];
  if (!id || methods.indexOf('generateContent') < 0) return false;
  if (/(preview|experimental|(^|[-_])exp($|[-_])|(^|[-_])live($|[-_])|imagen|image-generation|(^|[-_])image($|[-_])|audio|tts|speech|embedding|veo|lyria|robotics|computer-use|deep-research|aqa)/
    .test(label)) return false;
  if (/(image|audio|speech|video) generation model|text-to-(image|speech)|embedding model/i
    .test(String((model && model.description) || ''))) return false;
  return true;
}

/* v146: 新モデルへ柔軟に追随する。版番号（3.5等）と元素名の順序で
 * 新しさを比べ、日付付きスナップショット・-latest別名は安定版より後ろ。 */
var GEMINI_ELEMENT_ORDER_ = ['hydrogen','helium','lithium','beryllium','boron',
  'carbon','nitrogen','oxygen','fluorine','neon','sodium','magnesium',
  'aluminium','aluminum','silicon','phosphorus','sulfur','chlorine','argon',
  'potassium','calcium','titanium','vanadium','chromium','manganese','iron',
  'cobalt','nickel','copper','zinc'];
function geminiModelRank146_(id) {
  var s = String(id || '').toLowerCase();
  var nums = (s.match(/\d+(?:\.\d+)?/g) || []).map(Number)
    .filter(function (n) { return n < 100; }); // 日付・スナップショット番号を除く
  var version = 0;
  for (var i = 0; i < nums.length; i++) version += nums[i] / Math.pow(100, i);
  var element = -1;
  for (var j = 0; j < GEMINI_ELEMENT_ORDER_.length; j++) {
    if (s.indexOf(GEMINI_ELEMENT_ORDER_[j]) >= 0) element = j;
  }
  var snapshot = /-\d{3,}($|-)|-\d{4}-\d{2}/.test(s) ? 1 : 0;
  var alias = /-latest($|-)/.test(s) ? 1 : 0;
  // 元素名系は元素の順序が新しさ（gemini-4-hydrogenの4で勝たせない）
  return element >= 0 ? [1, element, version, -snapshot, -alias, -s.length]
    : [0, version, element, -snapshot, -alias, -s.length];
}
function compareGeminiModel146_(a, b) {
  var ra = geminiModelRank146_(a), rb = geminiModelRank146_(b);
  for (var i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] - rb[i];
  return String(a).localeCompare(String(b));
}
/** 一覧から系統ごとの最新を選ぶ。worker=Flash Lite系（上限が多い軽い系）、
 *  manual=高性能系（元素名系→Flash→Proの順で系統を保ち、その中の最新）。 */
function resolveModelFromList_(models, configured, worker) {
  var ids = (models || []).filter(isEligibleGeminiModel_).map(function (model) {
      return String(model.name).replace(/^models\//, '');
  });
  var pool;
  if (worker) {
    pool = ids.filter(function (id) { return id.indexOf('flash-lite') >= 0; });
  } else {
    var element = ids.filter(function (id) {
      return id.indexOf('flash') < 0 && id.indexOf('-pro') < 0 &&
        GEMINI_ELEMENT_ORDER_.some(function (e) { return id.indexOf(e) >= 0; });
    });
    var flash = ids.filter(function (id) {
      return id.indexOf('flash') >= 0 && id.indexOf('flash-lite') < 0 &&
        id.indexOf('-pro') < 0;
    });
    var pro = ids.filter(function (id) {
      return id.indexOf('-pro') >= 0 && id.indexOf('flash-lite') < 0;
    });
    pool = element.length ? element : (flash.length ? flash : pro);
  }
  if (!pool.length) return configured;
  pool.sort(compareGeminiModel146_);
  return pool[pool.length - 1];
}

function resolveGeminiModels_(force) {
  var manualBase = configuredManualModel_();
  var workerBase = configuredWorkerModel_();
  if (GEMINI_MODEL_RESOLUTION_ &&
    GEMINI_MODEL_RESOLUTION_.manualBase === manualBase &&
    GEMINI_MODEL_RESOLUTION_.workerBase === workerBase) {
    return GEMINI_MODEL_RESOLUTION_;
  }
  var props = PropertiesService.getScriptProperties();
  var cached = {
    manualBase: manualBase,
    workerBase: workerBase,
    manual: (props.getProperty(CONFIG_KEYS.GEMINI_MODEL_RESOLVED_FOR) === manualBase &&
      !/flash-lite/i.test(props.getProperty(CONFIG_KEYS.GEMINI_MODEL_RESOLVED) || ''))
    ? (props.getProperty(CONFIG_KEYS.GEMINI_MODEL_RESOLVED) || manualBase)
    : manualBase,
    worker: (props.getProperty(CONFIG_KEYS.GEMINI_WORKER_MODEL_RESOLVED_FOR) === workerBase &&
      /flash-lite/i.test(props.getProperty(CONFIG_KEYS.GEMINI_WORKER_MODEL_RESOLVED) || ''))
    ? props.getProperty(CONFIG_KEYS.GEMINI_WORKER_MODEL_RESOLVED)
    : workerBase
  };
  var checkedAt = Number(props.getProperty(CONFIG_KEYS.GEMINI_MODELS_CHECKED_AT) || 0);
  var resolverCurrent = props.getProperty(CONFIG_KEYS.GEMINI_MODELS_RESOLVER) ===
    GEMINI_RESOLVER_VERSION_;
  if (!force && resolverCurrent && checkedAt &&
      Date.now() - checkedAt < GEMINI_MODEL_CHECK_MS) {
    GEMINI_MODEL_RESOLUTION_ = cached;
    return cached;
  }
  var apiKey = prop_(CONFIG_KEYS.GEMINI_API_KEY);
  if (!apiKey) {
    GEMINI_MODEL_RESOLUTION_ = cached;
    return cached;
  }
  try {
    noteEssentialFetch189_();
    var response = UrlFetchApp.fetch(
      'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000', {
        method: 'get',
        headers: { 'x-goog-api-key': apiKey },
        muteHttpExceptions: true
    });
    noteEssentialFetchSuccess192_();
    var code = response.getResponseCode();
    if (code < 200 || code >= 300) {
      throw new Error('Gemini models ' + code + ': ' +
        response.getContentText().slice(0, 300));
    }
    var models = JSON.parse(response.getContentText()).models || [];
    var resolved = {
      manualBase: manualBase,
      workerBase: workerBase,
      manual: resolveModelFromList_(models, manualBase, false),
      worker: resolveModelFromList_(models, workerBase, true)
    };
    var toSet = {};
    toSet[CONFIG_KEYS.GEMINI_MODEL_RESOLVED] = resolved.manual;
    toSet[CONFIG_KEYS.GEMINI_MODEL_RESOLVED_FOR] = manualBase;
    toSet[CONFIG_KEYS.GEMINI_WORKER_MODEL_RESOLVED] = resolved.worker;
    toSet[CONFIG_KEYS.GEMINI_WORKER_MODEL_RESOLVED_FOR] = workerBase;
    toSet[CONFIG_KEYS.GEMINI_MODELS_CHECKED_AT] = String(Date.now());
    toSet[CONFIG_KEYS.GEMINI_MODELS_RESOLVER] = GEMINI_RESOLVER_VERSION_;
    props.setProperties(toSet);
    if (resolved.worker !== workerBase) {
      Logger.log('Geminiモデル追従 自動補完(Flash Lite系最新): ' + workerBase + ' -> ' + resolved.worker);
    }
    if (resolved.manual !== manualBase) {
      Logger.log('Geminiモデル追従 手動(高性能系最新): ' + manualBase + ' -> ' + resolved.manual);
    }
    GEMINI_MODEL_RESOLUTION_ = resolved;
    return resolved;
  } catch (e) {
    // 失敗（429含む）を繰り返さない。一覧取得で生成枠は使わず、
    // 次回確認（24時間後）までは前回解決値または設定値を使う
    var failProps = {};
    failProps[CONFIG_KEYS.GEMINI_MODELS_CHECKED_AT] = String(Date.now());
    failProps[CONFIG_KEYS.GEMINI_MODELS_RESOLVER] = GEMINI_RESOLVER_VERSION_;
    props.setProperties(failProps);
    Logger.log('Geminiモデル一覧を確認できませんでした。前回解決値または設定値を使います: ' + e);
    GEMINI_MODEL_RESOLUTION_ = cached;
    return cached;
  }
}

function manualModel_() { return resolveGeminiModels_(false).manual; }
function workerModel_() { return resolveGeminiModels_(false).worker; }

function geminiPropertyPrefix_(model) {
  return 'GEMINI_USAGE_' +
    String(model || '').replace(/[^A-Za-z0-9]/g, '_').toUpperCase();
}

function geminiQuotaDate_() {
  // Geminiの日次枠は太平洋時間0時に切り替わる
  return Utilities.formatDate(new Date(), 'America/Los_Angeles', 'yyyy-MM-dd');
}

function geminiUsageToday_(model) {
  var props = PropertiesService.getScriptProperties();
  var prefix = geminiPropertyPrefix_(model);
  if (props.getProperty(prefix + '_DATE') !== geminiQuotaDate_()) return 0;
  return Number(props.getProperty(prefix + '_COUNT') || 0);
}

function nextGeminiDailyReset_() {
  // 次の太平洋時間0時は日本時間17時（冬）/16時（夏）ごろ。17:05 JSTを上限休止にする
  var now = new Date();
  var parts = jstParts_(now);
  var reset = jstDateTime_(parts.year, parts.month, parts.day, 17, 5);
  if (reset.getTime() <= now.getTime()) {
    reset = new Date(reset.getTime() + 24 * 60 * 60 * 1000);
  }
  return reset;
}

/** v147: モデル系統ごとの1日上限（AI Studio画面の実上限に合わせる）。
 * Flash Lite系は500回、高性能系（Hydrogen/Helium/Flash/Pro等）は20回。
 * 新モデルへ追随しても系統で上限が決まるので、自己制限で早く止まらない。 */
function geminiDailyLimit_(model) {
  return /flash-lite/i.test(String(model || '')) ? 500 : 20;
}
/** v147: 最小間隔はRPM guardだけ。Flash Lite系は1分15回までなので5秒、
 * 高性能系は1分5回までなので15秒。配分計算で間隔を伸ばさない。 */
function geminiMinIntervalMs_(model) {
  return /flash-lite/i.test(String(model || '')) ? 5000 : 15000;
}

function geminiPausedUntil_(model) {
  var props = PropertiesService.getScriptProperties();
  var ms = Number(props.getProperty(
    geminiPropertyPrefix_(model) + '_PAUSED_UNTIL') || 0);
  return ms > Date.now() ? new Date(ms) : null;
}

function geminiWaitError_(model, until, reason, code) {
  var error = new Error('Gemini待機中 model=' + model + ' reason=' + reason +
    ' next=' + until.toISOString());
  error.geminiWaitUntil = until;
  error.geminiModel = model;
  // v195: 休止理由のコードを保持し、503休止中を429と表記しない。
  error.geminiCode = code || (reason === '503' ? 503 :
    /429/.test(String(reason || '')) ? 429 : 0);
  error.gemini503 = error.geminiCode === 503;
  return error;
}

function geminiAvailable_(model) {
  return !geminiWaitUntil_(model);
}

/** v128: Geminiが使えない場合の回復時刻。使える場合は null。 */
function geminiWaitUntil_(model) {
  try {
    assertGeminiAvailable_(model, false);
    return null;
  } catch (e) {
    return (e && e.geminiWaitUntil) || minutesFromNow_(10);
  }
}

function assertGeminiAvailable_(model, reserve) {
  var props = PropertiesService.getScriptProperties();
  var prefix = geminiPropertyPrefix_(model);
  var pausedUntil = geminiPausedUntil_(model);
  if (pausedUntil) {
    var pausedCode195 = Number(props.getProperty(
      prefix + '_PAUSED_CODE') || 429);
    throw geminiWaitError_(model, pausedUntil,
      pausedCode195 + '休止中', pausedCode195);
  }
  var used = geminiUsageToday_(model);
  var dailyLimit = geminiDailyLimit_(model);
  if (used >= dailyLimit) {
    throw geminiWaitError_(model, nextGeminiDailyReset_(),
      '1日' + dailyLimit + '回上限');
  }
  var last = Number(props.getProperty(prefix + '_LAST_AT') || 0);
  var intervalMs = geminiMinIntervalMs_(model);
  if (!MANUAL_GEMINI_RUN && last && Date.now() - last < intervalMs) {
    throw geminiWaitError_(model, new Date(last + intervalMs), '呼び出し間隔');
  }
  if (reserve) {
    var today = geminiQuotaDate_();
    if (props.getProperty(prefix + '_DATE') !== today) {
      props.setProperty(prefix + '_DATE', today);
      props.setProperty(prefix + '_COUNT', '0');
      used = 0;
    }
    props.setProperty(prefix + '_COUNT', String(used + 1));
    props.setProperty(prefix + '_LAST_AT', String(Date.now()));
    Logger.log('Gemini呼び出し model=' + model + ' 本日' + (used + 1) + '/' +
      dailyLimit + '回');
  }
}

/** 429の停止時間（分）。v147: retryDelayがあればそれを優先する
 * （1分あたり制限なら数十秒で回復するのに15分止めていた）。
 * 無ければ連続回数で10→15→30→最大60分。 */
function gemini429BackoffMinutes_(streak, retryDelaySeconds) {
  if (retryDelaySeconds) {
    return Math.max(1, Math.min(10, Math.ceil(Number(retryDelaySeconds) / 60)));
  }
  var index = Math.max(0, Math.min(Number(streak || 1) - 1,
    GEMINI_429_BACKOFF_MINUTES.length - 1));
  return GEMINI_429_BACKOFF_MINUTES[index];
}

function pauseGeminiAfter429_(model, responseText) {
  var text = String(responseText || '');
  var props = PropertiesService.getScriptProperties();
  var prefix = geminiPropertyPrefix_(model);
  // v148: 本文に日次枠の名前が混ざるだけでは日次上限にしない。
  // 実際に日次上限まで使っている場合だけ翌リセットまで止める。
  var daily = /per day|daily|RPD|requests per day/i.test(text) &&
    geminiUsageToday_(model) >= geminiDailyLimit_(model);
  var until;
  if (daily) {
    until = nextGeminiDailyReset_();
    props.setProperty(prefix + '_429_STREAK', '0');
  } else {
    var streak = Number(props.getProperty(prefix + '_429_STREAK') || 0) + 1;
    props.setProperty(prefix + '_429_STREAK', String(streak));
    var retry = text.match(/retryDelay[^0-9]*([0-9]+(?:\.[0-9]+)?)s/i);
    var minutes = gemini429BackoffMinutes_(streak, retry ? Number(retry[1]) : 0);
    until = new Date(Date.now() + minutes * 60 * 1000);
  }
  props.setProperty(prefix + '_PAUSED_UNTIL', String(until.getTime()));
  props.setProperty(prefix + '_PAUSED_CODE', '429');
  Logger.log('Gemini 429のため休止 model=' + model + ' next=' + until.toISOString() +
    '（未完了項目は捨てず、回復後に再開します）');
  return until;
}

/** 日常Gemini呼び出しの集約口。上限・間隔・429停止をここで守る。 */
function geminiGenerate_(payload, stage) {
  var model = workerModel_();
  assertGeminiAvailable_(model, true);
  var url = 'https://generativelanguage.googleapis.com/v1beta/models/' +
    encodeURIComponent(model) + ':generateContent';
  noteEssentialFetch189_();
  var response = UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      headers: { 'x-goog-api-key': prop_(CONFIG_KEYS.GEMINI_API_KEY) },
      payload: JSON.stringify(payload),
      muteHttpExceptions: true
  });
  noteEssentialFetchSuccess192_();
  var code = response.getResponseCode();
  var text = response.getContentText();
  if (code === 429) {
    var until = pauseGeminiAfter429_(model, text);
    throw geminiWaitError_(model, until, '429');
  }
  if (code === 503) {
    // v164: Gemini503はGoogle検索429でもGemini429でもない一時障害。
    // 毎件繰り返し試して枠と呼び出し回数を使わないよう短く休止し、
    // 直接経路（検索・商品ページ・主画像）は止めずに続ける。
    var until503 = minutesFromNow_(2);
    PropertiesService.getScriptProperties().setProperty(
      geminiPropertyPrefix_(model) + '_PAUSED_UNTIL',
      String(until503.getTime()));
    PropertiesService.getScriptProperties().setProperty(
      geminiPropertyPrefix_(model) + '_PAUSED_CODE', '503');
    Logger.log('Gemini503のため2分休止 model=' + model +
      ' next=' + until503.toISOString() +
      '（Google検索429・Gemini429とは別。直接経路は継続）');
    var wait503 = geminiWaitError_(model, until503, '503');
    wait503.gemini503 = true;
    wait503.geminiCode = 503;
    throw wait503;
  }
  if (code < 200 || code >= 300) {
    var message = '';
    try { message = JSON.parse(text).error.message || ''; } catch (e) {}
    var apiError = new Error('Gemini API ' + code + ' stage=' + (stage || 'unknown') +
      ' model=' + model + ': ' + String(message || text).slice(0, 300));
    apiError.geminiCode = code;
    apiError.gemini503 = code === 503;
    throw apiError;
  }
  PropertiesService.getScriptProperties()
  .setProperty(geminiPropertyPrefix_(model) + '_429_STREAK', '0');
  return JSON.parse(text);
}

function geminiResponseText_(json) {
  var parts = json && json.candidates && json.candidates[0] &&
    json.candidates[0].content && json.candidates[0].content.parts || [];
  return parts.map(function (part) { return part.text || ''; }).join('');
}

function geminiJson_(prompt, schema, maxOutputTokens, stage) {
  var json = geminiGenerate_({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: schema,
        temperature: 0,
        maxOutputTokens: maxOutputTokens || 2048
    }
  }, stage);
  var text = geminiResponseText_(json);
  if (!text) throw new Error('Geminiの応答に本文がありません');
  return JSON.parse(text.replace(/^```json\s*/i, '').replace(/```\s*$/, ''));
}

/* ============================== メール取り込み ============================== */

/**
* v128: Gmail検索はスレッド単位で返り、getMessages()には検索範囲外の
* メッセージも混ざる。範囲外が混ざると過去走査カーソルが跳んで、
* 途中のメールを見ないまま完了扱いになり得るため、必ず日付範囲で
* 絞り、同じメールを重複させない。
*/
function filterMailMessagesInRange_(messages, afterEpoch, beforeEpoch) {
  var seen = {};
  return (messages || []).filter(function (message) {
      if (!message || !message.getDate) return false;
      var id = message.getId ? message.getId() : '';
      if (id && seen[id]) return false;
      if (id) seen[id] = true;
      var epoch = Math.floor(message.getDate().getTime() / 1000);
      if (afterEpoch && epoch < afterEpoch) return false;
      if (beforeEpoch && epoch >= beforeEpoch) return false;
      return true;
  }).sort(function (a, b) { return b.getDate() - a.getDate(); }); // 新しい順
}

function searchMail_(afterEpoch, beforeEpoch, maxThreads) {
  var query = '(' + MAIL_SEARCH_TERMS.join(' OR ') +
    ') -in:trash -in:spam after:' + afterEpoch;
  if (beforeEpoch) query += ' before:' + beforeEpoch;
  var messages = [];
  GmailApp.search(query, 0, maxThreads).forEach(function (thread) {
      thread.getMessages().forEach(function (message) { messages.push(message); });
  });
  return filterMailMessagesInRange_(messages, afterEpoch, beforeEpoch);
}

/** v128: 過去走査位置をログで追える日付表示（Asia/Tokyo）。 */

/**
* v128: Gemini待ちの過去メールは走査を止めず、再試行工程へ預ける。
* 試行回数は増やさない（待っただけのメールを失敗扱いにしない）。
*/

function mailRetryDelayMinutes_(attempts, is503) {
  var delays = is503 ? [30, 120, 720, 1440] : [15, 60, 360, 1440];
  var index = Math.max(0, Math.min(Number(attempts || 0), delays.length - 1));
  return delays[index];
}

function minutesFromNow_(minutes) {
  return new Date(Date.now() + minutes * 60 * 1000);
}

function processedMail_(mailId) {
  return firestoreGet_('processedMails/' + encodeURIComponent(mailId));
}

function isProcessedDone_(row) {
  return row && ['done', 'ignored', 'ignored-delivered'].indexOf(row.status) >= 0;
}


/**
* v126: 注文確定メールの決定的な根拠。告知・発売案内（注文番号も
* 注文確定の文句も無いもの）は対象にしない。
*/
function mailOrderEvidence_(subject, body) {
  var text = String(subject || '') + '\n' + String(body || '');
  var orderMatch = text.match(
    /(?:ご?注文番号|受注番号|申込番号|申し込み番号|予約番号|order\s*(?:no\.?|number|id))\s*[:：]?\s*([A-Za-z0-9][A-Za-z0-9-]{3,})/i);
  var confirmed = /(ご注文ありがとうございます|注文が確定|ご注文を受け付け|注文を受け付け|ご予約ありがとうございます|予約が確定|申込が完了|お申し込みありがとうございます|購入が完了|お支払いが完了|支払いが完了|発券が完了)/
    .test(text);
  return {
    ok: !!(orderMatch || confirmed),
    orderNumber: orderMatch ? orderMatch[1] : '',
    confirmed: confirmed
  };
}

/**
* v126: 「商品名: / 単価: / 数量:」の明細ブロックを決定的に読む。
* Gemini抽出が空・却下でも、構造化された注文明細は取りこぼさない。
* 曖昧な発送時期（下旬等）はここでも入れない。
*/
function deterministicMailItems_(body) {
  var lines = String(body || '').replace(/\r\n/g, '\n').split('\n')
    .map(function (line) { return line.trim(); });
  var items = [];
  var seen = {};
  for (var i = 0; i < lines.length; i++) {
    var nameMatch = lines[i].match(/^(?:■|●|・)?\s*(?:商品名|品名)\s*[:：]\s*(.+)$/);
    if (!nameMatch) continue;
    var rawName = normalizeText_(nameMatch[1]).replace(/[ \t　]+/g, ' ');
    if (!rawName || isGenericGoodsName_(rawName)) continue;
    var price = null;
    var quantity = 1;
    var identifiers = [];
    for (var j = i + 1; j < Math.min(lines.length, i + 8); j++) {
      if (/^(?:■|●|・)?\s*(?:商品名|品名)\s*[:：]/.test(lines[j])) break;
      var priceMatch = lines[j].match(
        /^(?:単価|価格|金額|販売価格)\s*[:：]?\s*[¥￥]?\s*([0-9][0-9,]*)\s*円?/);
      if (priceMatch && price === null) {
        price = Number(priceMatch[1].replace(/,/g, ''));
      }
      var qtyMatch = lines[j].match(/^(?:数量|個数)\s*[:：]?\s*([0-9]+)/);
      if (qtyMatch) quantity = Math.max(1, Number(qtyMatch[1]));
      var codeMatch = lines[j].match(
        /^(?:商品コード|品番|型番|ISBN|JAN)\s*[:：]?\s*([A-Za-z0-9-]+)/i);
      if (codeMatch) identifiers.push(codeMatch[1]);
    }
    // 明細の前行にある商品コードも拾う
    for (var k = Math.max(0, i - 2); k < i; k++) {
      var prevCode = lines[k].match(
        /^(?:商品コード|品番|型番|ISBN|JAN)\s*[:：]?\s*([A-Za-z0-9-]+)/i);
      if (prevCode && identifiers.indexOf(prevCode[1]) < 0) {
        identifiers.push(prevCode[1]);
      }
    }
    var key = nameKey_(rawName) + '|' + (price || '');
    if (seen[key]) continue;
    seen[key] = true;
    items.push({
      name: rawName, work: '', price: price, quantity: quantity,
      // v129: 明細経路でも購入方法を判定する。チケット・入場・
      // リストバンドを一律onlineにして配送待ちにしない。
      purchaseMethod: classifyPurchaseMethod_({ name: rawName }, null),
      identifiers: identifiers
    });
  }
  return normalizeMailWork_(items);
}


/**
* v127: 構造化明細（商品名/単価/数量）が全部そろう注文確定メールは
* Geminiなしで読める。過去走査がGemini間隔待ちで止まらない形。
* 値段の無い明細・注文根拠の無い告知は対象にしない。
*/
/**
* v129: 明細メールの種別を文面で判定する。発送・配達のメールを
* 一律「注文」にすると、届いたものまで配送待ちのままになる。
* 「到着しましたら」「お受け取り済みのお客様」のような条件・案内の
* 文面は配達完了の根拠にしない。
*/
function deterministicMailType_(subject, body) {
  var text = String(subject || '') + '\n' + String(body || '');
  if (/(配達完了|お届け完了|配達しました|お届けしました|受取完了|受け取り完了|商品が到着しました(?!ら)|お荷物が到着しました(?!ら))/
      .test(text)) {
    return 'delivery';
  }
  if (/(発送完了|発送しました|発送いたしました|出荷完了|配送業者へ引き渡し|配送業者へお渡し|引き渡しをいたしました)/
      .test(text)) {
    return 'shipping';
  }
  return 'order';
}
function deterministicExtracted_(subject, body, from) {
  var evidence = mailOrderEvidence_(subject, body);
  if (!evidence.ok) return null;
  var items = deterministicMailItems_(body);
  if (!items.length) return null;
  if (items.some(function (item) { return item.price == null; })) return null;
  return {
    isGoodsMail: true, mailType: deterministicMailType_(subject, body),
    orderNumber: evidence.orderNumber,
    shop: senderShopName_(from || ''),
    items: items,
    mailText: String(subject || '') + '\n' + String(body || ''),
    mailFrom: from || '', mailSubject: subject || '',
    imageCandidates: []
  };
}

/**
* v126: 同じ会計で複数商品に共通する【作品名】接頭辞は作品名として
* そろえる。同じ作品・一会計がバラバラに表示されない形にする。
* 【完全受注生産】のような生産形態の接頭辞は作品名にしない。
*/
function normalizeMailWork_(items) {
  var list = items || [];
  var prefixOf = function (name) {
    var m = normalizeText_(name).match(/^[【『]([^】』]{2,60})[】』]\s*(.+)$/);
    if (!m) return null;
    if (/(完全受注生産|受注生産|予約|特典|限定|先行販売|再販|新商品|公式|イベント|通常版|限定版)/
      .test(m[1])) return null;
    // v133: 【グッズ-Tシャツ】はカテゴリ。作品名にしない。
    if (isLabelWork_(m[1])) return null;
    return { work: normalizeText_(m[1]),
      rest: normalizeText_(m[2]).replace(/[ \t　]+/g, ' ') };
  };
  var counts = {};
  list.forEach(function (item) {
    var p = prefixOf(item && item.name);
    if (p) counts[p.work] = (counts[p.work] || 0) + 1;
  });
  list.forEach(function (item) {
    var p = prefixOf(item && item.name);
    if (!p || counts[p.work] < 2) return;
    if (!normalizeText_(item.work)) item.work = p.work;
    // 商品名は材料の表記のまま残す。作品名を外すと、商品ページ特定で
    // 画像が入らなくなる商品があるため（表示のまとめは作品名で行う）。
  });
  return list;
}

/** v126: 処理済みでもグッズ・確認待ちが無い注文メールは見直す。 */

/**
* v126: 抽出結果の行き先。注文根拠があるのに何も入らなかったメールを
* 処理済みとして固定せず、再試行に回す。告知は無視のまま。
*/
function mailProcessOutcome_(extracted, counts, orderEvidence, pastScan, attempts) {
  counts = counts || {};
  var captured = (counts.created || 0) + (counts.updated || 0) +
    (counts.pending || 0);
  if (captured > 0) return 'done';
  if (pastScan && extracted && extracted.mailType === 'delivery') {
    return 'ignored-delivered';
  }
  if ((counts.skipped || 0) > 0 && !(counts.rejected || 0)) return 'done';
  // v127: 注文根拠の文句だけある非グッズ申込メール等で詰まらないよう、
  // 何も入らない再試行は2回まで。過ぎたら無視して先へ進む。
  if (Number(attempts || 0) >= 2) return 'ignored';
  if (orderEvidence && orderEvidence.ok) return 'retry';
  if (extracted && ['order', 'shipping', 'planned']
    .indexOf(extracted.mailType) >= 0) return 'retry';
  return 'ignored';
}

/**
* v126: 工程の公平化。補完が先に回り続けて過去メールが後回しに
* ならないよう、5分ごとにメール優先と補完優先を入れ替える。
*/
function stageOrder126_(nowMs) {
  // v129: 過去走査を毎回先頭に置くと、走査が長引く間ずっと
  // 画像・情報補完が始まらず、入ったグッズの画像が出ないままになる。
  // 5分ごとに過去走査優先と補完優先を入れ替える。
  // v133: 過去メール遡りは本人の指示で停止。未配送は出そろっており、
  // これ以上購入済みを増やさない。新着・再試行・補完は続ける。
  return ['enrichment', 'new', 'retry'];
}

/** 新着メールを1通だけ処理する。処理したら true。 */
function processOneNewMail_() {
  var props = PropertiesService.getScriptProperties();
  var lastEpoch = parseInt(prop_(CONFIG_KEYS.LAST_GMAIL_CHECK_EPOCH) || '0', 10);
  if (!lastEpoch) {
    props.setProperty(CONFIG_KEYS.LAST_GMAIL_CHECK_EPOCH,
      String(Math.floor(Date.now() / 1000)));
    return false;
  }
  var messages = searchMail_(lastEpoch - 1, 0, 30)
  .filter(function (m) { return m.getDate().getTime() / 1000 >= lastEpoch - 1; })
  .sort(function (a, b) { return a.getDate() - b.getDate(); }); // 古い順
  for (var i = 0; i < messages.length; i++) {
    var message = messages[i];
    var existing = processedMail_(message.getId());
    if (isProcessedDone_(existing)) continue;
    if (existing && existing.nextAt &&
      new Date(existing.nextAt).getTime() > Date.now()) continue;
    processMailMessage_(message, { pastScan: false });
    props.setProperty(CONFIG_KEYS.LAST_GMAIL_CHECK_EPOCH,
      String(Math.floor(message.getDate().getTime() / 1000)));
    return true;
  }
  props.setProperty(CONFIG_KEYS.LAST_GMAIL_CHECK_EPOCH,
    String(Math.floor(Date.now() / 1000)));
  return false;
}

/** 再試行待ちメールを1通だけ処理する。 */
function processOneRetryMail_() {
  var rows = firestoreQueryEquals_('processedMails', 'status', 'retry')
  .concat(firestoreQueryEquals_('processedMails', 'status', 'error'))
  .filter(function (row) {
      return !row.nextAt || new Date(row.nextAt).getTime() <= Date.now();
  })
  .sort(function (a, b) {
      return new Date(a.nextAt || a.attemptAt || 0) -
      new Date(b.nextAt || b.attemptAt || 0);
  });
  if (!rows.length) return false;
  var mailId = rows[0].mailId || rows[0].id;
  var message = GmailApp.getMessageById(mailId);
  if (!message) {
    firestorePatch_('processedMails/' + encodeURIComponent(mailId), {
        status: 'ignored', processedAt: new Date(), nextAt: null,
        error: 'メールが見つかりません'
    });
    return true;
  }
  processMailMessage_(message, { pastScan: true });
  return true;
}

/**
* 過去メールを古い方へ進める。未到着だけ取り込む。
* v128: Gemini待ちメールで走査自体を止めない。待ち分は再試行工程へ
* 預けてカーソルを進め、決定的明細など今読めるメールを先に反映する。
* 開始位置・終了位置の日付を毎回ログに出す。
*/

/**
* メール1通を抽出して反映する。
* 戻り値: 'done' | 'skip' | 'retry' | 'interrupted' | 'waiting'
*/
function processMailMessage_(message, options) {
  options = options || {};
  var mailId = message.getId();
  var existing = processedMail_(mailId);
  // v126: 取りこぼし再確認のときだけ、処理済みでも読み直す
  if (isProcessedDone_(existing) && !options.forceRecheck) return 'skip';
  var attempts = existing && existing.attempts ? Number(existing.attempts) : 0;

  if (existing && existing.status === 'extracting') {
    // ロックがあるので、これは前回が途中で終わった印
    attempts++;
    firestorePatch_('processedMails/' + encodeURIComponent(mailId), {
        mailId: mailId, status: 'retry', attempts: attempts,
        attemptAt: new Date(),
        nextAt: minutesFromNow_(mailRetryDelayMinutes_(attempts - 1, false)),
        error: '前回の抽出が途中で終わりました', updatedAt: new Date()
    });
    return 'interrupted';
  }
  if (existing && existing.nextAt &&
    new Date(existing.nextAt).getTime() > Date.now()) return 'waiting';

  // 外部待ちの前に試行を記録する。タイムアウトしても次回に分かる
  firestorePatch_('processedMails/' + encodeURIComponent(mailId), {
      mailId: mailId, status: 'extracting', attempts: attempts,
      attemptAt: new Date(), nextAt: null, updatedAt: new Date()
  });

  var extracted;
  // v127: 過去走査の構造化明細はGeminiなしで先に読む（間隔待ちで止めない）
  if (options.pastScan) {
    extracted = deterministicExtracted_(message.getSubject() || '',
      message.getPlainBody() || '', message.getFrom() || '');
  }
  // v122: 既に登録されてる場所・イベント名の一覧を読み取りに一緒に渡す。
  // 一覧は後段の反映でも同じものを使う（取得は1回だけ）。
  var goodsList = loadAllGoodsForMail_();
  try {
    if (!extracted) extracted = extractMailWithGemini_(message, attempts >= 2 ? 4000 : 8000,
      knownPlacesFromGoods_(goodsList));
  } catch (e) {
    if (e && e.geminiWaitUntil) {
      firestorePatch_('processedMails/' + encodeURIComponent(mailId), {
          mailId: mailId, status: 'retry', attempts: attempts,
          attemptAt: new Date(), nextAt: e.geminiWaitUntil,
          error: String(e.message || e).slice(0, 500), updatedAt: new Date()
      });
      return 'waiting';
    }
    // v126: Gemini抽出が失敗しても、構造化された注文明細は読む
    var fallbackBody = message.getPlainBody() || '';
    var fallbackEvidence = mailOrderEvidence_(
      message.getSubject() || '', fallbackBody);
    var fallbackItems = fallbackEvidence.ok
      ? deterministicMailItems_(fallbackBody) : [];
    if (fallbackItems.length) {
      extracted = {
        isGoodsMail: true, mailType: 'order',
        orderNumber: fallbackEvidence.orderNumber,
        shop: senderShopName_(message.getFrom() || ''),
        items: fallbackItems,
        mailText: (message.getSubject() || '') + '\n' + fallbackBody,
        mailFrom: message.getFrom() || '',
        mailSubject: message.getSubject() || '',
        imageCandidates: []
      };
    } else {
    var delay = mailRetryDelayMinutes_(attempts, !!(e && e.gemini503));
    firestorePatch_('processedMails/' + encodeURIComponent(mailId), {
        mailId: mailId, status: 'retry', attempts: attempts + 1,
        attemptAt: new Date(), nextAt: minutesFromNow_(delay),
        error: String(e).slice(0, 500), updatedAt: new Date()
    });
    Logger.log('メール抽出失敗：' + mailId + '（' + delay + '分後に再試行） ' + e);
    return 'retry';
    }
  }

  var plainBody = message.getPlainBody() || '';
  var orderEvidence = mailOrderEvidence_(
    message.getSubject() || '', plainBody);
  if (extracted && extracted.items) normalizeMailWork_(extracted.items);

  // v126: Geminiが「グッズメールではない／商品0件」でも、注文根拠と
  // 構造化明細があれば決定的に読む。告知メールは根拠が無いので作らない。
  if ((!extracted || !extracted.isGoodsMail ||
      !extracted.items || !extracted.items.length) && orderEvidence.ok) {
    var deterministic = deterministicMailItems_(plainBody);
    if (deterministic.length) {
      extracted = {
        isGoodsMail: true, mailType: 'order',
        orderNumber: orderEvidence.orderNumber,
        shop: senderShopName_(message.getFrom() || ''),
        items: deterministic,
        mailText: (message.getSubject() || '') + '\n' + plainBody,
        mailFrom: message.getFrom() || '',
        mailSubject: message.getSubject() || '',
        imageCandidates: (extracted && extracted.imageCandidates) || []
      };
    }
  }

  var counts = { created: 0, updated: 0, pending: 0, rejected: 0, skipped: 0 };
  function countOutcome_(outcome) {
    if (counts[outcome] !== undefined) counts[outcome]++;
    else counts.rejected++;
  }

  if (extracted && extracted.isGoodsMail && extracted.items &&
      extracted.items.length &&
      !(options.pastScan && extracted.mailType === 'delivery')) {
    extracted.items.forEach(function (item, index) {
        countOutcome_(upsertGoodsFromMail_(
          item, extracted, message, goodsList, options, index));
    });
    // v126: 全件却下なら、構造化明細でもう一度だけ読む
    var captured = counts.created + counts.updated + counts.pending;
    if (!captured && !counts.skipped && orderEvidence.ok) {
      var retryItems = deterministicMailItems_(plainBody).filter(
        function (item) {
          return !extracted.items.some(function (tried) {
            return nameCompatible_(tried.name, item.name) &&
              normalizeText_(tried.work) === normalizeText_(item.work);
          });
        });
      if (retryItems.length) {
        var retryExtracted = Object.assign({}, extracted, {
          mailType: 'order',
          orderNumber: extracted.orderNumber || orderEvidence.orderNumber,
          shop: extracted.shop || senderShopName_(message.getFrom() || ''),
          items: retryItems
        });
        retryItems.forEach(function (item, index) {
            countOutcome_(upsertGoodsFromMail_(item, retryExtracted,
              message, goodsList, options, 100 + index));
        });
        extracted = retryExtracted;
      }
    }
  }

  var outcome = mailProcessOutcome_(
    extracted, counts, orderEvidence, !!options.pastScan, attempts);
  var record = {
    mailId: mailId, status: outcome,
    subject: message.getSubject() || '',
    mailType: (extracted && extracted.mailType) || '',
    orderNumber: (extracted && extracted.orderNumber) ||
      orderEvidence.orderNumber || '',
    itemCount: (extracted && extracted.items) ? extracted.items.length : 0,
    createdCount: counts.created, updatedCount: counts.updated,
    pendingCount: counts.pending, rejectedCount: counts.rejected,
    processedAt: new Date(), error: ''
  };
  if (options.forceRecheck) { record.recheck126 = true; record.recheck128 = true; }
  if (outcome === 'retry') {
    var retryDelay = mailRetryDelayMinutes_(attempts, false);
    record.attempts = attempts + 1;
    record.attemptAt = new Date();
    record.nextAt = minutesFromNow_(retryDelay);
    record.error = '注文根拠があるのに商品が入らなかったため再試行します';
    Logger.log('メール取りこぼし再試行：' + mailId + '（' +
      retryDelay + '分後）' + (message.getSubject() || '').slice(0, 80));
  } else {
    record.nextAt = null;
  }
  firestorePatch_('processedMails/' + encodeURIComponent(mailId), record);
  return outcome === 'retry' ? 'retry' : 'done';
}

function loadWorkerGoods_() {
  return firestoreList_('goods').filter(function (goods) {
      return !goods.deletedAt &&
      ['planned', 'waiting', 'purchased', 'arrived'].indexOf(goods.status) >= 0;
  });
}
/** v110: メール取り込みでは削除済みカードも読み、削除記録を墓標として使う。 */
function loadAllGoodsForMail_() {
  return firestoreList_('goods').filter(function (goods) {
      return goods.deletedAt ||
      ['planned', 'waiting', 'purchased', 'arrived'].indexOf(goods.status) >= 0;
  });
}
/**
* v110: 削除済みカードをメールで復活させないか。
* 総称・告知由来、注文番号の無い再登録は止める。新しい注文番号と
* 注文確定メールで本当に買い直したものだけ新規を許す。
*/
function mailRecreatesDeleted_(goodsList, candidate, evidence) {
  var name = normalizeText_(candidate && candidate.name);
  if (!name) return false;
  var realOrder = evidence && evidence.mailType === 'order' &&
    normalizeText_(candidate.orderNumber);
  if (userApprovedDelete94_({
        name: name, orderNumber: candidate.orderNumber,
        purchaseDate: candidate.purchaseDate
      }) && !realOrder) return true;
  // v152: 本人指示で消したカードは、注文メールでも復活させない。
  if (userApprovedDelete152_({ name: name, price: candidate.price })) return true;
  // v196: 家電・日用品はグッズではない。作品名の無い家電・日用品は
  // 新着・再試行どちらのメールでも自動登録しない（手動登録は別経路）。
  if (householdGoodsName196_(name, candidate.work)) return true;
  if (isGenericGoodsName_(name)) return true;
  return (goodsList || []).some(function (goods) {
      if (!goods.deletedAt || !nameCompatible_(goods.name, name)) return false;
      if (realOrder && normalizeText_(goods.orderNumber) !==
          normalizeText_(candidate.orderNumber)) return false;
      return true;
  });
}

/** メール本文の抜粋。注文番号・日付・価格の行を優先して残す。 */
function mailBodyExcerpt_(body, limit) {
  var text = String(body || '').replace(/\r\n/g, '\n');
  if (text.length <= limit) return text;
  var lines = text.split('\n');
  var important = lines.filter(function (line) {
      return /(注文|予約|受注|発売|販売|お届け|到着|配達|発送|価格|円|チケット|入場|リストバンド|ISBN|JAN|商品|合計)/.test(line);
  }).join('\n');
  var head = text.slice(0, Math.floor(limit * 0.6));
  var merged = head + '\n---\n' + important;
  return merged.slice(0, limit);
}

/** 差出人表示名を店名として読む（例: AMNIBUS <noreply@...>）。 */
function senderShopName_(from) {
  var text = normalizeText_(from);
  var m = text.match(/^"?([^"<]+?)"?\s*</);
  var name = m ? normalizeText_(m[1]) : '';
  return name && !/@/.test(name) ? name : '';
}

function extractMailWithGemini_(message, bodyLimit, knownPlaces) {
  var html = message.getBody() || '';
  var body = mailBodyExcerpt_(
    message.getPlainBody() || stripHtml_(html), bodyLimit || 8000);
  var imageCandidates = extractImageCandidates_(html).slice(0, 10);

  var prompt = [
    '次のメールが、グッズの注文・予約・受注・当選・抽選・申込・支払い・チケット・入場・交換・発送・到着に関するものか判定し、内容をJSONで抽出してください。',
    'ルール:',
    '- メールに書かれていない情報は推測しない。不明な項目は空文字またはnullにする。',
    '- 商品が複数あれば items に分ける。price はその商品1つの価格（円の整数、送料・合計は含めない）。',
    '- 「まとめ発送予約対象商品」「対象商品」「購入者限定」「イベント」のような総称・手続き文句を商品名にしない。実商品が列挙されていれば商品ごとに分け、特定できなければ name を空文字にした item を1件だけ返す。',
    '- name には判別に必要な情報を含める。チケット・入場券は日付と券種（午前入場・アーリー入場・一般入場など）まで名前に含める。例「コミックマーケット 1日目 午前入場リストバンド」。版・キャラクター・サイズ・色・号・巻も省略しない。',
    '- orderNumber はメールにそのまま明記された値だけ。作らない。',
    '- purchaseDate は注文日だけ。購入期限・支払期限・申込締切を入れない。明記が無ければnull。purchaseEvidence には注文日が書かれた本文の一文をそのまま引用する（要約・言い換え禁止）。',
    '- saleStartAt は販売開始・予約開始・受注開始・発売日の明記がある場合だけ。期間表記は開始側だけ。締切・終了日は入れない。saleStartEvidence には本文の一文をそのまま引用する（要約・言い換え禁止）。引用できなければnull。',
    '- deliveryDate はお届け予定・到着予定・配達予定として具体的な届く日が書かれている場合だけ。発売日・発送予定日は入れない。お届け時期・発送時期が「2027年3月下旬より順次発送」のような上旬・中旬・下旬・年月だけの曖昧な時期なら、deliveryDate も deliveryEstimateText も空にする。月末日などへ変換しない。deliveryEvidence には本文の一文をそのまま引用する（要約・言い換え禁止）。引用できなければnull。',
    '- 日付だけ書かれていれば時刻を付けない。',
    '- mailType は planned（抽選申込・当選・支払い待ち・これから購入や交換）/ order（注文・予約・受注・申込の確定、まとめ発送の確定、支払い完了、発券）/ shipping（発送）/ delivery（配達完了・到着・受取完了）/ other。',
    '- purchaseMethod は商品ごとに local（現地）/ online（通販）。チケット・入場・リストバンド・現地受け取り・店頭受け取り・会場交換は local。配送で届くものは online。',
    '- localDateTime は現地の開催・入場・受け取り・交換の開始日時、localEndDateTime は終了日時、place は会場・店舗。購入日・販売開始・申込期限を入れない。',
    '- 場所・イベント名の統一: place にはメールにある表記をそのまま入れる。placeKnown には、既存の場所・イベント一覧の中で同じ場所・同じイベントを指すものがあれば、その表記を一覧からそのまま写す。無ければ空文字。一覧に無い表記を placeKnown に作らない。メールに場所・イベントの明記が無ければ place も placeKnown も空文字にする（一覧から推測しない）。略称と正式名、イベント名と会場名、表記ゆれのように同じものを指す場合は同じとしてよいが、別の場所・別のイベント・別の回（回数や番号が違うもの）は寄せない。一覧で複数当てはまる場合は上の方を選ぶ。',
    (knownPlaces && knownPlaces.length
      ? '既存の場所・イベント一覧（優先順）: ' + knownPlaces.map(function (p, n) {
          return (n + 1) + '. ' + p;
        }).join(' / ')
      : '既存の場所・イベント一覧: なし'),
    '- work は作品名・シリーズ名が明記されている場合だけ。合同誌は「合同誌」、創作は「創作」。',
    '- identifiers には明記されたISBN・JAN・型番・品番・商品コードだけ。無ければ空配列。',
    '',
    '件名: ' + (message.getSubject() || ''),
    '差出人: ' + (message.getFrom() || ''),
    '日時: ' + message.getDate().toISOString(),
    '本文:',
    body
  ].join('\n');

  var itemSchema = {
    type: 'OBJECT',
    properties: {
      name: { type: 'STRING' },
      work: { type: 'STRING' },
      price: { type: 'INTEGER', nullable: true },
      quantity: { type: 'INTEGER', nullable: true },
      sourceUrl: { type: 'STRING' },
      purchaseMethod: { type: 'STRING', enum: ['online', 'local'] },
      localDateTime: { type: 'STRING', nullable: true },
      localEndDateTime: { type: 'STRING', nullable: true },
      place: { type: 'STRING' },
      placeKnown: { type: 'STRING' },
      identifiers: { type: 'ARRAY', items: { type: 'STRING' } },
      saleStartAt: { type: 'STRING', nullable: true },
      saleStartEvidence: { type: 'STRING' },
      deliveryDate: { type: 'STRING', nullable: true },
      deliveryEstimateText: { type: 'STRING' },
      deliveryEvidence: { type: 'STRING' }
    },
    required: ['name']
  };
  var schema = {
    type: 'OBJECT',
    properties: {
      isGoodsMail: { type: 'BOOLEAN' },
      mailType: { type: 'STRING',
        enum: ['planned', 'order', 'shipping', 'delivery', 'other'] },
      orderNumber: { type: 'STRING' },
      shop: { type: 'STRING' },
      purchaseDate: { type: 'STRING', nullable: true },
      purchaseEvidence: { type: 'STRING' },
      deliveryDate: { type: 'STRING', nullable: true },
      deliveryEstimateText: { type: 'STRING' },
      deliveryEvidence: { type: 'STRING' },
      items: { type: 'ARRAY', items: itemSchema }
    },
    required: ['isGoodsMail', 'mailType', 'items']
  };

  var extracted = geminiJson_(prompt, schema, 8192, 'mail-extraction');
  extracted.mailText = (message.getSubject() || '') + '\n' + body;
  extracted.mailFrom = message.getFrom() || '';
  extracted.mailSubject = message.getSubject() || '';
  extracted.imageCandidates = imageCandidates;
  (extracted.items || []).forEach(function (item) {
      item.name = ensureTicketName_(item.name, extracted.mailText,
      message.getSubject() || '');
      item.purchaseMethod = classifyPurchaseMethod_(item, extracted);
  });
  return extracted;
}

/** チケット名に、日付・券種がメールに明記されていれば必ず含める。 */
function ensureTicketName_(name, mailText, subject) {
  var result = normalizeText_(name);
  if (!result) return result;
  var ticketLike = /(チケット|入場|リストバンド|券)/.test(result + subject);
  if (!ticketLike) return result;
  ['アーリー入場', '午前入場', '一般入場', '1日目', '2日目', '3日目'].forEach(
    function (word) {
      if (mailText.indexOf(word) >= 0 && result.indexOf(word) < 0) {
        result += ' ' + word;
    }
  });
  var dateInSubject = subject.match(/(\d{1,2})月(\d{1,2})日/);
  if (dateInSubject && result.indexOf(dateInSubject[0]) < 0 &&
    !/\d{1,2}月\d{1,2}日/.test(result)) {
    result += ' ' + dateInSubject[0];
  }
  return result;
}

function classifyPurchaseMethod_(item, extracted) {
  var text = String(item.name || '');
  if (/(チケット|入場|リストバンド|現地|店頭受取|店頭受け取り|会場交換)/.test(text)) {
    return 'local';
  }
  if (item.purchaseMethod === 'local' || item.purchaseMethod === 'online') {
    return item.purchaseMethod;
  }
  return 'online';
}

function statusFromMail_(mailType, purchaseMethod) {
  // v129: 現地もの（チケット・入場・リストバンド）は発送メールでも
  // 配送待ちにしない。フロントの状態の流れ（現地の配送待ち＝購入済）
  // とそろえる。
  if (purchaseMethod === 'local') {
    return ['delivery', 'shipping', 'order'].indexOf(mailType) >= 0
      ? 'purchased' : 'planned';
  }
  if (mailType === 'delivery') return 'arrived';
  if (mailType === 'shipping' || mailType === 'order') return 'waiting';
  return 'planned';
}

/** 抽出結果1商品分を、共通入口を通して新規作成・更新・確認待ちにする。 */
function upsertGoodsFromMail_(item, extracted, message, goodsList, options, itemIndex) {
  var mailDate = message.getDate();
  var purchaseMethod = item.purchaseMethod || 'online';
  // v122: 同じメールの先行分も含め、既存の場所表記へ寄せる
  var knownPlaces = knownPlacesFromGoods_(goodsList);
  var candidate = {
    name: item.name || '',
    work: item.work || '',
    price: item.price,
    quantity: item.quantity,
    purchaseMethod: purchaseMethod,
    status: statusFromMail_(extracted.mailType, purchaseMethod),
    saleStartAt: item.saleStartAt || null,
    // 購入日は注文日。明記が無くても注文確定メール自体の日付は注文日。
    // まとめ発送の確定（order）で最新メールへ更新される。発送・到着では動かさない
    purchaseDate: extracted.purchaseDate ||
      (extracted.mailType === 'order' ? mailDate : null),
    deliveryDate: item.deliveryDate || extracted.deliveryDate || null,
    deliveryEstimateText: item.deliveryEstimateText ||
      extracted.deliveryEstimateText || '',
    localDateTime: item.localDateTime || null,
    localEndDateTime: item.localEndDateTime || null,
    place: resolveKnownPlace_(item.place || '', item.placeKnown || '',
      knownPlaces),
    shop: extracted.shop || '',
    orderNumber: extracted.orderNumber || '',
    sourceUrl: item.sourceUrl || '',
    identifiers: item.identifiers || []
  };
  var evidence = {
    mailText: extracted.mailText,
    mailFrom: extracted.mailFrom || '',
    mailSubject: extracted.mailSubject || '',
    origin: 'mailId=' + message.getId() + ' subject=' +
      (message.getSubject() || '').slice(0, 120),
    mailDate: mailDate,
    purchaseEvidence: extracted.purchaseEvidence || '',
    saleStartEvidence: item.saleStartEvidence || '',
    deliveryEvidence: item.deliveryEvidence || extracted.deliveryEvidence || '',
    pastScan: !!options.pastScan,
    mailType: extracted.mailType || '',
    shop: extracted.shop || '',
    goodsName: item.name || '',
    placeRaw: item.place || '',
    knownPlaces: knownPlaces
  };

  if (mailRecreatesDeleted_(goodsList, candidate, evidence)) {
    Logger.log('削除済みカードの再登録を止めた：' + candidate.name);
    return 'skipped';
  }
  var target = findTarget_(goodsList, candidate, evidence);
  if (target.kind === 'pending') {
    addPendingConfirmation_(target, candidate, message, extracted);
    return 'pending';
  }
  evidence.genericTargetOk = target.genericTargetOk;
  var existing = target.kind === 'one' ? target.existing : null;

  // 過去走査では到着済み・購入済みの現地ものを新規には取り込まない
  // （未到着のみ）。ただし既にカードがあるものは、配達・購入の
  // メールで状態を前へ進める。ここで飛ばすと、届いたものが
  // 配送待ちのまま固定される（v129）。
  // v196: 過去・再試行メールでは新規カードを一切作らない。過去遡りは
  // v133で停止済みだが、再試行工程（pastScan）が過去由来メールから
  // 未配送だけ新規作成できる形が残り、家電・日用品が増える経路だった。
  // 再試行の役割は既存カードの状態更新だけにし、新規作成は新着メール
  // （pastScanでない経路）だけにする。
  if (options.pastScan && !existing) {
    return 'skipped';
  }
  if (options.pastScan && existing && existing.status === 'arrived') {
    return 'skipped';
  }

  var decision = admitWrite_(existing, candidate, 'mail', evidence);
  if (decision.action === 'pending') {
    addPendingConfirmation_(target, candidate, message, extracted);
    return 'pending';
  }
  if (decision.action === 'reject') return 'rejected';

  var now = new Date();
  if (decision.action === 'create') {
    var fields = Object.assign({
        themeColor: '#9fd0ff',
        reminderMinutes: null,
        memo: '',
        manualFields: {},
        sourceMailId: message.getId(),
        lastMailId: message.getId(),
        lastMailAt: mailDate,
        lastMailType: extracted.mailType || '',
        // v130: 発送完了メールの日付。5日経ったら配送待ちから購入済へ
        // 進める判定に使う（表示項目ではない簿記）。
        shippedAt: extracted.mailType === 'shipping' ? mailDate : null,
        imageStatus: isImageMissing_(decision.fields) ? 'pending' : 'done',
        imageRouteVersion: 187,
        imageCandidates: (extracted.imageCandidates || []).slice(0, 10),
        infoNextAt: now,
        imageNextAt: now,
        createdAt: now,
        updatedAt: now,
        provenance: decision.provenance || {}
    }, decision.fields);
    var id = 'mail-' + hashId_(message.getId() + '|' + (itemIndex || 0) + '|' + fields.name);
    firestorePatch_('goods/' + encodeURIComponent(id), fields);
    goodsList.push(Object.assign({ id: id }, fields));
    Logger.log('登録追加：' + fields.name);
    return 'created';
  }

  // update: 実際に変わった項目だけ書く。簿記（最終メール）は一緒に進める
  var patch = Object.assign({}, decision.fields);
  if (decision.changed.length) {
    patch.provenance = Object.assign({}, existing.provenance || {},
      decision.provenance || {});
  }
  var bookkeeping = {
    lastMailId: message.getId(),
    lastMailAt: mailDate,
    lastMailType: extracted.mailType || ''
  };
  var stale = existing.lastMailAt &&
    new Date(existing.lastMailAt).getTime() > mailDate.getTime();
  if (!stale) Object.assign(patch, bookkeeping);
  // v130: 発送完了メールの日付は、古いメールでも簿記として残す
  // （既にある発送日より古いものでは上書きしない）。
  if (extracted.mailType === 'shipping') {
    var prevShippedAt = existing.shippedAt
      ? parseCandidateDate_(existing.shippedAt) : null;
    if (!prevShippedAt || mailDate.getTime() > prevShippedAt.getTime()) {
      patch.shippedAt = mailDate;
    }
  }
  if (!Object.keys(decision.fields).length && stale && !patch.shippedAt) {
    return 'skipped';
  }
  patch.updatedAt = now;
  firestorePatch_('goods/' + encodeURIComponent(existing.id), patch);
  logGoodsChange_('mail/' + (extracted.mailType || '') + (options.pastScan ? '/pastScan' : ''),
    existing, decision, 'mailId=' + message.getId() + ' mailDate=' + mailDate.toISOString() +
    ' subject=' + (message.getSubject() || '').slice(0, 80));
  Object.assign(existing, patch);
  return 'updated';
}

function addPendingConfirmation_(target, candidate, message, extracted) {
  var generic = !normalizeText_(candidate.name) ||
    isGenericGoodsName_(candidate.name);
  var pendingId = 'pending-' + hashId_(message.getId() + '|' +
    (candidate.name || '') + '|' + (candidate.orderNumber || ''));
  var fields = {
    type: generic ? 'generic-name' : 'duplicate',
    status: 'pending',
    message: generic ? '商品名が特定できません' : '同じ商品が登録されています',
    candidate: sanitizeCandidateForPending_(candidate),
    // 確認後に共通入口で根拠確認できるよう、メール本文と日付も一緒に残す
    evidence: String(extracted.mailText || '').slice(0, 8000),
    evidenceOrigin: 'mailId=' + message.getId() + ' subject=' +
      (message.getSubject() || '').slice(0, 120),
    mailDate: message.getDate(),
    mailId: message.getId(),
    orderNumber: candidate.orderNumber || '',
    createdAt: new Date(),
    updatedAt: new Date()
  };
  if (target.existing) {
    fields.existingGoodsId = target.existing.id;
    fields.existingName = target.existing.name || '';
  }
  firestorePatch_('pendingConfirmations/' + encodeURIComponent(pendingId), fields);
  Logger.log('確認待ち追加：' +
    (normalizeText_(candidate.name) || '商品名不明') +
    '（' + (target.reason || fields.message) + '）');
}

function sanitizeCandidateForPending_(candidate) {
  var out = {};
  GOODS_FIELDS.forEach(function (field) {
      if (candidate[field] !== undefined && candidate[field] !== null &&
      candidate[field] !== '') out[field] = candidate[field];
  });
  if (!out.status) out.status = 'planned';
  if (!out.purchaseMethod) out.purchaseMethod = 'online';
  if (!out.quantity) out.quantity = 1;
  return out;
}

function logGoodsChange_(sourceLabel, existing, decision, provenance) {
  if (!decision.changed.length) return;
  Logger.log('変更：' + (existing ? existing.name : '') + ' 経路=' + sourceLabel +
    ' 根拠=' + provenance + ' ' + decision.changed.map(function (field) {
      var prov = decision.provenance && decision.provenance[field];
      return field + ':' + formatLogValue_(existing ? existing[field] : '') +
        '->' + formatLogValue_(decision.fields[field]) +
        (prov && prov.evidence ? ' 「' + prov.evidence.slice(0, 120) + '」' : '');
    }).join(', '));
}
function formatLogValue_(value) {
  if (value instanceof Date) {
    var parts = jstParts_(value);
    return parts.year + '-' + parts.month + '-' + parts.day;
  }
  return String(value).slice(0, 60);
}

function extractImageCandidates_(html) {
  var urls = [];
  var seen = {};
  var re = /<img[^>]+src=["']([^"']+)["']/gi;
  var m;
  while ((m = re.exec(html || '')) && urls.length < 20) {
    var url = decodeHtmlEntities_(m[1]);
    if (!/^https?:\/\//i.test(url)) continue;
    if (isShopDefaultImage_(url, '') || isPlaceholderImage_(url, '')) continue;
    if (seen[url]) continue;
    seen[url] = true;
    urls.push(url);
  }
  return urls;
}

/* ============================== 情報検索 / 画像検索 ============================== */
/*
* 商品ページを特定し（ISBN/JAN/商品名）、情報と画像を検索して入れる。
* 候補集めで終わらせない: 検索 → ページ取得 → 抽出 → admitWrite_ → 保存を
* 同じ工程で続ける。項目ごとに独立して埋める（価格が取れなくても画像は入れる）。
* 失敗したら経路（検索語×検索エンジン）を回転して別経路で再試行する。
* 試行・候補はログに書かない。実際に増えた項目だけ書く。
*/

function isImageMissing_(goods) {
  return !normalizeText_(goods.imageUrl) && !normalizeText_(goods.imageData);
}

/**
 * v201: 画像の完了状態を1項目（imageStatus）で管理する。
 * 対象判定（完了か？）と採用判定（入れてよいか？）を完全に分離し、
 * 過去バージョンの履歴フラグ（imageProcessVersion / imageMainKind197 等）
 * からの推測で完了済みを未完了へ巻き戻す仕組みを廃止する。
 *
 * 値の意味:
 * - 'done'    : 完了済み（手入力・本人リンク・採用完了・初回確定済み）。
 *               ワーカーも掃除も二度と触らない。
 * - 'redo'    : 画面確認等でやり直し指定された対象（誤画像・劣化など）。
 *               表示は保持したまま、別画像が見つかった時だけ差し替える。
 * - 'pending' : 画像がまだ無い未取得状態（新規登録時の初期値）。
 */
function imageStatusOf_(goods) {
  if (!goods) return 'pending';
  var manual = manualFieldSet_(goods);
  if (manual.imageUrl || manual.imageData) {
    return 'done';
  }
  var prov = provenanceEntry_(goods, 'imageUrl') || {};
  if (/^(manual|link)$/.test(String(prov.source || '')) &&
      !isImageMissing_(goods)) {
    return 'done';
  }
  // 明示的な状態があれば最優先（古い imageData 影が残っていても redo を優先する）
  var status = normalizeText_(goods.imageStatus);
  if (status === 'done') return isImageMissing_(goods) ? 'pending' : 'done';
  if (status === 'redo') return 'redo';
  if (status === 'pending') return 'pending';
  // 未移行データ向けフォールバック: 画像があれば完了、無ければ未取得（推測で戻さない）
  return isImageMissing_(goods) ? 'pending' : 'done';
}

/** v201: 完了済み判定はここ1か所（imageStatusOf_ のみを見る。推測ゼロ）。 */
function imageComplete200_(goods) {
  return imageStatusOf_(goods) === 'done';
}

/** 既存画像を残したまま別画像へ差し替えたい（やり直し対象）。 */
function imageMainCheck186_(goods) {
  return imageStatusOf_(goods) === 'redo';
}

/** 画像の補完が必要（'pending' または 'redo'）。 */
function imageNeedsWork_(goods) {
  return !imageComplete200_(goods);
}

/**
 * v201: imageStatus を明示的に設定・更新するためのパッチを作る（純関数）。
 * 'redo' 指定時は現在の画像URLと指紋を不採用リストへ積み、
 * 過去の投票履歴（consensus178）を消して新しい候補だけで見比べ直す。
 */
function buildImageStatusPatch_(goods, status, reason) {
  var now = new Date();
  var normalized = (status === 'done' || status === 'redo' || status === 'pending')
    ? status : (isImageMissing_(goods) ? 'pending' : 'done');
  var prov = Object.assign({}, (goods && goods.provenance) || {});
  var imgProv = Object.assign({}, provenanceEntry_(goods, 'imageUrl') || {});
  var patch = {
    imageStatus: normalized,
    imageRouteVersion: 187,
    updatedAt: now
  };

  if (normalized === 'redo') {
    var rejected = Array.isArray(imgProv.rejectedImageUrls152)
      ? imgProv.rejectedImageUrls152.slice() : [];
    var currentUrl = normalizeText_(goods && goods.imageUrl);
    if (currentUrl && rejected.indexOf(currentUrl) < 0) {
      rejected.push(currentUrl);
    }
    imgProv.rejectedImageUrls152 = rejected.slice(-100);
    if (imgProv.imageFingerprint) {
      imgProv.redoRejectedFingerprint = String(imgProv.imageFingerprint);
    }
    delete imgProv.consensus178;
    imgProv.redoReason = normalizeText_(reason || '手動やり直し指定').slice(0, 300);
    imgProv.redoAt = now.toISOString();
    prov.imageUrl = imgProv;
    patch.provenance = prov;
    patch.imageRoute = 0;
    patch.imageAttempts = 0;
    patch.imageNextAt = now;
  } else if (normalized === 'done') {
    delete imgProv.redoReason;
    delete imgProv.redoAt;
    delete imgProv.redoRejectedFingerprint;
    imgProv.completedAt201 = now.toISOString();
    if (reason) imgProv.completedReason201 = normalizeText_(reason).slice(0, 300);
    prov.imageUrl = imgProv;
    patch.provenance = prov;
    patch.imageNextAt = null;
    patch.imageAttempts = 0;
  } else {
    patch.imageRoute = 0;
    patch.imageNextAt = now;
  }
  return patch;
}

/**
 * v201: 一度だけ手動実行し、既存全カードの imageStatus を確定させる。
 * 修正したい対象（REDO_KEYS）だけ 'redo' にし、その他画像ありはすべて 'done'、
 * 画像なしは 'pending' に固定する。既に imageStatus があるカードは触らない。
 */
function initializeImageStatusOnce() {
  var REDO_KEYS = [
    'League of HATSUBOSHI',
    '設定資料集'
  ];
  runManual_(function () {
    var goodsList = loadWorkerGoods_();
    var counts = { done: 0, pending: 0, redo: 0, skipped: 0 };
    goodsList.forEach(function (g) {
      if (normalizeText_(g.imageStatus)) {
        counts.skipped++;
        return;
      }
      var isRedo = REDO_KEYS.some(function (key) {
        var k = normalizeText_(key);
        return k && (g.id === k || normalizeText_(g.name).indexOf(k) >= 0);
      });
      var nextStatus = isRedo ? 'redo'
        : (isImageMissing_(g) ? 'pending' : 'done');
      var reason = isRedo ? '初回確定: 画面確認によりやり直し指定' : '初回確定';
      var patch = buildImageStatusPatch_(g, nextStatus, reason);
      firestorePatch_('goods/' + encodeURIComponent(g.id), patch);
      counts[nextStatus]++;
      Logger.log('画像状態確定201: ' + g.name + ' -> ' + nextStatus);
    });
    Logger.log('初回確定完了201: ' + JSON.stringify(counts));
  });
}

/**
 * v201: 特定のグッズだけを「やり直し（redo）」にする手動用ヘルパー。
 * 他の完了済みカードには一切触れず、指定したカードだけを再検索対象にする。
 * 例: markGoodsImageRedo_(['League of HATSUBOSHI'], '誤画像のため差し替え')
 */
function markGoodsImageRedo_(targetKeys, reason) {
  var keys = (Array.isArray(targetKeys) ? targetKeys : [targetKeys])
    .map(normalizeText_).filter(Boolean);
  if (!keys.length) return 0;
  var goodsList = loadWorkerGoods_();
  var updated = 0;
  goodsList.forEach(function (g) {
    var matched = keys.some(function (k) {
      return g.id === k || normalizeText_(g.name).indexOf(k) >= 0;
    });
    if (!matched) return;
    var patch = buildImageStatusPatch_(g, 'redo', reason || '手動やり直し指定');
    firestorePatch_('goods/' + encodeURIComponent(g.id), patch);
    Logger.log('画像やり直し指定201: ' + g.name + ' (' + g.id + ')');
    updated++;
  });
  return updated;
}

/**
 * v201: 特定のグッズだけを明示的に「完了（done）」に固定する手動用ヘルパー。
 */
function markGoodsImageDone_(targetKeys, reason) {
  var keys = (Array.isArray(targetKeys) ? targetKeys : [targetKeys])
    .map(normalizeText_).filter(Boolean);
  if (!keys.length) return 0;
  var goodsList = loadWorkerGoods_();
  var updated = 0;
  goodsList.forEach(function (g) {
    var matched = keys.some(function (k) {
      return g.id === k || normalizeText_(g.name).indexOf(k) >= 0;
    });
    if (!matched) return;
    var patch = buildImageStatusPatch_(g, 'done', reason || '手動完了確定');
    firestorePatch_('goods/' + encodeURIComponent(g.id), patch);
    Logger.log('画像完了確定201: ' + g.name + ' (' + g.id + ')');
    updated++;
  });
  return updated;
}

/** 検索で埋めるべき情報項目。配送予定未定でも他項目の補完対象から落ちない。 */
function missingInfoFields_(goods) {
  var missing = [];
  if (!normalizeText_(goods.work) || isLabelWork_(goods.work)) missing.push('work');
  if (!Number(goods.price)) missing.push('price');
  if (!normalizeText_(goods.sourceUrl) || isListPage140_(goods.sourceUrl)) missing.push('sourceUrl');
  if (['planned', 'waiting'].indexOf(goods.status) >= 0 &&
      !goods.saleStartAt && !goods.deliveryDate && !goods.localDateTime) missing.push('saleStartAt');
  if (goods.status === 'purchased' && !goods.purchaseDate && !goods.localDateTime) missing.push('purchaseDate');
  return missing;
}

/**
 * v201: 補完完了判定に使う核となる情報不足項目。
 * 発売日・購入日だけの未定は正常状態として完了済みを戻さない。
 * missing配列とrank計算の基準をここに統一する。
 */
function coreMissingInfoFields_(goods) {
  return missingInfoFields_(goods).filter(function (f) {
    return f !== 'saleStartAt' && f !== 'purchaseDate';
  });
}

/** v201: 完了の仕組み（推測なし）。
 * 画像は imageStatusOf_ のみで判定し、情報は coreMissingInfoFields_ で判定する。
 * rank 0=画像やり直し(subrank 0) / 画像未取得(subrank 1)
 * rank 1=情報不足のみ
 * rank 2=完了 */
function goodsCompletion145_(goods) {
  var imgStatus = imageStatusOf_(goods);
  var infoMissing = coreMissingInfoFields_(goods);
  var missing = infoMissing.slice();
  if (imgStatus !== 'done') missing.push('image:' + imgStatus);
  var rank = imgStatus !== 'done' ? 0 : (infoMissing.length ? 1 : 2);
  var subrank = imgStatus === 'redo' ? 0 : (imgStatus === 'pending' ? 1 : 2);
  var verdict = imgStatus === 'done' ? 'keep'
    : (imgStatus === 'redo' ? 'redo' : 'none');
  return { complete: missing.length === 0, missing: missing, rank: rank,
    subrank: subrank, verdict: verdict, imageStatus: imgStatus };
}

function needsEnrichment_(goods) {
  if (!goods || goods.deletedAt) return false;
  if (!normalizeText_(goods.name) || isGenericGoodsName_(goods.name)) return false;
  return !goodsCompletion145_(goods).complete;
}

function isDue_(value) {
  if (!value) return true;
  var date = parseCandidateDate_(value);
  return !date || date.getTime() <= Date.now();
}

var ENRICHMENT_BACKOFF_MINUTES = [5, 10, 15, 15]; // v165: 最大15分。回転で他を止めないので長く待たせない

/**
 * 補完対象を1件選ぶ（v102）。
 * 画像が無い・未確認のグッズを、商品リンクだけ不足しているグッズより
 * 先に進める。期限の比較は実際に期限が来た工程の時刻だけで行い、
 * 完了済み工程の null を「最古」として他グッズを追い越させない。
 * 1件の再検証が他グッズの画像・出典・再試行状態には触れない。
 */
function pickEnrichmentTarget_(goodsList, excludeIds) {
  var exclude = {};
  (excludeIds || []).forEach(function (id) { exclude[id] = true; });
  var candidates = goodsList.filter(function (goods) {
      if (exclude[goods.id]) return false;
      if (!needsEnrichment_(goods)) return false;
      var infoDue = coreMissingInfoFields_(goods).length > 0 && isDue_(goods.infoNextAt);
      var imageDue = imageNeedsWork_(goods) && isDue_(goods.imageNextAt);
      // v135: 画像なし・誤画像は再試行待ちでも対象から外さない。
      // 待ちが最大30分でも、期限到来した情報不足だけが毎回先に回ると
      // 画像なしが何時間も拾われない形になっていた。経路は回転し、
      // 試した分は次回時刻が更新されるので同じ1件に張り付かない。
      // v153: 試行回数で画像なし・誤画像を対象から外さない。
      // 並び順（次回時刻）で回転させ、1件に張り付かせない。
      var imageNone = goodsCompletion145_(goods).rank === 0;
      return infoDue || imageDue || imageNone;
  });
  function dueAt(goods) {
    // v158: 次回時刻が未設定のものは「最古(0)」にしない。未確認画像
    // （タペストリー・設定資料集・デスクマット等）のimageNextAtが
    // 未設定だと0扱いで画像なし・誤画像を追い越し、毎回先に開始して
    // 取得予算を使い切り、画像なし・誤画像に到達しなかった。
    // 未設定は「今」として、期限が来た画像なし・誤画像の後ろに置く。
    if (goodsCompletion145_(goods).rank === 0) {
      return goods.imageNextAt
        ? new Date(goods.imageNextAt).getTime() : Date.now();
    }
    var times = [];
    if (coreMissingInfoFields_(goods).length > 0 && isDue_(goods.infoNextAt)) {
      times.push(goods.infoNextAt ? new Date(goods.infoNextAt).getTime() : Date.now());
    }
    if (imageNeedsWork_(goods) &&
        (isDue_(goods.imageNextAt) ||
         goodsCompletion145_(goods).rank === 0)) {
      times.push(goods.imageNextAt ? new Date(goods.imageNextAt).getTime() : Date.now());
    }
    return times.length ? Math.min.apply(null, times) : Infinity;
  }
  // v110: 画像なし・ロゴ（bad）を未確認・情報不足より先に、期限の古い順で
  // 順番に進める。状態順で特定のグッズだけが後回しにならない形にする。
  // v185: 違う画像・画像なし・未確認（画像の仕事）が残っている間は、
  // 完了済み（keep）を開始にも入れない。前は情報不足のkeep（rank1）が
  // 未確認の再確認（rank2）より先に選ばれ、対象外の完了済みが開始
  // 枠と時間を使って、違う画像の置き換えが進まなかった。情報だけ
  // 不足するkeepは、画像の仕事が無くなってから開始する。
  // 開始済みの画像対象が残っている場合も含め、リスト全体で見る。
  // そうしないと画像対象を全件開始した後、同じ実行の残り枠に
  // 完了済みが入って時間を使う（20:15実行で対象7件・開始14件）。
  if (goodsList.some(function (g) {
        return g && needsEnrichment_(g) && imageNeedsWork_(g);
      })) {
    candidates = candidates.filter(function (g) {
      return imageNeedsWork_(g);
    });
  } else if (candidates.some(function (g) {
        return goodsCompletion145_(g).rank < 2;
      })) {
    // v150: 画像なし・誤画像・情報不足が残っている間は、未確認画像の
    // 再確認（rank2）で枠を使わない。
    candidates = candidates.filter(function (g) {
      return goodsCompletion145_(g).rank < 2;
    });
  }
  // v158: 開始順は 画像なし・誤画像 → 疑わしい未確認（汎用題名等で
  // 間違っている可能性が高いもの）→ 情報不足 → 未確認の再確認。
  // ただし疑わしい未確認が15分以上期限を過ぎて待っている場合は
  // 画像なし・誤画像と同じ段へ繰り上げ、次回時刻の古い順に回す。
  // これで、失敗し続ける画像なし2件が誤画像を永久に後回しにする形と、
  // 未確認が画像なし・誤画像を追い越す形の両方を止める。
  function tier158(goods) {
    var c = goodsCompletion145_(goods);
    if (c.rank === 0 && c.subrank === 0) return 0;
    // v161: 疑わしい未確認（誤画像の可能性）も画像なしと同じ段。
    // 前は15分期限超過まで後段で、画像なしが6件以上あると開始枠に
    // 入らず、次回時刻が更新されるたび期限超過にもならなかった。
    if (c.rank === 0 && c.subrank === 1) return 0;
    return c.rank + 1;
  }
  candidates.sort(function (a, b) {
      var tierDiff = tier158(a) - tier158(b);
      if (tierDiff) return tierDiff;
      // v193: 同じ段では、画面に違う絵が出ているもの（subrank0）を
      // 画像なし（subrank1）より先に開始する。前は次回時刻が先で、
      // 誤画像・主画像未確認が開始枠の外に残り続けた。同じ
      // subrankの中では次回時刻の古い順に回転させる。
      var subDiff193 = (goodsCompletion145_(a).subrank || 0) -
        (goodsCompletion145_(b).subrank || 0);
      if (subDiff193) return subDiff193;
      var dueDiff = dueAt(a) - dueAt(b);
      if (dueDiff) return dueDiff;
      // v164: 次回時刻が同点なら試行の少ない方を先にする。
      // リセットで全件同時刻になっても一覧順の先頭だけが
      // 毎回開始され、後ろが開始枠に入らない形を止める。
      var attemptDiff = Number(a.imageAttempts || 0) -
        Number(b.imageAttempts || 0);
      if (attemptDiff) return attemptDiff;
      var subDiff = (goodsCompletion145_(a).subrank || 0) -
        (goodsCompletion145_(b).subrank || 0);
      if (subDiff) return subDiff;
      return (STATUS_RANK[a.status] || 0) - (STATUS_RANK[b.status] || 0);
  });
  if (candidates.length) return candidates[0];
  // 期限待ちだけが残っても、画像なし・ロゴは15分以内に期限が来るものから
  // 拾い、再試行待ちで何時間も止まらない形にする（経路は回転する）。
  // v115: 画像だけでなく発売日等の情報不足も、期限が近いものから拾う。
  var imageWorkRemains185 = goodsList.some(function (g185) {
    return g185 && needsEnrichment_(g185) &&
      imageNeedsWork_(g185);
  });
  var soon = goodsList.filter(function (goods) {
      if (exclude[goods.id] || !needsEnrichment_(goods)) return false;
      // v185: 期限が近いという理由でも、画像の仕事が残る間は
      // 完了済み（keep）を開始に入れない。
      if (imageWorkRemains185 && !imageNeedsWork_(goods)) return false;
      var times = [];
      if (imageNeedsWork_(goods) && goods.imageNextAt) {
        times.push(new Date(goods.imageNextAt).getTime());
      }
      if (coreMissingInfoFields_(goods).length && goods.infoNextAt) {
        times.push(new Date(goods.infoNextAt).getTime());
      }
      return times.length &&
        Math.min.apply(null, times) <= Date.now() + 15 * 60000;
  }).sort(function (a, b) {
      function nextAt(g) {
        var t = [];
        if (g.imageNextAt) t.push(new Date(g.imageNextAt).getTime());
        if (g.infoNextAt) t.push(new Date(g.infoNextAt).getTime());
        return t.length ? Math.min.apply(null, t) : Infinity;
      }
      return nextAt(a) - nextAt(b);
  });
  return soon[0] || null;
}

function extractIdentifiers_(text) {
  var found = [];
  var seen = {};
  function add(value) {
    var digits = String(value || '').replace(/-/g, '');
    if ((digits.length === 13 || digits.length === 10) && !seen[digits]) {
      seen[digits] = true;
      found.push(digits);
    }
  }
  var source = String(text || '');
  var m;
  var isbnRe = /(?:ISBN(?:-1[03])?[:\s]*)([0-9][0-9\-\s]{8,16}[\dXx])|(97[89][-\s]?\d[-\s]?\d{2,5}[-\s]?\d{2,7}[-\s]?\d)/g;
  while ((m = isbnRe.exec(source)) !== null) add(m[1] || m[2]);
  var janRe = /(?:JAN|バーコード)[:\s]*(\d{13}|\d{8})/g;
  while ((m = janRe.exec(source)) !== null) add(m[1]);
  return found;
}

function identifiersFromGoods_(goods) {
  var list = (goods.identifiers || []).slice();
  extractIdentifiers_((goods.name || '') + ' ' + (goods.memo || ''))
  .forEach(function (id) { if (list.indexOf(id) < 0) list.push(id); });
  return list;
}

/**
* 検索語の経路。失敗のたびに次へ回転する（goods-log100）。
* 第一手は商品名そのまま（引用符なし、店名・同人誌等の余計な語を足さない）。
* ISBN/JANがある書籍・雑誌は、その番号そのままも第一手に含める。
* それで特定できなければ、言い方を変えて探し直す。一つの言い方・
* 一つの検索経路で出なかったことを「無い」と扱わない。
*/
function shortProductQuery136_(goods) {
  var work = normalizeText_(goods && goods.work);
  var tokens = distinctiveNameTokens136_(goods).filter(function (t) {
    return !(work && nameKey_(work).indexOf(nameKey_(t)) >= 0) &&
      !/^(私を喰べたい|ひとでなし)$/.test(t);
  });
  var type = strongProductTypes_(goods && goods.name).length
    ? (normalizeText_(goods.name).match(/Tシャツ|タペストリー|ポスター|アクリルスタンド|缶バッジ|キーホルダー|クリアファイル|デスクマット|設定資料集|画集|フィギュア|ぬいぐるみ|トートバッグ|マグカップ|ステッカー|ポストカード/) || [''])[0]
    : '';
  var parts = [work].concat(tokens.slice(0, 3), [type]).filter(Boolean);
  var q = parts.join(' ').trim();
  return q && q !== normalizeText_(goods && goods.name) ? q : '';
}
function productPageQueries_(goods) {
  var queries = [];
  var name = normalizeText_(goods.name);
  if (name) queries.push(name);
  identifiersFromGoods_(goods).forEach(function (id) { queries.push(id); });
  // v133: 第一手の次に、接頭辞・飾りを外した言い方でも探す。
  // 【二次受注】…『…限定版』や【作品名】…BOX のように、商品ページ題名と
  // 表記がずれる商品が、商品名そのままだけでは届かなかった。
  productNameVariants_(goods).forEach(function (variant) {
    if (variant && variant !== name) queries.push(variant);
    var unbracketed = variant.replace(/[『「]([^』」]+)[』」]/g, '$1')
      .replace(/\s+/g, ' ').trim();
    if (unbracketed && unbracketed !== variant) queries.push(unbracketed);
  });
  // v136: 長い正式名そのままでは店内検索・検索で0件になる商品向けに、
  // 作品名＋判別部分（キャラ名等）＋種別の短い言い方も回す。
  var shortQuery136 = shortProductQuery136_(goods);
  if (shortQuery136) queries.push(shortQuery136);
  if (normalizeText_(goods.work) && name &&
      nameKey_(name).indexOf(nameKey_(goods.work)) < 0) {
    queries.push(normalizeText_(goods.work) + ' ' +
      name.replace(/^[【『][^】』]{2,60}[】』]\s*/, ''));
  }
  var lower = name.toLowerCase();
  if (lower && lower !== name) queries.push(lower);
  if (normalizeText_(goods.shop)) queries.push(name + ' ' + goods.shop);
  if (normalizeText_(goods.work)) queries.push(name + ' ' + goods.work);
  if (Number(goods.price)) queries.push(name + ' ' + Number(goods.price));
  var shopDomain = '';
  SHOP_SITE_DOMAINS_.forEach(function (pair) {
    if (pair[0].test(normalizeText_(goods.shop))) shopDomain = pair[1];
  });
  if (name) queries.push('"' + name + '"');
  if (name) queries.push(name + ' 発売日 価格');
  var deduped = queries.filter(function (query, index) {
      return query && queries.indexOf(query) === index;
  });
  if (shopDomain) {
    // v134: 購入店のsite:検索を後ろに置くと、言い方の数だけ経路が
    // 進むまで届かない。第一手の次に店内検索を回す。
    var siteQueries = ['site:' + shopDomain + ' ' + name];
    productNameVariants_(goods).slice(1, 3).forEach(function (variant) {
      siteQueries.push('site:' + shopDomain + ' ' + variant);
    });
    return deduped.slice(0, 2).concat(siteQueries, deduped.slice(2));
  }
  return deduped;
}

function isKnownProductHost_(url) {
  return /(amazon\.co\.jp|rakuten\.co\.jp|yodobashi\.com|biccamera\.com|animate-onlineshop\.jp|melonbooks\.co\.jp|gamers\.co\.jp|hmv\.co\.jp|neowing\.co\.jp|cdjapan\.co\.jp|kinokuniya\.co\.jp|tsutaya\.co\.jp|maruzenjunkudo\.co\.jp|honto\.jp|bookoff\.co\.jp|e-hon\.ne\.jp|suruga-ya\.jp|mandarake\.co\.jp|amiami\.jp|amnibus\.com|goodsmile\.|bandai\.|kotobukiya\.|alter-web\.|maxfactory\.|ichijinsha\.|kadokawa\.|shueisha\.|kodansha\.|square-enix\.|nintendo\.|sony\.|official)/i
  .test(String(url || ''));
}

function resolveSearchResultUrl_(rawUrl) {
  var url = decodeHtmlEntities_(String(rawUrl || '')).trim();
  if (url.indexOf('//') === 0) url = 'https:' + url;
  var uddg = url.match(/[?&]uddg=([^&]+)/);
  if (uddg) {
    try { return decodeURIComponent(uddg[1]); } catch (e) { return ''; }
  }
  // Google検索結果の /url?q=<実URL>&sa=... 形式
  var googleQ = url.match(/^(?:https?:\/\/[^/]*google\.[^/]*)?\/url\?[^#]*[?&]?q=([^&]+)/i);
  if (googleQ) {
    try { return decodeURIComponent(googleQ[1]); } catch (e) { return ''; }
  }
  var yahooRu = url.match(/\/RU=([^/]+)/);
  if (yahooRu && /search\.yahoo\.co\.jp/.test(url)) {
    try { return decodeURIComponent(yahooRu[1]); } catch (e) { return ''; }
  }
  var bingU = url.match(/[?&]u=a1([^&]+)/);
  if (bingU && /bing\.com\/ck\/a/.test(url)) {
    try {
      var bytes = Utilities.base64DecodeWebSafe(
        bingU[1].replace(/-/g, '+').replace(/_/g, '/'));
      return Utilities.newBlob(bytes).getDataAsString();
    } catch (e) { return ''; }
  }
  return url;
}

function isUsableSearchResult_(url, title) {
  if (!/^https?:\/\//i.test(url)) return false;
  if (normalizeText_(title).length < 2) return false;
  var host = url.replace(/^https?:\/\//i, '').split('/')[0].toLowerCase();
  if (/^(www\.)?bing\.com$/.test(host) || /(^|\.)duckduckgo\.com$/.test(host) ||
    host === 'search.yahoo.co.jp' || /^(www\.)?google\./.test(host) || /(^|\.)mojeek\.com$/.test(host) ||
    /(^|\.)brave\.com$/.test(host) ||
    /^(www\.)?(microsoft|msn)\.com$/.test(host)) return false;
  if (isSnsUrl_(url)) return false;
  if (/(unsubscribe|配信停止|退会|login|signin|password|privacy|terms|利用規約|プライバシー)/i
    .test(url + ' ' + title)) return false;
  return true;
}

function parseSearchResults_(html) {
  var text = String(html || '');
  var results = [];
  var seen = {};
  function add(rawUrl, rawTitle, rawSnippet) {
    if (results.length >= 12) return;
    var url = resolveSearchResultUrl_(rawUrl);
    var title = stripHtml_(rawTitle || '');
    var snippet = stripHtml_(rawSnippet || '').slice(0, 400);
    if (!isUsableSearchResult_(url, title) || seen[url]) return;
    seen[url] = true;
    results.push({ url: url, title: title, snippet: snippet || title });
  }
  var blocks = text.split(/<li[^>]+class="[^"]*\bb_algo\b[^"]*"[^>]*>/i).slice(1);
  blocks.forEach(function (block) {
      var anchor = block.match(/<h2[^>]*>\s*<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i) ||
      block.match(/<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i);
      if (!anchor) return;
      var snippet = block.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
      add(anchor[1], anchor[2], snippet ? snippet[1] : '');
  });
  if (results.length) return results;
  var re = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  var match;
  while ((match = re.exec(text)) && results.length < 12) {
    var after = text.slice(re.lastIndex, re.lastIndex + 900);
    var snippetMatch = after.match(/<(?:p|td|div)[^>]*>([\s\S]*?)<\/(?:p|td|div)>/i);
    add(match[1], match[2], snippetMatch ? snippetMatch[1] : '');
  }
  return results;
}

// v160: Google検索は429で止まることが多いため最後に回す。第一手の
// 検索語そのままは変えず、エンジンだけ替えて止まらない形にする。
// Mojeekも加え、1つのエンジンの429・後回しで検索全体を止めない。
var SEARCH_ENGINES = [
  { name: 'bing', url: function (q) {
      return 'https://www.bing.com/search?q=' + q + '&setlang=ja'; } },
  { name: 'yahoo', url: function (q) {
      return 'https://search.yahoo.co.jp/search?p=' + q; } },
  { name: 'duckduckgo', url: function (q) {
      return 'https://html.duckduckgo.com/html/?q=' + q; } },
  { name: 'mojeek', url: function (q) {
      return 'https://www.mojeek.com/search?q=' + q; } },
  // v167: 429のエンジンで止まらず別エンジンへ回す選択肢を増やす。
  { name: 'brave', url: function (q) {
      return 'https://search.brave.com/search?q=' + q + '&source=web'; } },
  { name: 'google', url: function (q) {
      return 'https://www.google.com/search?q=' + q + '&hl=ja'; } }
];
// 1回の工程で試す経路数（第一手のクエリを全エンジンで試す）と、
// 商品ページ本文を読む上限。検索はGeminiを使わない。
var MAX_SEARCH_ROUTES_PER_STAGE = 5; // v160: 第一手を全エンジンで試す
var MAX_PRODUCT_PAGE_READS_PER_STAGE = 12; // v115: 最初の経路で読み切って他エンジンを試さない形にしない
var MAX_PRODUCT_PAGE_READS_PER_ROUTE = 3;

/**
* 経路番号から検索語とエンジンを決める（goods-log100）。
* 同じ検索語を全エンジンで試してから、次の言い方へ進む。
* 第一手（商品名そのまま／ISBN・JANそのまま）を狭い言い方より先に回す。
*/
function searchRoutePlan_(goods, routeIndex) {
  var queries = productPageQueries_(goods);
  if (!queries.length) return null;
  var route = Math.max(0, Number(routeIndex) || 0);
  var engine = SEARCH_ENGINES[route % SEARCH_ENGINES.length];
  var query = queries[
    Math.floor(route / SEARCH_ENGINES.length) % queries.length];
  return { query: query, engine: engine.name,
    url: engine.url(encodeURIComponent(query)) };
}


/* ---------- v107 取得ガード（検索・商品ページ・画像） ---------- */
function hostFromUrl_(url) {
  var m = String(url || '').match(/^https?:\/\/([^\/:?#]+)/i);
  return m ? m[1].toLowerCase() : '';
}
// v194: 後回しの役割分担。後回しはホスト全体ではなく工程単位
// （検索エンジン／店内検索・一覧／商品詳細／画像）で持つ。前は
// 店内検索や別商品ページの429・失敗でホスト全体を塞ぎ、既知の
// 正しい商品詳細ページまで開けず「商品ページ未特定」になっていた。
// 検索エンジンの429で店の商品ページを塞ぐことも、逆もしない。
function fetchRole194_(url) {
  var host = hostFromUrl_(url);
  if (isSearchEngineHost_(host)) return 'search';
  if (isProductDetailUrl143_(url)) return 'detail';
  if (isListPage140_(url) || isGenericStorePage139_(url)) return 'list';
  if (/\.(?:jpe?g|png|gif|webp)(?:[?#]|$)/i.test(String(url || '')) ||
      /(?:resize_image|save_image)/i.test(String(url || ''))) return 'image';
  return 'page';
}
function fetchBlockKey194_(url) {
  return hostFromUrl_(url) + '|' + fetchRole194_(url);
}
function fetchGuardDecision_(url, nowMs, blockedHosts, fetchElapsedMs, runElapsedMs) {
  var host = hostFromUrl_(url);
  if (!host) return { ok: false, reason: 'invalid', host: host };
  if (blockedHosts &&
      Number(blockedHosts[fetchBlockKey194_(url)] || 0) > nowMs) {
    return { ok: false, reason: 'blocked-host', host: host };
  }
  if (fetchElapsedMs >= FETCH_BUDGET_MS_PER_RUN ||
      runElapsedMs >= FETCH_RUN_SOFT_LIMIT_MS) {
    return { ok: false, reason: 'budget', host: host };
  }
  return { ok: true, reason: '', host: host };
}
function fetchProps_() {
  try { return PropertiesService.getScriptProperties(); } catch (e) { return null; }
}
function readFetchBlockedHosts_() {
  var props = fetchProps_();
  if (!props) return {};
  try {
    var parsed = JSON.parse(props.getProperty(CONFIG_KEYS.FETCH_BLOCKED_HOSTS) || '{}');
    if (!parsed || typeof parsed !== 'object') return {};
    // v194: 旧形式（ホスト全体）の後回し記録は役割が分からないため
    // 引き継がない。引き継ぐと既知の商品詳細まで塞ぎ続ける。
    Object.keys(parsed).forEach(function (key194) {
      if (key194.indexOf('|') < 0) delete parsed[key194];
    });
    return parsed;
  } catch (e) { return {}; }
}
function blockFetchHost_(url, durationMs) {
  var host = hostFromUrl_(url) || String(url || '');
  if (!host) return;
  var key194 = hostFromUrl_(url) ? fetchBlockKey194_(url)
    : host + '|page';
  var props = fetchProps_();
  if (!props) return;
  var blocked = readFetchBlockedHosts_();
  var now = Date.now();
  Object.keys(blocked).forEach(function (key) {
    if (Number(blocked[key] || 0) <= now) delete blocked[key];
  });
  blocked[key194] = Math.max(Number(blocked[key194] || 0),
    now + durationMs);
  try { props.setProperty(CONFIG_KEYS.FETCH_BLOCKED_HOSTS, JSON.stringify(blocked)); } catch (e) {}
  if (FETCH_RUN_STATE) FETCH_RUN_STATE.blockedHosts = blocked;
  Logger.log('取得を後回し：' + key194 + '（' +
    Math.round(durationMs / 60000) + '分、同じ工程だけ別経路へ回します）');
}
/**
* 実行開始時に呼ぶ。前回実行が取得中に強制終了していたら、取得前記録に
* 残ったホストを除外して、同じホストで再び止まらない形にする。
*/
function beginFetchRun_() {
  var props = fetchProps_();
  var pending = null;
  if (props) {
    try { pending = JSON.parse(props.getProperty(CONFIG_KEYS.FETCH_PENDING) || 'null'); } catch (e) {}
    try { props.deleteProperty(CONFIG_KEYS.FETCH_PENDING); } catch (e) {}
  }
  FETCH_RUN_STATE = {
    startedAt: Date.now(), fetchElapsedMs: 0, deferred: false,
    deferredReason: '', deferredCount: 0, deferredHosts: [],
    blockedHosts: readFetchBlockedHosts_(),
    prefetched181: {},
    fetchCount188: 0, itemFetchCount188: 0,
    dailyFetchCount188: readDailyFetchCounts191_().total,
    complementFetchCount191: readDailyFetchCounts191_().complement,
    quotaBlockedUntil188: readFetchQuotaBlocked188_(),
    quotaBlockedAtRunStart192: readFetchQuotaBlocked188_() > Date.now(),
    runAllowance190: null
  };
  // v190: その実行の配分は開始時点で固定する。実行中に必須取得が
  // 進んでも配分自体は動かさず、必須分の保護は1日の残り枠側で見る。
  FETCH_RUN_STATE.runAllowance190 = runFetchAllowance190_();
  if (pending && pending.host) {
    Logger.log('前回中断した取得を検出：' + pending.host + ' ' +
      String(pending.url || '').slice(0, 160));
    // v181: 同時並行で開いた束の途中で強制終了した場合、どの
    // ホストで止まったか分からない。束の全ホストを長く塞ぐと
    // 関係ない店まで止まるため、束の場合は短く後回しにする。
    var pendingHosts181 = Array.isArray(pending.hosts181) &&
      pending.hosts181.length > 1 ? pending.hosts181 : [pending.host];
    pendingHosts181.forEach(function (h181) {
      // v194: 中断したURLが分かる単独取得はその工程だけ後回しにする。
      // 束はどのURLか分からないため、検索エンジン以外は商品詳細を
      // 塞がない page 役割で短く後回しにする。
      var pendingUrl194 = pendingHosts181.length === 1 && pending.url
        ? pending.url
        : 'https://' + h181 + (isSearchEngineHost_(h181) ? '/search' : '/');
      blockFetchHost_(pendingUrl194, isSearchEngineHost_(h181)
        ? 5 * 60000
        : pendingHosts181.length > 1 ? 10 * 60000
        : FETCH_BLOCK_INTERRUPTED_MS);
    });
  }
}
function fetchQuotaDay188_() {
  // UrlFetchの1日上限は太平洋時間の深夜に切り替わる。
  try {
    return Utilities.formatDate(new Date(), 'America/Los_Angeles',
      'yyyy-MM-dd');
  } catch (e188) { return new Date().toISOString().slice(0, 10); }
}
function readDailyFetchCount188_() {
  return readDailyFetchCounts191_().total;
}
// v191: 全取得と補完分を分けて読む。補完枠15,000回は補完だけの
// 枠で、必須取得（通知・メール・Firestore・Gemini等）を数え込むと
// 補完が早く止まる。補完分の記録が無い旧記録では、全取得を補完分
// の上限として扱い、15,000回を超えて使わない形にする。
function readDailyFetchCounts191_() {
  var props = fetchProps_();
  if (!props) return { total: 0, complement: 0 };
  try {
    var saved = JSON.parse(
      props.getProperty(CONFIG_KEYS.FETCH_COUNT_DAY188) || 'null');
    if (!saved || saved.day !== fetchQuotaDay188_()) {
      return { total: 0, complement: 0 };
    }
    var total = Number(saved.count) || 0;
    var complement = saved.complement == null
      ? total : Number(saved.complement) || 0;
    return { total: total, complement: complement };
  } catch (e191) { return { total: 0, complement: 0 }; }
}
function saveDailyFetchCounts191_() {
  var props = fetchProps_();
  if (!props || !FETCH_RUN_STATE) return;
  try {
    props.setProperty(CONFIG_KEYS.FETCH_COUNT_DAY188, JSON.stringify({
      day: fetchQuotaDay188_(),
      count: Number(FETCH_RUN_STATE.dailyFetchCount188 || 0),
      complement: Number(FETCH_RUN_STATE.complementFetchCount191 || 0)
    }));
  } catch (e191) {}
}
function readFetchQuotaBlocked188_() {
  var props = fetchProps_();
  if (!props) return 0;
  try {
    return Number(props.getProperty(
      CONFIG_KEYS.FETCH_QUOTA_BLOCKED_UNTIL188) || 0);
  } catch (e188) { return 0; }
}
// v190: 太平洋時間の深夜（UrlFetch上限の切り替わり）までの残り分数と、
// 5分おき実行の残り回数。必須分の差し引きと補完配分の両方で使う。
function fetchMinutesLeft190_(nowMs) {
  var minutesLeft = 24 * 60;
  try {
    var hm = Utilities.formatDate(new Date(nowMs || Date.now()),
      'America/Los_Angeles', 'HH:mm').split(':').map(Number);
    minutesLeft = 24 * 60 - (hm[0] * 60 + hm[1]);
  } catch (e190) {}
  return Math.max(1, minutesLeft);
}
function fetchRunsLeft190_(nowMs) {
  return Math.max(1, Math.ceil(fetchMinutesLeft190_(nowMs) / 5));
}
// v189: その日の残り時間に必須処理（通知・メール・Firestore・
// Gemini・トークン）が使う取得回数の最大見積もり。太平洋時間の
// 深夜までの残り実行数で数える。
function essentialReserveRemaining189_(nowMs) {
  return fetchRunsLeft190_(nowMs) * ESSENTIAL_FETCH_PER_RUN189 +
    Math.ceil(fetchMinutesLeft190_(nowMs) / 50) + 1;
}
// v190: 1日の補完枠の残りを残り実行数で均等に割る。切り捨ての端数と
// 使わなかった分は残り枠に残り、次回以降の配分に繰り越される。
// 最後の実行（残り1回）では残り全部を使える。
function fetchAllocation190_(remainingComplement, runsLeft) {
  var remaining = Math.max(0, Number(remainingComplement) || 0);
  var runs = Math.max(1, Number(runsLeft) || 1);
  return Math.floor(remaining / runs);
}
// v190: その実行で補完に使える回数。実行開始時点で固定し、
// 同じ実行の中で必須取得が進んでも配分は動かさない。
function runFetchAllowance190_() {
  if (FETCH_RUN_STATE && FETCH_RUN_STATE.runAllowance190 != null) {
    return Number(FETCH_RUN_STATE.runAllowance190) || 0;
  }
  var allowance = fetchAllocation190_(dailyFetchRemaining189_(),
    fetchRunsLeft190_());
  if (FETCH_RUN_STATE) FETCH_RUN_STATE.runAllowance190 = allowance;
  return allowance;
}
// v190: 開始件数は配分に合わせる（配分 ÷ 1件10回、切り上げ）。
// 配分が増えれば開始も増える。時間枠（240秒 ÷ 1件25秒）を超える
// 開始は、処理が終わらず開いた応答が無駄になるため切る。
function enrichStartPerRun190_() {
  if (FETCH_RUN_STATE &&
      Number(FETCH_RUN_STATE.quotaBlockedUntil188 || 0) > Date.now()) {
    return 0;
  }
  var allowance = runFetchAllowance190_();
  if (allowance <= 0) return 0;
  var byAllocation = Math.ceil(allowance / FETCH_COUNT_PER_ITEM188);
  var byTime = Math.ceil(FETCH_RUN_SOFT_LIMIT_MS /
    FETCH_WALL_MS_PER_ITEM158);
  return Math.min(byAllocation, byTime);
}
// v191: 補完が今日あと使える回数。補完枠15,000回の残りと、
// 本当の上限20,000回から既に使った全取得（補完＋必須）と残りの
// 必須分を引いた残りの、小さい方。どちらか一方だけ見ると、補完枠
// か全体上限のどちらかを超えるため、両方で切る。
function dailyFetchRemaining189_() {
  var counts = FETCH_RUN_STATE
    ? { total: Number(FETCH_RUN_STATE.dailyFetchCount188 || 0),
        complement: Number(FETCH_RUN_STATE.complementFetchCount191 || 0) }
    : readDailyFetchCounts191_();
  return Math.max(0, Math.min(
    COMPLEMENT_FETCH_DAILY_LIMIT191 - counts.complement,
    URLFETCH_DAILY_LIMIT189 - essentialReserveRemaining189_() -
      counts.total));
}
// v189: 必須取得も同じ1日カウンタで数える。数えないと、補完側の
// 上限だけ見て20,000回ギリギリまで使うと必須分で超えてしまう。
// 必須取得自体は止めない（止めるのは補完取得だけ）。
function noteEssentialFetch189_() {
  if (!FETCH_RUN_STATE) {
    FETCH_RUN_STATE = {
      startedAt: Date.now(), fetchElapsedMs: 0, deferred: false,
      deferredReason: '', deferredCount: 0, deferredHosts: [],
      blockedHosts: {}, prefetched181: {},
      fetchCount188: 0, itemFetchCount188: 0,
      dailyFetchCount188: readDailyFetchCounts191_().total,
      complementFetchCount191: readDailyFetchCounts191_().complement,
      quotaBlockedUntil188: readFetchQuotaBlocked188_(),
      quotaBlockedAtRunStart192: readFetchQuotaBlocked188_() > Date.now(),
      runAllowance190: null
    };
    FETCH_RUN_STATE.runAllowance190 = runFetchAllowance190_();
  }
  FETCH_RUN_STATE.dailyFetchCount188 =
    Number(FETCH_RUN_STATE.dailyFetchCount188 || 0) + 1;
  saveDailyFetchCounts191_();
}
function fetchCountRemaining188_() {
  if (!FETCH_RUN_STATE) return runFetchAllowance190_();
  if (Number(FETCH_RUN_STATE.quotaBlockedUntil188 || 0) > Date.now()) {
    return 0;
  }
  // v190: その実行の配分の残りと、1日の補完枠の残りの小さい方。
  // 配分だけ見ると必須取得の進みで1日の上限を超え、1日の残りだけ
  // 見ると早い時間に使い切るため、両方で切る。
  return Math.max(0, Math.min(
    runFetchAllowance190_() - Number(FETCH_RUN_STATE.fetchCount188 || 0),
    dailyFetchRemaining189_()));
}
function reserveFetch188_(count) {
  if (!FETCH_RUN_STATE) beginFetchRun_();
  var n = Math.max(0, Number(count) || 0);
  if (!n) return true;
  if (fetchCountRemaining188_() < n) return false;
  if (FETCH_RUN_STATE.itemStartedAt158 &&
      Number(FETCH_RUN_STATE.itemFetchCount188 || 0) + n >
        FETCH_COUNT_PER_ITEM188) return false;
  FETCH_RUN_STATE.fetchCount188 =
    Number(FETCH_RUN_STATE.fetchCount188 || 0) + n;
  FETCH_RUN_STATE.itemFetchCount188 =
    Number(FETCH_RUN_STATE.itemFetchCount188 || 0) + n;
  FETCH_RUN_STATE.dailyFetchCount188 =
    Number(FETCH_RUN_STATE.dailyFetchCount188 || 0) + n;
  FETCH_RUN_STATE.complementFetchCount191 =
    Number(FETCH_RUN_STATE.complementFetchCount191 || 0) + n;
  saveDailyFetchCounts191_();
  return true;
}
// v192: 必須取得が応答を返した＝UrlFetch自体は復活している。
// 前回以前の実行で立てた上限休止は、固定時刻を待たずここで解除し、
// 保存プロパティも消す。HTTPの429・503でも応答が返ればUrlFetchは
// 実行できているため解除する（429・503自体の休止は別に守る）。
// 同じ実行の中で立てた休止は解除しない。解除直後に補完が再び上限
// に当たった場合、その実行で解除と再発を繰り返さないため。
function noteEssentialFetchSuccess192_() {
  if (!FETCH_RUN_STATE) return;
  if (!FETCH_RUN_STATE.quotaBlockedAtRunStart192) return;
  if (!(Number(FETCH_RUN_STATE.quotaBlockedUntil188 || 0) > 0)) return;
  FETCH_RUN_STATE.quotaBlockedUntil188 = 0;
  FETCH_RUN_STATE.quotaBlockedAtRunStart192 = false;
  var props = fetchProps_();
  if (props) {
    try {
      props.deleteProperty(CONFIG_KEYS.FETCH_QUOTA_BLOCKED_UNTIL188);
    } catch (e192) {}
  }
  Logger.log('UrlFetch復活を確認（必須取得が成功）。上限休止を解除し' +
    '補完取得を再開する');
}
function noteUrlFetchQuota188_(error) {
  var text = String(error || '');
  if (!/(urlfetch|quota|上限|too many|limit exceeded)/i.test(text)) {
    return false;
  }
  // v192: 上限到達後に同じ取得を繰り返さない。ただし翌太平洋深夜
  // のような根拠のない固定時刻までは止めない。次回確認は本人指示
  // の1時間おきに合わせ1時間後とし、それより前に必須取得が成功
  // すれば noteEssentialFetchSuccess192_ が実復活で解除する。
  var until = Date.now() + 60 * 60000;
  if (FETCH_RUN_STATE) {
    FETCH_RUN_STATE.quotaBlockedUntil188 = until;
    FETCH_RUN_STATE.quotaBlockedAtRunStart192 = false;
  }
  var props = fetchProps_();
  if (props) {
    try {
      props.setProperty(CONFIG_KEYS.FETCH_QUOTA_BLOCKED_UNTIL188,
        String(until));
    } catch (e188) {}
  }
  Logger.log('UrlFetch1日上限のため補完取得を休止（Google検索429・' +
    'Gemini429とは別）次回確認=' + new Date(until).toISOString() +
    '（必須取得が成功すればその時点で解除）');
  return true;
}
function isSearchEngineHost_(host) {
  return /^(www\.)?(google\.[a-z.]+|bing\.com|duckduckgo\.com|mojeek\.com)$/.test(host) ||
    host === 'search.yahoo.co.jp' || host === 'html.duckduckgo.com' ||
    host === 'search.brave.com';
}
// v137: 後回しは実行全体で一度立つと全グッズに付き、関係ないグッズまで
// 「取得後回し」で経路を消費していた。件数で数え、グッズごとに
// 「そのグッズの処理中に起きたか」だけを見る。
function fetchDeferredCount_() {
  return FETCH_RUN_STATE ? Number(FETCH_RUN_STATE.deferredCount || 0) : 0;
}
function noteFetchDeferred_(reason, host) {
  if (!FETCH_RUN_STATE) return;
  FETCH_RUN_STATE.deferred = true;
  FETCH_RUN_STATE.deferredReason = reason;
  FETCH_RUN_STATE.deferredCount =
    Number(FETCH_RUN_STATE.deferredCount || 0) + 1;
  if (host && FETCH_RUN_STATE.deferredHosts.indexOf(host) < 0) {
    FETCH_RUN_STATE.deferredHosts.push(host);
  }
}
/** v147: 後回しが15分より長く残っている場合だけ、商品詳細URLは開く。 */
function detailBypassesBlock147_(url) {
  if (!FETCH_RUN_STATE || !isProductDetailUrl143_(url)) return false;
  var until = Number(
    FETCH_RUN_STATE.blockedHosts[fetchBlockKey194_(url)] || 0);
  return until - Date.now() > 15 * 60000;
}
function fetchHostBlocked_(url) {
  if (!FETCH_RUN_STATE) return false;
  var host = hostFromUrl_(url);
  return !!(host && Number(
    FETCH_RUN_STATE.blockedHosts[fetchBlockKey194_(url)] || 0) > Date.now());
}
function globalFetchBudgetExhausted158_() {
  if (!FETCH_RUN_STATE) return false;
  return FETCH_RUN_STATE.fetchElapsedMs >= FETCH_BUDGET_MS_PER_RUN ||
    Date.now() - FETCH_RUN_STATE.startedAt >= FETCH_RUN_SOFT_LIMIT_MS;
}
/** v158: 対象1件分の枠を使い切ったか。全体予算とは分ける。 */
function itemFetchBudgetExhausted158_() {
  if (!FETCH_RUN_STATE || !FETCH_RUN_STATE.itemStartedAt158) return false;
  return FETCH_RUN_STATE.fetchElapsedMs -
      Number(FETCH_RUN_STATE.itemFetchStart158 || 0) >=
        FETCH_BUDGET_MS_PER_ITEM158 ||
    Date.now() - FETCH_RUN_STATE.itemStartedAt158 >=
      FETCH_WALL_MS_PER_ITEM158;
}
function beginEnrichmentItem158_() {
  if (!FETCH_RUN_STATE) beginFetchRun_();
  // v167: 後回しホストの一覧は件ごとに分ける。前は実行全体で
  // 積み上がり、関係ない件まで「取得後回し(google,brave等)」に
  // 見え、原因の切り分けができなかった。
  FETCH_RUN_STATE.deferredHosts = [];
  FETCH_RUN_STATE.itemStartedAt158 = Date.now();
  FETCH_RUN_STATE.itemFetchCount188 = 0;
  FETCH_RUN_STATE.itemFetchStart158 = FETCH_RUN_STATE.fetchElapsedMs;
}
function fetchBudgetExhausted_() {
  return globalFetchBudgetExhausted158_() ||
    itemFetchBudgetExhausted158_();
}
/** v181: 同時並行取得。手順を順番に待つと、検索エンジンを次々に
 * 試して落とす間に1件の時間枠を使い切り、店内検索・既知ページ等
 * 後段の手順まで届かなかった。UrlFetchApp.fetchAll で、既知ページ・
 * 店内検索・商品名検索・画像検索を同じ束で一度に開く。各手順の中の
 * エンジン切替は、失敗したときだけ次へ進む（同じホストを同時に
 * 何度も叩いて429を増やさない）。取得時間は束の実時間だけを数える
 * （並行で開いた分を直列の合計として枠から引かない）。
 * 応答はURLごとに保持し、後段の手順が guardedFetch_ 経由で
 * そのまま使う。429・403・503の応答も保持し、判定・後回し・
 * ログの区別は従来どおり fetchText_ 側で行う。 */
function defaultFetchOptions181_() {
  return {
    method: 'get',
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ' +
        'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
      'Accept-Language': 'ja,en;q=0.8'
    },
    muteHttpExceptions: true,
    followRedirects: true
  };
}
function hasPrefetched181_(url) {
  return !!(FETCH_RUN_STATE && FETCH_RUN_STATE.prefetched181 &&
    Object.prototype.hasOwnProperty.call(
      FETCH_RUN_STATE.prefetched181,
      normalizeFetchUrl195_(normalizeText_(url))));
}
/** v182: 同時並行で既に開いた応答は、1件の枠切れで捨てない。
 * 前は第一波で検索・店内検索・画像検索を開いて保持しても、各手順の
 * 入口の枠切れ判定で読みに行かず「検索取得=0・商品ページ未特定」に
 * なっていた。開いた応答を読むのは新たな取得ではないため、枠切れ・
 * 後回しホスト判定で止めない。新たな取得は従来どおり枠で止める。 */
function budgetBlocks182_(url) {
  return fetchBudgetExhausted_() && !hasPrefetched181_(url);
}
function hasAnyPrefetched182_() {
  return !!(FETCH_RUN_STATE && FETCH_RUN_STATE.prefetched181 &&
    Object.keys(FETCH_RUN_STATE.prefetched181).length);
}
function fetchDecision181_(url) {
  var now = Date.now();
  var decision = fetchGuardDecision_(url, now,
    FETCH_RUN_STATE.blockedHosts, FETCH_RUN_STATE.fetchElapsedMs,
    now - FETCH_RUN_STATE.startedAt);
  // v182: 絵そのものの確認（手順の最後）は、検索等で1件の枠を
  // 使い切ったことを理由に止めない。全体予算・後回しホストは守る。
  // v194: 検索工程と既知の商品詳細を開く工程は、1件の時間枠切れ
  // だけで止めない。前は第一波の取得で枠を使い切ると、検索エンジン
  // を替える前に全手順が止まり「検索取得=0」で終わっていた。
  // 全体予算と取得回数（配分・1件10回）は従来どおり守る。
  var stageBypass194 = isSearchEngineHost_(decision.host) ||
    !!(FETCH_RUN_STATE.knownDetailUrls167 &&
      FETCH_RUN_STATE.knownDetailUrls167[normalizeText_(url)]);
  if (decision.ok && itemFetchBudgetExhausted158_() &&
      !FETCH_RUN_STATE.verifyBypass182 && !stageBypass194) {
    decision = { ok: false, reason: 'item-budget', host: decision.host };
  }
  if (!decision.ok && decision.reason === 'blocked-host' &&
      (detailBypassesBlock147_(url) ||
       (FETCH_RUN_STATE.knownDetailUrls167 &&
        FETCH_RUN_STATE.knownDetailUrls167[normalizeText_(url)]))) {
    decision = { ok: true, reason: '', host: decision.host };
  }
  if (decision.ok && fetchCountRemaining188_() < 1) {
    decision = { ok: false,
      reason: Number(FETCH_RUN_STATE.quotaBlockedUntil188 || 0) >
        Date.now() ? 'urlfetch-quota' : 'fetch-count',
      host: decision.host };
  }
  return decision;
}
function prefetchUrls181_(urls) {
  if (!FETCH_RUN_STATE) beginFetchRun_();
  FETCH_RUN_STATE.prefetched181 = FETCH_RUN_STATE.prefetched181 || {};
  var seen181 = {};
  var targets181 = [];
  (urls || []).forEach(function (u181) {
    u181 = normalizeFetchUrl195_(normalizeText_(u181));
    if (!u181 || seen181[u181] || hasPrefetched181_(u181)) return;
    seen181[u181] = true;
    // 後回し中・枠切れのURLは束に入れない。実際にその手順へ
    // 進んだときに guardedFetch_ が従来どおり判定・記録する。
    if (!fetchDecision181_(u181).ok) return;
    targets181.push(u181);
  });
  // v188: 束の全URLが取得回数を消費する。残り枠までだけ開く。
  // 1件の枠も守るため、開始前の束は1件分として数える上限で切る。
  var countCap188 = FETCH_RUN_STATE.itemStartedAt158
    ? Math.min(fetchCountRemaining188_(),
        FETCH_COUNT_PER_ITEM188 -
          Number(FETCH_RUN_STATE.itemFetchCount188 || 0))
    : fetchCountRemaining188_();
  targets181 = targets181.slice(0, Math.max(0, countCap188));
  if (targets181.length < 2) return 0;
  if (!reserveFetch188_(targets181.length)) return 0;
  var props181 = fetchProps_();
  if (props181) {
    try {
      props181.setProperty(CONFIG_KEYS.FETCH_PENDING, JSON.stringify({
        url: targets181[0].slice(0, 500),
        host: hostFromUrl_(targets181[0]),
        hosts181: targets181.map(function (u181) {
          return hostFromUrl_(u181);
        }).filter(function (h181, i181, a181) {
          return h181 && a181.indexOf(h181) === i181;
        }),
        at: Date.now()
      }));
    } catch (e181) {}
  }
  var started181 = Date.now();
  try {
    var requests181 = targets181.map(function (u181) {
      var req181 = defaultFetchOptions181_();
      req181.url = u181;
      return req181;
    });
    var responses181 = UrlFetchApp.fetchAll(requests181);
    // v182: 並行で開いた束の実時間は全体予算から引くが、1件の
    // 直列取得枠からは引かない。前は束の最遅ホスト1つで1件の枠
    // （12秒）を使い切り、同時に開いた検索・店内検索・画像検索の
    // 応答を読む前に全手順が止まっていた。1件の上限は壁時計
    // （25秒）と全体予算で守る。
    var bundleElapsed182 = Date.now() - started181;
    FETCH_RUN_STATE.fetchElapsedMs += bundleElapsed182;
    if (FETCH_RUN_STATE.itemStartedAt158) {
      FETCH_RUN_STATE.itemFetchStart158 =
        Number(FETCH_RUN_STATE.itemFetchStart158 || 0) + bundleElapsed182;
    }
    if (props181) {
      try { props181.deleteProperty(CONFIG_KEYS.FETCH_PENDING); }
      catch (e181) {}
    }
    targets181.forEach(function (u181, i181) {
      FETCH_RUN_STATE.prefetched181[u181] =
        responses181 && responses181[i181] ? responses181[i181] : null;
    });
    Logger.log('同時並行181: ' + targets181.length +
      '件を一度に開いた（' + targets181.map(function (u181) {
        return hostFromUrl_(u181);
      }).join(',') + '）');
    return targets181.length;
  } catch (e181) {
    var bundleFailElapsed182 = Date.now() - started181;
    FETCH_RUN_STATE.fetchElapsedMs += bundleFailElapsed182;
    if (FETCH_RUN_STATE.itemStartedAt158) {
      FETCH_RUN_STATE.itemFetchStart158 =
        Number(FETCH_RUN_STATE.itemFetchStart158 || 0) +
        bundleFailElapsed182;
    }
    if (props181) {
      try { props181.deleteProperty(CONFIG_KEYS.FETCH_PENDING); }
      catch (e181b) {}
    }
    // 束全体が失敗しても全体は止めない。保持せず、各手順が
    // 従来の取得で個別に試し、失敗ホストを特定する。
    if (!noteUrlFetchQuota188_(e181)) {
      Logger.log('同時並行181: 束の取得に失敗。各手順で個別に試す ' + e181);
    }
    return 0;
  }
}
/**
* 検索・商品ページ・画像取得の共通入口。取得前にURL/ホストを記録し、
* 除外ホスト・予算超過では取得せず null を返して別経路へ回す。
* 遅い・失敗したホストは一時除外する。1つの取得自体は中断できないため、
* 強制終了時は次回 beginFetchRun_ が記録を見てそのホストを除外する。
*/
// v195: 店のリンク（animate sphone等）に日本語・空白がそのまま入ると
// UrlFetchが無効な引数で落ち、束全体・その経路が無駄になる。
// 取得入口1か所で、既存の%XXは壊さず非ASCII・空白だけ符号化する。
function normalizeFetchUrl195_(url) {
  return String(url || '').replace(/[^\x21-\x7E]/g, function (ch) {
    return encodeURIComponent(ch);
  }).replace(/ /g, '%20');
}
function guardedFetch_(url, options) {
  url = normalizeFetchUrl195_(url);
  if (!FETCH_RUN_STATE) beginFetchRun_();
  // v181: 同時並行で既に開いた応答は、枠切れ・後回し判定で
  // 捨てずにそのまま使う（開いたのに読まない形にしない）。
  if (hasPrefetched181_(url)) {
    var prefetched181 = FETCH_RUN_STATE.prefetched181[normalizeText_(url)];
    // v188: 同じURLを同じ実行で開き直さない。応答を保持して再利用する。
    if (!prefetched181) {
      noteFetchDeferred_('fetch-failed', hostFromUrl_(url));
    }
    return prefetched181;
  }
  var now = Date.now();
  // v181: 判定は fetchDecision181_ に一本化（並行取得と同じ判定）。
  // v147/v167 の既知詳細ページ例外もそちらに含む。
  var decision = fetchDecision181_(url);
  if (!decision.ok) {
    noteFetchDeferred_(decision.reason, decision.host);
    return null;
  }
  if (!reserveFetch188_(1)) {
    noteFetchDeferred_('fetch-count', decision.host);
    return null;
  }
  var props = fetchProps_();
  if (props) {
    try {
      props.setProperty(CONFIG_KEYS.FETCH_PENDING, JSON.stringify({
        url: String(url).slice(0, 500), host: decision.host, at: now
      }));
    } catch (e) {}
  }
  var startedAt = Date.now();
  try {
    var response = UrlFetchApp.fetch(url, options);
    FETCH_RUN_STATE.prefetched181[normalizeText_(url)] = response;
    var elapsed = Date.now() - startedAt;
    FETCH_RUN_STATE.fetchElapsedMs += elapsed;
    if (props) { try { props.deleteProperty(CONFIG_KEYS.FETCH_PENDING); } catch (e) {} }
    // v141: 遅くても取得できたホストは到達できている。成功した店
    // （AMNIBUS・アニメイト等）を15分後回しにすると、同じ店の残り
    // グッズが毎回「取得後回し」で候補0件になるため、成功では除外しない。
    return response;
  } catch (e) {
    var failedElapsed = Date.now() - startedAt;
    FETCH_RUN_STATE.fetchElapsedMs += failedElapsed;
    noteFetchDeferred_('fetch-failed', decision.host);
    if (props) { try { props.deleteProperty(CONFIG_KEYS.FETCH_PENDING); } catch (e2) {} }
    if (noteUrlFetchQuota188_(e)) return null;
    blockFetchHost_(url, isSearchEngineHost_(decision.host)
      ? 5 * 60000 : 10 * 60000);
    return null;
  }
}

function fetchText_(url, maxLength) {
  var response = guardedFetch_(url, defaultFetchOptions181_());
  if (!response) return null;
  var code = response.getResponseCode();
  if (code < 200 || code >= 300) {
    // v141: HTTP失敗を黙って候補0件にしない。理由をログに残し、
    // 403/404のホストはこの実行では繰り返し開かず別経路へ回す。
    // 429/503だけ後回しとして経路を消費しない。
    // v155: 429の発生元を区別する。Google検索の429は検索エンジン側の
    // 回数制限で、Geminiの利用制限とは別。店・画像配信の429も別。
    var httpLabel155 = code === 429
      ? (/^(www\.)?google\./.test(hostFromUrl_(url)) ? 'Google検索429'
        : isSearchEngineHost_(hostFromUrl_(url))
          ? '検索エンジン429(' + hostFromUrl_(url) + ')'
          : '取得先429(' + hostFromUrl_(url) + ')')
      : '取得HTTP' + code;
    Logger.log(httpLabel155 + '：' + hostFromUrl_(url) + ' ' +
      String(url).slice(0, 160));
    if (FETCH_RUN_STATE) {
      FETCH_RUN_STATE.failedHosts = FETCH_RUN_STATE.failedHosts || {};
      FETCH_RUN_STATE.failedHosts[hostFromUrl_(url)] = code;
    }
    if (code === 429 || code === 503) {
      noteFetchDeferred_('http-' + code, hostFromUrl_(url));
      // v155: 10分塞ぐと次回（5分後）も同じ店・エンジンで止まる。
      // 5分だけ後回しにし、同じ実行では別エンジン・別経路へ回す。
      blockFetchHost_(url, 5 * 60000);
    }
    return null;
  }
  return response.getContentText().slice(0, maxLength || 800000);
}

/** 経路（検索語×エンジン）を1つ試して検索結果を返す。 */
function searchWebRoute_(goods, routeIndex) {
  var plan = searchRoutePlan_(goods, routeIndex);
  if (!plan) return [];
  var html = fetchText_(plan.url, 500000);
  if (!html) return [];
  return parseSearchResults_(html);
}

/** 検索結果を、名前互換・識別子・販売店らしさで並べる。 */
function rankSearchResults_(goods, results) {
  var identifiers = identifiersFromGoods_(goods);
  var variants157 = productNameVariants_(goods);
  return results.map(function (result) {
      var score = 0;
      // v159: 形違い（メンズ等）の結果は候補にしない。正しい形の
      // 結果より先に読んで保持し、同じ別商品で止まる形を止める。
      if (otherProductVerdict193_(goods,
          { title: result.title + ' ' + result.snippet }).variant) {
        return { result: result, score: -1, strong157: false };
      }
      // v177: 汎用題名（トレーディングポストカード等）は別作品でも
      // 同じ題名になる。要約にある作品名を見ずに題名の重なりだけで
      // 同点にしていたため、別作品ページを先に読み、正しいページまで
      // 読み取り枠が届かなかった。要約の『作品名』より明記を順位の
      // 根拠にし、別作品明記の結果は候補にしない（形では判断しない）。
      var work177 = normalizeText_(goods.work);
      var hay177 = normalizeText_(result.title) + ' ' +
        normalizeText_(result.snippet);
      var quoted177 = quotedWork175_(hay177);
      if (work177 && !/^(合同誌|創作)$/.test(work177) && quoted177 &&
          nameKey_(quoted177).indexOf(nameKey_(work177)) < 0 &&
          nameKey_(work177).indexOf(nameKey_(quoted177)) < 0 &&
          nameKey_(hay177).indexOf(nameKey_(work177)) < 0) {
        return { result: result, score: -1, strong157: false };
      }
      var strong157 = false;
      if (work177 && nameKey_(hay177).indexOf(nameKey_(work177)) >= 0) {
        score += 35; strong157 = true;
      }
      // v157: 商品名そのままだけでなく言い換え（飾りを外した形）でも
      // 題名照合する。正式名と登録名の飾りがずれる商品が検索結果に
      // 出ていても順位が付かず、無関係な既知店ページばかり読んでいた。
      if (variants157.some(function (v) {
            return nameCompatible_(v, result.title);
          })) { score += 50; strong157 = true; }
      else if (variants157.some(function (v) {
            return nameCompatible_(v, result.snippet);
          })) { score += 35; strong157 = true; }
      var haystack = (result.title + ' ' + result.snippet + ' ' + result.url)
      .replace(/-/g, '');
      identifiers.forEach(function (id) {
        if (haystack.indexOf(id) >= 0) { score += 40; strong157 = true; }
    });
      if (isKnownProductHost_(result.url)) score += 20;
      // v177: 作品名の加点は上の要約込み判定に一本化した。
      var shopDomain = '';
      SHOP_DOMAINS_.forEach(function (pair) {
        if (pair[0].test(normalizeText_(goods.shop))) shopDomain = pair[1];
      });
      if (shopDomain &&
        result.url.toLowerCase().indexOf(shopDomain) >= 0) score += 15;
      if (Number(goods.price) &&
        haystack.indexOf(String(Number(goods.price))) >= 0) score += 10;
      // v157: 既知店ホスト(+20)だけでは候補にしない。名前・識別子の
      // 結び付きが無い結果を毎回読んで読み取り枠を使い切っていた。
      // 作品名＋判別部分＋種別が題名にそろう場合も強い結び付きとする。
      if (!strong157 && normalizeText_(goods.work) &&
          nameKey_(result.title).indexOf(nameKey_(goods.work)) >= 0 &&
          !productTypeMismatch_(goods.name, result.title) &&
          distinctiveNameTokens136_(goods).some(function (t) {
            return nameKey_(result.title).indexOf(nameKey_(t)) >= 0;
          })) strong157 = true;
      return { result: result, score: score, strong157: strong157 };
  }).filter(function (entry) { return entry.strong157 && entry.score >= 20; })
  .sort(function (a, b) { return b.score - a.score; })
  .map(function (entry) { return entry.result; });
}

function metaContent_(html, property) {
  var re = new RegExp('<meta[^>]+(?:property|name)=["\']' + property +
    '["\'][^>]+content=["\']([^"\']*)["\']', 'i');
  var m = String(html || '').match(re);
  if (!m) {
    re = new RegExp('<meta[^>]+content=["\']([^"\']*)["\'][^>]+(?:property|name)=["\']' +
      property + '["\']', 'i');
    m = String(html || '').match(re);
  }
  return m ? decodeHtmlEntities_(m[1]) : '';
}

function resolveUrl_(base, url) {
  var value = decodeHtmlEntities_(String(url || '')).trim();
  if (!value) return '';
  if (/^https?:\/\//i.test(value)) return value;
  if (value.indexOf('//') === 0) return 'https:' + value;
  var origin = String(base || '').match(/^(https?:\/\/[^/]+)/i);
  if (!origin) return '';
  if (value.charAt(0) === '/') return origin[1] + value;
  var dir = String(base).replace(/[#?].*$/, '').replace(/\/[^/]*$/, '/');
  return dir + value;
}

/**
* 商品ページの画像候補を、主画像か関連商品か分かる形で拾う（v101）。
* ページ内の全 img を無条件に候補にすると、関連商品・おすすめ・
* 別商品カルーセルの表紙を拾ってしまう。og:image と、主画像らしい
* 印（itemprop・main/product系クラス・zoom等）のある img を主画像とし、
* 関連・おすすめ見出しの後や別商品リンクに包まれた img は関連として印す。
*/
function extractPageImages_(html, pageUrl) {
  var source = String(html || '');
  var images = [];
  var seen = {};
  var pageProductId = (String(pageUrl || '')
    .match(/[?&](?:product_id|item_id|id)=(\d+)/) || [])[1] || '';
  function add(rawUrl, alt, opts) {
    opts = opts || {};
    var url = resolveUrl_(pageUrl, rawUrl);
    if (!/^https?:\/\//i.test(url) || seen[url]) return;
    if (isSnsUrl_(url) || isPlaceholderImage_(url, alt) ||
      isShopDefaultImage_(url, alt)) return;
    seen[url] = true;
    // v155: ページに実在しないURLは作らない。_ex=800x800等の大きい指定へ
    // 書き換えたURLは、数字・指定を推測した転記と同じで、別画像・ロゴを
    // 掴む原因になる。候補はページHTMLに実在するURLそのままだけ。
    images.push({
      imageUrl: url,
      alt: normalizeText_(alt),
      title: normalizeText_(opts.title || ''),
      label: normalizeText_(alt || opts.title || ''),
      isOg: !!opts.isOg,
      isMain: !!(opts.isOg || opts.isMain),
      isRelated: !!opts.isRelated,
      position186: images.length,
      kind186: opts.kind186 || (opts.isOg ? 'og' : '')
    });
  }
  // v102: og:image の alt も画像自身の題名として読む（ページ題名で代用しない）
  add(metaContent_(source, 'og:image'),
    metaContent_(source, 'og:image:alt'), { isOg: true });
  add(metaContent_(source, 'og:image:secure_url'),
    metaContent_(source, 'og:image:alt'), { isOg: true });
  add(metaContent_(source, 'twitter:image'),
    metaContent_(source, 'twitter:image:alt'), { isOg: true });
  add(metaContent_(source, 'image'), '', { isMain: true, kind186: 'meta' });
  // v153: 主画像URLが img タグではなく JSON・スクリプト内にだけ
  // 載る店がある（アニメイトの resize_image.php 形式等）。
  // ページHTMLに実在する画像URLをそのまま候補にする（転記・推測なし）。
  // 題名が無いため主画像とは断定せず、購入店ページの先頭候補として
  // 後段の特定・内容確認を通す。
  var embedded153 = source.replace(/\\\//g, '/');
  var embeddedRe153 = /https?:\/\/[^\s"'<>\\]+?(?:resize_image\.php\?image=[^\s"'<>\\]+|\.(?:jpe?g|png|gif|webp)(?:\?[^\s"'<>\\]*)?)/gi;
  var em153;
  var embeddedCount153 = 0;
  while ((em153 = embeddedRe153.exec(embedded153)) &&
      embeddedCount153 < 5 && images.length < 40) {
    if (!/(resize_image|upload\/save_image|\/images\/|cdn|image)/i.test(em153[0])) continue;
    var beforeEmbedded153 = images.length;
    add(em153[0], '', { kind186: 'embedded' });
    if (images.length > beforeEmbedded153) embeddedCount153++;
  }
  // v117: JSON-LD（image/thumbnailUrl）・link rel=image_src・
  // picture/source・遅延読み込み属性の主画像も拾う。書店ページでは
  // og:image が店の既定画像でも、JSON-LD に表紙が載ることがある。
  var jsonLdRe = /"(?:image|thumbnailUrl)"\s*:\s*(?:"([^"]+)"|\[\s*"([^"]+)")/gi;
  var jm;
  var jsonLdCount = 0;
  while ((jm = jsonLdRe.exec(source)) && images.length < 40 &&
      jsonLdCount < 4) {
    // v118: JSON-LDには関連商品・組織ロゴの画像も混ざる。無制限に
    // 拾うと候補上限を埋め、本来の主画像 img まで届かない。
    var beforeJsonLd = images.length;
    add(jm[1] || jm[2], '', { isMain: true, kind186: 'jsonld' });
    if (images.length > beforeJsonLd) jsonLdCount++;
  }
  var linkRe = /<link\b[^>]*rel=["']image_src["'][^>]*>/gi;
  var lm;
  while ((lm = linkRe.exec(source)) && images.length < 40) {
    var href = lm[0].match(/\bhref=["']([^"']+)["']/i);
    if (href) add(href[1], '', { isMain: true, kind186: 'link' });
  }
  var sourceRe = /<source\b[^>]*>/gi;
  var sm;
  var sourceCount = 0;
  while ((sm = sourceRe.exec(source)) && images.length < 40 &&
      sourceCount < 4) {
    var sset = sm[0].match(/\b(?:srcset|data-srcset)=["']([^"']+)["']/i);
    if (sset) {
      var sBest = '', sBestW = -1;
      sset[1].split(',').forEach(function (part) {
        var bits = part.trim().split(/\s+/);
        var w = bits[1] && /^(\d+)w$/.test(bits[1]) ? Number(bits[1].slice(0, -1)) : 0;
        if (bits[0] && w >= sBestW) { sBest = bits[0]; sBestW = w; }
      });
      if (sBest) {
        var beforeSource = images.length;
        add(sBest, '', { isMain: true, kind186: 'source' });
        if (images.length > beforeSource) sourceCount++;
      }
    }
  }
  var re = /<img\b[^>]*>/gi;
  var m;
  while ((m = re.exec(source)) && images.length < 40) {
    var tag = m[0];
    // v118: 1つの属性だけ拾わない。遅延読み込みでは src に既定画像・
    // 小さいサムネイルが入り、本来の表紙は data-* / srcset 側にある
    // ことがある。src の既定画像で弾かれて終わらず、全属性を候補にする。
    var srcUrls = [];
    ['data-zoom-image', 'data-large', 'data-original', 'data-lazy-src',
     'data-lazy', 'data-src', 'data-image', 'data-thumb', 'src'
    ].forEach(function (attr) {
      var am = tag.match(new RegExp('\\b' + attr + '=["\']([^"\']+)["\']', 'i'));
      if (am && srcUrls.indexOf(am[1]) < 0) srcUrls.push(am[1]);
    });
    var srcset = tag.match(/\b(?:srcset|data-srcset)=["']([^"']+)["']/i);
    if (srcset) {
      var best = '', bestW = -1;
      srcset[1].split(',').forEach(function (part) {
        var bits = part.trim().split(/\s+/);
        var w = bits[1] && /^(\d+)w$/.test(bits[1]) ? Number(bits[1].slice(0, -1)) : 0;
        if (bits[0] && w >= bestW) { best = bits[0]; bestW = w; }
      });
      if (best && srcUrls.indexOf(best) < 0) srcUrls.unshift(best);
    }
    if (!srcUrls.length) continue;
    var alt = tag.match(/\balt=["']([^"']*)["']/i);
    var titleAttr = tag.match(/\btitle=["']([^"']*)["']/i);
    var classId = ((tag.match(/\bclass=["']([^"']*)["']/i) || [])[1] || '') +
      ' ' + ((tag.match(/\bid=["']([^"']*)["']/i) || [])[1] || '');
    var isMain = /itemprop=["']image["']/i.test(tag) ||
      /data-zoom-image|data-large/i.test(tag) ||
      /(main|product|item|goods|detail)[-_ ]?(image|img|photo|picture|thumb|gallery)|image[-_ ]?(main|large|zoom)|zoom[-_ ]?image|gallery[-_ ]?main/i
        .test(classId);
    // 直前の文脈で関連商品・おすすめ区画か、別商品リンクに包まれているか見る
    var before = source.slice(Math.max(0, m.index - 1200), m.index);
    var relatedHeading = /(関連商品|関連アイテム|おすすめ商品|おすすめ|オススメ|recommend|related|also[-_ ]?bought|一緒に購入|この商品を買った|人気ランキング|新着商品|最近見た|閲覧履歴)/i;
    var isRelated = relatedHeading.test(before.slice(-900)) && !isMain;
    if (!isRelated) {
      var anchors = before.match(/<a\b[^>]*href=["'][^"']*["'][^>]*>/gi) || [];
      var lastAnchor = anchors.length ? anchors[anchors.length - 1] : '';
      var anchorAt = lastAnchor ? before.lastIndexOf(lastAnchor) : -1;
      // 画像のすぐ前（300文字以内）で開いたリンクに包まれている場合だけ見る
      if (lastAnchor && before.length - anchorAt < 300 &&
          before.slice(anchorAt).indexOf('</a>') < 0) {
        var href = (lastAnchor.match(/href=["']([^"']+)["']/i) || [])[1] || '';
        var linkProductId = (href.match(/[?&](?:product_id|item_id|id)=(\d+)/) || [])[1] || '';
        if (linkProductId && pageProductId && linkProductId !== pageProductId) {
          isRelated = true;
        } else if (/(関連|おすすめ|recommend|related)/i.test(lastAnchor)) {
          isRelated = true;
        }
      }
    }
    if (/(related|recommend|carousel[-_ ]?item|ranking)/i.test(classId) && !isMain) {
      isRelated = true;
    }
    srcUrls.forEach(function (srcUrl) {
      add(srcUrl, alt ? alt[1] : '', {
        title: titleAttr ? titleAttr[1] : '',
        isMain: isMain && !isRelated,
        isRelated: isRelated
      });
    });
  }
  // v138: 主画像・ogを先に。候補上限で主画像が後ろに落ちない形にする。
  return images.map(function (im, i) { return { im: im, i: i }; })
    .sort(function (a, b) {
      var sa = ((a.im.isMain && !a.im.isOg) ? 2 : a.im.isOg ? 1 : 0) - (a.im.isRelated ? 4 : 0);
      var sb = ((b.im.isMain && !b.im.isOg) ? 2 : b.im.isOg ? 1 : 0) - (b.im.isRelated ? 4 : 0);
      return sb - sa || a.i - b.i;
    }).map(function (x) { return x.im; });
}

/**
* 画像候補を採用してよいか（v101）。関連商品・おすすめは採用しない。
* alt・title が別作品・別号・別巻を指すもの、主画像と確認できず
* 画像自身の題名も商品と合わないものは採用しない。
*/
/** v186: 商品ページの主画像は1つだけ決める。
 * 前は先頭側8枚までを主画像候補にし、主画像が落ちたら次の画像へ
 * 進んでいた。そのため主画像でない写真・関連商品の絵が採用され、
 * 完了していた絵まで切り替わった。og:imageがあればそれだけ、
 * 無ければ明示された主画像の先頭、それも無ければ非関連の先頭だけ。
 * その1枚が落ちたら、そのページからは採用しない（別経路・次回へ）。 */
function mainImageCandidate186_(goods, page) {
  var images = (page && page.images || []).filter(function (c) {
    return c && c.imageUrl && !c.isRelated;
  });
  if (!images.length) return null;
  // v197: og:imageは共有用コラージュ・着用写真のことがあり、明示された
  // 商品主画像より優先すると正しい表紙が劣化画像へ切り替わる。
  // 主画像1枚は、明示主画像（JSON-LD・link・source・img主画像印）を
  // 先に決め、ogは明示主画像が無い場合だけにする。
  var explicitMain197 = images.filter(function (c) {
    return c.isMain && !c.isOg;
  })[0];
  var og = images.filter(function (c) { return c.isOg; })[0];
  var main = explicitMain197 || og ||
    images.filter(function (c) { return c.isMain; })[0] || images[0];
  var label = normalizeText_(main.label || main.alt || main.title || '');
  if (label && otherProductVerdict193_(goods, { label: label }).foreign) return null;
  return Object.assign({}, main, { isMain: true, mainCandidate186: true });
}
function imageCandidateOk_(goods, candidate) {
  if (!goods || !candidate || !candidate.imageUrl) return false;
  if (candidate.isRelated) return false;
  var label = normalizeText_(candidate.label || candidate.alt ||
    candidate.title || '');
  var verdictOk193 = otherProductVerdict193_(goods, { label: label });
  if (label && verdictOk193.foreign) return false;
  if (label && nameCore_(label).length >= 3 &&
      !nameCompatible_(goods.name, label) &&
      !imageLabelOverlapsGoods136_(goods.name, label)) {
    // v140: 主画像・ogで、別キャラ・別商品の判別語が無い題名は、
    // キャラ名・作品名を含まないだけで弾かない（店の主画像altは
    // 種別だけ・汎用表記のことがある）。判別語があるものは弾く。
    if (!((candidate.isOg || candidate.isMain) &&
        !verdictOk193.foreign)) return false;
  }
  if (candidate.isOg || candidate.isMain) return true;
  return !!(label && nameCompatible_(goods.name, label));
}
/** v155: 候補が落ちた理由。候補すべて拒否の原因をログで潰せる形にする。 */

/**
* 商品ページとして特定できるか。
* 題名が名前と互換、または識別子（ISBN/JAN）が本文にあって題名も矛盾しない。
*/
/**
* v126: 商品ページ題名との照合用の名前の言い換え。
* 【作品名】接頭辞や末尾のサイズ（L等）は、題名に無いことがある。
* 種別・巻・号の判別は元の名前で行うので、別商品は通らない。
*/
function productNameVariants_(goods) {
  var name = normalizeText_(goods && goods.name);
  var variants = [name];
  function add(variant) {
    variant = normalizeText_(variant).replace(/\s+/g, ' ');
    if (variant && variants.indexOf(variant) < 0) variants.push(variant);
  }
  var stripped = name.replace(/^[【『][^】』]{2,60}[】』]\s*/, '');
  add(stripped);
  // v134: 商品ページ題名は注文メールの商品名と飾りがずれる。
  // 【カテゴリ】【アニメイト限定】等の括弧飾り、作品名の前置き、
  // サイズ・性別表記を外した言い方も題名照合・検索に使う。
  // キャラクター名等の判別部分は残す（別キャラの画像を入れない）。
  variants.slice().forEach(function (variant) {
    add(variant.replace(/【[^】]{1,60}】/g, ' '));
    add(variant.replace(/[『「]([^』」]+)[』」]/g, '$1'));
    add(variant.replace(/【[^】]{1,60}】/g, ' ')
      .replace(/[『「]([^』」]+)[』」]/g, '$1'));
  });
  var work = normalizeText_(goods && goods.work);
  if (work) {
    variants.slice().forEach(function (variant) {
      if (variant.indexOf(work) === 0) add(variant.slice(work.length));
    });
  }
  variants.slice().forEach(function (variant) {
    add(variant
      .replace(/[（(]サイズ[^）)]*[）)]/g, ' ')
      .replace(/(レディース|メンズ|ユニセックス)\s*$/g, ''));
    // v133: 商品ページ題名に BOX・単品 が無い店がある。価格照合で
    // 単品とBOXを区別した上で、題名照合だけこの言い方も許す。
    add(variant.replace(/[\s　]+(BOX|単品)\s*$/i, ''));
    add(variant.replace(
      /[\s　/／]+(XXS|XS|S|M|L|XL|XXL|XXXL|フリーサイズ)\s*$/i, ''));
  });
  return variants.filter(Boolean);
}
function pageHasPrice133_(text, price) {
  var p = Number(price) || 0;
  if (!p) return false;
  // v134: メール単価が税抜（+消費税）でページが税込、逆の場合も一致とする
  var candidates = [p, Math.round(p * 1.1), Math.round(p / 1.1)];
  return candidates.some(function (candidate) {
    return pageHasExactPrice134_(text, candidate);
  });
}
function pageHasExactPrice134_(text, price) {
  var p = Number(price) || 0;
  if (!p) return false;
  var plain = String(p);
  var comma = plain.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  var re = new RegExp('(?:¥|￥|円)?\\s*(?:' + comma + '|' + plain +
    ')(?:\\s*円|\\s*[（(]税込[）)])?');
  return re.test(String(text || ''));
}
function isListPage140_(url) {
  var path = String(url || '').toLowerCase();
  return /\/(products?\/title|products?\/list|title|list|search|category|categories)(\/|\?|$)/.test(path) ||
    /[?&](keyword|smt|name)=/.test(path) && /\/(list|search)/.test(path);
}
function isGenericStorePage139_(url) {
  if (isListPage140_(url)) return true;
  var m = String(url || '').match(/^https?:\/\/[^/]+(\/[^?#]*)?(\?[^#]*)?/i);
  if (!m) return true;
  var path = (m[1] || '/').replace(/\/+$/, '');
  var query = m[2] || '';
  if (/[?&](product_id|item_id|id|pd)=/.test(query)) return false;
  if (/\/(pd|detail|products?\/detail|item)\//.test(path)) return false;
  var segments = path.split('/').filter(Boolean);
  // 店のトップ・カテゴリ一覧（例: /store/ebook）は商品ページではない
  return segments.length <= 2 && !/\d{4,}/.test(path) &&
    segments.every(function (seg) {
      return /^(store|ebook|books?|category|categories|list|search|top|index|goods|items?|shop)$/i
        .test(seg);
    });
}

/** v169: 出典一致で特定する。既知候補（商品リンク・出典記録の商品詳細URL）は
 * 検索結果・メール等で一度特定されて保持されたページで、その特定自体が根拠。
 * 前は開いたページの題名が取れない（403・bot応答・JS描画等で題名なし）だけで
 * 未確定に戻し、ページに実在する主画像まで捨てて同じ候補を開き直していた。
 * 根拠の不在（題名なし・作品名なし・照合不足）では特定を取り消さず、
 * 別商品と分かる積極的な証拠（別作品明記・形違い・別判別語・種別違い・
 * 別識別子の明記）がある場合だけ特定しない。絵の採用は従来どおり
 * 主画像の実在URL＋絵そのものの内容確認を通す。 */
function canonicalDetailKey169_(url) {
  var u = normalizeText_(url);
  if (!u) return '';
  var host = hostFromUrl_(u).replace(/^www\./, '');
  var m = u.match(/\/(?:pd|detail|item)\/(\d+)/i) ||
    u.match(/[?&](?:product_id|item_id|id)=(\d+)/i);
  if (host && m) return host + '/detail/' + m[1];
  return u.replace(/^https?:\/\/(www\.)?/i, '')
    .replace(/[?#].*$/, function (q) {
      return /[?&](product_id|item_id|id|pd)=/.test(q) ? q : '';
    }).replace(/\/$/, '');
}
function identifiedByProvenance169_(goods, page) {
  if (!goods || !page || !page.url) return false;
  if (isSnsUrl_(page.url) || isGenericStorePage139_(page.url)) return false;
  if (isRejectedPage165_(goods, page.url)) return false;
  var key = canonicalDetailKey169_(page.url);
  var known = knownCandidateUrls167_(goods);
  if (!key || !known.some(function (u) {
        return canonicalDetailKey169_(u) === key;
      })) return false;
  var reason = identifyFailReason160_(goods, page);
  if (/^(別作品明記|形違い|別判別語|種別違い|一覧・汎用ページ)$/
      .test(reason)) return false;
  // v173: 本文まで読めるページで作品名が題名・本文冒頭に無く判別部分も
  // 無いのは、根拠の不在ではなく別作品・別商品ページの証拠。前はこれも
  // 出典一致で特定し、汎用題名の別作品ページの主画像を採用・裏付けして
  // 誤画像を完了扱いにしていた。出典一致で特定するのは、403・bot応答等で
  // 本文が読めない場合だけにする。
  if (reason === '作品名が題名・本文冒頭に無い' &&
      String(page.text || '').length >= 200) return false;
  // 別識別子が1つだけ明記され対象と違う場合は別商品（積極的な証拠）
  var identifiers = identifiersFromGoods_(goods);
  var text = (normalizeText_(page.title) + ' ' +
    String(page.text || '')).replace(/-/g, '');
  var pageIdentifiers = extractIdentifiers_(text);
  if (identifiers.length && pageIdentifiers.length === 1 &&
      !identifiers.some(function (id) { return text.indexOf(id) >= 0; })) {
    return false;
  }
  return true;
}
function isIdentifiedProductPage_(goods, page, vote179) {
  if (identifiedByProvenance169_(goods, page)) return true;
  if (!page || !page.title) return false;
  var verdictPage193 = otherProductVerdict193_(goods,
    { title: page.title, body: page.text });
  if (verdictPage193.variant) return false;
  if (isSnsUrl_(page.url)) return false;
  if (isGenericStorePage139_(page.url)) return false;
  var identifiers = identifiersFromGoods_(goods);
  var text = (page.title + ' ' + page.text).replace(/-/g, '');
  var identifierMatched = identifiers.some(function (id) {
      return text.indexOf(id) >= 0;
  });
  // 題名の核が合うか、ISBN/JANが本文にあることが入口。ただし入口だけでは
  // 特定しない（v111）: 作品名だけ合う別商品ページを弾くため、種別・
  // 巻・号・価格・識別子をすべて照合する。
  var nameVariants = productNameVariants_(goods);
  if (!nameVariants.some(function (variant) {
        return nameCompatible_(variant, page.title);
      }) && !identifierMatched) {
    // v136: 正式名が長く核の比率で落ちる商品（ブランド・デザイナー名・
    // キャラ名・サイズが並ぶアパレル等）は、作品名＋種別＋価格＋
    // 判別部分2つ以上が題名・本文にそろう場合だけ特定する。
    // 別キャラだけのページは判別部分がそろわず通らない。
    var workKey136 = nameKey_(goods.work || '');
    var hay136 = nameKey_(page.title + ' ' + page.text);
    var tokens136 = distinctiveNameTokens136_(goods).filter(function (t) {
      return !(workKey136 && workKey136.indexOf(nameKey_(t)) >= 0);
    });
    var hit136 = tokens136.filter(function (t) {
      return hay136.indexOf(nameKey_(t)) >= 0;
    });
    var priceOk136 = !Number(goods.price) ||
      pageHasPrice133_(page.text, Number(goods.price));
    var tokenIdentified136 = !!(workKey136 && hay136.indexOf(workKey136) >= 0 &&
      !productTypeMismatch_(goods.name, page.title) &&
      !productTypeConflict_(goods.name, page.title + ' ' + (page.url || '')) &&
      priceOk136 && hit136.length >= 2);
    if (!tokenIdentified136) return false;
  }
  // 種別: 題名とURLで見る（本文には関連商品の種別も混ざるため使わない）。
  // 設定資料集に対してBlu-rayページ、種別明記の無い作品ページ等は特定しない。
  // ISBN/JANが一致する場合は、題名に種別が無くてもその商品とみなす。
  if (productTypeConflict_(goods.name, page.title + ' ' + (page.url || ''))) {
    return false;
  }
  // v141: 題名に別キャラ・別商品の判別語が明記されたページは、作品名・
  // 価格が合ってもその商品のページではない（別商品の主画像を掴む形）。
  if (verdictPage193.foreignLabel &&
      !identifiers.some(function (id) {
        return text.indexOf(id) >= 0;
      })) return false;
  if (productTypeMismatch_(goods.name, page.title) && !identifierMatched) {
    return false;
  }
  // 号・巻: 対象にある判別子はページ題名にも同じものが要る（別号・別巻・
  // シリーズ一覧ページを特定しない）。
  var issueA = issueDiscriminator_(goods.name);
  if (issueA && issueDiscriminator_(page.title) !== issueA &&
      !identifierMatched) return false;
  var volA = volumeDiscriminator_(goods.name);
  if (volA !== null && volumeDiscriminator_(page.title) !== volA &&
      !identifierMatched) return false;
  // 識別子: ページに明記されたISBN/JANが1つだけで対象と違うなら別商品。
  var pageIdentifiers = extractIdentifiers_(page.title + ' ' + page.text);
  if (identifiers.length && pageIdentifiers.length === 1 &&
      !identifierMatched) {
    var exactTitle = nameVariants.some(function (variant) {
      return nameKey_(page.title).indexOf(nameKey_(variant)) >= 0;
    });
    if (!exactTitle) return false;
  }
  // 価格: 対象価格とページ価格が違い、題名も商品名そのままでなく、
  // 識別子一致も無ければ、別商品ページの可能性として特定しない。
  // 題名が商品名そのままなら値引き等があり得るため価格違いだけでは弾かない。
  var goodsPrice = Number(goods.price) || 0;
  var pagePrice = deterministicPrice_(page.text);
  // v133: 単品とBOX等、複数価格が並ぶページでは、対象価格が本文に
  // あれば価格一致とする（先頭価格が単品価格でBOXを弾いていた）。
  if (goodsPrice && pagePrice !== goodsPrice &&
      pageHasPrice133_(page.text, goodsPrice)) pagePrice = goodsPrice;
  if (goodsPrice && pagePrice && pagePrice !== goodsPrice &&
      !identifierMatched &&
      !nameVariants.some(function (variant) {
        return nameKey_(page.title).indexOf(nameKey_(variant)) >= 0;
      })) return false;
  // v150: 題名が種別だけの汎用題名（トレーディングポストカード等）は、
  // 別作品の同種別・同価格ページと題名も価格も一致してしまう。
  // 作品名が題名か本文冒頭にあること、または題名に判別部分があることを
  // 特定の条件にする。本文冒頭に別作品『X』よりと明記されたページは
  // その作品のページではないので、題名・価格が合っても特定しない。
  var work150 = normalizeText_(goods.work);
  if (work150 && !identifierMatched) {
    // v175: 本文冒頭6000字に素の作品名があるだけでは特定しない。店の
    // メニュー・カテゴリ・関連商品に作品名が出る別作品ページまで特定し、
    // その主画像を採用していた。題名の作品名・判別部分か、本文の
    // 『作品名』より明記がある場合だけ特定する。最初の『X』よりが
    // 別作品ならその作品のページではない。
    var ev179 = { ok: verdictPage193.workOk,
      foreign: verdictPage193.foreignWork };
    // v179: 見比べの候補として集める場合だけ、作品名明記の不在では
    // 落とさない（厳しすぎる判定）。別作品明記は候補にもしない。
    // 採用は見比べで決める。候補のまま商品リンク・完了にはしない。
    if (!ev179.ok && !(vote179 && !ev179.foreign)) return false;
  }
  return true;
}

/**
* v131: ページ内のリンクを拾う。検索で商品ページ自体が出ず、告知・
* 一覧ページだけが出る店では、そこから商品ページへ辿らないと画像に
* 届かない（AMNIBUS等）。リンク先の特定判定は従来どおり厳しく行い、
* 辿ること自体では何も採用しない。
*/
function extractPageLinks_(html, pageUrl) {
  var links = [];
  var seen = {};
  var re = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  var m;
  var prevAnchorEnd180 = 0;
  while ((m = re.exec(String(html || ''))) && links.length < 300) {
    // v180: 一覧カードの作品名・価格はリンクの前にある店もある。
    // リンクの後だけを文脈にすると、作品名のあるカードと無いカードが
    // 同点になり、読み取り枠を別作品カードで使い切っていた。
    // 前のリンクからこのリンクまでの本文も文脈に含める。
    var before180 = normalizeText_(stripHtml_(
      String(html || '').slice(prevAnchorEnd180, m.index))).slice(-400);
    prevAnchorEnd180 = re.lastIndex;
    var url = resolveUrl_(pageUrl, m[1]);
    if (!/^https?:\/\//i.test(url) || seen[url] || isSnsUrl_(url)) continue;
    if (/(unsubscribe|配信停止|退会|login|signin|password|privacy|terms|利用規約|プライバシー|cart|カート|mypage|マイページ)/i
        .test(url)) continue;
    var alt = (m[2].match(/\balt=["']([^"']*)["']/i) || [])[1] || '';
    var text = normalizeText_(stripHtml_(m[2]) + ' ' + alt);
    // v160: 一覧カードではリンク文字が種別だけ（例: トレーディング
    // ポストカード BOX）で、作品名・価格はリンクの外のカード本文に
    // ある。次のリンクまでの本文を文脈として付け、同じ店の別作品
    // カードを同点で読み続ける形を止める。採用判定は従来どおり。
    var rest160 = String(html || '').slice(re.lastIndex);
    var nextAnchor160 = rest160.search(/<a\b/i);
    var context160 = normalizeText_(before180 + ' ' + stripHtml_(
      nextAnchor160 >= 0 ? rest160.slice(0, nextAnchor160)
        : rest160.slice(0, 1200))).slice(0, 600);
    seen[url] = true;
    links.push({ url: url, text: text.slice(0, 200), context: context160 });
  }
  return links;
}

/** 辿る価値のあるリンクだけを、合う順に返す（最大6件）。 */
function promisingPageLinks_(goods, page) {
  if (!goods || !page || !(page.links || []).length) return [];
  var variants = productNameVariants_(goods);
  var workKey = nameKey_(goods.work || '');
  var pageKey = nameKey_((page.title || '') + ' ' + (page.text || ''));
  var pageMentionsWork = !!(workKey && pageKey.indexOf(workKey) >= 0) ||
    variants.some(function (v) {
      var k = nameKey_(v);
      return k.length >= 4 && pageKey.indexOf(k) >= 0;
    });
  var shopDomain = '';
  SHOP_DOMAINS_.forEach(function (pair) {
    if (pair[0].test(normalizeText_(goods.shop))) shopDomain = pair[1];
  });
  var vol = volumeDiscriminator_(goods.name);
  return page.links.map(function (link) {
    var text = normalizeText_(link.text);
    // v160: カード文脈（作品名・価格等）も順位付けに使う。
    var context160 = normalizeText_(link.context || '');
    var textKey = nameKey_(text + ' ' + context160);
    var score = 0;
    variants.forEach(function (variant) {
      var vk = nameKey_(variant);
      if (vk.length >= 4 && textKey.indexOf(vk) >= 0) score = Math.max(score, 100);
      else if (text && nameCompatible_(variant, text)) score = Math.max(score, 80);
    });
    // 告知ページから購入店の商品一覧へ。商品詳細は、店名とページ内の
    // 作品名だけでは辿る根拠にしない（v176: 別作品の汎用題名カードが
    // 店・種別・価格の形だけで上位になり、読み取り枠を使い切っていた）。
    if (shopDomain && pageMentionsWork &&
        !isProductDetailUrl143_(link.url) &&
        link.url.toLowerCase().indexOf(shopDomain) >= 0) {
      score = Math.max(score, 60);
    }
    // 作品名＋同じ商品種別を含むリンク
    if (workKey && textKey.indexOf(workKey) >= 0 &&
        !productTypeMismatch_(goods.name, text)) {
      score = Math.max(score, 50);
    }
    // v144: 一覧ページでは同じ店のリンクが全部同点になり、読み取り枠を
    // 別商品で使い切っていた。商品詳細URL・種別一致・価格一致を優先し、
    // 別キャラ・別商品の判別語があるリンクは辿らない。
    if (score > 0 && isProductDetailUrl143_(link.url)) score += 40;
    if (score > 0 && text && !productTypeMismatch_(goods.name, text) &&
        strongProductTypes_(text).length) score += 20;
    if (score > 0 && Number(goods.price) &&
        pageHasPrice133_(text + ' ' + context160, Number(goods.price))) score += 10;
    if (workKey && textKey.indexOf(workKey) >= 0) score += 30;
    if (text && otherProductVerdict193_(goods, { title: text }).foreign) {
      score = 0;
    }
    // v160: 文脈に別作品『X』が明記され対象作品が無いカードは辿らない。
    var foreign160 = context160.match(/『([^』]{2,60})』/);
    if (foreign160 && workKey && textKey.indexOf(workKey) < 0 &&
        nameKey_(foreign160[1]).indexOf(workKey) < 0 &&
        workKey.indexOf(nameKey_(foreign160[1])) < 0) score = 0;
    // 別巻・別種別と分かるリンクは辿らない
    var linkVol = volumeDiscriminator_(text);
    if (vol !== null && linkVol !== null && linkVol !== vol) score = 0;
    if (text && productTypeConflict_(goods.name, text)) score = 0;
    // v176: 別商品と確定して覚えたページは一覧からも辿らない。前は
    // 検索結果だけ除外し、一覧リンクは毎回同じ別作品カードを読み直して
    // 枠を使い切り、正しいカードまで届かなかった。
    if (isRejectedPage165_(goods, link.url)) score = 0;
    // v176: 商品詳細カードに作品名も判別部分も無いものは、種別・価格の
    // 形だけで上位にしない。作品名・判別部分のあるカードを先に開く。
    if (score > 0 && isProductDetailUrl143_(link.url) && workKey &&
        textKey.indexOf(workKey) < 0 &&
        nameKey_(page.title || '').indexOf(workKey) < 0 &&
        !distinctiveLabelEvidence148_(goods, text + ' ' + context160)) {
      score = Math.min(score, 30);
    }
    return { url: link.url, text: text, score: score };
  }).filter(function (link) { return link.score > 0; })
  .sort(function (a, b) { return b.score - a.score; })
  .slice(0, 12); // v144: 詳細優先で並べた上で枠を広げる
}

function readProductPage_(url) {
  var html = fetchText_(url, 800000);
  if (!html) return null;
  var title = metaContent_(html, 'og:title') ||
    metaContent_(html, 'twitter:title') ||
    metaContent_(html, 'title');
  if (!title) {
    // v169: JSON-LDの商品名・見出しも題名として読む。og:titleが無い店で
    // 題名なし未確定にしない（出典一致169と合わせて二重に塞がない）。
    var ld169 = String(html || '').match(
      /"(?:name|headline)"\s*:\s*"([^"]{2,200})"/);
    if (ld169) title = ld169[1];
  }
  if (!title) {
    var titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    title = titleMatch ? stripHtml_(titleMatch[1]) : '';
  }
  if (!title) {
    var h1 = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
    title = h1 ? stripHtml_(h1[1]) : '';
  }
  if (!title) {
    // v195: animate等で題名が空のページでも、商品名の見出し・
    // og:image:altがあれば題名として読む。題名空だけで主画像を
    // 取る工程を止めない（判定は共通判定・出典一致を通す）。
    var h2 = html.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
    title = h2 ? stripHtml_(h2[1]) : '';
  }
  if (!title) title = metaContent_(html, 'og:image:alt');
  var pageTitle138 = normalizeText_(title);
  var pageImages138 = extractPageImages_(html, url);
  // v138: class名で主画像と分からない店（メロンブックス等）でも、
  // altがページ題名と重なる画像はその商品の主画像として扱う。
  // 関連商品区画の画像（isRelated）は主画像にしない。
  pageImages138.forEach(function (im) {
    if (!im.isRelated && !im.isMain && im.label && pageTitle138 &&
        imageLabelOverlapsGoods136_(pageTitle138, im.label)) im.isMain = true;
  });
  return {
    url: url,
    title: pageTitle138,
    text: stripHtml_(html).slice(0, 100000), // v115: 仕様表の発売日が後方でも読む
    images: pageImages138,
    links: extractPageLinks_(html, url) // v131: 告知・一覧から商品ページへ辿る
  };
}

/**
* 商品ページを特定する（goods-log100）。
* 既存の商品ページURLが特定できればそれを使い、無ければ経路を回転しながら
* 検索する。1回の工程では第一手のクエリを全エンジンで試し、検索結果の
* 見出し・要約で止めず商品ページ本文まで開いて特定する。
* 一つの経路で出なかったことは「無い」と扱わず、次回は次の経路から続ける。
* @return {{page:Object|null, nextRoute:number}}
*/
/** v115: 特定済みページが不足項目をすべて埋められそうか。 */
function pageCanFillMissing_(goods, page) {
  if (!page) return false;
  // v185: 主画像候補の判定を pickImageFromPage_ とそろえる。前は
  // ここだけ imageCandidateOk_（主画像印・題名一致が必須）で見て、
  // 題名なし・主画像印なしの先頭画像しか無い特定済みページを
  // 「埋められない」と捨てていた。特定済みページの先頭側の非関連
  // 画像は、別判別語が無ければ主画像候補として数える（採用は
  // 従来どおり作品名明記・絵そのものの確認・見比べを通す）。
  // v186: 埋められるかも主画像1枚だけで判定する（後ろの画像で
  // 埋められるとみなして、主画像でない絵へ進む形にしない）。
  if (imageNeedsWork_(goods)) {
    var mainFill186 = mainImageCandidate186_(goods, page);
    if (!mainFill186 ||
        imageCandidateDecision_(goods, page, mainFill186) === 'skip') {
      return false;
    }
  }
  var missing = missingInfoFields_(goods);
  if (missing.indexOf('saleStartAt') >= 0 &&
      !deterministicSaleStart_(page.text)) return false;
  if (missing.indexOf('price') >= 0 && !deterministicPrice_(page.text)) return false;
  return true;
}


/** v135: 購入店の店内検索を直接開くURL。検索エンジンが取得を弾く間も
 * 商品ページへ届く経路にする。開いた一覧からは既存のリンク辿りで
 * 商品ページへ進み、特定判定を通らなければ採用しない。 */
function shopSearchUrls135_(goods) {
  var shop = normalizeText_(goods && goods.shop);
  var variants = productNameVariants_(goods).slice(0, 2);
  var short136 = shortProductQuery136_(goods);
  // v138: 短い言い方を先に開く。正式名そのままの店内検索で
  // 読み取り枠を使い切って商品ページまで届かない形を止める。
  if (short136 && variants.indexOf(short136) < 0) variants.unshift(short136);
  var urls = [];
  variants.forEach(function (variant) {
    var q = encodeURIComponent(variant);
    if (/アニメイト/.test(shop)) {
      urls.push('https://www.animate-onlineshop.jp/products/list.php?mode=search&smt=' + q);
    } else if (/メロンブックス/.test(shop)) {
      urls.push('https://www.melonbooks.co.jp/search/search.php?mode=search&text_type=all&name=' + q);
    } else if (/AMNIBUS/i.test(shop)) {
      urls.push('https://amnibus.com/products/list?keyword=' + q);
      // v156: /search?keyword= は実物で404だった。存在しない店内検索を
      // 毎回開いて読み取り枠と失敗ホスト記録を消費しない。
    }
  });
  return urls.filter(function (url, i) { return urls.indexOf(url) === i; }).slice(0, 4);
}

/** v143: 商品詳細URLかどうか。店内検索・一覧が403でも、既知の
 * 商品詳細ページ自体は開き直す（失敗ホストで詳細まで塞がない）。 */
function isProductDetailUrl143_(url) {
  var u = String(url || '').toLowerCase();
  if (isListPage140_(u) || isGenericStorePage139_(u)) return false;
  return /\/(pd|detail|item|products?\/detail)\//.test(u) ||
    /[?&](product_id|item_id)=\d+/.test(u) ||
    /(?:dsg|isbn)[-\/=]?(?:\d{2}[-\/=])?97[89]\d{10}/.test(u);
}
/** v143: 既知の商品ページURLの形違い（www有無・末尾スラッシュ）。
 * 店が403を返す形でも、同じ商品ページの別表記で届く場合がある。
 * 辿った先は従来どおり特定判定を通らなければ採用しない。 */
function detailUrlVariants143_(url) {
  var u = normalizeText_(url);
  if (!u || !isProductDetailUrl143_(u)) return [];
  var out = [];
  function add(v) { if (v && v !== u && out.indexOf(v) < 0) out.push(v); }
  if (/^https:\/\/www\./i.test(u)) add(u.replace(/^https:\/\/www\./i, 'https://'));
  else add(u.replace(/^https:\/\//i, 'https://www.'));
  if (/\/$/.test(u)) add(u.replace(/\/$/, ''));
  else if (!/[?#]/.test(u)) add(u + '/');
  return out.slice(0, 3);
}
/** v157: 検索結果の題名・要約だけで商品ページと特定できる候補か。
 * 店が403等で本文を読めなくても、購入店の商品詳細URLで題名が
 * 特定判定を通るものは候補として保持し、別経路（urlContext）へ渡す。
 * 前は本文取得失敗で候補ごと捨て、検索できても「商品ページ未特定」
 * のまま同じ検索を繰り返していた。採用自体は従来どおり絵の確認を通す。 */
function searchResultCandidate157_(goods, result) {
  if (!goods || !result || !isProductDetailUrl143_(result.url)) return null;
  if (isSnsUrl_(result.url)) return null;
  var shopDom = shopDomainFor_(goods.shop);
  var shopPage = !!(shopDom &&
    urlHost_(result.url).indexOf(shopDom) >= 0);
  if (!shopPage && !isKnownProductHost_(result.url)) return null;
  var stub = { url: result.url, title: normalizeText_(result.title),
    text: normalizeText_(result.title) + ' ' +
      normalizeText_(result.snippet), images: [], links: [] };
  if (!isIdentifiedProductPage_(goods, stub)) return null;
  // v161: 題名に形（メンズ等）が無く要約にだけある別商品を候補に
  // しない。題名＋要約を共通判定1回で見る。
  if (otherProductVerdict193_(goods,
      { title: stub.title, body: stub.text }).foreign) return null;
  return stub;
}
/** v165: 読めたのに別商品と確定したページの記憶。
 * 前は、別作品の商品ページ（題名・価格が同じ汎用題名等）を毎回
 * 候補として保持し、商品リンクにも残したまま同じ検索・同じ候補を
 * 繰り返していた。候補があること自体を進捗とみなす形が根本で、
 * 正しい商品ページへ永遠に進まなかった。
 * 読めて別商品と確定したページだけを覚えて二度と候補・既知ページに
 * せず、商品リンクに残っていれば外す。読めなかった候補（403等）は
 * 正しいページの可能性があるため覚えず、別経路へ渡す。 */
function rejectedPageUrls165_(goods) {
  var entry = provenanceEntry_(goods, 'sourceUrl') || {};
  return Array.isArray(entry.rejectedPageUrls165)
    ? entry.rejectedPageUrls165 : [];
}
function isRejectedPage165_(goods, url) {
  var u = normalizeText_(url).replace(/\/$/, '');
  return rejectedPageUrls165_(goods).some(function (x) {
    return normalizeText_(x).replace(/\/$/, '') === u;
  });
}
function rememberRejectedPage165_(goods, url, reason) {
  var u = normalizeText_(url);
  if (!goods || !u || isRejectedPage165_(goods, u)) return false;
  goods.provenance = goods.provenance || {};
  var entry = Object.assign({}, provenanceEntry_(goods, 'sourceUrl') || {});
  entry.rejectedPageUrls165 =
    rejectedPageUrls165_(goods).concat([u]).slice(-50);
  goods.provenance.sourceUrl = entry;
  goods._rejectedPage165Changed = true;
  Logger.log('別商品ページを候補から外す: ' + goods.name + ' 理由=' +
    reason + ' ' + u);
  return true;
}
/** v160: 直接経路で開けたのに特定できなかった理由をログ用に返す。
 * 理由が見えないまま同じ候補を毎回開く形を止め、次に直す場所を
 * ログだけで判別できるようにする。判定自体は変えない。 */
function identifyFailReason160_(goods, page) {
  if (!page) return '取得不可';
  if (!page.title) return '題名なし';
  var verdictFail193 = otherProductVerdict193_(goods,
    { title: page.title, body: page.text });
  if (verdictFail193.variant) return '形違い';
  if (isGenericStorePage139_(page.url)) return '一覧・汎用ページ';
  if (verdictFail193.foreignLabel) return '別判別語';
  if (productTypeConflict_(goods.name, page.title + ' ' + (page.url || '')) ||
      productTypeMismatch_(goods.name, page.title)) return '種別違い';
  var work160 = normalizeText_(goods.work);
  if (work160 && !/^(合同誌|創作)$/.test(work160)) {
    // v175: 別作品明記は、本文の最初の『X』よりが別作品で題名に
    // 作品名・判別部分が無い場合。メニュー等に素の作品名が出ていても
    // 別作品明記を取り消さない（前は6000字以内に作品名があれば
    // 別作品明記にならず、別作品ページを覚えずに繰り返していた）。
    var ev160 = { ok: verdictFail193.workOk,
      foreign: verdictFail193.foreignWork };
    if (ev160.foreign) return '別作品明記';
    if (!ev160.ok) return '作品名が題名・本文冒頭に無い';
  }
  return '名前・価格・識別子の照合不足';
}
function resolveProductPageWithRoute_(goods, routeIndex, skipOwnPage, excludeUrls) {
  var route = Math.max(0, Number(routeIndex) || 0);
  var fallbackPage = null;
  var candidatePage157 = null; // v157: 本文を読めなかった特定候補
  var excluded = {};
  (excludeUrls || []).forEach(function (url) {
    excluded[normalizeText_(url)] = true;
  });
  var reads = 0;
  var searchFetched144 = 0;
  // v166: 画像が残る1件は小さな工程にする。前は1件で検索5経路・
  // ページ12枚まで読み、全体予算を使い切って後ろの対象（社美胡等）が
  // 開始に入らなかった。続きは次回に経路を回して行う。
  var readCap166 = imageNeedsWork_(goods) ? 6 : MAX_PRODUCT_PAGE_READS_PER_STAGE;
  var searchRouteCap166 = imageNeedsWork_(goods) ? 2 : MAX_SEARCH_ROUTES_PER_STAGE;
  var seenUrls = {};
  Object.keys(excluded).forEach(function (url) { seenUrls[url] = true; });
  // v131: 検索結果の告知・一覧ページから、購入店・商品ページへ
  // 最大2段辿る。辿った先も特定判定を通らなければ採用しない。
  var linkQueue = [];
  function enqueueLinks_(page, depth) {
    if (!page || depth >= 2) return;
    promisingPageLinks_(goods, page).forEach(function (link) {
      if (!seenUrls[link.url] && !isRejectedPage165_(goods, link.url)) {
        linkQueue.push({ url: link.url, depth: depth + 1 });
      }
    });
  }
  function tryUrl_(url, depth) {
    if (!url || seenUrls[url] ||
        (fetchBudgetExhausted_() && !hasPrefetched181_(url))) return null;
    // v137: 後回し中のホストは開いていないので、読み取り枠も経路も
    // 消費しない。別ホストの候補へ枠を残す。
    if (fetchHostBlocked_(url) && !hasPrefetched181_(url) &&
        !detailBypassesBlock147_(url) &&
        !(FETCH_RUN_STATE && FETCH_RUN_STATE.knownDetailUrls167 &&
          FETCH_RUN_STATE.knownDetailUrls167[normalizeText_(url)])) return null;
    // v141: この実行で403/404だった店ホストを何度も開いて読み取り枠を
    // 使い切らない。検索エンジン以外の失敗ホストは別経路へ回す。
    // v143: 店内検索・一覧の403で、同じ店の既知商品詳細まで塞がない。
    // 失敗ホストで止めるのは一覧・検索・汎用ページだけ。詳細は形違いも含め開く。
    if (FETCH_RUN_STATE && FETCH_RUN_STATE.failedHosts &&
        FETCH_RUN_STATE.failedHosts[hostFromUrl_(url)] &&
        !hasPrefetched181_(url) &&
        !isSearchEngineHost_(hostFromUrl_(url)) &&
        !isProductDetailUrl143_(url)) return null;
    // v194: 同じ店の別ページが403でも、この商品詳細は開く。前は
    // ホスト全体で塞ぎ、既知の正しい詳細ページまで開けなかった。
    // 同じURLの再開は seenUrls と応答保持で防ぐ。
    seenUrls[url] = true;
    reads++;
    var page = readProductPage_(url);
    if (!page) return null;
    if (!isIdentifiedProductPage_(goods, page) &&
        isProductDetailUrl143_(url)) {
      var failReason165 = identifyFailReason160_(goods, page);
      Logger.log('直接経路未確定: ' + goods.name + ' 理由=' +
        failReason165 + ' 題名=' + page.title + ' ' + url);
      // v165: 読めて別商品と確定したページは覚えて繰り返さない。
      if (/^(別作品明記|形違い|別判別語|種別違い)$/.test(failReason165)) {
        rememberRejectedPage165_(goods, url, failReason165);
      }
    }
    if (isIdentifiedProductPage_(goods, page)) {
      if (pageCanFillMissing_(goods, page)) return page;
      if (!fallbackPage) fallbackPage = page;
    } else if (isIdentifiedProductPage_(goods, page, true) &&
        !fallbackPage) {
      // v179: 作品名明記が無いだけのページは見比べ候補として返す。
      // 特定済みページが後で見つかればそちらを優先する形は変えない。
      fallbackPage = page;
    }
    enqueueLinks_(page, depth);
    return null;
  }
  // v143: 第一手は検索エンジン・Geminiに頼らない直接経路。
  // 既知の商品ページ→そこから辿れる商品ページ→URL形違い→店内検索
  // の順に開き、検索エンジンは最後にする。店内検索の403が
  // 既知ページから辿れる先を塞がない形にする。
  function drainLinks143_() {
    // v181: 辿れる先も順番に開かず同時に開く。
    prefetchUrls181_(linkQueue.map(function (x181) { return x181.url; }));
    while (linkQueue.length && reads < readCap166) {
      if (budgetBlocks182_(linkQueue[0].url)) break;
      var next143 = linkQueue.shift();
      var hit143 = tryUrl_(next143.url, next143.depth);
      if (hit143) return hit143;
    }
    return null;
  }
  // v148: 商品リンクが一覧・未設定でも、出典記録に残った商品詳細URLは
  // 既知ページとして検索・Geminiより先に直接試す（特定商品の固定ではない）。
  var knownUrls148 = [];
  [goods.sourceUrl,
   // v201: 完了済み画像の出典ページだけ既知ページとして信頼する。
   // やり直し（redo）対象の誤画像・劣化画像の出典は優先再訪しない。
   imageComplete200_(goods)
     ? (provenanceEntry_(goods, 'imageUrl') || {}).origin : '',
   (provenanceEntry_(goods, 'sourceUrl') || {}).origin].forEach(function (u) {
    u = normalizeText_(u);
    if (u && !excluded[u] && !isSnsUrl_(u) &&
        !isRejectedPage165_(goods, u) && knownUrls148.indexOf(u) < 0 &&
        (u === normalizeText_(goods.sourceUrl) || isProductDetailUrl143_(u))) {
      knownUrls148.push(u);
    }
  });
  // v181: 既知ページ・形違いURL・店内検索を同時に開く。
  // 店内検索が後段で枠切れになる形をなくす。
  prefetchUrls181_(knownUrls148.concat(
    detailUrlVariants143_(normalizeText_(goods.sourceUrl)).slice(0, 1),
    knownUrls148.length ? [] : shopSearchUrls135_(goods).slice(0, 1)));
  for (var ki148 = 0; ki148 < knownUrls148.length && !skipOwnPage; ki148++) {
    Logger.log('直接経路: ' + goods.name + ' ' + knownUrls148[ki148]);
    var knownHit148 = tryUrl_(knownUrls148[ki148], 0);
    if (knownHit148) return { page: knownHit148, nextRoute: route, reads157: reads, searchFetched: searchFetched144 || 0 };
    var knownLinkHit148 = drainLinks143_();
    if (knownLinkHit148) return { page: knownLinkHit148, nextRoute: route, reads157: reads, searchFetched: searchFetched144 || 0 };
    // v150: 特定できても不足を埋められないページで止まらない。
    // 店内検索・検索エンジンで別の商品ページを探し続ける。
    if (fallbackPage && pageCanFillMissing_(goods, fallbackPage)) {
      return { page: fallbackPage, nextRoute: route, reads157: reads, searchFetched: searchFetched144 || 0 };
    }
  }
  if (!skipOwnPage && normalizeText_(goods.sourceUrl) &&
      !excluded[normalizeText_(goods.sourceUrl)] &&
      !isSnsUrl_(goods.sourceUrl)) {
    var ownLinkHit143 = drainLinks143_();
    if (ownLinkHit143) return { page: ownLinkHit143, nextRoute: route, reads157: reads, searchFetched: searchFetched144 || 0 };
    var variants143 = detailUrlVariants143_(normalizeText_(goods.sourceUrl));
    for (var vi143 = 0; vi143 < variants143.length; vi143++) {
      if (budgetBlocks182_(variants143[vi143]) ||
          reads >= readCap166) break;
      var variantHit143 = tryUrl_(variants143[vi143], 0);
      if (variantHit143) return { page: variantHit143, nextRoute: route, reads157: reads, searchFetched: searchFetched144 || 0 };
      var variantLinkHit143 = drainLinks143_();
      if (variantLinkHit143) {
        return { page: variantLinkHit143, nextRoute: route, reads157: reads, searchFetched: searchFetched144 || 0 };
      }
    }
    if (fallbackPage && pageCanFillMissing_(goods, fallbackPage)) {
      // v144: 既知ページが特定できているのに、店内検索・検索エンジンを
      // 先に回して429・予算で終わり、そのページ自体を試さない形を止める。
      // 特定済みページを先に試し、入らなければ次回に除外して別ページへ。
      return { page: fallbackPage, nextRoute: route, reads157: reads, searchFetched: searchFetched144 || 0 };
    }
  }
  // v135: まず購入店の店内検索を直接開く（検索エンジン経由だけに頼らない）
  var shopUrls = shopSearchUrls135_(goods);
  for (var si = 0; si < shopUrls.length; si++) {
    if (budgetBlocks182_(shopUrls[si]) || reads >= readCap166) break;
    var shopHit = tryUrl_(shopUrls[si], 0);
    if (shopHit) return { page: shopHit, nextRoute: route, reads157: reads, searchFetched: searchFetched144 || 0 };
    var shopLinkHit143 = drainLinks143_();
    if (shopLinkHit143) return { page: shopLinkHit143, nextRoute: route, reads157: reads, searchFetched: searchFetched144 || 0 };
    if (fallbackPage && pageCanFillMissing_(goods, fallbackPage)) break;
  }
  // v150: 埋められない特定ページがあっても検索エンジンまで進む。
  if (fallbackPage && pageCanFillMissing_(goods, fallbackPage)) {
    return { page: fallbackPage, nextRoute: route, reads157: reads, searchFetched: searchFetched144 || 0 };
  }
  var routeStart137 = route;
  var blockedSkips137 = 0;
  for (var tried = 0; tried < searchRouteCap166; ) {
    var plan137 = searchRoutePlan_(goods, route);
    if (plan137 && budgetBlocks182_(plan137.url) &&
        globalFetchBudgetExhausted158_()) break;
    if (plan137 && fetchHostBlocked_(plan137.url) &&
        !hasPrefetched181_(plan137.url)) {
      // v137: 後回し中のエンジンは試したことにしない。同じ検索語を
      // 別エンジンで試し、全エンジン後回しなら検索語を消費せず次回へ。
      // v167: 飛ばしたエンジンをこの件の「取得後回し」に数えない。
      // 別エンジンで検索できれば後回しではない。
      route++; blockedSkips137++;
      if (blockedSkips137 >= SEARCH_ENGINES.length &&
          tried === 0) { route = routeStart137; break; }
      if (blockedSkips137 > SEARCH_ENGINES.length * 2) break;
      continue;
    }
    tried++;
    var deferredBefore144 = fetchDeferredCount_();
    var results = rankSearchResults_(goods, searchWebRoute_(goods, route));
    if (fetchDeferredCount_() === deferredBefore144) searchFetched144++;
    route++;
    var routeReads = 0;
    // v181: 検索結果の商品ページ候補を同時に開く。
    prefetchUrls181_(results.slice(0, MAX_PRODUCT_PAGE_READS_PER_ROUTE)
      .map(function (r181) { return r181.url; })
      .filter(function (u181) {
        return !seenUrls[u181] && !isRejectedPage165_(goods, u181);
      }));
    for (var i = 0; i < results.length &&
        reads < readCap166 &&
        routeReads < MAX_PRODUCT_PAGE_READS_PER_ROUTE; i++) {
      if (budgetBlocks182_(results[i].url)) break;
      if (seenUrls[results[i].url]) continue;
      if (isRejectedPage165_(goods, results[i].url)) continue;
      routeReads++;
      var cand157 = searchResultCandidate157_(goods, results[i]);
      var hit = tryUrl_(results[i].url, 0);
      if (hit) return { page: hit, nextRoute: route, reads157: reads, searchFetched: searchFetched144 || 0 };
      // v159: 特定候補で検索を打ち切らない。前は最初に当たった候補
      // （形違いの別商品等）で打ち切り、正しい商品ページが同じ検索
      // 結果・次の言い方にあっても届かず、候補保持のまま止まっていた。
      // 候補は保持したまま残りの結果・経路も探し、直接読める
      // 商品ページがあればそちらを優先する。
      if (cand157 && !candidatePage157) candidatePage157 = cand157;
      // 告知・一覧から辿れる先を、次の検索結果より先に開く
      while (linkQueue.length &&
          reads < readCap166) {
        if (budgetBlocks182_(linkQueue[0].url)) break;
        var next = linkQueue.shift();
        var linkHit = tryUrl_(next.url, next.depth);
        if (linkHit) return { page: linkHit, nextRoute: route, reads157: reads, searchFetched: searchFetched144 || 0 };
      }
    }
    // 検索結果が尽きても、辿れる先が残っていれば開く
    while (linkQueue.length && reads < readCap166) {
      if (budgetBlocks182_(linkQueue[0].url)) break;
      var rest = linkQueue.shift();
      var restHit = tryUrl_(rest.url, rest.depth);
      if (restHit) return { page: restHit, nextRoute: route, reads157: reads, searchFetched: searchFetched144 || 0 };
    }
    if (reads >= readCap166) break;
  }
  // v144: 検索が429・後回しで一度も取得できていない場合は経路を進めない。
  // 同じ第一手を次回に試す（後回し中のエンジンは上の判定で飛ばす）。
  if (!searchFetched144 && !fallbackPage) route = routeStart137;
  // v156: 実際に検索できたかどうかを呼び出し側へ返す。後回しだけで
  // 一度も検索できていない場合と、検索できたが特定できなかった場合で
  // 次回経路の進め方を分けるため。
  return { page: fallbackPage, candidatePage157: candidatePage157,
    nextRoute: route, reads157: reads,
    searchFetched: searchFetched144, searchTried: tried };
}


/** ページ本文から価格候補を決定的に拾う。曖昧なら null（入れない）。 */
function deterministicPrice_(pageText) {
  var text = normalizeText_(pageText);
  var amounts = {};
  var re = /(?:価格|税込|本体|販売価格|定価)[^0-9]{0,12}([0-9][0-9,]*)\s*円/g;
  var m;
  while ((m = re.exec(text)) !== null) {
    var amount = Number(m[1].replace(/,/g, ''));
    if (amount >= 50 && amount <= 1000000) {
      amounts[amount] = (amounts[amount] || 0) + 1;
    }
  }
  var keys = Object.keys(amounts);
  if (!keys.length) return null;
  keys.sort(function (a, b) { return amounts[b] - amounts[a]; });
  // 最頻値が単独でなければ曖昧として入れない（別商品・中古価格の混入防止）
  if (keys.length > 1 && amounts[keys[0]] === amounts[keys[1]]) return null;
  return Number(keys[0]);
}

/** ページ本文から販売開始を決定的に拾う。根拠文面ごと返す。 */
function deterministicSaleStart_(pageText) {
  var text = normalizeText_(pageText);
  var keywordRe = /(販売開始|予約開始|受注開始|予約受付開始|発売日|発売予定日|発売開始|リリース日|受注期間|販売期間|予約期間)/g;
  var m;
  while ((m = keywordRe.exec(text)) !== null) {
    var windowText = text.slice(m.index, m.index + 160);
    var dates = evidenceDates_(windowText, new Date().getFullYear());
    if (!dates.length) continue;
    // v116: 窓内の日付を順に試す。最初の日付が締切・期間末でも、
    // 後ろの発売日で止まらない。結び付き判定が意味を決める。
    for (var di = 0; di < dates.length; di++) {
      var first = dates[di];
      var candidate = first.hour !== null
        ? jstDateTime_(first.year, first.month, first.day, first.hour, first.minute || 0)
        : jstDateOnly_(first.year, first.month, first.day);
      var binding = dateBinding_(text, candidate, 'sale');
      if (binding) {
        return { saleStartAt: candidate, evidence: binding.segment };
      }
    }
  }
  return null;
}

/**
* 特定済み商品ページから情報を抽出する。
* 決定的抽出を先にし、足りない項目だけGemini枠が空いていれば補う。
* どちらも admitWrite_ がページ本文の明記で再確認する。
*/
function extractInfoFromPage_(goods, page) {
  var candidate = {
    sourceUrl: page.url,
    identifiers: extractIdentifiers_(page.title + ' ' + page.text)
  };
  var evidence = {
    productPageIdentified: true,
    productPageText: page.text,
    productPageTitle: page.title,
    productPageUrl: page.url,
    origin: page.url,
    saleStartEvidence: ''
  };
  var price = deterministicPrice_(page.text);
  if (price) candidate.price = price;
  // v114: 発売日は予定・配送待ちで埋める（本文の結び付き判定を通す）。
  if (!goods.status || ['planned', 'waiting'].indexOf(goods.status) >= 0) {
    var saleStart = deterministicSaleStart_(page.text);
    if (saleStart) {
      candidate.saleStartAt = saleStart.saleStartAt;
      evidence.saleStartEvidence = saleStart.evidence;
    }
  }

  var missing = missingInfoFields_(goods).filter(function (field) {
      return field !== 'sourceUrl' && !candidate[field];
  });
  // v143: 画像が残っている間はGemini情報抽出で枠・429休止を
  // 消費しない。決定的抽出と直接取得の主画像を先に進める。
  if (missing.length && !imageNeedsWork_(goods) &&
      geminiAvailable_(workerModel_())) {
    try {
      var prompt = [
        '次の商品ページ本文から、明記されている情報だけをJSONで抽出してください。推測しない。',
        '商品名: ' + goods.name,
        'work: 作品名・シリーズ名の明記がある場合だけ。合同誌は「合同誌」、創作は「創作」。',
        'price: この商品の価格（円の整数、税込優先）。送料・合計・中古価格は含めない。',
        'saleStartAt: 販売開始・予約開始・受注開始・発売日の明記がある場合だけ。期間は開始側。締切・終了・期限は入れない。saleStartEvidence には本文の一文をそのまま引用する（要約・言い換え禁止）。引用できない場合はnull。',
        '不明な項目は空文字またはnull。',
        '',
        'ページ題名: ' + page.title,
        '本文:',
        page.text.slice(0, 12000)
      ].join('\n');
      var schema = {
        type: 'OBJECT',
        properties: {
          work: { type: 'STRING' },
          price: { type: 'INTEGER', nullable: true },
          saleStartAt: { type: 'STRING', nullable: true },
          saleStartEvidence: { type: 'STRING' }
        }
      };
      var extracted = geminiJson_(prompt, schema, 1024, 'info-extraction');
      if (!candidate.work && extracted.work) candidate.work = extracted.work;
      if (!candidate.price && extracted.price) candidate.price = extracted.price;
      if (!candidate.saleStartAt && extracted.saleStartAt &&
          (!goods.status || ['planned', 'waiting'].indexOf(goods.status) >= 0)) {
        candidate.saleStartAt = extracted.saleStartAt;
        evidence.saleStartEvidence = extracted.saleStartEvidence || '';
      }
    } catch (e) {
      if (!e || !e.geminiWaitUntil) {
        Logger.log('情報抽出失敗：' + goods.name + ' ' + e);
      }
      // Geminiが使えなくても決定的抽出分は同じ実行で入れる
    }
  }
  return { candidate: candidate, evidence: evidence };
}

/** 画像の実寸をヘッダから読む（PNG/JPEG/GIF/WebP）。読めなければ null。 */
function imageDimensions_(bytes, mime) {
  function u8(i) { return bytes[i] < 0 ? bytes[i] + 256 : bytes[i]; }
  function be16(i) { return u8(i) * 256 + u8(i + 1); }
  function be32(i) {
    return u8(i) * 16777216 + u8(i + 1) * 65536 + u8(i + 2) * 256 + u8(i + 3);
  }
  function le16(i) { return u8(i) + u8(i + 1) * 256; }
  try {
    if (bytes.length > 24 && u8(0) === 0x89 && u8(1) === 0x50) {
      return { width: be32(16), height: be32(20) }; // PNG
    }
    if (bytes.length > 10 && u8(0) === 0x47 && u8(1) === 0x49) {
      return { width: le16(6), height: le16(8) }; // GIF
    }
    if (bytes.length > 30 && u8(0) === 0x52 && u8(8) === 0x57) {
      // WebP VP8X
      var w = u8(24) + u8(25) * 256 + u8(26) * 65536 + 1;
      var h = u8(27) + u8(28) * 256 + u8(29) * 65536 + 1;
      return { width: w, height: h };
    }
    if (bytes.length > 4 && u8(0) === 0xFF && u8(1) === 0xD8) {
      var i = 2; // JPEG: SOFマーカーを探す
      while (i + 9 < bytes.length) {
        if (u8(i) !== 0xFF) { i++; continue; }
        var marker = u8(i + 1);
        if (marker >= 0xC0 && marker <= 0xCF &&
          marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
          return { height: be16(i + 5), width: be16(i + 7) };
        }
        i += 2 + be16(i + 2);
      }
    }
  } catch (e) {}
  return null;
}

function isUsableImageSize_(dimensions, byteLength, trustedMain) {
  if (dimensions && dimensions.width && dimensions.height) {
    if (Math.max(dimensions.width, dimensions.height) >= MIN_IMAGE_MAX_DIMENSION &&
        Math.min(dimensions.width, dimensions.height) >= MIN_IMAGE_MIN_DIMENSION) {
      return true;
    }
    // v117: 特定済み商品ページの主画像・og画像は、書店の小さい表紙
    // サムネイル（200px級）でも受ける。ロゴ・既定画像は別判定で弾く。
    return !!trustedMain &&
      Math.max(dimensions.width, dimensions.height) >= 200 &&
      Math.min(dimensions.width, dimensions.height) >= 120;
  }
  return byteLength >= 15000 || (!!trustedMain && byteLength >= 6000);
}

/**
 * v151: 画像の内容そのものを確認する。
 * 店の画像配信（resize_image.php?image=…等）は、存在しない画像名でも
 * HTTP200で店ロゴ・既定画像を返すことがある（実物確認: アニメイト
 * 社美胡Tシャツの主画像URLはANIMATEロゴGIF 800x800、近江汐莉は正しい
 * JPEG。URL・alt・寸法だけでは区別できず、ロゴが主画像として入る形）。
 * 存在しない画像名で同じ配信口を叩き、返ってきた内容と一致したら
 * ロゴ・既定画像として採用しない。同じURLを繰り返し試さず、別候補・
 * 別経路（直接ファイル・店内検索・検索・Gemini）へ回す。
 */
function imageContentFingerprint151_(bytes, mime) {
  var hash = 5381;
  var n = bytes ? bytes.length : 0;
  for (var i = 0; i < n; i++) {
    var b = bytes[i] < 0 ? bytes[i] + 256 : bytes[i];
    hash = ((hash * 33) ^ b) >>> 0;
  }
  var dims = imageDimensions_(bytes || [], mime || '');
  return [n, mime || '', dims ? dims.width + 'x' + dims.height : '',
    hash.toString(16)].join('|');
}
/** 存在しない画像名に差し替えた探査URL。作れなければ ''。 */
function placeholderProbeUrl151_(url) {
  var u = String(url || '');
  var m = u.match(/([?&](?:image|img|file|filename|src)=)([^&#]+)/i);
  if (m) {
    return u.replace(m[0], m[1] +
      encodeURIComponent('goods-log-nonexistent-151.jpg'));
  }
  if (/resize_image|image[_-]?view|thumbnail/i.test(u) ||
      isGenericImageEndpoint_(u)) {
    return u.replace(/[^/?#]+(\?[^#]*)?$/,
      'goods-log-nonexistent-151.jpg$1');
  }
  return '';
}
/** ロゴ配信の疑いがある配信口か（探査する価値があるか）。 */
var PLACEHOLDER_PROBE_CACHE151_ = {};
/**
 * 画像URLの実物を取得して内容まで確認する。
 * 戻り値 {ok, url, reason, fingerprint}。ロゴ・既定画像（存在しない
 * 画像名と同一内容）・画像でない・小さいものは ok=false。
 * 取得後回し（guardedFetch null）は reason='取得後回し'。
 */
function verifyImageContent151_(imageUrl, pageUrl, trustedMain) {
  var headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ' +
      'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36'
  };
  if (pageUrl) headers.Referer = pageUrl;
  var response;
  try {
    if (FETCH_RUN_STATE) FETCH_RUN_STATE.verifyBypass182 = true;
    response = guardedFetch_(imageUrl, {
      method: 'get', headers: headers,
      muteHttpExceptions: true, followRedirects: true
    });
  } catch (e) {
    return { ok: false, url: imageUrl, reason: '画像取得失敗' };
  } finally {
    if (FETCH_RUN_STATE) FETCH_RUN_STATE.verifyBypass182 = false;
  }
  if (!response) return { ok: false, url: imageUrl, reason: '画像取得後回し' };
  var code = response.getResponseCode();
  if (code < 200 || code >= 300) {
    // v155: 画像配信の429/503は一時的なもの。不採用として覚えず、
    // 後回しとして別候補・次回へ回す（覚えると正しい絵を永久に弾く）。
    if (code === 429 || code === 503) {
      noteFetchDeferred_('http-' + code, hostFromUrl_(imageUrl));
      return { ok: false, url: imageUrl,
        reason: '画像取得後回し(HTTP' + code + ')' };
    }
    return { ok: false, url: imageUrl, reason: '画像HTTP' + code };
  }
  var blob = response.getBlob();
  var mime = blob.getContentType() || '';
  if (mime.indexOf('image/') !== 0) {
    return { ok: false, url: imageUrl, reason: '画像でない:' + mime };
  }
  var bytes = blob.getBytes();
  var dims = imageDimensions_(bytes, mime);
  if (!isUsableImageSize_(dims, bytes.length, trustedMain)) {
    return { ok: false, url: imageUrl, reason: '画像が小さい:' +
      (dims ? dims.width + 'x' + dims.height : '寸法不明') + '/' +
      bytes.length + 'B' };
  }
  var fingerprint = imageContentFingerprint151_(bytes, mime);
  var probeUrl = placeholderProbeUrl151_(imageUrl);
  if (probeUrl && probeUrl !== imageUrl) {
    var probeKey = probeUrl.replace(/goods-log-nonexistent-151/g, '*');
    if (!(probeKey in PLACEHOLDER_PROBE_CACHE151_)) {
      // v155: 探査が結論を出せない場合（後回し・429・5xx・例外）は
      // 「ロゴでない」とみなさない。前は探査失敗を空の指紋として
      // キャッシュし、ロゴがそのまま通っていた。結論が出た場合だけ
      // キャッシュする。存在しない画像が404/画像でないなら、
      // この配信口はロゴを返さないので候補は実物として通す。
      var probeState155 = 'inconclusive';
      try {
        if (FETCH_RUN_STATE) FETCH_RUN_STATE.verifyBypass182 = true;
        var probeRes = guardedFetch_(probeUrl, {
          method: 'get', headers: headers,
          muteHttpExceptions: true, followRedirects: true
        });
        if (probeRes) {
          var probeCode155 = probeRes.getResponseCode();
          if (probeCode155 >= 200 && probeCode155 < 300) {
            var probeBlob = probeRes.getBlob();
            if ((probeBlob.getContentType() || '').indexOf('image/') === 0) {
              probeState155 = imageContentFingerprint151_(
                probeBlob.getBytes(), probeBlob.getContentType());
            } else {
              probeState155 = 'not-image';
            }
          } else if (probeCode155 === 404 || probeCode155 === 410) {
            probeState155 = 'not-found';
          } else if (probeCode155 === 429 || probeCode155 === 503) {
            noteFetchDeferred_('http-' + probeCode155,
              hostFromUrl_(probeUrl));
          }
        }
      } catch (e) {} finally {
        if (FETCH_RUN_STATE) FETCH_RUN_STATE.verifyBypass182 = false;
      }
      if (probeState155 !== 'inconclusive') {
        PLACEHOLDER_PROBE_CACHE151_[probeKey] = probeState155;
      } else {
        return { ok: false, url: imageUrl, fingerprint: fingerprint,
          reason: 'ロゴ確認後回し（探査が結論を出せない）' };
      }
    }
    if (PLACEHOLDER_PROBE_CACHE151_[probeKey] === fingerprint) {
      return { ok: false, url: imageUrl, fingerprint: fingerprint,
        reason: 'ロゴ・既定画像（存在しない画像と同一内容）' };
    }
  }
  return { ok: true, url: imageUrl, fingerprint: fingerprint, reason: '' };
}
/**
 * 同じ商品ページに実在する、同じファイル名の別形URLだけを返す。
 */
function imageUrlVariants151_(imageUrl, pageUrl, pageImages, identifiers) {
  // v155: 別形を推測で作らない。前は直接ファイルの置き場所や
  // JAN_1_末尾数字の組み合わせを組み立てていたが、それは数字・形を
  // 推測した転記と同じで、別画像・ロゴを掴む原因になる。
  // 別形として試してよいのは、同じ商品ページに実在するURLだけ。
  // （実在する別形は候補一覧にも入るため、通常は次の候補で試される）
  var variants = [];
  (pageImages || []).forEach(function (im) {
    var u = normalizeText_(typeof im === 'string' ? im : im && im.imageUrl);
    if (u && u !== imageUrl && variants.indexOf(u) < 0 &&
        imageFileName152_(u) === imageFileName152_(imageUrl)) {
      variants.push(u);
    }
  });
  return variants.slice(0, 8);
}

/**
 * v152: 画像URLは商品ページから正確に取る。
 * 原因: 社美胡Tシャツで画像URL末尾の数字を取り違え
 * （正 ...6103_1_1784804716.jpg／誤 ...6103_1_1784804739.jpg）、
 * 誤ったURLがANIMATEロゴGIFを返した。転記・推測したURLは数字が
 * ずれても形が正しく見えるため、ページHTMLに実在するURLと
 * 一字も違わない場合だけ採用し、採用時はページ側の正確なURLを使う。
 */
function imageFileName152_(url) {
  var u = String(url || '');
  var m = u.match(/[?&](?:image|img|file|filename|src)=([^&#]+)/i);
  var name = m ? decodeURIComponent(m[1]) : u.split(/[?#]/)[0];
  return name.replace(/^.*\//, '');
}
function exactImageUrlFromPage152_(pageImages, claimedUrl) {
  var claimed = normalizeText_(claimedUrl);
  if (!claimed) return '';
  var list = (pageImages || []).map(function (im) {
    return normalizeText_(typeof im === 'string' ? im : im && im.imageUrl);
  }).filter(Boolean);
  if (list.indexOf(claimed) >= 0) return claimed;
  var name = imageFileName152_(claimed);
  if (!name) return '';
  for (var i = 0; i < list.length; i++) {
    if (imageFileName152_(list[i]) === name) return list[i];
  }
  return '';
}
/**
 * v152: ロゴ・取得失敗で不採用にした画像URLを覚え、同じURLを
 * 繰り返し試さない。出典記録に残し、フロントも落とさない。
 * 取得後回し（429等、一時的なもの）は覚えない。
 */
function rejectedImageUrls152_(goods) {
  var prov = provenanceEntry_(goods, 'imageUrl') || {};
  return Array.isArray(prov.rejectedImageUrls152)
    ? prov.rejectedImageUrls152 : [];
}
function isRejectedImage152_(goods, url) {
  return rejectedImageUrls152_(goods).indexOf(normalizeText_(url)) >= 0;
}
function rememberRejectedImage152_(goods, url, reason) {
  var u = normalizeText_(url);
  // v155: 一時的な失敗（後回し・429・503・取得例外）は覚えない。
  // 覚えるのはロゴ・既定画像・画像でない・小さい・404等の確定した不採用だけ。
  if (!goods || !u ||
      /取得後回し|確認後回し|HTTP429|HTTP503|画像取得失敗/.test(
        String(reason || ''))) return false;
  if (isRejectedImage152_(goods, u)) return false;
  goods.provenance = goods.provenance || {};
  var entry = Object.assign({}, provenanceEntry_(goods, 'imageUrl') || {});
  entry.rejectedImageUrls152 =
    rejectedImageUrls152_(goods).concat([u]).slice(-100);
  goods.provenance.imageUrl = entry;
  goods._rejectedImage152Changed = true;
  return true;
}
/**
 * v152: ページ消滅等で画像が取れない場合の試行間隔。
 * 前は最大30分間隔で無限に試し、待ち中でも最優先で拾い続けたため
 * 他のグッズを starve させ得た。今は試行が重なるほど間隔を伸ばし
 * （最大1日1回）、既にある正しい画像は消さない。
 */
function imageBackoffMinutes152_(attempts) {
  // v165: 試行が重なるほど間隔を伸ばす表（最大1日）が根本だった。
  // 開始は次回時刻の古い順に回転し開始上限もあるため、長く待たせる
  // 理由が無く、失敗した1,2,3が1時間以上先へ送られていた。
  // 失敗しても最大15分で次へ回す（ページ消滅でも同じ。既存画像は消さない）。
  var table = [5, 5, 10, 15];
  var n = Math.max(1, Number(attempts) || 1);
  return table[Math.min(n - 1, table.length - 1)];
}
/**
 * v153: 判別根拠（BOX等の形だけの語）・対象選択（試行回数で除外）・
 * 画像URL別形（直接ファイル→配信口、別形の書込拒否）を直したため、
 * 未完了の経路・試行・不採用記録を一度だけ戻して第一手から探し直す。
 * 完了済み・手入力・既にある正しい画像には触れない。
 */
/**
 * v154: 画像入力の工程を、商品名で検索→特定済み商品ページ→実在する
 * 主画像URLを正確に取る→絵そのものを確かめる→駄目なら取り直す、に
 * そろえ、完了は絵そのものの内容確認がある場合だけにした。未完了の
 * 経路を一度だけ第一手へ戻す。不採用URLの記録は消さない
 * （同じURLを繰り返さない）。完了済み・手入力には触れない。
 */
/**
 * v155: 原因を全部潰したため未完了の経路を一度だけ第一手へ戻す。
 * 不採用URLの記録は消さない。完了済み・手入力には触れない。
 * 長いGemini休止も一度だけ解除する（日次上限なら次で再び止まる）。
 */
/** v156: 経路進捗を捨てない形と403店の別経路を入れたため、未完了の
 * 経路を一度だけ第一手へ戻す。不採用記録は消さない。長いGemini休止も
 * 一度だけ解除する（日次上限なら次で再び止まる）。 */
/** v157: 回転・候補保持を入れたため未完了の経路を一度だけ第一手へ
 * 戻し、次回時刻も即時にして全対象が回転に入る形にする。
 * 不採用記録は消さない。長いGemini休止も一度だけ解除する。 */
/** v159: 形違い候補の保持・候補で検索打ち切り・採用と表示の
 * 食い違いを直したため、未完了の経路を一度だけ第一手へ戻す。
 * 形違い（メンズ等）の候補を商品リンクとして保持している場合は
 * 外して探し直す。画像URL採用済みなのに古い画像データが影に
 * なっている場合は影だけ消す（手入力画像は守る）。
 * 不採用記録は消さない。長いGemini休止も一度だけ解除する。 */

/** v161: variantConflict160_未定義で補完全体が止まっていたのを直し、
 * 保持済みの形違い候補（証拠に自分の形が無い検索候補）を外す。
 * 疑わしい誤画像は期限超過扱いにして開始枠へ入れる。
 * 不採用記録は消さない。長いGemini休止も一度だけ解除する。 */

/** v162: 商品名そのままの検索を第一手にしたため、未完了を一度だけ
 * 第一手へ戻す。完了済み・手入力・不採用記録には触れない。
 * 戻し先は161のバックアップ（goods-log161-backup-before162.zip）。 */
/** v164: 経路は第一手へ戻すが、回転順は潰さない。
 * 前までのリセットは未完了全件のimageNextAtを「今」にそろえ、
 * 試行回数も0に戻していたため、開始順が一覧順の先頭に固定され、
 * 1回の開始枠（予算）で届く先頭数件だけが毎回開始され、後ろの
 * 画像なし・誤画像（ポストカードBOX・Tシャツ等）が開始に入ら
 * なかった。版が上がるたび回転が先頭へ戻る形も同じ。
 * 164では、待っている順（過去のimageNextAt）はそのまま残し、
 * 未来の次回時刻だけ今へ寄せ、試行回数も残す。これで、直近に
 * 試した先頭は待っている後ろより後になり、全件へ順に届く。 */
/** v165: 根本修正（候補保持で止まる形・次回時刻が伸びる形）を
 * 入れたため、未完了の未来の次回時刻を最大15分先へ圧縮する。
 * 待っている順は保つ（比例圧縮）ため、回転順は潰れない。
 * 経路・試行回数・不採用記録・完了済み・手入力には触れない。 */

/** v166: 画像検索で主画像を取る形と1件の工程を小さくする形を入れた。
 * 次回時刻・試行回数・経路は触らない（回転順を潰さない。164の教訓）。
 * 版の記録だけ進める。 */
/** v167: 既知候補を検索より先に開く形と、検索429で別エンジンへ
 * 回す形を入れた。次回時刻・試行回数・経路は触らない
 * （回転順を潰さない）。版の記録だけ進める。 */
/** v168: 画像検索候補0件で終わる形を直した。次回時刻・試行回数・
 * 経路は触らない（回転順を潰さない）。版の記録だけ進める。 */
/** v169: 既知候補が題名なしで未確定になる形を直した。次回時刻・
 * 試行回数・経路は触らない（回転順を潰さない）。版の記録だけ進める。 */
/** v167: 既に特定できている候補ページのURL一覧。
 * 商品リンクと出典記録の商品詳細URLだけ。別商品と確定して覚えた
 * ページ・SNSは含めない。特定商品・URLの固定ではない。 */
/** v170: 画像検索429・別キャラ候補で止まる形を直した。次回時刻・
 * 試行回数・経路は触らない（回転順を潰さない）。版の記録だけ進める。 */
/** v171: 汎用題名の特定済みページ主画像が書込拒否で捨てられる形を直した。
 * 次回時刻・試行回数・経路は触らない（回転順を潰さない）。版の記録だけ進める。 */
/** v172: 特定できた候補ページを次回へ残す。根本は、候補・特定ページが
 * 見つかっても商品リンクが空・一覧の場合しか保持されず、商品リンクに
 * 別商品ページ等が残っていると候補が捨てられていたこと。次回は既知
 * 候補が無い状態から検索し直し、検索429で「商品ページ未特定」のまま
 * 終わっていた。候補は出典記録に残し（手入力の商品リンクは上書き
 * しない）、次回は検索より先にそのページを開く。別商品と確定して
 * 覚えたページ・SNS・一覧・汎用ページは候補にしない。 */
function rememberCandidatePage172_(goods, url, title) {
  var u = normalizeText_(url);
  if (!goods || !u || isSnsUrl_(u) || isListPage140_(u) ||
      isGenericStorePage139_(u) || isRejectedPage165_(goods, u)) {
    return false;
  }
  if (!isProductDetailUrl143_(u) && !isKnownProductHost_(u)) return false;
  var entry = Object.assign({},
    provenanceEntry_(goods, 'sourceUrl') || {});
  if (normalizeText_(entry.candidatePageUrl172) === u) return false;
  entry.candidatePageUrl172 = u.slice(0, 300);
  entry.candidatePageTitle172 = normalizeText_(title).slice(0, 300);
  goods.provenance = goods.provenance || {};
  goods.provenance.sourceUrl = entry;
  goods._candidatePage172Changed = true;
  Logger.log('候補ページを次回へ残す172: ' + goods.name + ' ' + u);
  return true;
}
/** v172: 候補ページを次回へ残し既知候補として先に開く形を入れた。
 * 次回時刻・試行回数・経路は触らない（回転順を潰さない）。 */
/** v173: 完了の根拠を特定済みページ記録・判別部分・識別子に限る形を
 * 入れた。根拠の無い汎用題名の自動画像は未確認に戻り最優先で開始される。
 * 次回時刻・試行回数・経路は触らない（回転順を潰さない）。 */
/** v174: 作品名一致の根拠を採用条件にした。記録の無い既存の絵は
 * 未確認・最優先で置き換え対象になる。次回時刻・試行回数・経路は
 * 触らない（回転順を潰さない）。 */
/** v175: 作品名一致の根拠を題名・画像題名・『作品名』より明記に限る形を
 * 入れた。174の記録だけの既存の絵は未確認・最優先で置き換え対象になる。
 * 次回時刻・試行回数・経路は触らない（回転順を潰さない）。 */
/** v176: 既知候補が読めて別商品・未確定だったら商品名検索へ戻る形と、
 * 一覧から別商品確定ページを辿らない形を入れた。次回時刻・試行回数・
 * 経路は触らない（回転順を潰さない）。 */
/** v177: 文脈不足（題名に作品名が無い等）で不採用URLとして覚えた
 * 正しい主画像が、二度と入らない状態を解く。絵そのものの不採用
 * （ロゴ・同一内容）は次回に内容確認で再び弾かれる。次回時刻・
 * 試行回数・経路は触らない（回転順を潰さない）。 */
/** v178: 見比べる形を入れた。次回時刻・試行回数・経路は触らない。 */
/** v179: 本命も他経路と同じ判定にそろえる。次回時刻・試行回数・経路は触らない。 */
/** v180: 判定が変わったのに、昔の判定で覚えた別商品ページ除外が
 * 永久に残り、今の判定なら通るページまで二度と開かなかった。
 * 除外の記憶を一度解き、今の判定で開き直す。別作品ページは
 * 開いた先で再び除外として覚える。次回時刻・試行回数・経路は触らない。 */
/** v180: 見比べの投票は次回へ残していたが、投票した候補ページを
 * 次回に開き直す経路が無かった。採用には今回の候補が要るため、
 * 検索エンジンが失敗する回が続くと、前に見つけた本命・一致候補が
 * あっても毎回「商品ページ未特定」で終わっていた。本命（作品名明記と
 * 絵の確認を通った投票）か、独立出典2つ以上で一致した投票の
 * 出典ページだけを、次回の最初に開き直す。開いた先の特定判定・
 * 主画像・絵の確認は従来どおりで、投票だけで採用はしない。 */
function consensusCandidateUrls180_(goods) {
  var stored = (provenanceEntry_(goods, 'imageUrl') || {})
    .consensus178 || {};
  var votes = (Array.isArray(stored.votes) ? stored.votes : [])
    .filter(function (v) {
      return v && v.field === 'imageUrl' && v.key && v.pageUrl &&
        isProductDetailUrl143_(v.pageUrl) && !isSnsUrl_(v.pageUrl) &&
        !isRejectedPage165_(goods, v.pageUrl);
    });
  var groups = {};
  votes.forEach(function (v) {
    var g = groups[v.key] || (groups[v.key] = {
      sources: {}, strong: false, urls: [] });
    g.sources[v.sourceKey || v.route || 'unknown'] = true;
    if (v.strong) g.strong = true;
    if (g.urls.indexOf(normalizeText_(v.pageUrl)) < 0) {
      g.urls.push(normalizeText_(v.pageUrl));
    }
  });
  var out = [];
  Object.keys(groups).forEach(function (k) {
    var g = groups[k];
    if (!g.strong && Object.keys(g.sources).length < 2) return;
    g.urls.forEach(function (u) {
      if (!out.some(function (x) {
            return canonicalDetailKey169_(x) ===
              canonicalDetailKey169_(u);
          })) out.push(u);
    });
  });
  return out.slice(0, 3);
}
/** v180: 検索エンジン・画像検索が1件の取得枠を使い切ると、後段の
 * 店内検索（直接経路）まで届かず、毎回同じ順で枠切れになっていた。
 * 検索系は1件の取得枠の半分までで切り上げ、残りを直接経路へ残す。 */
/** v181: 同時並行へ切り替える。次回時刻・試行回数・経路は触らない。 */
/** v181: 1件の第一波で同時に開くURL。既知ページ・店内検索・
 * 商品名検索（回転したエンジン1つ）・画像検索（回転したエンジン
 * 1つ）を順番待ちにせず同じ束で開く。各手順の中でエンジンを
 * 切り替えるのは、失敗したときだけにする。 */
/** v182: 同時並行で開いた応答を枠切れで捨てない形へ切り替える。
 * 次回時刻・試行回数・経路は触らない。 */
/** v183: 違う画像・画像なし（rank0）の開始を保証する形へ切り替える。
 * 次回時刻・試行回数・経路は触らない（回転順は維持しつつ全件開始する）。 */
/** v183: 開始保証の対象。対象選択の順番どおりに、画像なし・誤画像・
 * 疑わしい未確認（rank0）を全件集める。前は1件ずつ深く処理し、
 * 先の件が全体予算（取得120秒・壁時計240秒）を使い切ると後ろの
 * rank0が開始すらされなかった（対象8件で開始5件、違う画像の1件が
 * 未開始）。次回時刻の回転で後ろにいる件ほど開始されなかった。 */
/** v184: 完了済みを対象から外す判定へ切り替える。
 * 次回時刻・試行回数・経路は触らない。 */
/** v185: 完了済みを開始にも入れない形へ切り替える。
 * 次回時刻・試行回数・経路は触らない。 */
/** v186: 主画像確認の形へ切り替える。主画像未確認・誤画像・画像なしは
 * すぐ比べ直せるよう次回時刻だけ今にし、経路・試行回数は触らない。
 * 主画像確認済みの完了画像には触れない。 */
function startGuaranteeTargets183_(goodsList, limit) {
  var out = [];
  var exclude = [];
  // v190: 配分が0なら開始も0。0を既定の16件に戻さない。
  var cap = Math.max(0, Number(limit) || 0);
  while (out.length < cap) {
    var goods = pickEnrichmentTarget_(goodsList, exclude);
    if (!goods) break;
    if (goodsCompletion145_(goods).rank !== 0 &&
        !imageMainCheck186_(goods)) break;
    out.push(goods);
    exclude.push(goods.id);
  }
  return out;
}
/** v183: 1件の第一波URL（既知・見比べ候補ページ＋店内検索＋
 * 商品名検索＋画像検索）。enrichOneGoods_ と同じ組み立て。 */
function firstWaveUrls183_(goods) {
  var known = imageNeedsWork_(goods) ? knownCandidateUrls167_(goods) : [];
  if (imageNeedsWork_(goods)) {
    consensusCandidateUrls180_(goods).forEach(function (u183) {
      if (!known.some(function (x183) {
            return canonicalDetailKey169_(x183) ===
              canonicalDetailKey169_(u183);
          })) known.unshift(u183);
    });
    known = known.slice(0, 2);
  }
  if (!FETCH_RUN_STATE) beginFetchRun_();
  FETCH_RUN_STATE.knownDetailUrls167 =
    FETCH_RUN_STATE.knownDetailUrls167 || {};
  known.forEach(function (u183) {
    FETCH_RUN_STATE.knownDetailUrls167[u183] = true;
  });
  return parallelFirstWaveUrls181_(goods, known);
}
/** v183: 全対象の第一波を、件をまたいで同時に開く。URLは件ごとに
 * 順番に配り（1件目だけ先に全部開かない）、束ごとに fetchAll する。
 * これで全手順が件をまたいでも同時並行になり、後ろの件の検索・
 * 店内検索・画像検索・既知ページが先の件の処理待ちにならない。
 * 開いた応答は保持され、後段の処理が枠切れでも読む（v182）。 */
function prefetchAllFirstWaves183_(targets) {
  var waves = (targets || []).map(function (g183) {
    try { return firstWaveUrls183_(g183); } catch (e183) { return []; }
  });
  var roundRobin = [];
  var maxLen = waves.reduce(function (m183, w183) {
    return Math.max(m183, w183.length);
  }, 0);
  for (var i183 = 0; i183 < maxLen; i183++) {
    waves.forEach(function (w183) {
      if (w183[i183] && roundRobin.indexOf(w183[i183]) < 0) {
        roundRobin.push(w183[i183]);
      }
    });
  }
  var opened = 0;
  for (var c183 = 0; c183 < roundRobin.length; c183 += 16) {
    try {
      opened += prefetchUrls181_(roundRobin.slice(c183, c183 + 16));
    } catch (e183b) {
      Logger.log('同時並行183失敗: ' + e183b);
    }
  }
  return opened;
}
function parallelFirstWaveUrls181_(goods, knownUrls) {
  var urls181 = [];
  (knownUrls || []).forEach(function (u181) { urls181.push(u181); });
  // v188: 既知ページがあるとき店内検索まで同時に開かない。
  // 見比べの別経路は次回に回し、取得回数を主画像確認へ残す。
  if (!urls181.length) {
    shopSearchUrls135_(goods).slice(0, 1).forEach(function (u181) {
      urls181.push(u181);
    });
  }
  var query181 = normalizeText_(goods && goods.name);
  if (query181) {
    var engineStart181 = Math.abs(Number(goods.imageRoute || 0)) %
      SEARCH_ENGINES.length;
    for (var ei181 = 0; ei181 < SEARCH_ENGINES.length; ei181++) {
      var engine181 = SEARCH_ENGINES[
        (engineStart181 + ei181) % SEARCH_ENGINES.length];
      var searchUrl181 = engine181.url(encodeURIComponent(query181));
      if (!fetchHostBlocked_(searchUrl181)) {
        urls181.push(searchUrl181);
        break;
      }
    }
    var imageQueries181 = imageSearchQueries168_(goods);
    if (imageQueries181.length) {
      var imageEngines181 = imageSearchEngines170_();
      var imageStart181 = Math.abs(Number(goods.imageAttempts || 0) +
        Number(goods.imageRoute || 0)) % imageEngines181.length;
      for (var ii181 = 0; ii181 < imageEngines181.length; ii181++) {
        var imageEngine181 = imageEngines181[
          (imageStart181 + ii181) % imageEngines181.length];
        var imageUrl181 = imageEngine181.url(imageQueries181[0]);
        if (!fetchHostBlocked_(imageUrl181)) {
          urls181.push(imageUrl181);
          break;
        }
      }
    }
  }
  return urls181.filter(function (u181, i181) {
    return u181 && urls181.indexOf(u181) === i181;
  });
}
function knownCandidateUrls167_(goods) {
  var out = [];
  // v201: 完了済み画像の出典ページだけを既知候補として信頼する。
  // やり直し（redo）対象の誤画像・劣化画像の出典は既知候補に混ぜない。
  var imageOrigin175 = goods && imageComplete200_(goods)
    ? (provenanceEntry_(goods, 'imageUrl') || {}).origin : '';
  [(provenanceEntry_(goods, 'sourceUrl') || {}).candidatePageUrl172,
   goods && goods.sourceUrl,
   imageOrigin175,
   (provenanceEntry_(goods, 'sourceUrl') || {}).origin].forEach(function (u) {
    u = normalizeText_(u);
    if (u && !isSnsUrl_(u) && !isRejectedPage165_(goods, u) &&
        out.indexOf(u) < 0 &&
        (u === normalizeText_(goods.sourceUrl) ||
         isProductDetailUrl143_(u) ||
         (u === normalizeText_((provenanceEntry_(goods, 'sourceUrl') || {})
            .candidatePageUrl172) && isKnownProductHost_(u)))) out.push(u);
  });
  return out.slice(0, 3);
}
/**
 * 画像候補の扱い（v102）。'upgrade' 同じ画像の裏付けが取れた、
 * 'replace' 既存画像を置き換える、'skip' この候補では決めない。
 * - 同じ画像でも、題名・識別子・購入店／公式ページ由来のどれも無い
 *   弱い結び付きでは検証済みにしない（誤画像の居座り防止）。
 * - 購入店・公式ページ由来など中程度の結び付きがある既存画像は、
 *   よほど強い候補でない限り置き換えない（正しい表紙の巻き戻し防止）。
 * - 結び付きの弱い未確認画像は、特定済みページの主画像で置き換える。
 */
function imageCandidateDecision_(goods, page, candidate) {
  if (!goods || !page || !candidate || !candidate.imageUrl) return 'skip';
  var status = imageStatusOf_(goods);
  // v201: 完了済み（done）は絶対に置き換えも格上げもしない。
  if (status === 'done') return 'skip';
  var label = normalizeText_(candidate.label || candidate.alt ||
    candidate.title || '');
  var strength = imageBindingStrength_(goods, candidate.imageUrl, label,
    page.url, false);
  var sameAsExisting = normalizeText_(goods.imageUrl) ===
    normalizeText_(candidate.imageUrl);
  if (sameAsExisting) {
    // v201: やり直し（redo）対象で現在の誤画像・劣化画像と同じURLが来ても、
    // 絶対に 'upgrade' で完了扱いへ格上げしない。必ず別画像を探す。
    return 'skip';
  }
  return (candidate.isMain || candidate.isOg || strength >= 2)
    ? 'replace' : 'skip';
}

/**
* 特定済みページの主画像から、号・巻・作品が合う画像を1つ入れる（v101/v102）。
* 関連商品・おすすめ・別商品カルーセルの画像は採用しない。既存画像が
* 主画像と確認できない場合は、置き換え候補が確認できたときだけ置き換え、
* 同じ画像の裏付けが取れれば出典記録を付けて保持する。弱い裏付けの
* 同じ画像は検証済みにせず、表示したまま探し直しの対象に残す。
*/
/** v159: 採用候補の絵が、既存の誤画像・未確認画像と同一内容か。
 * URLが変わっても絵が同じなら画面は変わらない。「採用したのに
 * 画面は赤い絵のまま」は、採用と表示の食い違いとしてここで弾き、
 * そのURLを覚えて次の候補・別経路へ回す。 */
function samePictureAsExisting159_(goods, candidateUrl, fingerprint) {
  if (!goods || !fingerprint) return false;
  if (imageComplete200_(goods)) return false;
  var prov = provenanceEntry_(goods, 'imageUrl') || {};
  var fp = String(fingerprint);
  if (prov.redoRejectedFingerprint &&
      String(prov.redoRejectedFingerprint) === fp) return true;
  if (normalizeText_(goods.imageUrl) === normalizeText_(candidateUrl)) {
    return imageStatusOf_(goods) === 'redo';
  }
  return !!prov.imageFingerprint && String(prov.imageFingerprint) === fp;
}
function pickImageFromPage_(goods, page, vote179) {
  page._imageReject138 = [];
  // v111: 呼び出し側が特定済みとしたページでも、種別・巻・号・価格・
  // 識別子まで照合し直す。og:image単独では採用しない。
  // v179: 見比べの候補として集める場合は、作品名明記の不在だけでは
  // 落とさない。別作品明記・別判別語・種別違い等は候補にもしない。
  if (!isIdentifiedProductPage_(goods, page, vote179)) return null;
  var strict179 = isIdentifiedProductPage_(goods, page);
  // v186: 候補は主画像1枚だけ。主画像が落ちても次の画像へ進まない。
  var main186 = mainImageCandidate186_(goods, page);
  var candidates = main186 ? [main186] : [];
  if (!main186 && page.images && page.images.length) {
    page._imageReject138.push('主画像と確認できず:' +
      String(page.images[0].imageUrl || '').slice(0, 80));
  }
  for (var i = 0; i < Math.min(candidates.length, 20); i++) {
    var candidate = candidates[i];
    if (isRejectedImage152_(goods, candidate.imageUrl)) {
      page._imageReject138.push('不採用済みURL:' +
        candidate.imageUrl.slice(0, 80)); continue;
    }
    if (imageCandidateDecision_(goods, page, candidate) === 'skip') {
      page._imageReject138.push('判定skip:' + candidate.imageUrl.slice(0, 80)); continue;
    }
    var label = normalizeText_(candidate.label || candidate.alt ||
      candidate.title || '');
    var evidence = {
      productPageIdentified: true,
      productPageText: page.text,
      productPageTitle: page.title,
      productPageUrl: page.url,
      productPageImages: page.images.map(function (image) {
        return image.imageUrl;
      }),
      origin: page.url,
      imageTitle: page.title,
      imageAlt: candidate.alt || '',
      imageLabel: label,
      imageIsMain: true,
      imageMainKind197: candidate.kind186 || (candidate.isOg ? 'og' : 'main'),
      imageRelated: false,
      imageReplaceUnverified: !imageComplete200_(goods),
      imageMainRestore186: imageStatusOf_(goods) === 'redo',
      identifierMatched: identifiersFromGoods_(goods).some(function (id) {
        return (page.title + ' ' + page.text).replace(/-/g, '')
          .indexOf(id) >= 0;
      }),
      consensusVote179: vote179 === true
    };
    var decision = admitWrite_(goods, { imageUrl: candidate.imageUrl },
      'image', evidence);
    var sameAsExisting = normalizeText_(goods.imageUrl) ===
      normalizeText_(candidate.imageUrl);
    if (!decision.changed.length && !sameAsExisting) {
      page._imageReject138.push('書込拒否:' +
        JSON.stringify(decision.rejected || {}).slice(0, 160)); continue;
    }
    if (!decision.fields.imageUrl && !sameAsExisting) continue;
    // v151: 実物の内容まで確認する。ロゴ・既定画像（存在しない画像名と
    // 同一内容）は採用せず、同じ候補の別形（直接ファイル）を試し、それでも
    // 駄目なら次の候補・別経路へ回す。同じURLは繰り返し試さない。
    var verified151 = verifyImageContent151_(candidate.imageUrl, page.url,
      candidate.isMain || candidate.isOg);
    if (!verified151.ok) {
      rememberRejectedImage152_(goods, candidate.imageUrl,
        verified151.reason);
      page._imageReject138.push(verified151.reason + ':' +
        candidate.imageUrl.slice(0, 80));
      var variantOk151 = null;
      var variants151 = imageUrlVariants151_(candidate.imageUrl, page.url,
        page.images, identifiersFromGoods_(goods).concat(
          extractIdentifiers_(page.title + ' ' + page.text)));
      for (var vi151 = 0; vi151 < variants151.length; vi151++) {
        if (isRejectedImage152_(goods, variants151[vi151])) continue;
        var vv151 = verifyImageContent151_(variants151[vi151], page.url,
          candidate.isMain || candidate.isOg);
        if (vv151.ok) { variantOk151 = vv151; break; }
        rememberRejectedImage152_(goods, variants151[vi151], vv151.reason);
        page._imageReject138.push('別形' + vv151.reason + ':' +
          variants151[vi151].slice(0, 80));
      }
      if (!variantOk151) continue;
      verified151 = variantOk151;
      candidate = Object.assign({}, candidate,
        { imageUrl: variantOk151.url });
      // v153: 別形URLも、元のページ実在URLから決定的に展開したもの
      // として根拠に含める（実在しないURLとして書込拒否されていた）。
      decision = admitWrite_(goods, { imageUrl: candidate.imageUrl },
        'image', Object.assign({}, evidence, {
          productPageImages: evidence.productPageImages
            .concat([candidate.imageUrl])
        }));
      sameAsExisting = normalizeText_(goods.imageUrl) ===
        normalizeText_(candidate.imageUrl);
      if (!decision.fields.imageUrl && !sameAsExisting) continue;
    }
    if (samePictureAsExisting159_(goods, candidate.imageUrl,
        verified151.fingerprint)) {
      rememberRejectedImage152_(goods, candidate.imageUrl,
        '既存の誤画像と同一内容');
      page._imageReject138.push('既存の誤画像と同一内容:' +
        candidate.imageUrl.slice(0, 80));
      continue;
    }
    if (sameAsExisting && !decision.changed.length) {
      // v201: やり直し（redo）対象では、同じURLをそのまま完了扱いへ格上げしない。
      if (imageStatusOf_(goods) === 'redo') continue;
      return {
        fields: { imageUrl: candidate.imageUrl },
        changed: [],
        rejected: {},
        provenance: { imageUrl: {
          source: 'image',
          evidence: (label || page.title).slice(0, 300),
          origin: page.url.slice(0, 300),
          at: new Date().toISOString(),
          imageMain: true,
          imageVerifiedVersion: 118,
          imageIdentifiedPage173: strict179,
          imageWorkEvidence175: strict179, imageCompleted184: strict179,
          imageMainConfirmed186: strict179,
          imageContentVerifiedVersion: 186, imageProcessVersion: 201,
          imageMainKind197: candidate.kind186 || (candidate.isOg ? 'og' : 'main'),
          imageFingerprint: verified151.fingerprint || '',
          imageLabel: label.slice(0, 300),
          imagePageTitle: normalizeText_(page.title).slice(0, 300)
        } }
      };
    }
    decision.provenance = decision.provenance || {};
    decision.provenance.imageUrl = Object.assign(
      {}, decision.provenance.imageUrl || {}, {
        // v173: このページは特定判定を通っている。その記録が完了の根拠。
        // v179: 作品名明記が無い候補に、その記録を付けない。付けると
        // 見比べで勝つ前に本命扱いになり、単独で採用されてしまう。
        imageIdentifiedPage173: strict179,
        imageWorkEvidence175: strict179, imageCompleted184: strict179,
        imageMainConfirmed186: strict179,
        imageContentVerifiedVersion: 186, imageProcessVersion: 201,
        imageMainKind197: candidate.kind186 || (candidate.isOg ? 'og' : 'main'),
        imageFingerprint: verified151.fingerprint || ''
      });
    return decision;
  }
  return null;
}

/**
* 既知の損傷復旧（goods-log92）。価格・注文番号・元の記録と一致し、手入力でない
* 場合だけ、別作品・別巻・別商品へ変わった名前・作品名・画像を元へ戻す。
* カードは削除しない。特定できないものは推測で戻さない。
*/
var KNOWN_DAMAGE_92 = [
  {
    price: 5500, orderNumber: '123634021',
    wrongNameRe: /きみが死ぬまで恋をしたい.*デスクマット|デスクマット.*きみが死ぬまで恋をしたい/,
    name: '【完全受注生産】私を喰べたい、ひとでなし 13 メロンブックス限定 発売記念 Premium Goods 描き下ろしデスクマット【購入者限定】',
    work: '私を喰べたい、ひとでなし',
    clearSaleStartDay: '2026-12-31'
  },
  {
    price: 2992, orderNumber: '123634021',
    wrongNameRe: /コミカライズ\s*4\s*巻|死亡遊戯で飯を食う。?\s*7(?!\d)/,
    name: '死亡遊戯で飯を食う。 11『B2タペストリー付きメロンブックス限定版』',
    work: '死亡遊戯で飯を食う。'
  },
  {
    price: 2357, orderNumber: '',
    wrongNameRe: /リーグ・オブ・レジェンド|League of Legends/,
    name: 'League of HATSUBOSHI',
    work: '',
    clearImage: true,
    // 根拠文面が本文に実在するか照合していなかった時期に入った発売日。
    // 出典・根拠が保存されていないものは未確認として外し、未定に戻す。
    clearSaleStartDay: '2026-12-28',
    clearSaleStartOnlyWithoutProvenance: true
  }
];
/** 既知損傷の復旧パッチ（無ければ null）。テスト可能な純関数。 */
function knownDamagePatch92_(g) {
  if (!g || g.deletedAt) return null;
  var manual = manualFieldSet_(g);
  for (var i = 0; i < KNOWN_DAMAGE_92.length; i++) {
    var rule = KNOWN_DAMAGE_92[i];
    if (Number(g.price) !== rule.price) continue;
    if (rule.orderNumber && normalizeText_(g.orderNumber) !== rule.orderNumber) continue;
    var wrongName = rule.wrongNameRe.test(normalizeText_(g.name));
    var wrongImage = !!(rule.clearImage && g.imageUrl &&
      /(logo|ロゴ|icon|アイコン|leagueoflegends|league-of-legends|riotgames)/i
        .test(g.imageUrl + ' ' + (g.imageTitle || g.imageAlt || '')) ||
      (rule.clearImage && /lh3\.googleusercontent\.com\/d\//i.test(g.imageUrl || '')));
    var saleStartDay = '';
    if (g.saleStartAt) {
      var saleParts = jstParts_(new Date(g.saleStartAt));
      saleStartDay = saleParts.year + '-' +
        ('0' + saleParts.month).slice(-2) + '-' +
        ('0' + saleParts.day).slice(-2);
    }
    // v98: 一度外した後に検索等で出典付きで再び入っても、本人確認済みの
    // 根拠不明な日付は手入力でない限り毎回外す（出典の有無で守らない）。
    var wrongSaleStart = !!(rule.clearSaleStartDay &&
      saleStartDay === rule.clearSaleStartDay && !manual.saleStartAt &&
      (!rule.clearSaleStartOnlyWithoutProvenance ||
        normalizeText_(g.name) === rule.name));
    if (!wrongName && !wrongImage && !wrongSaleStart) continue;
    var patch = {};
    // 発売日だけが対象のときは、名前・作品名・画像に触れない
    if (wrongName && !manual.name && g.name !== rule.name) patch.name = rule.name;
    if (wrongName && !manual.work && normalizeText_(g.work) !== rule.work) patch.work = rule.work;
    if ((wrongName || wrongImage) && rule.clearImage && !manual.imageUrl && g.imageUrl) {
      patch.imageUrl = '';
      patch.imageStatus = 'pending';
      patch.imageNextAt = new Date();
    }
    if (wrongSaleStart) patch.saleStartAt = null;
    return Object.keys(patch).length ? patch : null;
  }
  return null;
}
function restoreKnownDamage92_(goodsList) {
  var restored = false;
  (goodsList || []).forEach(function (g) {
    var patch = knownDamagePatch92_(g);
    if (!patch) return;
    patch.provenance = Object.assign({}, g.provenance || {});
    Object.keys(patch).forEach(function (field) {
      if (field === 'imageNextAt' || field === 'imageStatus' ||
          field === 'provenance') return;
      patch.provenance[field] = {
        source: 'restore98',
        evidence: field === 'saleStartAt' && patch.saleStartAt === null
          ? '根拠が確認できない発売日を外して未定に戻した'
          : '既知損傷の復旧',
        origin: '',
        at: new Date().toISOString(),
        clearedValue: g[field] instanceof Date ? g[field].toISOString()
          : String(g[field] == null ? '' : g[field]).slice(0, 300)
      };
    });
    patch.updatedAt = new Date();
    firestorePatch_('goods/' + encodeURIComponent(g.id), patch);
    Logger.log('損傷復旧：' + g.name + ' -> ' + (patch.name || g.name) +
      ' 経路=restore92 ' + Object.keys(patch).join(','));
    Object.assign(g, patch);
    restored = true;
  });
  return restored;
}

/**
* 本人確認済み（2026-12-20 16:41 JST）の2カードだけをソフト削除する。
* C109総称カードと、買っていない「超深宇宙より愛をこめて 3」
* （注文番号・購入日が無いもの）。他のカードは消さない。
*/
function userApprovedDelete94_(g) {
  if (!g || g.deletedAt) return false;
  var name = normalizeText_(g.name);
  if (name === 'C109イベント まとめ発送予約対象商品') return true;
  if (name === '超深宇宙より愛をこめて 3' &&
      !normalizeText_(g.orderNumber) && !g.purchaseDate) return true;
  return false;
}
/**
* v132: 商品リンク（sourceUrl）は、そのページが実際に項目を供給した
* ときだけ採用する。特定できただけで何も入らなかった後段ページのURLで
* 上書きすると、画像・価格の出典と商品リンク・ログ根拠が食い違う。
* 不足が商品リンクだけの場合は、特定済みページ自体が供給になる。
*/
function shouldAdoptSourceUrl132_(missingBefore, changedFields) {
  var supplied = (changedFields || []).filter(function (field) {
    return field !== 'sourceUrl';
  });
  if (supplied.length) return true;
  return (missingBefore || []).length === 1 &&
    missingBefore[0] === 'sourceUrl';
}
/**
* v132: 出典に残したページ題名が商品と全く重ならないか。
* 表記ゆれ・店名サフィックス程度では真にしない（核同士で4文字以上の
* 共通部分があれば重なっているとみなす）。
*/
function sourceTitleMismatch132_(goodsName, pageTitle) {
  var coreA = nameCore_(goodsName);
  var coreB = nameCore_(pageTitle);
  if (coreA.length < 4 || coreB.length < 4) return false;
  if (nameCompatible_(goodsName, pageTitle)) return false;
  for (var len = Math.min(coreA.length, coreB.length); len >= 4; len--) {
    for (var i = 0; i + len <= coreA.length; i++) {
      if (coreB.indexOf(coreA.slice(i, i + len)) >= 0) return false;
    }
  }
  return true;
}
function cleanupLabelWork_(goodsList) {
  var cleaned = false;
  for (var i = 0; i < goodsList.length; i++) {
    var g = goodsList[i];
    var manual = manualFieldSet_(g);
    var patch = {};
    if (g.work && (isLabelWork_(g.work) || (g.name && nameKey_(g.work) === nameKey_(g.name))) && !manual.work) patch.work = '';
    if (g.sourceUrl && !manual.sourceUrl) {
      var host = urlHost_(g.sourceUrl);
      var shopDomain = shopDomainFor_(g.shop);
      // v102: 特定済み商品ページとして入ったリンクは、購入店と違う
      // サイト（出版社公式・他小売店）でも商品リンクとして保持する。
      // 店名違いで消す→再検索で同じページが入る→また消す、の空回りが
      // 画像再検証の工程を奪っていた。出典の無い店名違いリンクと
      // Instagram・Threads等のSNSは従来どおり外す。手入力は守る。
      var sourceProv = provenanceEntry_(g, 'sourceUrl');
      var imageProvForSource = provenanceEntry_(g, 'imageUrl');
      // v104: 特定済み商品ページ由来の画像の出典ページと同じURL、または
      // 出典記録の origin と同じURLは、題名の表記ゆれ（店名サフィックス等）で
      // 名前互換判定に落ちても消さない。消す→再検索で入る→また消す空回りと、
      // 画像と出典が一緒に失われるのを防ぐ。
      var trustedProductPage = !!(sourceProv &&
        /^(search|image)$/.test(String(sourceProv.source || '')) &&
        ((normalizeText_(sourceProv.evidence) && g.name &&
          nameCompatible_(g.name, sourceProv.evidence)) ||
         (sourceProv.origin &&
          normalizeText_(sourceProv.origin) === normalizeText_(g.sourceUrl)) ||
         (imageProvForSource && imageProvForSource.origin &&
          normalizeText_(imageProvForSource.origin) ===
            normalizeText_(g.sourceUrl))));
      // v111: 種別が対象と違うページ（Blu-ray等）へのリンクは、
      // 特定済みとして入っていても外して探し直す。
      var sourceTypeConflict = productTypeConflict_(g.name,
        ((sourceProv && sourceProv.evidence) || '') + ' ' + g.sourceUrl);
      // v132: 既存の食い違い（商品リンクの出典題名が商品と全く重ならず、
      // 画像を実際に供給したページとURLが違う）は、画像を消さず商品リンク
      // だけ画像の出典ページへそろえる。手入力・メール由来は触らない。
      var imageOrigin132 = normalizeText_(
        imageProvForSource && imageProvForSource.origin);
      if (sourceProv && /^(search|image)$/.test(String(sourceProv.source || '')) &&
          sourceTitleMismatch132_(g.name, sourceProv.evidence) &&
          /^https?:\/\//i.test(imageOrigin132) &&
          !isSnsUrl_(imageOrigin132) &&
          imageOrigin132 !== normalizeText_(g.sourceUrl)) {
        patch.sourceUrl = imageOrigin132;
      } else if (isGenericStorePage139_(g.sourceUrl)) {
        // v139/v201: 店のトップ・カテゴリへのリンクは外すが、完了済み画像の
        // imageRoute / imageNextAt はリセットしない。
        patch.sourceUrl = ''; patch.infoNextAt = new Date();
        if (!imageComplete200_(g)) {
          patch.imageRoute = 0; patch.imageNextAt = new Date();
        }
      } else if (isSnsUrl_(g.sourceUrl) || sourceTypeConflict ||
          (shopDomain && host.indexOf(shopDomain) < 0 &&
            !trustedProductPage)) {
        patch.sourceUrl = ''; patch.infoNextAt = new Date();
      }
    }
    // v101: 既存画像は全グッズで判定する。ロゴ等の明らかに誤った画像だけ
    // 外して再検索に戻す。出典記録が無い表紙・商品写真らしい画像は、先に
    // 消して空白にせず、正しい置き換え候補が確認できるまで保持したまま
    // 検証・置き換えを予定する。手入力画像は keep で守られる。
    // v106: 根拠記録も手入力記録も無い発売日が配送待ち等に付いていたら外す。
    var saleProv = provenanceEntry_(g, 'saleStartAt') || {};
    if (g.saleStartAt && g.status && g.status !== 'planned' &&
        !manual.saleStartAt && !normalizeText_(saleProv.evidence)) {
      // v114: 根拠文面がある発売日は、検索由来でも掃除で消さない。
      // 根拠記録が無い発売日だけ未定に戻す。
      patch.saleStartAt = null;
    }
    // v116: 根拠文面自体が締切・期間末の文脈で、明示的な発売日・
    // 販売開始の結び付きが確認できない既存発売日は外して未定に戻す。
    if (g.saleStartAt && !manual.saleStartAt &&
        normalizeText_(saleProv.evidence) &&
        /(締切|締め切り|期限|受付終了|販売終了|予約終了|期間終了|受注期間|予約期間|販売期間)/.test(saleProv.evidence) &&
        !dateBinding_(saleProv.evidence, new Date(g.saleStartAt), 'sale')) {
      patch.saleStartAt = null;
    }
    // v117: 根拠文面が明示的な発売日の形で保存されていても、月末日で
    // 受注生産・期間・締切文脈に当たる発売日は再照合して外し未定に戻す。
    if (g.saleStartAt && !manual.saleStartAt &&
        saleDatePeriodEndSuspect_(g.name,
          normalizeText_(saleProv.evidence) + ' ' +
            normalizeText_(saleProv.origin),
          new Date(g.saleStartAt))) {
      patch.saleStartAt = null;
    }
    // v116/v117: 発売日が入っていないグッズは、再試行待ちで止まらず
    // 補完対象として進み続けるよう一度だけ期限・経路を戻す。
    if ((!g.saleStartAt || patch.saleStartAt === null) &&
        ['planned', 'waiting'].indexOf(g.status) >= 0 &&
        Number(g.infoVerifyVersion) !== 117) {
      patch.infoVerifyVersion = 117;
      patch.infoRoute = 0;
      patch.infoNextAt = new Date(); patch.infoAttempts = 0;
    }
    // v201: 完了済み（done）の画像は掃除で絶対に消去・ルートリセットしない。
    // やり直し（redo）対象も、新しい画像が見つかるまで画面表示を空白にせず保持する。
    if (!imageComplete200_(g) && imageStatusOf_(g) !== 'redo') {
      var imageVerdict = existingImageVerdict_(g);
      if (g.imageUrl && imageVerdict === 'bad') {
        patch.imageUrl = ''; patch.imageNextAt = new Date(); patch.imageAttempts = 0;
      } else if (imageVerdict !== 'keep' &&
          Number(g.imageVerifyVersion) !== 118) {
        patch.imageVerifyVersion = 118;
        patch.imageRoute = 0;
        patch.imageNextAt = new Date(); patch.imageAttempts = 0;
      }
    }
    if (Object.keys(patch).length) {
      patch.provenance = Object.assign({}, g.provenance || {});
      Object.keys(patch).forEach(function (field) {
        if (field === 'imageNextAt' || field === 'imageAttempts' ||
            field === 'imageVerifyVersion' ||
            field === 'infoNextAt' || field === 'infoAttempts' ||
            field === 'infoVerifyVersion' || field === 'infoRoute' ||
            field === 'imageRoute' ||
            field === 'provenance') return;
        // v132: 商品リンクを画像の出典ページへそろえた場合は、掃除記録
        // ではなく画像出典として残す（次回の掃除で消し合わないため）。
        var alignedSource132 = field === 'sourceUrl' && patch[field];
        patch.provenance[field] = {
          source: alignedSource132 ? 'image' : 'cleanup',
          evidence: alignedSource132
            ? normalizeText_((provenanceEntry_(g, 'imageUrl') || {})
                .imagePageTitle ||
                (provenanceEntry_(g, 'imageUrl') || {}).evidence)
                .slice(0, 300)
            : field === 'imageUrl'
            ? '明らかに誤った画像を外して再検索に戻した'
            : '不適切な値を外した',
          origin: alignedSource132 ? String(patch[field]).slice(0, 300) : '',
          at: new Date().toISOString(),
          clearedValue: g[field] instanceof Date ? g[field].toISOString()
            : String(g[field] == null ? '' : g[field]).slice(0, 300)
        };
      });
      patch.updatedAt = new Date();
      firestorePatch_('goods/' + encodeURIComponent(g.id), patch);
      Logger.log('掃除：' + g.name + ' 経路=cleanup ' + Object.keys(patch).join(',') + ' を外しました');
      Object.assign(g, patch);
      cleaned = true;
    }
  }
  return cleaned;
}
/**
* goods-log100で検索の第一手を商品名そのままに変え、goods-log101で
* 主画像だけ採用・未確認画像は置き換え確認まで保持に変えたため、旧方式の
* 経路番号・再試行待ちが残っている補完対象は、第一手から探し直せるよう
* 一度だけ戻す。カードや項目の値は消さない。
*/
/**
* 情報・画像検索を1件分行い、同じ実行で反映する。工程を行ったら true。
* 項目ごとに独立して埋め、失敗した項目は経路を回転して次回へ回す。
*/
/**
* v110: 画像なし・ロゴ・未確認画像の経路と再試行待ちを一度だけ戻し、
* 商品名そのまま検索の第一手から順に補完できる形にする。
*/
/** v115: 補完が止まっていた対象の経路・再試行待ちを一度だけ戻す。 */
/**
* v129: 既に入っているチケット・入場・リストバンドが配送待ちのまま
* 残っている分を、現地・購入済へそろえる。明細経路が一律online・
* 注文として入れた分が対象。手入力の状態・購入方法は変えない。
* 支払い待ち・抽選申込は「予定」で入るため、ここでは触らない。
*/
function repairTicketWaitingStatus129_(goodsList) {
  var repaired = false;
  (goodsList || []).forEach(function (g) {
    if (!g || g.deletedAt || g.status !== 'waiting') return;
    var manual = manualFieldSet_(g);
    if (manual.status || manual.purchaseMethod) return;
    var ticketLike = /(チケット|入場|リストバンド)/.test(String(g.name || ''));
    if (!ticketLike && g.purchaseMethod !== 'local') return;
    var patch = { status: 'purchased', updatedAt: new Date() };
    if (ticketLike) patch.purchaseMethod = 'local';
    patch.provenance = Object.assign({}, g.provenance || {}, {
      status: {
        source: 'cleanup',
        evidence: 'チケット・入場・リストバンドは配送待ちにしない',
        origin: '', at: new Date().toISOString(),
        clearedValue: String(g.status || '').slice(0, 300)
      }
    });
    firestorePatch_('goods/' + encodeURIComponent(g.id), patch);
    Logger.log('状態復旧：' + g.name + ' 配送待ち->購入済 経路=repair129');
    Object.assign(g, patch);
    repaired = true;
  });
  return repaired;
}
/**
* v130: 発送完了メールから5日経った配送待ちは購入済へ進める。
* 配達完了メールが来ない配送（日本郵便等）でも、届いたものが
* 配送待ちのまま残らないようにする。本人の指定は5日。
* 手入力の状態は変えない。発送日の根拠が無いものは触らない
* （注文日・購入日からは数えない）。
*/
var SHIPPED_TO_PURCHASED_DAYS = 5;
function shippedMailDate_(g) {
  if (!g) return null;
  if (g.shippedAt) return parseCandidateDate_(g.shippedAt);
  // v130より前に入った分は、最後のメールが発送完了ならその日付を使う
  if (g.lastMailType === 'shipping' && g.lastMailAt) {
    return parseCandidateDate_(g.lastMailAt);
  }
  return null;
}
function advanceShippedWaiting130_(goodsList, now) {
  var nowDate = now ? parseCandidateDate_(now) : new Date();
  if (!nowDate) nowDate = new Date();
  var advanced = false;
  (goodsList || []).forEach(function (g) {
    if (!g || g.deletedAt || g.status !== 'waiting') return;
    if (manualFieldSet_(g).status) return;
    var shippedAt = shippedMailDate_(g);
    if (!shippedAt) return;
    if (nowDate.getTime() - shippedAt.getTime() <
        SHIPPED_TO_PURCHASED_DAYS * 24 * 60 * 60 * 1000) return;
    var parts = jstParts_(shippedAt);
    var pad = function (n) { return (n < 10 ? '0' : '') + n; };
    var shippedLabel = parts.year + '-' + pad(parts.month) + '-' +
      pad(parts.day);
    var patch = { status: 'purchased', shippedAt: shippedAt,
      updatedAt: new Date() };
    patch.provenance = Object.assign({}, g.provenance || {}, {
      status: {
        source: 'cleanup',
        evidence: '発送完了メール（' + shippedLabel + '）から5日経過',
        origin: '', at: new Date().toISOString(),
        clearedValue: String(g.status || '').slice(0, 300)
      }
    });
    firestorePatch_('goods/' + encodeURIComponent(g.id), patch);
    Logger.log('状態前進：' + g.name +
      ' 配送待ち->購入済 経路=shipped5days 発送=' + shippedLabel);
    Object.assign(g, patch);
    advanced = true;
  });
  return advanced;
}
/** 削除・復旧・掃除は工程の順番に左右されず毎回行う。 */
/** v131: リンクを辿る経路が増えたため、画像不足の経路を一度だけ戻す。 */
/**
* v133: 本人指示で消すシェーカーボクス。名前・価格が一致する1件だけ。
* 削除記録（墓標）が残るため、メール再取り込みで復活しない
* （mailRecreatesDeleted_ が同じ注文・同じ名前の再登録を止める）。
*/
/**
* v152: 本人指示（2026-12-21 12:54 JST）で消すカード1件だけ。
* きみが死ぬまで恋をしたい 4『描き下ろしA3タペストリー付き
* メロンブックス復刻限定版』（二次受注、税抜1,880円／税込2,068円）。
* メロンブックスの商品ページが消えていることを本人も確認済み。
* 名前（作品名・4巻・タペストリー・二次受注／復刻）と価格が
* そろう場合だけ消す。削除記録（墓標）が残り、メール再取り込み
* （mailRecreatesDeleted_）でも復活しない。補完は削除済みを対象に
* しないため、補完でも復活しない。
*/
function userApprovedDelete152_(g) {
  if (!g || g.deletedAt) return false;
  var name = normalizeText_(g.name);
  var price = Number(g.price);
  return /きみが死ぬまで恋をしたい\s*4(?:巻)?(?![0-9])/.test(name) &&
    /タペストリー/.test(name) &&
    (/二次受注/.test(name) || /復刻/.test(name)) &&
    (price === 1880 || price === 2068);
}
/**
* v196: 本人指示（2026-12-22 09:49 JST）で、過去メール遡りで自動登録
* された家電・日用品系カードを全部消し、二度と増えない形にする。
* 判定はこの1か所だけに置く。保守工程の削除と、メール入口の
* 自動登録停止（mailRecreatesDeleted_）が同じ判定を通る。
* - 作品名があるもの（合同誌・創作含む）はグッズとして消さない。
* - 手動登録・手入力のあるものは消さない（削除側で確認する）。
* - 家電・日用品のブランド名、または家電・日用品そのものの名称で
*   判定する。作品名の無いものだけが対象になるため、作品グッズの
*   Tシャツ・書籍・同人誌・チケットは当たらない。
*/
function householdGoodsName196_(name, work) {
  var w = normalizeText_(work);
  var n = normalizeText_(name);
  if (!n) return false;
  // v197: 作品名欄にブランド名・家電カテゴリ・店名が誤って入った
  // 家電カード（山善除湿機等）が、作品名ありとして消えずに残った。
  // 作品名として守るのは、家電判定にも汎用カテゴリにも当たらない
  // 作品名だけにする。判定はこの1か所のまま。
  var household197 = /(エレコム|ELECOM|Anker|アンカー|Eufy|ユーフィ|コイズミ|KOIZUMI|山善|YAMAZEN|山崎実業|Yamazaki|アイリスオーヤマ|シャープ|SHARP|パナソニック|Panasonic|日立|東芝|TOSHIBA|三菱電機|ダイソン|Dyson|ルンバ|Roomba|バルミューダ|BALMUDA|象印|タイガー魔法瓶|ティファール|T-fal|デロンギ|DeLonghi|ブラウン|Braun|フィリップス|Philips|収納アドバイザー監修|電源タップ|ケーブルホルダー|配線カバー|除湿機|加湿器|空気清浄機|プロジェクター|体重計|体組成計|電動ミル|充電式電動|冷蔵庫|洗濯機|乾燥機|掃除機|電子レンジ|炊飯器|エアコン|扇風機|サーキュレーター|ヒーター|こたつ|ドライヤー|ヘアアイロン|シェーバー|電動歯ブラシ|スマートウォッチ|ワイヤレスイヤホン|ヘッドホン|モニター|キーボード|マウスパッド|ルーター|充電器|モバイルバッテリー|収納ボックス|収納ケース|ゴミ箱|物干し|ハンガーラック|カラーボックス|突っ張り棒|突っ張り棚|キッチンラック|食器棚|電子ケトル|電気ケトル|コーヒーメーカー|トースター|ホットプレート|電気圧力鍋|フライパン|鍋セット|包丁|まな板|布団|枕|マットレス|カーテン|ラグ|カーペット|照明器具|シーリングライト|デスクライト|スタンドライト)/i;
  if (!household197.test(n)) return false;
  if (!w || isLabelWork_(w)) return true;
  if (household197.test(w)) return true;
  if (/^(家電|日用品|生活用品|雑貨|家具|キッチン用品|Amazon|楽天市場?|Yahoo!?ショッピング|通販|オンライン|公式)$/i.test(w)) return true;
  return false;
}
/**
* v196: 削除対象か。メール自動登録由来（sourceMailIdあり、または
* mail- で始まるID）で、手入力が無く、家電・日用品判定に当たる
* ものだけ。手動登録はIDも由来も違うため当たらない。
*/
function userApprovedDelete196_(g) {
  if (!g || g.deletedAt) return false;
  // v197: メール自動登録由来の家電は、後から状態等に手入力記録が
  // 付いてもグッズではないため消す。手動登録はメール由来の記録が
  // 無いことで守る（manualFieldsの有無だけで守ると、自動登録分が
  // 同期・状態変更で手入力扱いになり残る）。
  var prov197 = g.provenance || {};
  var mailOrigin = !!normalizeText_(g.sourceMailId) ||
    !!normalizeText_(g.lastMailId) ||
    /^mail-/.test(String(g.id || '')) ||
    Object.keys(prov197).some(function (k197) {
      return String((prov197[k197] || {}).source || '') === 'mail';
    });
  if (!mailOrigin) return false;
  return householdGoodsName196_(g.name, g.work);
}
/**
* v196: 対象を墓標付きソフト削除する。deletedAt が残るため補完対象に
* 入らず、メール入口でも同じ判定で再登録を止めるため復活しない。
* 消したものは名前・価格・状態をログに残す。
*/
function deletePastMailHousehold196_(goodsList) {
  var deleted = false;
  (goodsList || []).forEach(function (g) {
    if (!userApprovedDelete196_(g)) return;
    var patch = {
      deletedAt: new Date(),
      updatedAt: new Date(),
      provenance: Object.assign({}, g.provenance || {}, {
        deletedAt: {
          source: 'cleanup197',
          evidence: '過去メール遡りで自動登録された家電・日用品。本人指示で削除',
          origin: '', at: new Date().toISOString(),
          clearedValue: ''
        }
      })
    };
    firestorePatch_('goods/' + encodeURIComponent(g.id), patch);
    Logger.log('家電・日用品削除197：' + g.name +
      ' 価格=' + (g.price == null ? 'なし' : g.price) +
      ' 状態=' + (g.status || ''));
    Object.assign(g, patch);
    deleted = true;
  });
  return deleted;
}
/**
* v133: 作品名がカテゴリ等で誤っている／空のグッズは、商品名の中に
* 既存の正しい作品名が明記されていればそれへそろえる。手入力は守る。
* 一会計・同じ作品のまとめ表示と画像特定の前提を直す。
*/
function repairCategoryWork133_(goodsList) {
  var knownWorks = [];
  (goodsList || []).forEach(function (g) {
    var w = normalizeText_(g && g.work);
    if (!w || g.deletedAt || isLabelWork_(w) || w === '合同誌' || w === '創作') return;
    if (knownWorks.indexOf(w) < 0) knownWorks.push(w);
  });
  knownWorks.sort(function (a, b) { return b.length - a.length; });
  var repaired = false;
  (goodsList || []).forEach(function (g) {
    if (!g || g.deletedAt) return;
    var manual = manualFieldSet_(g);
    if (manual.work) return;
    var work = normalizeText_(g.work);
    if (work && !isLabelWork_(work)) return;
    var nameKey = nameKey_(g.name);
    var found = '';
    for (var i = 0; i < knownWorks.length; i++) {
      if (nameKey.indexOf(nameKey_(knownWorks[i])) >= 0) {
        found = knownWorks[i]; break;
      }
    }
    if (!found || found === work) return;
    var patch = {
      work: found,
      infoRoute: 0, infoAttempts: 0, infoNextAt: new Date(),
      updatedAt: new Date(),
      provenance: Object.assign({}, g.provenance || {}, { work: {
        source: 'cleanup133',
        evidence: '商品名に明記された作品名へそろえた',
        origin: '', at: new Date().toISOString(),
        clearedValue: work.slice(0, 300)
      } })
    };
    if (!imageComplete200_(g)) {
      patch.imageRoute = 0; patch.imageAttempts = 0; patch.imageNextAt = new Date();
    }
    firestorePatch_('goods/' + encodeURIComponent(g.id), patch);
    Logger.log('作品名修復：' + g.name + ' ' + (work || '(空)') + ' -> ' + found);
    Object.assign(g, patch);
    repaired = true;
  });
  return repaired;
}
/** v133: 画像なしの経路を一度だけ第一手へ戻す（検索語・特定判定の修正後）。 */
/** v134: 画像なしの経路を一度だけ第一手へ戻す（題名照合・税込価格・site:修正後）。 */

/** v135: 画像なしの経路を一度だけ第一手へ戻す（対象抽出・店内検索・
 * アニメイトドメイン修正後）。 */
/** v136: 画像なしの経路を第一手へ戻し、次回時刻が遠すぎるものは即時に戻す。
 * 画像なしは最大30分・情報不足は最大60分で別経路を回す既存方針を、
 * 旧データに残った遠い次回時刻で破らない。 */

/** v147: 旧自己制限・長い429停止で残った休止を一度だけ解除する。
 * 本当の日次上限なら次の呼び出しで再び429になり、正しく休止する。 */
/** v148: 汎用題名で完了扱いだった疑わしい画像と画像なしの経路を
 * 第一手へ戻し、長いGemini休止を一度だけ解除する。 */
/**
 * v187: 版ごとのリセット（101〜186の約55本）を1本に統合した。
 * 前は保守のたびに全リセットが順に走り、新規品目（版記録なし）では
 * 1回の保守で約55回の書き込みが起きていた。統合後は、どの版から
 * 来ても最終状態が旧リセット群を順に適用した結果とそろうようにし、
 * 書き込みは1件につき1回だけにする。
 * - 完了済みは版記録だけ進め、画像・経路・次回時刻には触れない
 *   （159〜161の形違い商品リンク・古い画像データの影の除去だけは、
 *   その版より前から来た場合に限り従来どおり行う）。
 * - 未完了は経路を第一手へ戻し、画像の仕事があれば次回時刻を今に
 *   する。試行回数は164以降の品目では消さない（回転順を潰さない）。
 * - 177より前から来た品目は汚れた不採用URL記録を、180より前から
 *   来た品目は昔の判定の別商品ページ除外を、一度だけ解く。
 * - Gemini休止の一度だけ解除（147〜165）は削除した。本番では全て
 *   実行済みで、新規環境には休止自体が無く、現行の休止は最長でも
 *   短時間で自然に解けるため、残す理由が無い。
 */
function resetImageRoutes187_(goodsList) {
  var now187 = Date.now();
  (goodsList || []).forEach(function (g) {
    if (!g || g.deletedAt) return;
    var from187 = Number(g.imageRouteVersion) || 0;
    if (from187 >= 187) return;
    var patch = { imageRouteVersion: 187, updatedAt: new Date() };
    if (from187 < 101 && Number(g.searchRouteVersion) < 101 &&
        needsEnrichment_(g)) {
      patch.searchRouteVersion = 101;
    }
    if (from187 < 115 && Number(g.enrichmentRouteVersion) < 115 &&
        needsEnrichment_(g)) {
      patch.enrichmentRouteVersion = 115;
    }
    var manual187 = manualFieldSet_(g);
    if (from187 < 162) {
      var sourceProv187 = provenanceEntry_(g, 'sourceUrl') || {};
      var evidence187 = normalizeText_(sourceProv187.evidence || '');
      var ownVariant187 = ['メンズ', 'レディース', '男性用', '女性用']
        .filter(function (w) {
          return normalizeText_(g.name).indexOf(w) >= 0;
        });
      if (!manual187.sourceUrl && normalizeText_(g.sourceUrl) &&
          (otherProductVerdict193_(g, { title: evidence187 }).variant ||
           (String(sourceProv187.source || '') === 'search-result157' &&
            ownVariant187.length &&
            !ownVariant187.some(function (w) {
              return evidence187.indexOf(w) >= 0;
            })))) {
        patch.sourceUrl = '';
      }
      var imageProv187 = provenanceEntry_(g, 'imageUrl') || {};
      if (!manual187.imageUrl && !manual187.imageData &&
          normalizeText_(g.imageUrl) && normalizeText_(g.imageData) &&
          /^(image|search)$/.test(String(imageProv187.source || '')) &&
          Number(imageProv187.imageContentVerifiedVersion || 0) >= 151) {
        patch.imageData = '';
      }
    }
    var needsWork187 = imageNeedsWork_(g);
    if (needsWork187 && (from187 < 177 || from187 < 180)) {
      var prov187 = null;
      if (from187 < 177 && imageStatusOf_(g) !== 'redo' &&
          rejectedImageUrls152_(g).length) {
        prov187 = Object.assign({}, g.provenance || {});
        prov187.imageUrl = Object.assign(
          {}, provenanceEntry_(g, 'imageUrl') || {},
          { rejectedImageUrls152: [] });
      }
      if (from187 < 180 && rejectedPageUrls165_(g).length) {
        prov187 = prov187 || Object.assign({}, g.provenance || {});
        prov187.sourceUrl = Object.assign(
          {}, provenanceEntry_(g, 'sourceUrl') || {},
          { rejectedPageUrls165: [] });
      }
      if (prov187) patch.provenance = prov187;
    }
    if (!goodsCompletion145_(g).complete && from187 < 186) {
      // 186到達済みの品目は版記録だけ進め、経路・試行回数・次回時刻
      // （回転順）には触れない。187は掃除だけの版のため。
      if (from187 < 164) patch.imageRoute = 0;
      if (from187 < 162) patch.imageAttempts = 0;
      if (needsWork187) patch.imageNextAt = new Date();
      if (from187 < 148) {
        patch.infoRoute = 0; patch.infoAttempts = 0;
        patch.infoNextAt = new Date();
      } else if (g.infoNextAt &&
          new Date(g.infoNextAt).getTime() > now187 + 60 * 60000) {
        // v136の遠すぎる次回時刻の是正だけ残す（情報不足は最大60分）。
        patch.infoNextAt = new Date();
      }
    }
    firestorePatch_('goods/' + encodeURIComponent(g.id), patch);
    Object.assign(g, patch);
  });
}
function runMaintenance_(goodsList) {
  // v161: 1つの保守処理の例外で補完全体を止めない。各段を分けて
  // 失敗はログに残し、残りの保守と補完を続ける。
  var steps161 = [
    function () { deletePastMailHousehold196_(goodsList); },
    function () { repairCategoryWork133_(goodsList); },
    function () { repairTicketWaitingStatus129_(goodsList); },
    function () { advanceShippedWaiting130_(goodsList); },
    function () { restoreKnownDamage92_(goodsList); },
    function () { cleanupLabelWork_(goodsList); },
    function () { resetImageRoutes187_(goodsList); },
  ];
  steps161.forEach(function (step161) {
    try { step161(); } catch (e161) {
      Logger.log('保守処理失敗（補完は継続）: ' + e161);
    }
  });
}
function runEnrichmentStage_(goodsList, options) {
  options = options || {};
  if (!options.skipMaintenance) {
    runMaintenance_(goodsList);
  }
  // v201: 画像対象（やり直し・未取得）と情報不足のみを分けてログに出す。
  // 完了済み（done）はここには絶対に混ざらない。
  var imageWorkList = (goodsList || []).filter(function (g) {
    return g && !g.deletedAt && needsEnrichment_(g) &&
      imageNeedsWork_(g);
  });
  var redoCount201 = imageWorkList.filter(function (g) {
    return imageStatusOf_(g) === 'redo';
  }).length;
  var pendingCount201 = imageWorkList.length - redoCount201;
  var infoOnlyCount201 = (goodsList || []).filter(function (g) {
    return g && !g.deletedAt && needsEnrichment_(g) &&
      !imageNeedsWork_(g) && coreMissingInfoFields_(g).length > 0;
  }).length;
  imageWorkList.sort(function (a, b) {
    var ca = goodsCompletion145_(a);
    var cb = goodsCompletion145_(b);
    var na = a.imageNextAt ? new Date(a.imageNextAt).getTime() : Date.now();
    var nb = b.imageNextAt ? new Date(b.imageNextAt).getTime() : Date.now();
    return ca.rank - cb.rank ||
      (ca.subrank || 0) - (cb.subrank || 0) || na - nb;
  });
  Logger.log('補完対象201: 画像対象' + imageWorkList.length + '件' +
    '（やり直し' + redoCount201 + '件 / 未取得' + pendingCount201 + '件）' +
    ' / 情報不足のみ' + infoOnlyCount201 + '件' +
    (imageWorkList.length
      ? ' [' + imageWorkList.map(function (g) {
          return g.name + '(' + imageStatusOf_(g) + ') 次回=' +
            (g.imageNextAt ? new Date(g.imageNextAt).toISOString() +
              '（JST ' + Utilities.formatDate(new Date(g.imageNextAt),
                'Asia/Tokyo', 'MM/dd HH:mm') + '）' : '即時');
        }).join(' / ') + ']'
      : ''));
  // v110: 1回の実行で画像なし・ロゴを順に進める。
  // v157: 最大6件まで開始する。1件あたりの読み取り上限と候補早期
  // 打ち切りで、2件で取得予算を使い切って残りが開始されない形を止める。
  var triedIds = [];
  var didWork = false;
  // v183: 画像なし・誤画像・疑わしい未確認（rank0）は開始を保証する。
  // 前は1件ずつ深く処理し、先の件が全体予算を使い切ると後ろの件が
  // 開始すらされなかった。まず全対象の第一波（既知ページ・店内検索・
  // 商品名検索・画像検索）を件をまたいで同時に開き、そのうえで
  // 全件を処理する。全体予算切れでも開始は止めない（開いた応答は
  // 読める。新たな取得とGemini経路だけが次回へ回る）。
  if (!FETCH_RUN_STATE) beginFetchRun_();
  FETCH_RUN_STATE.itemStartedAt158 = 0;
  // v190: 開始件数はその実行の配分から決める。配分の計算根拠を
  // ログに出し、早い時間に使い切っていないか後から判別できる形にする。
  var start190 = enrichStartPerRun190_();
  Logger.log('補完取得配分200: 補完枠' + COMPLEMENT_FETCH_DAILY_LIMIT191 +
    '回 1実行' + runFetchAllowance190_() +
    '回（今日あと補完に使える' + dailyFetchRemaining189_() +
    '回 ÷ 残り実行' + fetchRunsLeft190_() + '回）開始上限' +
    start190 + '件');
  var guaranteed183 = startGuaranteeTargets183_(goodsList, start190);
  if (guaranteed183.length) {
    var opened183 = prefetchAllFirstWaves183_(guaranteed183);
    Logger.log('開始保証183: 画像なし・誤画像・未確認' +
      guaranteed183.length + '件の第一波を同時に開いた（URL' +
      opened183 + '件）: ' + guaranteed183.map(function (g183) {
        return g183.name;
      }).join(' / '));
    guaranteed183.forEach(function (goods183) {
      triedIds.push(goods183.id);
      beginEnrichmentItem158_();
      if (enrichOneGoods_(goods183)) didWork = true;
    });
  }
  // v190: 開始合計も配分から決めた上限まで。画像の仕事が上限より
  // 少ない場合だけ、残りの開始枠を情報不足の件に使う。
  for (var targetCount = triedIds.length;
      targetCount < start190; targetCount++) {
    // v158: 止めるのは全体予算を使い切った場合だけ。1件分の枠の
    // 使い切りで残りの対象を開始しない形にしない。
    if (targetCount > 0 && globalFetchBudgetExhausted158_()) break;
    var goods = pickEnrichmentTarget_(goodsList, triedIds);
    if (!goods) break;
    triedIds.push(goods.id);
    beginEnrichmentItem158_();
    if (enrichOneGoods_(goods)) didWork = true;
  }
  if (FETCH_RUN_STATE) FETCH_RUN_STATE.itemStartedAt158 = 0;
  Logger.log('補完開始件数: ' + triedIds.length + '件');
  return didWork;
}

/** v156: 直接取得できない店（403等）の別経路の結び付き判定。
 * ページを直接読めない店では「ページ実在URLとの照合」が永久に
 * 成立せず、既知の商品ページがあるのに画像が入らなかった。
 * 照合できない代わりに、既知ページURL一致または購入店の商品詳細
 * URL、判別部分（キャラ名等）の一致、価格一致、識別子が画像URLに
 * 含まれること等、強い結び付きがそろう場合だけ通す。採用はこの後
 * 絵そのものの内容確認（ロゴ・既定画像でないこと）も通す。
 * ページが読める場合は従来どおり実在URL照合を必須にする。 */
function geminiFallbackBinding156_(goods, out, candidateUrl157) {
  if (!goods || !out) return false;
  var pageUrl = normalizeText_(out.pageUrl);
  var imageUrl = normalizeText_(out.imageUrl);
  var title = normalizeText_(out.pageTitle);
  var label = normalizeText_(out.imageLabel);
  if (!isProductDetailUrl143_(pageUrl) || isSnsUrl_(pageUrl)) return false;
  if (otherProductVerdict193_(goods,
      { label: label, title: title }).foreign) return false;
  function stripSlash(u) { return normalizeText_(u).replace(/\/$/, ''); }
  var knownPage = !!((normalizeText_(goods.sourceUrl) &&
    stripSlash(goods.sourceUrl) === stripSlash(pageUrl)) ||
    (normalizeText_(candidateUrl157) &&
    stripSlash(candidateUrl157) === stripSlash(pageUrl)));
  var shopDom = shopDomainFor_(goods.shop);
  var shopPage = !!(shopDom && urlHost_(pageUrl).indexOf(shopDom) >= 0);
  if (!knownPage && !shopPage) return false;
  if (Number(out.price) && Number(goods.price) &&
      Number(out.price) !== Number(goods.price) &&
      !pageHasPrice133_(String(out.price) + '円', Number(goods.price))) {
    return false;
  }
  var hay = nameKey_(title + ' ' + label);
  var hits = distinctiveNameTokens136_(goods).filter(function (t) {
    return hay.indexOf(nameKey_(t)) >= 0;
  }).length;
  var identifierInImage = identifiersFromGoods_(goods).some(function (id) {
    return imageUrl.replace(/-/g, '').indexOf(id) >= 0;
  });
  return identifierInImage || (knownPage && hits >= 1) || hits >= 2;
}
/** v142: 店ページが403等で直接取得できない場合の別経路。
 * GeminiのurlContext/検索で商品ページ本文を読ませ、主画像URLと根拠題名を
 * 返させる。採用は従来どおり admitWrite_ と実物確認を通す。 */

/** v162: 画像に辿り着いた手順そのままを第一手にする。
 * 1. 商品名そのままで検索する（店名・価格・引用符を足さない）
 * 2. 検索結果の商品ページを開く（題名・要約で特定できる候補だけ）
 * 3. 主画像のURLは pickImageFromPage_ がページ実在URLから正確に取る
 * 4. 絵そのものは verifyImageContent151_ で確かめる（ロゴ・別商品は不採用）
 * エンジンが429・後回しなら、同じ商品名を別エンジンで検索する。
 * Google検索429とGemini429は別で、検索・画像取得にGeminiは使わない。
 * 検索できたのに商品ページが無ければ、同じ検索を繰り返さず
 * 呼び出し側が次の言い方へ進む。 */
function simpleImagePage162_(goods) {
  var query = normalizeText_(goods && goods.name);
  var out = { page: null, candidatePage157: null, searchFetched: 0,
    reads157: 0, triedEngines: 0 };
  if (!query || !imageNeedsWork_(goods)) return out;
  var fallback162 = null;
  // v167: 毎回同じエンジンから始めない。前は全件・全実行がBingから
  // 始まり、429になったエンジンへ次回も最初に当たって後回しを
  // 繰り返していた。経路番号で開始エンジンを回し、429・後回しの
  // エンジンは同じ商品名のまま別エンジンへ進む（同じエンジンで
  // 繰り返さない）。飛ばしたエンジンはこの件の後回しに数えない。
  var engineStart167 = Math.abs(Number(goods.imageRoute || 0)) %
    SEARCH_ENGINES.length;
  for (var ei = 0; ei < SEARCH_ENGINES.length; ei++) {
    // v181: 店内検索は第一波で同時に開いてあるため、検索を
    // 半分で切り上げる形（v180）は不要。失敗したエンジンだけ次へ。
    var engine = SEARCH_ENGINES[(engineStart167 + ei) %
      SEARCH_ENGINES.length];
    var url = engine.url(encodeURIComponent(query));
    // v182: 第一波で開いた検索応答は枠切れ・後回し判定で捨てない。
    if (budgetBlocks182_(url) && globalFetchBudgetExhausted158_()) break;
    if (fetchHostBlocked_(url) && !hasPrefetched181_(url)) continue;
    out.triedEngines++;
    var deferredBefore162 = fetchDeferredCount_();
    var html = fetchText_(url, 500000);
    if (!html) continue; // 429・403等は別エンジンで同じ商品名を検索
    if (fetchDeferredCount_() === deferredBefore162) out.searchFetched++;
    var ranked = rankSearchResults_(goods, parseSearchResults_(html));
    Logger.log('画像手順162: 商品名で検索「' + query + '」 engine=' +
      engine.name + ' 候補=' + ranked.length + '件');
    if (!ranked.length) continue;
    var seen162 = {};
    // v181: 検索結果の商品ページ候補も順番に開かず同時に開く。
    prefetchUrls181_(ranked.slice(0, 2).map(function (r181) {
      return r181.url;
    }).filter(function (u181) {
      return !isRejectedPage165_(goods, u181);
    }));
    for (var i = 0; i < ranked.length && out.reads157 < 3; i++) {
      var result = ranked[i];
      if (seen162[result.url]) continue;
      if (isRejectedPage165_(goods, result.url)) continue;
      seen162[result.url] = true;
      var cand162 = searchResultCandidate157_(goods, result);
      if (cand162 && !out.candidatePage157) {
        out.candidatePage157 = cand162;
      }
      if (fetchHostBlocked_(result.url) &&
          !hasPrefetched181_(result.url) &&
          !detailBypassesBlock147_(result.url) &&
          !(FETCH_RUN_STATE && FETCH_RUN_STATE.knownDetailUrls167 &&
            FETCH_RUN_STATE.knownDetailUrls167[normalizeText_(result.url)])) {
        continue;
      }
      out.reads157++;
      var page162 = null;
      try { page162 = readProductPage_(result.url); } catch (e162) {}
      if (!page162) continue; // 403等は候補を保持して別結果・別経路へ
      if (!isIdentifiedProductPage_(goods, page162) &&
          isIdentifiedProductPage_(goods, page162, true)) {
        // v179: 作品名明記が無いだけなら見比べ候補として残し、
        // 特定済みページを探し続ける。候補保持・商品リンク化はしない。
        if (!fallback162) fallback162 = page162;
        if (out.candidatePage157 &&
            normalizeText_(out.candidatePage157.url) ===
              normalizeText_(result.url)) {
          out.candidatePage157 = null;
        }
        continue;
      }
      if (!isIdentifiedProductPage_(goods, page162)) {
        var failReason162 = identifyFailReason160_(goods, page162);
        Logger.log('画像手順162: 商品ページ未確定 理由=' +
          failReason162 + ' ' + result.url);
        if (/^(別作品明記|形違い|別判別語|種別違い)$/
            .test(failReason162)) {
          rememberRejectedPage165_(goods, result.url, failReason162);
        }
        // v177: 読めて特定できなかったページを候補として残すと、
        // 検索を打ち切って同じ候補を保持し続ける。候補は読めなかった
        // ページだけにし、読めた未確定ページでは次の結果・エンジンへ進む。
        if (out.candidatePage157 &&
            normalizeText_(out.candidatePage157.url) ===
              normalizeText_(result.url)) {
          out.candidatePage157 = null;
        }
        continue;
      }
      Logger.log('画像手順162: 商品ページを開いた ' + page162.url +
        ' 題名=' + page162.title);
      if (pageCanFillMissing_(goods, page162)) {
        out.page = page162;
        return out;
      }
      if (!fallback162) fallback162 = page162;
    }
    // 検索できて候補まで見た。同じ商品名の検索を別エンジンで
    // 繰り返さない（候補・特定ページがあれば呼び出し側で使う）。
    if (out.page || fallback162 || out.candidatePage157) break;
  }
  out.page = fallback162;
  return out;
}

/** v166: 候補ページが直接読めない店（403等）の主画像の取り方。
 * 前は、読めない候補ページをGeminiに読ませて主画像URLを転記させる
 * 経路だけが残っていた。店がGemini側にも本文を返さなければ主画像URLは
 * 返らず、毎回「特定候補保持→Gemini別経路で主画像URL返らず」を
 * 繰り返していた。転記は数字の取り違え（ロゴ事件）の元でもある。
 * 根本は「読めないページのURLをモデルに写させる」指示自体。
 * 代わりに、商品名そのままで画像検索し、検索結果に実在する画像URLを
 * そのまま取る。採用は、出典ページが特定候補・商品リンクと一致するか、
 * 題名で商品と特定できる場合だけ。絵そのものの内容確認（ロゴ・
 * 既存の誤画像と同一内容の不採用）を通す。検索・画像取得にGeminiは
 * 使わない。429は検索エンジン429として区別し、別経路へ回す。 */
function parseImageSearchResults166_(html) {
  // v168: 検索結果ページが返っても、形が想定と少し違うだけで候補0件に
  // なっていた。Bingのm属性は入れ子・順序不定で、従来の
  // 「{...murl...}」の塊取りは途中の}で切れた。Braveはmurl形式では
  // なく、取得できても解析0件だった。実在URLの出現位置から前後を
  // 読む形にし、Brave等のJSON・リンク付き画像も同じ形で拾う。
  var text = decodeHtmlEntities_(String(html || ''))
    .replace(/\\u0026/gi, '&').replace(/\\\//g, '/');
  var out = [];
  var seen = {};
  function cleanUrl(u) {
    return normalizeText_(u).replace(/\\u0026/gi, '&')
      .replace(/\\\//g, '/').replace(/&amp;/g, '&');
  }
  function add(imageUrl, title, pageUrl) {
    imageUrl = cleanUrl(imageUrl);
    pageUrl = cleanUrl(pageUrl);
    title = normalizeText_(title);
    if (imageUrl.indexOf('//') === 0) imageUrl = 'https:' + imageUrl;
    if (pageUrl.indexOf('//') === 0) pageUrl = 'https:' + pageUrl;
    if (!/^https?:\/\//i.test(imageUrl) || seen[imageUrl]) return;
    if (isSnsUrl_(imageUrl) || isSnsUrl_(pageUrl)) return;
    // 検索エンジン自身のアイコン・ロゴは商品画像ではない
    if (/^(www\.)?(bing\.com|search\.brave\.com|google\.[a-z.]+)$/i
        .test(hostFromUrl_(imageUrl))) return;
    seen[imageUrl] = true;
    out.push({ imageUrl: imageUrl, title: title, pageUrl: pageUrl });
  }
  function aroundTitle(around) {
    return (around.match(/"(?:t|title|alt)"\s*:\s*"([^"]*)"/) || [])[1] || '';
  }
  function aroundPage(around, imageUrl) {
    var keys = ['refererUrl', 'purl', 'pageUrl', 'sourceUrl', 'link', 'url'];
    for (var i = 0; i < keys.length; i++) {
      var m = around.match(new RegExp('"' + keys[i] +
        '"\\s*:\\s*"(https?:[^"]+)"'));
      if (m && cleanUrl(m[1]) !== cleanUrl(imageUrl)) return m[1];
    }
    return '';
  }
  // Bing画像検索: "murl":"..." の出現ごとに前後を読む（入れ子に強い）
  var m;
  var murlRe = /"murl"\s*:\s*"(https?:[^"]+)"/g;
  while ((m = murlRe.exec(text)) && out.length < 60) {
    // 同じ塊の題名・出典はmurlの後ろにあることが多い。先に後ろを読み、
    // 前の結果の出典を拾わない（無関係な絵に出典一致を付けない）。
    var fwd = text.slice(m.index, m.index + 900);
    var back = text.slice(Math.max(0, m.index - 500), m.index);
    add(m[1], aroundTitle(fwd) || aroundTitle(back),
      aroundPage(fwd, m[1]) || aroundPage(back, m[1]));
  }
  // v170: Yahoo画像検索は "original":{"url":"..."} の入れ子で、
  // 出典は直後の "refererUrl"、題名は手前にある。入れ子を読めず
  // 取得できても候補0件になっていた形を直す。
  var yahooRe = /"original"\s*:\s*\{\s*"url"\s*:\s*"(https?:[^"]+)"/g;
  while ((m = yahooRe.exec(text)) && out.length < 60) {
    var fwd170 = text.slice(m.index, m.index + 900);
    var back170 = text.slice(Math.max(0, m.index - 2500), m.index);
    var title170 = '';
    var tm170 = back170.match(/"title"\s*:\s*"([^"]*)"/g);
    if (tm170 && tm170.length) {
      title170 = (tm170[tm170.length - 1]
        .match(/"title"\s*:\s*"([^"]*)"/) || [])[1] || '';
    }
    add(m[1], title170, aroundPage(fwd170, m[1]));
  }
  // Brave等のJSON形: original / originalUrl / imageUrl 等
  var jsonRe = /"(?:originalUrl|imageUrl|imgUrl|original|image)"\s*:\s*"(https?:[^"]+)"/g;
  while ((m = jsonRe.exec(text)) && out.length < 60) {
    if (!/\.(jpe?g|png|webp|gif)(\?|$)/i.test(m[1]) &&
        !/(cdn|image|img|photo|upload|save_image|resize_image)/i
          .test(m[1])) continue;
    var around2 = text.slice(Math.max(0, m.index - 600), m.index + 200);
    add(m[1], aroundTitle(around2), aroundPage(around2, m[1]));
  }
  // リンク付き画像（Brave・Yahoo等のHTML形）: 出典ページと題名が付く
  var anchorRe = /<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]{0,1200}?)<\/a>/gi;
  while ((m = anchorRe.exec(text)) && out.length < 60) {
    var inner = m[2] || '';
    var img = inner.match(/<img\b[^>]*(?:src|data-src)="([^"]+)"/i);
    if (!img) continue;
    var alt = (inner.match(/<img\b[^>]*alt="([^"]*)"/i) || [])[1] || '';
    var page = resolveSearchResultUrl_(m[1]) || m[1];
    add(img[1], alt, page);
  }
  return out;
}
function imageSearchBinding166_(goods, result, candidateUrl) {
  if (!goods || !result || !result.imageUrl) return 0;
  var title = normalizeText_(result.title);
  var pageUrl = normalizeText_(result.pageUrl);
  if (pageUrl && isRejectedPage165_(goods, pageUrl)) return 0;
  if (title && otherProductVerdict193_(goods, { title: title }).foreign) {
    return 0;
  }
  if (title && productTypeConflict_(goods.name, title + ' ' + pageUrl)) return 0;
  // v168: www有無・末尾スラッシュ・追跡用クエリの違いだけで
  // 出典一致（最強の結び付き）を落とさない。商品を指すクエリは残す。
  // v169: 出典一致は既知候補すべて（商品リンク・出典記録）と比べ、
  // pd/・pn/pd/・products/detail/ 等の表記違いでも同じ商品詳細として
  // 一致させる。前は候補1件＋商品リンクとの文字列一致だけで、
  // 表記が違うと最強の結び付きが落ちて結び付き0件になっていた。
  var known = [candidateUrl, goods.sourceUrl]
    .concat(knownCandidateUrls167_(goods))
    .map(canonicalDetailKey169_).filter(Boolean);
  if (pageUrl && known.indexOf(canonicalDetailKey169_(pageUrl)) >= 0) {
    return 100;
  }
  var identifiers = identifiersFromGoods_(goods);
  // v170: 別キャラ候補で終わる根本。出典が既知候補と同じ店の
  // 別の商品詳細（番号違い）なら別商品で、題名が汎用でも結び付けない。
  // 別商品と確定して覚えたページは既知候補から外れているため、
  // 正しいページをこの判定で塞ぐことはない。
  var pageKey170 = pageUrl ? canonicalDetailKey169_(pageUrl) : '';
  var trusted170 = knownCandidateUrls167_(goods)
    .map(canonicalDetailKey169_).filter(function (k) {
      return /\/detail\/\d+$/.test(k);
    });
  if (/\/detail\/\d+$/.test(pageKey170) && trusted170.some(function (k) {
        return k.split('/')[0] === pageKey170.split('/')[0] &&
          k !== pageKey170;
      })) return 0;
  // 画像URL自体に別のJAN/ISBNが入る場合も別商品。
  var imageIds170 = String(result.imageUrl).replace(/-/g, '')
    .match(/\b(?:97[89]|4[59])\d{11}\b/g) || [];
  if (identifiers.length && imageIds170.length &&
      !imageIds170.some(function (id) {
        return identifiers.indexOf(id) >= 0;
      })) return 0;
  // v169: 画像URL自体にJAN/ISBNが入る場合は題名が無くても強い結び付き。
  // 題名の不在で落とすと、題名なし結果しか返らない検索で0件になる。
  if (identifiers.some(function (id) {
        return String(result.imageUrl).replace(/-/g, '').indexOf(id) >= 0;
      }) && !(title && productTypeMismatch_(goods.name, title))) return 80;
  if (pageUrl && isProductDetailUrl143_(pageUrl) && title) {
    var stub = { url: pageUrl, title: title, text: title, images: [], links: [] };
    if (isIdentifiedProductPage_(goods, stub)) return 70;
  }
  var variants = productNameVariants_(goods);
  // v174: 汎用商品名の重なりだけでは結び付けない。作品名か判別部分が
  // 題名にある場合だけにする（別作品の同種別・同題名を弾く）。
  var work174b = normalizeText_(goods.work);
  var titleWork174 = !work174b || /^(合同誌|創作)$/.test(work174b) ||
    nameKey_(title).indexOf(nameKey_(work174b)) >= 0 ||
    distinctiveLabelEvidence148_(goods, title);
  if (title && titleWork174 && variants.some(function (v) {
        return nameCompatible_(v, title);
      }) && !productTypeMismatch_(goods.name, title)) return 60;
  var work = normalizeText_(goods.work);
  if (title && work && nameKey_(title).indexOf(nameKey_(work)) >= 0 &&
      !productTypeMismatch_(goods.name, title) &&
      distinctiveNameTokens136_(goods).some(function (t) {
        return nameKey_(title).indexOf(nameKey_(t)) >= 0;
      })) return 50;
  return 0;
}
/** v168: 画像検索の検索語。第一手は商品名そのまま。候補0件のときだけ
 * 括弧飾りを外した言い方・短い言い方へ進む（同じ語は繰り返さない）。 */
function imageSearchQueries168_(goods) {
  var out = [];
  function add(q) {
    q = normalizeText_(q).replace(/\s+/g, ' ');
    if (q && out.indexOf(q) < 0) out.push(q);
  }
  add(goods && goods.name);
  productNameVariants_(goods || {}).forEach(add);
  add(shortProductQuery136_(goods || {}));
  if (normalizeText_(goods && goods.work)) {
    add(normalizeText_(goods.work) + ' ' +
      normalizeText_(goods.name)
        .replace(/^[【『][^】』]{2,60}[】』]\s*/, ''));
  }
  return out.slice(0, 3);
}
/** v170: 画像検索エンジン。Bing・Braveだけでは両方429になると
 * 画像検索全体が止まっていた。Yahoo画像検索を加え、開始エンジンは
 * 試行ごとに回す。Google検索429・Gemini429とは別で、検索・画像取得に
 * Geminiは使わない。 */
function imageSearchEngines170_() {
  return [
    { name: 'Bing', url: function (q) {
        return 'https://www.bing.com/images/search?q=' +
          encodeURIComponent(q) + '&form=HDRSC2&setlang=ja'; } },
    { name: 'Yahoo', url: function (q) {
        return 'https://search.yahoo.co.jp/image/search?p=' +
          encodeURIComponent(q); } },
    { name: 'Brave', url: function (q) {
        return 'https://search.brave.com/images?q=' +
          encodeURIComponent(q); } }
  ];
}
/** v177: 画像検索の題名が汎用でも、出典が商品詳細ページなら
 * そのページを開いて作品名を確かめる対象にする。前は題名に作品名・
 * 判別部分が無いだけで結び付き0件にし、正しい出典ページを開く前に
 * 捨てていた。開いた先の特定判定・主画像・絵の確認を通らなければ
 * 採用しない。別商品の判別語・形違い・種別違いは対象にしない。 */
function imageSearchPageCheck177_(goods, result) {
  if (!goods || !result || !result.pageUrl) return false;
  if (!isProductDetailUrl143_(result.pageUrl)) return false;
  if (isSnsUrl_(result.pageUrl) ||
      isRejectedPage165_(goods, result.pageUrl)) return false;
  var title = normalizeText_(result.title);
  if (title && (otherProductVerdict193_(goods, { title: title }).foreign ||
      productTypeConflict_(goods.name, title + ' ' + result.pageUrl) ||
      productTypeMismatch_(goods.name, title))) return false;
  var work = normalizeText_(goods.work);
  if (title && work && nameKey_(title).indexOf(nameKey_(work)) >= 0) {
    return true;
  }
  if (title && productNameVariants_(goods).some(function (v) {
        return nameCompatible_(v, title);
      })) return true;
  return !title && (isKnownProductHost_(result.pageUrl) ||
    !!(shopDomainFor_(goods.shop) &&
      urlHost_(result.pageUrl).indexOf(shopDomainFor_(goods.shop)) >= 0));
}
function imageSearchMainImage166_(goods, candidateUrl) {
  var out = { decision: null, fetched: false, deferred: false,
    candidates: 0, rawCandidates: 0 };
  if (!goods || !imageNeedsWork_(goods)) return out;
  var queries168 = imageSearchQueries168_(goods);
  if (!queries168.length) return out;
  var deferredBefore = fetchDeferredCount_();
  // v170: 根本は「結び付き候補が出たら検索終了」だった。先頭候補が
  // 別キャラ・ロゴ・誤画像と同一内容で不採用になっても、次の
  // エンジン・次の言い方へ進まず、正しい候補まで届かなかった。
  // 採用できるまで、エンジンと言い方を回して候補を試し続ける。
  // 429・403のエンジンは飛ばして別エンジンで同じ商品名を検索する。
  var engines170 = imageSearchEngines170_();
  var start170 = Math.abs(Number(goods.imageAttempts || 0) +
    Number(goods.imageRoute || 0)) % engines170.length;
  var fetches170 = 0;
  var tried170 = {};
  var triedCount170 = 0;
  var pageChecks177 = 0;
  var pageChecked177 = {};
  function trySourcePage177(r) {
    var pageUrl = normalizeText_(r && r.pageUrl);
    if (!pageUrl || pageChecks177 >= 2 || pageChecked177[pageUrl] ||
        isRejectedPage165_(goods, pageUrl) ||
        (fetchBudgetExhausted_() && !hasPrefetched181_(pageUrl))) {
      return null;
    }
    pageChecked177[pageUrl] = true;
    pageChecks177++;
    var page177 = null;
    try { page177 = readProductPage_(pageUrl); } catch (e177) {}
    if (!page177) return null; // 403等は候補保持・別経路へ（覚えない）
    if (!isIdentifiedProductPage_(goods, page177) &&
        isIdentifiedProductPage_(goods, page177, true)) {
      // v179: 出典ページに作品名明記が無いだけなら、主画像を見比べ
      // 候補として集める。単独では採用しない。
      return pickImageFromPage_(goods, page177, true);
    }
    if (!isIdentifiedProductPage_(goods, page177)) {
      var fail177 = identifyFailReason160_(goods, page177);
      Logger.log('画像検索177: 出典ページ未確定 理由=' + fail177 +
        ' ' + pageUrl);
      if (/^(別作品明記|形違い|別判別語|種別違い)$/.test(fail177)) {
        rememberRejectedPage165_(goods, pageUrl, fail177);
      }
      return null;
    }
    rememberCandidatePage172_(goods, pageUrl, page177.title);
    var picked177 = pickImageFromPage_(goods, page177, true);
    if (picked177) {
      Logger.log('画像検索177: 出典ページの主画像を採用 ' + pageUrl);
    }
    return picked177;
  }
  function tryCandidate170(r, bindingScore186) {
    if (tried170[r.imageUrl] || isRejectedImage152_(goods, r.imageUrl)) {
      return null;
    }
    tried170[r.imageUrl] = true;
    triedCount170++;
    var pageUrl = normalizeText_(r.pageUrl) ||
      normalizeText_(candidateUrl) || normalizeText_(goods.sourceUrl);
    // v174: 題名が無い結果に商品名を題名として付けない。付けると
    // 作品名一致の根拠があるように見え、別作品の絵が通っていた。
    var title = normalizeText_(r.title);
    var decision = admitWrite_(goods, { imageUrl: r.imageUrl }, 'image', {
      productPageIdentified: true,
      productPageText: title,
      productPageTitle: title,
      productPageUrl: pageUrl,
      productPageImages: [r.imageUrl],
      origin: pageUrl,
      imageTitle: title, imageAlt: title, imageLabel: title,
      imageIsMain: true, imageRelated: false,
      consensusVote179: true,
      imageReplaceUnverified: !imageComplete200_(goods),
      imageMainRestore186: imageStatusOf_(goods) === 'redo'
    });
    if (!decision.changed.length || !decision.fields.imageUrl) {
      // v177: 書込判定の不採用は、題名に作品名が無い等の文脈不足で
      // 起きる。絵そのものが駄目な証拠ではないのに不採用URLとして
      // 覚えていたため、後で正しい商品ページを開いても同じ主画像が
      // 「不採用済み」で飛ばされ、二度と入らなかった。覚えるのは
      // ロゴ・既存誤画像と同一内容など絵そのものの不採用だけにする。
      Logger.log('画像検索170不採用: ' + goods.name + ' 書込判定 ' +
        JSON.stringify(decision.rejected || {}).slice(0, 160));
      return null;
    }
    var verified = verifyImageContent151_(r.imageUrl, pageUrl, true);
    if (!verified.ok) {
      rememberRejectedImage152_(goods, r.imageUrl, verified.reason);
      Logger.log('画像検索170不採用: ' + goods.name + ' ' +
        verified.reason + ' ' + r.imageUrl.slice(0, 120));
      return null;
    }
    if (samePictureAsExisting159_(goods, r.imageUrl, verified.fingerprint)) {
      rememberRejectedImage152_(goods, r.imageUrl, '既存の誤画像と同一内容');
      Logger.log('画像検索170不採用: ' + goods.name +
        ' 既存の誤画像と同一内容');
      return null;
    }
    decision.provenance = decision.provenance || {};
    decision.provenance.imageUrl = Object.assign(
      {}, decision.provenance.imageUrl || {}, {
        // v179: 題名に作品名明記がある場合だけ本命にする。無い候補は
        // 他経路と一致した場合だけ採用する。
        imageWorkEvidence175:
          otherProductVerdict193_(goods, { title: title }).workOk,
        imageMainKind197: 'image-search',
        imageContentVerifiedVersion: 186, imageProcessVersion: 201,
        imageFingerprint: verified.fingerprint || ''
      });
    Logger.log('画像検索170: ' + goods.name + ' 主画像=' + r.imageUrl +
      ' 出典ページ=' + pageUrl);
    return decision;
  }
  for (var qi170 = 0; qi170 < queries168.length && !out.decision;
      qi170++) {
      for (var ei170 = 0; ei170 < engines170.length && !out.decision;
        ei170++) {
      if (fetches170 >= 6 || triedCount170 >= 8) break;
      // v182: 第一波で開いた画像検索応答は枠切れで捨てない。
      var engineUrl182 = engines170[(start170 + ei170) %
        engines170.length].url(queries168[qi170]);
      if (budgetBlocks182_(engineUrl182) &&
          globalFetchBudgetExhausted158_()) break;
      // v181: 店内検索は第一波で同時に開いてあるため、画像検索を
      // 半分で切り上げる形（v180）は不要。
      if (ei170 === 0) {
        // 同じ言い方の画像検索エンジンは同時に開く。429・403の
        // エンジンがあっても、他エンジンの応答は保持されて使える。
        // v188: 全エンジンを先に開くと、最初のエンジンで足りても
        // 残りの取得回数を消費する。開始エンジンだけ同時に開く。
        prefetchUrls181_([engines170[start170 % engines170.length]
          .url(queries168[qi170])]);
      }
      var engine170 = engines170[(start170 + ei170) % engines170.length];
      var query = queries168[qi170];
      fetches170++;
      var html = fetchText_(engine170.url(query), 900000);
      if (!html) {
        Logger.log('画像検索170: ' + goods.name + ' ' + engine170.name +
          'で取得できず別エンジン・別経路へ（検索エンジン429・403等。' +
          'Google検索429・Gemini429とは別）');
        continue;
      }
      out.fetched = true;
      var raw170 = parseImageSearchResults166_(html);
      out.rawCandidates += raw170.length;
      var bound170 = raw170.map(function (r) {
          return { result: r,
            score: imageSearchBinding166_(goods, r, candidateUrl) };
        })
        .filter(function (e) { return e.score > 0; })
        .sort(function (a, b) { return b.score - a.score; });
      out.candidates += bound170.length;
      Logger.log('画像検索170: ' + engine170.name + 'で検索「' + query +
        '」取得候補=' + raw170.length + '件 結び付き候補=' +
        bound170.length + '件');
      // v181: 出典ページ候補も同時に開いてから確かめる。
      prefetchUrls181_(bound170.slice(0, 2).map(function (e181) {
        return e181.result && e181.result.pageUrl;
      }));
      for (var bi170 = 0; bi170 < bound170.length && !out.decision;
          bi170++) {
        if (triedCount170 >= 8) break;
        // v186: 既に絵がある場合は、画像検索の絵（何番目か分からない）
        // で置き換えない。出典ページを開いて主画像と確かめた場合だけ。
        // 絵が無い・誤画像でも、出典一致（既知ページそのもの）か
        // 識別子一致の強い結び付き以外は出典ページの主画像で確かめる。
        // 前は題名の重なりだけで主画像と断定し、別商品の絵が入った。
        // v197: 出典ページが既知商品詳細と一致する強い結び付き
        // （score>=100）なら、出典ページが403で読めなくても画像検索
        // 結果に実在する主画像URLを候補にする。前は既存画像があると
        // 出典ページ確認だけにし、アニメイト等の読めない店で着用写真
        // から主画像へ進めなかった。採用は見比べ・絵確認を通す。
        if ((normalizeText_(goods.imageUrl) &&
             bound170[bi170].score < 100) ||
            bound170[bi170].score < 80) {
          out.decision = trySourcePage177(bound170[bi170].result);
          continue;
        }
        out.decision = tryCandidate170(bound170[bi170].result,
          bound170[bi170].score);
      }
      // v177: 結び付き0件でも、汎用題名の出典詳細ページは開いて
      // 作品名を確かめる。購入店のページを先に開く。
      if (!out.decision) {
        var shopDom177 = shopDomainFor_(goods.shop);
        var checks177 = raw170.filter(function (r) {
          return imageSearchPageCheck177_(goods, r);
        }).sort(function (a, b) {
          function sc177(r) {
            return (shopDom177 &&
              urlHost_(r.pageUrl).indexOf(shopDom177) >= 0 ? 2 : 0) +
              (isKnownProductHost_(r.pageUrl) ? 1 : 0);
          }
          return sc177(b) - sc177(a);
        });
        for (var ci177 = 0; ci177 < checks177.length && !out.decision;
            ci177++) {
          out.decision = trySourcePage177(checks177[ci177]);
        }
      }
      // 不採用で終わったら次のエンジン・次の言い方へ進む（止まらない）
    }
  }
  out.deferred = fetchDeferredCount_() > deferredBefore;
  if (!out.fetched) {
    Logger.log('画像検索170: ' + goods.name +
      ' 検索結果を取得できず別経路へ（検索エンジン429・403等。' +
      'Google検索429・Gemini429とは別）');
  }
  return out;
}
function geminiImageFallback142_(goods, candidateUrl157) {
  var geminiWait195 = geminiWaitUntil_(workerModel_());
  if (geminiWait195) {
    var geminiCode195 = 429;
    try {
      geminiCode195 = Number(PropertiesService.getScriptProperties()
        .getProperty(geminiPropertyPrefix_(workerModel_()) +
          '_PAUSED_CODE') || 429);
    } catch (e195) {}
    // v155: Gemini429・休止で別経路を試さない場合も、直接経路は
    // 既に試し済みで全体は止めない。発生元をログで区別する。
    // v182: 同じ実行で件ごとに繰り返し出さない（429が何回も
    // 起きたように見え、直接経路の結果が埋もれていた）。
    if (!FETCH_RUN_STATE || !FETCH_RUN_STATE.geminiWaitLogged182) {
      Logger.log('画像補完別経路は次回: ' + goods.name +
        '（Gemini' + geminiCode195 + '・休止中。Google検索429とは別）');
      if (FETCH_RUN_STATE) FETCH_RUN_STATE.geminiWaitLogged182 = true;
    }
    return null;
  }
  var knownPage166 = normalizeText_(candidateUrl157) ||
    normalizeText_(goods.sourceUrl);
  var prompt = [
    knownPage166
      ? '次の既知の商品ページだけを開き、そのページの商品主画像（og:imageのコラージュ・着用写真ではなく、商品そのものの主画像）のURLを正確に1つ返してください。検索しないこと。ページを開けない・主画像が確認できない場合は空文字。'
      : '手順: 1.商品名そのままで検索する 2.公式・購入店の商品ページを開く 3.主画像のURLを正確に取る 4.絵がその商品（キャラ・形・巻）か確かめる。主画像のURLを1つ返してください。',
    '商品名: ' + goods.name,
    '作品名: ' + (goods.work || ''),
    '価格: ' + (goods.price || ''),
    '店名: ' + (goods.shop || ''),
    (normalizeText_(candidateUrl157) || normalizeText_(goods.sourceUrl))
      ? '既知の商品ページ: ' +
        (normalizeText_(candidateUrl157) || goods.sourceUrl) : '',
    '別キャラクター・別巻・別商品の画像は返さない。確認できない場合は空文字。',
    '画像URLは商品ページに載っているものを一字も変えずにコピーすること。数字を推測・補完・書き換えないこと。正確にコピーできない場合は空文字。',
    'JSONだけ返す: {"imageUrl":"","pageUrl":"","pageTitle":"","imageLabel":"","price":0}'
  ].filter(Boolean).join('\n');
  // v147: 既知ページがある場合はurlContextだけで読む。検索グラウンディング
  // 枠の429で、既知ページの読み取りまで休止させない。
  var json = geminiGenerate_({
    contents: [{ parts: [{ text: prompt }] }],
    tools: (normalizeText_(candidateUrl157) ||
        normalizeText_(goods.sourceUrl))
      ? [{ urlContext: {} }]
      : [{ googleSearch: {} }, { urlContext: {} }],
    generationConfig: { temperature: 0, maxOutputTokens: 1024 }
  }, 'image-fallback');
  var text = geminiResponseText_(json);
  var m = text.match(/\{[\s\S]*\}/);
  if (!m) return null;
  var out = JSON.parse(m[0]);
  var imageUrl = normalizeText_(out.imageUrl);
  var pageUrl = normalizeText_(out.pageUrl);
  var pageTitle = normalizeText_(out.pageTitle);
  var label = normalizeText_(out.imageLabel);
  if (!/^https?:\/\//i.test(imageUrl) || isSnsUrl_(imageUrl)) {
    Logger.log('画像補完（別経路）未取得: ' + goods.name +
      ' 主画像URLが返らなかった 応答=' + text.slice(0, 160));
    return null;
  }
  if (isRejectedImage152_(goods, imageUrl)) {
    Logger.log('画像補完（別経路）未取得: ' + goods.name +
      ' 不採用済みURLが返った ' + imageUrl);
    return null;
  }
  var exactPage152 = null;
  if (pageUrl && !isSnsUrl_(pageUrl)) {
    try { exactPage152 = readProductPage_(pageUrl); } catch (e152) {}
    // v155: 403等で読めなければ同じ商品ページの形違いも試す。
    if (!exactPage152 || !(exactPage152.images || []).length) {
      var detailVariants155 = detailUrlVariants143_(pageUrl);
      for (var dv155 = 0; dv155 < detailVariants155.length; dv155++) {
        try {
          var variantPage155 = readProductPage_(detailVariants155[dv155]);
          if (variantPage155 && (variantPage155.images || []).length) {
            exactPage152 = variantPage155;
            pageUrl = detailVariants155[dv155];
            break;
          }
        } catch (e155) {}
      }
    }
  }
  // v155: ページ実在URLと照合できない転記URLは採用しない。
  // 数字がずれたURLは形が正しく見え、ロゴ探査だけでは別キャラの
  // 実在画像へのずれを防げない。照合できない場合は別経路・次回へ。
  if (!exactPage152 || !(exactPage152.images || []).length) {
    // v156: ページ自体が403等で読めない店は実在照合が成立しない。
    // 強い結び付き（既知ページ・判別部分・価格・識別子）がそろう
    // 場合だけ、絵そのものの内容確認を通して採用判定へ進める。
    // 結び付きが弱ければ従来どおり転記URLを採用しない。
    // v159: 既知・候補ページが直接読める店では、転記URLの実在照合を
    // 省略しない。前はGeminiが返した別ページが読めないだけで照合を
    // 飛ばし、ページに実在しない推測URL（形だけ正しいURL）を採用
    // して画面と食い違っていた。読めるページに無いURLは採用しない。
    var knownPage159 = normalizeText_(candidateUrl157) ||
      normalizeText_(goods.sourceUrl);
    if (knownPage159 && knownPage159 !== pageUrl &&
        !isSnsUrl_(knownPage159)) {
      var knownReadable159 = null;
      try { knownReadable159 = readProductPage_(knownPage159); }
      catch (e159) {}
      if (knownReadable159 &&
          (knownReadable159.images || []).length) {
        var exactKnown159 = exactImageUrlFromPage152_(
          knownReadable159.images, imageUrl);
        if (!exactKnown159) {
          // v194: Geminiの役割は商品ページを指すことまで。転記URLが
          // ページ実在URLと違っても捨てず、読めた既知ページから
          // 主画像1枚の実在URLを取り直す。特定できないページなら
          // 後段の特定判定で従来どおり落とす。
          var mainKnown194 = mainImageCandidate186_(goods,
            knownReadable159);
          if (!mainKnown194) {
            Logger.log('画像補完（別経路）不採用: ' + goods.name +
              ' 読める既知ページに主画像が無い ' + imageUrl);
            return null;
          }
          Logger.log('画像補完（別経路）: ' + goods.name +
            ' 転記URL不一致のため既知ページの主画像を取り直す ' +
            mainKnown194.imageUrl);
          exactKnown159 = mainKnown194.imageUrl;
        }
        imageUrl = exactKnown159;
        pageUrl = knownPage159;
        if (!pageTitle) pageTitle = knownReadable159.title || '';
        exactPage152 = knownReadable159;
      }
    }
    if (!exactPage152 && !geminiFallbackBinding156_(goods, out, candidateUrl157)) {
      Logger.log('画像補完（別経路）不採用: ' + goods.name +
        ' 商品ページ実在URLと照合できず結び付きも弱いため転記URLを採用しない ' +
        imageUrl);
      return null;
    }
    if (!exactPage152) {
      Logger.log('画像補完（別経路）: ' + goods.name +
        ' 直接取得できない店のため既知ページ・判別部分・価格の結び付きと' +
        '絵の内容確認で判定する ' + pageUrl);
    }
  }
  if (exactPage152 && (exactPage152.images || []).length) {
    var exactUrl152 = exactImageUrlFromPage152_(
      exactPage152.images, imageUrl);
    if (!exactUrl152) {
      // v194: 転記URL不一致で捨てる前に、読めたページから主画像
      // 1枚の実在URLを取り直す。転記URL自体は採用しない。
      var mainExact194 = mainImageCandidate186_(goods, exactPage152);
      if (!mainExact194) {
        Logger.log('画像補完（別経路）不採用: ' + goods.name +
          ' 読めるページに主画像が無い ' + imageUrl);
        return null;
      }
      Logger.log('画像補完（別経路）: ' + goods.name +
        ' 転記URL不一致のためページの主画像を取り直す ' +
        mainExact194.imageUrl);
      exactUrl152 = mainExact194.imageUrl;
    }
    imageUrl = exactUrl152;
    if (!pageTitle) pageTitle = exactPage152.title || '';
  }
  // v186: 読めるページでは、返ったURLがそのページの主画像1枚と
  // 一致する場合だけ採用する。ページ内の別の画像を主画像として
  // 返されても入れない。
  if (exactPage152 && (exactPage152.images || []).length) {
    var mainGemini186 = mainImageCandidate186_(goods, exactPage152);
    if (!mainGemini186) {
      Logger.log('画像補完（別経路）不採用: ' + goods.name +
        ' 読めるページに主画像が無い ' + imageUrl);
      return null;
    }
    // v194: 主画像でない画像が返っても、ページの主画像1枚を取り直す。
    imageUrl = mainGemini186.imageUrl;
  }
  var verdictGemini193 = otherProductVerdict193_(goods,
    { label: label, title: pageTitle });
  if (verdictGemini193.foreign) {
    Logger.log('画像補完（別経路）不採用: ' + goods.name +
      ' 別商品（' + verdictGemini193.reason + '） ' +
      (label || pageTitle).slice(0, 80));
    return null;
  }
  // v165: 題名・画像題名が空・汎用なだけで、正しい主画像URLまで
  // 無言で捨てていた。既知・候補ページとの結び付き（binding156）か
  // ページ実在照合を通っている場合は、判別語の不在を理由にしない。
  // 別キャラ・別商品の判別語がある場合は上の判定で従来どおり弾く。
  var hay = nameKey_(pageTitle + ' ' + label);
  var tokens = distinctiveNameTokens136_(goods);
  var bound165 = !!(exactPage152 && (exactPage152.images || []).length) ||
    geminiFallbackBinding156_(goods, out, candidateUrl157);
  if (!bound165 && tokens.length && !tokens.some(function (t) {
    return hay.indexOf(nameKey_(t)) >= 0;
  })) {
    Logger.log('画像補完（別経路）不採用: ' + goods.name +
      ' 結び付きが弱く判別部分も題名に無い');
    return null;
  }
  if (Number(out.price) && Number(goods.price) &&
      !pageHasPrice133_(String(out.price) + '円', Number(goods.price)) &&
      Number(out.price) !== Number(goods.price)) {
    Logger.log('画像補完（別経路）不採用: ' + goods.name +
      ' 価格違い ' + out.price);
    return null;
  }
  // v174: 読めるページは特定判定を通らなければ採用しない。前は
  // ページが読めて主画像が実在するだけで採用し、別作品ページの絵が
  // 入っていた。読めない場合だけ既知ページの強い結び付きで通す。
  if (exactPage152 && (exactPage152.images || []).length &&
      !isIdentifiedProductPage_(goods, exactPage152) &&
      !isIdentifiedProductPage_(goods, exactPage152, true)) {
    var fail174 = identifyFailReason160_(goods, exactPage152);
    if (/^(別作品明記|形違い|別判別語|種別違い)$/.test(fail174)) {
      rememberRejectedPage165_(goods, pageUrl, fail174);
    }
    rememberRejectedImage152_(goods, imageUrl, '特定できないページの画像');
    Logger.log('画像補完（別経路）不採用: ' + goods.name +
      ' 読めるページが特定できない 理由=' + fail174 + ' ' + pageUrl);
    return null;
  }
  var decision = admitWrite_(goods, { imageUrl: imageUrl }, 'image', {
    productPageIdentified: true,
    productPageText: exactPage152
      ? (exactPage152.title + ' ' + exactPage152.text)
      : pageTitle + ' ' + label,
    workUnreadableKnown174: !exactPage152 &&
      geminiFallbackBinding156_(goods, out, candidateUrl157),
    productPageTitle: pageTitle, productPageUrl: pageUrl,
    productPageImages: exactPage152
      ? exactPage152.images.map(function (im) { return im.imageUrl; })
      : [imageUrl],
    origin: pageUrl,
    imageTitle: pageTitle, imageAlt: label, imageLabel: label,
    imageIsMain: true, imageRelated: false,
    consensusVote179: true,
    imageReplaceUnverified: !imageComplete200_(goods),
    imageMainRestore186: imageStatusOf_(goods) === 'redo'
  });
  if (!decision.changed.length || !decision.fields.imageUrl) {
    Logger.log('画像補完（別経路）不採用: ' + goods.name +
      ' 書込判定で落ちた ' +
      JSON.stringify(decision.rejected || {}).slice(0, 160));
    return null;
  }
  // v151: 別経路でも内容まで確認し、ロゴ・既定画像は入れない。
  // ロゴ配信URLなら別形（直接ファイル）も試す。
  var verifiedFb151 = verifyImageContent151_(imageUrl, pageUrl, true);
  if (!verifiedFb151.ok) {
    var variantsFb151 = imageUrlVariants151_(imageUrl, pageUrl,
      exactPage152 ? exactPage152.images : [],
      identifiersFromGoods_(goods));
    var variantFb151 = null;
    for (var viFb = 0; viFb < variantsFb151.length; viFb++) {
      if (isRejectedImage152_(goods, variantsFb151[viFb])) continue;
      var vvFb = verifyImageContent151_(variantsFb151[viFb], pageUrl, true);
      if (vvFb.ok) { variantFb151 = vvFb; break; }
    }
    if (!variantFb151) {
      rememberRejectedImage152_(goods, imageUrl, verifiedFb151.reason);
      Logger.log('画像補完（別経路）不採用: ' + goods.name + ' ' +
        verifiedFb151.reason);
      return null;
    }
    imageUrl = variantFb151.url;
    verifiedFb151 = variantFb151;
    decision = admitWrite_(goods, { imageUrl: imageUrl }, 'image', {
      productPageIdentified: true,
      productPageText: exactPage152
        ? (exactPage152.title + ' ' + exactPage152.text)
        : pageTitle + ' ' + label,
      workUnreadableKnown174: !exactPage152 &&
        geminiFallbackBinding156_(goods, out, candidateUrl157),
      productPageTitle: pageTitle, productPageUrl: pageUrl,
      productPageImages: exactPage152
        ? exactPage152.images.map(function (im) { return im.imageUrl; })
        : [imageUrl], origin: pageUrl,
      imageTitle: pageTitle, imageAlt: label, imageLabel: label,
      imageIsMain: true, imageRelated: false,
      consensusVote179: true,
      imageReplaceUnverified: !imageComplete200_(goods),
      imageMainRestore186: imageStatusOf_(goods) === 'redo'
    });
    if (!decision.changed.length || !decision.fields.imageUrl) return null;
  }
  if (samePictureAsExisting159_(goods, imageUrl,
      verifiedFb151.fingerprint)) {
    rememberRejectedImage152_(goods, imageUrl, '既存の誤画像と同一内容');
    Logger.log('画像補完（別経路）不採用: ' + goods.name +
      ' 既存の誤画像と同一内容 ' + imageUrl);
    return null;
  }
  decision.provenance = decision.provenance || {};
  decision.provenance.imageUrl = Object.assign(
    {}, decision.provenance.imageUrl || {}, {
      imageIdentifiedPage173: !!(exactPage152 &&
        isIdentifiedProductPage_(goods, exactPage152)),
      // v179: 読めるページで作品名明記が確認できた場合だけ本命にする。
      imageWorkEvidence175: !!((exactPage152 &&
        isIdentifiedProductPage_(goods, exactPage152)) ||
        (!exactPage152 && geminiFallbackBinding156_(goods, out,
          candidateUrl157) &&
          verdictGemini193.workOk)),
      imageMainConfirmed186: !!((exactPage152 &&
        isIdentifiedProductPage_(goods, exactPage152)) ||
        (!exactPage152 && geminiFallbackBinding156_(goods, out,
          candidateUrl157))),
      imageMainKind197: 'gemini-fallback',
      imageContentVerifiedVersion: 186, imageProcessVersion: 201,
      imageFingerprint: verifiedFb151.fingerprint || ''
    });
  Logger.log('画像補完（別経路）: ' + goods.name + ' 画像=' + imageUrl);
  return decision;
}
/** v147: 未特定時の次回経路。検索語の組は保ち、エンジンだけ回す。 */
function nextRouteUnidentified147_(routeIndex) {
  var route = Math.max(0, Number(routeIndex) || 0);
  var engines = SEARCH_ENGINES.length;
  return Math.floor(route / engines) * engines + (route + 1) % engines;
}
/** v178: 経路を見比べて採用する。
 * 前は経路が複数あっても、最初に通った1本で即採用していた。そのため
 * 判定を厳しくすると昔通った形式が入らなくなり、緩めると別作品が
 * 入る、という往復になっていた。候補は項目ごとに集め、独立した
 * 出典の一致数が最も多いものを採用する。v179: 作品名明記が無いだけの
 * 候補も全経路で同じ判定で集め、単独では採用せず、一致数が勝った
 * 場合だけ採用する。別作品明記は候補にもしない。噛み合わない項目は採用せず
 * 次回へ回し、合った項目だけ採用する。本命（特定ページの主画像で
 * 作品名明記と絵の内容確認を通った候補）は、別経路でも確かめて
 * 競合が無ければ採用し、昔通った形式を止めない。同じ出典ページを
 * 複数経路で開いても一致数は1つとして数える。 */
function consensusValueKey178_(field, value, decision) {
  if (field === 'imageUrl') {
    var prov178 = decision && decision.provenance &&
      decision.provenance.imageUrl || {};
    if (prov178.imageFingerprint) {
      return 'fp:' + String(prov178.imageFingerprint);
    }
    return 'url:' + normalizeText_(value).replace(/\/$/, '');
  }
  if (value instanceof Date) return 'date:' + value.toISOString();
  return 'v:' + JSON.stringify(value === undefined ? null : value);
}
function consensusWinner178_(votes, checkedCount) {
  var groups = {};
  (votes || []).forEach(function (v) {
    if (!v || !v.key) return;
    var g = groups[v.key] || (groups[v.key] = {
      key: v.key, sources: {}, routes: {}, strong: false,
      current: false, count: 0
    });
    g.sources[v.sourceKey || v.route || 'unknown'] = true;
    if (v.route) g.routes[v.route] = true;
    if (v.strong) g.strong = true;
    if (v.current) g.current = true;
  });
  var ranked = Object.keys(groups).map(function (k) {
    var g = groups[k];
    g.count = Object.keys(g.sources).length;
    return g;
  }).sort(function (a, b) {
    return b.count - a.count || (b.strong ? 1 : 0) - (a.strong ? 1 : 0);
  });
  if (!ranked.length) {
    return { key: '', count: 0, second: 0, adopt: false,
      reason: '候補なし' };
  }
  var top = ranked[0];
  var second = ranked.length > 1 ? ranked[1].count : 0;
  var secondStrong = ranked.length > 1 && !!ranked[1].strong;
  var secondCurrent197 = ranked.length > 1 && !!ranked[1].current;
  // v195: 競合の相手が作品名明記・絵確認を通っていない弱い候補
  // （別商品候補等）なら、本命（strong）の競合として数えない。
  // 強い候補同士が噛み合わない場合だけ次回へ回す。
  var adopt = !!top.current &&
    ((top.count >= 2 && top.count > second) ||
     (top.count === 1 && top.strong &&
      Number(checkedCount || 0) >= 2 &&
      (second === 0 || !secondStrong || !secondCurrent197)));
  return { key: top.key, count: top.count, second: second,
    secondKey: ranked.length > 1 ? ranked[1].key : '',
    secondStrong: secondStrong, secondCurrent: secondCurrent197,
    strong: top.strong, current: top.current, adopt: adopt,
    reason: adopt
      ? (top.count >= 2 ? '一致数が最多' : '本命を別経路で確認し競合なし')
      : (second >= top.count ? '噛み合わないため次回へ'
        : '確認した経路が足りないため次回へ') };
}
function enrichOneGoods_(goods) {
  var prevImageStatus201 = imageStatusOf_(goods);
  Logger.log('補完開始: ' + goods.name +
    ' 画像状態=' + prevImageStatus201 +
    ' 経路=' + Number(goods.imageRoute || 0));
  var infoMissing = coreMissingInfoFields_(goods);
  var imageMissing = imageNeedsWork_(goods);
  // v118: 経路は不足している項目のうち最も手前から始める。情報側の
  // 経路だけ進んでいると、画像の経路を第一手（商品名そのまま）へ
  // 戻しても max で打ち消され、狭い検索語ばかり試す形になっていた。
  var routeCandidates = [];
  if (infoMissing.length) routeCandidates.push(Number(goods.infoRoute || 0));
  if (imageMissing) routeCandidates.push(Number(goods.imageRoute || 0));
  var routeIndex = routeCandidates.length
    ? Math.min.apply(null, routeCandidates) : 0;
  var page = null;
  var nextRoute = routeIndex + 1;
  var deferredAtStart137 = fetchDeferredCount_();

  var patch = {};
  var added = [];
  var addedProvenance = {};
  // v178: 候補は即採用せず、経路ごとに集めて見比べる。
  var consensusStored178 = (provenanceEntry_(goods, 'imageUrl') || {})
    .consensus178 || {};
  var consensusCutoff178 = Date.now() - 14 * 24 * 60 * 60 * 1000;
  var consensusVotes178 = (Array.isArray(consensusStored178.votes)
    ? consensusStored178.votes : []).filter(function (v) {
      return v && v.field && v.key &&
        new Date(v.at || 0).getTime() >= consensusCutoff178;
    }).map(function (v) {
      return Object.assign({}, v, { current: false });
    });
  var consensusChecked178 = {};
  (Array.isArray(consensusStored178.checkedRoutes)
    ? consensusStored178.checkedRoutes : []).forEach(function (c) {
      var route178 = typeof c === 'string' ? c : c && c.route;
      var at178 = typeof c === 'string' ? Date.now()
        : new Date(c && c.at || 0).getTime();
      if (route178 && at178 >= consensusCutoff178) {
        consensusChecked178[route178] = at178;
      }
    });
  var consensusDecisions178 = {};
  function markChecked178_(route) {
    if (route) consensusChecked178[route] = Date.now();
  }
  function collectDecision178_(route, decision, pageUrl, pageTitle) {
    if (!decision || !decision.fields) return;
    markChecked178_(route);
    // v186: 購入店の商品ページ（sourceUrl）そのものの主画像は、
    // 注文・メール由来の商品リンクと検索経路の2つで確かめた形。
    // 他経路が429で確認できなくても、本命を次回へ回し続けない。
    if (decision.fields.imageUrl && pageUrl && goods.sourceUrl &&
        canonicalDetailKey169_(pageUrl) ===
          canonicalDetailKey169_(goods.sourceUrl)) {
      markChecked178_('source-page186');
    }
    // v197: 購入店の商品詳細ページそのものの主画像は、注文由来の
    // 店・商品リンクとページ確認の2つで確かめた形にする。検索・
    // 画像検索・Geminiが後回しでも、確認経路不足で本命を止めない。
    if (decision.fields.imageUrl && pageUrl &&
        isProductDetailUrl143_(pageUrl)) {
      var shopDom197 = shopDomainFor_(goods.shop);
      var cand197 = normalizeText_((provenanceEntry_(goods, 'sourceUrl') || {})
        .candidatePageUrl172);
      if ((shopDom197 && urlHost_(pageUrl).indexOf(shopDom197) >= 0) ||
          (cand197 && canonicalDetailKey169_(pageUrl) ===
            canonicalDetailKey169_(cand197))) {
        markChecked178_('order-shop197');
      }
    }
    Object.keys(decision.fields).forEach(function (field) {
      var value = decision.fields[field];
      if (value === undefined || value === null || value === '') return;
      var key = consensusValueKey178_(field, value, decision);
      var prov = decision.provenance && decision.provenance[field] || {};
      var strong = field === 'imageUrl'
        ? !!(prov.imageWorkEvidence175 && prov.imageFingerprint)
        : true;
      var sourceKey = canonicalDetailKey169_(pageUrl || prov.origin || '') ||
        route;
      consensusVotes178 = consensusVotes178.filter(function (v) {
        return !(v.current && v.route === route && v.field === field &&
          v.sourceKey === sourceKey);
      });
      consensusVotes178.push({
        route: route, sourceKey: sourceKey, field: field, key: key,
        strong: strong, current: true, at: new Date().toISOString(),
        pageUrl: normalizeText_(pageUrl || prov.origin || '').slice(0, 300)
      });
      consensusDecisions178[field + '|' + key] = {
        decision: decision, pageUrl: pageUrl || prov.origin || '',
        pageTitle: pageTitle || '', route: route
      };
      Logger.log('見比べ178: ' + goods.name + ' 経路=' + route +
        ' 項目=' + field + ' 候補=' +
        String(field === 'imageUrl' ? value : key).slice(0, 120));
    });
  }
  function fieldWinner178_(field) {
    return consensusWinner178_(
      consensusVotes178.filter(function (v) { return v.field === field; }),
      Object.keys(consensusChecked178).length);
  }
  function consensusReady178_() {
    if (imageMissing && !fieldWinner178_('imageUrl').adopt) return false;
    return infoMissing.every(function (field) {
      return fieldWinner178_(field).adopt;
    });
  }
  function tryPage_(pageToTry, route178) {
    if (!pageToTry) return;
    page = pageToTry;
    // v179: 情報項目は特定済みページからだけ集める。作品名明記が無い
    // 候補ページは画像の見比べ候補にだけ使い、情報は入れない。
    if (missingInfoFields_(goods).length &&
        isIdentifiedProductPage_(goods, page)) {
      var missingBefore132 = missingInfoFields_(goods);
      var extracted = extractInfoFromPage_(goods, page);
      var infoDecision = admitWrite_(goods, extracted.candidate, 'search',
        extracted.evidence);
      // v132: このページが何も供給していない場合は商品リンクを採用
      // しない（後段ページで出典が食い違う形を止める）。同じページで
      // 画像が採用されれば、下の画像側で商品リンクがそろう。
      if (infoDecision.fields.sourceUrl &&
          !shouldAdoptSourceUrl132_(missingBefore132, infoDecision.changed)) {
        delete infoDecision.fields.sourceUrl;
        if (infoDecision.provenance) delete infoDecision.provenance.sourceUrl;
        infoDecision.changed = infoDecision.changed.filter(function (f) {
          return f !== 'sourceUrl';
        });
      }
      collectDecision178_(route178 || 'search', infoDecision,
        page.url, page.title);
    }
    if (imageNeedsWork_(goods)) {
      var imageDecision = pickImageFromPage_(goods, page, true);
      if (imageDecision) {
        collectDecision178_(route178 || 'search', imageDecision,
          page.url, page.title);
      }
    }
  }
  // v118: 特定できたページで画像・情報が入らなければ、試したページを
  // 除外して次の商品ページへ回し続ける（最大4ページ）。候補がある
  // だけで「埋められるページ」と止まり、採用判定・実物確認で落ちた
  // 先の別ページ（アニメイト・楽天ブックス等）へ届かない形を止める。
  var triedPageUrls = [];
  var simpleSearched164 = false;
  var searchFetched156 = 0;
  var searchTried160 = 0;
  var candidatePage157 = null;
  var totalReads157 = 0;
  var startRoute162 = routeIndex;
  // v167: 既知候補ページがある場合は、検索を待たずに先に開く。
  // 前は毎回まず商品名検索を全エンジンで回し、検索429・後回しと
  // 1件の枠消費で、既に特定できている候補ページを開く前に
  // 「取得後回し」で終わっていた。候補がある商品は手順の1番目
  // （検索）が済んでいるので、2番目（商品ページを開く）から始める。
  // 開けなければ候補として保持し、画像検索・別経路へ渡す。
  // 同じ商品名の検索を繰り返さないため、候補がある間は第一手の
  // 検索自体を飛ばし、続きは次の言い方・店内検索から行う。
  var knownUrls167 = imageMissing ? knownCandidateUrls167_(goods) : [];
  // v180: 前回までの見比べで本命・一致した候補ページを最初に開き直す。
  if (imageMissing) {
    consensusCandidateUrls180_(goods).forEach(function (u180) {
      if (!knownUrls167.some(function (x180) {
            return canonicalDetailKey169_(x180) ===
              canonicalDetailKey169_(u180);
          })) knownUrls167.unshift(u180);
    });
    knownUrls167 = knownUrls167.slice(0, 2);
  }
  // v181: 既知ページ・店内検索・商品名検索・画像検索を順番待ちに
  // せず、第一波として同時に開く。後段の各手順は保持した応答を
  // 使うため、検索で枠を使い切って店内検索へ届かない形にならない。
  if (imageMissing) {
    if (!FETCH_RUN_STATE) beginFetchRun_();
    FETCH_RUN_STATE.knownDetailUrls167 =
      FETCH_RUN_STATE.knownDetailUrls167 || {};
    knownUrls167.forEach(function (u181) {
      FETCH_RUN_STATE.knownDetailUrls167[u181] = true;
    });
    try {
      prefetchUrls181_(parallelFirstWaveUrls181_(goods, knownUrls167));
    } catch (e181) {
      Logger.log('同時並行181失敗: ' + goods.name + ' ' + e181);
    }
  }
  var knownCandidateTried167 = false;
  var knownReadableFailed176 = false;
  var knownIdentified176 = false;
  if (knownUrls167.length) {
    if (!FETCH_RUN_STATE) beginFetchRun_();
    FETCH_RUN_STATE.knownDetailUrls167 =
      FETCH_RUN_STATE.knownDetailUrls167 || {};
    knownUrls167.forEach(function (u167) {
      FETCH_RUN_STATE.knownDetailUrls167[u167] = true;
    });
    for (var ki167 = 0; ki167 < knownUrls167.length; ki167++) {
      if (consensusReady178_()) break;
      var knownUrl167 = knownUrls167[ki167];
      if (triedPageUrls.indexOf(knownUrl167) >= 0) continue;
      knownCandidateTried167 = true;
      triedPageUrls.push(knownUrl167);
      totalReads157++;
      Logger.log('既知候補を先に開く167: ' + goods.name + ' ' +
        knownUrl167);
      var knownPage167 = null;
      try { knownPage167 = readProductPage_(knownUrl167); }
      catch (e167) {}
      if (knownPage167) markChecked178_('known');
      if (!knownPage167) {
        // 403等で読めなくても候補として保持する（画像検索の出典
        // 一致・Gemini別経路の既知ページとして使う）。
        if (!candidatePage157) {
          candidatePage157 = { url: knownUrl167, title: '',
            text: '', images: [], links: [] };
        }
        continue;
      }
      if (!isIdentifiedProductPage_(goods, knownPage167) &&
          isIdentifiedProductPage_(goods, knownPage167, true)) {
        // v179: 作品名明記が無いだけの既知ページは、見比べ候補として
        // 主画像を集める。候補として保持・商品リンク化はしない。
        Logger.log('既知候補179: 作品名明記なし。見比べ候補として集める ' +
          knownUrl167);
        tryPage_(knownPage167, 'known');
        continue;
      }
      if (!isIdentifiedProductPage_(goods, knownPage167)) {
        knownReadableFailed176 = true;
        var failReason167 = identifyFailReason160_(goods, knownPage167);
        Logger.log('既知候補167: 商品ページ未確定 理由=' +
          failReason167 + ' 題名=' + knownPage167.title + ' ' +
          knownUrl167);
        if (/^(別作品明記|形違い|別判別語|種別違い)$/
            .test(failReason167)) {
          rememberRejectedPage165_(goods, knownUrl167, failReason167);
        } else if (!candidatePage157) {
          candidatePage157 = { url: knownUrl167,
            title: normalizeText_(knownPage167.title),
            text: normalizeText_(knownPage167.title),
            images: [], links: [] };
        }
        continue;
      }
      knownIdentified176 = true;
      // v172: 特定できた既知ページは次回へ残す。絵が入らなくても
      // 候補を捨てて次回検索429から始める形にしない。
      rememberCandidatePage172_(goods, knownUrl167, knownPage167.title);
      tryPage_(knownPage167, 'known');
      if (!candidatePage157) {
        candidatePage157 = { url: knownUrl167,
          title: normalizeText_(knownPage167.title),
          text: normalizeText_(knownPage167.title),
          images: [], links: [] };
      }
      // v172: 絵がまだ入っていなければ、残りの既知候補も開く。
      // 最初の特定ページで打ち切ると、主画像が採用できなかった
      // ページだけを毎回開いて同じ場所で止まる。
      if (consensusReady178_()) break;
    }
  }
  // v162: まず商品名そのままの検索→商品ページ→主画像→絵確認。
  // 検索できた場合は同じ検索を既存経路で繰り返さず、入らなければ
  // 次の言い方（経路の次の組）から既存経路を続ける。全エンジン
  // 後回しで一度も検索できなければ、既知ページ・店内検索へ回す。
  // v176: 既知候補があるだけで第一手（商品名そのままの検索）を永久に
  // 飛ばさない。既知候補が読めて別商品・未確定だったら、その候補は
  // 手順の1番目が済んだ根拠にならないので、同じ実行で商品名検索へ
  // 戻る。読めなかった候補（403等）は保持して別経路へ渡す形を守る。
  if (imageMissing && imageNeedsWork_(goods) && !consensusReady178_()) {
    try {
      var simple162 = simpleImagePage162_(goods);
      searchFetched156 += Number(simple162.searchFetched || 0);
      searchTried160 += Number(simple162.triedEngines || 0);
      totalReads157 += Number(simple162.reads157 || 0);
      if (simple162.candidatePage157) {
        candidatePage157 = simple162.candidatePage157;
      }
      if (simple162.page) {
        triedPageUrls.push(normalizeText_(simple162.page.url));
        if (isIdentifiedProductPage_(goods, simple162.page)) {
          rememberCandidatePage172_(goods, simple162.page.url,
            simple162.page.title);
        }
        tryPage_(simple162.page, 'search');
      }
      if (simple162.searchFetched > 0) markChecked178_('search');
      if (simple162.searchFetched > 0) {
        simpleSearched164 = true;
        startRoute162 = Math.max(routeIndex,
          SEARCH_ENGINES.length);
        nextRoute = Math.max(nextRoute, startRoute162);
      }
    } catch (eSimple162) {
      Logger.log('画像手順162失敗：' + goods.name + ' ' + eSimple162);
    }
  }
  // v164: 第一手（商品名検索→商品ページ→主画像）で検索できて
  // 特定ページ・候補まで届いたら、同じ実行で言い方を変えた検索を
  // 最大4回繰り返さない。候補が直接読めない店はGemini別経路
  // （urlContext）へ渡し、入らなければ次回に次の言い方へ回す。
  // 1件が枠を使い切って後ろの対象が開始されない形を止める。
  // 検索できても候補が無い場合だけ、言い方を変えて最大2回まで。
  // v165: 候補が見つかったことを進捗とみなして残りの経路を止める
  // 形（v164）が根本だった。候補が別商品・直接取得不可のままだと、
  // 次回も同じ候補を保持して同じ場所で止まり続けた。1件の読み取り・
  // 取得予算が既に枠を守っているため、候補の有無で経路を止めず、
  // 次の言い方・店内検索・読める別店ページへ進む。
  // v166: 候補ページが読めない・特定ページで絵が入らない場合は、
  // 言い方検索やGemini転記を繰り返す前に、商品名の画像検索で
  // 実在する主画像URLを正確に取る。入ればこの件は終わり。
  var imageSearch166 = { fetched: false, deferred: false };
  if (imageNeedsWork_(goods) && !consensusReady178_()) {
    try {
      imageSearch166 = imageSearchMainImage166_(goods,
        candidatePage157 ? candidatePage157.url : '');
      if (imageSearch166.fetched) markChecked178_('image-search');
      if (imageSearch166.decision) {
        var fb166 = imageSearch166.decision;
        collectDecision178_('image-search', fb166,
          fb166.provenance && fb166.provenance.imageUrl &&
            fb166.provenance.imageUrl.origin || '', '');
      }
    } catch (e166) {
      Logger.log('画像検索166失敗：' + goods.name + ' ' + e166);
    }
  }
  var maxPageAttempts164 = consensusReady178_() ? 0
    : imageNeedsWork_(goods) ? 2 : (simpleSearched164 ? 2 : 4);
  for (var pageAttempt = 0; pageAttempt < maxPageAttempts164;
       pageAttempt++) {
    if (pageAttempt > 0 &&
        !missingInfoFields_(goods).length && !imageNeedsWork_(goods)) break;
    // v182: 同時並行で開いた店内検索等の応答が残っていれば、
    // 枠切れでも読みに行く（開いたのに読まない形にしない）。
    if (fetchBudgetExhausted_() && !hasAnyPrefetched182_()) break;
    var resolvedPage = null;
    try {
      var resolved = resolveProductPageWithRoute_(goods,
        pageAttempt === 0 ? startRoute162 : nextRoute,
        pageAttempt > 0 || knownCandidateTried167, triedPageUrls);
      resolvedPage = resolved.page;
      if (resolved.candidatePage157) {
        // v172: 商品リンクの状態にかかわらず候補を次回へ残す。
        rememberCandidatePage172_(goods, resolved.candidatePage157.url,
          resolved.candidatePage157.title);
        if (!candidatePage157) {
          candidatePage157 = resolved.candidatePage157;
        }
      }
      totalReads157 += Number(resolved.reads157 || 0);
      searchFetched156 += Number(resolved.searchFetched || 0);
      searchTried160 += Number(resolved.searchTried || 0);
      if (resolvedPage || resolved.candidatePage157 ||
          Number(resolved.searchFetched || 0) > 0 ||
          Number(resolved.reads157 || 0) > 0) {
        markChecked178_('shop-search');
      }
      nextRoute = Math.max(nextRoute, resolved.nextRoute);
      if (pageAttempt > 0) nextRoute = Math.max(nextRoute, routeIndex + pageAttempt);
    } catch (e) {
      Logger.log('商品ページ取得失敗：' + goods.name + ' ' + e);
      break;
    }
    if (!resolvedPage) break;
    if (triedPageUrls.indexOf(normalizeText_(resolvedPage.url)) >= 0) break;
    triedPageUrls.push(normalizeText_(resolvedPage.url));
    if (isIdentifiedProductPage_(goods, resolvedPage)) {
      rememberCandidatePage172_(goods, resolvedPage.url, resolvedPage.title);
    }
    tryPage_(resolvedPage, 'shop-search');
    // v157: 1件で読み取り枠を使い切らない。特定できても埋まらない
    // ページを何枚も読むより、次回・他の対象へ枠を残す。
    if (totalReads157 >= MAX_PRODUCT_PAGE_READS_PER_STAGE) break;
  }
  // v157: 検索結果で特定できた候補は、商品リンクが未設定・一覧の
  // 場合だけ商品リンクとして保持する（手入力は守る）。次回は直接経路
  // と別経路がこのページから始まり、同じ検索を繰り返さない。
  // v159: 既に保持済みの候補を毎回「追加」として数えない。数えると
  // 経路が進まず、同じ候補保持を繰り返して正しいページへ進まない。
  if (candidatePage157 && imageNeedsWork_(goods)) {
    rememberCandidatePage172_(goods, candidatePage157.url,
      candidatePage157.title);
  }
  // v178: 候補ページは出典記録にだけ残し、見比べで勝つ前に
  // 商品リンクへ入れない。
  // v142: 直接取得で画像が入らなければ、Gemini別経路を1回だけ試す。
  // v164: 既知・候補ページがある場合（urlContextで読む）と、
  // 検索エンジンで一度も検索できなかった場合だけにする。
  // 検索できて候補が無かった商品をGemini検索でもう一度探すのは
  // 同じ処理の繰り返しで、枠と呼び出し回数を使うだけだった。
  // 次回に言い方を変えた検索へ回す。
  if (imageNeedsWork_(goods) && !consensusReady178_() &&
      (candidatePage157 || normalizeText_(goods.sourceUrl) ||
       searchFetched156 === 0)) {
    try {
      var geminiWasAvailable178 = geminiAvailable_(workerModel_());
      var fb142 = geminiImageFallback142_(goods,
        candidatePage157 ? candidatePage157.url : '');
      // v182: Gemini429で終わった経路は「確認した経路」に数えない。
      // 429の例外は下のcatchへ行くため、ここを通った場合だけ数える。
      if (geminiWasAvailable178) markChecked178_('gemini');
      if (fb142) {
        collectDecision178_('gemini', fb142,
          fb142.provenance && fb142.provenance.imageUrl &&
            fb142.provenance.imageUrl.origin || '', '');
      }
    } catch (e142) {
      if (e142 && e142.geminiWaitUntil) {
        // v182: Gemini429・503はGemini経路だけを次回へ回す。
        // 前は取得後回しとして記録し、直接経路（検索・店内検索・
        // 画像検索）まで含めた1件全体を後回しにしていた。検索・
        // 画像取得はGeminiを使わないため、全体の後回しには数えない。
        Logger.log((e142.gemini503 ? 'Gemini503' : 'Gemini429') +
          'のため画像別経路だけ次回: ' + goods.name +
          '（Google検索429とは別。直接経路は継続）');
      } else {
        Logger.log('画像補完別経路失敗：' + goods.name + ' ' + e142);
      }
    }
  }
  // v178: 見比べた結果、勝った項目だけ採用する。噛み合わない項目は
  // 入れずに次回へ回す。投票と確認した経路は次回へ残し、429等で
  // その回に確認できなかった経路は次回に確認する。
  var consensusFields178 = [];
  consensusVotes178.forEach(function (v) {
    if (consensusFields178.indexOf(v.field) < 0) {
      consensusFields178.push(v.field);
    }
  });
  consensusFields178.forEach(function (field) {
    var winner178 = fieldWinner178_(field);
    Logger.log('見比べ178判定: ' + goods.name + ' 項目=' + field +
      ' 一致=' + winner178.count + ' 競合=' + winner178.second +
      ' 競合key=' + (winner178.secondKey || '') +
      ' 競合strong=' + !!winner178.secondStrong +
      ' 競合今回=' + !!winner178.secondCurrent +
      ' 確認経路=' + Object.keys(consensusChecked178).join(',') +
      ' ' + (winner178.adopt ? '採用' : '次回へ') +
      ' 理由=' + winner178.reason);
    if (!winner178.adopt) return;
    var chosen178 = consensusDecisions178[field + '|' + winner178.key];
    if (!chosen178) return;
    // v186: 見比べの適用直前にも、主画像確認済みの完了画像を
    // 切り替えないことを確かめる（入口を全部塞ぐ）。
    if (field === 'imageUrl' &&
        imageComplete200_(goods) &&
        normalizeText_(goods.imageUrl) &&
        normalizeText_(goods.imageUrl) !==
          normalizeText_(chosen178.decision.fields.imageUrl)) return;
    var decision178 = chosen178.decision;
    patch[field] = decision178.fields[field];
    goods[field] = decision178.fields[field];
    if (field === 'imageUrl' && winner178.adopt) {
      // v201: 採用を通過した時点で明示的に imageStatus = 'done' を記録する。
      // 完了記録の工程を1つ設けることで、以後推測判定で未完了へ揺れない。
      patch.imageStatus = 'done';
      goods.imageStatus = 'done';
      var prevRejected201 = rejectedImageUrls152_(goods);
      decision178.provenance = decision178.provenance || {};
      decision178.provenance.imageUrl = Object.assign(
        {}, decision178.provenance.imageUrl || {},
        { imageCompleted184: true,
          completedAt201: new Date().toISOString(),
          imageMainKind197:
            (decision178.provenance.imageUrl || {}).imageMainKind197 ||
            (winner178.strong ? 'main' : 'consensus'),
          imageProcessVersion: 201,
          imageMainConfirmed186: true,
          rejectedImageUrls152: prevRejected201 });
    }
    if (field === 'imageUrl' && winner178.count >= 2) {
      // v179: 作品名明記が無い候補でも、独立した出典の一致数が最多で
      // 勝った場合は採用し、その一致を完了の根拠として残す。
      decision178.provenance = decision178.provenance || {};
      decision178.provenance.imageUrl = Object.assign(
        {}, decision178.provenance.imageUrl || {}, {
          imageConsensus179: { count: winner178.count,
            second: winner178.second,
            routes: Object.keys(consensusChecked178) }
        });
    }
    if (decision178.provenance && decision178.provenance[field]) {
      if (field === 'imageUrl') {
        // v201: 新しい画像を採用した時は古い provenance（旧og記録・redo情報・旧投票）を引き継がない。
        addedProvenance.imageUrl = Object.assign({}, decision178.provenance.imageUrl);
        goods.provenance = Object.assign({}, goods.provenance || {}, {
          imageUrl: addedProvenance.imageUrl
        });
      } else {
        addedProvenance[field] = Object.assign(
          {}, addedProvenance[field] || {}, decision178.provenance[field]);
        goods.provenance = Object.assign({}, goods.provenance || {}, {
          [field]: Object.assign({},
            provenanceEntry_(goods, field) || {},
            decision178.provenance[field])
        });
      }
    }
    if ((decision178.changed || []).indexOf(field) >= 0 &&
        added.indexOf(field) < 0) added.push(field);
    if (field === 'imageUrl' && chosen178.pageUrl &&
        !manualFieldSet_(goods).sourceUrl &&
        !isSnsUrl_(chosen178.pageUrl) &&
        normalizeText_(goods.sourceUrl) !==
          normalizeText_(chosen178.pageUrl)) {
      patch.sourceUrl = chosen178.pageUrl;
      goods.sourceUrl = chosen178.pageUrl;
      if (added.indexOf('sourceUrl') < 0) added.push('sourceUrl');
      addedProvenance.sourceUrl = Object.assign(
        {}, addedProvenance.sourceUrl || {}, {
          source: 'image-consensus178',
          evidence: normalizeText_(chosen178.pageTitle).slice(0, 300),
          origin: chosen178.pageUrl.slice(0, 300),
          at: new Date().toISOString()
        });
    }
  });
  if (patch.imageUrl) {
    // v201: 採用完了時は旧投票履歴をクリアしたクリーンな provenance を残す。
    addedProvenance.imageUrl = Object.assign(
      {}, addedProvenance.imageUrl || {}, {
        consensus178: { votes: [], checkedRoutes: [], at: new Date().toISOString() }
      });
  } else {
    addedProvenance.imageUrl = Object.assign(
      {}, provenanceEntry_(goods, 'imageUrl') || {},
      addedProvenance.imageUrl || {}, {
        consensus178: {
          votes: consensusVotes178.slice(-40),
          checkedRoutes: Object.keys(consensusChecked178).map(function (r) {
            return { route: r,
              at: new Date(consensusChecked178[r]).toISOString() };
          }),
          at: new Date().toISOString()
        }
      });
  }
  // v107: 取得予算・除外ホストで進めなかった分は試行に数えず、
  // 経路を回転させたうえで短い間隔で別経路・別クエリへ回す。
  var fetchWasDeferred = fetchDeferredCount_() > deferredAtStart137;
  // v137: 後回しで届かなかっただけなら経路（検索語）を消費しない。
  // 同じ第一手から次回（5分後）に別エンジン・別ホストで届かせる。
  // v143: 後回しで届かなかった場合も経路を先頭へ戻さない。
  // 戻すと毎回Google429の第一手から始まり、別エンジンへ進まない。
  // エンジンだけ1つ回し、同じ検索語を次回は別エンジンで試す。
  if (fetchWasDeferred && !added.length && !searchFetched156) {
    nextRoute = Math.max(routeIndex + 1,
      Math.min(nextRoute, routeIndex + SEARCH_ENGINES.length));
  }
  // v156: 未特定でも、実際に検索できた分は経路の進捗を捨てない。
  // 前は後回し（Google・DDG等）が混ざるだけで毎回同じ経路へ戻し、
  // site:検索や作品名＋商品名等の次の言い方へ永遠に進まなかった。
  // 一度も検索できていない（全エンジン後回し）場合だけ、同じ検索語を
  // エンジンだけ回して次回も試す（v147の形をその場合に限る）。
  if (!page && !added.length) {
    // v160: 全エンジンを試して429等で一度も検索できなかった場合は、
    // 同じ検索語をエンジンだけ回して繰り返さず、次の言い方へ進む。
    // 言い方は循環するので第一手も後で再び試される。
    nextRoute = searchFetched156 > 0
      ? Math.max(nextRoute, routeIndex + 1)
      : searchTried160 >= SEARCH_ENGINES.length
        ? (Math.floor(routeIndex / SEARCH_ENGINES.length) + 1) *
            SEARCH_ENGINES.length
        : nextRouteUnidentified147_(routeIndex);
  }
  // 項目ごとの次回時刻・経路。埋まった項目は完了、残りは回転して再試行
  var stillInfoMissing = coreMissingInfoFields_(goods);
  var stillImageMissing = imageNeedsWork_(goods);
  if (!stillInfoMissing.length) {
    patch.infoNextAt = null;
    patch.infoAttempts = 0;
  } else if (infoMissing.length && fetchWasDeferred && !page) {
    patch.infoRoute = nextRoute;
    patch.infoNextAt = minutesFromNow_(5);
  } else if (infoMissing.length) {
    var infoAttempts = Number(goods.infoAttempts || 0) + 1;
    patch.infoAttempts = infoAttempts;
    patch.infoRoute = nextRoute;
    patch.infoNextAt = minutesFromNow_(ENRICHMENT_BACKOFF_MINUTES[
      Math.min(infoAttempts - 1, ENRICHMENT_BACKOFF_MINUTES.length - 1)]);
  }
  if (!stillImageMissing) {
    patch.imageNextAt = null;
    patch.imageAttempts = 0;
  } else if (imageMissing && fetchWasDeferred) {
    patch.imageRoute = nextRoute;
    patch.imageNextAt = minutesFromNow_(5);
  } else if (imageMissing) {
    var imageAttempts = Number(goods.imageAttempts || 0) + 1;
    patch.imageAttempts = imageAttempts;
    patch.imageRoute = nextRoute;
    // v153: 画像なし・誤画像・疑わしい画像（rank0）は、試行が重なっても
    // 最大60分間隔で回し続ける（1日待ちで止めない）。回転で他を止めない。
    patch.imageNextAt = minutesFromNow_(
      imageBackoffMinutes152_(imageAttempts));
  }
  // v165: 別商品と確定したページの記憶を保存し、商品リンクに
  // 残っていたら外す（手入力は守る）。残すと毎回そのページから
  // 始まり、正しい商品ページへ進まない。
  if (goods._candidatePage172Changed) {
    var candEntry172 = provenanceEntry_(goods, 'sourceUrl') || {};
    addedProvenance.sourceUrl = Object.assign(
      {}, addedProvenance.sourceUrl || {}, {
        candidatePageUrl172: candEntry172.candidatePageUrl172 || '',
        candidatePageTitle172: candEntry172.candidatePageTitle172 || ''
      });
    delete goods._candidatePage172Changed;
  }
  if (goods._rejectedPage165Changed) {
    addedProvenance.sourceUrl = Object.assign(
      {}, addedProvenance.sourceUrl || {},
      { rejectedPageUrls165: rejectedPageUrls165_(goods) });
    delete goods._rejectedPage165Changed;
  }
  if (!manualFieldSet_(goods).sourceUrl &&
      normalizeText_(goods.sourceUrl) &&
      isRejectedPage165_(goods, goods.sourceUrl) &&
      !patch.imageUrl) {
    patch.sourceUrl = '';
    goods.sourceUrl = '';
  }
  if (goods._rejectedImage152Changed) {
    addedProvenance.imageUrl = Object.assign(
      {}, addedProvenance.imageUrl || {},
      { rejectedImageUrls152: rejectedImageUrls152_(goods) });
    delete goods._rejectedImage152Changed;
  }
  if (Object.keys(addedProvenance).length) {
    patch.provenance = Object.assign({}, goods.provenance || {},
      addedProvenance);
    Object.assign(goods, { provenance: patch.provenance });
  }
  // v159: 画像URLを採用したら、古い画像データ（imageData）の影を
  // 消す。残ると表示側が古い絵を優先し、採用したURLが画面に
  // 反映されない。手入力画像は採用自体が起きないため触れない。
  if (patch.imageUrl) patch.imageData = '';
  patch.searchRouteVersion = 101;
  patch.updatedAt = new Date();
  firestorePatch_('goods/' + encodeURIComponent(goods.id), patch);
  // v159: 採用した画像が実際に保存されたか読み戻して確かめる。
  // 食い違えば一度だけ書き直し、それでも駄目なら次回すぐ再試行に
  // して「採用したのに画面が変わらない」まま完了扱いにしない。
  if (patch.imageUrl) {
    try {
      var readBack159 = firestoreGet_('goods/' +
        encodeURIComponent(goods.id));
      if (!readBack159 ||
          normalizeText_(readBack159.imageUrl) !==
            normalizeText_(patch.imageUrl) ||
          normalizeText_(readBack159.imageData)) {
        Logger.log('画像採用の読み戻し不一致: ' + goods.name +
          ' 採用=' + patch.imageUrl + ' 保存=' +
          (readBack159 ? normalizeText_(readBack159.imageUrl) : 'なし'));
        firestorePatch_('goods/' + encodeURIComponent(goods.id), {
          imageUrl: patch.imageUrl, imageData: '',
          imageStatus: prevImageStatus201,
          imageNextAt: new Date(), updatedAt: new Date()
        });
        patch.imageStatus = prevImageStatus201;
        patch.imageNextAt = new Date();
      }
    } catch (eRb159) {
      Logger.log('画像採用の読み戻し失敗: ' + goods.name + ' ' + eRb159);
    }
  }
  Object.assign(goods, patch);
  if (!added.length) {
    // v144: 後回しが起きていても、特定ページと拒否理由を隠さない。
    Logger.log('補完未取得: ' + goods.name +
      ' 理由=' + (fetchWasDeferred ? '取得後回し(' +
        (FETCH_RUN_STATE.deferredHosts || []).join(',') + ')' : '') +
      (page ? ' 特定ページ=' + page.url + ' 題名=' + page.title +
          (page._imageReject138 && page._imageReject138.length
            ? ' 拒否(' + page._imageReject138.slice(0, 4).join(' / ') + ')'
            : ' 拒否記録なし')
        : candidatePage157
          ? ' 特定候補(直接取得不可)=' + candidatePage157.url +
            ' 題名=' + candidatePage157.title
          : ' 商品ページ未特定') +
      ' 検索取得=' + searchFetched156 + ' 次回経路=' + nextRoute);
  }
  if (added.length) {
    // v132: 最後に試したページではなく、項目ごとに実際に供給した
    // ページ（provenance.origin）をログに出す。
    Logger.log('変更：' + goods.name + ' 経路=search/image ' +
      added.map(function (field) {
        var prov = addedProvenance[field];
        return field + '=' + formatLogValue_(patch[field]) +
          (prov && prov.evidence
            ? ' 「' + prov.evidence.slice(0, 120) + '」' : '') +
          (prov && prov.origin ? ' 出典=' + prov.origin : '');
      }).join(', '));
  }
  return true;
}

/* ============================== 通知 ============================== */

function getNotificationSettings_() {
  var doc = firestoreGet_('settings/app') || {};
  var lead = doc.notificationLead || {};
  return {
    enabled: doc.notificationsEnabled !== false,
    saleStart: normalizeLead_(lead.saleStart, { hours: 1 }),
    delivery: normalizeLead_(lead.delivery, { days: 1 }),
    local: normalizeLead_(lead.local, { days: 1 })
  };
}

function normalizeLead_(lead, fallback) {
  lead = lead || fallback;
  return {
    years: Number(lead.years || 0),
    months: Number(lead.months || 0),
    days: Number(lead.days || 0),
    hours: Number(lead.hours || 0),
    minutes: Number(lead.minutes || 0)
  };
}

function shiftLead_(date, lead, sign) {
  var d = new Date(date.getTime());
  d.setFullYear(d.getFullYear() + sign * lead.years);
  d.setMonth(d.getMonth() + sign * lead.months);
  d.setDate(d.getDate() + sign * lead.days);
  d.setHours(d.getHours() + sign * lead.hours);
  d.setMinutes(d.getMinutes() + sign * lead.minutes);
  return d;
}

/**
* リマインド時刻になった通知を1件送る（販売開始・配送予定・現地日時）。
* グッズごとの reminderMinutes があればそちら、無ければ設定の既定。
* 送ったら true。
*/
function sendDueNotifications_() {
  var settings = getNotificationSettings_();
  if (!settings.enabled) return false;
  var now = new Date();
  var targets = [
    { type: 'saleStart', field: 'saleStartAt', lead: settings.saleStart,
      title: '発売日', statuses: ['planned'] },
    { type: 'delivery', field: 'deliveryDate', lead: settings.delivery,
      title: '配送予定', statuses: ['waiting'] },
    { type: 'local', field: 'localDateTime', lead: settings.local,
      title: '現地の予定', statuses: ['planned', 'purchased'] }
  ];

  for (var ti = 0; ti < targets.length; ti++) {
    var target = targets[ti];
    // グッズごとのリマインド（最大1週間前）でも拾えるよう検索範囲を広げる
    var upper = shiftLead_(now, target.lead, 1);
    var weekAhead = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
    if (weekAhead > upper) upper = weekAhead;
    var lower = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    var goodsList = firestoreQueryRange_('goods', target.field, lower, upper);

    for (var gi = 0; gi < goodsList.length; gi++) {
      var goods = goodsList[gi];
      if (goods.deletedAt) continue;
      if (target.statuses.indexOf(goods.status) < 0) continue;
      var eventAt = goods[target.field];
      if (!(eventAt instanceof Date)) continue;
      var lead = target.lead;
      if (goods.reminderMinutes !== undefined && goods.reminderMinutes !== null) {
        if (Number(goods.reminderMinutes) < 0) continue; // リマインドなし
        lead = { years: 0, months: 0, days: 0, hours: 0,
          minutes: Number(goods.reminderMinutes) };
      }
      if (shiftLead_(eventAt, lead, -1) > now) continue;
      if (goods.notificationSent && goods.notificationSent[target.type]) continue;
      if (goods.notificationRetryAt && goods.notificationRetryAt[target.type] &&
        new Date(goods.notificationRetryAt[target.type]).getTime() > Date.now()) {
        continue;
      }

      var devices = getSmartphoneDevices_();
      if (!devices.length) return false; // スマホ未登録なら他の工程を止めない
      var body = (goods.name || 'グッズ') + '　' + formatDateTime_(eventAt);
      var sent = 0;
      devices.forEach(function (device) {
          if (sendFcm_(device, target.title, body, goods.id)) sent++;
      });
      var patch = { updatedAt: new Date() };
      if (sent > 0) {
        patch['notificationSent.' + target.type] = new Date();
        Logger.log('通知送信：' + target.title + ' ' + (goods.name || goods.id));
      } else {
        patch['notificationRetryAt.' + target.type] = minutesFromNow_(30);
        Logger.log('通知送信失敗：' + target.title + ' ' + (goods.name || goods.id) +
          '（30分後に再試行）');
      }
      firestorePatch_('goods/' + encodeURIComponent(goods.id), patch);
      return true; // 通知も1回の実行で1件だけ
    }
  }
  return false;
}

function getSmartphoneDevices_() {
  return firestoreList_('devices').filter(function (device) {
      return device.fcmToken && device.platform === 'smartphone' &&
      device.notificationsEnabled !== false;
  });
}

function sendFcm_(device, title, body, goodsId) {
  var url = 'https://fcm.googleapis.com/v1/projects/' +
    encodeURIComponent(prop_(CONFIG_KEYS.FIREBASE_PROJECT_ID)) + '/messages:send';
  noteEssentialFetch189_();
  var response = UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + getGoogleAccessToken_() },
      payload: JSON.stringify({
        message: {
          token: device.fcmToken,
          notification: { title: title, body: body },
          data: { goodsId: String(goodsId || ''), type: 'goods-log' },
          webpush: { notification: { title: title, body: body } }
      }
    }),
      muteHttpExceptions: true
  });
  noteEssentialFetchSuccess192_();
  var code = response.getResponseCode();
  if (code >= 200 && code < 300) return true;
  var text = response.getContentText();
  Logger.log('FCM送信失敗 device=' + device.id + ' code=' + code + ' ' +
    text.slice(0, 300));
  if (text.indexOf('UNREGISTERED') !== -1 ||
    text.indexOf('registration-token-not-registered') !== -1) {
    firestorePatch_('devices/' + encodeURIComponent(device.id), {
        notificationsEnabled: false, updatedAt: new Date()
    });
  }
  return false;
}

function formatDateTime_(date) {
  return Utilities.formatDate(date, timeZone_(), 'M月d日 HH:mm');
}

/* ============================== メイン（5分トリガー） ============================== */

/**
* 順序: 通知 → 新着メール →（再試行・過去メール／情報検索・画像検索を5分ごとに交替）。
* 重い工程（メール1通 / 検索1件 / 過去メール1通）は最大2つ。
* 検索と反映は同じ工程で続ける。
*/
function runGoodsLogWorker() {
  var startedAt = Date.now();
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return; // 前回がまだ動いていれば何もしない
  try {
    beginFetchRun_();
    if (missingRequiredProperties_().length) return;
    if (PropertiesService.getScriptProperties()
      .getProperty(CONFIG_KEYS.RESET_IN_PROGRESS)) {
      Logger.log('リセット未完了のため通常workerを止めています。');
      return;
    }

    // 時刻が決まっている通知を先に送る
    sendDueNotifications_();

    var goodsList = null;
    // v110: 削除・掃除と画像補完は、実行時間の間引きやメール工程に
    // 奪われて止まらないよう毎回先に行う。
    goodsList = loadWorkerGoods_();
    runMaintenance_(goodsList);
    if (runtimeMsToday_() > DAILY_RUNTIME_SOFT_LIMIT_MS &&
      new Date().getMinutes() % 15 !== 0) {
      runEnrichmentStage_(goodsList, { skipMaintenance: true });
      return;
    }

    var doneStages = {};
    for (var stage = 0; stage < MAX_STAGES_PER_RUN; stage++) {
      if (stage > 0 && Date.now() - startedAt > SECOND_STAGE_START_LIMIT_MS) break;
      if (!runNextStage_(function () {
          if (!goodsList) goodsList = loadWorkerGoods_();
          return goodsList;
      }, doneStages, null, true)) break;
    }
  } catch (e) {
    Logger.log('runGoodsLogWorker error: ' + (e && e.stack ? e.stack : e));
  } finally {
    addRuntimeMs_(Date.now() - startedAt);
    lock.releaseLock();
  }
}

/**
* 優先順に工程を1つだけ行う。行ったら true。
* v126: 同じ工程を1回の実行で繰り返さず、メールと補完を
* 5分ごとに入れ替えて、過去メールが後回しになり続けない形にする。
*/
function runNextStage_(getGoodsList, doneStages, nowMs, maintenanceDone) {
  doneStages = doneStages || {};
  var order = stageOrder126_(nowMs || Date.now());
  for (var i = 0; i < order.length; i++) {
    var category = order[i];
    if (doneStages[category]) continue;
    doneStages[category] = true;
    if (category === 'enrichment') {
      if (runEnrichmentStage_(getGoodsList(),
          { skipMaintenance: !!maintenanceDone })) return true;
    } else if (!geminiAvailable_(workerModel_())) {
      continue;
    } else if (category === 'new') {
      if (processOneNewMail_()) return true;
    } else if (category === 'retry') {
      if (processOneRetryMail_()) return true;
    }
  }
  return false;
}

/** 再試行待ちメールを1通だけ処理する（手動実行）。 */
function retryFailedMail() {
  runManual_(function () {
      if (!processOneRetryMail_()) Logger.log('再試行できるメールはありません。');
  });
}

/** 情報・画像検索を1件だけ行う（手動実行）。 */
function enrichImportedGoods() {
  runManual_(function () {
      if (!runEnrichmentStage_(loadWorkerGoods_())) {
        Logger.log('補完対象はありません。');
    }
  });
}

function runManual_(fn) {
  if (PropertiesService.getScriptProperties()
    .getProperty(CONFIG_KEYS.RESET_IN_PROGRESS)) {
    Logger.log('リセット未完了のため実行しません。');
    return;
  }
  MANUAL_GEMINI_RUN = true;
  beginFetchRun_();
  var startedAt = Date.now();
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) { Logger.log('実行中です'); return; }
  try {
    fn();
  } finally {
    addRuntimeMs_(Date.now() - startedAt);
    lock.releaseLock();
  }
}

function runtimeMsToday_() {
  var props = PropertiesService.getScriptProperties();
  var today = Utilities.formatDate(new Date(), timeZone_(), 'yyyy-MM-dd');
  if (props.getProperty(CONFIG_KEYS.RUNTIME_DATE) !== today) return 0;
  return Number(props.getProperty(CONFIG_KEYS.RUNTIME_MS_TODAY) || 0);
}

function addRuntimeMs_(ms) {
  var props = PropertiesService.getScriptProperties();
  var today = Utilities.formatDate(new Date(), timeZone_(), 'yyyy-MM-dd');
  var total = props.getProperty(CONFIG_KEYS.RUNTIME_DATE) === today
  ? Number(props.getProperty(CONFIG_KEYS.RUNTIME_MS_TODAY) || 0) + ms
  : ms;
  props.setProperty(CONFIG_KEYS.RUNTIME_DATE, today);
  props.setProperty(CONFIG_KEYS.RUNTIME_MS_TODAY, String(total));
}

/* ============================== HTML小物 ============================== */

function decodeHtmlEntities_(text) {
  return String(text || '')
  .replace(/&amp;/g, '&')
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"')
  .replace(/&#0?39;/g, "'")
  .replace(/&nbsp;/g, ' ')
  .replace(/&#(\d+);/g, function (m, code) {
      return String.fromCharCode(Number(code));
  });
}

function stripHtml_(html) {
  return decodeHtmlEntities_(String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' '))
  .replace(/[ \t　]+/g, ' ')
  .replace(/\n\s*\n+/g, '\n')
  .trim();
}

// Nodeでの模擬テスト用（Apps Scriptでは module が無いので何もしない）
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    admitWrite_: admitWrite_,
    resetImageRoutes187_: resetImageRoutes187_,
    knownPlacesFromGoods_: knownPlacesFromGoods_,
    resolveKnownPlace_: resolveKnownPlace_,
    findTarget_: findTarget_,
    nameCompatible_: nameCompatible_,
    nameCore_: nameCore_,
    renameAllowed_: renameAllowed_,
    workCompatible_: workCompatible_,
    restoreKnownDamage92_: restoreKnownDamage92_,
    knownDamagePatch92_: knownDamagePatch92_,
    userApprovedDelete94_: userApprovedDelete94_,
    isGenericGoodsName_: isGenericGoodsName_,
    saleDatePeriodEndSuspect_: saleDatePeriodEndSuspect_,
    dateAlsoPeriodEnd_: dateAlsoPeriodEnd_,
    isUsableImageSize_: isUsableImageSize_,
    deliveryEvidenceOk_: deliveryEvidenceOk_,
    deliveryTextOk_: deliveryTextOk_,
    purchaseEvidenceOk_: purchaseEvidenceOk_,
    quoteInBody_: quoteInBody_,
    dateBinding_: dateBinding_,
    orderNumberInMail_: orderNumberInMail_,
    ensureTicketName_: ensureTicketName_,
    missingInfoFields_: missingInfoFields_,
    needsEnrichment_: needsEnrichment_,
    gemini429BackoffMinutes_: gemini429BackoffMinutes_,
    deterministicPrice_: deterministicPrice_,
    deterministicSaleStart_: deterministicSaleStart_,
    isIdentifiedProductPage_: isIdentifiedProductPage_,
    existingImageVerdict_: existingImageVerdict_,
    isPlaceholderImage_: isPlaceholderImage_,
    isGenericImageEndpoint_: isGenericImageEndpoint_,
    productPageQueries_: productPageQueries_,
    searchRoutePlan_: searchRoutePlan_,
    parseSearchResults_: parseSearchResults_,
    rankSearchResults_: rankSearchResults_,
    extractPageImages_: extractPageImages_,
    imageCandidateOk_: imageCandidateOk_,
    imageCandidateDecision_: imageCandidateDecision_,
    imageBindingStrength_: imageBindingStrength_,
    existingImageBindingStrength_: existingImageBindingStrength_,
    pickEnrichmentTarget_: pickEnrichmentTarget_,
    pageCanFillMissing_: pageCanFillMissing_,
    resolveProductPageWithRoute_: resolveProductPageWithRoute_,
    mailRecreatesDeleted_: mailRecreatesDeleted_,
    mailOrderEvidence_: mailOrderEvidence_,
    deterministicMailItems_: deterministicMailItems_,
    normalizeMailWork_: normalizeMailWork_,
    mailProcessOutcome_: mailProcessOutcome_,
    stageOrder126_: stageOrder126_,
    deterministicExtracted_: deterministicExtracted_,
    deterministicMailType_: deterministicMailType_,
    statusFromMail_: statusFromMail_,
    classifyPurchaseMethod_: classifyPurchaseMethod_,
    repairTicketWaitingStatus129_: repairTicketWaitingStatus129_,
    advanceShippedWaiting130_: advanceShippedWaiting130_,
    shippedMailDate_: shippedMailDate_,
    SHIPPED_TO_PURCHASED_DAYS: SHIPPED_TO_PURCHASED_DAYS,
    filterMailMessagesInRange_: filterMailMessagesInRange_,
    senderShopName_: senderShopName_,
    productNameVariants_: productNameVariants_,
    extractPageLinks_: extractPageLinks_,
    promisingPageLinks_: promisingPageLinks_,
    shouldAdoptSourceUrl132_: shouldAdoptSourceUrl132_,
    sourceTitleMismatch132_: sourceTitleMismatch132_,
    productTypes_: productTypes_,
    productTypeMismatch_: productTypeMismatch_,
    productTypeConflict_: productTypeConflict_,
    isSearchEngineHost_: isSearchEngineHost_,
    cleanupLabelWork_: cleanupLabelWork_,
    repairCategoryWork133_: repairCategoryWork133_,
    pageHasPrice133_: pageHasPrice133_,
    shopSearchUrls135_: shopSearchUrls135_, goodsCompletion145_: goodsCompletion145_, configuredWorkerModel_: configuredWorkerModel_, resolveModelFromList_: resolveModelFromList_, isProductDetailUrl143_: isProductDetailUrl143_, detailUrlVariants143_: detailUrlVariants143_, geminiImageFallback142_: geminiImageFallback142_, isListPage140_: isListPage140_, isGenericStorePage139_: isGenericStorePage139_, fetchDeferredCount_: fetchDeferredCount_, noteFetchDeferred_: noteFetchDeferred_, labelHasForeignDiscriminator137_: labelHasForeignDiscriminator137_, labelForeignButIdentified193_: labelForeignButIdentified193_, otherProductVerdict193_: otherProductVerdict193_,
    distinctiveNameTokens136_: distinctiveNameTokens136_, shortProductQuery136_: shortProductQuery136_,
    imageLabelOverlapsGoods136_: imageLabelOverlapsGoods136_,
    isLabelWork_: isLabelWork_,
    imageNeedsWork_: imageNeedsWork_,
    SEARCH_ENGINES: SEARCH_ENGINES,
    jstParts_: jstParts_,
    jstDateOnly_: jstDateOnly_,
    parseCandidateDate_: parseCandidateDate_,
    geminiDailyLimit_: geminiDailyLimit_,
    geminiMinIntervalMs_: geminiMinIntervalMs_,
    nextRouteUnidentified147_: nextRouteUnidentified147_,
    detailBypassesBlock147_: detailBypassesBlock147_,
    MAX_STAGES_PER_RUN: MAX_STAGES_PER_RUN,
    hostFromUrl_: hostFromUrl_,
    fetchGuardDecision_: fetchGuardDecision_, fetchRole194_: fetchRole194_, fetchBlockKey194_: fetchBlockKey194_, blockFetchHost_: blockFetchHost_, readFetchBlockedHosts_: readFetchBlockedHosts_,
    FETCH_BUDGET_MS_PER_RUN: FETCH_BUDGET_MS_PER_RUN,
    FETCH_RUN_SOFT_LIMIT_MS: FETCH_RUN_SOFT_LIMIT_MS,
    imageContentFingerprint151_: imageContentFingerprint151_,
    placeholderProbeUrl151_: placeholderProbeUrl151_,
    imageUrlVariants151_: imageUrlVariants151_,
    verifyImageContent151_: verifyImageContent151_,
    userApprovedDelete152_: userApprovedDelete152_, householdGoodsName196_: householdGoodsName196_, userApprovedDelete196_: userApprovedDelete196_,
    exactImageUrlFromPage152_: exactImageUrlFromPage152_,
    imageFileName152_: imageFileName152_,
    isRejectedImage152_: isRejectedImage152_,
    rememberRejectedImage152_: rememberRejectedImage152_,
    rejectedImageUrls152_: rejectedImageUrls152_,
    imageBackoffMinutes152_: imageBackoffMinutes152_,
    distinctiveLabelEvidence148_: distinctiveLabelEvidence148_,
    geminiFallbackBinding156_: geminiFallbackBinding156_,
    beginEnrichmentItem158_: beginEnrichmentItem158_,
    itemFetchBudgetExhausted158_: itemFetchBudgetExhausted158_,
    globalFetchBudgetExhausted158_: globalFetchBudgetExhausted158_,
    FETCH_BUDGET_MS_PER_ITEM158: FETCH_BUDGET_MS_PER_ITEM158,
    searchResultCandidate157_: searchResultCandidate157_,
    variantConflict159_: variantConflict159_,
    samePictureAsExisting159_: samePictureAsExisting159_,
    identifyFailReason160_: identifyFailReason160_,
    normalizeFetchUrl195_: normalizeFetchUrl195_, fetchCountRemaining188_: fetchCountRemaining188_, reserveFetch188_: reserveFetch188_, noteUrlFetchQuota188_: noteUrlFetchQuota188_, noteEssentialFetchSuccess192_: noteEssentialFetchSuccess192_, FETCH_COUNT_PER_ITEM188: FETCH_COUNT_PER_ITEM188, fetchAllocation190_: fetchAllocation190_, fetchRunsLeft190_: fetchRunsLeft190_, runFetchAllowance190_: runFetchAllowance190_, enrichStartPerRun190_: enrichStartPerRun190_, URLFETCH_DAILY_LIMIT189: URLFETCH_DAILY_LIMIT189, COMPLEMENT_FETCH_DAILY_LIMIT191: COMPLEMENT_FETCH_DAILY_LIMIT191, readDailyFetchCounts191_: readDailyFetchCounts191_, ESSENTIAL_FETCH_PER_RUN189: ESSENTIAL_FETCH_PER_RUN189, essentialReserveRemaining189_: essentialReserveRemaining189_, dailyFetchRemaining189_: dailyFetchRemaining189_, noteEssentialFetch189_: noteEssentialFetch189_, imageMainCheck186_: imageMainCheck186_, imageComplete200_: imageComplete200_, mainImageCandidate186_: mainImageCandidate186_, imageSuspect184_: imageSuspect184_, startGuaranteeTargets183_: startGuaranteeTargets183_, firstWaveUrls183_: firstWaveUrls183_, prefetchAllFirstWaves183_: prefetchAllFirstWaves183_, budgetBlocks182_: budgetBlocks182_, hasAnyPrefetched182_: hasAnyPrefetched182_, prefetchUrls181_: prefetchUrls181_, hasPrefetched181_: hasPrefetched181_, parallelFirstWaveUrls181_: parallelFirstWaveUrls181_, consensusCandidateUrls180_: consensusCandidateUrls180_, consensusWinner178_: consensusWinner178_, consensusValueKey178_: consensusValueKey178_, imageSearchPageCheck177_: imageSearchPageCheck177_, workEvidence175_: workEvidence175_, rememberCandidatePage172_: rememberCandidatePage172_, imageSearchEngines170_: imageSearchEngines170_, canonicalDetailKey169_: canonicalDetailKey169_, identifiedByProvenance169_: identifiedByProvenance169_, imageSearchQueries168_: imageSearchQueries168_, knownCandidateUrls167_: knownCandidateUrls167_, parseImageSearchResults166_: parseImageSearchResults166_, imageSearchBinding166_: imageSearchBinding166_,
    rejectedPageUrls165_: rejectedPageUrls165_,
    isRejectedPage165_: isRejectedPage165_,
    rememberRejectedPage165_: rememberRejectedPage165_,
    simpleImagePage162_: simpleImagePage162_,
    imageStatusOf_: imageStatusOf_,
    coreMissingInfoFields_: coreMissingInfoFields_,
    buildImageStatusPatch_: buildImageStatusPatch_,
    markGoodsImageRedo_: markGoodsImageRedo_,
    markGoodsImageDone_: markGoodsImageDone_,
    initializeImageStatusOnce: initializeImageStatusOnce
  };
}
