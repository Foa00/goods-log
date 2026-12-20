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
var MAX_RUNTIME_MS_PER_RUN = 50 * 1000; // 1回で長居しない
var DAILY_RUNTIME_SOFT_LIMIT_MS = 75 * 60 * 1000; // 90分枠の手前で間引く
var DEFAULT_WORKER_MODEL = 'gemini-3.5-flash-lite';
var WORKER_GEMINI_DAILY_LIMIT = 144;
var WORKER_GEMINI_INTERVAL_MS = 10 * 60 * 1000;
var MIN_IMAGE_MAX_DIMENSION = 300;
var MIN_IMAGE_MIN_DIMENSION = 180;
var MANUAL_GEMINI_RUN = false;
var GEMINI_MODEL_CHECK_MS = 24 * 60 * 60 * 1000;
var GEMINI_KNOWN_SUCCESSORS = { 'gemini-4-hydrogen': 'gemini-helium' };
var GEMINI_MODEL_RESOLUTION_ = null;
var MAIL_SEARCH_TERMS = [
'注文', 'ご注文', '発送', '配送', '配達', 'お届け', '到着',
'order', 'shipped', 'shipping', 'delivery', 'delivered'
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

// その日の実行時間が75分を超えたら、15分に1回だけ動くよう間引く。
if (runtimeMsToday_() > DAILY_RUNTIME_SOFT_LIMIT_MS &&
new Date().getMinutes() % 15 !== 0) {
return;
}

// 時刻が決まっている通知だけを優先する。
if (sendDueNotifications_(startedAt)) return;

// メール → 画像 → 情報 → 過去メールを公平に回す。新着・再試行メールが
// Gemini枠を占有して、画像・情報補完へ順番が回らない状態を防ぐ。
runNextRotationStage_();
} catch (e) {
Logger.log('runGoodsLogWorker error: ' + (e && e.stack ? e.stack : e));
} finally {
addRuntimeMs_(Date.now() - startedAt);
lock.releaseLock();
}
}

function runNextRotationStage_() {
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
// goods-log27: トリガーは毎回 :28 ごろに始まり、前回Gemini呼び出しは
// その数秒〜十数秒後だったため、10分間隔が切れる直前にこの判定へ入り、
// 候補が揃っていても「Gemini待ち」扱いになって、直後に切れた枠を
// 過去メール抽出が毎回使っていた（01:00情報候補取得→01:05過去メール、
// 01:10画像候補取得→01:15過去メールで確認）。間隔が90秒以内に切れる
// 場合は、候補が揃った工程のためにその分だけ待ってから判定・抽出する。
var readyModel = workerModel_();
var intervalWaitMs = geminiIntervalWaitMs_(readyModel);
if (geminiAvailable_(readyModel) || intervalWaitMs > 0) {
goodsList = loadWorkerGoods_();
var imageReady = goodsList.some(function (g) {
return isImageMissing_(g) && String(g.name || '').trim() &&
isDue_(g.imageNextAt) && g.imageCandidates && g.imageCandidates.length;
});
var infoReady = goodsList.some(function (g) {
return needsInfo_(g) && String(g.name || '').trim() && isDue_(g.infoNextAt) &&
(g.infoStage === 'link-ready' || g.infoStage === 'search-ready');
});
if (imageReady || infoReady) {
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
}

for (var offset = 0; offset < categories.length; offset++) {
var index = (start + offset) % categories.length;
var category = categories[index];
var didStage = false;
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

// 429休止・1日上限ではなく、10分間隔だけが理由で待っている場合に、
// 間隔が切れるまでの残り時間を返す。90秒より先なら待たずに0を返す。
function geminiIntervalWaitMs_(model) {
if (MANUAL_GEMINI_RUN) return 0;
if (geminiPausedUntil_(model, false)) return 0;
if (geminiUsageToday_(model) >= WORKER_GEMINI_DAILY_LIMIT) return 0;
var props = PropertiesService.getScriptProperties();
var last = Number(props.getProperty(
geminiPropertyPrefix_(model) + '_LAST_AT') || 0);
if (!last) return 0;
var remaining = last + WORKER_GEMINI_INTERVAL_MS - Date.now();
return remaining > 0 && remaining <= 90 * 1000 ? remaining : 0;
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
if (!MANUAL_GEMINI_RUN && last && Date.now() - last < WORKER_GEMINI_INTERVAL_MS) {
throw geminiWaitError_(model, new Date(last + WORKER_GEMINI_INTERVAL_MS), '10分間隔');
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
// 指定がなければ10分。連続429では20分、40分、最大60分まで伸ばす。
var streak = Number(props.getProperty(streakKey) || 0) + 1;
props.setProperty(streakKey, String(streak));
var backoffMs = Math.min(60 * 60 * 1000,
10 * 60 * 1000 * Math.pow(2, streak - 1));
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
if (searchStage && !daily) {
// 検索連携の失敗を通常工程の10分間隔に数えない。
// 次のworkerは5分後なので、通常呼び出し同士の間隔は保たれる。
props.deleteProperty(prefix + '_LAST_AT');
}
Logger.log('Gemini 429のため休止 model=' + model +
' stage=' + (stage || 'unknown') + ' next=' + until.toISOString() +
' details=' + JSON.stringify(gemini429Details_(text)) +
'（未完了項目は捨てず、回復後に再開します）');
return until;
}

/**
 * 日常裏処理のGemini呼び出しをここへ集約する。
 * 呼び出し前に日次回数と10分間隔を記録し、429ではモデル単位で休止する。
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

function searchWebDeterministic_(query) {
var encoded = encodeURIComponent(query);
var engines = [
{ name: 'Bing', url: 'https://www.bing.com/search?q=' + encoded + '&setlang=ja&cc=JP' },
{ name: 'Yahoo! JAPAN', url: 'https://search.yahoo.co.jp/search?p=' + encoded },
{ name: 'DuckDuckGo Lite', url: 'https://lite.duckduckgo.com/lite/?q=' + encoded }
];
var best = { route: '', results: [] };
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
if (results.length > best.results.length) {
best = { route: engines[i].name, results: results };
}
if (results.length >= 3) return best;
} catch (e) {
Logger.log('Web検索取得できず：' + engines[i].name + ' ' + e);
}
}
return best;
}

/**
 * 出典URLを取得する工程。Gemini不要の検索を先に試し、
 * 候補が取れない場合だけGoogle検索連携へ回す。
 */
function searchWeb_(query, stage) {
var deterministic = searchWebDeterministic_(query);
if (deterministic.results.length) {
Logger.log('Web検索候補取得：' + deterministic.results.length + '件（' +
deterministic.route + '、検索語「' + query + '」）');
return deterministic.results;
}
Logger.log('Web検索候補なし。Google検索連携で試します（検索語「' + query + '」）');
var prompt = [
'Google検索を使って、次の検索語で日本の商品ページ・公式ページ・販売ページを探してください。',
'検索語: ' + query,
'対象商品そのもの、またはその商品が載っているページを優先してください。',
'回答では候補ページ名とURLを挙げてください。推測でURLを作らないでください。'
].join('\n');
var json = geminiGenerate_({
contents: [{ parts: [{ text: prompt }] }],
tools: [{ google_search: {} }],
generationConfig: { temperature: 0, maxOutputTokens: 2048 }
}, { stage: stage || 'google-search' });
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
Logger.log('Google検索候補取得：' + results.length + '件（検索語「' + query + '」）');
return results;
}

/** 手動確認用。1工程だけ進め、大量処理はしない。 */
function testOneGoodsLogStage() {
if (PropertiesService.getScriptProperties().getProperty(CONFIG_KEYS.RESET_IN_PROGRESS)) {
Logger.log('リセット未完了のため実行しません。resetImportedGoodsAndReimport() を再実行してください。');
return;
}
MANUAL_GEMINI_RUN = true;
var startedAt = Date.now();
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

function extractMailWithGemini_(message, options) {
options = options || {};
var t0 = Date.now();
var html = message.getBody() || '';
var body = message.getPlainBody() || stripHtml_(html);
body = body.slice(0, options.bodyLimit || 8000);
var imageCandidates = (options.imageCandidates || extractImageCandidates_(html)).slice(0, 10);
var linkedPages = options.linkedPages || [];
Logger.log('メール抽出開始 mailId=' + message.getId() + ' リンク先情報 ' + linkedPages.length + '件');
linkedPages.forEach(function (page) { (page.images || []).forEach(function (u) { if (imageCandidates.indexOf(u) < 0) imageCandidates.push(u); }); });
var prompt = [
'次のメールが、グッズの注文・発送・到着に関するものか判定し、内容をJSONで抽出してください。',
'ルール:',
'- メールに書かれていない情報は推測しない。不明な項目は空文字またはnullにする。',
'- 配送時期が「2027年2月上旬」のように曖昧な場合は deliveryDate をnullにし、deliveryEstimateText にその表記を入れる。勝手に日付を作らない。',
'- 日付が確定している場合だけ deliveryDate / purchaseDate / saleStartAt にISO8601形式で入れる。',
'- price は円の整数。分からなければnull。送料は含めない。',
'- 商品が複数あれば items に分ける。',
'- mailType は planned（当選・申込・支払い待ち・これから購入や交換）/ order（注文確認）/ shipping（発送）/ delivery（配達完了・到着）/ other のいずれか。',
'- name には判別に必要な情報を含める。日程、券種（午前入場・アーリー入場など）、キャラクター、版、サイズ、色などがメールやリンク先にあれば省略しない。イベント名だけの名前は禁止。チケットなら「○日目 午前入場リストバンド」のように券種まで名前に含める。',
'- リンク先情報がある場合は、商品名・作品名・画像・配送時期の補完に使う。メールと食い違う場合はメールを優先する。',
'- work は商品名や本文に作品名・シリーズ名が明記されている場合だけ入れる。合同誌・複数作品をまとめたものは work を「合同誌」、創作は「創作」とする。',
'- 発送予定・お届け予定・発売日など配送時期の手がかりがあれば deliveryEstimateText に表記のまま入れる。確定日でなければ deliveryDate はnull。',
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
purchaseDate: { type: 'STRING', nullable: true},
deliveryDate: { type: 'STRING', nullable: true},
deliveryEstimateText: { type: 'STRING'},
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
saleStartAt: { type: 'STRING', nullable: true},
deliveryDate: { type: 'STRING', nullable: true},
deliveryEstimateText: { type: 'STRING'}
},
required: ['name']
}
}
},
required: ['isGoodsMail', 'mailType', 'items']
};

var extracted = geminiJson_(prompt, schema, 8192, options.stage || 'mail-extraction');
var allText = body + ' ' + linkedPages.map(function (page) { return page.title + ' ' + page.text; }).join(' ');
(extracted.items || []).forEach(function (item) {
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

function patchGoodsState_(goods, fields) {
firestorePatch_('goods/' + encodeURIComponent(goods.id), fields);
Object.keys(fields).forEach(function (key) { goods[key] = fields[key];});
}

function isImageMissing_(goods) {
return!goods.imageUrl &&!goods.imageData;
}

function needsInfo_(goods) {
var needsWork =!String(goods.work || '').trim();
var needsPrice = goods.price === '' || goods.price === null || goods.price === undefined;
var onlinePending = goods.purchaseMethod!== 'local' &&
['planned', 'waiting'].indexOf(goods.status) >= 0;
var needsDelivery = onlinePending &&
!goods.deliveryDate &&!isValidDeliveryText_(goods.deliveryEstimateText);
var needsSaleStart = onlinePending && !goods.saleStartAt;
return needsWork || needsPrice || needsDelivery || needsSaleStart;
}

/** 配送時期は日本の英数字表記だけ通す。中国語表記（周三等）や
 * 根拠のない表記をそのまま表示しないための検証。 */
function isValidDeliveryText_(text) {
var t = String(text || '').trim();
if (!t) return false;
if (/(周|星期|禮拜|礼拜)/.test(t)) return false;
return /^\d{4}年\d{1,2}月(\d{1,2}日)?(上旬|中旬|下旬|頃|ごろ)?$/.test(t) ||
/^\d{4}年\d{1,2}月(上旬|中旬|下旬)(頃|ごろ)?$/.test(t) ||
/^\d{1,2}月(\d{1,2}日|上旬|中旬|下旬)(頃|ごろ)?$/.test(t) ||
/^\d{4}\/\d{1,2}(\/\d{1,2})?$/.test(t);
}

/** 抽出値が根拠文面に実際に含まれるか。日付は数字の並びで照合する。 */
function evidenceSupports_(evidence, valueText) {
var ev = String(evidence || '');
var v = String(valueText || '').trim();
if (!ev || !v) return false;
if (ev.indexOf(v) >= 0) return true;
var nums = v.match(/\d+/g) || [];
if (!nums.length) return false;
var evNums = ev.match(/\d+/g) || [];
return nums.every(function (n) {
return evNums.indexOf(n) >= 0 || evNums.indexOf(String(Number(n))) >= 0;
});
}

/** 店のロゴ・マスコット・バナー等の既定画像か。商品ページの og:image が
 * 店側の既定画像（未反映商品など）のことがあるため、候補にも入れない。 */
function isShopDefaultImage_(url, alt) {
var u = String(url || '');
var a = String(alt || '');
if (/(logo|icon|banner|tracking|pixel|spacer|button|header|footer|avatar|mascot|no[-_]?image|noimage|default[-_]?(image|img|ogp)|ogp[-_]?(image|img|default)|share[-_]?(image|img)|sns[-_]?(image|img)|common[-_]?(image|img|ogp))/i.test(u)) return true;
if (/(ロゴ|マスコット|バナー|アイコン|店員|公式キャラクター)/.test(a)) return true;
return false;
}

/** 既に入った店のマスコット等の誤画像を外して再検索に戻す（goods-log37）。 */
function cleanWrongShopImages_(goodsList) {
var props = PropertiesService.getScriptProperties();
if (props.getProperty('WRONG_SHOP_IMAGE_V37') === 'done') return;
goodsList.forEach(function (goods) {
var url = String(goods.imageUrl || '');
if (!url || goods.imageData) return;
// 公式設定資料集は店のマスコット画像が入ったことが確認済み。
var confirmedWrong = String(goods.name || '').indexOf('公式設定資料集') >= 0;
if (confirmedWrong || isShopDefaultImage_(url, '')) {
patchGoodsState_(goods, {
imageUrl: null, imageCandidates: [], imageStage: 'retry',
imageQueryIndex: 0, imageSelectionRoute: 0, imageNextAt: null,
updatedAt: new Date()
});
Logger.log('画像修正：' + goods.name +
'（店のマスコット等の誤画像を外し、グッズ自体の画像を再検索します）');
}
});
props.setProperty('WRONG_SHOP_IMAGE_V37', 'done');
}

/** 既に入った不正な配送時期（根拠なし・中国語表記）を消して入れ直す。 */
function cleanInvalidDeliveryText_(goodsList) {
cleanWrongShopImages_(goodsList);
// goods-log29移行: 新しい画像・情報経路をすぐ試せるよう、
// 画像なし・情報不足の再試行待ちと検索語位置を一度だけ戻す。
var props = PropertiesService.getScriptProperties();
if (props.getProperty('ENRICH_ROUTE_V29') !== 'done') {
goodsList.forEach(function (goods) {
var fields = {};
if (isImageMissing_(goods)) {
fields.imageCandidates = []; fields.imageStage = 'retry';
fields.imageQueryIndex = 0; fields.imageSelectionRoute = 0;
fields.imageNextAt = null;
}
if (needsInfo_(goods)) {
fields.infoStage = 'retry'; fields.infoRoute = 2;
fields.infoQueryIndex = 0; fields.infoNextAt = null;
}
if (Object.keys(fields).length) patchGoodsState_(goods, fields);
});
props.setProperty('ENRICH_ROUTE_V29', 'done');
Logger.log('補完経路を更新：画像・情報の再試行待ちを戻しました');
}
goodsList.forEach(function (goods) {
var t = String(goods.deliveryEstimateText || '').trim();
if (t && !isValidDeliveryText_(t)) {
patchGoodsState_(goods, {
deliveryEstimateText: null,
infoStage: 'retry', infoRoute: 2, infoNextAt: null,
infoAttemptAt: new Date()
});
Logger.log('配送時期修正：' + goods.name + '（不正な表記「' + t +
'」を消し、根拠のある情報で入れ直します）');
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
if (goods.imageStage === 'collecting' && goods.imageFetchUrl) {
slowHost = rememberSlowFetchHost_(goods.imageFetchUrl);
fields.imageFetchUrl = '';
}
if (goods.imageStage === 'collecting') {
fields.imageQueryIndex = Number(goods.imageQueryIndex || 0) + 1;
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
return isImageMissing_(goods) && String(goods.name || '').trim() && isDue_(goods.imageNextAt);
});
if (!missing.length) return false;

missing.sort(compareImagePriority_);
// 候補判定はGeminiが要るが、候補収集は検索ページ取得で進められる。
// Gemini待ちの判定待ちで枠を使わず、収集できる別商品を先に進める。
var geminiOk = geminiAvailable_(workerModel_(), 'image-selection');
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

function imageQueries_(goods) {
var name = String(goods.name || '').trim();
var work = String(goods.work || '').trim();
var shop = String(goods.shop || '').trim();
var cleaned = name.replace(/]*】|\([^)]*\)|（[^）]*）/g, '').trim();
var queries = [
[work, name].filter(Boolean).join(' '),
'"' + name + '"',
[work, cleaned].filter(Boolean).join(' '),
name + ' グッズ',
[shop, name].filter(Boolean).join(' '),
name + ' 公式'
];
return queries.filter(function (query, index) {
return query.trim() && queries.indexOf(query) === index;
});
}

function runImageCollectStage_(goods) {
var queries = imageQueries_(goods);
var queryIndex = Number(goods.imageQueryIndex || 0);
var query = queries[queryIndex % queries.length];
patchGoodsState_(goods, {
imageStage: 'collecting',
imageAttemptAt: new Date(),
imageNextAt: null,
enrichAttemptAt: new Date()
});
try {
var result = collectImageCandidates_(goods, query);
if (result.directImage) {
patchGoodsState_(goods, {
imageUrl: result.directImage,
imageCandidates: [], imageStage: '', imageQueryIndex: 0,
imageSelectionRoute: 0, imageAttemptAt: new Date(), imageNextAt: null,
updatedAt: new Date()
});
Logger.log('画像追加：' + goods.name + '（商品ページ「' +
(result.directTitle || '') + '」の画像）');
return;
}
if (result.candidates.length) {
patchGoodsState_(goods, {
imageCandidates: result.candidates,
imageStage: 'candidates-ready',
imageSelectionRoute: 0,
imageAttemptAt: new Date(),
imageNextAt: null
});
Logger.log('画像候補取得：' + goods.name + '（' + result.candidates.length +
'件、検索語「' + query + '」）');
return;
}
var nextIndex = queryIndex + 1;
patchGoodsState_(goods, {
imageCandidates: [],
imageStage: 'retry',
imageQueryIndex: nextIndex,
imageAttemptAt: new Date(),
imageNextAt: minutesFromNow_(nextIndex % queries.length === 0? 360: 30)
});
Logger.log('画像候補なし：' + goods.name + '（検索語「' + query +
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
patchGoodsState_(goods, {
imageStage: 'retry',
imageQueryIndex: queryIndex + 1,
imageAttemptAt: new Date(),
imageNextAt: imageNextAt
});
Logger.log('画像候補取得失敗：' + goods.name + '（画像は未完了のまま再試行へ。次回=' +
imageNextAt.toISOString() + '） ' + e);
}
}

function normalizeForMatch_(text) {
return String(text || '').toLowerCase()
.replace(/[\s　・:：!！?？「」『』【】\[\]()（）]/g, '');
}

function imageMatchScore_(goods, title, alt) {
var hay = normalizeForMatch_(String(title || '') + ' ' + String(alt || ''));
if (!hay) return 0;
var score = 0;
var work = normalizeForMatch_(goods.work);
if (work && work.length >= 3 && hay.indexOf(work) >= 0) score += 2;
var tokens = String(goods.name || '')
.split(/[\s　・:：!！?？「」『』【】\[\]()（）〜~\-―]/)
.filter(function (t) { return t.length >= 2; });
var seenTok = {};
tokens.forEach(function (t) {
var n = normalizeForMatch_(t);
if (!n || seenTok[n]) return;
seenTok[n] = true;
if (hay.indexOf(n) >= 0) score += (n.length >= 5? 2: 1);
});
return score;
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
var re = /<img[^>]+>/gi;
var m;
while ((m = re.exec(html || '')) && out.length < 12) {
var tag = m[0];
var src = (tag.match(/(?:data-src|data-original|src)=["']([^"']+)["']/i) || [])[1];
var alt = (tag.match(/alt=["']([^"']*)["']/i) || [])[1] || '';
if (src) add(src, decodeHtmlEntities_(alt), false);
var srcset = (tag.match(/srcset=["']([^"']+)["']/i) || [])[1];
if (srcset) {
var parts = srcset.split(',').map(function (x) { return x.trim().split(/\s+/)[0];});
if (parts.length) add(parts[parts.length - 1], decodeHtmlEntities_(alt), false);
}
}
return out;
}

function collectImageCandidates_(goods, query) {
var results = [];
if (goods.sourceUrl) {
results.push({ url: goods.sourceUrl, title: goods.name || '', snippet: '' });
}
searchWeb_(query, 'image-search').slice(0, 8).forEach(function (r) {
if (!results.some(function (x) { return x.url === r.url;})) results.push(r);
});
var candidates = [];
var seen = {};
var usableResults = results.filter(function (result) {
return isFetchableUrl_(result.url) && !isSlowFetchHost_(result.url);
});
if (usableResults.length < results.length) {
Logger.log('画像候補ページ除外：応答のなかったサイト ' +
(results.length - usableResults.length) + '件を飛ばしました');
}
if (!usableResults.length) return { query: query, candidates: candidates};

// 1件ずつ取得し、取得前にURLを記録する。応答のないページで
// タイムアウトしても、次回にそのホストを除外できる。
var fetchStartedAt = Date.now();
for (var index = 0; index < usableResults.length; index++) {
if (candidates.length >= 8) break;
if (Date.now() - fetchStartedAt > IMAGE_COLLECT_FETCH_BUDGET_MS) {
Logger.log('画像候補取得：ページ取得に時間がかかるため、残り' +
(usableResults.length - index) + '件は次回へ回します');
break;
}
var result = usableResults[index];
patchGoodsState_(goods, { imageFetchUrl: result.url });
var page = null;
try {
page = UrlFetchApp.fetch(result.url, {
muteHttpExceptions: true, followRedirects: true,
headers: { 'User-Agent': 'Mozilla/5.0'}
});
} catch (e) {
Logger.log('画像候補ページ取得できず：' + fetchHost_(result.url) + ' ' + e);
continue;
}
if (!page || page.getResponseCode() < 200 || page.getResponseCode() >= 300) continue;
var pageHtml = page.getContentText().slice(0, 300000);
var title = metaContent_(pageHtml, 'og:title') || tagText_(pageHtml, 'title') || result.title;
var pageScore = imageMatchScore_(goods, title, result.snippet);
var width = Number(metaContent_(pageHtml, 'og:image:width') || 0);
var height = Number(metaContent_(pageHtml, 'og:image:height') || 0);
var pageImages = extractPageImages_(pageHtml, result.url);
for (var pi = 0; pi < pageImages.length; pi++) {
var img = pageImages[pi];
if (seen[img.imageUrl]) continue;
if (img.isOg && isLowResolutionImage_(width, height)) continue;
var score = pageScore + imageMatchScore_(goods, '', img.alt) + (img.isOg? 1: 0);
// og:image は店のマスコット等の既定画像のことがあるため直接採用せず、
// 必ず視覚判定（chooseImageWithGemini_）を通す。
seen[img.imageUrl] = true;
candidates.push({ title: title, pageUrl: result.url, imageUrl: img.imageUrl,
width: img.isOg? width: 0, height: img.isOg? height: 0, score: score});
if (candidates.length >= 8) break;
}
}
patchGoodsState_(goods, { imageFetchUrl: '' });
candidates.sort(function (a, b) { return (b.score || 0) - (a.score || 0);});
return { query: query, candidates: candidates.slice(0, 6)};
}

function runImageSelectionStage_(goods) {
var candidates = (goods.imageCandidates || []).slice(0, 6);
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
if (result.imageUrl) {
patchGoodsState_(goods, {
imageUrl: result.imageUrl,
imageCandidates: [],
imageStage: '',
imageQueryIndex: 0,
imageSelectionRoute: 0,
imageAttemptAt: new Date(),
imageNextAt: null,
updatedAt: new Date()
});
Logger.log('画像追加：' + goods.name);
return;
}

if (!result.usableCount) {
patchGoodsState_(goods, {
imageCandidates: [],
imageStage: 'retry',
imageQueryIndex: Number(goods.imageQueryIndex || 0) + 1,
imageSelectionRoute: 0,
imageAttemptAt: new Date(),
imageNextAt: minutesFromNow_(30)
});
Logger.log('画像未取得：' + goods.name + (result.lowResolutionCount ?
'（候補が低解像度のため完了扱いしません。画像は未完了のまま別の検索へ）' :
'（候補画像を開けませんでした。画像は未完了のまま別の検索へ）'));
return;
}

if (route > 0 && route <= candidates.length) {
var remaining = candidates.slice();
remaining.splice(subsetOffset, 1);
patchGoodsState_(goods, {
imageCandidates: remaining,
imageStage: remaining.length? 'candidates-ready': 'retry',
imageQueryIndex: remaining.length
? Number(goods.imageQueryIndex || 0)
: Number(goods.imageQueryIndex || 0) + 1,
imageSelectionRoute: remaining.length? 1: 0,
imageAttemptAt: new Date(),
imageNextAt: remaining.length? null: minutesFromNow_(30)
});
Logger.log('画像候補不一致：' + goods.name +
'（候補1件を除外。画像は未完了のまま次候補へ）');
return;
}

patchGoodsState_(goods, {
imageCandidates: [],
imageStage: 'retry',
imageQueryIndex: Number(goods.imageQueryIndex || 0) + 1,
imageSelectionRoute: 0,
imageAttemptAt: new Date(),
imageNextAt: minutesFromNow_(30)
});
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
'ロゴ、バナー、店のマスコットや店員キャラクター、作品の別商品、似ているだけの画像は選ばない。商品ページの既定画像（店のキャラクターだけが描かれたもの）も選ばない。SAMPLE表記のある商品画像は選んでよい。',
'確信できる候補がなければ index を -1 にする。',
'候補:',
candidates.map(function (c, i) { return i + ': ' + c.title + ' / ' + c.pageUrl;}).join('\n')
].join('\n')}];
var usable = [];
var lowResolutionCount = 0;
// 既に保存済みの候補に長すぎるURLが混じっていても全体を失敗させない。
var fetchable = [];
candidates.forEach(function (c, i) {
if (isFetchableUrl_(c.imageUrl)) fetchable.push({ candidate: c, index: i });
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
if (!/^image\/(png|jpeg|webp|gif)$/.test(mime)) return;
var bytes = blob.getBytes();
if (bytes.length > 2000000) return;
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
patchGoodsState_(goods, {
infoStage: 'retry',
infoRoute: 2,
infoAttemptAt: new Date(),
infoNextAt: minutesFromNow_(15),
enrichAttemptAt: new Date()
});
});
Logger.log('情報取得の中断を検出：' + (group[0].name || group[0].id) +
'（情報は未完了のまま、次回は別の方法で試します）');
});
}

function runInfoStage_(goodsList) {
cleanInvalidDeliveryText_(goodsList);
recoverInterruptedInfoTasks_(goodsList);
var tasks = goodsList.filter(function (goods) {
return needsInfo_(goods) && String(goods.name || '').trim() && isDue_(goods.infoNextAt);
}).sort(function (a, b) { return sortByAttempt_(a, b, 'infoAttemptAt');});
if (!tasks.length) return false;

// リンク取得・検索候補収集はGemini不要。抽出待ちで枠を使わず、
// 進められる別商品を先に進める。
var geminiOk = geminiAvailable_(workerModel_(), 'info-extraction');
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
var result = fetchOneLinkedPage_(message, Number(goods.infoLinkIndex || 0));
if (!result.page) {
sameMail.forEach(function (g) {
patchGoodsState_(g, {
infoStage: 'retry',
infoRoute: 2,
infoAttemptAt: new Date(),
infoNextAt: minutesFromNow_(15)
});
});
Logger.log('リンク先取得できず：' + goods.name +
'（情報は未完了のまま、次回は検索で試します）');
return;
}

sameMail.forEach(function (g) {
var fields = {
linkedPageUrl: result.page.url,
linkedPageTitle: result.page.title,
linkedPageText: result.page.text,
infoStage: 'link-ready',
infoRoute: 1,
infoAttemptAt: new Date(),
infoNextAt: null
};
if (isImageMissing_(g) && result.page.images.length &&
!(g.imageCandidates && g.imageCandidates.length)) {
fields.imageCandidates = result.page.images.slice(0, 4).map(function (url) {
return { title: result.page.title, pageUrl: result.page.url, imageUrl: url};
});
fields.imageStage = 'candidates-ready';
fields.imageNextAt = null;
}
patchGoodsState_(g, fields);
});
Logger.log('リンク先取得：' + goods.name + '（' +
(result.page.title || result.page.url) + '。情報抽出は次工程）');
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
patchGoodsState_(g, {
infoStage: stillNeeds? 'retry': '',
infoRoute: stillNeeds? 2: 0,
infoAttemptAt: new Date(),
infoNextAt: stillNeeds? minutesFromNow_(30): null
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
if (!extracted ||!extracted.items) return;
var matchedIds = {};
sameMail.forEach(function (existing) {
var item = extracted.items.filter(function (x) {
return normalizeName_(x.name) === normalizeName_(existing.name);
})[0] || (extracted.items.length === 1? extracted.items[0]: null);
if (!item) {
Logger.log('変更なし：' + existing.name + '（抽出結果に対応する商品がありません）');
return;
}
matchedIds[normalizeName_(item.name)] = true;
var fields = buildGoodsFields_(item, extracted, message,
statusFromMailType_(extracted.mailType));
fields = mergeLatestMailFields_(existing, fields, message);
var diffs = patchGoodsDiffs_(existing, fields);
logGoodsDiffs_(existing.name, diffs, 'リンク先・メールから新しい情報がありません');
});

extracted.items.forEach(function (item) {
if (matchedIds[normalizeName_(item.name)]) return;
var exists = sameMail.some(function (g) {
return normalizeName_(g.name) === normalizeName_(item.name);
});
if (!exists) upsertGoodsFromMail_(item, extracted, message, { pastScan: false});
});
}

function infoQueries_(goods) {
var name = String(goods.name || '').trim();
var work = String(goods.work || '').trim();
var shop = String(goods.shop || '').trim();
var queries = [
[work, shop, name].filter(Boolean).join(' '),
'"' + name + '"',
name + ' 発売日 販売開始',
name + ' 予約開始 発送予定',
name + ' 公式',
[shop, name].filter(Boolean).join(' ')
];
return queries.filter(function (query, index) {
return query.trim() && queries.indexOf(query) === index;
});
}

function runInfoSearchCollectStage_(goods) {
var queries = infoQueries_(goods);
var queryIndex = Number(goods.infoQueryIndex || 0);
var query = queries[queryIndex % queries.length];
patchGoodsState_(goods, {
infoStage: 'collecting-search',
infoRoute: 2,
infoAttemptAt: new Date(),
infoNextAt: null,
enrichAttemptAt: new Date()
});
try {
var results = searchWeb_(query, 'info-search').slice(0, 6);
if (goods.sourceUrl && !results.some(function (r) { return r.url === goods.sourceUrl;})) {
results.unshift({ url: goods.sourceUrl, title: goods.name || '', snippet: '' });
}
if (!results.length) {
patchGoodsState_(goods, {
infoStage: 'retry',
infoRoute: 2,
infoQueryIndex: queryIndex + 1,
infoAttemptAt: new Date(),
infoNextAt: minutesFromNow_(60)
});
Logger.log('情報検索候補なし：' + goods.name + '（検索語「' + query +
'」、情報は未完了のまま次回は別の検索語）');
return;
}
// 検索結果の見出し・要約だけでなく商品ページ本文まで読む。
var pageTexts = [];
var fetchStartedAt = Date.now();
for (var ri = 0; ri < results.length && pageTexts.length < 3; ri++) {
if (Date.now() - fetchStartedAt > 60000) break;
if (isSlowFetchHost_(results[ri].url)) continue;
try {
var resp = UrlFetchApp.fetch(results[ri].url, {
muteHttpExceptions: true, followRedirects: true,
headers: { 'User-Agent': 'Mozilla/5.0'}
});
if (resp.getResponseCode() < 200 || resp.getResponseCode() >= 300) continue;
var html = resp.getContentText().slice(0, 300000);
var pTitle = metaContent_(html, 'og:title') || tagText_(html, 'title') || results[ri].title;
var pImage = resolveUrl_(results[ri].url, metaContent_(html, 'og:image'));
if (!isFetchableUrl_(pImage)) pImage = '';
pageTexts.push('ページ題名: ' + pTitle + '\nURL: ' + results[ri].url +
(pImage? '\n商品画像URL: ' + pImage: '') +
'\n本文: ' + stripHtml_(html).slice(0, 3500));
if (pImage && !isShopDefaultImage_(pImage, '') && isImageMissing_(goods) &&
!(goods.imageCandidates && goods.imageCandidates.length) &&
imageMatchScore_(goods, pTitle, '') >= 4) {
patchGoodsState_(goods, {
imageCandidates: [{ title: pTitle, pageUrl: results[ri].url,
imageUrl: pImage, score: imageMatchScore_(goods, pTitle, '') }],
imageStage: 'candidates-ready', imageNextAt: null
});
Logger.log('画像候補取得：' + goods.name +
'（情報検索の商品ページ「' + pTitle + '」。視覚判定は次工程）');
}
} catch (e) {
Logger.log('情報検索ページ取得できず：' + fetchHost_(results[ri].url) + ' ' + e);
}
}
patchGoodsState_(goods, {
infoSearchText: (results.map(function (result) {
return result.title + '\n' + result.snippet + '\n' + result.url;
}).join('\n---\n') + '\n=== 商品ページ本文 ===\n' +
pageTexts.join('\n---\n')).slice(0, 14000),
infoStage: 'search-ready',
infoRoute: 3,
infoAttemptAt: new Date(),
infoNextAt: null
});
Logger.log('情報検索候補取得：' + goods.name + '（' + results.length +
'件、検索語「' + query + '」。抽出は次工程）');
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
patchGoodsState_(goods, {
infoStage: 'retry',
infoRoute: 2,
infoQueryIndex: queryIndex + 1,
infoAttemptAt: new Date(),
infoNextAt: infoNextAt
});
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
var fields = {};
// 検索補完は空欄だけを埋める。既存の価格・作品名を別商品の値で上書きしない。
if (info.work && !String(goods.work || '').trim()) fields.work = info.work;
if (info.price !== null && info.price !== undefined &&
(goods.price === '' || goods.price === null || goods.price === undefined)) {
fields.price = Number(info.price);
}
if (!goods.saleStartAt && info.saleStartAt &&
evidenceSupports_(info.saleStartEvidence, info.saleStartAt)) {
var saleStart = parseDate_(info.saleStartAt);
if (saleStart) fields.saleStartAt = saleStart;
}
if (!goods.deliveryDate && !isValidDeliveryText_(goods.deliveryEstimateText)) {
if (info.deliveryDate && evidenceSupports_(info.deliveryEvidence, info.deliveryDate)) {
fields.deliveryDate = parseDate_(info.deliveryDate);
} else if (isValidDeliveryText_(info.deliveryEstimateText) &&
evidenceSupports_(info.deliveryEvidence, info.deliveryEstimateText)) {
fields.deliveryEstimateText = String(info.deliveryEstimateText).trim();
}
}
if (info.sourceUrl && !goods.sourceUrl) fields.sourceUrl = info.sourceUrl;
if (info.imageUrl && isImageMissing_(goods) &&
!(goods.imageCandidates && goods.imageCandidates.length)) {
patchGoodsState_(goods, {
imageCandidates: [{ title: goods.name || '', pageUrl: info.sourceUrl || '',
imageUrl: info.imageUrl }],
imageStage: 'candidates-ready', imageNextAt: null
});
Logger.log('画像候補取得：' + goods.name + '（情報検索の出典から）');
}
Object.keys(fields).forEach(function (key) { if (!fields[key]) delete fields[key];});
var diffs = patchGoodsDiffs_(goods, fields);
logGoodsDiffs_(goods.name, diffs, '検索結果から新しい情報がありません');
var stillNeeds = needsInfo_(goods);
patchGoodsState_(goods, {
infoStage: stillNeeds? 'retry': '',
infoRoute: stillNeeds? 2: 0,
infoQueryIndex: Number(goods.infoQueryIndex || 0) + 1,
infoAttemptAt: new Date(),
infoNextAt: stillNeeds? minutesFromNow_(60): null
});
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
patchGoodsState_(goods, {
infoStage: 'retry',
infoRoute: 2,
infoQueryIndex: Number(goods.infoQueryIndex || 0) + 1,
infoAttemptAt: new Date(),
infoNextAt: infoNextAt
});
Logger.log('情報検索抽出失敗：' + goods.name +
'（情報は未完了のまま、次回は別の検索語。次回=' +
infoNextAt.toISOString() + '） ' + e);
}
}

function extractInfoFromSearch_(goods, searchText) {
var prompt = [
'次の検索結果と商品ページ本文から、対象グッズの作品名・価格・販売開始・配送・発売時期・商品画像だけを抽出してください。',
'saleStartAt は販売開始・予約開始・受注開始の日時。deliveryDate/deliveryEstimateText は発送・お届け・発売の時期。',
'saleStartEvidence と deliveryEvidence には、その日付が書かれた本文の一文をそのまま引用する。引用できない日付は入れない。',
'日付表記は日本の英数字表記だけ。中国語表記（周三など）は使わない。',
'price は対象商品そのものの円価格。送料・セット総額・別商品の価格は入れない。不明ならnull。',
'imageUrl は検索結果に明記された対象商品画像URLだけ。推測で作らない。',
'検索結果に書かれていない情報は推測しない。不明な項目は空文字またはnull。',
'合同誌・複数作品をまとめたものは work を「合同誌」、創作は「創作」。',
'曖昧な時期は deliveryDate をnullにし、deliveryEstimateText に表記のまま入れる。',
'対象グッズ: ' + (goods.name || ''),
'店名: ' + (goods.shop || ''),
'検索結果:',
searchText || 'なし'
].join('\n');
var schema = {
type: 'OBJECT',
properties: {
work: { type: 'STRING'},
price: { type: 'INTEGER', nullable: true},
saleStartAt: { type: 'STRING', nullable: true},
saleStartEvidence: { type: 'STRING'},
deliveryDate: { type: 'STRING', nullable: true},
deliveryEstimateText: { type: 'STRING'},
deliveryEvidence: { type: 'STRING'},
sourceUrl: { type: 'STRING'},
imageUrl: { type: 'STRING'}
},
required: ['work', 'saleStartEvidence', 'deliveryEstimateText',
'deliveryEvidence', 'sourceUrl', 'imageUrl']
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
if (!isFetchableUrl_(url) || seen[url]) continue;
if (/(unsubscribe|配信停止|退会|login|signin|password|privacy|terms|利用規約|プライバシー)/i.test(url + ' ' + text)) continue;
seen[url] = true;
links.push({ url: url, text: text});
}
return links;
}

function fetchOneLinkedPage_(message, linkIndex) {
var links = extractLinks_(message.getBody() || '').sort(function (a, b) {
return linkScore_(b) - linkScore_(a);
});
if (linkIndex >= links.length) return { page: null, linkCount: links.length};
var link = links[linkIndex];
var response = UrlFetchApp.fetch(link.url, {
muteHttpExceptions: true, followRedirects: true,
headers: { 'User-Agent': 'Mozilla/5.0'}
});
if (response.getResponseCode() < 200 || response.getResponseCode() >= 300) {
return { page: null, linkCount: links.length};
}
var pageHtml = response.getContentText().slice(0, 300000);
var title = metaContent_(pageHtml, 'og:title') || tagText_(pageHtml, 'title') || link.text;
var image = metaContent_(pageHtml, 'og:image');
var images = extractImageCandidates_(pageHtml);
if (image && images.indexOf(image) < 0) images.unshift(image);
return {
linkCount: links.length,
page: {
url: link.url,
title: title || '',
text: stripHtml_(pageHtml).slice(0, 1500),
images: images.slice(0, 4)
}
};
}

function linkScore_(link) {
var s = link.url + ' ' + link.text;
var score = 0;
if (/(商品|詳細|注文|購入|予約|チケット|リストバンド|product|item|goods|detail|order)/i.test(s)) score += 3;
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
purchaseDate: '購入日'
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

function patchGoodsDiffs_(goods, fields) {
var diffs = goodsFieldDiffs_(goods, fields);
if (!diffs.length) return diffs;
var patch = { updatedAt: new Date()};
diffs.forEach(function (diff) { patch[diff.key] = fields[diff.key];});
firestorePatch_('goods/' + encodeURIComponent(goods.id), patch);
diffs.forEach(function (diff) { goods[diff.key] = fields[diff.key];});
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
function mergeLatestMailFields_(existing, fields, message) {
var newer = isNewerMail_(existing, message);
if (newer) {
if (statusRank_(existing.status) > statusRank_(fields.status)) delete fields.status;
return fields;
}
var fillOnly = {};
Object.keys(fields).forEach(function (key) {
if (['lastMailId', 'lastMailAt', 'lastMailType', 'sourceMailId'].indexOf(key) >= 0) return;
var current = existing[key];
if (current === '' || current === null || current === undefined) {
if (fields[key] !== null) fillOnly[key] = fields[key];
}
});
return fillOnly;
}

function upsertGoodsFromMail_(item, extracted, message, options) {
var name = String(item.name || '').trim();
if (!name) return;
var orderNumber = String(extracted.orderNumber || '').trim();
var sourceUrl = String(item.sourceUrl || '').trim();

var candidates = findDuplicateCandidates_(name, orderNumber, sourceUrl);
var exact = null;
var ambiguous = null;
candidates.forEach(function (goods) {
if (goods.deletedAt) return;
var sameName = normalizeName_(goods.name) === normalizeName_(name);
var sameOrder = orderNumber && goods.orderNumber === orderNumber;
var sameUrl = sourceUrl && goods.sourceUrl === sourceUrl;
if (sameName && (sameOrder || sameUrl)) {
exact = exact || goods;
} else if (sameName &&!sameOrder &&!sameUrl) {
// 同じ名前でも注文番号もURLも一致しない = 買い直しかもしれない
ambiguous = ambiguous || goods;
} else if (sameUrl &&!sameName) {
ambiguous = ambiguous || goods;
}
// 注文番号だけ一致して名前が違う場合は、同じ注文の別商品として新規作成する
});

var status = statusFromMailType_(extracted.mailType);
var fields = buildGoodsFields_(item, extracted, message, status);
if (!exact && ambiguous && fields.shop && ambiguous.shop === fields.shop &&
ambiguous.status !== 'arrived' && extracted.mailType !== 'planned') {
// まとめ発送などで注文番号が変わっても、同じ店・同じ商品の未到着分は
// 別カードにせず、最新メールで既存カードを更新する。
var sameShop = candidates.filter(function (goods) {
return !goods.deletedAt && normalizeName_(goods.name) === normalizeName_(name) &&
goods.shop === fields.shop && goods.status !== 'arrived';
});
if (sameShop.length === 1) { exact = sameShop[0]; ambiguous = null; }
}

if (exact) {
var newerMail = isNewerMail_(exact, message);
if (options.pastScan && exact.status === 'arrived' && !newerMail) {
Logger.log('変更なし：' + exact.name + '（到着済みのため過去走査では更新しません）');
return;
}
fields = mergeLatestMailFields_(exact, fields, message);
var diffs = patchGoodsDiffs_(exact, fields);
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

if (ambiguous &&!options.pastScan) {
// 曖昧な場合は勝手に統合も削除もせず、確認待ちとして保存する。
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
Logger.log('グッズ追加：' + name);
if (fields.imageUrl) Logger.log('画像追加：' + name);
else if (fields.imageCandidates && fields.imageCandidates.length) {
Logger.log('画像候補取得：' + name + '（メール内画像' + fields.imageCandidates.length + '件）');
}
if (fields.work) Logger.log('作品名追加：' + name + ' → ' + fields.work);
if (fields.price !== undefined && fields.price !== null) {
Logger.log('価格追加：' + name + ' → ' + Number(fields.price).toLocaleString('ja-JP') + '円');
}
if (fields.deliveryEstimateText) {
Logger.log('配送時期追加：' + name + ' → ' + fields.deliveryEstimateText);
} else if (fields.deliveryDate) {
Logger.log('配送日追加：' + name + ' → ' +
Utilities.formatDate(fields.deliveryDate,
prop_(CONFIG_KEYS.TIME_ZONE) || 'Asia/Tokyo', 'yyyy/MM/dd HH:mm'));
}
}

function buildGoodsFields_(item, extracted, message, status) {
var deliveryDate = parseDate_(item.deliveryDate || extracted.deliveryDate);
var fields = {
name: String(item.name || '').trim(),
work: String(item.work || '').trim(),
purchaseMethod: 'online',
status: status,
shop: String(extracted.shop || '').trim(),
orderNumber: String(extracted.orderNumber || '').trim(),
sourceUrl: String(item.sourceUrl || '').trim(),
imageUrl: String(item.imageUrl || '').trim(),
sourceMailId: message.getId(),
lastMailId: message.getId(),
lastMailAt: message.getDate(),
lastMailType: extracted.mailType || '',
deliveryEstimateText: (function () {
var t = String(item.deliveryEstimateText || extracted.deliveryEstimateText || '').trim();
return isValidDeliveryText_(t)? t: '';
})()
};
if (item.price!== null && item.price!== undefined) fields.price = Number(item.price);
if (item.quantity) fields.quantity = Number(item.quantity);
if (item.imageCandidates && item.imageCandidates.length) fields.imageCandidates = item.imageCandidates;
var purchaseDate = parseDate_(extracted.purchaseDate) ||
(extracted.mailType === 'order'? message.getDate(): null);
if (purchaseDate) fields.purchaseDate = purchaseDate;
if (deliveryDate) {
fields.deliveryDate = deliveryDate;
fields.deliveryEstimateText = null; // 確定日が来たら古い曖昧表記を消す
} else if (fields.deliveryEstimateText) {
fields.deliveryDate = null; // 最新メールが曖昧時期へ変更したら古い確定日を消す
}
var saleStartAt = parseDate_(item.saleStartAt);
if (saleStartAt) fields.saleStartAt = saleStartAt;
if (status === 'arrived') fields.arrivedAt = message.getDate();
// 空文字は既存値を上書きしないよう落とす
Object.keys(fields).forEach(function (key) {
if (fields[key] === '') delete fields[key];
});
// 新規作成時はnullの配送欄を持たせない。既存更新時のクリア指示としてだけ使う。
if (!deliveryDate && !fields.deliveryEstimateText) delete fields.deliveryDate;
return fields;
}

function statusFromMailType_(mailType) {
if (mailType === 'delivery') return 'arrived';
if (mailType === 'planned') return 'planned';
return 'waiting'; // order / shipping はどちらも配送待ち
}

function statusRank_(status) {
return { planned: 0, waiting: 1, purchased: 2, arrived: 3}[status] || 0;
}

function findDuplicateCandidates_(name, orderNumber, sourceUrl) {
var byId = {};
function addAll(list) {
(list || []).forEach(function (goods) { if (goods.id) byId[goods.id] = goods;});
}
if (orderNumber) addAll(firestoreQueryEquals_('goods', 'orderNumber', orderNumber));
if (sourceUrl) addAll(firestoreQueryEquals_('goods', 'sourceUrl', sourceUrl));
addAll(firestoreQueryEquals_('goods', 'name', name));
return Object.keys(byId).map(function (id) { return byId[id];});
}

function normalizeName_(name) {
return String(name || '').toLowerCase()
.replace(/[\s　・\-_~〜()（）\[\]]/g, '');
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
title: '現地の予定', statuses: ['planned']}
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
