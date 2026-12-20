/**
* Goods Log - Apps Script background worker
*
* 役割:
* - 5分おきに Gmail の注文・発送・到着メールを確認し、Firestore へ反映する
* - 販売開始 / 配送予定 / 現地予定の通知時刻になったら FCM でスマホへ通知する
* - 秘密情報はコードに書かず Script Properties に保存する
*
* Firestore schema (フロント側と共有する契約):
* users/{USER_UID}/goods/{goodsId}
* users/{USER_UID}/settings/app
* users/{USER_UID}/devices/{deviceId} { fcmToken, platform: "smartphone", notificationsEnabled}
* users/{USER_UID}/pendingConfirmations/{id} 重複の確認待ち
* users/{USER_UID}/processedMails/{mailId} 処理済みメール
* users/{USER_UID}/resetBackups/{backupId}/... リセット前の復元用バックアップ
*/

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
TIME_ZONE: 'TIME_ZONE',
PAST_SCAN_DAYS: 'PAST_SCAN_DAYS',
LAST_GMAIL_CHECK_EPOCH: 'LAST_GMAIL_CHECK_EPOCH',
PAST_SCAN_BEFORE_EPOCH: 'PAST_SCAN_BEFORE_EPOCH',
RUNTIME_DATE: 'RUNTIME_DATE',
RUNTIME_MS_TODAY: 'RUNTIME_MS_TODAY',
WORKER_NEXT_CATEGORY: 'WORKER_NEXT_CATEGORY',
WORKER_NEXT_MAIL_KIND: 'WORKER_NEXT_MAIL_KIND',
SLOW_FETCH_HOSTS: 'SLOW_FETCH_HOSTS',
RESET_IN_PROGRESS: 'RESET_IN_PROGRESS',
RESET_BACKUP_ID: 'RESET_BACKUP_ID',
RESET_STARTED_AT: 'RESET_STARTED_AT',
RESET_LAST_BACKUP_ID: 'RESET_LAST_BACKUP_ID',
RESET_MANIFEST_CREATED: 'RESET_MANIFEST_CREATED'
};

var MAX_MAILS_PER_RUN = 5;
var MAX_RUNTIME_MS_PER_RUN = 60 * 1000; // 新しい重い工程を始める期限。1工程の外部取得が長引いても360秒上限から余裕を残す
var MAX_STAGES_PER_RUN = 2;
var DAILY_RUNTIME_TARGET_MS = 70 * 60 * 1000; // Apps Scriptの1日実行時間枠（約90分）を使い切らない配分目標
var DAILY_RUNTIME_SOFT_LIMIT_MS = 75 * 60 * 1000; // ここを超えたら通知以外は15分に1回へ間引く
var DEFAULT_WORKER_MODEL = 'gemini-3.5-flash-lite';
var WORKER_GEMINI_DAILY_LIMIT = 120; // 従来の自前上限144回から24回分を予備として残す
var WORKER_GEMINI_INTERVAL_MS = 10 * 60 * 1000; // 最小間隔。残り回数の配分でこれより長くなる場合がある
var MIN_IMAGE_MAX_DIMENSION = 300;
var MIN_IMAGE_MIN_DIMENSION = 180;
var MANUAL_GEMINI_RUN = false;
var WORKER_STARTED_AT_MS = 0; // goods-log74: 検索→反映を同じ実行で続けるか判断する
var WORKER_STAGE_BUDGET_LEFT = 0; // 1回最大2工程。検索と反映の組で2工程分を使う
var PAIRED_INSERT_START_LIMIT_MS = 120 * 1000; // 反映工程を始める期限。360秒上限まで240秒残す
var GEMINI_MODEL_CHECK_MS = 24 * 60 * 60 * 1000;
var GEMINI_KNOWN_SUCCESSORS = { 'gemini-4-hydrogen': 'gemini-helium' };
var GEMINI_MODEL_RESOLUTION_ = null;
var MAIL_SEARCH_TERMS = [
'注文', 'ご注文', '発送', '配送', '配達', 'お届け', '到着',
'予約', '受注', '当選', '抽選', '支払い', '申込', '申し込み', '申込み',
'チケット', '入場', '交換', '発券', '受取', '受け取り', '店頭',
'order', 'shipped', 'shipping', 'delivery', 'delivered',
'reservation', 'ticket', 'lottery', 'payment'
];

/* ============================== 初期設定 ============================== */

/**
* 初回に1回だけ手動実行する。
* - 既存の runGoodsLogWorker トリガーを消して、5分おきに作り直す
* - 任意プロパティの既定値を入れる（秘密情報は入れない）
*/
function setup() {
var props = PropertiesService.getScriptProperties();
var defaults = {};
defaults[CONFIG_KEYS.GEMINI_MODEL] = 'gemini-2.5-flash';
defaults[CONFIG_KEYS.GEMINI_WORKER_MODEL] = DEFAULT_WORKER_MODEL;
defaults[CONFIG_KEYS.TIME_ZONE] = 'Asia/Tokyo';
defaults[CONFIG_KEYS.PAST_SCAN_DAYS] = '180';
Object.keys(defaults).forEach(function (key) {
if (!props.getProperty(key)) props.setProperty(key, defaults[key]);
});
if (!props.getProperty(CONFIG_KEYS.LAST_GMAIL_CHECK_EPOCH)) {
// 初回は「今から先」だけを見る。過去分は scanPastUndeliveredMail() で別途。
props.setProperty(CONFIG_KEYS.LAST_GMAIL_CHECK_EPOCH, String(Math.floor(Date.now() / 1000)));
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
Logger.log('README.md の一覧を見て設定してください。');
} else {
Logger.log('必須プロパティは揃っています。validateConfig() で接続確認できます。');
}
}

/** 設定と接続（Firestore / FCM用トークン取得）を確認する。メールは処理しない。 */
function validateConfig() {
var missing = missingRequiredProperties_();
if (missing.length) {
Logger.log('未設定: ' + missing.join(', '));
return { ok: false, missing: missing};
}
var token = getGoogleAccessToken_();
Logger.log('サービスアカウントのアクセストークン取得: ' + (token? 'OK': 'NG'));
var settings = getNotificationSettings_();
Logger.log('通知設定: ' + JSON.stringify(settings));
resolveGeminiModels_(true);
var worker = workerModel_();
Logger.log('日常裏処理モデル: ' + worker + '（本日 ' + geminiUsageToday_(worker) + '/' + WORKER_GEMINI_DAILY_LIMIT + '回）');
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

/* ============================== メイン ============================== */

/** 5分おきトリガーの入口。重い工程は1回の実行で1つだけ行う。 */
function runGoodsLogWorker() {
var startedAt = Date.now();
var lock = LockService.getScriptLock();
if (!lock.tryLock(1000)) return; // 前回がまだ動いていれば何もしない
try {
if (missingRequiredProperties_().length) return;
if (PropertiesService.getScriptProperties().getProperty(CONFIG_KEYS.RESET_IN_PROGRESS)) {
Logger.log('リセット中またはリセット未完了のため、通常workerを止めています。resetImportedGoodsAndReimport() を再実行してください。');
return;
}

// 時刻が決まっている通知だけを優先する。実行時間の配分で間引く場合も
// 通知確認だけは5分おきに続ける。
if (sendDueNotifications_(startedAt)) return;

// Apps Scriptの1日実行時間枠を使い切らないよう、その日の経過割合に
// 対して実行時間が先行しすぎていたら、重い工程は15分に1回へ間引く。
// 10分の先行は許容し、通常の短い実行では止まらない。
if (!runtimePacingAllowsStage_() && new Date().getMinutes() % 15 !== 0) {
return;
}

// メール → 画像 → 情報 → 過去メールを公平に回す。新着・再試行メールが
// Gemini枠を占有して、画像・情報補完へ順番が回らない状態を防ぐ。
// goods-log71で最大4工程・240秒まで広げたが、外部ページ取得が長引くと
// 360秒タイムアウトと1日実行時間枠の両方を圧迫する。goods-log73では
// 最大2工程とし、2工程目は45秒以内に終わった場合だけ始める。
// goods-log74: 「検索して、入れる」を1組にする。候補が揃ったら
// 次のGemini枠は必ず判定・抽出（入れる工程）に使い、候補集めばかり
// 回らないようにする。集めた直後にGemini枠が空いていれば、同じ実行の
// 2工程目としてそのまま入れる。枠が空いていなければ、新しい検索は
// せずに反映待ちを優先する（候補の山を作らない）。
WORKER_STARTED_AT_MS = startedAt;
WORKER_STAGE_BUDGET_LEFT = MAX_STAGES_PER_RUN;
for (var stageCount = 0; stageCount < MAX_STAGES_PER_RUN; stageCount++) {
if (WORKER_STAGE_BUDGET_LEFT <= 0) break;
var stageStartLimitMs = stageCount === 0 ? MAX_RUNTIME_MS_PER_RUN : 45 * 1000;
if (Date.now() - startedAt > stageStartLimitMs) break;
if (!runNextRotationStage_()) break;
}
} catch (e) {
Logger.log('runGoodsLogWorker error: ' + (e && e.stack ? e.stack : e));
} finally {
addRuntimeMs_(Date.now() - startedAt);
lock.releaseLock();
}
}

function readyInsertKinds_(goodsList) {
return {
image: goodsList.some(function (g) {
return isImageMissing_(g) && String(g.name || '').trim() &&
!isGenericGoodsName_(g.name) &&
g.imageCandidates && g.imageCandidates.length;
}),
info: goodsList.some(function (g) {
return needsInfo_(g) && String(g.name || '').trim() &&
!isGenericGoodsName_(g.name) &&
(g.infoStage === 'link-ready' || g.infoStage === 'search-ready');
})
};
}

/**
 * goods-log74: 検索（候補集め）の直後に、同じ実行で判定・抽出まで
 * 続けて実際に入れる。1回最大2工程の予算内で、開始120秒以内で、
 * Gemini枠（1日120回・間隔10分以上・予備配分）が空いている場合だけ。
 * 枠が空いていなければ入れず、反映待ちとして次の枠を最優先にする。
 */
function tryPairedInsert_(kind, goods, sameMail) {
if (WORKER_STAGE_BUDGET_LEFT < 1) return false;
if (WORKER_STARTED_AT_MS &&
Date.now() - WORKER_STARTED_AT_MS > PAIRED_INSERT_START_LIMIT_MS) {
Logger.log('反映待ち：' + goods.name +
'（検索に時間がかかったため、反映は次の実行で最優先に行います）');
return false;
}
var stage = kind === 'image' ? 'image-selection' : 'info-extraction';
if (!geminiAvailable_(workerModel_(), stage)) {
Logger.log('反映待ち：' + goods.name +
'（Gemini枠が空いたら最優先で入れます。新しい検索はしません）');
return false;
}
WORKER_STAGE_BUDGET_LEFT--;
Logger.log('検索→反映：' + goods.name + '（同じ実行で続けて入れます）');
if (kind === 'image') runImageSelectionStage_(goods);
else if (kind === 'info-link') runInfoExtractionStage_(goods, sameMail || [goods]);
else runInfoSearchExtractionStage_(goods);
return true;
}

function runNextRotationStage_() {
WORKER_STAGE_BUDGET_LEFT--;
var categories = ['mail', 'image', 'info', 'past'];
var props = PropertiesService.getScriptProperties();
var saved = String(props.getProperty(CONFIG_KEYS.WORKER_NEXT_CATEGORY) || 'mail');
// goods-log22以前の数値（0=image, 1=info, 2=past）も読めるようにする。
var legacy = { '0': 'image', '1': 'info', '2': 'past' };
var startName = categories.indexOf(saved) >= 0 ? saved : (legacy[saved] || 'mail');
var start = categories.indexOf(startName);
var goodsList = null;

// goods-log26: Geminiが使える回は、候補が揃った画像判定・情報抽出を
// メール/過去メール抽出より先に行う。従来は候補収集がGemini待ちの枠を
// 埋め、回復したGemini枠を過去メールが毎回先に使うため、画像追加・
// 情報抽出へ順番が回らなかった（2026-12-20 00:05-00:30の実行で確認）。
// goods-log27: 間隔が切れる直前に判定へ入ると、候補が揃っていても
// 「Gemini待ち」扱いになることがあった。goods-log73では実行時間を
// 圧迫しないよう、15秒以内に切れる場合だけ待って判定・抽出する。
var readyModel = workerModel_();
var intervalWaitMs = geminiIntervalWaitMs_(readyModel);
goodsList = loadWorkerGoods_();
cleanInvalidDeliveryText_(goodsList);
var ready = readyInsertKinds_(goodsList);
var imageReady = ready.image;
var infoReady = ready.info;
if (imageReady || infoReady) {
if (!geminiAvailable_(readyModel) && intervalWaitMs <= 0) {
// goods-log74: 候補が揃っているのにGemini枠待ちの間は、別の商品の
// 候補集めもメール抽出も始めない。次の枠を反映に使うため、
// ここで止めて実行時間も節約する。
Logger.log('反映待ち：候補が揃った' +
(imageReady && infoReady ? '画像・情報' : imageReady ? '画像' : '情報') +
'があります（Gemini枠が空くまで新しい検索はしません）');
return false;
}
if (intervalWaitMs > 0) Utilities.sleep(intervalWaitMs + 500);
var readyCategory = (startName === 'info' && infoReady) ? 'info'
: (imageReady ? 'image' : 'info');
var didReady = readyCategory === 'image'
? runImageStage_(goodsList) : runInfoStage_(goodsList);
if (didReady) {
props.setProperty(CONFIG_KEYS.WORKER_NEXT_CATEGORY,
categories[(categories.indexOf(readyCategory) + 1) % categories.length]);
return readyCategory;
}
}

for (var offset = 0; offset < categories.length; offset++) {
var index = (start + offset) % categories.length;
var category = categories[index];
var didStage = false;
if (category === 'past' && goodsList && goodsList.some(function (g) {
return String(g.name || '').trim() && !isGenericGoodsName_(g.name) &&
((isImageMissing_(g) && isDue_(g.imageNextAt)) ||
(needsInfo_(g) && isDue_(g.infoNextAt)));
})) {
// 過去メール抽出が画像・情報補完のGemini枠を先に使わない。
continue;
}
if (category === 'mail') {
didStage = runMailStage_();
} else if (category === 'past') {
didStage = runPastMailStage_(false);
} else {
if (!goodsList) goodsList = loadWorkerGoods_();
didStage = category === 'image'
? runImageStage_(goodsList)
: runInfoStage_(goodsList);
}
if (didStage) {
props.setProperty(CONFIG_KEYS.WORKER_NEXT_CATEGORY,
categories[(index + 1) % categories.length]);
return category;
}
}
props.setProperty(CONFIG_KEYS.WORKER_NEXT_CATEGORY, startName);
return false;
}

/**
 * 新着と再試行を交互に試す。片方がなければもう片方へ回すが、
 * メール工程全体としてはローテーションの1枠だけを使う。
 */
function runMailStage_() {
if (!geminiAvailable_(workerModel_())) return false;
var props = PropertiesService.getScriptProperties();
var first = props.getProperty(CONFIG_KEYS.WORKER_NEXT_MAIL_KIND) === 'retry'
? 'retry' : 'new';
var order = first === 'retry' ? ['retry', 'new'] : ['new', 'retry'];
for (var i = 0; i < order.length; i++) {
var did = order[i] === 'retry'
? processOneRetryMail_()
: processOneNewMail_();
if (did) {
props.setProperty(CONFIG_KEYS.WORKER_NEXT_MAIL_KIND,
order[i] === 'retry' ? 'new' : 'retry');
return true;
}
}
return false;
}

/** 過去メールを1通だけ進める（手動実行）。 */
function scanPastUndeliveredMail() {
if (PropertiesService.getScriptProperties().getProperty(CONFIG_KEYS.RESET_IN_PROGRESS)) {
Logger.log('リセット未完了のため実行しません。resetImportedGoodsAndReimport() を再実行してください。');
return;
}
MANUAL_GEMINI_RUN = true;
var startedAt = Date.now();
WORKER_STARTED_AT_MS = startedAt;
WORKER_STAGE_BUDGET_LEFT = MAX_STAGES_PER_RUN;
var lock = LockService.getScriptLock();
if (!lock.tryLock(1000)) { Logger.log('実行中です'); return; }
try {
var props = PropertiesService.getScriptProperties();
if (props.getProperty('PAST_SCAN_DONE')) {
props.deleteProperty('PAST_SCAN_DONE');
props.deleteProperty(CONFIG_KEYS.PAST_SCAN_BEFORE_EPOCH);
}
if (!runPastMailStage_(true)) Logger.log('過去メール走査は完了しています。');
} finally {
addRuntimeMs_(Date.now() - startedAt);
lock.releaseLock();
}
}

function runPastMailStage_(manual) {
var props = PropertiesService.getScriptProperties();
if (!manual && props.getProperty('PAST_SCAN_DONE')) return false;
var days = parseInt(prop_(CONFIG_KEYS.PAST_SCAN_DAYS) || '180', 10);
var nowEpoch = Math.floor(Date.now() / 1000);
var afterEpoch = nowEpoch - days * 24 * 60 * 60;
var beforeEpoch = parseInt(prop_(CONFIG_KEYS.PAST_SCAN_BEFORE_EPOCH) || '0', 10) || nowEpoch;
var messages = searchMail_(afterEpoch, beforeEpoch, 30).slice(0, 30); // 新しい順

if (!messages.length) {
props.deleteProperty(CONFIG_KEYS.PAST_SCAN_BEFORE_EPOCH);
props.setProperty('PAST_SCAN_DONE', '1');
Logger.log('過去メール走査は完了しています。');
return false;
}

var skipped = 0;
for (var i = 0; i < messages.length; i++) {
var message = messages[i];
var existing = firestoreGet_('processedMails/' + encodeURIComponent(message.getId()));
if (existing && ['done', 'ignored', 'ignored-delivered'].indexOf(existing.status) >= 0) {
skipped++;
continue;
}
if (existing && (existing.status === 'retry' || existing.status === 'error') &&
existing.nextAt && new Date(existing.nextAt).getTime() > Date.now()) {
skipped++;
continue;
}

if (!geminiAvailable_(workerModel_())) {
// 処理済みを飛ばした分だけカーソルを進め、同じ30通を毎回読み直さない。
// 未処理メール自体は次回検索に残るよう、その日時の1秒後を境界にする。
if (skipped) {
props.setProperty(CONFIG_KEYS.PAST_SCAN_BEFORE_EPOCH,
String(Math.floor(message.getDate().getTime() / 1000) + 1));
Logger.log('過去メール確認：処理済み・再試行待ち ' + skipped +
'件を飛ばしました（Gemini回復待ち）。');
}
if (manual) Logger.log('過去メール走査はGemini回復待ちです。未処理メールは残しています。');
return false;
}
// 処理済みを飛ばす確認は軽いので同じ回でよい。重い抽出はこの1通だけ。
var result = processMailMessage_(message, { pastScan: true });
props.setProperty(CONFIG_KEYS.PAST_SCAN_BEFORE_EPOCH,
String(Math.floor(message.getDate().getTime() / 1000)));
if (skipped) Logger.log('過去メール確認：処理済み・再試行待ち ' + skipped + '件を飛ばしました。');
return true;
}

var oldest = messages[messages.length - 1];
props.setProperty(CONFIG_KEYS.PAST_SCAN_BEFORE_EPOCH,
String(Math.floor(oldest.getDate().getTime() / 1000)));
if (messages.length < 30) {
props.deleteProperty(CONFIG_KEYS.PAST_SCAN_BEFORE_EPOCH);
props.setProperty('PAST_SCAN_DONE', '1');
Logger.log('過去メール走査は完了しています。');
} else {
Logger.log('過去メール確認：処理済み・再試行待ち ' + skipped + '件を飛ばしました。');
}
return true;
}

/** 再試行待ちメールを1通だけ処理する（手動実行でも同じ）。 */
function retryFailedMail() {
if (PropertiesService.getScriptProperties().getProperty(CONFIG_KEYS.RESET_IN_PROGRESS)) {
Logger.log('リセット未完了のため実行しません。resetImportedGoodsAndReimport() を再実行してください。');
return;
}
MANUAL_GEMINI_RUN = true;
var startedAt = Date.now();
var lock = LockService.getScriptLock();
if (!lock.tryLock(1000)) { Logger.log('実行中です'); return; }
try {
if (!processOneRetryMail_()) Logger.log('再試行できるメールはありません。');
} finally {
addRuntimeMs_(Date.now() - startedAt);
lock.releaseLock();
}
}

function processOneRetryMail_() {
var rows = firestoreQueryEquals_('processedMails', 'status', 'retry')
.concat(firestoreQueryEquals_('processedMails', 'status', 'error'))
.filter(function (row) {
return !row.nextAt || new Date(row.nextAt).getTime() <= Date.now();
})
.sort(function (a, b) {
return dateMs_(a.nextAt || a.attemptAt || a.updatedAt) -
dateMs_(b.nextAt || b.attemptAt || b.updatedAt);
});
if (!rows.length) return false;
var row = rows[0];
var mailId = row.mailId || row.id;
var message = GmailApp.getMessageById(mailId);
if (!message) {
firestorePatch_('processedMails/' + encodeURIComponent(mailId), {
status: 'ignored', processedAt: new Date(), nextAt: null,
error: 'メールが見つかりません'
});
Logger.log('再試行メールが見つかりませんでした：' + mailId);
return true;
}
processMailMessage_(message, { pastScan: true });
return true;
}

function processOneNewMail_() {
var props = PropertiesService.getScriptProperties();
var lastEpoch = parseInt(prop_(CONFIG_KEYS.LAST_GMAIL_CHECK_EPOCH) || '0', 10);
if (!lastEpoch) {
props.setProperty(CONFIG_KEYS.LAST_GMAIL_CHECK_EPOCH, String(Math.floor(Date.now() / 1000)));
return false;
}

var messages = searchMail_(lastEpoch - 1, 0, 30)
.filter(function (m) { return m.getDate().getTime() / 1000 >= lastEpoch - 1; })
.sort(function (a, b) { return a.getDate() - b.getDate(); }); // 古い順

for (var i = 0; i < messages.length; i++) {
var message = messages[i];
var existing = firestoreGet_('processedMails/' + encodeURIComponent(message.getId()));
if (existing && ['done', 'ignored', 'ignored-delivered'].indexOf(existing.status) >= 0) continue;
if (existing && (existing.status === 'retry' || existing.status === 'error') &&
existing.nextAt && new Date(existing.nextAt).getTime() > Date.now()) continue;

processMailMessage_(message, { pastScan: false });
props.setProperty(CONFIG_KEYS.LAST_GMAIL_CHECK_EPOCH,
String(Math.floor(message.getDate().getTime() / 1000)));
return true;
}

props.setProperty(CONFIG_KEYS.LAST_GMAIL_CHECK_EPOCH, String(Math.floor(Date.now() / 1000)));
return false;
}

// 旧名で呼ぶ手動手順が残っていても、1工程だけに制限する。
function processNewMail_(startedAt, limit) {
return processOneNewMail_();
}

function searchMail_(afterEpoch, beforeEpoch, maxThreads) {
var query = '(' + MAIL_SEARCH_TERMS.join(' OR ') + ') -in:trash -in:spam after:' + afterEpoch;
if (beforeEpoch) query += ' before:' + beforeEpoch;
var threads = GmailApp.search(query, 0, maxThreads);
var messages = [];
threads.forEach(function (thread) {
thread.getMessages().forEach(function (message) { messages.push(message); });
});
// 新しい順にそろえる（過去走査はこの順、新着処理は呼び出し側で古い順へ）
messages.sort(function (a, b) { return b.getDate() - a.getDate(); });
return messages;
}

function stageRetryAt_(baseMinutes, error) {
var delay = error && error.gemini503 ? Math.max(baseMinutes * 2, 120) : baseMinutes;
return minutesFromNow_(delay);
}

function mailRetryDelayMinutes_(attempts, is503) {
var delays = is503 ? [30, 120, 720, 1440] : [15, 60, 360, 1440];
var index = Math.max(0, Math.min(Number(attempts || 0), delays.length - 1));
return delays[index];
}

/**
* メール本文だけを1工程として抽出する。リンク先取得は別の工程。
* 戻り値: 'done' | 'skip' | 'retry' | 'interrupted' | 'waiting'
*/
function processMailMessage_(message, options) {
options = options || {};
var mailId = message.getId();
var existing = firestoreGet_('processedMails/' + encodeURIComponent(mailId));
if (existing && ['done', 'ignored', 'ignored-delivered'].indexOf(existing.status) >= 0) return 'skip';
var attempts = existing && existing.attempts ? Number(existing.attempts) : 0;

if (existing && existing.status === 'extracting') {
// ロックがあるので、これは前回がタイムアウト等で途中で終わった印。
attempts++;
firestorePatch_('processedMails/' + encodeURIComponent(mailId), {
mailId: mailId, status: 'retry', attempts: attempts,
attemptAt: new Date(), nextAt: minutesFromNow_(mailRetryDelayMinutes_(attempts - 1, false)),
error: '前回の抽出が途中で終わりました', updatedAt: new Date()
});
Logger.log('メール抽出の中断を検出：' + mailId + '（未完了のまま再試行へ回します。次回=' +
minutesFromNow_(mailRetryDelayMinutes_(attempts - 1, false)).toISOString() + '）');
return 'interrupted';
}
if (existing && existing.nextAt && new Date(existing.nextAt).getTime() > Date.now()) return 'waiting';

// 外部待ちの前に試行を記録する。タイムアウトしても次回に分かる。
firestorePatch_('processedMails/' + encodeURIComponent(mailId), {
mailId: mailId, status: 'extracting', attempts: attempts,
attemptAt: new Date(), nextAt: null, updatedAt: new Date()
});

var extracted;
try {
extracted = extractMailWithGemini_(message, {
skipImageSearch: true,
bodyLimit: attempts >= 2 ? 4000 : 8000
});
} catch (e) {
if (e && e.geminiWaitUntil) {
firestorePatch_('processedMails/' + encodeURIComponent(mailId), {
mailId: mailId, status: 'retry', attempts: attempts,
attemptAt: new Date(), nextAt: e.geminiWaitUntil,
error: String(e.message || e).slice(0, 500), updatedAt: new Date()
});
Logger.log('メール抽出待ち：' + mailId + '（Gemini上限管理のため未完了のまま待機） ' + e.message);
return 'waiting';
}
var delay = mailRetryDelayMinutes_(attempts, !!(e && e.gemini503));
firestorePatch_('processedMails/' + encodeURIComponent(mailId), {
mailId: mailId, status: 'retry', attempts: attempts + 1,
attemptAt: new Date(), nextAt: minutesFromNow_(delay),
error: String(e).slice(0, 500), updatedAt: new Date()
});
Logger.log('メール抽出失敗：' + mailId + '（' + delay + '分後に再試行、次回=' + minutesFromNow_(delay).toISOString() + '） ' + e);
return 'retry';
}

if (!extracted || !extracted.isGoodsMail || !extracted.items || !extracted.items.length) {
firestorePatch_('processedMails/' + encodeURIComponent(mailId), {
mailId: mailId, status: 'ignored', subject: message.getSubject() || '',
processedAt: new Date(), nextAt: null, error: ''
});
Logger.log('グッズメールではありませんでした：' + (message.getSubject() || mailId));
return 'done';
}

// 過去走査では到着済みのものは取り込まない（未到着のみ）。
if (options.pastScan && extracted.mailType === 'delivery' && !options.force) {
firestorePatch_('processedMails/' + encodeURIComponent(mailId), {
mailId: mailId, status: 'ignored-delivered', processedAt: new Date(),
nextAt: null, error: ''
});
Logger.log('到着済みのため過去走査では取り込みません：' + (message.getSubject() || mailId));
return 'done';
}

extracted.items.forEach(function (item) {
if (!item.imageUrl && extracted.imageCandidates && extracted.imageCandidates.length) {
item.imageCandidates = extracted.imageCandidates.slice(0, 10).map(function (url) {
return { title: 'メール内画像', pageUrl: '', imageUrl: url };
});
}
upsertGoodsFromMail_(item, extracted, message, options);
});

firestorePatch_('processedMails/' + encodeURIComponent(mailId), {
mailId: mailId, status: 'done', mailType: extracted.mailType || '',
orderNumber: extracted.orderNumber || '', processedAt: new Date(),
nextAt: null, error: ''
});
return 'done';
}


/* ============================== Gemini上限管理 ============================== */

function configuredManualModel_() {
return prop_(CONFIG_KEYS.GEMINI_MODEL) || 'gemini-2.5-flash';
}

function configuredWorkerModel_() {
return prop_(CONFIG_KEYS.GEMINI_WORKER_MODEL) || DEFAULT_WORKER_MODEL;
}

function geminiModelId_(model) {
return String((model && model.name) || model || '').replace(/^models\//, '').trim();
}

function geminiModelText_(model) {
return [geminiModelId_(model), model.displayName || '', model.description || '',
model.version || ''].join(' ');
}

function isEligibleGeminiModel_(model) {
var id = geminiModelId_(model).toLowerCase();
var label = id + ' ' + String(model.displayName || '').toLowerCase();
var methods = model.supportedGenerationMethods || model.supportedActions || [];
if (!id || methods.indexOf('generateContent') < 0) return false;
if (/(preview|experimental|(^|[-_ ])exp($|[-_ ])|(^|[-_])live($|[-_])|imagen|image-generation|(^|[-_])image($|[-_])|audio|tts|speech|embedding|veo|lyria|robotics|computer-use|deep-research|aqa)/.test(label)) return false;
if (/(image|audio|speech|video) generation model|text-to-(image|speech)|embedding model/i.test(model.description || '')) return false;
var outputs = model.outputModalities || model.supportedOutputModalities || [];
if (outputs.length && !outputs.some(function (x) {
return String(x).toUpperCase() === 'TEXT';
})) return false;
return true;
}

function isSameGeminiLineage_(candidateId, currentId) {
var c = String(candidateId || '').toLowerCase();
var cur = String(currentId || '').toLowerCase();
if (!c || !cur || c === cur) return false;
var families = ['carbon', 'neon', 'argon', 'titanium'];
for (var i = 0; i < families.length; i++) {
if (c.indexOf(families[i]) >= 0 && cur.indexOf(families[i]) < 0) return false;
}
// 日常workerはFlash-Lite系統だけを追い、Helium等の高価格帯へ上げない。
if (cur.indexOf('flash-lite') >= 0) return c.indexOf('flash-lite') >= 0;
if (c.indexOf('flash-lite') >= 0) return false;
if (c.indexOf('-pro') >= 0 && cur.indexOf('-pro') < 0) return false;
if (cur.indexOf('hydrogen') >= 0 || cur.indexOf('helium') >= 0) {
return !/(flash|carbon|neon|argon|titanium)/.test(c);
}
return true;
}

function findGeminiSuccessor_(models, currentId) {
var eligible = (models || []).filter(isEligibleGeminiModel_);
var byId = {};
eligible.forEach(function (model) { byId[geminiModelId_(model)] = model; });
var known = GEMINI_KNOWN_SUCCESSORS[currentId];
if (known && byId[known] && isSameGeminiLineage_(known, currentId)) return known;
var successorWords = /(succeeding|succeeds|successor|replaces|replacement for|後継|置き換え|置換)/i;
var candidates = eligible.filter(function (model) {
var id = geminiModelId_(model);
var text = geminiModelText_(model);
return id !== currentId && isSameGeminiLineage_(id, currentId) &&
successorWords.test(text) &&
text.toLowerCase().indexOf(String(currentId).toLowerCase()) >= 0;
}).map(function (model) { return geminiModelId_(model); });
candidates.sort(function (a, b) {
return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
});
return candidates[0] || '';
}

function resolveGeminiSuccessor_(models, baseModel, fallbackModel) {
var eligibleIds = {};
(models || []).filter(isEligibleGeminiModel_).forEach(function (model) {
eligibleIds[geminiModelId_(model)] = true;
});
var current = baseModel || fallbackModel || 'gemini-4-hydrogen';
var visited = {};
for (var i = 0; i < 12; i++) {
if (visited[current]) break;
visited[current] = true;
var next = findGeminiSuccessor_(models, current);
if (next) { current = next; continue; }
if (fallbackModel && fallbackModel !== current && !visited[fallbackModel]) {
current = fallbackModel;
continue;
}
break;
}
if (eligibleIds[current]) return current;
if (fallbackModel && eligibleIds[fallbackModel]) return fallbackModel;
return baseModel || fallbackModel || current;
}

function cachedGeminiResolution_(manualBase, workerBase) {
var props = PropertiesService.getScriptProperties();
var manual = props.getProperty(CONFIG_KEYS.GEMINI_MODEL_RESOLVED_FOR) === manualBase
? props.getProperty(CONFIG_KEYS.GEMINI_MODEL_RESOLVED) : '';
var worker = props.getProperty(CONFIG_KEYS.GEMINI_WORKER_MODEL_RESOLVED_FOR) === workerBase
? props.getProperty(CONFIG_KEYS.GEMINI_WORKER_MODEL_RESOLVED) : '';
return {
manualBase: manualBase,
workerBase: workerBase,
manual: manual || manualBase,
worker: worker || workerBase
};
}

/**
 * 設定モデルと同系統の最新後継を、モデル一覧から1日1回程度解決する。
 * 一覧取得に失敗しても、前回解決値または設定値で処理を続ける。
 */
function resolveGeminiModels_(force) {
var manualBase = configuredManualModel_();
var workerBase = configuredWorkerModel_();
if (GEMINI_MODEL_RESOLUTION_ &&
GEMINI_MODEL_RESOLUTION_.manualBase === manualBase &&
GEMINI_MODEL_RESOLUTION_.workerBase === workerBase) {
return GEMINI_MODEL_RESOLUTION_;
}
var props = PropertiesService.getScriptProperties();
var cached = cachedGeminiResolution_(manualBase, workerBase);
var checkedAt = Number(props.getProperty(CONFIG_KEYS.GEMINI_MODELS_CHECKED_AT) || 0);
if (!force && checkedAt && Date.now() - checkedAt < GEMINI_MODEL_CHECK_MS) {
GEMINI_MODEL_RESOLUTION_ = cached;
return cached;
}
var apiKey = prop_(CONFIG_KEYS.GEMINI_API_KEY);
if (!apiKey) {
GEMINI_MODEL_RESOLUTION_ = cached;
return cached;
}
try {
var response = UrlFetchApp.fetch(
'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000', {
method: 'get',
headers: { 'x-goog-api-key': apiKey },
muteHttpExceptions: true
});
var code = response.getResponseCode();
if (code < 200 || code >= 300) {
throw new Error('Gemini models ' + code + ': ' +
response.getContentText().slice(0, 300));
}
var models = JSON.parse(response.getContentText()).models || [];
var resolvedManual = resolveGeminiSuccessor_(models, manualBase, cached.manual);
var resolvedWorker = resolveGeminiSuccessor_(models, workerBase, cached.worker);
var explicitWorkerModel = prop_(CONFIG_KEYS.GEMINI_WORKER_MODEL);
// 設定値と実使用モデルをずらさない。後継を確認できたらプロパティ自体も更新する。
// worker未設定時は既定値の解決結果だけをキャッシュし、プロパティは作らない。
var resolved = {
manualBase: resolvedManual,
workerBase: explicitWorkerModel ? resolvedWorker : workerBase,
manual: resolvedManual,
worker: resolvedWorker
};
var propertiesToSet = {
GEMINI_MODEL: resolvedManual,
GEMINI_MODEL_RESOLVED: resolvedManual,
GEMINI_MODEL_RESOLVED_FOR: resolvedManual,
GEMINI_WORKER_MODEL_RESOLVED: resolvedWorker,
GEMINI_WORKER_MODEL_RESOLVED_FOR: resolved.workerBase,
GEMINI_MODELS_CHECKED_AT: String(Date.now())
};
if (explicitWorkerModel) propertiesToSet.GEMINI_WORKER_MODEL = resolvedWorker;
props.setProperties(propertiesToSet);
if (resolved.manual !== manualBase) {
Logger.log('Geminiモデル自動追従 手動・高精度: ' + manualBase + ' -> ' + resolved.manual);
}
if (resolved.worker !== workerBase) {
Logger.log('Geminiモデル自動追従 日常裏処理: ' + workerBase + ' -> ' + resolved.worker);
}
GEMINI_MODEL_RESOLUTION_ = resolved;
return resolved;
} catch (e) {
// 失敗を毎日何度も繰り返さない。次回確認までは前回値/設定値を使う。
props.setProperty(CONFIG_KEYS.GEMINI_MODELS_CHECKED_AT, String(Date.now()));
Logger.log('Geminiモデル一覧を確認できませんでした。前回解決値または設定値を使います: ' + e);
GEMINI_MODEL_RESOLUTION_ = cached;
return cached;
}
}

function manualModel_() {
return resolveGeminiModels_(false).manual;
}

function workerModel_() {
return resolveGeminiModels_(false).worker;
}

function geminiPropertyPrefix_(model) {
return 'GEMINI_USAGE_' + String(model || '').replace(/[^A-Za-z0-9]/g, '_').toUpperCase();
}

function geminiQuotaDate_() {
// Geminiの日次枠は太平洋時間0時に切り替わる。
return Utilities.formatDate(new Date(), 'America/Los_Angeles', 'yyyy-MM-dd');
}

function geminiUsageToday_(model) {
var props = PropertiesService.getScriptProperties();
var prefix = geminiPropertyPrefix_(model);
if (props.getProperty(prefix + '_DATE') !== geminiQuotaDate_()) return 0;
return Number(props.getProperty(prefix + '_COUNT') || 0);
}

function geminiPausedUntil_(model, searchOnly) {
var props = PropertiesService.getScriptProperties();
var prefix = geminiPropertyPrefix_(model);
if (searchOnly) {
var searchMs = Number(props.getProperty(prefix + '_SEARCH_PAUSED_UNTIL') || 0);
return searchMs > Date.now() ? new Date(searchMs) : null;
}
// goods-log24: 旧版の「429で最低1時間休止」を一度だけ短縮する。
if (props.getProperty(prefix + '_PAUSE_POLICY') !== 'backoff10') {
var oldMs = Number(props.getProperty(prefix + '_PAUSED_UNTIL') || 0);
if (oldMs > Date.now() + 10 * 60 * 1000) {
props.setProperty(prefix + '_PAUSED_UNTIL', String(Date.now() + 5 * 60 * 1000));
Logger.log('Gemini休止を短縮 model=' + model + ' next=' +
new Date(Date.now() + 5 * 60 * 1000).toISOString());
}
props.setProperty(prefix + '_PAUSE_POLICY', 'backoff10');
}
var value = props.getProperty(prefix + '_PAUSED_UNTIL');
var ms = value ? Number(value) : 0;
return ms > Date.now() ? new Date(ms) : null;
}

function geminiWaitError_(model, until, reason) {
var error = new Error('Gemini待機中 model=' + model + ' reason=' + reason +
' next=' + until.toISOString());
error.geminiWaitUntil = until;
error.geminiModel = model;
return error;
}

function nextGeminiDailyReset_() {
// 次の太平洋時間0時は、日本時間17時（冬）/16時（夏）ごろ。
// 時刻計算を単純化し、現在から最大24時間先の17:05 JSTを上限休止にする。
var tz = prop_(CONFIG_KEYS.TIME_ZONE) || 'Asia/Tokyo';
var now = new Date();
var parts = Utilities.formatDate(now, tz, 'yyyy/MM/dd').split('/');
var reset = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]), 17, 5, 0);
if (reset.getTime() <= now.getTime()) reset = new Date(reset.getTime() + 24 * 60 * 60 * 1000);
return reset;
}

function geminiAvailable_(model, stage) {
try {
assertGeminiAvailable_(model, false, stage);
return true;
} catch (e) {
return false;
}
}

// goods-log73: 自前上限は120回/日、最小間隔は10分。さらに残り回数を
// 次のリセット時刻まで均等配分し、残り回数の5%を予備として残す。
// リセット直後は約12.6分間隔となり、24時間を通して
// 呼び出しが偏らず、429や上限到達で長時間止まる状態を避ける。
function geminiEffectiveIntervalMs_(model) {
var remainingCalls = WORKER_GEMINI_DAILY_LIMIT - geminiUsageToday_(model);
if (remainingCalls <= 0) return WORKER_GEMINI_INTERVAL_MS;
var msToReset = nextGeminiDailyReset_().getTime() - Date.now();
if (msToReset <= 0) return WORKER_GEMINI_INTERVAL_MS;
var pacingMs = Math.ceil(msToReset / Math.max(1, Math.floor(remainingCalls * 0.95)));
return Math.max(WORKER_GEMINI_INTERVAL_MS, pacingMs);
}

// Apps Scriptの実行時間も1日を通して配分する。70分を目標とし、
// その日の経過割合に対する先行が10分を超えたら重い工程を間引く。
// 75分を超えた場合は経過割合にかかわらず間引く。
function runtimePacingAllowsStage_() {
var usedMs = runtimeMsToday_();
if (usedMs > DAILY_RUNTIME_SOFT_LIMIT_MS) return false;
var tz = prop_(CONFIG_KEYS.TIME_ZONE) || 'Asia/Tokyo';
var parts = Utilities.formatDate(new Date(), tz, 'HH:mm:ss').split(':');
var elapsedDayMs = ((Number(parts[0]) * 60 + Number(parts[1])) * 60 +
Number(parts[2])) * 1000;
var allowanceMs = DAILY_RUNTIME_TARGET_MS * elapsedDayMs / (24 * 60 * 60 * 1000) +
10 * 60 * 1000;
return usedMs <= allowanceMs;
}

// 429休止・1日上限ではなく、呼び出し間隔だけが理由で待っている場合に、
// 間隔が切れるまでの残り時間を返す。待機自体も実行時間を消費するため、
// 15秒より先なら待たずに次回実行へ回す。
function geminiIntervalWaitMs_(model) {
if (MANUAL_GEMINI_RUN) return 0;
if (geminiPausedUntil_(model, false)) return 0;
if (geminiUsageToday_(model) >= WORKER_GEMINI_DAILY_LIMIT) return 0;
var props = PropertiesService.getScriptProperties();
var last = Number(props.getProperty(
geminiPropertyPrefix_(model) + '_LAST_AT') || 0);
if (!last) return 0;
var remaining = last + geminiEffectiveIntervalMs_(model) - Date.now();
return remaining > 0 && remaining <= 15 * 1000 ? remaining : 0;
}

function isGeminiSearchStage_(stage) {
// goods-log26: Google検索連携の工程だけを検索扱いにする。
// 'info-search-extraction' は検索結果の抽出であり、検索連携ではない。
var name = String(stage || '');
return /-search$/.test(name) || name === 'google-search';
}

function assertGeminiAvailable_(model, reserve, stage) {
var props = PropertiesService.getScriptProperties();
var prefix = geminiPropertyPrefix_(model);
// goods-log25: Google検索連携だけの429で、メール抽出・画像判定・
// 情報抽出まで止めない。検索429は検索工程だけを休止する。
// 通常工程が429になった場合は通常休止として全工程に効く。
var searchStage = isGeminiSearchStage_(stage);
var pausedUntil = geminiPausedUntil_(model, searchStage) ||
(searchStage ? geminiPausedUntil_(model, false) : null);
if (pausedUntil) throw geminiWaitError_(model, pausedUntil,
searchStage ? '429休止中（検索）' : '429休止中');
var used = geminiUsageToday_(model);
if (used >= WORKER_GEMINI_DAILY_LIMIT) {
throw geminiWaitError_(model, nextGeminiDailyReset_(), '1日' + WORKER_GEMINI_DAILY_LIMIT + '回上限');
}
var last = Number(props.getProperty(prefix + '_LAST_AT') || 0);
var intervalMs = geminiEffectiveIntervalMs_(model);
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
WORKER_GEMINI_DAILY_LIMIT + '回');
}
}

function gemini429Details_(responseText) {
var details = {};
var wanted = {
quotaId: true, quotaValue: true, retryDelay: true,
quotaMetric: true, metric: true, limit: true, status: true
};
function visit(value, depth) {
if (!value || depth > 8) return;
if (Array.isArray(value)) {
value.forEach(function (item) { visit(item, depth + 1); });
return;
}
if (typeof value !== 'object') return;
Object.keys(value).forEach(function (key) {
var item = value[key];
if (wanted[key] && (typeof item === 'string' || typeof item === 'number')) {
if (!(key in details)) details[key] = String(item).slice(0, 200);
}
visit(item, depth + 1);
});
}
try { visit(JSON.parse(String(responseText || '')), 0); } catch (e) {}
if (!details.retryDelay) {
var retry = String(responseText || '').match(/retryDelay[^0-9]*([0-9]+(?:\.[0-9]+)?s)/i);
if (retry) details.retryDelay = retry[1];
}
return details;
}

function pauseGeminiAfter429_(model, responseText, stage) {
var text = String(responseText || '');
var props = PropertiesService.getScriptProperties();
var prefix = geminiPropertyPrefix_(model);
var searchStage = isGeminiSearchStage_(stage);
var streakKey = prefix + (searchStage ? '_SEARCH_429_STREAK' : '_429_STREAK');
var until;
var retry = text.match(/retryDelay[^0-9]*([0-9]+(?:\.[0-9]+)?)s/i);
var daily = /per day|daily|RPD|requests per day|quota.*day/i.test(text);
if (daily) {
until = nextGeminiDailyReset_();
props.setProperty(prefix + '_429_STREAK', '0');
props.setProperty(prefix + '_SEARCH_429_STREAK', '0');
} else {
// 指定がなければ15分。連続429では30分、60分、最大120分まで伸ばし、
// 制限へ繰り返し当たらないようにする。Geminiを使わない工程は続く。
var streak = Number(props.getProperty(streakKey) || 0) + 1;
props.setProperty(streakKey, String(streak));
var backoffMs = Math.min(120 * 60 * 1000,
15 * 60 * 1000 * Math.pow(2, streak - 1));
if (retry) backoffMs = Math.max(backoffMs, Number(retry[1]) * 1000);
until = new Date(Date.now() + backoffMs);
}
props.setProperty(prefix + '_PAUSE_POLICY', 'backoff10');
if (daily || !searchStage) {
props.setProperty(prefix + '_PAUSED_UNTIL', String(until.getTime()));
}
if (daily || searchStage) {
props.setProperty(prefix + '_SEARCH_PAUSED_UNTIL', String(until.getTime()));
}
// goods-log72: 検索連携の429でも呼び出し自体は回数に数えているため、
// 最終呼び出し時刻は消さず、通常工程も配分間隔を守る。
Logger.log('Gemini 429のため休止 model=' + model +
' stage=' + (stage || 'unknown') + ' next=' + until.toISOString() +
' details=' + JSON.stringify(gemini429Details_(text)) +
'（未完了項目は捨てず、回復後に再開します）');
return until;
}

/**
 * 日常裏処理のGemini呼び出しをここへ集約する。
 * 呼び出し前に日次回数と呼び出し間隔（最小10分＋残り回数の配分）を記録し、429ではモデル単位で休止する。
 */
function geminiGenerate_(payload, options) {
options = options || {};
var model = options.model || workerModel_();
if (model === configuredManualModel_()) model = manualModel_();
else if (model === configuredWorkerModel_()) model = workerModel_();
assertGeminiAvailable_(model, true, options.stage);
var url = 'https://generativelanguage.googleapis.com/v1beta/models/' +
encodeURIComponent(model) + ':generateContent';
var response = UrlFetchApp.fetch(url, {
method: 'post',
contentType: 'application/json',
headers: { 'x-goog-api-key': prop_(CONFIG_KEYS.GEMINI_API_KEY) },
payload: JSON.stringify(payload),
muteHttpExceptions: true
});
var code = response.getResponseCode();
var text = response.getContentText();
if (code === 429) {
var until = pauseGeminiAfter429_(model, text, options.stage);
var waitError = geminiWaitError_(model, until, '429');
waitError.geminiStage = options.stage || 'unknown';
waitError.gemini429Details = gemini429Details_(text);
throw waitError;
}
if (code < 200 || code >= 300) {
var stage = options.stage || 'unknown';
var message = '';
try { message = JSON.parse(text).error.message || ''; } catch (e) {}
var apiError = new Error('Gemini API ' + code + ' stage=' + stage +
' model=' + model + ': ' + String(message || text).slice(0, 300));
apiError.geminiCode = code;
apiError.gemini503 = code === 503;
apiError.geminiStage = stage;
apiError.geminiModel = model;
if (code === 503) {
Logger.log('Gemini 503 stage=' + stage + ' model=' + model +
'（混雑のため一時的に利用できません。対象工程の次回時刻へ回します）');
}
throw apiError;
}
PropertiesService.getScriptProperties().setProperty(
geminiPropertyPrefix_(model) +
(isGeminiSearchStage_(options.stage) ? '_SEARCH_429_STREAK' : '_429_STREAK'), '0');
return JSON.parse(text);
}

function geminiResponseText_(json) {
var parts = json && json.candidates && json.candidates[0] &&
json.candidates[0].content && json.candidates[0].content.parts || [];
return parts.map(function (part) { return part.text || ''; }).join('');
}

function geminiJson_(promptOrParts, schema, maxOutputTokens, stage) {
var parts = Array.isArray(promptOrParts) ? promptOrParts : [{ text: promptOrParts }];
var json = geminiGenerate_({
contents: [{ parts: parts }],
generationConfig: {
responseMimeType: 'application/json',
responseSchema: schema,
temperature: 0,
maxOutputTokens: maxOutputTokens || 2048
}
}, { stage: stage || 'gemini-json' });
var text = geminiResponseText_(json);
if (!text) throw new Error('Geminiの応答に本文がありません');
return JSON.parse(text.replace(/^```json\s*/i, '').replace(/```\s*$/, ''));
}

/**
 * goods-log25: 検索はまずGeminiを使わない経路で試す。
 * 実測では通常のGemini抽出が成功する間も、Google検索連携だけが
 * 429になり、画像・情報補完が止まった。検索結果ページを直接読み、
 * 候補URL・題名・要約だけを次の工程へ渡す。取得できない場合だけ
 * 従来のGoogle検索連携へ回す。
 */
function resolveSearchResultUrl_(rawUrl) {
var url = decodeHtmlEntities_(String(rawUrl || '')).trim();
if (url.indexOf('//') === 0) url = 'https:' + url;
var uddg = url.match(/[?&]uddg=([^&]+)/);
if (uddg) {
try { return decodeURIComponent(uddg[1]); } catch (e) { return ''; }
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
if (String(title || '').trim().length < 2) return false;
var host = url.replace(/^https?:\/\//i, '').split('/')[0].toLowerCase();
if (/^(www\.)?bing\.com$/.test(host) || /(^|\.)duckduckgo\.com$/.test(host) ||
host === 'search.yahoo.co.jp' || /^(www\.)?google\./.test(host) ||
/^(www\.)?(microsoft|msn)\.com$/.test(host)) return false;
if (/(unsubscribe|配信停止|退会|login|signin|password|privacy|terms|利用規約|プライバシー)/i
.test(url + ' ' + title)) return false;
return true;
}

function parseSearchResults_(html) {
var text = String(html || '');
var results = [];
var seen = {};
function add(rawUrl, rawTitle, rawSnippet) {
if (results.length >= 8) return;
var url = resolveSearchResultUrl_(rawUrl);
var title = stripHtml_(rawTitle || '');
var snippet = stripHtml_(rawSnippet || '').slice(0, 400);
if (!isUsableSearchResult_(url, title) || seen[url]) return;
seen[url] = true;
results.push({ url: url, title: title, snippet: snippet || title });
}
// Bingは結果ブロック単位で題名と要約が対応する。
var blocks = text.split(/<li[^>]+class="[^"]*\bb_algo\b[^"]*"[^>]*>/i).slice(1);
blocks.forEach(function (block) {
var anchor = block.match(/<h2[^>]*>\s*<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i) ||
block.match(/<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i);
if (!anchor) return;
var snippet = block.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
add(anchor[1], anchor[2], snippet ? snippet[1] : '');
});
if (results.length) return results;
// Yahoo! JAPAN / DuckDuckGo Lite等はリンク直後の文を要約として使う。
var re = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
var match;
while ((match = re.exec(text)) && results.length < 8) {
var after = text.slice(re.lastIndex, re.lastIndex + 900);
var snippetMatch = after.match(/<(?:p|td|div)[^>]*>([\s\S]*?)<\/(?:p|td|div)>/i);
add(match[1], match[2], snippetMatch ? snippetMatch[1] : '');
}
return results;
}

/** メーカー・出版社・販売店らしいホストか。検索打ち切りと商品ページ
 * 特定の両方で使う共通判定（件数ではなく中身で決めるための材料）。 */
function isKnownProductHost_(url) {
return /(amazon\.co\.jp|rakuten\.co\.jp|yodobashi\.com|biccamera\.com|animate-onlineshop\.jp|melonbooks\.co\.jp|gamers\.co\.jp|hmv\.co\.jp|neowing\.co\.jp|cdjapan\.co\.jp|kinokuniya\.co\.jp|tsutaya\.co\.jp|suruga-ya\.jp|mandarake\.co\.jp|amiami\.jp|goodsmile\.|bandai\.|kotobukiya\.|alter-web\.|maxfactory\.|ichijinsha\.|kadokawa\.|shueisha\.|kodansha\.|square-enix\.|nintendo\.|sony\.|official)/i
.test(String(url || ''));
}

/** SNS・動画サイトか。商品ページにはしない（リンク保管側のもの）。 */
function isSnsUrl_(url) {
var host = fetchHost_(url);
return /(^|\.)(instagram\.com|x\.com|twitter\.com|threads\.net|threads\.com|facebook\.com|fb\.com|youtube\.com|youtu\.be|tiktok\.com|nicovideo\.jp|bilibili\.com|weibo\.com|pinterest\.[a-z.]+|tumblr\.com|reddit\.com|discord\.com|discord\.gg|line\.me|note\.com|pixiv\.net)$/i.test(host);
}

function identifierMatchesText_(identifiers, text) {
var hay = String(text || '').replace(/-/g, '');
return (identifiers || []).some(function (id) {
var value = String((id && id.value) || id || '').replace(/-/g, '');
return value.length >= 4 && hay.indexOf(value) >= 0;
});
}

/**
 * 検索結果が「商品ページらしい」か。識別子一致、メーカー・販売店
 * ホスト＋商品名一致、商品ページらしい語＋商品名一致のいずれか。
 * これがある検索エンジンで打ち切り、無ければ次のエンジン／経路へ進む。
 */
function isProductPageLikeResult_(goods, result, identifiers, stage) {
if (!goods || !result || !result.url) return false;
if (isSnsUrl_(result.url)) return false;
if (discriminatorMismatch_(goods.name,
String(result.title || '') + ' ' + String(result.snippet || ''))) {
return false;
}
if (stage === 'image-search' &&
(goods.productPageImageTriedUrls || []).indexOf(result.url) >= 0) {
return false;
}
var hay = String(result.title || '') + ' ' + String(result.snippet || '') +
' ' + String(result.url || '');
if (identifierMatchesText_(identifiers, hay)) return true;
if (goods.sourceUrl &&
normalizeUrlForMatch_(goods.sourceUrl) === normalizeUrlForMatch_(result.url)) {
return true;
}
var nameScore = imageMatchScore_(goods, result.title, result.snippet);
if (isKnownProductHost_(result.url) && nameScore >= 2) return true;
if (/(商品|製品|詳細|予約|発売|販売|チケット|入場|会場|product|item|goods|detail|ticket)/i
.test(hay) && nameScore >= 4) return true;
return false;
}

function hasProductPageLikeResult_(goods, results, identifiers, stage) {
return (results || []).some(function (result) {
return isProductPageLikeResult_(goods, result, identifiers, stage);
});
}

function mergeSearchResults_(existing, added) {
var out = (existing || []).slice();
var seen = {};
out.forEach(function (r) { seen[r.url] = true; });
(added || []).forEach(function (r) {
if (r && r.url && !seen[r.url]) { seen[r.url] = true; out.push(r); }
});
return out;
}

/**
 * 直接検索。結果の件数では打ち切らず、商品ページらしい結果が
 * 得られたエンジンで止める。無ければ次のエンジンへ進み、全エンジンの
 * 結果を統合して返す（呼び出し側は次にGoogle検索連携へ進める）。
 */
function searchWebDeterministic_(query, goods, identifiers, stage) {
var encoded = encodeURIComponent(query);
var engines = [
{ name: 'Bing', url: 'https://www.bing.com/search?q=' + encoded + '&setlang=ja&cc=JP' },
{ name: 'Yahoo! JAPAN', url: 'https://search.yahoo.co.jp/search?p=' + encoded },
{ name: 'DuckDuckGo Lite', url: 'https://lite.duckduckgo.com/lite/?q=' + encoded }
];
var merged = [];
var routes = [];
for (var i = 0; i < engines.length; i++) {
try {
var response = UrlFetchApp.fetch(engines[i].url, {
muteHttpExceptions: true, followRedirects: true,
headers: {
'User-Agent': 'Mozilla/5.0',
'Accept-Language': 'ja,en;q=0.8'
}
});
if (response.getResponseCode() < 200 || response.getResponseCode() >= 300) {
Logger.log('Web検索取得できず：' + engines[i].name +
' HTTP ' + response.getResponseCode());
continue;
}
var results = parseSearchResults_(response.getContentText().slice(0, 500000));
if (results.length) routes.push(engines[i].name);
merged = mergeSearchResults_(merged, results);
if (goods && hasProductPageLikeResult_(goods, merged, identifiers, stage)) {
return { route: routes.join('+'), results: merged, productPageLike: true };
}
if (!goods && merged.length >= 3) {
return { route: routes.join('+'), results: merged, productPageLike: false };
}
} catch (e) {
Logger.log('Web検索取得できず：' + engines[i].name + ' ' + e);
}
}
return {
route: routes.join('+'),
results: merged,
productPageLike: !!(goods && hasProductPageLikeResult_(goods, merged, identifiers, stage))
};
}

/**
 * 出典URLを取得する工程。Gemini不要の検索を先に試し、商品ページ
 * らしい結果が無ければGoogle検索連携へ進む（弱い結果が数件ある
 * だけで打ち切らない）。連携が待機中で弱い結果がある場合は、
 * その結果を捨てずに返して工程を止めない。
 */
function searchWeb_(query, stage, goods, identifiers) {
var deterministic = searchWebDeterministic_(query, goods, identifiers, stage);
if (deterministic.productPageLike ||
(!goods && deterministic.results.length)) {
Logger.log('Web検索候補取得：' + deterministic.results.length + '件（' +
deterministic.route + '、検索語「' + query + '」）');
return deterministic.results;
}
Logger.log('Web検索で商品ページらしい結果なし。Google検索連携で試します（検索語「' +
query + '」、直接検索' + deterministic.results.length + '件）');
var prompt = [
'Google検索を使って、次の検索語で日本の商品ページ・公式ページ・販売ページを探してください。',
'検索語: ' + query,
'対象商品そのもの、またはその商品が載っているページを優先してください。',
'回答では候補ページ名とURLを挙げてください。推測でURLを作らないでください。'
].join('\n');
var json;
try {
json = geminiGenerate_({
contents: [{ parts: [{ text: prompt }] }],
tools: [{ google_search: {} }],
generationConfig: { temperature: 0, maxOutputTokens: 2048 }
}, { stage: stage || 'google-search' });
} catch (e) {
if (deterministic.results.length) {
Logger.log('Google検索連携を使えないため、直接検索の結果で進めます：' + e);
return deterministic.results;
}
throw e;
}
var candidate = json && json.candidates && json.candidates[0] || {};
var metadata = candidate.groundingMetadata || {};
var chunks = metadata.groundingChunks || [];
var results = [];
var seen = {};
chunks.forEach(function (chunk) {
var web = chunk && (chunk.web || chunk.retrievedContext) || {};
var url = web.uri || web.url || '';
if (!/^https?:\/\//i.test(url) || seen[url]) return;
seen[url] = true;
results.push({ url: url, title: web.title || '', snippet: '' });
});
// groundingChunksが薄い場合は、本文中の実URLも候補として拾う。
var text = geminiResponseText_(json);
var re = /https?:\/\/[^\s)\]}>"']+/g;
var match;
while ((match = re.exec(text)) && results.length < 10) {
var url = match[0].replace(/[、。,.]+$/, '');
if (seen[url] || /google\.com\/search/i.test(url)) continue;
seen[url] = true;
results.push({ url: url, title: '', snippet: text.slice(0, 500) });
}
results.forEach(function (result) {
if (!result.snippet) result.snippet = text.slice(0, 500);
});
var merged = mergeSearchResults_(results, deterministic.results);
Logger.log('Google検索候補取得：' + merged.length + '件（検索語「' + query + '」）');
return merged;
}

/** 手動確認用。検索→反映の1組だけ進め、大量処理はしない。 */
function testOneGoodsLogStage() {
if (PropertiesService.getScriptProperties().getProperty(CONFIG_KEYS.RESET_IN_PROGRESS)) {
Logger.log('リセット未完了のため実行しません。resetImportedGoodsAndReimport() を再実行してください。');
return;
}
MANUAL_GEMINI_RUN = true;
var startedAt = Date.now();
WORKER_STARTED_AT_MS = startedAt;
WORKER_STAGE_BUDGET_LEFT = MAX_STAGES_PER_RUN;
var lock = LockService.getScriptLock();
if (!lock.tryLock(1000)) { Logger.log('実行中です'); return; }
try {
var worker = workerModel_();
Logger.log('手動確認開始：日常モデル=' + worker + ' 本日' +
geminiUsageToday_(worker) + '/' + WORKER_GEMINI_DAILY_LIMIT + '回');
if (sendDueNotifications_(startedAt)) {
Logger.log('手動確認終了：通知を1件処理しました。');
return;
}
var category = runNextRotationStage_();
if (!category) {
Logger.log('手動確認終了：今すぐ進められる工程はありません。');
} else {
Logger.log('手動確認終了：' + category + '工程を1つ処理しました。');
}
} finally {
addRuntimeMs_(Date.now() - startedAt);
lock.releaseLock();
}
}


/* ============================== 取り込みリセット ============================== */

function classifyGoodsForReset_(goods) {
if (String(goods.sourceMailId || '').trim()) return 'mail';
if (String(goods.mailId || '').trim() || goods.lastMailId || goods.lastMailAt ||
goods.lastMailType || (goods.orderNumber && goods.shop)) return 'ambiguous';
return 'keep';
}

function resetBackupPath_(backupId, collection, id) {
return 'resetBackups/' + encodeURIComponent(backupId) + '/' + collection + '/' +
encodeURIComponent(id);
}

function backupResetCollection_(backupId, collection, ids) {
ids.forEach(function (id) {
var backupPath = resetBackupPath_(backupId, collection, id);
if (firestoreGet_(backupPath)) return; // 再実行時は既存バックアップを上書きしない
var original = firestoreGet_(collection + '/' + encodeURIComponent(id));
if (!original) {
throw new Error('バックアップ対象が見つかりません: ' + collection + '/' + id +
'。削除は開始していません。');
}
var data = {};
Object.keys(original).forEach(function (key) {
if (key !== 'id') data[key] = original[key];
});
firestorePatch_(backupPath, {
originalId: id,
collection: collection,
backedUpAt: new Date(),
data: data
});
if (!firestoreGet_(backupPath)) {
throw new Error('バックアップを確認できません: ' + collection + '/' + id +
'。削除は開始していません。');
}
});
}

function deleteResetCollection_(collection, ids) {
var deleted = 0;
ids.forEach(function (id) {
var path = collection + '/' + encodeURIComponent(id);
if (!firestoreGet_(path)) return;
firestoreDelete_(path);
if (firestoreGet_(path)) {
throw new Error('削除を確認できません: ' + path);
}
deleted++;
});
return deleted;
}

/**
 * メール取り込み由来のグッズとメール処理状態だけを、バックアップ後に初期化する。
 *
 * - 削除: sourceMailIdがあるグッズ、processedMails、pendingConfirmations
 * - 保持: 手動グッズ、判定が曖昧なグッズ、リンク、設定、デバイス、
 *   Script Propertiesの秘密情報・モデル設定、Gemini使用回数・429休止
 * - 途中失敗時はRESET_IN_PROGRESSを残して通常workerを止め、
 *   同じ関数を再実行すると同じバックアップから続きを行う。
 */
function resetImportedGoodsAndReimport() {
var startedAt = Date.now();
var lock = LockService.getScriptLock();
if (!lock.tryLock(30000)) {
Logger.log('別の処理が実行中のため、リセットを開始しませんでした。');
return;
}
var props = PropertiesService.getScriptProperties();
try {
var missing = missingRequiredProperties_();
if (missing.length) throw new Error('未設定のScript Properties: ' + missing.join(', '));

var backupId = props.getProperty(CONFIG_KEYS.RESET_BACKUP_ID);
var manifest = backupId
? firestoreGet_('resetBackups/' + encodeURIComponent(backupId))
: null;
if (backupId && !manifest &&
props.getProperty(CONFIG_KEYS.RESET_MANIFEST_CREATED)) {
throw new Error('リセット用バックアップが見つかりません: ' + backupId +
'。二重削除を避けるため停止します。');
}
if (backupId && !manifest) {
// 目録作成前に失敗した再実行。まだ削除は始まっていないため、
// 同じバックアップIDで目録を作り直す。
Logger.log('バックアップ目録が未作成のため、同じIDで作り直します: ' + backupId);
backupId = backupId;
manifest = null;
}

if (!manifest) {
var goodsList = firestoreList_('goods');
var processedMails = firestoreList_('processedMails');
var pendingConfirmations = firestoreList_('pendingConfirmations');
var mailGoods = [];
var ambiguousGoods = [];
var keptGoods = [];
goodsList.forEach(function (goods) {
var kind = classifyGoodsForReset_(goods);
if (kind === 'mail') mailGoods.push(goods);
else if (kind === 'ambiguous') ambiguousGoods.push(goods);
else keptGoods.push(goods);
});
var savedResetStartedAt = props.getProperty(CONFIG_KEYS.RESET_STARTED_AT);
var resetStartedAt = savedResetStartedAt ? new Date(savedResetStartedAt) : new Date();
if (!backupId) {
backupId = Utilities.formatDate(resetStartedAt,
prop_(CONFIG_KEYS.TIME_ZONE) || 'Asia/Tokyo', 'yyyyMMdd-HHmmss') +
'-' + String(resetStartedAt.getMilliseconds()).padStart(3, '0');
}
manifest = {
status: 'backing-up',
createdAt: resetStartedAt,
resetStartedAt: resetStartedAt,
goodsIds: mailGoods.map(function (g) { return g.id; }),
processedMailIds: processedMails.map(function (m) { return m.id; }),
pendingConfirmationIds: pendingConfirmations.map(function (p) { return p.id; }),
ambiguousGoodsIds: ambiguousGoods.map(function (g) { return g.id; }),
keptGoodsCount: keptGoods.length
};
Logger.log('リセット対象判定: メール由来グッズ=' + mailGoods.length +
'件（sourceMailIdあり）、processedMails=' + processedMails.length +
'件、pendingConfirmations=' + pendingConfirmations.length +
'件、判定が曖昧なため残すグッズ=' + ambiguousGoods.length +
'件、手動等として残すグッズ=' + keptGoods.length + '件');
Logger.log('リンク・設定・デバイス・秘密情報・モデル設定・Gemini使用回数・429休止は残します。');
Logger.log('バックアップ先: resetBackups/' + backupId);

// フラグを先に立て、バックアップ中も通常workerを止める。
props.setProperties({
RESET_IN_PROGRESS: '1',
RESET_BACKUP_ID: backupId,
RESET_STARTED_AT: resetStartedAt.toISOString()
});
firestorePatch_('resetBackups/' + encodeURIComponent(backupId), manifest);
if (!firestoreGet_('resetBackups/' + encodeURIComponent(backupId))) {
throw new Error('バックアップの目録を作成できませんでした。削除は開始していません。');
}
props.setProperty(CONFIG_KEYS.RESET_MANIFEST_CREATED, '1');
} else {
props.setProperty(CONFIG_KEYS.RESET_IN_PROGRESS, '1');
Logger.log('リセットを再開します。バックアップ先: resetBackups/' + backupId +
'、対象グッズ=' + (manifest.goodsIds || []).length +
'件、processedMails=' + (manifest.processedMailIds || []).length +
'件、pendingConfirmations=' + (manifest.pendingConfirmationIds || []).length +
'件、曖昧なため残すグッズ=' + (manifest.ambiguousGoodsIds || []).length + '件');
}

if (manifest.status !== 'completed') {
// 全件のバックアップ確認が終わるまで、削除へ進まない。
backupResetCollection_(backupId, 'goods', manifest.goodsIds || []);
backupResetCollection_(backupId, 'processedMails', manifest.processedMailIds || []);
backupResetCollection_(backupId, 'pendingConfirmations',
manifest.pendingConfirmationIds || []);
firestorePatch_('resetBackups/' + encodeURIComponent(backupId), {
status: 'deleting',
backedUpAt: manifest.backedUpAt || new Date()
});
Logger.log('バックアップ完了。対象の削除を開始します。');

var deletedGoods = deleteResetCollection_('goods', manifest.goodsIds || []);
var deletedProcessed = deleteResetCollection_('processedMails',
manifest.processedMailIds || []);
var deletedPending = deleteResetCollection_('pendingConfirmations',
manifest.pendingConfirmationIds || []);
Logger.log('削除完了（今回分）: グッズ=' + deletedGoods +
'件、processedMails=' + deletedProcessed +
'件、pendingConfirmations=' + deletedPending + '件');
}

// 再取込の開始位置を戻す。Gemini使用回数と429休止には触れない。
var resetStartedAt2 = manifest.resetStartedAt instanceof Date
? manifest.resetStartedAt
: new Date(manifest.resetStartedAt || manifest.createdAt || Date.now());
props.deleteProperty('PAST_SCAN_DONE');
props.deleteProperty(CONFIG_KEYS.PAST_SCAN_BEFORE_EPOCH);
props.setProperty(CONFIG_KEYS.WORKER_NEXT_CATEGORY, 'mail');
props.setProperty(CONFIG_KEYS.WORKER_NEXT_MAIL_KIND, 'new');
props.setProperty(CONFIG_KEYS.LAST_GMAIL_CHECK_EPOCH,
String(Math.floor(resetStartedAt2.getTime() / 1000)));

// 開いている端末のローカルキャッシュが、削除済みメール由来グッズを
// 再アップロードしないよう、設定側へリセット印を残す。
firestorePatch_('settings/app', {
importedGoodsResetAt: new Date(),
importedGoodsResetBackupId: backupId,
updatedAt: new Date()
});
firestorePatch_('resetBackups/' + encodeURIComponent(backupId), {
status: 'completed',
completedAt: new Date()
});
props.setProperty(CONFIG_KEYS.RESET_LAST_BACKUP_ID, backupId);
props.deleteProperty(CONFIG_KEYS.RESET_IN_PROGRESS);
props.deleteProperty(CONFIG_KEYS.RESET_BACKUP_ID);
props.deleteProperty(CONFIG_KEYS.RESET_STARTED_AT);
props.deleteProperty(CONFIG_KEYS.RESET_MANIFEST_CREATED);
Logger.log('リセット完了。次回workerからメール→画像→情報→過去メールの順で再取込・補完します。');
Logger.log('復元用バックアップ: resetBackups/' + backupId);
return { ok: true, backupId: backupId };
} catch (e) {
Logger.log('リセット未完了: ' + e +
'。通常workerは止めたままです。原因を確認して resetImportedGoodsAndReimport() を再実行してください。');
throw e;
} finally {
addRuntimeMs_(Date.now() - startedAt);
lock.releaseLock();
}
}

/* ============================== Gemini 抽出 ============================== */


/**
 * メール本文の抜粋。先頭だけを切ると後半の明細（商品名・金額・
 * 注文番号・日時・会場）を落とすため、明細らしい箇所の前後を
 * 優先して拾い、元の順序でつなぐ。先頭の文脈も少し残す。
 */
function mailBodyExcerpt_(body, limit) {
var text = String(body || '');
limit = Number(limit || 8000);
if (text.length <= limit) return text;
var headLength = Math.min(800, Math.floor(limit * 0.15));
var windows = [{ start: 0, end: headLength, score: 1 }];
var keywordRe = /(商品名|品名|注文番号|受注番号|予約番号|申込番号|受付番号|注文内容|明細|合計|金額|価格|税込|数量|チケット|券種|入場|リストバンド|日時|開催|会場|場所|受取|受け取り|店頭|交換|当選|抽選|支払|発送|お届け|発売|販売開始|予約開始|受注|申込|申し込み|当選結果|落選|発券|来場|公演|イベント)/g;
var match;
while ((match = keywordRe.exec(text))) {
windows.push({
start: Math.max(0, match.index - 220),
end: Math.min(text.length, match.index + 520),
score: 3
});
}
var moneyRe = /([¥￥][\d,]+|[\d,]+\s*円)/g;
while ((match = moneyRe.exec(text))) {
windows.push({
start: Math.max(0, match.index - 220),
end: Math.min(text.length, match.index + 320),
score: 2
});
}
var dateRe = /(\d{4}年\d{1,2}月\d{1,2}日|\d{1,2}月\d{1,2}日|\d{4}\/\d{1,2}\/\d{1,2})/g;
while ((match = dateRe.exec(text))) {
windows.push({
start: Math.max(0, match.index - 160),
end: Math.min(text.length, match.index + 320),
score: 1
});
}
// 重なる窓を統合し、明細らしさの高い順に予算内へ入れる。
windows.sort(function (a, b) { return a.start - b.start; });
var merged = [];
windows.forEach(function (w) {
var last = merged[merged.length - 1];
if (last && w.start <= last.end) {
last.end = Math.max(last.end, w.end);
last.score += w.score;
} else {
merged.push({ start: w.start, end: w.end, score: w.score });
}
});
var budget = limit - 200; // 区切り文字の分
var picked = [];
var used = 0;
merged.slice().sort(function (a, b) {
return (b.score / Math.max(1, b.end - b.start)) -
(a.score / Math.max(1, a.end - a.start)) || b.score - a.score;
}).forEach(function (w) {
var length = w.end - w.start;
if (used + length > budget) {
if (picked.length && budget - used < 300) return;
w = { start: w.start, end: w.start + Math.max(0, budget - used), score: w.score };
length = w.end - w.start;
if (length < 100) return;
}
picked.push(w);
used += length;
});
if (!picked.length) return text.slice(0, limit);
picked.sort(function (a, b) { return a.start - b.start; });
return picked.map(function (w) {
return text.slice(w.start, w.end).trim();
}).filter(Boolean).join('\n---\n').slice(0, limit);
}

/**
 * 購入方法の判定。抽出値があればそれを使い、無ければ名前・本文の
 * 語で決める。チケット・入場・現地受け取り・店頭交換は、申込や
 * 支払いがオンラインでも現地として扱う。
 */
function classifyPurchaseMethod_(item, extracted, contextText) {
item = item || {};
extracted = extracted || {};
var declared = String(item.purchaseMethod || extracted.purchaseMethod || '')
.trim().toLowerCase();
var hay = [item.name, item.place, extracted.shop, contextText]
.filter(Boolean).join(' ');
var localLike = /(チケット|入場券|入場リストバンド|リストバンド|現地|会場|来場|店頭受取|店頭受け取り|店舗受取|店舗受け取り|現地受取|現地受け取り|会場受取|会場受け取り|交換券|引換券|引き換え|発券|公演|舞台|ライブ|コンサート)/.test(hay);
if (localLike) return 'local';
if (declared === 'local' || declared === 'online') return declared;
if (item.localDateTime || extracted.localDateTime || item.place) return 'local';
if (/(発送|配送|お届け|宅配|通販|オンラインショップ)/.test(hay)) return 'online';
return 'online';
}


/**
 * 商品名が実在の商品を指していない総称・手続き文句か。
 * 「C109イベント まとめ発送予約対象商品」「対象商品」「購入者限定」
 * 「イベント」だけのような名前は新規グッズにしない。具体的な
 * 商品名詞（デスクマット等）が含まれる場合は実商品として扱う。
 */
function isGenericGoodsName_(name) {
var raw = String(name || '').trim();
if (!raw) return true;
var text = raw;
try { text = text.normalize('NFKC'); } catch (e) {}
text = text.toLowerCase()
.replace(/[\s　・:：!！?？「」『』【】\[\]()（）\-_~〜.,、。/\\|｜'"’‘“”&＆+＋*＊#＃@＠]/g, '');
if (!text) return true;
var concrete = /(デスクマット|アクリル|タペストリー|リストバンド|チケット|入場券|フィギュア|ぬいぐるみ|缶バッジ|缶バッチ|キーホルダー|ポスター|クリアファイル|資料集|設定集|単行本|コミック|画集|文庫|雑誌|ムック|シャツ|パーカー|トートバッグ|ポーチ|ステッカー|ブロマイド|色紙|下敷き|マグカップ|タオル|カタログ|同人誌|新刊|既刊|セット|box|cd|dvd|blu-?ray)/i;
if (concrete.test(text)) return false;
var rest = text;
['まとめ発送予約対象商品', 'まとめ発送対象商品', '予約対象商品',
'発送対象商品', '対象商品', 'まとめ発送', '予約対象', '発送対象',
'購入者限定', '予約商品', '注文商品', '購入商品', '対象', '商品',
'イベント', 'グッズ', '限定', '予約', '発送', '配送', 'お届け',
'まとめ', '手続き', 'ご案内', 'お知らせ', '受付', '申込', '申し込み',
'購入', '注文', '完了', 'その他', '一式'].forEach(function (token) {
rest = rest.split(token).join('');
});
if (!rest) return true;
if (/^[a-z]{0,4}\d{1,5}$/.test(rest)) return true; // C109 のような催事コードだけ
if (/^\d+$/.test(rest)) return true;
if (rest.length <= 3 &&
/(対象|限定|予約|発送|イベント|商品)/.test(text)) return true;
return false;
}

/**
 * 号・年・巻などの判別情報が食い違うか。
 * 例: 対象が「2027年2月号」なのに出典が「2026年2月号」なら不一致。
 * 判別情報が片側にしか無い場合は不一致としない。
 */
function discriminatorMismatch_(goodsName, otherText) {
var a = String(goodsName || '');
var b = String(otherText || '');
if (!a || !b) return false;
var issueA = a.match(/(\d{4})\s*年\s*(\d{1,2})\s*月号/);
var issueB = b.match(/(\d{4})\s*年\s*(\d{1,2})\s*月号/);
if (issueA && issueB &&
(Number(issueA[1]) !== Number(issueB[1]) ||
Number(issueA[2]) !== Number(issueB[2]))) return true;
var monthA = a.match(/(\d{1,2})\s*月号/);
var monthB = b.match(/(\d{1,2})\s*月号/);
if (monthA && monthB && Number(monthA[1]) !== Number(monthB[1])) return true;
var volA = a.match(/(?:第\s*)?(\d{1,3})\s*巻/);
var volB = b.match(/(?:第\s*)?(\d{1,3})\s*巻/);
if (volA && volB && Number(volA[1]) !== Number(volB[1])) return true;
// 裸の巻数（「死亡遊戯で飯を食う。 11『…』」対「…。7 メロンブックス
// 限定版」）も判別情報。巻の字が無いだけで別巻を受け入れていたのが
// 2026-12-20の11巻→7巻書き換えの原因。年・月号・日・価格・サイズ・
// 催事コード（C109等）の数字は巻数として数えない。
var bareVol = function (t) {
var x = String(t).normalize('NFKC')
.replace(/\d{4}\s*年\s*\d{1,2}\s*月号/g, ' ')
.replace(/\d{1,2}\s*月号/g, ' ')
.replace(/\d{4}\s*年/g, ' ')
.replace(/[A-Za-z]\d{2,}/g, ' ')
.replace(/\d[\d,]*\s*円/g, ' ')
.replace(/[A-Za-z]\d/g, ' ')
.replace(/\d+\s*(cm|mm|ml|g|kg|ページ|頁|個|点|種|枚|本|セット)/gi, ' ');
var m = x.match(/(?:^|[\s　・:：!！?？「」『』【】\[\]()（）\-_~〜.,、。/\\|｜'"’‘“”&＆+＋*＊#＃@＠])(\d{1,3})(?=$|[\s　・:：!！?？「」『』【】\[\]()（）\-_~〜.,、。/\\|｜'"’‘“”&＆+＋*＊#＃@＠巻号])/);
return m ? Number(m[1]) : null;
};
var bareA = bareVol(a);
var bareB = bareVol(b);
if (bareA !== null && bareB !== null && bareA !== bareB) return true;
// 版・特典の種類が両側にあって食い違う場合は別商品
// （B2タペストリー付き対小冊子付き、デスクマット対アクリルジオラマ等）。
var editionTokens = ['タペストリー', '小冊子', 'クリアファイル',
'デスクマット', 'アクリルジオラマ', 'アクリルスタンド', '缶バッジ',
'キーホルダー', 'ポスター', 'フィギュア', 'ぬいぐるみ', 'リストバンド',
'設定資料集', '画集', 'ドラマCD', 'サウンドトラック'];
var toksA = editionTokens.filter(function (t) { return a.indexOf(t) >= 0; });
var toksB = editionTokens.filter(function (t) { return b.indexOf(t) >= 0; });
if (toksA.length && toksB.length &&
!toksA.some(function (t) { return toksB.indexOf(t) >= 0; })) return true;
return false;
}

/** 商品名の年（号の年）より1年以上前の販売開始・配送日は別年号の疑い。 */
function dateTooOldForGoods_(goodsName, date) {
var m = String(goodsName || '').match(/(\d{4})\s*年\s*\d{1,2}\s*月号/);
if (!m || !date) return false;
var d = date instanceof Date ? date : parseDate_(date);
if (!d) return false;
return d.getFullYear() < Number(m[1]) - 1;
}

/**
 * 本文から販売開始・予約開始・受注開始の日付を、根拠文面付きで
 * 決定的に拾う。年が書かれていない日付は推測になるため拾わない。
 * 発売日は販売開始ではないので拾わない。
 */
function saleStartFromText_(text) {
var body = String(text || '');
// 期間表記（販売期間・予約期間・受注期間）は終了日・締切を拾いやすい。
// 2026-12-20にデスクマットへ入った12月31日は予約期間の終わり側の
// 疑いが強い。開始と明記された日付だけを販売開始にする。
var patterns = [
/(販売開始|予約開始|受注開始)[^。\n]{0,80}?(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日(?:\s*(\d{1,2})\s*[:時]\s*(\d{2})\s*分?)?/,
/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日(?:\s*(\d{1,2})\s*[:時]\s*(\d{2})\s*分?)?[^。\n]{0,30}?(販売開始|予約開始|受注開始)/,
/(販売期間|受注期間|予約期間)[^。\n]{0,40}?(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日(?:\s*(\d{1,2})\s*[:時]\s*(\d{2})\s*分?)?\s*(?:から|〜|~|-)/
];
for (var i = 0; i < patterns.length; i++) {
var m = body.match(patterns[i]);
if (!m) continue;
var y, mo, d, hh, mm;
if (i !== 1) { y = m[2]; mo = m[3]; d = m[4]; hh = m[5]; mm = m[6]; }
else { y = m[1]; mo = m[2]; d = m[3]; hh = m[4]; mm = m[5]; }
var iso = y + '-' + ('0' + mo).slice(-2) + '-' + ('0' + d).slice(-2);
if (hh !== undefined && mm !== undefined) {
iso += 'T' + ('0' + hh).slice(-2) + ':' + mm + ':00+09:00';
}
var evidence = m[0].trim();
if (!evidenceSupports_(evidence, iso)) continue;
return { saleStartAt: iso, saleStartEvidence: evidence };
}
return null;
}

/**
 * 本文から発売日を根拠文面付きで決定的に拾う（goods-log81）。
 * 配送予定欄では最初に発売日が入る設計なので、商品ページ本文や
 * 検索結果に「発売日：2026年12月25日」と明記されていれば、
 * Gemini枠を待たずにその場で入れる。年なし・曖昧な時期は拾わない。
 */
function releaseDateFromText_(text) {
var body = String(text || '');
var patterns = [
/(発売日|発売予定日|リリース日)[^。\n]{0,40}?(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/,
/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日[^。\n]{0,20}?(発売|リリース)/,
/(発売日|発売予定日|リリース日)[^。\n]{0,40}?(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/
];
for (var i = 0; i < patterns.length; i++) {
var m = body.match(patterns[i]);
if (!m) continue;
var y, mo, d;
if (i === 1) { y = m[1]; mo = m[2]; d = m[3]; }
else { y = m[2]; mo = m[3]; d = m[4]; }
var iso = y + '-' + ('0' + mo).slice(-2) + '-' + ('0' + d).slice(-2);
var evidence = m[0].trim();
if (deliveryEvidenceKind_(evidence, iso) !== 'release') continue;
return { saleStartAt: iso, saleStartEvidence: evidence, deliveryKind: 'release' };
}
return null;
}

/**
 * 検索・商品ページ本文から、根拠が明記された発売日・販売開始を
 * Geminiなしでその場に入れる（goods-log81/82）。
 * 発売日と販売開始は同じ扱いで saleStartAt へ入れる。配送予定は
 * 届く日だけなので発売日を入れない。
 * 候補を集めるだけで終わらせず、集めた本文にある確定情報は
 * 同じ工程で挿入する。既存値・手動項目・号年巻違いは上書きしない。
 */
function applyDeterministicInfo_(goods, text) {
if (!goods || !text || isGenericGoodsName_(goods.name)) return [];
var fields = {};
if (goods.purchaseMethod !== 'local' && goods.status !== 'arrived' &&
!goods.saleStartAt && !isManualField_(goods, 'saleStartAt')) {
var sale = saleStartFromText_(text);
var release = sale ? null : releaseDateFromText_(text);
var found = sale || release;
if (found &&
!discriminatorMismatch_(goods.name, found.saleStartEvidence) &&
!dateTooOldForGoods_(goods.name, found.saleStartAt)) {
fields.saleStartAt = parseDate_(found.saleStartAt);
fields.saleStartEvidence = found.saleStartEvidence;
}
}
Object.keys(fields).forEach(function (key) {
if (!fields[key]) delete fields[key];
});
if (!Object.keys(fields).length) return [];
var diffs = patchGoodsDiffs_(goods, fields);
logGoodsDiffs_(goods.name, diffs, '');
return diffs;
}

function extractMailWithGemini_(message, options) {
options = options || {};
var t0 = Date.now();
var html = message.getBody() || '';
var body = message.getPlainBody() || stripHtml_(html);
body = mailBodyExcerpt_(body, options.bodyLimit || 8000);
var imageCandidates = (options.imageCandidates || extractImageCandidates_(html)).slice(0, 10);
var linkedPages = options.linkedPages || [];
Logger.log('メール抽出開始 mailId=' + message.getId() + ' リンク先情報 ' + linkedPages.length + '件');
linkedPages.forEach(function (page) { (page.images || []).forEach(function (u) { if (imageCandidates.indexOf(u) < 0) imageCandidates.push(u); }); });
var prompt = [
'次のメールが、グッズの注文・予約・受注・当選・抽選・申込・支払い・チケット・入場・交換・発送・到着に関するものか判定し、内容をJSONで抽出してください。',
'ルール:',
'- メールに書かれていない情報は推測しない。不明な項目は空文字またはnullにする。',
'- 配送時期が「2027年2月上旬」「12月中」「12月下旬」「月末」「年内」「2026年12月」のように曖昧な場合は、deliveryDate も deliveryEstimateText も入れない（null・空文字）。曖昧な時期は記録しない。具体的な日付が書かれている場合だけ入れる。月末日などへ変換しない。勝手に日付を作らない。',
'- deliveryEvidence には配送時期が書かれた本文の一文をそのまま引用する。引用できない配送日・配送時期は入れない。saleStartEvidence には販売開始が書かれた本文の一文をそのまま引用する。引用できない販売開始は入れない。',
'- 日付が確定している場合だけ deliveryDate / purchaseDate / saleStartAt / localDateTime / localEndDateTime にISO8601形式で入れる。',
'- price は円の整数。分からなければnull。送料は含めない。',
'- 商品が複数あれば items に分ける。',
'- 「まとめ発送予約対象商品」「対象商品」「購入者限定」「イベント」のような手続き文句・総称を商品名にしない。対象の実商品が本文に列挙されていれば、その商品ごとに items へ分ける。実商品名が特定できない場合は、name を空文字にした item を1件だけ返す（既存グッズの更新か確認待ちに回すため）。',
'- 販売開始・予約開始・受注開始・発売日の日時が書かれていれば saleStartAt に入れ、saleStartEvidence にその一文を引用する。受注・予約開始が別に分かる場合はそちらを優先する。',
'- mailType は planned（抽選申込・当選・落選後の申込・支払い待ち・これから購入や交換）/ order（注文・予約・受注・申込の確定、支払い完了、発券）/ shipping（発送）/ delivery（配達完了・到着・受取完了）/ other のいずれか。',
'- purchaseMethod は商品ごとに local（現地）/ online（通販）のどちらか。チケット・入場・リストバンド・現地受け取り・店頭受け取り・会場交換は、申込や支払いがオンラインでも local。配送で届くものは online。',
'- localDateTime は現地の開催・入場・受け取り・交換の開始日時、localEndDateTime は終了日時、place は会場・店舗などの場所。購入日・販売開始・申込期限を localDateTime に入れない。',
'- identifiers には本文やリンク先に明記されたISBN・JAN・型番・品番・商品コードだけを入れる。無ければ空配列。',
'- name には判別に必要な情報を含める。日程、券種（午前入場・アーリー入場など）、キャラクター、版、サイズ、色などがメールやリンク先にあれば省略しない。イベント名だけの名前は禁止。チケットなら「○日目 午前入場リストバンド」のように券種まで名前に含める。',
'- リンク先情報がある場合は、商品名・作品名・画像・配送時期・現地日時・場所の補完に使う。メールと食い違う場合はメールを優先する。',
'- work は商品名や本文に作品名・シリーズ名が明記されている場合だけ入れる。合同誌・複数作品をまとめたものは work を「合同誌」、創作は「創作」とする。',
'- 発売日は販売開始と同じ扱いで saleStartAt に入れる（saleStartEvidenceに引用）。deliveryDate / deliveryEstimateText には、お届け予定・到着予定・配達予定・配送日として具体的な届く日が書かれている場合だけ入れる。発送予定日だけは届く日ではないので入れない。曖昧な時期しか書かれていなければ両方とも空にする。',
'- imageUrl は下の画像候補から、その商品の画像だと確信できるものだけを選ぶ。ロゴ・バナー・アイコン・店のマスコットや店員キャラクターは選ばない。確信がなければ空文字。',
'リンク先情報:',
linkedPages.map(function (page) { return 'URL: ' + page.url + '\nタイトル: ' + page.title + '\n本文抜粋: ' + page.text; }).join('\n---\n') || 'なし',
'画像候補:',
imageCandidates.join('\n') || 'なし',
'',
'件名: ' + (message.getSubject() || ''),
'差出人: ' + (message.getFrom() || ''),
'日時: ' + message.getDate().toISOString(),
'本文:',
body
].join('\n');

var schema = {
type: 'OBJECT',
properties: {
isGoodsMail: { type: 'BOOLEAN'},
mailType: { type: 'STRING', enum: ['planned', 'order', 'shipping', 'delivery', 'other']},
orderNumber: { type: 'STRING'},
shop: { type: 'STRING'},
purchaseMethod: { type: 'STRING', enum: ['online', 'local']},
localDateTime: { type: 'STRING', nullable: true},
localEndDateTime: { type: 'STRING', nullable: true},
place: { type: 'STRING'},
purchaseDate: { type: 'STRING', nullable: true},
deliveryDate: { type: 'STRING', nullable: true},
deliveryEstimateText: { type: 'STRING'},
deliveryEvidence: { type: 'STRING'},
items: {
type: 'ARRAY',
items: {
type: 'OBJECT',
properties: {
name: { type: 'STRING'},
work: { type: 'STRING'},
price: { type: 'INTEGER', nullable: true},
quantity: { type: 'INTEGER', nullable: true},
sourceUrl: { type: 'STRING'},
imageUrl: { type: 'STRING'},
purchaseMethod: { type: 'STRING', enum: ['online', 'local']},
localDateTime: { type: 'STRING', nullable: true},
localEndDateTime: { type: 'STRING', nullable: true},
place: { type: 'STRING'},
identifiers: { type: 'ARRAY', items: { type: 'STRING' }},
saleStartAt: { type: 'STRING', nullable: true},
saleStartEvidence: { type: 'STRING'},
deliveryDate: { type: 'STRING', nullable: true},
deliveryEstimateText: { type: 'STRING'},
deliveryEvidence: { type: 'STRING'}
},
required: ['name']
}
}
},
required: ['isGoodsMail', 'mailType', 'items']
};

var extracted = geminiJson_(prompt, schema, 8192, options.stage || 'mail-extraction');
// 注文番号はメール件名・本文にそのまま明記された値だけ採用する。
// 照合が無かったため、抽出が商品ごとに連番のような値を返し、
// まとめ発送の1つの注文番号が商品ごとに違う値になった
// （2026-12-20画面: 123634021/022/023等）。
var mailTextForOrder = (message.getSubject() || '') + '\n' + body;
var extractedOrder = String(extracted.orderNumber || '').trim();
if (extractedOrder &&
mailTextForOrder.replace(/[\s　]/g, '').indexOf(
extractedOrder.replace(/[\s　]/g, '')) < 0) {
Logger.log('注文番号不採用：' + extractedOrder +
'（メール本文に明記が無いため入れません）');
extracted.orderNumber = '';
}
// 根拠文面に正確な日付が一続きで無い配送日は採用しない。
// 曖昧な時期を月末日に変換した値もここで落とす（goods-log56）。
[extracted].concat(extracted.items || []).forEach(function (obj) {
if (!obj) return;
if (obj.deliveryDate &&
!deliveryEvidenceKind_(obj.deliveryEvidence, obj.deliveryDate)) {
obj.deliveryDate = null;
}
if (obj.deliveryEstimateText &&
(isVagueDeliveryText_(obj.deliveryEstimateText) ||
!isValidDeliveryText_(obj.deliveryEstimateText) ||
!deliveryEvidenceKind_(obj.deliveryEvidence, obj.deliveryEstimateText))) {
obj.deliveryEstimateText = '';
}
if (obj.saleStartAt &&
!evidenceSupports_(obj.saleStartEvidence, obj.saleStartAt)) {
obj.saleStartAt = null;
}
});
var allText = (message.getSubject() || '') + ' ' + body + ' ' + linkedPages.map(function (page) { return page.title + ' ' + page.text; }).join(' ');
(extracted.items || []).forEach(function (item) {
item.purchaseMethod = classifyPurchaseMethod_(item, extracted,
(extracted.items || []).length === 1 ? allText : (message.getSubject() || ''));
['アーリー入場', '午前入場', '一般入場', '1日目', '2日目', '3日目'].forEach(function (word) {
if (allText.indexOf(word) >= 0 && String(item.name || '').indexOf(word) < 0 &&
/コミックマーケット|コミケ|入場|リストバンド|チケット/.test(String(item.name || '') + allText.slice(0, 500))) {
item.name = String(item.name || '').trim() + ' ' + word;
}
});
// リンク先の先頭画像は店のマスコット等のことがあるため直接採用しない。
// 画像工程で候補として視覚判定する。
// 画像検索は画像工程で別に行う。ここでは候補を返すだけ。
});
if ((extracted.items || []).length === 1 &&
!extracted.items[0].saleStartAt) {
var deterministicSaleStart = saleStartFromText_(body + '\n' +
linkedPages.map(function (page) {
return page.title + ' ' + page.text;
}).join('\n'));
if (deterministicSaleStart) {
extracted.items[0].saleStartAt = deterministicSaleStart.saleStartAt;
extracted.items[0].saleStartEvidence =
deterministicSaleStart.saleStartEvidence;
}
if (!extracted.items[0].deliveryDate &&
!extracted.items[0].deliveryEstimateText && !extracted.deliveryDate) {
var deterministicRelease = releaseDateFromText_(body + '\n' +
linkedPages.map(function (page) {
return page.title + ' ' + page.text;
}).join('\n'));
if (deterministicRelease) {
if (!extracted.items[0].saleStartAt) {
extracted.items[0].saleStartAt = deterministicRelease.saleStartAt;
extracted.items[0].saleStartEvidence = deterministicRelease.saleStartEvidence;
}
}
}
}
extracted.imageCandidates = imageCandidates;
Logger.log('メール抽出終了 mailId=' + message.getId() + ' ' + (Date.now()-t0) + 'ms');
return extracted;
}

function extractImageCandidates_(html) {
var urls = [];
var seen = {};
var re = /<img[^>]+src=["']([^"']+)["']/gi;
var m;
while ((m = re.exec(html || '')) && urls.length < 20) {
var url = m[1].replace(/&amp;/g, '&');
if (!/^https?:\/\//i.test(url)) continue;
if (isShopDefaultImage_(url, '')) continue;
if (seen[url]) continue;
seen[url] = true;
urls.push(url);
}
return urls;
}



/* ============================== 工程分割 ============================== */

function loadWorkerGoods_() {
return firestoreList_('goods').filter(function (goods) {
return!goods.deletedAt &&
['planned', 'waiting', 'purchased', 'arrived'].indexOf(goods.status) >= 0;
});
}

function dateMs_(value) {
if (!value) return 0;
var time = value instanceof Date? value.getTime(): new Date(value).getTime();
return isNaN(time)? 0: time;
}

function minutesFromNow_(minutes) {
return new Date(Date.now() + minutes * 60 * 1000);
}

function isDue_(value) {
return!value || dateMs_(value) <= Date.now();
}

/**
* 既存グッズの商品名・作品名・画像は、補完・検索・メール抽出で
* 書き換えない。補完は空欄のときだけ（goods-log82）。
* 名前が変わると検索・画像判定の対象自体が別商品にすり替わるため、
* 共通の書き込み口で必ず止める。nullへのクリア（誤画像・曖昧時期の
* 除去など）は通す。
*/
var PROTECTED_GOODS_FIELDS_ = [
'name', 'normalizedName', 'work', 'price', 'quantity', 'purchaseMethod',
'shop', 'orderNumber', 'sourceUrl', 'imageUrl', 'imageData',
'purchaseDate', 'saleStartAt', 'deliveryDate', 'deliveryEstimateText',
'localDateTime', 'localEndDateTime', 'place', 'memo', 'themeColor',
'arrivedAt', 'deletedAt'
];

function isEmptyGoodsValue_(key, value) {
if (value === null || value === undefined) return true;
if (key === 'quantity') return !(Number(value) >= 1);
if (key === 'price') return value === '' || isNaN(Number(value));
if (value instanceof Date) return isNaN(value.getTime());
return String(value).trim() === '';
}

function goodsValuesEqual_(a, b) {
var am = a instanceof Date ? a.getTime() : null;
var bm = b instanceof Date ? b.getTime() : null;
if (am !== null || bm !== null) return am === bm;
return String(a === null || a === undefined ? '' : a) ===
String(b === null || b === undefined ? '' : b);
}

/** 日付だけの根拠では時刻を作らない。Asia/Tokyoの0時として保存し、
 * 表示でも日付だけになるようにする（UTC 0時は日本で09:00になる）。 */
function dateOnlyJst_(value) {
var date = value instanceof Date ? value : parseDate_(value);
if (!date) return null;
var tz = prop_(CONFIG_KEYS.TIME_ZONE) || 'Asia/Tokyo';
var ymd = Utilities.formatDate(date, tz, 'yyyy-MM-dd');
return new Date(ymd + 'T00:00:00+09:00');
}

function saleStartEvidenceOk_(evidence, value) {
var ev = String(evidence || '');
// 締切・終了・まで・発送時期は販売開始ではない。開始・発売日の
// 明記が同じ文面に無い限り採用しない。
if (/(締切|締め切り|終了|受付終了|予約受付は|発送時期|発送予定|お届け)/.test(ev) &&
!/(販売開始|予約開始|受注開始|発売日|発売予定日)/.test(ev)) return false;
if (/(販売期間|受注期間|予約期間)/.test(ev) &&
!/(販売開始|予約開始|受注開始|発売日|から)/.test(ev)) return false;
if (!/(販売開始|予約開始|受注開始|販売期間|受注期間|予約期間|発売日|発売予定日|リリース日)/.test(ev)) return false;
var date = value instanceof Date ? value : parseDate_(value);
if (!date) return false;
var tz = prop_(CONFIG_KEYS.TIME_ZONE) || 'Asia/Tokyo';
var ymd = Utilities.formatDate(date, tz, 'yyyy-MM-dd');
return evidenceSupports_(ev, ymd) || evidenceSupports_(ev, String(value || ''));
}

/**
 * 既存グッズの書き換えガードは経路ごとに分ける（goods-log85）。
 * - 検索・情報補完・画像判定: 既存値は書き換えず、空欄補完だけ。
 * - 店からの最新メール: 対象が確実に特定でき、古いメールでない場合に
 *   限り、opts.mailUpdateFields の項目（配送予定・購入日・注文番号・
 *   状態の前進）だけ最新値へ更新できる。まとめ発送で注文番号や
 *   配送時期が変わる正当な更新を止めないため。
 * - 手動項目は patchGoodsState_/patchGoodsDiffs_ で先に外すので、
 *   どの経路でも書き換えない。
 * 状態は前進だけ、識別子は和集合だけ。誤画像・曖昧時期などの掃除は
 * opts.allowClear で明示した場合だけ通す。
 */
var MAIL_UPDATE_FIELDS_ = [
'name', 'normalizedName', 'work', 'price', 'quantity', 'shop',
'status', 'deliveryDate', 'deliveryEstimateText',
'purchaseDate', 'orderNumber', 'arrivedAt'
];
// 検索・商品ページ補完で上書きしてよいのは、特定済みページ等の
// 根拠で確認できた項目だけ（opts.verifiedFields）。名前・注文番号・
// 購入日・画像は検索では書き換えない。
var VERIFIED_UPDATE_FIELDS_ = [
'work', 'price', 'saleStartAt', 'deliveryDate', 'deliveryEstimateText',
'localDateTime', 'place', 'sourceUrl'
];
function guardExistingGoodsFields_(goods, fields, opts) {
opts = opts || {};
var allowClear = {};
(opts.allowClear || []).forEach(function (k) { allowClear[k] = true; });
var allowOverwrite = {};
(opts.allowOverwrite || []).forEach(function (k) { allowOverwrite[k] = true; });
// 最新メール更新として明示された項目だけ、保護対象でも上書きを通す。
// 呼び出し側（mergeLatestMailFields_）が特定・新旧・根拠を判定済み。
(opts.mailUpdateFields || []).forEach(function (k) {
if (MAIL_UPDATE_FIELDS_.indexOf(k) >= 0) allowOverwrite[k] = true;
});
(opts.verifiedFields || []).forEach(function (k) {
if (VERIFIED_UPDATE_FIELDS_.indexOf(k) >= 0) allowOverwrite[k] = true;
});
var out = {};
Object.keys(fields || {}).forEach(function (key) { out[key] = fields[key]; });
if (!goods || !goods.id) return out;
// 販売開始: 販売開始・予約開始・発売日として明記された根拠がある
// 場合だけ入れる。根拠に時刻が無ければ日付だけにする。
if ('saleStartAt' in out && out.saleStartAt) {
var evidence = String(out.saleStartEvidence || goods.saleStartEvidence || '');
if (!saleStartEvidenceOk_(evidence, out.saleStartAt)) {
delete out.saleStartAt;
} else if (!/(\d{1,2}\s*[:時]\s*\d{2})/.test(evidence)) {
out.saleStartAt = dateOnlyJst_(out.saleStartAt);
} else {
out.saleStartAt = parseDate_(out.saleStartAt);
}
}
PROTECTED_GOODS_FIELDS_.forEach(function (key) {
if (!(key in out) || allowOverwrite[key]) return;
var current = goods[key];
// 画像は imageUrl / imageData のどちらか既存があれば両方守る。
if (key === 'imageUrl' || key === 'imageData') {
current = goods.imageUrl || goods.imageData;
}
if (isEmptyGoodsValue_(key, current)) return;
if (goodsValuesEqual_(current, out[key])) return;
if (allowClear[key] && isEmptyGoodsValue_(key, out[key])) return;
delete out[key];
});
if ('status' in out && goods.status &&
statusRank_(out.status) <= statusRank_(goods.status)) {
delete out.status;
}
if ('identifiers' in out && Array.isArray(out.identifiers)) {
var merged = mergeIdentifiers_([
(goods.identifiers || []).map(function (v) { return { type: '識別子', value: v }; }),
out.identifiers.map(function (v) { return { type: '識別子', value: v }; })
]).map(function (id) { return id.value; });
if (merged.join(',') === (goods.identifiers || []).join(',')) {
delete out.identifiers;
} else {
out.identifiers = merged;
}
}
return out;
}

function stripExistingIdentityFields_(goods, fields, opts) {
return guardExistingGoodsFields_(goods, fields, opts);
}

function patchGoodsState_(goods, fields, opts) {
fields = stripManualFields_(goods, fields);
fields = guardExistingGoodsFields_(goods, fields, opts);
if (!Object.keys(fields).length) return;
firestorePatch_('goods/' + encodeURIComponent(goods.id), fields);
Object.keys(fields).forEach(function (key) { goods[key] = fields[key];});
}

/**
 * 手動項目（manualFields）はメール・検索補完で上書きしない。
 * フロントは「項目→編集時刻」のマップで保存する。配列形式と
 * フロント側の別名が混じっても効くよう対応表を持つ。
 */
var MANUAL_FIELD_ALIASES_ = {
method: 'purchaseMethod',
eventAt: 'localDateTime',
eventEndAt: 'localEndDateTime',
deliveryAt: 'deliveryDate',
deliveryText: 'deliveryEstimateText',
purchaseAt: 'purchaseDate',
arrivalAt: 'arrivedAt',
image: 'imageUrl'
};

function manualFieldSet_(goods) {
var set = {};
var raw = (goods && goods.manualFields) || [];
var names = Array.isArray(raw) ? raw : Object.keys(raw);
names.forEach(function (field) {
var name = String(field || '').trim();
if (!name) return;
set[name] = true;
if (MANUAL_FIELD_ALIASES_[name]) set[MANUAL_FIELD_ALIASES_[name]] = true;
if (name === 'imageUrl' || name === 'imageData' || name === 'image') {
set.imageUrl = true;
set.imageData = true;
}
});
return set;
}

function isManualField_(goods, field) {
return !!manualFieldSet_(goods)[field];
}

/** 補完で書こうとしている項目から手動項目を外す（元のfieldsは変えない）。 */
function stripManualFields_(goods, fields) {
var manual = manualFieldSet_(goods);
if (!Object.keys(manual).length) return fields || {};
var out = {};
Object.keys(fields || {}).forEach(function (key) {
if (!manual[key]) out[key] = fields[key];
});
return out;
}

function isImageMissing_(goods) {
if (isManualField_(goods, 'imageUrl') || isManualField_(goods, 'imageData')) {
return false;
}
return !goods.imageUrl && !goods.imageData;
}

/**
 * 不足判定は状態ごとに行う。
 * - 作品名・価格: どの状態でも（手動項目を除く）
 * - 通販・予定: 販売開始と配送時期（買う前に必要）
 * - 通販・配送待ち: 配送時期だけ。もう買っているので販売開始を
 *   埋めるためにGemini枠を使わない（ついでに根拠付きで取れた
 *   場合だけ入れる）。到着済も販売開始は探さない
 * - 現地・予定／購入済: 現地日時と場所
 * - 到着済: 日時・場所は探さない
 */
function missingInfoFields_(goods) {
var manual = manualFieldSet_(goods);
var missing = [];
function need(field, isMissing) {
if (isMissing && !manual[field]) missing.push(field);
}
need('work', !String(goods.work || '').trim());
need('price', goods.price === '' || goods.price === null ||
goods.price === undefined);
var local = goods.purchaseMethod === 'local';
if (local) {
if (goods.status === 'planned' || goods.status === 'purchased') {
need('localDateTime', !goods.localDateTime);
need('place', !String(goods.place || '').trim());
}
} else {
if (goods.status === 'planned' || goods.status === 'waiting') {
need('saleStartAt', !goods.saleStartAt);
}
// 配送予定は届く日だけ。発送・お届けメールで分かるまで未定で、
// 検索で埋める対象にしない（発売日は販売開始として探す）。
}
return missing;
}

function needsInfo_(goods) {
return missingInfoFields_(goods).length > 0;
}

/** 配送時期は日本の英数字表記だけ通す。中国語表記（周三等）や
 * 根拠のない表記をそのまま表示しないための検証。 */
function isValidDeliveryText_(text) {
var t = String(text || '').trim();
if (!t) return false;
if (/(周|星期|禮拜|礼拜)/.test(t)) return false;
return /^\d{4}年\d{1,2}月(\d{1,2}日|上旬|中旬|下旬|中|末)?(頃|ごろ)?$/.test(t) ||
/^\d{1,2}月(\d{1,2}日|上旬|中旬|下旬|中|末)(頃|ごろ)?$/.test(t) ||
/^\d{4}年内(頃|ごろ)?$/.test(t) ||
/^\d{4}\/\d{1,2}(\/\d{1,2})?$/.test(t);
}

/** 曖昧な配送時期か（goods-log79）。上旬・中旬・下旬・月中・月末・
 * 年内・年月だけは自動で入れない。具体的な日付が根拠付きで
 * 出たときだけ入れる。手入力した曖昧時期は表示・保持の対象。 */
function isVagueDeliveryText_(text) {
var t = String(text || '').trim();
if (!t) return false;
if (/(上旬|中旬|下旬)/.test(t)) return true;
if (/^\d{4}年内(頃|ごろ)?$/.test(t)) return true;
if (/^(\d{4}年)?\d{1,2}月(中|末)(頃|ごろ)?$/.test(t)) return true;
if (/^\d{4}年\d{1,2}月(頃|ごろ)?$/.test(t)) return true;
if (/^\d{4}\/\d{1,2}$/.test(t)) return true;
return false;
}

/** 抽出値が根拠文面に実際に含まれるか。日付は数字の並びで照合する。 */
function evidenceSupports_(evidence, valueText) {
var ev = String(evidence || '');
var v = String(valueText || '').trim();
if (!ev || !v) return false;
// 正確な日付（ISO・「2026年12月31日」・「12月31日」・「2026/12/31」）は、
// 根拠の中に年月日が一続きで書かれている場合だけ通す。
// 「2026年12月下旬」や別の数字（価格・注文番号等）から月末日などを
// 組み立てた日付は通さない（goods-log56/75）。
var exact = v.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2}))?/) ||
v.match(/^(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*日/) ||
v.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/);
if (exact) {
var y = exact[1] ? Number(exact[1]) : null;
var mo = Number(exact[2]), d = Number(exact[3]);
var patterns = [];
if (y) {
patterns.push(new RegExp(y + '\\s*年\\s*' + mo + '\\s*月\\s*' + d + '\\s*日'));
patterns.push(new RegExp(y + '[-/]0?' + mo + '[-/]0?' + d + '(?!\\d)'));
}
patterns.push(new RegExp('(^|[^0-9])' + mo + '\\s*月\\s*' + d + '\\s*日'));
var match = null;
for (var i = 0; i < patterns.length && !match; i++) match = ev.match(patterns[i]);
if (!match) return false;
// 年が無い値で、根拠側に別の年が付いている場合は通さない。
if (!y) {
var before = ev.slice(Math.max(0, match.index - 12), match.index);
if (/\d{4}\s*年/.test(before)) return false;
}
// 曖昧な時期（下旬・月中・月末・年内）が根拠にあるのに月末日を
// 確定日として出すのは変換の疑い。確定日が発送・お届け・発売などに
// 直接結び付いて書かれている場合だけ通す（goods-log75）。
var lastDay = y ? new Date(y, mo, 0).getDate() : 31;
if (d === lastDay && /(下旬|月中|月末|年内)/.test(ev)) {
var beforeKw = ev.slice(Math.max(0, match.index - 10), match.index);
var afterKw = ev.slice(match.index + match[0].length,
match.index + match[0].length + 10);
if (/(まで|締切|締め切り|期限)/.test(afterKw)) return false;
if (!/(発送|お届け|配送|到着|発売|リリース)/.test(beforeKw) &&
!/(発送|お届け|配送|到着|発売|リリース)/.test(afterKw.split('。')[0])) return false;
}
if (exact[4] !== undefined &&
!(Number(exact[4]) === 0 && Number(exact[5]) === 0)) {
var timeRe = new RegExp(Number(exact[4]) + '\\s*[:時]\\s*0?' + Number(exact[5]));
if (!timeRe.test(ev)) return false;
}
return true;
}
// 曖昧な時期は、月と時期の語が一続きで根拠にある場合だけ通す。
var vague = v.match(/^(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(上旬|中旬|下旬|中|末)(頃|ごろ)?$/) ||
v.match(/^(\d{4})\s*年内(頃|ごろ)?$/);
if (vague) {
if (vague[3]) {
var word = vague[3];
var re = new RegExp((vague[1] ? vague[1] + '\\s*年\\s*' : '') +
Number(vague[2]) + '\\s*月\\s*' + word);
if (re.test(ev)) return true;
// 「12月中」「12月末」は「12月中旬」等の表記でも支える。
if (word === '中') return new RegExp(Number(vague[2]) + '\\s*月\\s*中').test(ev);
if (word === '末') return new RegExp(Number(vague[2]) + '\\s*月\\s*(末|下旬)').test(ev);
return false;
}
return new RegExp(vague[1] + '\\s*年内').test(ev) || /年内/.test(ev);
}
// 年月だけの表記（「2026年12月」）は年月が一続きの場合だけ。
var ym = v.match(/^(\d{4})\s*年\s*(\d{1,2})\s*月(頃|ごろ)?$/) ||
v.match(/^(\d{4})\/(\d{1,2})$/);
if (ym) {
return new RegExp(ym[1] + '\\s*年\\s*' + Number(ym[2]) + '\\s*月').test(ev) ||
new RegExp(ym[1] + '[-/]0?' + Number(ym[2]) + '(?![-/]\\d)').test(ev);
}
return false;
}

/** 配送予定の根拠の種類（goods-log80）。
 * 配送予定欄では発売日も届く日も管理する。最初は発売日が入り、
 * 発送・お届け予定メールで届く日が分かったらそちらへ切り替わる。
 * 発送予定日だけは届く日ではないので採用しない。 */
function deliveryEvidenceKind_(evidence, valueText) {
var ev = String(evidence || '');
if (!ev || !evidenceSupports_(ev, valueText)) return null;
var parts = ev.split(/[。\n、]/);
var kind = null;
for (var i = 0; i < parts.length; i++) {
if (!evidenceSupports_(parts[i], valueText)) continue;
if (/(お届け|到着|配達|配送)/.test(parts[i])) return 'arrival';
if (/(発売|リリース)/.test(parts[i])) kind = 'release';
}
if (kind) return kind;
if (/(お届け|到着|配達|配送)/.test(ev) && !/(発売|発送|リリース)/.test(ev)) return 'arrival';
if (/(発売|リリース)/.test(ev) && !/(発送)/.test(ev)) return 'release';
return null;
}
function deliveryKindOf_(goods) {
if (goods.deliveryKind) return goods.deliveryKind;
var v = goods.deliveryDate instanceof Date ?
Utilities.formatDate(goods.deliveryDate, prop_(CONFIG_KEYS.TIME_ZONE) || 'Asia/Tokyo', 'yyyy-MM-dd') :
(goods.deliveryDate || goods.deliveryEstimateText || '');
return v ? deliveryEvidenceKind_(goods.deliveryEvidence || '', v) : null;
}

/** 配送時期の値が月末日の確定日か（deliveryDate・表記どちらも）。 */
function monthEndDeliveryParts_(value, tz) {
if (!value) return null;
if (value instanceof Date || /^\d{4}-\d{1,2}-\d{1,2}/.test(String(value))) {
var date = parseDate_(value);
if (!date) return null;
var ymd = Utilities.formatDate(date, tz || 'Asia/Tokyo',
'yyyy-MM-dd').split('-');
var y = Number(ymd[0]), mo = Number(ymd[1]), d = Number(ymd[2]);
return d === new Date(y, mo, 0).getDate() ? { year: y, month: mo, day: d } : null;
}
var m = String(value).trim().match(/^(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*日/) ||
String(value).trim().match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/);
if (!m) return null;
var yy = m[1] ? Number(m[1]) : null;
var mm = Number(m[2]), dd = Number(m[3]);
var last = yy ? new Date(yy, mm, 0).getDate() : 31;
return dd === last ? { year: yy, month: mm, day: dd } : null;
}

/** 店のロゴ・マスコット・バナー等の既定画像か。商品ページの og:image が
 * 店側の既定画像（未反映商品など）のことがあるため、候補にも入れない。 */
function isShopDefaultImage_(url, alt) {
var u = String(url || '');
var a = String(alt || '');
if (/(logo|icon|banner|tracking|pixel|spacer|button|header|footer|avatar|mascot|no[-_]?image|noimage|now[-_ ]?printing|coming[-_]?soon|placeholder|preparing|dummy[-_]?(image|img)|default[-_]?(image|img|ogp)|ogp[-_]?(image|img|default)|share[-_]?(image|img)|sns[-_]?(image|img)|common[-_]?(image|img|ogp))/i.test(u)) return true;
if (/(ロゴ|マスコット|バナー|アイコン|店員|公式キャラクター|画像準備中|準備中|仮画像|now\s*printing|coming\s*soon)/i.test(a)) return true;
return false;
}


/** 商品の識別子（ISBN/JAN/EAN・型番・品番・商品コード等）を本文から拾う。
 * 書籍のISBNも、フィギュア・家電等の型番も同じ扱いで検索に使う。 */
function extractProductIdentifiers_(text) {
var t = String(text || '');
var out = [];
var seen = {};
function add(type, value) {
var v = String(value || '').replace(/[\s-]/g, '').trim();
if (v.length < 4 || seen[v]) return;
seen[v] = true;
out.push({ type: type, value: v });
}
// ISBN-13 / JAN / EAN（チェックデジットが合う13桁・8桁だけ）
var digits = t.match(/\b97[89][0-9-]{10,16}\b|\b[0-9]{13}\b|\b[0-9]{8}\b/g) || [];
digits.forEach(function (raw) {
var v = raw.replace(/-/g, '');
if ((v.length === 13 || v.length === 8) && isValidJanChecksum_(v)) {
add(v.indexOf('978') === 0 || v.indexOf('979') === 0 ? 'ISBN' : 'JAN', v);
}
});
// ラベル付き型番・品番・商品コード・SKU
var labeled = /(?:型番|品番|商品コード|商品番号|メーカー型番|型式|品目コード|SKU|JANコード|ISBN(?:-1[03])?|EAN)\s*[:：]?\s*([A-Za-z0-9][A-Za-z0-9._\/-]{2,30})/gi;
var m;
while ((m = labeled.exec(t)) && out.length < 6) add('型番', m[1]);
return out.slice(0, 6);
}

function isValidJanChecksum_(v) {
var sum = 0;
for (var i = 0; i < v.length - 1; i++) {
var d = Number(v.charAt(i));
sum += (v.length === 13 ? (i % 2 === 0 ? d : d * 3) : (i % 2 === 0 ? d * 3 : d));
}
return (10 - (sum % 10)) % 10 === Number(v.charAt(v.length - 1));
}

function identifiersFromGoods_(goods) {
var fromText = extractProductIdentifiers_(
[goods.name, goods.work, goods.memo, goods.shop].filter(Boolean).join(' '));
var stored = (goods.identifiers || []).map(function (value) {
return { type: '識別子', value: value };
});
var pageIds = (goods.productPage && goods.productPage.identifiers) || [];
var out = [];
var seen = {};
stored.concat(pageIds, fromText).forEach(function (id) {
var value = String((id && id.value) || id || '').replace(/[\s-]/g, '');
if (value.length < 4 || seen[value]) return;
seen[value] = true;
out.push({ type: (id && id.type) || '識別子', value: value });
});
return out.slice(0, 6);
}

/** メーカー・出版社・販売店の商品ページを上位に、SNS・動画・まとめを下位にする。 */
function productPageScore_(goods, result, identifiers) {
var url = String(result.url || '');
var host = fetchHost_(url);
var hay = String(result.title || '') + ' ' + String(result.snippet || '') + ' ' + url;
var score = imageMatchScore_(goods, result.title, result.snippet);
(identifiers || []).forEach(function (id) {
if (hay.replace(/-/g, '').indexOf(id.value) >= 0) score += 6;
});
if (isKnownProductHost_(url)) score += 4;
if (/(商品|製品|詳細|予約|発売|販売|product|item|goods|detail)/i.test(hay)) score += 2;
if (isSnsUrl_(url)) score -= 100;
if (/wikipedia\.org/i.test(host)) score -= 6;
return score;
}

function rankSearchResults_(goods, results, identifiers) {
return (results || []).slice().sort(function (a, b) {
return productPageScore_(goods, b, identifiers) -
productPageScore_(goods, a, identifiers);
});
}

/** 識別子が分かったら、その識別子でも検索してメーカー・販売店ページを辿る。
 * Gemini枠を使わない直接検索だけを使う。 */
function followIdentifierSearch_(goods, texts, existingResults) {
var identifiers = identifiersFromGoods_(goods);
(texts || []).forEach(function (text) {
extractProductIdentifiers_(text).forEach(function (id) {
if (!identifiers.some(function (x) { return x.value === id.value; })) {
identifiers.push(id);
}
});
});
var results = (existingResults || []).slice();
var seen = {};
results.forEach(function (r) { seen[r.url] = true; });
if (!hasProductPageLikeResult_(goods, results, identifiers)) {
identifiers.slice(0, 2).forEach(function (id) {
['"' + id.value + '"', id.value + ' 商品'].forEach(function (q) {
if (hasProductPageLikeResult_(goods, results, identifiers)) return;
searchWebDeterministic_(q, goods, identifiers).results.forEach(function (r) {
if (!seen[r.url]) { seen[r.url] = true; results.push(r); }
});
});
});
}
if (identifiers.length) {
Logger.log('識別子検索：' + goods.name + '（' +
identifiers.map(function (id) { return id.type + ' ' + id.value; }).join('、') + '）');
}
return { identifiers: identifiers, results: rankSearchResults_(goods, results, identifiers) };
}

/** ページ本文から発売日・販売開始・識別子まわりを優先して抜き出す。 */
function relevantExcerpt_(html) {
var text = stripHtml_(html);
var parts = [text.slice(0, 1200)];
var keywords = ['発売日', '販売開始', '予約開始', '受注開始', '発送予定', 'お届け',
'開催日時', '開催日', '会場', '場所', '入場', 'チケット', '受取', '受け取り', '交換',
'ISBN', 'JAN', '型番', '品番', '商品コード', '価格', '税込'];
keywords.forEach(function (kw) {
var idx = text.indexOf(kw);
if (idx >= 0) parts.push(text.slice(Math.max(0, idx - 120), idx + 320));
});
return parts.join('\n').slice(0, 4000);
}


/* ---------- 商品ページの共通工程（画像・情報で共有） ---------- */

/**
 * 画像工程と情報工程は、同じ商品ページを別々に検索・取得しない。
 * 「商品ページを特定して一度読む」共通工程で読んだページ
 * （URL・題名・本文抜粋・画像候補・識別子・検索結果）を
 * goods.productPage に保存し、両工程で共有する。
 * 検索語の位置も productPageQueryIndex で共有し、同じ検索語を
 * 画像と情報で繰り返さない。候補が視覚判定で外れた画像URLと、
 * 情報抽出を試したページURLは記録し、次は別の検索語・ページへ進む。
 */

function productPageQueries_(goods) {
var name = String(goods.name || '').trim();
var work = String(goods.work || '').trim();
var shop = String(goods.shop || '').trim();
var cleaned = name.replace(/【[^】]*】|\([^)]*\)|（[^）]*）/g, '').trim();
var ids = identifiersFromGoods_(goods).map(function (id) { return id.value; });
var bookLike = /(資料集|設定集|単行本|コミック|漫画|画集|書籍|文庫|新書|雑誌|ムック)/.test(name);
var local = goods.purchaseMethod === 'local';
var queries = ids.map(function (id) { return '"' + id + '"'; }).concat([
[work, shop, name].filter(Boolean).join(' '),
'"' + name + '"',
local ? name + ' 会場 日時' : name + ' 発売日 販売開始',
name + (bookLike ? ' 書影' : ' 商品画像'),
[work, cleaned].filter(Boolean).join(' '),
local ? name + ' チケット 入場 公式' : name + ' 予約開始 発送予定',
name + ' メーカー 公式',
[shop, name].filter(Boolean).join(' '),
name + ' 公式',
cleaned + (bookLike ? ' 表紙' : ' パッケージ'),
[work, cleaned, '公式'].filter(Boolean).join(' '),
cleaned + ' 商品詳細',
[shop, cleaned].filter(Boolean).join(' '),
cleaned + ' 通販',
cleaned + ' 予約',
cleaned + ' 発売'
]);
return queries.filter(function (query, index) {
return query.trim() && queries.indexOf(query) === index;
});
}

// 旧工程名からの参照を共通の検索語へ寄せる。
function imageQueries_(goods) { return productPageQueries_(goods); }
function infoQueries_(goods) { return productPageQueries_(goods); }

function productPageQueryIndex_(goods, purpose) {
// goods-log81: 画像と情報で検索語の位置を共有すると、片方の失敗で
// もう片方が発売日・表紙の出る検索語を飛ばしてしまう。目的ごとに進める。
var field = purpose === 'image' ? 'imageQueryIndex' :
purpose === 'info' ? 'infoQueryIndex' : null;
if (field && goods[field] !== undefined && goods[field] !== null &&
!isNaN(Number(goods[field]))) return Number(goods[field]);
var shared = Number(goods.productPageQueryIndex);
if (!isNaN(shared) && goods.productPageQueryIndex !== undefined &&
goods.productPageQueryIndex !== null) return shared;
return Math.max(Number(goods.imageQueryIndex || 0),
Number(goods.infoQueryIndex || 0));
}

function nextProductPageQueryFields_(goods, nextIndex, purpose) {
if (purpose === 'image') return { imageQueryIndex: nextIndex };
if (purpose === 'info') return { infoQueryIndex: nextIndex };
return {
productPageQueryIndex: nextIndex,
imageQueryIndex: nextIndex,
infoQueryIndex: nextIndex
};
}

/** 保存済み商品ページ。旧linkedPage*だけのグッズも同じ形で読む。 */
function getProductPage_(goods) {
var page = goods.productPage;
if (page && page.url) return page;
if (goods.linkedPageUrl) {
return {
url: goods.linkedPageUrl,
title: goods.linkedPageTitle || '',
text: goods.linkedPageText || '',
images: (goods.imageCandidates || []).slice(),
identifiers: identifiersFromGoods_(goods),
identified: false,
source: 'mail-link',
searchResults: []
};
}
return null;
}

function productPageImageCandidates_(goods, page) {
var rejected = {};
(goods.productPageRejectedImages || []).forEach(function (url) {
rejected[url] = true;
});
return ((page && page.images) || []).filter(function (candidate) {
return candidate && candidate.imageUrl && !rejected[candidate.imageUrl] &&
isFetchableUrl_(candidate.imageUrl) &&
!isShopDefaultImage_(candidate.imageUrl, '') &&
!discriminatorMismatch_(goods.name, candidate.title) &&
(page.identified || imageCandidateMatchesGoods_(goods, candidate));
}).slice(0, 6);
}

/**
 * 保存済みページをこの目的で再利用できるか。
 * 画像: 未判定の画像候補がある。情報: 本文があり、まだ抽出を
 * 試していない。名前が変わった／手動の商品リンクと食い違う
 * ページは古いものとして再利用しない。
 */
function reusableProductPage_(goods, purpose) {
var page = getProductPage_(goods);
if (!page || !page.url) return null;
if (page.nameKey && page.nameKey !== normalizeName_(goods.name)) return null;
if (goods.sourceUrl && isManualField_(goods, 'sourceUrl') &&
normalizeUrlForMatch_(goods.sourceUrl) !== normalizeUrlForMatch_(page.url)) {
return null;
}
if (purpose === 'image') {
return productPageImageCandidates_(goods, page).length ? page : null;
}
var tried = goods.productPageInfoTriedUrls || [];
if (tried.indexOf(page.url) >= 0) return null;
return String(page.text || '').trim() ? page : null;
}

function productPageSearchText_(goods, page) {
var results = (page.searchResults || []).map(function (result) {
return result.title + '\n' + result.snippet + '\n' + result.url;
}).join('\n---\n');
var images = productPageImageCandidates_(goods, page).map(function (c) {
return '商品画像URL: ' + c.imageUrl;
}).join('\n');
var identifiers = (page.identifiers || []).map(function (id) {
return (id.type || '識別子') + ': ' + (id.value || id);
}).join('\n');
return (results + '\n=== 商品ページ本文 ===\n' +
'ページ題名: ' + (page.title || '') + '\nURL: ' + page.url +
(images ? '\n' + images : '') +
(identifiers ? '\n' + identifiers : '') +
'\n本文: ' + (page.text || '')).slice(0, 14000);
}

function mergeIdentifiers_(lists) {
var out = [];
var seen = {};
(lists || []).forEach(function (list) {
(list || []).forEach(function (id) {
var value = String((id && id.value) || id || '').replace(/[\s-]/g, '').trim();
if (value.length < 4 || seen[value]) return;
seen[value] = true;
out.push({ type: (id && id.type) || '識別子', value: value });
});
});
return out.slice(0, 6);
}

/**
 * 読んだ商品ページをグッズへ保存し、両工程で共有できる形にする。
 * 画像候補と商品リンクもここで一度だけ種まきする（手動項目は除く）。
 */
function saveProductPage_(goods, page) {
page.nameKey = normalizeName_(goods.name);
var existingPage = getProductPage_(goods);
if (existingPage && existingPage.identified && !page.identified &&
existingPage.nameKey === page.nameKey) {
// 特定済みページを未特定ページで上書きして本文・候補を失わない。
var mergedImages = (existingPage.images || []).slice();
var seenImages = {};
mergedImages.forEach(function (c) { seenImages[c.imageUrl] = true; });
(page.images || []).forEach(function (c) {
if (c && c.imageUrl && !seenImages[c.imageUrl]) {
seenImages[c.imageUrl] = true;
mergedImages.push(c);
}
});
page = {
url: existingPage.url,
title: existingPage.title,
text: existingPage.text,
images: mergedImages.slice(0, 12),
identifiers: mergeIdentifiers_([
existingPage.identifiers || [], page.identifiers || []
]),
identified: true,
source: existingPage.source || page.source,
query: existingPage.query || page.query || '',
score: existingPage.score || page.score || 0,
fetchedAt: existingPage.fetchedAt || page.fetchedAt,
searchResults: (existingPage.searchResults || []).length ?
existingPage.searchResults : (page.searchResults || []),
nameKey: page.nameKey
};
}
var fields = { productPage: page, productPageFetchUrl: '' };
var flatIds = (page.identifiers || []).map(function (id) { return id.value; });
if (flatIds.length && !isManualField_(goods, 'identifiers')) {
fields.identifiers = flatIds;
}
var seededLink = false;
if (page.identified && page.url && !isSnsUrl_(page.url) && !goods.sourceUrl &&
!isManualField_(goods, 'sourceUrl')) {
fields.sourceUrl = page.url;
seededLink = true;
}
var candidates = productPageImageCandidates_(goods, page);
if (candidates.length && isImageMissing_(goods) &&
!(goods.imageCandidates && goods.imageCandidates.length)) {
fields.imageCandidates = candidates;
fields.imageStage = 'candidates-ready';
fields.imageNextAt = null;
}
patchGoodsState_(goods, fields);
if (seededLink) Logger.log('商品リンク追加：' + goods.name);
return page;
}

function isIdentifiedProductPage_(goods, page, identifiers) {
if (isSnsUrl_(page.url)) return false;
if (discriminatorMismatch_(goods.name, page.title)) return false;
var hay = String(page.title || '') + ' ' + String(page.text || '') +
' ' + String(page.url || '');
if (identifierMatchesText_(identifiers, hay)) return true;
var nameScore = imageMatchScore_(goods, page.title, '');
if (goods.sourceUrl &&
normalizeUrlForMatch_(goods.sourceUrl) === normalizeUrlForMatch_(page.url) &&
nameScore >= 2) return true;
if (isKnownProductHost_(page.url) && nameScore >= 2) return true;
if (/(商品|製品|詳細|予約|発売|販売|チケット|入場|会場|product|item|goods|detail|ticket)/i
.test(hay) && nameScore >= 4) return true;
return false;
}

/** 検索結果の1ページを一度だけ読み、共有できる形に整える。 */
function readProductPage_(goods, result, identifiers, searchResults, query) {
patchGoodsState_(goods, { productPageFetchUrl: result.url });
var response;
try {
response = UrlFetchApp.fetch(result.url, {
muteHttpExceptions: true, followRedirects: true,
headers: { 'User-Agent': 'Mozilla/5.0', 'Accept-Language': 'ja,en;q=0.8' }
});
} catch (e) {
Logger.log('商品ページ取得できず：' + fetchHost_(result.url) + ' ' + e);
return null;
}
if (!response || response.getResponseCode() < 200 ||
response.getResponseCode() >= 300) return null;
var html = response.getContentText().slice(0, 300000);
var title = metaContent_(html, 'og:title') || tagText_(html, 'title') ||
result.title || '';
var text = relevantExcerpt_(html);
var pageIdentifiers = mergeIdentifiers_([
identifiers,
extractProductIdentifiers_(stripHtml_(html).slice(0, 20000))
]);
var width = Number(metaContent_(html, 'og:image:width') || 0);
var height = Number(metaContent_(html, 'og:image:height') || 0);
var pageScore = productPageScore_(goods,
{ url: result.url, title: title, snippet: result.snippet }, pageIdentifiers);
var images = [];
extractPageImages_(html, result.url).forEach(function (img) {
if (img.isOg && isLowResolutionImage_(width, height)) return;
var score = pageScore + imageMatchScore_(goods, '', img.alt) +
(img.isOg ? 1 : 0);
pageIdentifiers.forEach(function (id) {
if (img.imageUrl.replace(/-/g, '').indexOf(id.value) >= 0) score += 5;
});
images.push({
title: title, pageUrl: result.url, imageUrl: img.imageUrl,
width: img.isOg ? width : 0, height: img.isOg ? height : 0, score: score
});
});
images.sort(function (a, b) { return (b.score || 0) - (a.score || 0); });
var page = {
url: result.url,
title: title,
text: text,
images: images.slice(0, 6),
identifiers: pageIdentifiers,
identified: false,
source: 'search',
query: query || '',
score: pageScore,
fetchedAt: new Date(),
searchResults: (searchResults || []).slice(0, 8).map(function (r) {
return { url: r.url, title: r.title || '', snippet: r.snippet || '' };
})
};
page.identified = isIdentifiedProductPage_(goods, page, pageIdentifiers);
return page;
}

/**
 * 共通工程の入口。保存済みページが目的に使えれば検索も取得も
 * せずに返し、無ければ検索語1つ分だけ検索して商品ページを
 * 特定・取得・保存する。戻り値の page が無ければ、その検索語では
 * 読めるページが無かった（呼び出し側が次の検索語へ進める）。
 */
function resolveProductPage_(goods, purpose, stage) {
var reused = reusableProductPage_(goods, purpose);
if (reused) {
return {
page: reused, reused: true,
query: reused.query || '',
queryIndex: productPageQueryIndex_(goods, purpose),
candidates: productPageImageCandidates_(goods, reused),
searchText: productPageSearchText_(goods, reused)
};
}
var queries = productPageQueries_(goods);
var queryIndex = productPageQueryIndex_(goods, purpose);
var query = queries[queryIndex % queries.length];
var identifiers = mergeIdentifiers_([
identifiersFromGoods_(goods),
(goods.identifiers || []).map(function (value) {
return { type: '識別子', value: value };
}),
((getProductPage_(goods) || {}).identifiers || [])
]);
var imageTriedUrls = purpose === 'image' ?
(goods.productPageImageTriedUrls || []) : [];
var results = [];
if (goods.sourceUrl && isFetchableUrl_(goods.sourceUrl) &&
!isSnsUrl_(goods.sourceUrl) &&
imageTriedUrls.indexOf(goods.sourceUrl) < 0) {
results.push({ url: goods.sourceUrl, title: goods.name || '', snippet: '' });
}
results = mergeSearchResults_(results,
searchWeb_(query, stage || 'product-page-search', goods, identifiers)
.slice(0, 12));
var followed = followIdentifierSearch_(goods,
results.map(function (r) { return r.title + ' ' + r.snippet + ' ' + r.url; }),
results);
identifiers = mergeIdentifiers_([identifiers, followed.identifiers]);
results = followed.results.slice(0, 12);

var best = null;
var bestWithCandidates = null;
var allCandidates = [];
var seenCandidateUrls = {};
var triedToSave = [];
var fetched = 0;
var fetchStartedAt = Date.now();
for (var i = 0; i < results.length && fetched < 6; i++) {
if (Date.now() - fetchStartedAt > IMAGE_COLLECT_FETCH_BUDGET_MS) {
Logger.log('商品ページ取得：時間がかかるため、残りは次回へ回します');
break;
}
var result = results[i];
if (!isFetchableUrl_(result.url) || isSnsUrl_(result.url) ||
isSlowFetchHost_(result.url)) continue;
if (purpose === 'image' &&
imageTriedUrls.indexOf(result.url) >= 0) continue;
if (discriminatorMismatch_(goods.name,
String(result.title || '') + ' ' + String(result.snippet || ''))) {
continue;
}
var alreadyRead = getProductPage_(goods);
if (alreadyRead && alreadyRead.url &&
normalizeUrlForMatch_(alreadyRead.url) ===
normalizeUrlForMatch_(result.url) &&
(!alreadyRead.nameKey ||
alreadyRead.nameKey === normalizeName_(goods.name))) continue;
fetched++;
var page = readProductPage_(goods, result, identifiers, results, query);
if (!page) continue;
productPageImageCandidates_(goods, page).forEach(function (candidate) {
if (!seenCandidateUrls[candidate.imageUrl]) {
seenCandidateUrls[candidate.imageUrl] = true;
allCandidates.push(candidate);
}
});
if (purpose === 'image' &&
!productPageImageCandidates_(goods, page).length) {
// 候補を試し切った／候補の無いページで止まらず、別のページへ進む。
if (triedToSave.indexOf(result.url) < 0) triedToSave.push(result.url);
if (!best) best = page;
continue;
}
if (purpose === 'image' &&
(!bestWithCandidates ||
(page.score || 0) > (bestWithCandidates.score || 0))) {
bestWithCandidates = page;
}
if (!best || (page.score || 0) > (best.score || 0)) best = page;
if (page.identified) { best = page; break; }
}
if (bestWithCandidates) best = bestWithCandidates;
if (best && allCandidates.length) {
allCandidates.sort(function (a, b) {
return (b.score || 0) - (a.score || 0);
});
best.images = allCandidates.slice(0, 12);
}
var resolveStateFields = { productPageFetchUrl: '' };
if (triedToSave.length) {
var mergedTried = imageTriedUrls.slice();
triedToSave.forEach(function (url) {
if (mergedTried.indexOf(url) < 0) mergedTried.push(url);
});
resolveStateFields.productPageImageTriedUrls = mergedTried.slice(-60);
}
patchGoodsState_(goods, resolveStateFields);
if (!best) {
return {
page: null, reused: false, query: query, queryIndex: queryIndex,
candidates: [],
searchText: results.map(function (r) {
return r.title + '\n' + r.snippet + '\n' + r.url;
}).join('\n---\n'),
results: results
};
}
saveProductPage_(goods, best);
Logger.log('商品ページ取得：' + goods.name + '（「' + (best.title || best.url) +
'」' + (best.identified ? '' : '、特定までは至らず') +
'。画像・情報で共有します）');
return {
page: best, reused: false, query: query, queryIndex: queryIndex,
candidates: productPageImageCandidates_(goods, best),
searchText: productPageSearchText_(goods, best),
results: results
};
}

/** 既に入った店のマスコット等の誤画像を外して再検索に戻す（goods-log37）。 */
function cleanWrongShopImages_(goodsList) {
var props = PropertiesService.getScriptProperties();
if (props.getProperty('WRONG_SHOP_IMAGE_V41') === 'done') return;
goodsList.forEach(function (goods) {
var url = String(goods.imageUrl || '');
if (url && !goods.imageData && !isManualField_(goods, 'imageUrl')) {
// 公式設定資料集は店のマスコット→Now Printing画像が入ったことが確認済み。
var confirmedWrong = String(goods.name || '').indexOf('公式設定資料集') >= 0 &&
isLikelyPlaceholderImage_(url);
if (confirmedWrong || isShopDefaultImage_(url, '')) {
patchGoodsState_(goods, {
imageUrl: null, imageCandidates: [], imageStage: 'retry',
imageQueryIndex: 0, imageSelectionRoute: 0, imageNextAt: null,
updatedAt: new Date()
}, { allowClear: ['imageUrl'] });
Logger.log('画像修正：' + goods.name +
'（既定・仮画像を外し、商品自体の画像を再検索します）');
}
}
// 新しい識別子検索経路をすぐ試せるよう再試行待ちを戻す。
var fields = {};
if (isImageMissing_(goods)) {
fields.imageCandidates = []; fields.imageStage = 'retry';
fields.imageQueryIndex = 0; fields.productPageQueryIndex = 0;
fields.imageSelectionRoute = 0;
fields.imageNextAt = null;
}
if (needsInfo_(goods)) {
fields.infoStage = 'retry'; fields.infoRoute = 2;
fields.infoQueryIndex = 0; fields.productPageQueryIndex = 0;
fields.infoNextAt = null;
}
if (Object.keys(fields).length) patchGoodsState_(goods, fields);
});
props.setProperty('WRONG_SHOP_IMAGE_V41', 'done');
}

/** Now Printing等の仮画像らしいか。小さく軽い画像だけを疑う。 */
function isLikelyPlaceholderImage_(url) {
if (isShopDefaultImage_(url, '')) return true;
try {
var resp = UrlFetchApp.fetch(url, {
muteHttpExceptions: true, followRedirects: true,
headers: { 'User-Agent': 'Mozilla/5.0' }
});
if (resp.getResponseCode() < 200 || resp.getResponseCode() >= 300) return false;
var blob = resp.getBlob();
var bytes = blob.getBytes();
var dims = imageDimensions_(bytes, blob.getContentType() || '');
return bytes.length < 25000 && Math.max(dims.width, dims.height) <= 600;
} catch (e) {
return false;
}
}

/** 既に商品ページとして入ったSNSリンクを外し、探し直しに戻す（goods-log46）。 */
function cleanSnsSourceUrls_(goodsList) {
var props = PropertiesService.getScriptProperties();
if (props.getProperty('SNS_SOURCE_URL_V46') === 'done') return;
goodsList.forEach(function (goods) {
var fields = {};
if (goods.sourceUrl && isSnsUrl_(goods.sourceUrl) &&
!isManualField_(goods, 'sourceUrl')) {
fields.sourceUrl = null;
}
var page = getProductPage_(goods);
if (page && page.url && isSnsUrl_(page.url)) fields.productPage = null;
if (Object.keys(fields).length) {
fields.infoStage = 'retry'; fields.infoRoute = 2;
fields.infoNextAt = null; fields.productPageQueryIndex = 0;
if (isImageMissing_(goods)) {
fields.imageStage = 'retry'; fields.imageNextAt = null;
}
patchGoodsState_(goods, fields, { allowClear: ['sourceUrl'] });
Logger.log('商品リンク修正：' + goods.name +
'（SNSリンクを外し、商品ページを探し直します）');
}
});
props.setProperty('SNS_SOURCE_URL_V46', 'done');
}


/** 曖昧な時期から作られた疑いのある月末日の配送予定を外す（goods-log56）。
 * 手動で入れた日付は触らない。正確な月末日だった場合は、根拠照合を
 * 通る再検索で入れ直される。 */
function cleanMonthEndDelivery_(goodsList) {
// goods-log75: 一度きりの移行にしない。根拠の記録（deliveryEvidence）で
// 支えられていない月末日の確定配送予定は、入るたびに外して配送予定未定へ戻し、
// 具体的な配送日を探し直す（goods-log79: 曖昧時期は入れない）。根拠のある正確な月末日と
// 手動で入れた値は残す。対象が無ければ何も書かない。
var tz = prop_(CONFIG_KEYS.TIME_ZONE) || 'Asia/Tokyo';
goodsList.forEach(function (goods) {
var fields = {};
var dateParts = monthEndDeliveryParts_(goods.deliveryDate, tz);
var textParts = monthEndDeliveryParts_(goods.deliveryEstimateText, tz);
var evidence = String(goods.deliveryEvidence || '');
if (dateParts && !isManualField_(goods, 'deliveryDate') &&
!evidenceSupports_(evidence, goods.deliveryDate instanceof Date ?
Utilities.formatDate(goods.deliveryDate, tz, 'yyyy-MM-dd') :
goods.deliveryDate)) {
fields.deliveryDate = null;
if (!isManualField_(goods, 'deliveryEstimateText') &&
(!isValidDeliveryText_(goods.deliveryEstimateText) ||
isVagueDeliveryText_(goods.deliveryEstimateText))) {
fields.deliveryEstimateText = null;
}
}
if (textParts && !isManualField_(goods, 'deliveryEstimateText') &&
!evidenceSupports_(evidence, goods.deliveryEstimateText)) {
fields.deliveryEstimateText = null;
}
if (!Object.keys(fields).length) return;
fields.infoStage = 'retry'; fields.infoRoute = 2; fields.infoNextAt = null;
fields.infoAttemptAt = new Date(); fields.updatedAt = new Date();
patchGoodsState_(goods, fields, { allowClear: ['deliveryDate', 'deliveryEstimateText'] });
Logger.log('配送日修正：' + goods.name +
'（根拠の記録がない月末日の配送予定を外し、配送時期を探し直します）');
});
}

/** 既に入った不正・曖昧な配送時期を消して配送予定未定に戻す（goods-log79）。
 * 手入力したものは残す。具体的な日付は残す。 */
/**
* 既に入った画像が、保存済み商品ページの題名と作品名・判別語で
* 合わない場合は誤画像として外し、再検索に戻す（goods-log82）。
* 根拠が確実な場合だけ: 画像URLがそのページの候補にあり、題名が
* 対象商品と合わず、手入力でもない場合に限る。
*/
function cleanMismatchedImages_(goodsList) {
goodsList.forEach(function (goods) {
var url = String(goods.imageUrl || '');
if (!url || goods.imageData || isManualField_(goods, 'imageUrl')) return;
var page = getProductPage_(goods);
if (!page ||!page.title) return;
var fromPage = (page.images || []).some(function (candidate) {
return candidate && candidate.imageUrl === url;
});
if (!fromPage) return;
var candidate = { title: page.title, pageUrl: page.url, imageUrl: url};
if (page.identified || imageCandidateMatchesGoods_(goods, candidate)) return;
var fields = rejectedImageFields_(goods, [candidate]);
fields.imageUrl = null;
fields.imageCandidates = [];
fields.imageStage = 'retry';
fields.imageSelectionRoute = 0;
fields.imageNextAt = null;
fields.updatedAt = new Date();
patchGoodsState_(goods, fields, { allowClear: ['imageUrl'] });
Logger.log('画像修正：' + goods.name +
'（保存済みページ「' + page.title + '」の画像で、作品名・判別語が' +
'合わないため外し、再検索します）');
});
}

/**
 * 既に別商品へ書き換わってしまった名前・号・画像の復旧（goods-log83）。
 * 現在の誤った名前と価格が記録と一致し、手入力でもない場合だけ戻す。
 * 特定できないものは推測で戻さない。共通書き込み口の identity 保護を
 * 通すと戻せないため、条件を満たした場合だけ直接書く。
 */
function restoreKnownIdentityDamage_(goodsList) {
var rules = [
{ wrongName: 'TVアニメ「私を喰べたい、ひとでなし」公式設定資料集',
price: 2970,
name: 'TVアニメ『きみが死ぬまで恋をしたい』公式設定資料集',
work: 'きみが死ぬまで恋をしたい' },
{ wrongName: '【完全受注生産】TVアニメ「私を喰べたい、ひとでなし」デスクマット',
price: 5500,
name: '【完全受注生産】私を喰べたい、ひとでなし 13 メロンブックス限定 発売記念 Premium Goods 描き下ろしデスクマット【購入者限定】',
work: '私を喰べたい、ひとでなし' },
{ wrongName: '電撃マオウ 2027年3月号',
price: 800,
name: '電撃マオウ 2027年2月号',
work: '電撃マオウ', clearImage: true }
];
goodsList.forEach(function (goods) {
if (isManualField_(goods, 'name') || isManualField_(goods, 'work')) return;
// 2026-12-20 15:03画面で確認した損傷。価格・注文番号・元の記録と
// 一致する場合だけ戻す。特定できないものは推測で戻さない。
var special = null;
var gname = String(goods.name || '').trim();
if (gname === '死亡遊戯で飯を食う。クリアファイル' &&
Number(goods.price) === 2992) {
special = {
name: '死亡遊戯で飯を食う。 11『B2タペストリー付きメロンブックス限定版』',
work: '死亡遊戯で飯を食う。'
};
if (!goods.purchaseDate) {
special.purchaseDate = new Date('2026-12-19T00:00:00+09:00');
}
} else if (gname.indexOf('デスクマット') >= 0 &&
gname.indexOf('きみが死ぬまで恋をしたい') >= 0 &&
Number(goods.price) === 5500) {
special = {
name: '私を喰べたい、ひとでなし 13 メロンブックス限定 発売記念 Premium Goods 描き下ろしデスクマット',
work: '私を喰べたい、ひとでなし'
};
} else if (gname.indexOf('League of HATSUBOSHI') === 0 &&
gname!== 'League of HATSUBOSHI' && Number(goods.price) === 2357) {
special = { name: 'League of HATSUBOSHI'};
if (String(goods.orderNumber || '').trim() === '123634021') {
special.orderNumber = null;
}
} else if (gname === 'C109イベントまとめ・参加ガイドブック' &&
(goods.price === null || goods.price === undefined || goods.price === '')) {
special = { name: 'C109イベント まとめ発送予約対象商品'};
} else if (gname.indexOf('公式設定資料集') >= 0 &&
Number(goods.price) === 2970 &&
String(goods.orderNumber || '').trim() === '123634021' &&
goods.saleStartAt &&
Utilities.formatDate(goods.saleStartAt instanceof Date?
goods.saleStartAt: parseDate_(goods.saleStartAt),
prop_(CONFIG_KEYS.TIME_ZONE) || 'Asia/Tokyo', 'yyyy-MM-dd') === '2026-10-28') {
special = {
saleStartAt: new Date('2026-12-25T00:00:00+09:00'),
saleStartEvidence: '発売日 2026年12月25日'
};
}
else if (gname.indexOf('アクリルジオラマ') >= 0 &&
gname.indexOf('きみが死ぬまで恋をしたい') >= 0 &&
Number(goods.price) === 5500) {
// 2026-12-20 15:14画面: デスクマットが別商品名＋配送予定2027/4/30に
special = {
name: '私を喰べたい、ひとでなし 13 メロンブックス限定 発売記念 Premium Goods 描き下ろしデスクマット',
work: '私を喰べたい、ひとでなし'
};
var deskDelivery = goods.deliveryDate instanceof Date ? goods.deliveryDate :
parseDate_(goods.deliveryDate);
if (deskDelivery && Utilities.formatDate(deskDelivery,
prop_(CONFIG_KEYS.TIME_ZONE) || 'Asia/Tokyo', 'yyyy-MM-dd') ===
'2027-04-30' && !isManualField_(goods, 'deliveryDate')) {
special.deliveryDate = null;
special.deliveryEstimateText = null;
special.deliveryEvidence = null;
special.deliveryKind = null;
}
} else if (gname === 'League of Legends' &&
Number(goods.price) === 2357) {
special = { name: 'League of HATSUBOSHI' };
var leaguePurchase = goods.purchaseDate instanceof Date ?
goods.purchaseDate : parseDate_(goods.purchaseDate);
if (leaguePurchase && Utilities.formatDate(leaguePurchase,
prop_(CONFIG_KEYS.TIME_ZONE) || 'Asia/Tokyo', 'yyyy-MM-dd') ===
'2026-10-24' && !isManualField_(goods, 'purchaseDate')) {
special.purchaseDate = null;
}
} else if (gname.indexOf('C109') === 0 &&
gname.indexOf('きみが死ぬまで恋をしたい') >= 0 &&
!goods.orderNumber && !goods.purchaseDate) {
special = { name: 'C109イベント まとめ発送予約対象商品' };
}
// 2026-12-20 15:24画面の損傷復旧。価格・元の記録と一致する場合だけ。
if (!special && gname.indexOf('死亡遊戯で飯を食う') === 0 &&
gname.indexOf('11') < 0 && Number(goods.price) === 2992) {
special = {
name: '死亡遊戯で飯を食う。 11『B2タペストリー付きメロンブックス限定版』',
work: '死亡遊戯で飯を食う。'
};
if (!goods.purchaseDate) {
special.purchaseDate = new Date('2026-12-19T00:00:00+09:00');
}
}
if (!special && gname.indexOf('デスクマット') >= 0 &&
Number(goods.price) === 5500 && goods.saleStartAt &&
!isManualField_(goods, 'saleStartAt')) {
var deskSale = goods.saleStartAt instanceof Date ? goods.saleStartAt :
parseDate_(goods.saleStartAt);
if (deskSale && Utilities.formatDate(deskSale,
prop_(CONFIG_KEYS.TIME_ZONE) || 'Asia/Tokyo', 'yyyy-MM-dd') ===
'2026-12-31' &&
!saleStartEvidenceOk_(goods.saleStartEvidence || '', deskSale)) {
special = { saleStartAt: null, saleStartEvidence: null };
}
}
// まとめ発送の注文番号は123634021の1つ。連番のような値
// （123634022・123634023等）が付いた既知の商品は戻す。
var knownMerged = [
{ match: '公式設定資料集', price: 2970 },
{ match: '電撃マオウ', price: 800 },
{ match: 'デスクマット', price: 5500 },
{ match: '死亡遊戯で飯を食う', price: 2992 }
];
var mergedHit = knownMerged.some(function (r) {
return gname.indexOf(r.match) >= 0 && Number(goods.price) === r.price;
});
if (mergedHit && !isManualField_(goods, 'orderNumber')) {
var ord = String(goods.orderNumber || '').trim();
if (/^12363402\d$/.test(ord) && ord !== '123634021') {
special = special || {};
special.orderNumber = '123634021';
}
if (!goods.purchaseDate && !isManualField_(goods, 'purchaseDate')) {
special = special || {};
special.purchaseDate = new Date('2026-12-19T00:00:00+09:00');
}
}
if (!special && gname === 'League of HATSUBOSHI' &&
Number(goods.price) === 2357 && !goods.purchaseDate &&
!isManualField_(goods, 'purchaseDate')) {
special = { purchaseDate: new Date('2026-12-19T00:00:00+09:00') };
}
if (special) {
special.normalizedName = normalizeName_(special.name || goods.name);
special.updatedAt = new Date();
firestorePatch_('goods/' + encodeURIComponent(goods.id), special);
Object.keys(special).forEach(function (key) { goods[key] = special[key];});
Logger.log('損傷復旧：' + gname + ' → ' + (special.name || goods.name) +
'（価格・注文番号・元の記録と一致したため戻しました）');
return;
}
var rule = null;
rules.forEach(function (r) {
if (String(goods.name || '').trim() === r.wrongName &&
Number(goods.price) === r.price) rule = r;
});
if (!rule) return;
var fields = { name: rule.name, normalizedName: normalizeName_(rule.name),
work: rule.work, updatedAt: new Date() };
if (rule.clearImage && !isManualField_(goods, 'imageUrl')) {
var rejected = rejectedImageFields_(goods,
goods.imageUrl ? [{ imageUrl: goods.imageUrl }] : []);
Object.keys(rejected).forEach(function (key) { fields[key] = rejected[key]; });
fields.imageUrl = null;
fields.imageCandidates = [];
fields.imageStage = 'retry';
fields.imageSelectionRoute = 0;
fields.imageNextAt = null;
fields.productPage = null;
}
firestorePatch_('goods/' + encodeURIComponent(goods.id), fields);
Object.keys(fields).forEach(function (key) { goods[key] = fields[key]; });
Logger.log('名前復旧：' + rule.wrongName + ' → ' + rule.name +
'（価格' + rule.price + '円と一致したため元の記録へ戻しました' +
(rule.clearImage ? '。別号の画像は外して再検索します' : '') + '）');
});
}

/** 電撃マオウ2027年2月号に別号（3月号）表紙が入った件の再検索。
 * 2026-12-20 15:14画面で赤い「3」の表紙を確認。一度だけ画像を外し、
 * 号の明記を必須化した候補判定で入れ直す。手入力画像は触らない。 */
function recheckMaouImageOnce_(goodsList) {
var props = PropertiesService.getScriptProperties();
if (props.getProperty('MAOU_IMAGE_RECHECK_V85') === 'done') return;
var done = false;
goodsList.forEach(function (goods) {
if (String(goods.name || '').trim() !== '電撃マオウ 2027年2月号') return;
if (Number(goods.price) !== 800 || !goods.imageUrl) return;
if (isManualField_(goods, 'imageUrl')) return;
var rejected = rejectedImageFields_(goods, [{ imageUrl: goods.imageUrl }]);
rejected.imageUrl = null;
rejected.imageCandidates = [];
rejected.imageStage = 'retry';
rejected.imageSelectionRoute = 0;
rejected.imageNextAt = null;
rejected.updatedAt = new Date();
patchGoodsState_(goods, rejected, { allowClear: ['imageUrl'] });
Logger.log('画像修正：' + goods.name +
'（別号の表紙が入っていたため外し、号の明記がある候補で再検索します）');
done = true;
});
if (done) props.setProperty('MAOU_IMAGE_RECHECK_V85', 'done');
}

/**
 * 発売日由来の配送予定を販売開始へ移し、配送予定を未定に戻す
 * （goods-log82）。手入力の配送予定と、到着根拠のあるものは残す。
 * 受注・予約開始など既存の販売開始は発売日で上書きしない。
 */
function cleanReleaseDelivery_(goodsList) {
goodsList.forEach(function (goods) {
if (goods.purchaseMethod === 'local') return;
var kind = deliveryKindOf_(goods);
// 根拠文面も種類記録も無い配送予定は、到着根拠があるとは言えない。
// 発売日由来として販売開始へ移し、配送予定は未定に戻す（goods-log83。
// 死亡遊戯の12/25が根拠記録前の値で移行できなかったため）。
var ungrounded = !kind && !String(goods.deliveryEvidence || '').trim() &&
(goods.deliveryDate || goods.deliveryEstimateText);
if (kind !== 'release' && !ungrounded) return;
if (isManualField_(goods, 'deliveryDate') ||
isManualField_(goods, 'deliveryEstimateText')) return;
var releaseDate = parseDate_(goods.deliveryDate) ||
parseDate_(goods.deliveryEstimateText);
var fields = {
deliveryDate: null, deliveryEstimateText: null,
deliveryEvidence: null, deliveryKind: null,
updatedAt: new Date()
};
if (releaseDate && !goods.saleStartAt &&
!isManualField_(goods, 'saleStartAt')) {
fields.saleStartAt = releaseDate;
fields.saleStartEvidence = String(goods.deliveryEvidence || '') ||
('発売日 ' + Utilities.formatDate(releaseDate,
prop_(CONFIG_KEYS.TIME_ZONE) || 'Asia/Tokyo', 'yyyy年M月d日'));
}
patchGoodsState_(goods, fields, { allowClear: ['deliveryDate', 'deliveryEstimateText'] });
Logger.log('販売開始へ移行：' + goods.name +
'（発売日を配送予定から販売開始へ移し、配送予定は未定に戻します）');
});
}

function normalizeSaleStartDateOnly_(goodsList) {
// 日付だけの根拠で入った販売開始がUTC 0時（日本で09:00）になって
// いるものは、時刻を作らず日付だけに戻す。根拠に時刻が明記された
// ものと手入力は残す。
var tz = prop_(CONFIG_KEYS.TIME_ZONE) || 'Asia/Tokyo';
goodsList.forEach(function (goods) {
if (!goods.saleStartAt || isManualField_(goods, 'saleStartAt')) return;
var date = goods.saleStartAt instanceof Date?
goods.saleStartAt: parseDate_(goods.saleStartAt);
if (!date) return;
if (Utilities.formatDate(date, tz, 'HH:mm')!== '09:00') return;
if (/(9\s*[:時]\s*00|09:00)/.test(String(goods.saleStartEvidence || ''))) return;
var fields = { saleStartAt: dateOnlyJst_(date), updatedAt: new Date()};
firestorePatch_('goods/' + encodeURIComponent(goods.id), fields);
goods.saleStartAt = fields.saleStartAt;
Logger.log('販売開始修正：' + goods.name +
'（根拠のない09:00を外し、日付だけにしました）');
});
}

function cleanInvalidDeliveryText_(goodsList) {
restoreKnownIdentityDamage_(goodsList);
recheckMaouImageOnce_(goodsList);
normalizeSaleStartDateOnly_(goodsList);
cleanReleaseDelivery_(goodsList);
cleanMismatchedImages_(goodsList);
cleanWrongShopImages_(goodsList);
cleanSnsSourceUrls_(goodsList);
cleanMonthEndDelivery_(goodsList);
// goods-log29移行: 新しい画像・情報経路をすぐ試せるよう、
// 画像なし・情報不足の再試行待ちと検索語位置を一度だけ戻す。
var props = PropertiesService.getScriptProperties();
if (props.getProperty('ENRICH_ROUTE_V29') !== 'done') {
goodsList.forEach(function (goods) {
var fields = {};
if (isImageMissing_(goods)) {
fields.imageCandidates = []; fields.imageStage = 'retry';
fields.imageQueryIndex = 0; fields.productPageQueryIndex = 0;
fields.imageSelectionRoute = 0;
fields.imageNextAt = null;
}
if (needsInfo_(goods)) {
fields.infoStage = 'retry'; fields.infoRoute = 2;
fields.infoQueryIndex = 0; fields.productPageQueryIndex = 0;
fields.infoNextAt = null;
}
if (Object.keys(fields).length) patchGoodsState_(goods, fields);
});
props.setProperty('ENRICH_ROUTE_V29', 'done');
Logger.log('補完経路を更新：画像・情報の再試行待ちを戻しました');
}
goodsList.forEach(function (goods) {
var t = String(goods.deliveryEstimateText || '').trim();
if (t && (!isValidDeliveryText_(t) || isVagueDeliveryText_(t)) &&
!isManualField_(goods, 'deliveryEstimateText')) {
patchGoodsState_(goods, {
deliveryEstimateText: null,
infoStage: 'retry', infoRoute: 2, infoNextAt: null,
infoAttemptAt: new Date()
}, { allowClear: ['deliveryEstimateText'] });
Logger.log('配送時期修正：' + goods.name + '（曖昧・不正な表記「' + t +
'」を消し、配送予定未定に戻します。具体的な日付が出たら入れます）');
}
});
}

function imagePriority_(goods) {
// 候補が揃った到着済みより、予定・配送待ちの古い未画像を先に埋める。
var group = ['planned', 'waiting'].indexOf(goods.status) >= 0 ? 0 : 1;
return [group, dateMs_(goods.createdAt), dateMs_(goods.imageAttemptAt || goods.enrichAttemptAt)];
}

function compareImagePriority_(a, b) {
var pa = imagePriority_(a), pb = imagePriority_(b);
for (var i = 0; i < pa.length; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
return 0;
}

function isLowResolutionImage_(width, height) {
width = Number(width || 0); height = Number(height || 0);
if (!width || !height) return false; // 寸法不明は判定材料がないので除外しない
return Math.max(width, height) < MIN_IMAGE_MAX_DIMENSION ||
Math.min(width, height) < MIN_IMAGE_MIN_DIMENSION;
}

function imageDimensions_(bytes, mime) {
try {
var b = bytes;
var u8 = function (i) { return b[i] < 0 ? b[i] + 256 : b[i]; };
var u16be = function (i) { return u8(i) * 256 + u8(i + 1); };
var u32be = function (i) { return u16be(i) * 65536 + u16be(i + 2); };
var u16le = function (i) { return u8(i) + u8(i + 1) * 256; };
var u24le = function (i) { return u8(i) + u8(i + 1) * 256 + u8(i + 2) * 65536; };
if (mime === 'image/png' && b.length >= 24) return { width: u32be(16), height: u32be(20) };
if (mime === 'image/gif' && b.length > 10) return { width: u16le(6), height: u16le(8) };
if (mime === 'image/webp' && b.length > 30) {
var kind = String.fromCharCode(u8(12), u8(13), u8(14), u8(15));
if (kind === 'VP8X') return { width: u24le(24) + 1, height: u24le(27) + 1 };
if (kind === 'VP8L') {
var bits = u8(21) + u8(22) * 256 + u8(23) * 65536 + u8(24) * 16777216;
return { width: (bits & 16383) + 1, height: ((bits >> 14) & 16383) + 1 };
}
if (kind === 'VP8 ') return { width: u16le(26) & 16383, height: u16le(28) & 16383 };
}
if (mime === 'image/jpeg') {
var i = 2;
while (i + 9 < b.length) {
if (u8(i) !== 255) { i++; continue; }
var marker = u8(i + 1);
var length = u16be(i + 2);
if ([192,193,194,195,197,198,199,201,202,203,205,206,207].indexOf(marker) >= 0) {
return { width: u16be(i + 7), height: u16be(i + 5) };
}
if (!length) break;
i += 2 + length;
}
}
} catch (e) {}
return { width: 0, height: 0 };
}

function sortByAttempt_(a, b, field) {
var diff = dateMs_(a[field] || a.enrichAttemptAt) - dateMs_(b[field] || b.enrichAttemptAt);
if (diff) return diff;
return dateMs_(a.createdAt) - dateMs_(b.createdAt);
}

/* ---------- 画像工程 ---------- */

// goods-log28: 2026-12-20 02:25、画像候補の検索結果ページ取得
// （UrlFetchApp.fetchAll）で応答のないページがあり、実行が360秒で
// タイムアウトした。UrlFetchAppには取得タイムアウト指定がないため、
// ページは1件ずつ取得し、取得前にURLを記録しておく。タイムアウトで
// 中断していた場合はそのホストを7日間除外し、別の検索結果から拾う。
var SLOW_FETCH_HOST_TTL_MS = 7 * 24 * 60 * 60 * 1000;
var IMAGE_COLLECT_FETCH_BUDGET_MS = 60 * 1000;

function fetchHost_(url) {
var match = String(url || '').match(/^https?:\/\/([^\/:?#]+)/i);
return match ? match[1].toLowerCase() : '';
}

function slowFetchHosts_() {
try {
var parsed = JSON.parse(prop_(CONFIG_KEYS.SLOW_FETCH_HOSTS) || '{}');
return parsed && typeof parsed === 'object' ? parsed : {};
} catch (e) {
return {};
}
}

function isSlowFetchHost_(url) {
var host = fetchHost_(url);
if (!host) return false;
var at = Number(slowFetchHosts_()[host] || 0);
return at > 0 && Date.now() - at < SLOW_FETCH_HOST_TTL_MS;
}

function rememberSlowFetchHost_(url) {
var host = fetchHost_(url);
if (!host) return '';
var hosts = slowFetchHosts_();
var now = Date.now();
Object.keys(hosts).forEach(function (key) {
if (now - Number(hosts[key] || 0) >= SLOW_FETCH_HOST_TTL_MS) delete hosts[key];
});
hosts[host] = now;
PropertiesService.getScriptProperties().setProperty(
CONFIG_KEYS.SLOW_FETCH_HOSTS, JSON.stringify(hosts));
return host;
}

function recoverInterruptedImageTasks_(goodsList) {
goodsList.forEach(function (goods) {
if (goods.imageStage!== 'collecting' && goods.imageStage!== 'selecting') return;
var fields = {
imageStage: 'retry',
imageAttemptAt: new Date(),
imageNextAt: minutesFromNow_(15),
enrichAttemptAt: new Date()
};
var slowHost = '';
var fetchUrl = goods.productPageFetchUrl || goods.imageFetchUrl;
if (goods.imageStage === 'collecting' && fetchUrl) {
slowHost = rememberSlowFetchHost_(fetchUrl);
fields.imageFetchUrl = '';
fields.productPageFetchUrl = '';
}
if (goods.imageStage === 'collecting') {
var nextQuery = nextProductPageQueryFields_(goods,
productPageQueryIndex_(goods, 'image') + 1, 'image');
Object.keys(nextQuery).forEach(function (key) { fields[key] = nextQuery[key]; });
} else {
fields.imageSelectionRoute = Number(goods.imageSelectionRoute || 0) + 1;
}
patchGoodsState_(goods, fields);
Logger.log('画像取得の中断を検出：' + (goods.name || goods.id) +
'（画像は未完了のまま、次回は別の方法で試します' +
(slowHost ? '。応答のなかった ' + slowHost + ' は7日間除外' : '') + '）');
});
}

function runImageStage_(goodsList) {
cleanInvalidDeliveryText_(goodsList);
recoverInterruptedImageTasks_(goodsList);
var missing = goodsList.filter(function (goods) {
return isImageMissing_(goods) && String(goods.name || '').trim() &&
!isGenericGoodsName_(goods.name) &&
(isDue_(goods.imageNextAt) ||
(goods.imageCandidates && goods.imageCandidates.length));
});
if (!missing.length) return false;

missing.sort(compareImagePriority_);
// goods-log74: 候補が揃った商品がある間は、別の商品の候補集めをしない。
// Gemini枠が空いていれば判定（入れる工程）、空いていなければ待つ。
var geminiOk = geminiAvailable_(workerModel_(), 'image-selection');
if (!geminiOk && missing.some(function (g) {
return g.imageCandidates && g.imageCandidates.length;
})) return false;
var goods = null;
if (geminiOk) {
for (var r = 0; r < missing.length; r++) {
if (missing[r].imageCandidates && missing[r].imageCandidates.length) {
goods = missing[r];
break;
}
}
}
for (var i = 0; !goods && i < missing.length; i++) {
if (missing[i].imageCandidates && missing[i].imageCandidates.length && !geminiOk) continue;
if (!(missing[i].imageCandidates && missing[i].imageCandidates.length) &&
!isDue_(missing[i].imageNextAt)) continue;
goods = missing[i];
break;
}
if (!goods) return false;
if (goods.imageCandidates && goods.imageCandidates.length) {
runImageSelectionStage_(goods);
} else {
runImageCollectStage_(goods);
}
return true;
}

function runImageCollectStage_(goods) {
var queryIndex = productPageQueryIndex_(goods, 'image');
var queries = productPageQueries_(goods);
patchGoodsState_(goods, {
imageStage: 'collecting',
imageAttemptAt: new Date(),
imageNextAt: null,
enrichAttemptAt: new Date()
});
try {
// 情報工程が読んだ商品ページがあれば、検索も取得もせず候補を使う。
var resolved = resolveProductPage_(goods, 'image', 'image-search');
if (resolved.searchText) applyDeterministicInfo_(goods, resolved.searchText);
if (resolved.candidates.length) {
patchGoodsState_(goods, {
imageCandidates: resolved.candidates,
imageStage: 'candidates-ready',
imageSelectionRoute: 0,
imageAttemptAt: new Date(),
imageNextAt: null
});
Logger.log('画像候補取得：' + goods.name + '（' + resolved.candidates.length +
'件、' + (resolved.reused ? '保存済み商品ページから' :
'検索語「' + resolved.query + '」') + '）');
tryPairedInsert_('image', goods);
return;
}
var nextIndex = resolved.queryIndex + 1;
var fields = nextProductPageQueryFields_(goods, nextIndex, 'image');
fields.imageCandidates = [];
fields.imageStage = 'retry';
fields.imageAttemptAt = new Date();
fields.imageNextAt = minutesFromNow_(nextIndex % queries.length === 0 ? 30 : 5);
patchGoodsState_(goods, fields);
Logger.log('画像候補なし：' + goods.name + '（検索語「' + resolved.query +
'」、画像は未完了のまま次回は別の検索語）');
} catch (e) {
if (e && e.geminiWaitUntil) {
patchGoodsState_(goods, {
imageStage: 'retry', imageAttemptAt: new Date(), imageNextAt: e.geminiWaitUntil
});
Logger.log('画像候補取得待ち：' + goods.name + '（検索語を進めず、回復後に同じ検索を再開）');
return;
}
var imageNextAt = stageRetryAt_(30, e);
var retryFields = nextProductPageQueryFields_(goods, queryIndex + 1, 'image');
retryFields.imageStage = 'retry';
retryFields.imageAttemptAt = new Date();
retryFields.imageNextAt = imageNextAt;
patchGoodsState_(goods, retryFields);
Logger.log('画像候補取得失敗：' + goods.name + '（画像は未完了のまま再試行へ。次回=' +
imageNextAt.toISOString() + '） ' + e);
}
}

function normalizeForMatch_(text) {
return String(text || '').toLowerCase()
.replace(/[\s　・:：!！?？「」『』【】\[\]()（）]/g, '');
}

var GENERIC_GOODS_TYPE_TOKENS_ = [
'デスクマット', 'アクリルスタンド', 'アクリル', 'タペストリー',
'リストバンド', 'チケット', '入場券', 'フィギュア', 'ぬいぐるみ',
'缶バッジ', '缶バッチ', 'キーホルダー', 'ポスター', 'クリアファイル',
'資料集', '設定集', '単行本', 'コミック', '画集', '文庫', '新書',
'雑誌', 'ムック', 'シャツ', 'パーカー', 'トートバッグ', 'ポーチ',
'ステッカー', 'ブロマイド', '色紙', '下敷き', 'マグカップ', 'タオル',
'カタログ', '同人誌', '新刊', '既刊', 'セット', '限定版', '限定',
'公式', 'グッズ', '商品', '予約', '発売', '販売', '特典', '付き'
];

function isGenericTypeToken_(token) {
var n = normalizeForMatch_(token);
if (!n) return true;
return GENERIC_GOODS_TYPE_TOKENS_.some(function (word) {
return normalizeForMatch_(word) === n;
});
}

function imageMatchScore_(goods, title, alt) {
var hay = normalizeForMatch_(String(title || '') + ' ' + String(alt || ''));
if (!hay) return 0;
var score = 0;
var work = normalizeForMatch_(goods.work);
if (work && work.length >= 3 && hay.indexOf(work) >= 0) score += 2;
var tokens = String(goods.name || '')
.split(/[\s　・:：!！?？「」『』\[\]()（）〜~\-―]/)
.filter(function (t) { return t.length >= 2;});
var seenTok = {};
tokens.forEach(function (t) {
var n = normalizeForMatch_(t);
// 商品の種類だけ（デスクマット等）の一致は別商品でも起きるため数えない。
if (!n || seenTok[n] || isGenericTypeToken_(t)) return;
seenTok[n] = true;
if (hay.indexOf(n) >= 0) score += (n.length >= 5? 2: 1);
});
return score;
}

/**
* 画像候補が対象商品そのものと言えるか（goods-log82）。
* 作品名・識別子・商品名の判別できる語のどれかが候補の題名・alt・
* URLに無ければ採用しない。種類だけの一致（別のデスクマット等）や、
* 題名を対象商品名で偽った候補は通さない。
*/
function imageCandidateMatchesGoods_(goods, candidate) {
if (!goods ||!candidate ||!candidate.imageUrl) return false;
var title = String(candidate.title || '');
var alt = String(candidate.alt || '');
if (discriminatorMismatch_(goods.name, title + ' ' + alt)) return false;
var hay = normalizeForMatch_(title + ' ' + alt + ' ' +
(candidate.pageUrl || '') + ' ' + candidate.imageUrl);
var ids = identifiersFromGoods_(goods);
if (ids.some(function (id) {
return hay.replace(/-/g, '').indexOf(id.value) >= 0;
})) return true;
// 号のある商品（雑誌等）は、候補側にも同じ号が明記されている場合だけ
// 採用する。題名に号が無い候補は別号の表紙であり得るため通さない。
var issue = String(goods.name || '').match(/(\d{1,2})\s*月号/);
if (issue) {
var candIssue = (title + ' ' + alt + ' ' + (candidate.pageUrl || ''))
.match(/(\d{1,2})\s*月号/);
if (!candIssue || Number(candIssue[1]) !== Number(issue[1])) return false;
}
var work = String(goods.work || '').trim();
if (work && work!== '合同誌' && work!== '創作' &&
normalizeForMatch_(work).length >= 3 &&
normalizeForMatch_(title + ' ' + alt).indexOf(normalizeForMatch_(work)) >= 0) {
return true;
}
if (goods.sourceUrl && candidate.pageUrl &&
normalizeUrlForMatch_(goods.sourceUrl) ===
normalizeUrlForMatch_(candidate.pageUrl) &&
imageMatchScore_(goods, title, alt) >= 2) return true;
return imageMatchScore_(goods, title, alt) >= 2;
}

// goods-log31: UrlFetchApp は URL 長上限（約2KB）を超えると例外を投げ、
// fetchAll では候補全体が失敗する（2026-12-20 09:55 電撃マオウで確認）。
// 長すぎるURL・data: URI等は候補に入れず、判定時にも除外する。
function isFetchableUrl_(url) {
var u = String(url || '');
return u.length <= 2000 && /^https?:\/\/[^\s]+$/i.test(u);
}

function resolveUrl_(base, url) {
var u = decodeHtmlEntities_(String(url || '').trim());
if (!u) return '';
if (/^https?:\/\//i.test(u)) return u;
if (u.indexOf('//') === 0) return 'https:' + u;
var m = String(base || '').match(/^(https?:\/\/[^\/]+)(\/[^?#]*)?/i);
if (!m) return '';
if (u.charAt(0) === '/') return m[1] + u;
var dir = (m[2] || '/').replace(/[^\/]*$/, '');
return m[1] + dir + u;
}

/** 商品ページ内の画像を og:image 優先・alt付きで拾う。 */
function extractPageImages_(html, pageUrl) {
var out = [];
var seen = {};
function add(url, alt, isOg) {
var resolved = resolveUrl_(pageUrl, url);
if (!resolved || seen[resolved] || !isFetchableUrl_(resolved)) return;
if (isShopDefaultImage_(resolved, alt)) return;
seen[resolved] = true;
out.push({ imageUrl: resolved, alt: alt || '', isOg: !!isOg });
}
add(metaContent_(html, 'og:image'), '', true);
add(metaContent_(html, 'twitter:image'), '', true);
add(metaContent_(html, 'image'), '', true);
add(metaContent_(html, 'thumbnail'), '', true);
var itempropImg = (String(html || '').match(/<[^>]+itemprop=["']image["'][^>]+(?:content|src)=["']([^"']+)["']/i) || [])[1];
if (itempropImg) add(itempropImg, '', true);
var linkImg = (String(html || '').match(/<link[^>]+rel=["']image_src["'][^>]+href=["']([^"']+)["']/i) || [])[1];
if (linkImg) add(linkImg, '', true);
// JSON-LDの商品画像（メーカー・販売店ページで多い）
var ldRe = /"image"\s*:\s*(?:"([^"]+)"|\[\s*"([^"]+)")/gi;
var ld;
while ((ld = ldRe.exec(html || '')) && out.length < 12) {
add(ld[1] || ld[2], '', true);
}
var re = /<img[^>]+>/gi;
var m;
while ((m = re.exec(html || '')) && out.length < 12) {
var tag = m[0];
var src = (tag.match(/(?:data-src|data-original|data-lazy-src|src)=["']([^"']+)["']/i) || [])[1];
var alt = (tag.match(/alt=["']([^"']*)["']/i) || [])[1] || '';
if (src) add(src, decodeHtmlEntities_(alt), false);
var srcset = (tag.match(/(?:data-srcset|srcset)=["']([^"']+)["']/i) || [])[1];
if (srcset) {
var parts = srcset.split(',').map(function (x) { return x.trim().split(/\s+/)[0];});
if (parts.length) add(parts[parts.length - 1], decodeHtmlEntities_(alt), false);
}
}
return out;
}

/** 視覚判定で外れた／使えなかった画像URLを記録し、保存済み
 * 商品ページから同じ候補を繰り返し出さない。 */
function rejectedImageFields_(goods, candidates) {
var rejected = (goods.productPageRejectedImages || []).slice();
(candidates || []).forEach(function (candidate) {
if (candidate && candidate.imageUrl &&
rejected.indexOf(candidate.imageUrl) < 0) {
rejected.push(candidate.imageUrl);
}
});
return { productPageRejectedImages: rejected.slice(-120) };
}

/** 画像候補を試し切った商品ページを記録し、同じページへ戻らない。 */
function imageTriedPageFields_(goods, candidates) {
var tried = (goods.productPageImageTriedUrls || []).slice();
(candidates || []).forEach(function (candidate) {
if (candidate && candidate.pageUrl &&
tried.indexOf(candidate.pageUrl) < 0) {
tried.push(candidate.pageUrl);
}
});
return { productPageImageTriedUrls: tried.slice(-60) };
}

function runImageSelectionStage_(goods) {
var rawCandidates = (goods.imageCandidates || []).slice(0, 6);
var candidates = rawCandidates.filter(function (candidate) {
return imageCandidateMatchesGoods_(goods, candidate);
});
if (rawCandidates.length &&!candidates.length) {
var mismatchFields = nextProductPageQueryFields_(goods,
productPageQueryIndex_(goods, 'image') + 1, 'image');
var rejectedMismatch = rejectedImageFields_(goods, rawCandidates);
Object.keys(rejectedMismatch).forEach(function (key) {
mismatchFields[key] = rejectedMismatch[key];
});
var triedMismatch = imageTriedPageFields_(goods, rawCandidates);
Object.keys(triedMismatch).forEach(function (key) {
mismatchFields[key] = triedMismatch[key];
});
mismatchFields.imageCandidates = [];
mismatchFields.imageStage = 'retry';
mismatchFields.imageSelectionRoute = 0;
mismatchFields.imageAttemptAt = new Date();
mismatchFields.imageNextAt = minutesFromNow_(5);
patchGoodsState_(goods, mismatchFields);
Logger.log('画像候補不一致：' + goods.name +
'（作品名・判別語が合わない候補だけのため採用しません。別の検索語へ）');
return;
}
var route = Number(goods.imageSelectionRoute || 0);
var subset = candidates;
var subsetOffset = 0;
if (route > 0 && route <= candidates.length) {
subsetOffset = route - 1;
subset = [candidates[subsetOffset]];
}
patchGoodsState_(goods, {
imageStage: 'selecting',
imageAttemptAt: new Date(),
imageNextAt: null,
enrichAttemptAt: new Date()
});
try {
var result = chooseImageWithGemini_(goods.name, goods.work, subset);
if (result.imageUrl && !isManualField_(goods, 'imageUrl') &&
!isManualField_(goods, 'imageData')) {
patchGoodsState_(goods, {
imageUrl: result.imageUrl,
imageCandidates: [],
imageStage: '',
imageSelectionRoute: 0,
imageAttemptAt: new Date(),
imageNextAt: null,
updatedAt: new Date()
});
Logger.log('画像追加：' + goods.name);
return;
}

if (!result.usableCount) {
var unusableFields = nextProductPageQueryFields_(goods,
productPageQueryIndex_(goods, 'image') + 1, 'image');
var rejectedUnusable = rejectedImageFields_(goods, subset);
Object.keys(rejectedUnusable).forEach(function (key) {
unusableFields[key] = rejectedUnusable[key];
});
var triedUnusable = imageTriedPageFields_(goods, subset);
Object.keys(triedUnusable).forEach(function (key) {
unusableFields[key] = triedUnusable[key];
});
unusableFields.imageCandidates = [];
unusableFields.imageStage = 'retry';
unusableFields.imageSelectionRoute = 0;
unusableFields.imageAttemptAt = new Date();
unusableFields.imageNextAt = minutesFromNow_(5);
patchGoodsState_(goods, unusableFields);
Logger.log('画像未取得：' + goods.name + (result.lowResolutionCount ?
'（候補が低解像度のため完了扱いしません。画像は未完了のまま別の検索へ）' :
'（候補画像を開けませんでした。画像は未完了のまま別の検索へ）'));
return;
}

if (route > 0 && route <= candidates.length) {
var remaining = candidates.slice();
remaining.splice(subsetOffset, 1);
var subsetFields = rejectedImageFields_(goods, subset);
if (!remaining.length) {
var advanced = nextProductPageQueryFields_(goods,
productPageQueryIndex_(goods, 'image') + 1, 'image');
Object.keys(advanced).forEach(function (key) {
subsetFields[key] = advanced[key];
});
var triedSubset = imageTriedPageFields_(goods, candidates);
Object.keys(triedSubset).forEach(function (key) {
subsetFields[key] = triedSubset[key];
});
}
subsetFields.imageCandidates = remaining;
subsetFields.imageStage = remaining.length ? 'candidates-ready' : 'retry';
subsetFields.imageSelectionRoute = remaining.length ? 1 : 0;
subsetFields.imageAttemptAt = new Date();
subsetFields.imageNextAt = remaining.length ? null : minutesFromNow_(5);
patchGoodsState_(goods, subsetFields);
Logger.log('画像候補不一致：' + goods.name +
'（候補1件を除外。画像は未完了のまま次候補へ）');
return;
}

var noMatchFields = nextProductPageQueryFields_(goods,
productPageQueryIndex_(goods, 'image') + 1, 'image');
var rejectedAll = rejectedImageFields_(goods, candidates);
Object.keys(rejectedAll).forEach(function (key) {
noMatchFields[key] = rejectedAll[key];
});
var triedAll = imageTriedPageFields_(goods, candidates);
Object.keys(triedAll).forEach(function (key) {
noMatchFields[key] = triedAll[key];
});
noMatchFields.imageCandidates = [];
noMatchFields.imageStage = 'retry';
noMatchFields.imageSelectionRoute = 0;
noMatchFields.imageAttemptAt = new Date();
noMatchFields.imageNextAt = minutesFromNow_(5);
patchGoodsState_(goods, noMatchFields);
Logger.log('画像未取得：' + goods.name + '（候補' + candidates.length +
'件、一致なし。画像は未完了のまま別の検索語へ）');
} catch (e) {
if (e && e.geminiWaitUntil) {
patchGoodsState_(goods, {
imageStage: 'candidates-ready', imageAttemptAt: new Date(), imageNextAt: e.geminiWaitUntil
});
Logger.log('画像判定待ち：' + goods.name + '（候補を保持し、回復後に再開）');
return;
}
var imageNextAt = stageRetryAt_(30, e);
patchGoodsState_(goods, {
imageStage: 'retry',
imageSelectionRoute: route + 1,
imageAttemptAt: new Date(),
imageNextAt: imageNextAt
});
Logger.log('画像判定失敗：' + goods.name +
'（画像は未完了のまま、次回は候補を絞って再試行。次回=' +
imageNextAt.toISOString() + '） ' + e);
}
}

function chooseImageWithGemini_(name, work, candidates) {
var parts = [{ text: [
'次の画像候補から、対象商品そのものの画像を1つ選んでください。',
'対象商品: ' + (name || ''),
'作品: ' + (work || ''),
'候補のページ名と画像の両方を見て、商品名・キャラクター・券種・版などの判別情報が合うものだけ選ぶ。',
'ロゴ、バナー、店のマスコットや店員キャラクター、作品の別商品、似ているだけの画像は選ばない。作品名が違うもの、商品の種類（デスクマット等）だけが同じものは選ばない。商品ページの既定画像（店のキャラクターだけが描かれたもの）も選ばない。NOW PRINTING・画像準備中・仮画像・coming soon等の仮画像も選ばない。SAMPLE表記のある商品画像は選んでよい。',
'確信できる候補がなければ index を -1 にする。',
'候補:',
candidates.map(function (c, i) { return i + ': ' + c.title + ' / ' + c.pageUrl;}).join('\n')
].join('\n')}];
var usable = [];
var lowResolutionCount = 0;
// 既に保存済みの候補に長すぎるURLが混じっていても全体を失敗させない。
var fetchable = [];
candidates.forEach(function (c, i) {
if (isFetchableUrl_(c.imageUrl) && !isShopDefaultImage_(c.imageUrl, '')) fetchable.push({ candidate: c, index: i });
});
if (!fetchable.length) {
return { imageUrl: '', index: -1, usableCount: 0, lowResolutionCount: 0 };
}
var responses;
try {
responses = UrlFetchApp.fetchAll(fetchable.map(function (f) {
return {
url: f.candidate.imageUrl, muteHttpExceptions: true, followRedirects: true,
headers: { 'User-Agent': 'Mozilla/5.0'}
};
}));
} catch (e) {
// 念のため1件ずつ取得し、失敗した候補だけ飛ばす。
responses = fetchable.map(function (f) {
try {
return UrlFetchApp.fetch(f.candidate.imageUrl, {
muteHttpExceptions: true, followRedirects: true,
headers: { 'User-Agent': 'Mozilla/5.0'}
});
} catch (e2) { return null; }
});
}
fetchable.forEach(function (f, fi) {
var candidate = f.candidate;
var index = f.index;
var response = responses[fi];
if (!response || response.getResponseCode() < 200 || response.getResponseCode() >= 300) return;
var blob = response.getBlob();
var mime = blob.getContentType() || '';
if (mime === 'image/jpg') mime = 'image/jpeg';
if (!/^image\/(png|jpeg|webp|gif)$/.test(mime)) return;
var bytes = blob.getBytes();
if (bytes.length > 3500000) return;
var totalBytes = parts.reduce(function (sum, part) {
return sum + (part.inlineData ? part.inlineData.data.length * 0.75 : 0);
}, 0);
if (totalBytes + bytes.length > 7000000) return;
var dims = imageDimensions_(bytes, mime);
var width = dims.width || Number(candidate.width || 0);
var height = dims.height || Number(candidate.height || 0);
if (isLowResolutionImage_(width, height)) { lowResolutionCount++; return; }
parts.push({ text: '候補 ' + index});
parts.push({ inlineData: { mimeType: mime, data: Utilities.base64Encode(bytes)}});
usable.push(index);
});
if (!usable.length) return { imageUrl: '', index: -1, usableCount: 0, lowResolutionCount: lowResolutionCount};

var parsed = geminiJson_(parts, { type: 'OBJECT',
properties: { index: { type: 'INTEGER'}}, required: ['index']}, 256, 'image-selection');
var index = parsed.index;
return {
imageUrl: usable.indexOf(index) >= 0? candidates[index].imageUrl: '',
index: index,
usableCount: usable.length,
lowResolutionCount: lowResolutionCount
};
}

/* ---------- 情報工程 ---------- */

function recoverInterruptedInfoTasks_(goodsList) {
var byMail = {};
goodsList.forEach(function (goods) {
if (['fetching-link', 'extracting', 'collecting-search', 'extracting-search']
.indexOf(goods.infoStage) < 0) return;
var key = goods.sourceMailId || goods.id;
(byMail[key] = byMail[key] || []).push(goods);
});
Object.keys(byMail).forEach(function (key) {
var group = byMail[key];
var stage = group[0].infoStage;
group.forEach(function (goods) {
var fields = {
infoStage: 'retry',
infoAttemptAt: new Date(),
infoNextAt: minutesFromNow_(15),
enrichAttemptAt: new Date()
};
if (stage === 'fetching-link') {
// 中断したリンクは飛ばし、次のリンク候補から再開する。
fields.infoRoute = 0;
fields.infoLinkIndex = Number(goods.infoLinkIndex || 0) + 1;
var fetchUrl = goods.productPageFetchUrl || '';
if (fetchUrl) rememberSlowFetchHost_(fetchUrl);
fields.productPageFetchUrl = '';
} else if (stage === 'collecting-search') {
fields.infoRoute = 2;
var advanced = nextProductPageQueryFields_(goods,
productPageQueryIndex_(goods, 'image') + 1, 'image');
Object.keys(advanced).forEach(function (k) { fields[k] = advanced[k]; });
var searchFetchUrl = goods.productPageFetchUrl || '';
if (searchFetchUrl) rememberSlowFetchHost_(searchFetchUrl);
fields.productPageFetchUrl = '';
} else {
fields.infoRoute = 2;
}
patchGoodsState_(goods, fields);
});
Logger.log('情報取得の中断を検出：' + (group[0].name || group[0].id) +
'（情報は未完了のまま、次回は別の方法で試します）');
});
}

function runInfoStage_(goodsList) {
cleanInvalidDeliveryText_(goodsList);
recoverInterruptedInfoTasks_(goodsList);
var tasks = goodsList.filter(function (goods) {
return needsInfo_(goods) && String(goods.name || '').trim() &&
!isGenericGoodsName_(goods.name) &&
(isDue_(goods.infoNextAt) ||
goods.infoStage === 'link-ready' || goods.infoStage === 'search-ready');
}).sort(function (a, b) { return sortByAttempt_(a, b, 'infoAttemptAt');});
if (!tasks.length) return false;

// goods-log74: 抽出待ち（候補が揃った商品）がある間は、別の商品の
// リンク取得・検索候補集めをしない。入れる工程を先にする。
var geminiOk = geminiAvailable_(workerModel_(), 'info-extraction');
if (!geminiOk && tasks.some(function (g) {
return g.infoStage === 'link-ready' || g.infoStage === 'search-ready';
})) return false;
var goods = null;
if (geminiOk) {
for (var r = 0; r < tasks.length; r++) {
if (tasks[r].infoStage === 'link-ready' ||
tasks[r].infoStage === 'search-ready') {
goods = tasks[r];
break;
}
}
}
for (var i = 0; !goods && i < tasks.length; i++) {
var needsGemini = tasks[i].infoStage === 'link-ready' ||
tasks[i].infoStage === 'search-ready';
if (needsGemini && !geminiOk) continue;
if (!needsGemini && !isDue_(tasks[i].infoNextAt)) continue;
goods = tasks[i];
break;
}
if (!goods) return false;
var sameMail = goods.sourceMailId
? goodsList.filter(function (g) { return g.sourceMailId === goods.sourceMailId;})
: [goods];

if (goods.infoStage === 'link-ready') {
runInfoExtractionStage_(goods, sameMail);
} else if (goods.infoStage === 'search-ready') {
runInfoSearchExtractionStage_(goods);
} else if (reusableProductPage_(goods, 'info') &&
missingInfoFields_(goods).indexOf('localDateTime') < 0 &&
missingInfoFields_(goods).indexOf('place') < 0) {
// 画像工程が読んだ商品ページで足りる場合は、メール内リンクも
// 検索もやり直さず、そのページから抽出する。
runInfoSearchCollectStage_(goods);
} else if ((!goods.infoRoute || Number(goods.infoRoute) === 0) && goods.sourceMailId) {
runInfoLinkFetchStage_(goods, sameMail);
} else {
runInfoSearchCollectStage_(goods);
}
return true;
}

function runInfoLinkFetchStage_(goods, sameMail) {
sameMail.forEach(function (g) {
patchGoodsState_(g, {
infoStage: 'fetching-link',
infoRoute: 0,
infoAttemptAt: new Date(),
infoNextAt: null,
enrichAttemptAt: new Date()
});
});
try {
var message = GmailApp.getMessageById(goods.sourceMailId);
if (!message) throw new Error('元のメールが見つかりません');
// リンク候補は1件失敗したら次を順に試す。1工程では最大5件までとし、
// 進んだ位置（infoLinkIndex）を保存して次工程へ引き継ぐ。
var linkIndex = Number(goods.infoLinkIndex || 0);
var result = null;
for (var attempt = 0; attempt < 5; attempt++) {
sameMail.forEach(function (g) {
patchGoodsState_(g, { infoLinkIndex: linkIndex });
});
result = fetchOneLinkedPage_(message, linkIndex);
if (result.page) break;
linkIndex = result.nextLinkIndex;
if (linkIndex >= result.linkCount) break;
}
if (!result || !result.page) {
var exhausted = !result || linkIndex >= result.linkCount;
sameMail.forEach(function (g) {
patchGoodsState_(g, {
infoStage: 'retry',
infoRoute: exhausted ? 2 : 0,
infoLinkIndex: linkIndex,
infoLinkCount: result ? result.linkCount : 0,
infoAttemptAt: new Date(),
infoNextAt: minutesFromNow_(15)
});
});
Logger.log('リンク先取得できず：' + goods.name + '（情報は未完了のまま、' +
(exhausted ? '次回は検索で試します' : '次回は次のリンク候補を試します') + '）');
return;
}

sameMail.forEach(function (g) {
// 読んだリンク先も商品ページとして保存し、画像工程と共有する。
var page = {
url: result.page.url,
title: result.page.title,
text: result.page.text,
images: result.page.images.map(function (url) {
return { title: result.page.title, pageUrl: result.page.url, imageUrl: url };
}),
identifiers: mergeIdentifiers_([
identifiersFromGoods_(g),
extractProductIdentifiers_(result.page.title + ' ' + result.page.text)
]),
identified: false,
source: 'mail-link',
query: '',
score: 0,
fetchedAt: new Date(),
searchResults: []
};
page.identified = isIdentifiedProductPage_(g, page, page.identifiers);
var existingPage = getProductPage_(g);
if (!existingPage || !existingPage.identified || page.identified) {
saveProductPage_(g, page);
} else if (page.images.length && isImageMissing_(g) &&
!(g.imageCandidates && g.imageCandidates.length)) {
// 特定済みページは上書きせず、リンク先の画像だけ候補に回す。
patchGoodsState_(g, {
imageCandidates: page.images.slice(0, 6),
imageStage: 'candidates-ready',
imageNextAt: null
});
}
patchGoodsState_(g, {
linkedPageUrl: result.page.url,
linkedPageTitle: result.page.title,
linkedPageText: result.page.text,
infoStage: 'link-ready',
infoRoute: 1,
infoLinkIndex: result.nextLinkIndex,
infoLinkCount: result.linkCount,
infoAttemptAt: new Date(),
infoNextAt: null
});
});
Logger.log('リンク先取得：' + goods.name + '（' +
(result.page.title || result.page.url) + '）');
tryPairedInsert_('info-link', goods, sameMail);
} catch (e) {
sameMail.forEach(function (g) {
patchGoodsState_(g, {
infoStage: 'retry',
infoRoute: 2,
infoAttemptAt: new Date(),
infoNextAt: minutesFromNow_(30)
});
});
Logger.log('リンク先取得失敗：' + goods.name +
'（情報は未完了のまま、次回は検索で試します） ' + e);
}
}

function runInfoExtractionStage_(goods, sameMail) {
sameMail.forEach(function (g) {
patchGoodsState_(g, {
infoStage: 'extracting',
infoRoute: 1,
infoAttemptAt: new Date(),
infoNextAt: null,
enrichAttemptAt: new Date()
});
});
try {
var message = GmailApp.getMessageById(goods.sourceMailId);
if (!message) throw new Error('元のメールが見つかりません');
var linkedPages = goods.linkedPageUrl? [{
url: goods.linkedPageUrl,
title: goods.linkedPageTitle || '',
text: goods.linkedPageText || '',
images: (goods.imageCandidates || []).map(function (c) { return c.imageUrl;})
}]: [];
var extracted = extractMailWithGemini_(message, {
stage: 'info-link-extraction',
skipImageSearch: true,
linkedPages: linkedPages,
imageCandidates: (goods.imageCandidates || []).map(function (c) { return c.imageUrl;})
});
applyExtractedInfo_(sameMail, extracted, message);
sameMail.forEach(function (g) {
var stillNeeds = needsInfo_(g);
var tried = (g.productPageInfoTriedUrls || []).slice();
if (g.linkedPageUrl && tried.indexOf(g.linkedPageUrl) < 0) {
tried.push(g.linkedPageUrl);
}
var hasMoreLinks = Number(g.infoLinkIndex || 0) <
Number(g.infoLinkCount || 0);
patchGoodsState_(g, {
productPageInfoTriedUrls: tried.slice(-20),
infoStage: stillNeeds ? 'retry' : '',
// リンク候補が残っていれば次のリンク、無ければ検索へ進む。
infoRoute: stillNeeds ? (hasMoreLinks ? 0 : 2) : 0,
infoAttemptAt: new Date(),
infoNextAt: stillNeeds ? minutesFromNow_(10) : null
});
});
} catch (e) {
if (e && e.geminiWaitUntil) {
sameMail.forEach(function (g) {
patchGoodsState_(g, {
infoStage: 'link-ready', infoRoute: 1,
infoAttemptAt: new Date(), infoNextAt: e.geminiWaitUntil
});
});
Logger.log('情報抽出待ち：' + goods.name + '（リンク先情報を保持し、回復後に再開）');
return;
}
var infoNextAt = stageRetryAt_(30, e);
sameMail.forEach(function (g) {
patchGoodsState_(g, {
infoStage: 'retry',
infoRoute: 2,
infoAttemptAt: new Date(),
infoNextAt: infoNextAt
});
});
Logger.log('情報抽出失敗：' + goods.name +
'（情報は未完了のまま、次回は検索で試します。次回=' +
infoNextAt.toISOString() + '） ' + e);
}
}

function applyExtractedInfo_(sameMail, extracted, message) {
if (!extracted || !extracted.items) return;
var matchedIndexes = {};
sameMail.forEach(function (existing) {
var itemIndex = -1;
extracted.items.forEach(function (x, index) {
if (itemIndex >= 0) return;
var sameName = normalizeName_(x.name) === normalizeName_(existing.name);
var sameUrl = x.sourceUrl && existing.sourceUrl &&
normalizeUrlForMatch_(x.sourceUrl) ===
normalizeUrlForMatch_(existing.sourceUrl);
var itemIds = mergeIdentifiers_([
(x.identifiers || []).map(function (value) {
return { type: '識別子', value: value };
}),
extractProductIdentifiers_(x.name + ' ' + (x.sourceUrl || ''))
]);
var existingIds = mergeIdentifiers_([
(existing.identifiers || []).map(function (value) {
return { type: '識別子', value: value };
}),
((getProductPage_(existing) || {}).identifiers || []),
identifiersFromGoods_(existing)
]);
var sameIdentifier = itemIds.some(function (id) {
return existingIds.some(function (other) {
return other.value === id.value;
});
});
if (sameName && !discriminatorMismatch_(existing.name, x.name)) itemIndex = index;
});
if (itemIndex < 0 && extracted.items.length === 1 && sameMail.length === 1 &&
isGenericGoodsName_(extracted.items[0].name)) itemIndex = 0;
if (itemIndex < 0) {
Logger.log('変更なし：' + existing.name + '（抽出結果に対応する商品がありません）');
return;
}
matchedIndexes[itemIndex] = true;
var item = extracted.items[itemIndex];
var fields = buildGoodsFields_(item, extracted, message,
statusFromMail_(extracted.mailType,
classifyPurchaseMethod_(item, extracted, '')));
if (isGenericGoodsName_(item.name)) {
['name', 'normalizedName', 'work', 'price', 'quantity', 'imageUrl',
'imageCandidates', 'sourceUrl', 'purchaseMethod'].forEach(function (key) {
delete fields[key];
});
}
// 同じメールのグッズへ名前一致で当てた場合だけ、最新メールの
// 配送予定・購入日・注文番号・状態の更新を通す。総称名の単品
// フォールバックでは特定が弱いので空欄補完だけにする。
var genericItem = isGenericGoodsName_(item.name);
if (genericItem) {
// 総称抽出は、注文番号が既存と一致する場合だけ配送予定・状態を
// 更新する。それ以外は既存へ当てない。
['name', 'normalizedName', 'work', 'price', 'quantity', 'shop',
'purchaseDate', 'orderNumber', 'saleStartAt', 'sourceUrl',
'imageUrl'].forEach(function (key) { delete fields[key]; });
}
var mergedMail = mergeLatestMailFields_(existing, fields, message, {
certain: !genericItem ||
(!!extracted.orderNumber && !!existing.orderNumber &&
String(extracted.orderNumber).trim() ===
String(existing.orderNumber).trim()),
mailType: extracted.mailType || ''
});
fields = mergedMail.fields;
var diffs = patchGoodsDiffs_(existing, fields, {
mailUpdateFields: mergedMail.mailUpdateFields,
allowClear: ['deliveryDate', 'deliveryEstimateText']
});
logGoodsDiffs_(existing.name, diffs, 'リンク先・メールから新しい情報がありません');
});

extracted.items.forEach(function (item, index) {
if (matchedIndexes[index]) return;
// 情報抽出で名前が変わった項目を新規作成しない。既存へ確実に
// 当てられない抽出結果は、別カード化も既存上書きもせず捨てる。
Logger.log('変更なし：' + String(item.name || '名称不明') +
'（抽出結果を既存グッズへ確実に当てられないため反映しません）');
});
}

function runInfoSearchCollectStage_(goods) {
var queryIndex = productPageQueryIndex_(goods, 'info');
patchGoodsState_(goods, {
infoStage: 'collecting-search',
infoRoute: 2,
infoAttemptAt: new Date(),
infoNextAt: null,
enrichAttemptAt: new Date()
});
try {
// 画像工程が読んだ商品ページがあれば、検索も取得もせずに使う。
var resolved = resolveProductPage_(goods, 'info', 'info-search');
if (resolved.searchText) applyDeterministicInfo_(goods, resolved.searchText);
if (!resolved.page) {
var noPageFields = nextProductPageQueryFields_(goods,
resolved.queryIndex + 1, 'info');
noPageFields.infoStage = 'retry';
noPageFields.infoRoute = 2;
noPageFields.infoAttemptAt = new Date();
noPageFields.infoNextAt = minutesFromNow_(10);
patchGoodsState_(goods, noPageFields);
Logger.log('情報検索候補なし：' + goods.name + '（検索語「' + resolved.query +
'」、情報は未完了のまま次回は別の検索語）');
return;
}
if (!needsInfo_(goods)) {
patchGoodsState_(goods, {
infoStage: '', infoRoute: 0,
infoAttemptAt: new Date(), infoNextAt: null
});
Logger.log('情報追加完了：' + goods.name +
'（検索本文の確定情報で不足が埋まりました）');
return;
}
patchGoodsState_(goods, {
infoSearchText: resolved.searchText,
infoStage: 'search-ready',
infoRoute: 3,
infoAttemptAt: new Date(),
infoNextAt: null
});
Logger.log('情報検索候補取得：' + goods.name + '（' +
(resolved.reused ? '保存済み商品ページから' :
'検索語「' + resolved.query + '」') + '）');
tryPairedInsert_('info-search', goods);
} catch (e) {
if (e && e.geminiWaitUntil) {
patchGoodsState_(goods, {
infoStage: 'retry', infoRoute: 2,
infoAttemptAt: new Date(), infoNextAt: e.geminiWaitUntil
});
Logger.log('情報検索待ち：' + goods.name + '（検索語を進めず、回復後に同じ検索を再開）');
return;
}
var infoNextAt = stageRetryAt_(60, e);
var retryFields = nextProductPageQueryFields_(goods, queryIndex + 1, 'info');
retryFields.infoStage = 'retry';
retryFields.infoRoute = 2;
retryFields.infoAttemptAt = new Date();
retryFields.infoNextAt = infoNextAt;
patchGoodsState_(goods, retryFields);
Logger.log('情報検索失敗：' + goods.name +
'（情報は未完了のまま、次回は別の検索語。次回=' +
infoNextAt.toISOString() + '） ' + e);
}
}

function runInfoSearchExtractionStage_(goods) {
patchGoodsState_(goods, {
infoStage: 'extracting-search',
infoRoute: 3,
infoAttemptAt: new Date(),
infoNextAt: null,
enrichAttemptAt: new Date()
});
try {
var info = extractInfoFromSearch_(goods, goods.infoSearchText || '');
var pageTitleMatch = String(goods.infoSearchText || '')
.match(/ページ題名: ([^\n]*)/);
if (pageTitleMatch &&
discriminatorMismatch_(goods.name, pageTitleMatch[1])) {
Logger.log('情報不一致：' + goods.name + '（出典「' + pageTitleMatch[1] +
'」は号・年・巻が違うため採用しません。情報は未完了のまま別の検索語へ）');
info = {};
}
var missing = missingInfoFields_(goods);
var fields = {};
// 検索補完は、状態ごとに不足している空欄だけを埋める。既存値と
// 手動項目は上書きしない（patchGoodsDiffs_でも手動項目を外す）。
var searchPage = getProductPage_(goods);
var pageVerified = !!(searchPage && searchPage.identified) ||
!!(pageTitleMatch && imageMatchScore_(goods, pageTitleMatch[1], '') >= 2 &&
!discriminatorMismatch_(goods.name, pageTitleMatch[1]));
var verifiedFields = [];
// 正しい商品ページで根拠が明記されていれば、既存の作品名・価格も
// 正式な値へ更新してよい。別作品・別号のページや、本文に無い値は当てない。
if (info.work && goodsWorkCompatible_(goods, info.work, goods.name) &&
(pageVerified || missing.indexOf('work') >= 0) &&
normalizeForMatch_(goods.infoSearchText || '')
.indexOf(normalizeForMatch_(info.work)) >= 0) {
fields.work = info.work;
if (pageVerified) verifiedFields.push('work');
}
if (info.price !== null && info.price !== undefined &&
(pageVerified || missing.indexOf('price') >= 0) &&
new RegExp(Number(info.price).toLocaleString('en-US') + '|' +
Number(info.price) + '\\s*円').test(
String(goods.infoSearchText || '').replace(/,/g, ''))) {
fields.price = Number(info.price);
if (pageVerified) verifiedFields.push('price');
}
// 販売開始は予定（買う前）が対象。配送待ち・到着済では埋めるために
// 枠を使わず、他の項目の抽出でついでに根拠付きで取れた場合だけ入れる。
var saleStartInfo = info;
if ((!saleStartInfo.saleStartAt ||
!evidenceSupports_(saleStartInfo.saleStartEvidence,
saleStartInfo.saleStartAt)) &&
!goods.saleStartAt) {
var deterministicInfoSaleStart =
saleStartFromText_(goods.infoSearchText || '');
if (deterministicInfoSaleStart) saleStartInfo = deterministicInfoSaleStart;
}
if (!goods.saleStartAt && !isManualField_(goods, 'saleStartAt') &&
saleStartInfo.saleStartAt &&
evidenceSupports_(saleStartInfo.saleStartEvidence,
saleStartInfo.saleStartAt) &&
!discriminatorMismatch_(goods.name,
saleStartInfo.saleStartEvidence)) {
var saleStart = parseDate_(saleStartInfo.saleStartAt);
if (saleStart && !dateTooOldForGoods_(goods.name, saleStart) &&
/(販売開始|予約開始|受注開始|販売期間|受注期間|予約期間|発売日|発売予定日|リリース日)/.test(
String(saleStartInfo.saleStartEvidence || ''))) {
fields.saleStartAt = saleStart;
fields.saleStartEvidence = saleStartInfo.saleStartEvidence;
}
}
if (!goods.saleStartAt && !isManualField_(goods, 'saleStartAt')) {
var releaseInfo = null;
if (info.deliveryDate &&
deliveryEvidenceKind_(info.deliveryEvidence, info.deliveryDate) === 'release') {
releaseInfo = { saleStartAt: info.deliveryDate,
saleStartEvidence: info.deliveryEvidence };
} else if (!saleStartInfo.saleStartAt) {
releaseInfo = releaseDateFromText_(goods.infoSearchText || '');
}
if (releaseInfo && !fields.saleStartAt &&
!discriminatorMismatch_(goods.name, releaseInfo.saleStartEvidence) &&
!dateTooOldForGoods_(goods.name, releaseInfo.saleStartAt)) {
fields.saleStartAt = parseDate_(releaseInfo.saleStartAt);
fields.saleStartEvidence = releaseInfo.saleStartEvidence;
}
}
if (info.deliveryDate &&
deliveryEvidenceKind_(info.deliveryEvidence, info.deliveryDate) === 'arrival' &&
!discriminatorMismatch_(goods.name, info.deliveryEvidence) &&
!dateTooOldForGoods_(goods.name, info.deliveryDate)) {
fields.deliveryDate = parseDate_(info.deliveryDate);
fields.deliveryEvidence = info.deliveryEvidence;
fields.deliveryKind = 'arrival';
} else if (isValidDeliveryText_(info.deliveryEstimateText) &&
!isVagueDeliveryText_(info.deliveryEstimateText) &&
!discriminatorMismatch_(goods.name, info.deliveryEvidence) &&
deliveryEvidenceKind_(info.deliveryEvidence, info.deliveryEstimateText) === 'arrival' &&
!isManualField_(goods, 'deliveryEstimateText')) {
fields.deliveryEstimateText = String(info.deliveryEstimateText).trim();
fields.deliveryEvidence = info.deliveryEvidence;
fields.deliveryKind = 'arrival';
}
if (missing.indexOf('localDateTime') >= 0 && info.localDateTime &&
evidenceSupports_(info.localEvidence, info.localDateTime)) {
var localDateTime = parseDate_(info.localDateTime);
if (localDateTime) fields.localDateTime = localDateTime;
}
if (missing.indexOf('place') >= 0 && info.place &&
String(goods.infoSearchText || '').indexOf(String(info.place).trim()) >= 0) {
fields.place = String(info.place).trim();
}
if (info.sourceUrl && !isSnsUrl_(info.sourceUrl) && !goods.sourceUrl) {
fields.sourceUrl = info.sourceUrl;
}
var infoImageCandidate = { title: pageTitleMatch ? pageTitleMatch[1] : '',
pageUrl: info.sourceUrl || '', imageUrl: info.imageUrl || '' };
if (info.imageUrl && isImageMissing_(goods) &&
imageCandidateMatchesGoods_(goods, infoImageCandidate) &&
!(goods.imageCandidates && goods.imageCandidates.length)) {
patchGoodsState_(goods, {
imageCandidates: [infoImageCandidate],
imageStage: 'candidates-ready', imageNextAt: null
});
Logger.log('画像候補取得：' + goods.name + '（情報検索の出典から）');
}
Object.keys(fields).forEach(function (key) { if (!fields[key]) delete fields[key]; });
if (pageVerified) {
['saleStartAt', 'deliveryDate', 'deliveryEstimateText',
'localDateTime', 'place', 'sourceUrl'].forEach(function (key) {
if (fields[key]) verifiedFields.push(key);
});
}
var diffs = patchGoodsDiffs_(goods, fields, { verifiedFields: verifiedFields });
logGoodsDiffs_(goods.name, diffs, '検索結果から新しい情報がありません');
var stillNeeds = needsInfo_(goods);
var tried = (goods.productPageInfoTriedUrls || []).slice();
var page = getProductPage_(goods);
if (page && page.url && tried.indexOf(page.url) < 0) tried.push(page.url);
var doneFields = nextProductPageQueryFields_(goods,
productPageQueryIndex_(goods, 'image') + 1, 'image');
doneFields.productPageInfoTriedUrls = tried.slice(-20);
doneFields.infoStage = stillNeeds ? 'retry' : '';
doneFields.infoRoute = stillNeeds ? 2 : 0;
doneFields.infoAttemptAt = new Date();
doneFields.infoNextAt = stillNeeds ? minutesFromNow_(10) : null;
patchGoodsState_(goods, doneFields);
} catch (e) {
if (e && e.geminiWaitUntil) {
patchGoodsState_(goods, {
infoStage: 'search-ready', infoRoute: 3,
infoAttemptAt: new Date(), infoNextAt: e.geminiWaitUntil
});
Logger.log('情報検索抽出待ち：' + goods.name + '（検索結果を保持し、回復後に再開）');
return;
}
var infoNextAt = stageRetryAt_(60, e);
var retryFields = nextProductPageQueryFields_(goods,
productPageQueryIndex_(goods, 'image') + 1, 'image');
retryFields.infoStage = 'retry';
retryFields.infoRoute = 2;
retryFields.infoAttemptAt = new Date();
retryFields.infoNextAt = infoNextAt;
patchGoodsState_(goods, retryFields);
Logger.log('情報検索抽出失敗：' + goods.name +
'（情報は未完了のまま、次回は別の検索語。次回=' +
infoNextAt.toISOString() + '） ' + e);
}
}

function extractInfoFromSearch_(goods, searchText) {
var missing = missingInfoFields_(goods);
var prompt = [
'次の検索結果と商品ページ本文から、対象グッズの不足項目だけを抽出してください。',
'不足項目: ' + (missing.join(', ') || 'なし'),
'不足項目に無くても、販売開始・予約開始・受注開始が根拠文面と一緒に書かれていれば saleStartAt に入れる。対象商品と号・年・巻が違う商品の情報は入れない。',
'saleStartAt は販売開始・予約開始・受注開始・発売日の日時（発売日と販売開始は同じ扱い。受注・予約開始が別に分かる場合はそちらを優先）。deliveryDate/deliveryEstimateText には、お届け予定・到着予定・配達予定・配送日として具体的な届く日が書かれている場合だけ入れる。発送予定日だけは入れない。',
'localDateTime は現地の開催・入場・受け取り・交換の開始日時、place は会場・店舗などの場所。申込期限・販売開始を localDateTime に入れない。',
'saleStartEvidence、deliveryEvidence、localEvidence には、その日付が書かれた本文の一文をそのまま引用する。引用できない日付は入れない。',
'日付表記は日本の英数字表記だけ。中国語表記（周三など）は使わない。',
'price は対象商品そのものの円価格。送料・セット総額・別商品の価格は入れない。不明ならnull。',
'imageUrl は検索結果に明記された対象商品画像URLだけ。推測で作らない。NOW PRINTING・画像準備中・仮画像・店のマスコットの画像URLは入れない。',
'検索結果に書かれていない情報は推測しない。不明な項目は空文字またはnull。',
'合同誌・複数作品をまとめたものは work を「合同誌」、創作は「創作」。',
'曖昧な時期（上旬・中旬・下旬・月中・月末・年内・年月だけ）は記録しない。deliveryDate も deliveryEstimateText も空にする。具体的な日付が根拠文面と一緒に書かれている場合だけ入れる。月末日などへ変換しない。',
'対象グッズ: ' + (goods.name || ''),
'店名: ' + (goods.shop || ''),
'購入方法: ' + (goods.purchaseMethod === 'local' ? '現地' : '通販'),
'状態: ' + (goods.status || ''),
'検索結果:',
searchText || 'なし'
].join('\n');
var schema = {
type: 'OBJECT',
properties: {
work: { type: 'STRING' },
price: { type: 'INTEGER', nullable: true },
saleStartAt: { type: 'STRING', nullable: true },
saleStartEvidence: { type: 'STRING' },
deliveryDate: { type: 'STRING', nullable: true },
deliveryEstimateText: { type: 'STRING' },
deliveryEvidence: { type: 'STRING' },
localDateTime: { type: 'STRING', nullable: true },
localEvidence: { type: 'STRING' },
place: { type: 'STRING' },
sourceUrl: { type: 'STRING' },
imageUrl: { type: 'STRING' }
},
required: ['work', 'saleStartEvidence', 'deliveryEstimateText',
'deliveryEvidence', 'localEvidence', 'place', 'sourceUrl', 'imageUrl']
};
return geminiJson_(prompt, schema, 1024, 'info-search-extraction');
}

/* ---------- Web検索・リンク先 ---------- */

function decodeHtmlEntities_(text) {
return String(text || '')
.replace(/&amp;/g, '&')
.replace(/&quot;/g, '"')
.replace(/&#39;/g, "'")
.replace(/&lt;/g, '<')
.replace(/&gt;/g, '>');
}

function extractLinks_(html) {
var links = [];
var seen = {};
var re = /<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
var m;
while ((m = re.exec(html || '')) && links.length < 30) {
var url = decodeHtmlEntities_(m[1]);
var text = stripHtml_(m[2] || '');
if (!isFetchableUrl_(url) || isSnsUrl_(url) || seen[url]) continue;
if (/(unsubscribe|配信停止|退会|login|signin|password|privacy|terms|利用規約|プライバシー)/i.test(url + ' ' + text)) continue;
seen[url] = true;
links.push({ url: url, text: text});
}
return links;
}

/**
 * メール内リンク候補を1件読む。失敗したら page=null と
 * nextLinkIndex（次の候補の位置）を返し、呼び出し側が順に試す。
 */
function fetchOneLinkedPage_(message, linkIndex) {
var links = extractLinks_(message.getBody() || '').sort(function (a, b) {
return linkScore_(b) - linkScore_(a);
});
linkIndex = Number(linkIndex || 0);
if (linkIndex >= links.length) {
return { page: null, linkCount: links.length, nextLinkIndex: linkIndex };
}
var link = links[linkIndex];
var failure = { page: null, linkCount: links.length, nextLinkIndex: linkIndex + 1 };
if (isSlowFetchHost_(link.url)) return failure;
var response;
try {
response = UrlFetchApp.fetch(link.url, {
muteHttpExceptions: true, followRedirects: true,
headers: { 'User-Agent': 'Mozilla/5.0', 'Accept-Language': 'ja,en;q=0.8' }
});
} catch (e) {
Logger.log('リンク先取得できず：' + fetchHost_(link.url) + ' ' + e);
return failure;
}
if (!response || response.getResponseCode() < 200 ||
response.getResponseCode() >= 300) {
return failure;
}
var pageHtml = response.getContentText().slice(0, 300000);
var title = metaContent_(pageHtml, 'og:title') || tagText_(pageHtml, 'title') || link.text;
var images = extractPageImages_(pageHtml, link.url)
.map(function (img) { return img.imageUrl; });
return {
linkCount: links.length,
nextLinkIndex: linkIndex + 1,
page: {
url: link.url,
title: title || '',
text: relevantExcerpt_(pageHtml),
images: images.slice(0, 6)
}
};
}

function linkScore_(link) {
var s = link.url + ' ' + link.text;
var score = 0;
if (/(商品|詳細|注文|購入|予約|受注|当選|抽選|申込|支払|チケット|入場|リストバンド|交換|受取|会場|product|item|goods|detail|order|ticket)/i.test(s)) score += 3;
if (/(確認|こちら|ページ)/.test(s)) score += 1;
return score;
}

function metaContent_(html, property) {
var re = new RegExp('<meta[^>]+(?:property|name)=["\']' + property + '["\'][^>]+content=["\']([^"\']+)["\']', 'i');
var m = (html || '').match(re);
if (!m) {
re = new RegExp('<meta[^>]+content=["\']([^"\']+)["\'][^>]+(?:property|name)=["\']' + property + '["\']', 'i');
m = (html || '').match(re);
}
return m? decodeHtmlEntities_(m[1]): '';
}

function tagText_(html, tag) {
var m = (html || '').match(new RegExp('<' + tag + '[^>]*>([\\s\\S]*?)<\\/' + tag + '>', 'i'));
return m? stripHtml_(m[1]): '';
}

/** 手動実行でも、画像か情報のどちらか1工程だけ進める。 */
function enrichImportedGoods() {
MANUAL_GEMINI_RUN = true;
var startedAt = Date.now();
var lock = LockService.getScriptLock();
if (!lock.tryLock(1000)) { Logger.log('実行中です'); return;}
try {
var goodsList = loadWorkerGoods_();
if (!runImageStage_(goodsList) &&!runInfoStage_(goodsList)) {
Logger.log('今すぐ進められる補完工程はありません。');
}
} finally {
addRuntimeMs_(Date.now() - startedAt);
lock.releaseLock();
}
}

/* ---------- 実際の変更だけを記録する ---------- */

function goodsFieldDiffs_(before, fields) {
var labels = {
name: '商品名',
work: '作品名',
price: '価格',
imageUrl: '画像',
deliveryDate: '配送日',
deliveryEstimateText: '配送時期',
status: '状態',
shop: '店名',
orderNumber: '注文番号',
sourceUrl: '商品リンク',
saleStartAt: '販売開始',
purchaseDate: '購入日',
purchaseMethod: '購入方法',
localDateTime: '現地日時',
localEndDateTime: '現地終了日時',
place: '場所',
quantity: '数量'
};
var diffs = [];
Object.keys(labels).forEach(function (key) {
if (!(key in fields)) return;
var from = before? before[key]: '';
var to = fields[key];
if (to === '' || to === undefined) return;
if (to === null) {
if (from === '' || from === null || from === undefined) return;
diffs.push({ key: key, label: labels[key], from: from, to: null});
return;
}
var fromMs = from instanceof Date? from.getTime(): null;
var toMs = to instanceof Date? to.getTime(): null;
if (fromMs!== null || toMs!== null) {
if (fromMs === toMs) return;
} else if (String(from || '') === String(to || '')) {
return;
}
diffs.push({ key: key, label: labels[key], from: from, to: to});
});
return diffs;
}

function patchGoodsDiffs_(goods, fields, opts) {
// メール・検索補完の共通の書き込み口。手動項目はここで必ず外す。
fields = stripManualFields_(goods, fields);
// 既存の商品名・作品名・画像はどの自動経路から来ても書き換えない。
fields = guardExistingGoodsFields_(goods, fields, opts);
// goods-log75: 根拠の記録で支えられていない月末日の確定配送予定は、
// どの経路から来ても書かない。曖昧な時期の変換をここで止める。
var tz75 = prop_(CONFIG_KEYS.TIME_ZONE) || 'Asia/Tokyo';
var evidence75 = String(fields.deliveryEvidence || goods.deliveryEvidence || '');
if (fields.deliveryDate && monthEndDeliveryParts_(fields.deliveryDate, tz75) &&
!evidenceSupports_(evidence75, fields.deliveryDate instanceof Date ?
Utilities.formatDate(fields.deliveryDate, tz75, 'yyyy-MM-dd') :
fields.deliveryDate)) {
delete fields.deliveryDate;
if (fields.deliveryEstimateText === null) delete fields.deliveryEstimateText;
}
if (fields.deliveryEstimateText &&
monthEndDeliveryParts_(fields.deliveryEstimateText, tz75) &&
!evidenceSupports_(evidence75, fields.deliveryEstimateText)) {
delete fields.deliveryEstimateText;
if (fields.deliveryDate === null) delete fields.deliveryDate;
}
// goods-log80: 届く日（arrival）へ切り替わった後は、発売日（release）で
// 戻さない。発売日から届く日への切り替えは許可する。
var newDeliveryKind = fields.deliveryKind ||
(fields.deliveryDate ? deliveryEvidenceKind_(evidence75, fields.deliveryDate instanceof Date ?
Utilities.formatDate(fields.deliveryDate, tz75, 'yyyy-MM-dd') : fields.deliveryDate) :
(fields.deliveryEstimateText ? deliveryEvidenceKind_(evidence75, fields.deliveryEstimateText) : null));
if ((fields.deliveryDate || fields.deliveryEstimateText) && evidence75 && !newDeliveryKind) {
delete fields.deliveryDate; delete fields.deliveryEstimateText; delete fields.deliveryKind;
} else if (newDeliveryKind === 'release') {
// 発売日は販売開始へ。配送予定（届く日）には入れない。
var releaseDate = fields.deliveryDate ? parseDate_(fields.deliveryDate) :
parseDate_(fields.deliveryEstimateText);
if (releaseDate && !goods.saleStartAt && !fields.saleStartAt &&
!isManualField_(goods, 'saleStartAt') &&
saleStartEvidenceOk_(evidence75, releaseDate)) {
fields.saleStartAt = dateOnlyJst_(releaseDate);
fields.saleStartEvidence = evidence75;
}
delete fields.deliveryDate; delete fields.deliveryEstimateText; delete fields.deliveryKind;
} else if (newDeliveryKind) {
fields.deliveryKind = newDeliveryKind;
}
// 配送予定は到着根拠のある届く日だけ。根拠文面が無い・発売日・
// 発送予定日だけの値は、検索でもメールでも書かない（goods-log85）。
if ((fields.deliveryDate || fields.deliveryEstimateText) && !evidence75) {
delete fields.deliveryDate; delete fields.deliveryEstimateText;
delete fields.deliveryKind;
}
// goods-log79: 曖昧な配送時期はどの自動経路から来ても書かない。
if (fields.deliveryEstimateText &&
isVagueDeliveryText_(fields.deliveryEstimateText)) {
delete fields.deliveryEstimateText;
if (fields.deliveryDate === null) delete fields.deliveryDate;
}
var diffs = goodsFieldDiffs_(goods, fields);
if (!diffs.length) return diffs;
var patch = { updatedAt: new Date()};
diffs.forEach(function (diff) { patch[diff.key] = fields[diff.key];});
// 配送予定の根拠文面も一緒に保存する（月末日掃除の判定材料、goods-log75）。
if (fields.deliveryEvidence &&
('deliveryDate' in patch || 'deliveryEstimateText' in patch)) {
patch.deliveryEvidence = fields.deliveryEvidence;
}
if (fields.deliveryKind &&
('deliveryDate' in patch || 'deliveryEstimateText' in patch)) {
patch.deliveryKind = fields.deliveryKind;
}
if (fields.saleStartEvidence && 'saleStartAt' in patch) {
patch.saleStartEvidence = fields.saleStartEvidence;
}
firestorePatch_('goods/' + encodeURIComponent(goods.id), patch);
diffs.forEach(function (diff) { goods[diff.key] = fields[diff.key];});
if (patch.deliveryEvidence) goods.deliveryEvidence = patch.deliveryEvidence;
if (patch.deliveryKind) goods.deliveryKind = patch.deliveryKind;
if (patch.saleStartEvidence) goods.saleStartEvidence = patch.saleStartEvidence;
goods.updatedAt = patch.updatedAt;
return diffs;
}

function formatDiffValue_(diff) {
if (diff.to === null) return '未定';
if (diff.key === 'imageUrl' || diff.key === 'sourceUrl') return '';
if (diff.key === 'price') return Number(diff.to).toLocaleString('ja-JP') + '円';
if (diff.to instanceof Date) {
return Utilities.formatDate(diff.to,
prop_(CONFIG_KEYS.TIME_ZONE) || 'Asia/Tokyo', 'yyyy/MM/dd HH:mm');
}
if (diff.key === 'status') {
return {
planned: '予定', waiting: '配送待ち', purchased: '購入済', arrived: '到着済'
}[diff.to] || String(diff.to);
}
if (diff.key === 'purchaseMethod') {
return diff.to === 'local' ? '現地' : '通販';
}
return String(diff.to);
}

function logGoodsDiffs_(name, diffs, unchangedReason) {
if (!diffs.length) {
Logger.log('変更なし：' + name + (unchangedReason? '（' + unchangedReason + '）': ''));
return;
}
diffs.forEach(function (diff) {
var value = formatDiffValue_(diff);
var verb = diff.from? '変更': '追加';
Logger.log(diff.label + verb + '：' + name + (value? ' → ' + value: ''));
});
}

function stripHtml_(html) {
return html.replace(/<style[\s\S]*?<\/style>/gi, ' ')
.replace(/<script[\s\S]*?<\/script>/gi, ' ')
.replace(/<[^>]+>/g, ' ')
.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
.replace(/\s+/g, ' ').trim();
}

/* ============================== グッズ反映・重複判定 ============================== */


function isNewerMail_(existing, message) {
var existingAt = dateMs_(existing.lastMailAt || existing.sourceMailDate);
if (!existingAt) return true;
return message.getDate().getTime() >= existingAt;
}

/**
 * 最新メール優先の反映。
 * - 新しいメール: 購入日・配送時期・注文番号・状態などを最新値へ更新する
 *   （まとめ発送で注文番号や配送時期が変わる場合を含む）。
 * - 古い過去メール: 空欄を埋めるだけにし、新しい値を巻き戻さない。
 */
/** 入力側の商品名が既存グッズと同じ商品と言えるか。
 * 正式化（表記ゆれ・情報追加）は通すが、別作品・別号・別商品・
 * 総称文句は通さない。判別できる語の重なりが無い名前は当てない。 */
function goodsNameCompatible_(existing, candidateName) {
var cand = String(candidateName || '').trim();
if (!cand || isGenericGoodsName_(cand)) return false;
if (discriminatorMismatch_(existing.name, cand)) return false;
if (normalizeName_(existing.name) === normalizeName_(cand)) return true;
var hay = normalizeForMatch_(cand);
var work = normalizeForMatch_(existing.work || '');
if (work.length >= 3 && hay.indexOf(work) >= 0 &&
imageMatchScore_(existing, cand, '') >= 2) return true;
return imageMatchScore_(existing, cand, '') >= 4;
}

/** 作品名の入力が既存の商品名・作品名と矛盾しないか。 */
function goodsWorkCompatible_(existing, candidateWork, candidateName) {
var work = String(candidateWork || '').trim();
if (!work) return false;
if (work === '合同誌' || work === '創作') return true;
var hay = normalizeForMatch_(String(existing.name || '') + ' ' +
String(candidateName || ''));
if (hay.indexOf(normalizeForMatch_(work)) >= 0) return true;
return normalizeName_(existing.work || '') === normalizeName_(work);
}

function mergeLatestMailFields_(existing, fields, message, opts) {
opts = opts || {};
// 経路ごとの書き換え可否（goods-log85）:
// - 空欄補完はどのメールでも行う（古いメールでも新しい値を消さない）。
// - 既存値の更新は、店からの最新メールで対象が確実に特定できた
//   場合だけ、配送予定・購入日・注文番号・状態の前進に限る。
//   まとめ発送で注文番号・購入日・配送時期が変わる更新を通す。
// - 古いメール（lastMailAt より前）では既存値を巻き戻さない。
// - 手動項目は最後に必ず外す。
var newer = isNewerMail_(existing, message);
var canUpdate = newer && !!opts.certain;
var out = {};
var mailUpdateFields = [];
Object.keys(fields || {}).forEach(function (key) {
if (['lastMailId', 'lastMailAt', 'lastMailType', 'sourceMailId'].indexOf(key) >= 0) return;
if (key === 'status') {
if (statusRank_(fields.status) > statusRank_(existing.status)) {
out.status = fields.status;
}
return;
}
if (key === 'identifiers') { out.identifiers = fields.identifiers; return; }
// 空欄補完でも入力判定は同じ。別商品・総称・曖昧時期・発売日だけの
// 配送予定を、空欄だからといって入れない。
if (key === 'name' && fields.name &&
!goodsNameCompatible_(existing, fields.name)) return;
if (key === 'work' && fields.work &&
!goodsWorkCompatible_(existing, fields.work, fields.name)) return;
if (key === 'deliveryDate' || key === 'deliveryEstimateText') {
var fillEvidence = String(fields.deliveryEvidence || '');
var fillValue = fields[key];
if (!isEmptyGoodsValue_(key, fillValue)) {
if (key === 'deliveryEstimateText' && isVagueDeliveryText_(fillValue)) return;
var fillText = fillValue instanceof Date ?
Utilities.formatDate(fillValue,
prop_(CONFIG_KEYS.TIME_ZONE) || 'Asia/Tokyo', 'yyyy-MM-dd') : fillValue;
if (deliveryEvidenceKind_(fillEvidence, fillText) !== 'arrival') return;
}
}
if (isEmptyGoodsValue_(key, existing[key]) &&
!isEmptyGoodsValue_(key, fields[key])) {
out[key] = fields[key];
return;
}
if (!canUpdate || MAIL_UPDATE_FIELDS_.indexOf(key) < 0) return;
if (isManualField_(existing, key)) return;
// 購入日・注文番号・価格・店名等の更新は注文・発送・お届け
// メールだけ。予定・抽選などのメールで購入済みの記録を書き換えない。
if (['purchaseDate', 'orderNumber', 'price', 'quantity', 'shop',
'name', 'normalizedName', 'work'].indexOf(key) >= 0 &&
['order', 'shipping', 'delivery'].indexOf(opts.mailType || '') < 0) return;
// 名前の正式化は同じ商品と言える場合だけ。別作品・別号・総称は当てない。
if (key === 'name' && !goodsNameCompatible_(existing, fields.name)) return;
if (key === 'normalizedName' &&
!goodsNameCompatible_(existing, fields.name || existing.name)) return;
if (key === 'work' &&
!goodsWorkCompatible_(existing, fields.work, fields.name)) return;
// 配送予定は到着根拠のある具体日だけ。曖昧時期・発売日・
// 発送予定日だけでは既存の配送予定を書き換えない。
if (key === 'deliveryDate' || key === 'deliveryEstimateText') {
var evidence = String(fields.deliveryEvidence || '');
var value = fields[key];
if (isEmptyGoodsValue_(key, value)) return;
if (key === 'deliveryEstimateText' && isVagueDeliveryText_(value)) return;
var valueText = value instanceof Date ?
Utilities.formatDate(value, prop_(CONFIG_KEYS.TIME_ZONE) || 'Asia/Tokyo',
'yyyy-MM-dd') : value;
if (deliveryEvidenceKind_(evidence, valueText) !== 'arrival') return;
}
if (isEmptyGoodsValue_(key, fields[key])) return;
if (goodsValuesEqual_(existing[key], fields[key])) return;
out[key] = fields[key];
mailUpdateFields.push(key);
});
// 配送予定が確定日⇔表記へ切り替わったら、古い片方を消す。
if (mailUpdateFields.indexOf('deliveryDate') >= 0 &&
existing.deliveryEstimateText &&
!isManualField_(existing, 'deliveryEstimateText')) {
out.deliveryEstimateText = null;
mailUpdateFields.push('deliveryEstimateText');
}
if (mailUpdateFields.indexOf('deliveryEstimateText') >= 0 &&
existing.deliveryDate &&
!isManualField_(existing, 'deliveryDate')) {
out.deliveryDate = null;
mailUpdateFields.push('deliveryDate');
}
if (fields.saleStartEvidence && out.saleStartAt) {
out.saleStartEvidence = fields.saleStartEvidence;
}
if (fields.deliveryEvidence &&
(out.deliveryDate || out.deliveryEstimateText)) {
out.deliveryEvidence = fields.deliveryEvidence;
if (fields.deliveryKind) out.deliveryKind = fields.deliveryKind;
}
return {
fields: stripManualFields_(existing, out),
mailUpdateFields: mailUpdateFields.filter(function (key) {
return !isManualField_(existing, key);
})
};
}

function upsertGoodsFromMail_(item, extracted, message, options) {
options = options || {};
var name = String(item.name || '').trim();
var orderNumber = String(extracted.orderNumber || '').trim();
var sourceUrl = String(item.sourceUrl || '').trim();
var purchaseMethod = classifyPurchaseMethod_(item, extracted, '');
var status = statusFromMail_(extracted.mailType, purchaseMethod);
var fields = buildGoodsFields_(item, extracted, message, status);
var identifiers = (fields.identifiers || []).map(function (value) {
return { type: '識別子', value: value };
});
var candidates = findDuplicateCandidates_(name, orderNumber, sourceUrl, identifiers);
if (isGenericGoodsName_(name)) {
// 総称・手続き文句は実在の商品ではない。新規カードを作らず、
// 注文番号・商品URL・識別子で既存グッズが特定できればその更新に
// 回し、特定できなければ確認待ちにする。
handleGenericMailItem_(item, extracted, message, fields, candidates,
orderNumber, sourceUrl, identifiers);
return;
}
var decision = duplicateDecision_(candidates, {
name: name,
orderNumber: orderNumber,
sourceUrl: sourceUrl,
identifiers: identifiers,
shop: fields.shop || '',
price: fields.price,
localDateTime: fields.localDateTime || null,
mailType: extracted.mailType || '',
pastScan: !!options.pastScan
});
var exact = decision.exact;
var ambiguous = decision.ambiguous;

if (exact) {
var newerMail = isNewerMail_(exact, message);
if (options.pastScan && exact.status === 'arrived' && !newerMail) {
Logger.log('変更なし：' + exact.name + '（到着済みのため過去走査では更新しません）');
return;
}
// exact は正規化名一致＋注文番号・URL・識別子、または名前・店名・
// 価格の裏付けで特定できた場合だけ。まとめ発送で注文番号が変わる
// 場合は名前・店名・価格で特定し、新しい注文番号・購入日・配送予定
// を最新メールとして反映する。古いメールでは merge 側で止める。
var mergedMail = mergeLatestMailFields_(exact, fields, message, {
certain: true,
mailType: extracted.mailType || ''
});
fields = mergedMail.fields;
var diffs = patchGoodsDiffs_(exact, fields, {
mailUpdateFields: mergedMail.mailUpdateFields,
allowClear: ['deliveryDate', 'deliveryEstimateText']
});
// 識別子・正規化名は差分表示の対象外だが、次回の重複判定に使う。
var keyFields = {};
if (fields.identifiers && fields.identifiers.length &&
!isManualField_(exact, 'identifiers')) {
var mergedIds = mergeIdentifiers_([
(exact.identifiers || []).map(function (value) {
return { type: '識別子', value: value };
}),
fields.identifiers.map(function (value) {
return { type: '識別子', value: value };
})
]).map(function (id) { return id.value; });
if (mergedIds.join(',') !== (exact.identifiers || []).join(',')) {
keyFields.identifiers = mergedIds;
}
}
if (exact.normalizedName !== normalizeName_(exact.name)) {
keyFields.normalizedName = normalizeName_(exact.name);
}
if (Object.keys(keyFields).length) patchGoodsState_(exact, keyFields);
if (newerMail) {
patchGoodsState_(exact, {
lastMailId: message.getId(), lastMailAt: message.getDate(),
lastMailType: extracted.mailType || '', sourceMailId: message.getId()
});
}
if (isImageMissing_(exact) && fields.imageCandidates && fields.imageCandidates.length &&
!(exact.imageCandidates && exact.imageCandidates.length)) {
patchGoodsState_(exact, {
imageCandidates: fields.imageCandidates,
imageStage: 'candidates-ready',
imageNextAt: null
});
Logger.log('画像候補取得：' + exact.name + '（メール内画像' +
fields.imageCandidates.length + '件）');
}
logGoodsDiffs_(exact.name, diffs, newerMail ? '最新メールから新しい情報がありません' : '古いメールのため新しい値を巻き戻しません');
return;
}

if (ambiguous) {
// 曖昧な場合は勝手に統合も新規作成もしない。過去メールでも
// 同じ扱いにし、表記ゆれの重複カードを量産しない。
var pendingId = hashId_([message.getId(), normalizeName_(name), ambiguous.id].join('|'));
firestorePatch_('pendingConfirmations/' + pendingId, {
type: 'duplicate',
status: 'pending',
message: '同じ商品が登録されています',
existingGoodsId: ambiguous.id,
existingName: ambiguous.name || '',
candidate: fields,
mailId: message.getId(),
orderNumber: orderNumber,
createdAt: new Date(),
updatedAt: new Date()
});
Logger.log('確認待ち追加：' + name + '（同じ商品が登録されています）');
return;
}

if (options.pastScan && status === 'arrived') {
Logger.log('取り込みません：' + name + '（到着済み）');
return;
}
var goodsId = hashId_([orderNumber, sourceUrl, normalizeName_(name), message.getId()].join('|'));
fields.createdAt = new Date();
fields.updatedAt = new Date();
if (fields.imageCandidates && fields.imageCandidates.length && !fields.imageUrl) {
fields.imageStage = 'candidates-ready';
}
firestorePatch_('goods/' + goodsId, fields);
rememberDuplicateCandidate_(Object.assign({ id: goodsId }, fields));
Logger.log('グッズ追加：' + name);
if (fields.imageUrl) Logger.log('画像追加：' + name);
else if (fields.imageCandidates && fields.imageCandidates.length) {
Logger.log('画像候補取得：' + name + '（メール内画像' + fields.imageCandidates.length + '件）');
}
if (fields.work) Logger.log('作品名追加：' + name + ' → ' + fields.work);
if (fields.price !== undefined && fields.price !== null) {
Logger.log('価格追加：' + name + ' → ' + Number(fields.price).toLocaleString('ja-JP') + '円');
}
if (fields.purchaseMethod === 'local') {
Logger.log('購入方法追加：' + name + ' → 現地' +
(fields.place ? '（' + fields.place + '）' : ''));
}
if (fields.deliveryEstimateText) {
Logger.log('配送時期追加：' + name + ' → ' + fields.deliveryEstimateText);
} else if (fields.deliveryDate) {
Logger.log('配送日追加：' + name + ' → ' +
Utilities.formatDate(fields.deliveryDate,
prop_(CONFIG_KEYS.TIME_ZONE) || 'Asia/Tokyo', 'yyyy/MM/dd HH:mm'));
}
}


/** 総称・手続き文句のメール項目を、既存更新か確認待ちに回す。 */
function handleGenericMailItem_(item, extracted, message, fields,
candidates, orderNumber, sourceUrl, identifiers) {
var wantedIds = {};
(identifiers || []).forEach(function (id) {
wantedIds[String((id && id.value) || id || '').replace(/[\s-]/g, '')] = true;
});
var targets = (candidates || []).filter(function (goods) {
if (!goods || goods.deletedAt || isGenericGoodsName_(goods.name)) {
return false;
}
var sameOrder = !!(orderNumber && goods.orderNumber &&
String(goods.orderNumber).trim() === String(orderNumber).trim());
var sameUrl = !!(sourceUrl && goods.sourceUrl &&
normalizeUrlForMatch_(goods.sourceUrl) ===
normalizeUrlForMatch_(sourceUrl));
var sameId = goodsIdentifierValues_(goods).some(function (value) {
return wantedIds[value];
});
return sameOrder || sameUrl || sameId;
});
var updateFields = {};
Object.keys(fields).forEach(function (key) { updateFields[key] = fields[key]; });
// 総称側の名前・作品・価格・画像・購入方法で実商品を上書きしない。
['name', 'normalizedName', 'work', 'price', 'quantity', 'imageUrl',
'imageCandidates', 'sourceUrl', 'purchaseMethod', 'orderNumber',
'purchaseDate', 'shop', 'place', 'saleStartAt'].forEach(function (key) {
delete updateFields[key];
});
// 同じ注文の複数商品へ手続きメールを当てると、注文番号・購入日などが
// 別商品へ移る。対象が1件に特定できる場合だけ更新し、複数なら確認待ち。
if (targets.length === 1) {
targets.forEach(function (existing) {
// 総称メールは対象1件に特定できた場合だけここへ来る。商品名が
// メールに無いので、配送予定と状態の前進だけ更新し、購入日・
// 注文番号は updateFields から外してある。複数対象は確認待ち。
var mergedMail = mergeLatestMailFields_(existing,
Object.assign({}, updateFields), message, {
certain: true,
mailType: extracted.mailType || ''
});
var merged = mergedMail.fields;
var diffs = patchGoodsDiffs_(existing, merged, {
mailUpdateFields: mergedMail.mailUpdateFields,
allowClear: ['deliveryDate', 'deliveryEstimateText']
});
if (isNewerMail_(existing, message)) {
patchGoodsState_(existing, {
lastMailId: message.getId(), lastMailAt: message.getDate(),
lastMailType: extracted.mailType || '',
sourceMailId: message.getId()
});
}
logGoodsDiffs_(existing.name, diffs,
'手続きメールから新しい情報がありません');
Logger.log('既存グッズ更新：' + existing.name +
'（商品名が手続き文句のため新規作成せず、既存へ反映）');
});
return;
}
var pendingId = hashId_([message.getId(),
normalizeName_(item.name || ''), orderNumber].join('|'));
firestorePatch_('pendingConfirmations/' + pendingId, {
type: 'generic-name',
status: 'pending',
message: '商品名が特定できません',
candidate: fields,
mailId: message.getId(),
orderNumber: orderNumber,
createdAt: new Date(),
updatedAt: new Date()
});
Logger.log('確認待ち追加：' + (String(item.name || '').trim() || '商品名不明') +
'（商品名が手続き文句のため新規作成しません）');
}

function buildGoodsFields_(item, extracted, message, status) {
var purchaseMethod = classifyPurchaseMethod_(item, extracted, '');
var deliveryEvidence = item.deliveryEvidence || extracted.deliveryEvidence || '';
var deliveryDateRaw = item.deliveryDate || extracted.deliveryDate;
var deliveryDate = (deliveryDateRaw &&
deliveryEvidenceKind_(deliveryEvidence, deliveryDateRaw) === 'arrival')
? parseDate_(deliveryDateRaw) : null;
var identifiers = mergeIdentifiers_([
(item.identifiers || []).map(function (value) {
return { type: '識別子', value: value };
}),
extractProductIdentifiers_(
String(item.name || '') + ' ' + String(item.sourceUrl || ''))
]).map(function (id) { return id.value; });
var fields = {
name: String(item.name || '').trim(),
normalizedName: normalizeName_(item.name),
work: String(item.work || '').trim(),
purchaseMethod: purchaseMethod,
status: status,
shop: String(extracted.shop || '').trim(),
orderNumber: String(extracted.orderNumber || '').trim(),
sourceUrl: isSnsUrl_(item.sourceUrl) ? '' : String(item.sourceUrl || '').trim(),
imageUrl: String(item.imageUrl || '').trim(),
sourceMailId: message.getId(),
lastMailId: message.getId(),
lastMailAt: message.getDate(),
lastMailType: extracted.mailType || '',
place: String(item.place || extracted.place || '').trim(),
deliveryEstimateText: (function () {
var t = String(item.deliveryEstimateText || extracted.deliveryEstimateText || '').trim();
return isValidDeliveryText_(t) && !isVagueDeliveryText_(t) &&
deliveryEvidenceKind_(deliveryEvidence, t) === 'arrival' ? t : '';
})()
};
if (identifiers.length) fields.identifiers = identifiers;
if (item.price !== null && item.price !== undefined) fields.price = Number(item.price);
if (item.quantity) fields.quantity = Number(item.quantity);
if (item.imageCandidates && item.imageCandidates.length) fields.imageCandidates = item.imageCandidates;
var purchaseDate = parseDate_(extracted.purchaseDate) ||
(extracted.mailType === 'order' ? message.getDate() : null);
if (purchaseDate) fields.purchaseDate = purchaseDate;
if (purchaseMethod === 'local') {
var localDateTime = parseDate_(item.localDateTime || extracted.localDateTime);
// 購入日・メール日と同日の現地日時は、購入日を取り違えた疑いが強い。
// 現地の予定は開催・入場・受け取りの日であって購入日ではない。
if (localDateTime && purchaseDate &&
Math.abs(localDateTime.getTime() - purchaseDate.getTime()) < 86400000 &&
(extracted.mailType === 'order' || extracted.mailType === 'shipping')) {
localDateTime = null;
}
if (localDateTime) fields.localDateTime = localDateTime;
var localEndDateTime = parseDate_(item.localEndDateTime ||
extracted.localEndDateTime);
if (localEndDateTime) fields.localEndDateTime = localEndDateTime;
// 現地のものに配送時期を持ち込まない。
delete fields.deliveryEstimateText;
} else if (deliveryDate) {
fields.deliveryDate = deliveryDate;
fields.deliveryEstimateText = null; // 確定日が来たら古い表記を消す
fields.deliveryEvidence = deliveryEvidence;
fields.deliveryKind = deliveryEvidenceKind_(deliveryEvidence, deliveryDateRaw);
} else if (fields.deliveryEstimateText) {
fields.deliveryDate = null; // 最新メールが具体日付の表記へ変更したら古い確定日を消す
fields.deliveryEvidence = deliveryEvidence;
fields.deliveryKind = deliveryEvidenceKind_(deliveryEvidence, fields.deliveryEstimateText);
}
var saleStartAt = (item.saleStartAt &&
evidenceSupports_(item.saleStartEvidence, item.saleStartAt) &&
/(販売開始|予約開始|受注開始|販売期間|受注期間|予約期間|発売日|発売予定日|リリース日)/.test(
String(item.saleStartEvidence || ''))) ?
parseDate_(item.saleStartAt) : null;
if (saleStartAt && purchaseMethod !== 'local') {
fields.saleStartAt = saleStartAt;
fields.saleStartEvidence = item.saleStartEvidence;
}
if (status === 'arrived') fields.arrivedAt = message.getDate();
// 空文字は既存値を上書きしないよう落とす
Object.keys(fields).forEach(function (key) {
if (fields[key] === '') delete fields[key];
});
// 新規作成時はnullの配送欄を持たせない。既存更新時のクリア指示としてだけ使う。
if (!deliveryDate && !fields.deliveryEstimateText) delete fields.deliveryDate;
return fields;
}

function statusFromMail_(mailType, purchaseMethod) {
if (purchaseMethod === 'local') {
if (mailType === 'planned') return 'planned';
if (mailType === 'order' || mailType === 'shipping' ||
mailType === 'delivery') return 'purchased';
return 'planned';
}
if (mailType === 'delivery') return 'arrived';
if (mailType === 'planned') return 'planned';
return 'waiting'; // order / shipping はどちらも配送待ち
}

function statusFromMailType_(mailType) {
return statusFromMail_(mailType, 'online');
}

function statusRank_(status) {
return { planned: 0, waiting: 1, purchased: 2, arrived: 3 }[status] || 0;
}

var DUPLICATE_GOODS_CACHE_ = null;

function rememberDuplicateCandidate_(goods) {
if (DUPLICATE_GOODS_CACHE_ && goods && goods.id &&
!DUPLICATE_GOODS_CACHE_.some(function (g) { return g.id === goods.id; })) {
DUPLICATE_GOODS_CACHE_.push(goods);
}
}

/**
 * 重複候補の取得。注文番号・商品ページURL・識別子・正規化名の
 * 強いキーで引き、表記ゆれ（旧グッズに正規化名が無い場合）に
 * 備えて全グッズの正規化名・店名とも照合する。1回の実行内では
 * 一覧を保持し、同じメールの複数商品で読み直さない。
 */
function findDuplicateCandidates_(name, orderNumber, sourceUrl, identifiers) {
var byId = {};
function addAll(list) {
(list || []).forEach(function (goods) { if (goods.id) byId[goods.id] = goods; });
}
if (orderNumber) addAll(firestoreQueryEquals_('goods', 'orderNumber', orderNumber));
if (sourceUrl) addAll(firestoreQueryEquals_('goods', 'sourceUrl', sourceUrl));
addAll(firestoreQueryEquals_('goods', 'normalizedName', normalizeName_(name)));
addAll(firestoreQueryEquals_('goods', 'name', name));
if (!DUPLICATE_GOODS_CACHE_) DUPLICATE_GOODS_CACHE_ = firestoreList_('goods');
var wantedIds = {};
(identifiers || []).forEach(function (id) {
wantedIds[String((id && id.value) || id || '').replace(/[\s-]/g, '')] = true;
});
DUPLICATE_GOODS_CACHE_.forEach(function (goods) {
if (!goods.id || byId[goods.id]) return;
var sameName = normalizeName_(goods.name) === normalizeName_(name);
var sameUrl = sourceUrl && goods.sourceUrl &&
normalizeUrlForMatch_(goods.sourceUrl) === normalizeUrlForMatch_(sourceUrl);
var goodsIds = goodsIdentifierValues_(goods);
var sameIdentifier = goodsIds.some(function (value) { return wantedIds[value]; });
if (sameName || sameUrl || sameIdentifier) byId[goods.id] = goods;
});
return Object.keys(byId).map(function (id) { return byId[id]; });
}

function goodsIdentifierValues_(goods) {
return mergeIdentifiers_([
(goods.identifiers || []).map(function (value) {
return { type: '識別子', value: value };
}),
((getProductPage_(goods) || {}).identifiers || []),
identifiersFromGoods_(goods)
]).map(function (id) { return id.value; });
}

/**
 * 重複判定。注文番号・商品ページURL・識別子を優先し、名前は補助。
 * 強いキー単独（同じ注文の別商品、同じ商品の買い直し等）は
 * 確定にせず、名前・店名などの裏付けと組み合わせて確定する。
 * 同じ店・同じ商品の未到着分は、まとめ発送で注文番号が変わっても
 * 統合する（過去メールでも同じ）。裏付けの足りない一致は
 * 曖昧として確認待ちに回し、新規作成しない。
 */
function duplicateDecision_(candidates, ctx) {
var scored = [];
(candidates || []).forEach(function (goods) {
if (!goods || goods.deletedAt) return;
if (discriminatorMismatch_(ctx.name, goods.name)) return;
var sameName = normalizeName_(goods.name) === normalizeName_(ctx.name);
var sameOrder = !!(ctx.orderNumber && goods.orderNumber &&
String(goods.orderNumber).trim() === String(ctx.orderNumber).trim());
var sameUrl = !!(ctx.sourceUrl && goods.sourceUrl &&
normalizeUrlForMatch_(goods.sourceUrl) ===
normalizeUrlForMatch_(ctx.sourceUrl));
var wantedIds = {};
(ctx.identifiers || []).forEach(function (id) {
wantedIds[String((id && id.value) || id || '').replace(/[\s-]/g, '')] = true;
});
var sameIdentifier = goodsIdentifierValues_(goods).some(function (value) {
return wantedIds[value];
});
var sameShop = !!(ctx.shop && goods.shop &&
normalizeName_(goods.shop) === normalizeName_(ctx.shop));
var samePrice = ctx.price !== null && ctx.price !== undefined &&
goods.price !== null && goods.price !== undefined &&
goods.price !== '' && Number(goods.price) === Number(ctx.price);
var sameLocalDate = !!(ctx.localDateTime && goods.localDateTime &&
dateMs_(ctx.localDateTime) === dateMs_(goods.localDateTime));
var notArrived = goods.status !== 'arrived';
var exact = false;
var score = 0;
if (sameOrder) score += 8;
if (sameUrl) score += 6;
if (sameIdentifier) score += 6;
if (sameName) score += 3;
if (sameShop) score += 2;
// 既存へ当てるのは正規化名が一致する場合だけ。注文番号・URL・
// 識別子だけの一致は同じ注文の別商品であり得るため確定にしない。
if (sameName && (sameOrder || sameUrl || sameIdentifier)) exact = true;
else if (sameName && sameShop && samePrice && notArrived &&
ctx.mailType !== 'planned') exact = true;
else if (sameName && sameShop && sameLocalDate) exact = true;
else if (ctx.pastScan && sameName && sameShop &&
(samePrice || !notArrived)) exact = true; // 過去分の履歴
// 到着済みの買い直しは、同じ注文でない限り統合せず確認待ちにする。
if (exact && !notArrived && !ctx.pastScan && !sameOrder &&
ctx.mailType !== 'delivery') exact = false;
var ambiguous = !exact && sameName;
if (exact || ambiguous) {
scored.push({ goods: goods, exact: exact, score: score });
}
});
scored.sort(function (a, b) { return b.score - a.score; });
var exacts = scored.filter(function (entry) { return entry.exact; });
if (exacts.length === 1) return { exact: exacts[0].goods, ambiguous: null };
if (exacts.length > 1 && exacts[0].score > exacts[1].score) {
return { exact: exacts[0].goods, ambiguous: null };
}
if (exacts.length > 1) return { exact: null, ambiguous: exacts[0].goods };
var ambiguousList = scored.filter(function (entry) { return !entry.exact; });
return {
exact: null,
ambiguous: ambiguousList.length ? ambiguousList[0].goods : null
};
}

/**
 * 名前・店名の表記ゆれ正規化。全角半角・大小・カタカナ/ひらがな・
 * 小書き・長音・記号・空白の違いを吸収する（重複判定の補助キー）。
 */
function normalizeName_(name) {
var text = String(name || '');
try { text = text.normalize('NFKC'); } catch (e) {}
text = text.toLowerCase()
.replace(/[ァ-ヶ]/g, function (ch) {
return String.fromCharCode(ch.charCodeAt(0) - 0x60);
})
.replace(/ゎ/g, 'わ').replace(/ゕ/g, 'か').replace(/ゖ/g, 'け')
.replace(/ぁ/g, 'あ').replace(/ぃ/g, 'い').replace(/ぅ/g, 'う')
.replace(/ぇ/g, 'え').replace(/ぉ/g, 'お')
.replace(/っ/g, 'つ').replace(/ゃ/g, 'や').replace(/ゅ/g, 'ゆ')
.replace(/ょ/g, 'よ')
.replace(/ー/g, '')
.replace(/[\s　・:：!！?？「」『』【】\[\]()（）\-_~〜.,、。/\\|｜'"’‘“”&＆+＋*＊#＃@＠]/g, '');
return text;
}

/** 商品ページURLの比較用正規化（追跡パラメータ・末尾スラッシュ等）。 */
function normalizeUrlForMatch_(url) {
var text = String(url || '').trim();
if (!text) return '';
text = text.replace(/^https?:\/\//i, '').replace(/^www\./i, '');
var hashIndex = text.indexOf('#');
if (hashIndex >= 0) text = text.slice(0, hashIndex);
var queryIndex = text.indexOf('?');
if (queryIndex >= 0) {
var base = text.slice(0, queryIndex);
var params = text.slice(queryIndex + 1).split('&').filter(function (param) {
return param && !/^(utm_|gclid|fbclid|yclid|msclkid|ref|referrer|source|campaign)/i
.test(param);
}).sort();
text = base.replace(/\/+$/, '') + (params.length ? '?' + params.join('&') : '');
}
return text.replace(/\/+$/, '').toLowerCase();
}

/* ============================== 通知 ============================== */

/**
* settings/app の形:
* {
* notificationsEnabled: true,
* notificationLead: {
* saleStart: { years:0, months:0, days:0, hours:1, minutes:0},
* delivery: { days:1, hours:0, minutes:0}, // 前日同時刻などはフロントで換算
* local: { days:1, hours:0, minutes:0}
*}
*}
* リードタイムは「イベント時刻の何前か」。年/月/日/時/分まで指定できる。
*/
function getNotificationSettings_() {
var doc = firestoreGet_('settings/app') || {};
var lead = doc.notificationLead || {};
return {
enabled: doc.notificationsEnabled!== false,
saleStart: normalizeLead_(lead.saleStart, { hours: 1}),
delivery: normalizeLead_(lead.delivery, { days: 1}),
local: normalizeLead_(lead.local, { days: 1})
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

function subtractLead_(date, lead) {
var d = new Date(date.getTime());
d.setFullYear(d.getFullYear() - lead.years);
d.setMonth(d.getMonth() - lead.months);
d.setDate(d.getDate() - lead.days);
d.setHours(d.getHours() - lead.hours);
d.setMinutes(d.getMinutes() - lead.minutes);
return d;
}

function sendDueNotifications_(startedAt) {
var settings = getNotificationSettings_();
if (!settings.enabled) return false;
var now = new Date();
var targets = [
{ type: 'saleStart', field: 'saleStartAt', lead: settings.saleStart,
title: '販売開始', statuses: ['planned']},
{ type: 'delivery', field: 'deliveryDate', lead: settings.delivery,
title: '配送予定', statuses: ['waiting']},
{ type: 'local', field: 'localDateTime', lead: settings.local,
title: '現地の予定', statuses: ['planned', 'purchased']}
];

for (var ti = 0; ti < targets.length; ti++) {
var target = targets[ti];
var upper = addLead_(now, target.lead);
// グッズごとのリマインド（最大1週間前）でも拾えるよう、販売開始・現地は検索範囲を広げる
if (target.type !== 'delivery') {
var weekAhead = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
if (weekAhead > upper) upper = weekAhead;
}
var lower = new Date(now.getTime() - 24 * 60 * 60 * 1000);
var goodsList = firestoreQueryRange_('goods', target.field, lower, upper);
for (var gi = 0; gi < goodsList.length; gi++) {
var goods = goodsList[gi];
if (goods.deletedAt) continue;
if (target.statuses.indexOf(goods.status) === -1) continue;
var eventAt = goods[target.field];
if (!(eventAt instanceof Date)) continue;
var lead = target.lead;
if (target.type !== 'delivery' && goods.reminderMinutes !== undefined && goods.reminderMinutes !== null) {
if (Number(goods.reminderMinutes) < 0) continue; // リマインドなし
lead = { years: 0, months: 0, days: 0, hours: 0, minutes: Number(goods.reminderMinutes) };
}
if (subtractLead_(eventAt, lead) > now) continue;
var sentMap = goods.notificationSent || {};
if (sentMap[target.type]) continue;
var retryMap = goods.notificationRetryAt || {};
if (retryMap[target.type] && new Date(retryMap[target.type]).getTime() > Date.now()) continue;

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

function addLead_(date, lead) {
var d = new Date(date.getTime());
d.setFullYear(d.getFullYear() + lead.years);
d.setMonth(d.getMonth() + lead.months);
d.setDate(d.getDate() + lead.days);
d.setHours(d.getHours() + lead.hours);
d.setMinutes(d.getMinutes() + lead.minutes);
return d;
}

function getSmartphoneDevices_() {
return firestoreList_('devices').filter(function (device) {
return device.fcmToken && device.platform === 'smartphone' &&
device.notificationsEnabled!== false;
});
}

function sendFcm_(device, title, body, goodsId) {
var url = 'https://fcm.googleapis.com/v1/projects/' +
encodeURIComponent(prop_(CONFIG_KEYS.FIREBASE_PROJECT_ID)) + '/messages:send';
var response = UrlFetchApp.fetch(url, {
method: 'post',
contentType: 'application/json',
headers: { Authorization: 'Bearer ' + getGoogleAccessToken_()},
payload: JSON.stringify({
message: {
token: device.fcmToken,
notification: { title: title, body: body},
data: { goodsId: String(goodsId || ''), type: 'goods-log'},
webpush: { notification: { title: title, body: body}}
}
}),
muteHttpExceptions: true
});
var code = response.getResponseCode();
if (code >= 200 && code < 300) return true;
var text = response.getContentText();
Logger.log('FCM送信失敗 device=' + device.id + ' code=' + code + ' ' + text.slice(0, 300));
if (text.indexOf('UNREGISTERED')!== -1 || text.indexOf('registration-token-not-registered')!== -1) {
// 無効なトークンは止めて、次回から送らない
firestorePatch_('devices/' + encodeURIComponent(device.id), {
notificationsEnabled: false, updatedAt: new Date()
});
}
return false;
}

function formatDateTime_(date) {
return Utilities.formatDate(date, prop_(CONFIG_KEYS.TIME_ZONE) || 'Asia/Tokyo', 'M月d日 HH:mm');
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
var response = UrlFetchApp.fetch(url, options);
var code = response.getResponseCode();
var text = response.getContentText();
if (code === 404) return null;
if (code < 200 || code >= 300) {
throw new Error('Firestore ' + code + ': ' + text.slice(0, 300));
}
return text? JSON.parse(text): null;
}

function firestoreGet_(path) {
var doc = firestoreFetch_(firestoreBase_() + '/' + path, { method: 'get'});
return doc? decodeDocument_(doc): null;
}

function firestoreList_(collection) {
var documents = [];
var pageToken = '';
do {
var url = firestoreBase_() + '/' + collection + '?pageSize=300' +
(pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : '');
var result = firestoreFetch_(url, { method: 'get'});
if (!result) break;
documents = documents.concat(result.documents || []);
pageToken = result.nextPageToken || '';
} while (pageToken);
return documents.map(decodeDocument_);
}

function firestoreDelete_(path) {
return firestoreFetch_(firestoreBase_() + '/' + path, { method: 'delete'});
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
payload: JSON.stringify({ fields: encodeFields_(nested)})
});
}

function firestoreQueryEquals_(collection, field, value) {
return firestoreRunQuery_(collection, {
fieldFilter: {
field: { fieldPath: field},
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
{ fieldFilter: { field: { fieldPath: field}, op: 'GREATER_THAN_OR_EQUAL', value: encodeValue_(lower)}},
{ fieldFilter: { field: { fieldPath: field}, op: 'LESS_THAN_OR_EQUAL', value: encodeValue_(upper)}}
]
}
});
}

function firestoreRunQuery_(collection, where) {
var parent = firestoreBase_();
var result = firestoreFetch_(parent + ':runQuery', {
method: 'post',
contentType: 'application/json',
payload: JSON.stringify({
structuredQuery: {
from: [{ collectionId: collection}],
where: where,
limit: 100
}
})
});
if (!result) return [];
return result.filter(function (row) { return row.document;})
.map(function (row) { return decodeDocument_(row.document);});
}

function decodeDocument_(doc) {
var out = decodeFields_(doc.fields || {});
var name = doc.name || '';
out.id = name.split('/').pop();
return out;
}

function decodeFields_(fields) {
var out = {};
Object.keys(fields).forEach(function (key) { out[key] = decodeValue_(fields[key]);});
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
if ('arrayValue' in value) {
return (value.arrayValue.values || []).map(decodeValue_);
}
return null;
}

function encodeFields_(fields) {
var out = {};
Object.keys(fields).forEach(function (key) { out[key] = encodeValue_(fields[key]);});
return out;
}

function encodeValue_(value) {
if (value === null || value === undefined) return { nullValue: null};
if (value instanceof Date) return { timestampValue: value.toISOString()};
if (typeof value === 'boolean') return { booleanValue: value};
if (typeof value === 'number') {
return Number.isInteger(value)
? { integerValue: String(value)}
: { doubleValue: value};
}
if (Array.isArray(value)) {
return { arrayValue: { values: value.map(encodeValue_)}};
}
if (typeof value === 'object') {
return { mapValue: { fields: encodeFields_(value)}};
}
return { stringValue: String(value)};
}

/* ============================== 認証（サービスアカウントJWT） ============================== */

function getGoogleAccessToken_() {
var cache = CacheService.getScriptCache();
var cached = cache.get('googleAccessToken');
if (cached) return cached;

var now = Math.floor(Date.now() / 1000);
var header = { alg: 'RS256', typ: 'JWT'};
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
var unsigned = base64Url_(JSON.stringify(header)) + '.' + base64Url_(JSON.stringify(claim));
var privateKey = prop_(CONFIG_KEYS.SERVICE_ACCOUNT_PRIVATE_KEY).replace(/\\n/g, '\n');
var signature = Utilities.computeRsaSha256Signature(unsigned, privateKey);
var jwt = unsigned + '.' + Utilities.base64EncodeWebSafe(signature).replace(/=+$/, '');

var response = UrlFetchApp.fetch('https://oauth2.googleapis.com/token', {
method: 'post',
payload: {
grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
assertion: jwt
},
muteHttpExceptions: true
});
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

/* ============================== 小物 ============================== */

function parseDate_(value) {
if (!value) return null;
var date = new Date(value);
return isNaN(date.getTime())? null: date;
}

function hashId_(text) {
var digest = Utilities.computeDigest(
Utilities.DigestAlgorithm.SHA_256, text, Utilities.Charset.UTF_8);
return digest.map(function (byte) {
var hex = (byte < 0? byte + 256: byte).toString(16);
return hex.length === 1? '0' + hex: hex;
}).join('').slice(0, 32);
}

function runtimeMsToday_() {
var props = PropertiesService.getScriptProperties();
var today = Utilities.formatDate(new Date(),
prop_(CONFIG_KEYS.TIME_ZONE) || 'Asia/Tokyo', 'yyyy-MM-dd');
if (props.getProperty(CONFIG_KEYS.RUNTIME_DATE)!== today) return 0;
return Number(props.getProperty(CONFIG_KEYS.RUNTIME_MS_TODAY) || 0);
}

function addRuntimeMs_(ms) {
var props = PropertiesService.getScriptProperties();
var today = Utilities.formatDate(new Date(),
prop_(CONFIG_KEYS.TIME_ZONE) || 'Asia/Tokyo', 'yyyy-MM-dd');
var total = (props.getProperty(CONFIG_KEYS.RUNTIME_DATE) === today)
? Number(props.getProperty(CONFIG_KEYS.RUNTIME_MS_TODAY) || 0) + ms
: ms;
props.setProperty(CONFIG_KEYS.RUNTIME_DATE, today);
props.setProperty(CONFIG_KEYS.RUNTIME_MS_TODAY, String(total));
}
