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
*/

var CONFIG_KEYS = {
FIREBASE_PROJECT_ID: 'FIREBASE_PROJECT_ID',
USER_UID: 'USER_UID',
SERVICE_ACCOUNT_EMAIL: 'SERVICE_ACCOUNT_EMAIL',
SERVICE_ACCOUNT_PRIVATE_KEY: 'SERVICE_ACCOUNT_PRIVATE_KEY',
GEMINI_API_KEY: 'GEMINI_API_KEY',
GEMINI_MODEL: 'GEMINI_MODEL',
TIME_ZONE: 'TIME_ZONE',
PAST_SCAN_DAYS: 'PAST_SCAN_DAYS',
LAST_GMAIL_CHECK_EPOCH: 'LAST_GMAIL_CHECK_EPOCH',
PAST_SCAN_BEFORE_EPOCH: 'PAST_SCAN_BEFORE_EPOCH',
RUNTIME_DATE: 'RUNTIME_DATE',
RUNTIME_MS_TODAY: 'RUNTIME_MS_TODAY',
WORKER_NEXT_CATEGORY: 'WORKER_NEXT_CATEGORY'
};

var MAX_MAILS_PER_RUN = 5;
var MAX_RUNTIME_MS_PER_RUN = 50 * 1000; // 1回で長居しない
var DAILY_RUNTIME_SOFT_LIMIT_MS = 75 * 60 * 1000; // 90分枠の手前で間引く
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

// その日の実行時間が75分を超えたら、15分に1回だけ動くよう間引く。
if (runtimeMsToday_() > DAILY_RUNTIME_SOFT_LIMIT_MS &&
new Date().getMinutes() % 15 !== 0) {
return;
}

// 時刻が決まっている通知と新着メールを優先する。どちらも1工程で終了する。
if (sendDueNotifications_(startedAt)) return;
if (processOneNewMail_()) return;
if (processOneRetryMail_()) return;

// 画像 → 情報 → 過去メール の順に回し、未完了の項目を少しずつ埋める。
runNextRotationStage_();
} catch (e) {
Logger.log('runGoodsLogWorker error: ' + (e && e.stack ? e.stack : e));
} finally {
addRuntimeMs_(Date.now() - startedAt);
lock.releaseLock();
}
}

function runNextRotationStage_() {
var categories = ['image', 'info', 'past'];
var props = PropertiesService.getScriptProperties();
var start = parseInt(props.getProperty(CONFIG_KEYS.WORKER_NEXT_CATEGORY) || '0', 10);
if (isNaN(start) || start < 0 || start >= categories.length) start = 0;
var goodsList = null;

for (var offset = 0; offset < categories.length; offset++) {
var index = (start + offset) % categories.length;
var category = categories[index];
var didStage = false;
if (category === 'past') {
didStage = runPastMailStage_(false);
} else {
if (!goodsList) goodsList = loadWorkerGoods_();
didStage = category === 'image'
? runImageStage_(goodsList)
: runInfoStage_(goodsList);
}
if (didStage) {
props.setProperty(CONFIG_KEYS.WORKER_NEXT_CATEGORY, String((index + 1) % categories.length));
return true;
}
}
props.setProperty(CONFIG_KEYS.WORKER_NEXT_CATEGORY, String(start));
return false;
}

/** 過去メールを1通だけ進める（手動実行）。 */
function scanPastUndeliveredMail() {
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
attemptAt: new Date(), nextAt: minutesFromNow_(15),
error: '前回の抽出が途中で終わりました', updatedAt: new Date()
});
Logger.log('メール抽出の中断を検出：' + mailId + '（未完了のまま再試行へ回します）');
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
var delays = [15, 60, 360, 1440];
var delay = delays[Math.min(attempts, delays.length - 1)];
firestorePatch_('processedMails/' + encodeURIComponent(mailId), {
mailId: mailId, status: 'retry', attempts: attempts + 1,
attemptAt: new Date(), nextAt: minutesFromNow_(delay),
error: String(e).slice(0, 500), updatedAt: new Date()
});
Logger.log('メール抽出失敗：' + mailId + '（' + delay + '分後に再試行） ' + e);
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
'- imageUrl は下の画像候補から、その商品の画像だと確信できるものだけを選ぶ。ロゴ・バナー・アイコンは選ばない。確信がなければ空文字。',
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

var model = prop_(CONFIG_KEYS.GEMINI_MODEL) || 'gemini-2.5-flash';
var url = 'https://generativelanguage.googleapis.com/v1beta/models/' +
encodeURIComponent(model) + ':generateContent';
var payload = JSON.stringify({
contents: [{ parts: [{ text: prompt}]}],
generationConfig: {
responseMimeType: 'application/json',
responseSchema: schema,
temperature: 0,
maxOutputTokens: 8192,
thinkingConfig: { thinkingBudget: 0 }
}
});
var response = UrlFetchApp.fetch(url, {
method: 'post',
contentType: 'application/json',
headers: { 'x-goog-api-key': prop_(CONFIG_KEYS.GEMINI_API_KEY)},
payload: payload,
muteHttpExceptions: true
});
var code = response.getResponseCode();
if (code < 200 || code >= 300) {
throw new Error('Gemini API ' + code + ': ' + response.getContentText().slice(0, 300));
}
var json = JSON.parse(response.getContentText());
var parts = json && json.candidates && json.candidates[0] &&
json.candidates[0].content && json.candidates[0].content.parts || [];
var text = parts.map(function (part) { return part.text || ''; }).join('');
if (!text) throw new Error('Geminiの応答に本文がありません');
var extracted = null;
try { extracted = JSON.parse(text); } catch (parseError) {
Logger.log('Gemini JSON parse失敗 finishReason=' +
(json.candidates[0].finishReason || '') + ' length=' + text.length +
' tail=' + text.slice(-200));
throw parseError;
}
var allText = body + ' ' + linkedPages.map(function (page) { return page.title + ' ' + page.text; }).join(' ');
(extracted.items || []).forEach(function (item) {
['アーリー入場', '午前入場', '一般入場', '1日目', '2日目', '3日目'].forEach(function (word) {
if (allText.indexOf(word) >= 0 && String(item.name || '').indexOf(word) < 0 &&
/コミックマーケット|コミケ|入場|リストバンド|チケット/.test(String(item.name || '') + allText.slice(0, 500))) {
item.name = String(item.name || '').trim() + ' ' + word;
}
});
if (!item.imageUrl && linkedPages.length && extracted.items.length === 1 && linkedPages[0].images.length) {
item.imageUrl = linkedPages[0].images[0];
}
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
if (/(logo|icon|banner|tracking|pixel|spacer|button|header|footer)/i.test(url)) continue;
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
var needsDelivery = goods.purchaseMethod!== 'local' &&
['planned', 'waiting'].indexOf(goods.status) >= 0 &&
!goods.deliveryDate &&!String(goods.deliveryEstimateText || '').trim();
return needsWork || needsDelivery;
}

function sortByAttempt_(a, b, field) {
var diff = dateMs_(a[field] || a.enrichAttemptAt) - dateMs_(b[field] || b.enrichAttemptAt);
if (diff) return diff;
return dateMs_(a.createdAt) - dateMs_(b.createdAt);
}

/* ---------- 画像工程 ---------- */

function recoverInterruptedImageTasks_(goodsList) {
goodsList.forEach(function (goods) {
if (goods.imageStage!== 'collecting' && goods.imageStage!== 'selecting') return;
var fields = {
imageStage: 'retry',
imageAttemptAt: new Date(),
imageNextAt: minutesFromNow_(15),
enrichAttemptAt: new Date()
};
if (goods.imageStage === 'collecting') {
fields.imageQueryIndex = Number(goods.imageQueryIndex || 0) + 1;
} else {
fields.imageSelectionRoute = Number(goods.imageSelectionRoute || 0) + 1;
}
patchGoodsState_(goods, fields);
Logger.log('画像取得の中断を検出：' + (goods.name || goods.id) +
'（画像は未完了のまま、次回は別の方法で試します）');
});
}

function runImageStage_(goodsList) {
recoverInterruptedImageTasks_(goodsList);
var missing = goodsList.filter(function (goods) {
return isImageMissing_(goods) && String(goods.name || '').trim() && isDue_(goods.imageNextAt);
});
if (!missing.length) return false;

var ready = missing.filter(function (goods) {
return goods.imageCandidates && goods.imageCandidates.length;
}).sort(function (a, b) { return sortByAttempt_(a, b, 'imageAttemptAt');});
if (ready.length) {
runImageSelectionStage_(ready[0]);
return true;
}

missing.sort(function (a, b) { return sortByAttempt_(a, b, 'imageAttemptAt');});
runImageCollectStage_(missing[0]);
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
patchGoodsState_(goods, {
imageStage: 'retry',
imageQueryIndex: queryIndex + 1,
imageAttemptAt: new Date(),
imageNextAt: minutesFromNow_(30)
});
Logger.log('画像候補取得失敗：' + goods.name + '（画像は未完了のまま再試行へ） ' + e);
}
}

function collectImageCandidates_(goods, query) {
var results = searchWeb_(query).slice(0, 4);
var candidates = [];
var seen = {};
if (!results.length) return { query: query, candidates: candidates};

var pages = UrlFetchApp.fetchAll(results.map(function (result) {
return {
url: result.url, muteHttpExceptions: true, followRedirects: true,
headers: { 'User-Agent': 'Mozilla/5.0'}
};
}));
results.forEach(function (result, index) {
if (candidates.length >= 4) return;
var page = pages[index];
if (!page || page.getResponseCode() < 200 || page.getResponseCode() >= 300) return;
var pageHtml = page.getContentText().slice(0, 300000);
var title = metaContent_(pageHtml, 'og:title') || tagText_(pageHtml, 'title') || result.title;
var image = metaContent_(pageHtml, 'og:image');
if (!image || /(logo|icon|banner)/i.test(image) || seen[image]) return;
seen[image] = true;
candidates.push({ title: title, pageUrl: result.url, imageUrl: image});
});
return { query: query, candidates: candidates};
}

function runImageSelectionStage_(goods) {
var candidates = (goods.imageCandidates || []).slice(0, 4);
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
Logger.log('画像未取得：' + goods.name +
'（候補画像を開けませんでした。画像は未完了のまま別の検索へ）');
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
patchGoodsState_(goods, {
imageStage: 'retry',
imageSelectionRoute: route + 1,
imageAttemptAt: new Date(),
imageNextAt: minutesFromNow_(30)
});
Logger.log('画像判定失敗：' + goods.name +
'（画像は未完了のまま、次回は候補を絞って再試行） ' + e);
}
}

function chooseImageWithGemini_(name, work, candidates) {
var parts = [{ text: [
'次の画像候補から、対象商品そのものの画像を1つ選んでください。',
'対象商品: ' + (name || ''),
'作品: ' + (work || ''),
'候補のページ名と画像の両方を見て、商品名・キャラクター・券種・版などの判別情報が合うものだけ選ぶ。',
'ロゴ、バナー、作品の別商品、似ているだけの画像は選ばない。',
'確信できる候補がなければ index を -1 にする。',
'候補:',
candidates.map(function (c, i) { return i + ': ' + c.title + ' / ' + c.pageUrl;}).join('\n')
].join('\n')}];
var usable = [];
var responses = UrlFetchApp.fetchAll(candidates.map(function (c) {
return {
url: c.imageUrl, muteHttpExceptions: true, followRedirects: true,
headers: { 'User-Agent': 'Mozilla/5.0'}
};
}));
candidates.forEach(function (candidate, index) {
var response = responses[index];
if (!response || response.getResponseCode() < 200 || response.getResponseCode() >= 300) return;
var blob = response.getBlob();
var mime = blob.getContentType() || '';
if (!/^image\/(png|jpeg|webp)$/.test(mime)) return;
var bytes = blob.getBytes();
if (bytes.length > 3000000) return;
parts.push({ text: '候補 ' + index});
parts.push({ inlineData: { mimeType: mime, data: Utilities.base64Encode(bytes)}});
usable.push(index);
});
if (!usable.length) return { imageUrl: '', index: -1, usableCount: 0};

var model = prop_(CONFIG_KEYS.GEMINI_MODEL) || 'gemini-2.5-flash';
var url = 'https://generativelanguage.googleapis.com/v1beta/models/' +
encodeURIComponent(model) + ':generateContent';
var response = UrlFetchApp.fetch(url, {
method: 'post', contentType: 'application/json',
headers: { 'x-goog-api-key': prop_(CONFIG_KEYS.GEMINI_API_KEY)},
payload: JSON.stringify({
contents: [{ parts: parts}],
generationConfig: {
responseMimeType: 'application/json',
responseSchema: { type: 'OBJECT',
properties: { index: { type: 'INTEGER'}}, required: ['index']},
temperature: 0, maxOutputTokens: 256,
thinkingConfig: { thinkingBudget: 0}
}
}), muteHttpExceptions: true});
if (response.getResponseCode() < 200 || response.getResponseCode() >= 300) {
throw new Error('Gemini API ' + response.getResponseCode() + ': ' +
response.getContentText().slice(0, 300));
}
var json = JSON.parse(response.getContentText());
var text = json.candidates[0].content.parts.map(function (p) { return p.text || '';}).join('');
var index = JSON.parse(text).index;
return {
imageUrl: usable.indexOf(index) >= 0? candidates[index].imageUrl: '',
index: index,
usableCount: usable.length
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
recoverInterruptedInfoTasks_(goodsList);
var tasks = goodsList.filter(function (goods) {
return needsInfo_(goods) && String(goods.name || '').trim() && isDue_(goods.infoNextAt);
}).sort(function (a, b) { return sortByAttempt_(a, b, 'infoAttemptAt');});
if (!tasks.length) return false;

var goods = tasks[0];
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
sameMail.forEach(function (g) {
patchGoodsState_(g, {
infoStage: 'retry',
infoRoute: 2,
infoAttemptAt: new Date(),
infoNextAt: minutesFromNow_(30)
});
});
Logger.log('情報抽出失敗：' + goods.name +
'（情報は未完了のまま、次回は検索で試します） ' + e);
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
if (statusRank_(existing.status) > statusRank_(fields.status)) delete fields.status;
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
name + ' 発売日',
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
var results = searchWeb_(query).slice(0, 6);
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
patchGoodsState_(goods, {
infoSearchText: results.map(function (result) {
return result.title + '\n' + result.snippet + '\n' + result.url;
}).join('\n---\n').slice(0, 4000),
infoStage: 'search-ready',
infoRoute: 3,
infoAttemptAt: new Date(),
infoNextAt: null
});
Logger.log('情報検索候補取得：' + goods.name + '（' + results.length +
'件、検索語「' + query + '」。抽出は次工程）');
} catch (e) {
patchGoodsState_(goods, {
infoStage: 'retry',
infoRoute: 2,
infoQueryIndex: queryIndex + 1,
infoAttemptAt: new Date(),
infoNextAt: minutesFromNow_(60)
});
Logger.log('情報検索失敗：' + goods.name +
'（情報は未完了のまま、次回は別の検索語） ' + e);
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
if (info.work) fields.work = info.work;
if (info.deliveryDate) fields.deliveryDate = parseDate_(info.deliveryDate);
if (info.deliveryEstimateText) fields.deliveryEstimateText = info.deliveryEstimateText;
if (info.sourceUrl) fields.sourceUrl = info.sourceUrl;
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
patchGoodsState_(goods, {
infoStage: 'retry',
infoRoute: 2,
infoQueryIndex: Number(goods.infoQueryIndex || 0) + 1,
infoAttemptAt: new Date(),
infoNextAt: minutesFromNow_(60)
});
Logger.log('情報検索抽出失敗：' + goods.name +
'（情報は未完了のまま、次回は別の検索語） ' + e);
}
}

function extractInfoFromSearch_(goods, searchText) {
var prompt = [
'次の検索結果から、対象グッズの作品名と配送・発売時期だけを抽出してください。',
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
deliveryDate: { type: 'STRING', nullable: true},
deliveryEstimateText: { type: 'STRING'},
sourceUrl: { type: 'STRING'}
},
required: ['work', 'deliveryEstimateText', 'sourceUrl']
};
var model = prop_(CONFIG_KEYS.GEMINI_MODEL) || 'gemini-2.5-flash';
var url = 'https://generativelanguage.googleapis.com/v1beta/models/' +
encodeURIComponent(model) + ':generateContent';
var response = UrlFetchApp.fetch(url, {
method: 'post', contentType: 'application/json',
headers: { 'x-goog-api-key': prop_(CONFIG_KEYS.GEMINI_API_KEY)},
payload: JSON.stringify({
contents: [{ parts: [{ text: prompt}]}],
generationConfig: {
responseMimeType: 'application/json',
responseSchema: schema,
temperature: 0, maxOutputTokens: 1024,
thinkingConfig: { thinkingBudget: 0}
}
}), muteHttpExceptions: true});
if (response.getResponseCode() < 200 || response.getResponseCode() >= 300) {
throw new Error('Gemini API ' + response.getResponseCode() + ': ' +
response.getContentText().slice(0, 300));
}
var json = JSON.parse(response.getContentText());
var text = json.candidates[0].content.parts.map(function (p) { return p.text || '';}).join('');
return JSON.parse(text);
}

/* ---------- Web検索・リンク先 ---------- */

function searchWeb_(query) {
var url = 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(query);
var response = UrlFetchApp.fetch(url, {
muteHttpExceptions: true, followRedirects: true,
headers: { 'User-Agent': 'Mozilla/5.0'}
});
if (response.getResponseCode()!== 200) {
throw new Error('検索HTTP ' + response.getResponseCode());
}
var html = response.getContentText();
var links = [];
var linkRe = /class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
var match;
while ((match = linkRe.exec(html)) && links.length < 10) {
var href = decodeHtmlEntities_(match[1]);
var uddg = href.match(/[?&]uddg=([^&]+)/);
if (uddg) href = decodeURIComponent(uddg[1]);
if (!/^https?:\/\//.test(href)) continue;
if (links.some(function (link) { return link.url === href;})) continue;
links.push({ url: href, title: stripHtml_(match[2]), snippet: ''});
}
var snippets = [];
var snippetRe = /class="result__snippet"[^>]*>([\s\S]*?)<\/a>/gi;
while ((match = snippetRe.exec(html)) && snippets.length < 10) {
snippets.push(stripHtml_(match[1]));
}
links.forEach(function (link, index) { link.snippet = snippets[index] || '';});
return links;
}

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
if (!/^https?:\/\//i.test(url) || seen[url]) continue;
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
if (to === '' || to === null || to === undefined) return;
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

if (exact) {
// 状態は後戻りさせない（到着済を配送待ちに戻さない）
if (statusRank_(exact.status) > statusRank_(status)) delete fields.status;
if (options.pastScan && exact.status === 'arrived') {
Logger.log('変更なし：' + exact.name + '（到着済みのため過去走査では更新しません）');
return;
}
var diffs = patchGoodsDiffs_(exact, fields);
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
logGoodsDiffs_(exact.name, diffs, 'メールから新しい情報がありません');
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
deliveryEstimateText: String(item.deliveryEstimateText || extracted.deliveryEstimateText || '').trim()
};
if (item.price!== null && item.price!== undefined) fields.price = Number(item.price);
if (item.quantity) fields.quantity = Number(item.quantity);
if (item.imageCandidates && item.imageCandidates.length) fields.imageCandidates = item.imageCandidates;
var purchaseDate = parseDate_(extracted.purchaseDate) ||
(extracted.mailType === 'order'? message.getDate(): null);
if (purchaseDate) fields.purchaseDate = purchaseDate;
if (deliveryDate) fields.deliveryDate = deliveryDate;
var saleStartAt = parseDate_(item.saleStartAt);
if (saleStartAt) fields.saleStartAt = saleStartAt;
if (status === 'arrived') fields.arrivedAt = message.getDate();
// 空文字は既存値を上書きしないよう落とす
Object.keys(fields).forEach(function (key) {
if (fields[key] === '') delete fields[key];
});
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
var lower = new Date(now.getTime() - 24 * 60 * 60 * 1000);
var goodsList = firestoreQueryRange_('goods', target.field, lower, upper);
for (var gi = 0; gi < goodsList.length; gi++) {
var goods = goodsList[gi];
if (goods.deletedAt) continue;
if (target.statuses.indexOf(goods.status) === -1) continue;
var eventAt = goods[target.field];
if (!(eventAt instanceof Date)) continue;
if (subtractLead_(eventAt, target.lead) > now) continue;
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
var result = firestoreFetch_(firestoreBase_() + '/' + collection + '?pageSize=300',
{ method: 'get'});
if (!result ||!result.documents) return [];
return result.documents.map(decodeDocument_);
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
