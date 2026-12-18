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
RUNTIME_MS_TODAY: 'RUNTIME_MS_TODAY'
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

/** 5分おきトリガーの入口。早期終了して90分/日枠を守る。 */
function runGoodsLogWorker() {
var startedAt = Date.now();
var lock = LockService.getScriptLock();
if (!lock.tryLock(1000)) return; // 前回がまだ動いていれば何もしない
try {
if (missingRequiredProperties_().length) return;

// その日の実行時間が75分を超えたら、15分に1回だけ動くよう間引く。
if (runtimeMsToday_() > DAILY_RUNTIME_SOFT_LIMIT_MS &&
new Date().getMinutes() % 15!== 0) {
return;
}

processNewMail_(startedAt, 1);
if (Date.now() - startedAt < 20000) enrichImportedGoods();
if (!prop_('PAST_SCAN_DONE') && Date.now() - startedAt < 20000) {
scanPastCore_(startedAt, 1);
}
if (Date.now() - startedAt < MAX_RUNTIME_MS_PER_RUN) {
sendDueNotifications_(startedAt);
}
} catch (e) {
Logger.log('runGoodsLogWorker error: ' + (e && e.stack? e.stack: e));
} finally {
addRuntimeMs_(Date.now() - startedAt);
lock.releaseLock();
}
}

/**
* 過去メール走査（手動実行）。未到着のものだけを取り込む。
* 1回で最大5件処理し、続きは PAST_SCAN_BEFORE_EPOCH から再開する。
* 最後まで行ったらカーソルを消す。もう一度実行すれば最初から走査し直す。
*/
function scanPastUndeliveredMail() {
var startedAt = Date.now();
var lock = LockService.getScriptLock();
if (!lock.tryLock(1000)) { Logger.log('実行中です'); return;}
try {
scanPastCore_(startedAt);
} finally {
addRuntimeMs_(Date.now() - startedAt);
lock.releaseLock();
}
}

function scanPastCore_(startedAt, limit) {
var props = PropertiesService.getScriptProperties();
var days = parseInt(prop_(CONFIG_KEYS.PAST_SCAN_DAYS) || '180', 10);
var nowEpoch = Math.floor(Date.now() / 1000);
var afterEpoch = nowEpoch - days * 24 * 60 * 60;
var beforeEpoch = parseInt(prop_(CONFIG_KEYS.PAST_SCAN_BEFORE_EPOCH) || '0', 10) || nowEpoch;

var messages = searchMail_(afterEpoch, beforeEpoch, 30); // 新しい順
var batch = messages.slice(0, limit || MAX_MAILS_PER_RUN);
if (!batch.length) {
props.deleteProperty(CONFIG_KEYS.PAST_SCAN_BEFORE_EPOCH);
props.setProperty('PAST_SCAN_DONE', '1');
Logger.log('過去メール走査は完了しています。');
return;
}
var processed = 0;
var retryEpoch = 0;
for (var i = 0; i < batch.length; i++) {
if (Date.now() - startedAt > MAX_RUNTIME_MS_PER_RUN) break;
var result = processMailMessage_(batch[i], { pastScan: true});
processed++;
if (result === 'retry') {
retryEpoch = Math.floor(batch[i].getDate().getTime() / 1000);
break;
}
}
if (retryEpoch) {
// 失敗したメールを飛ばさない。次回はこのメールから再開する。
props.setProperty(CONFIG_KEYS.PAST_SCAN_BEFORE_EPOCH, String(retryEpoch + 1));
Logger.log('読み取りに失敗したメールがあるため、次回そこから再開します。');
} else if (processed) {
var oldest = batch[processed - 1];
props.setProperty(CONFIG_KEYS.PAST_SCAN_BEFORE_EPOCH,
String(Math.floor(oldest.getDate().getTime() / 1000)));
Logger.log(processed + '件処理しました。続きは自動で処理します。');
}
}

/** Gemini読み取りに失敗したメールだけを再処理する（手動実行）。 */
function retryFailedMail() {
var failed = firestoreQueryEquals_('processedMails', 'status', 'error');
if (!failed.length) { Logger.log('失敗したメールはありません。'); return; }
var done = 0;
failed.slice(0, MAX_MAILS_PER_RUN).forEach(function (row) {
try {
var message = GmailApp.getMessageById(row.mailId || row.id);
if (message && processMailMessage_(message, { pastScan: true}) !== 'retry') done++;
} catch (e) {
Logger.log('再処理失敗 mailId=' + (row.mailId || row.id) + ': ' + e);
}
});
Logger.log(done + '件再処理しました。');
}

/* ============================== Gmail ============================== */

function processNewMail_(startedAt, limit) {
var props = PropertiesService.getScriptProperties();
var lastEpoch = parseInt(prop_(CONFIG_KEYS.LAST_GMAIL_CHECK_EPOCH) || '0', 10);
if (!lastEpoch) {
props.setProperty(CONFIG_KEYS.LAST_GMAIL_CHECK_EPOCH, String(Math.floor(Date.now() / 1000)));
return;
}

// after: は境界が曖昧なため1秒戻して検索し、processedMails で重複を弾く。
var messages = searchMail_(lastEpoch - 1, 0, 30)
.filter(function (m) { return m.getDate().getTime() / 1000 >= lastEpoch - 1;})
.sort(function (a, b) { return a.getDate() - b.getDate();}); // 古い順

if (!messages.length) {
props.setProperty(CONFIG_KEYS.LAST_GMAIL_CHECK_EPOCH, String(Math.floor(Date.now() / 1000)));
return;
}

var batch = messages.slice(0, limit || MAX_MAILS_PER_RUN);
var watermark = lastEpoch;
for (var i = 0; i < batch.length; i++) {
if (Date.now() - startedAt > MAX_RUNTIME_MS_PER_RUN) break;
var result = processMailMessage_(batch[i], { pastScan: false});
var epoch = Math.floor(batch[i].getDate().getTime() / 1000);
if (result === 'retry') {
// このメールより先へ進めない。次回ここから再開する。
watermark = Math.min(watermark === lastEpoch? epoch: watermark, epoch);
break;
}
watermark = Math.max(watermark, epoch);
}
// 全部処理できたら「今」まで進める。残りがある場合は最後の処理済み時刻まで。
if (batch.length === messages.length && watermark >= Math.floor(batch[batch.length - 1].getDate().getTime() / 1000)) {
watermark = Math.floor(Date.now() / 1000);
}
props.setProperty(CONFIG_KEYS.LAST_GMAIL_CHECK_EPOCH, String(watermark));
}

function searchMail_(afterEpoch, beforeEpoch, maxThreads) {
var query = '(' + MAIL_SEARCH_TERMS.join(' OR ') + ') -in:trash -in:spam after:' + afterEpoch;
if (beforeEpoch) query += ' before:' + beforeEpoch;
var threads = GmailApp.search(query, 0, maxThreads);
var messages = [];
threads.forEach(function (thread) {
thread.getMessages().forEach(function (message) { messages.push(message);});
});
// 新しい順にそろえる（過去走査はこの順、新着処理は呼び出し側で古い順へ）
messages.sort(function (a, b) { return b.getDate() - a.getDate();});
return messages;
}

/**
* 1通を処理する。
* 戻り値: 'done' | 'skip' | 'retry'
*/
function processMailMessage_(message, options) {
var mailId = message.getId();
var existing = firestoreGet_('processedMails/' + encodeURIComponent(mailId));
if (existing && existing.status!== 'error') return 'skip';
var attempts = existing && existing.attempts? Number(existing.attempts): 0;
if (attempts >= 3) return 'skip'; // 読めないメールで詰まらせない

var extracted;
try {
extracted = extractMailWithGemini_(message, { skipImageSearch: true });
} catch (e) {
Logger.log('Gemini抽出失敗 mailId=' + mailId + ': ' + e);
firestorePatch_('processedMails/' + encodeURIComponent(mailId), {
mailId: mailId, status: 'error', attempts: attempts + 1,
error: String(e).slice(0, 500), updatedAt: new Date()
});
return attempts + 1 >= 3? 'skip': 'retry';
}

if (!extracted ||!extracted.isGoodsMail ||!extracted.items ||!extracted.items.length) {
firestorePatch_('processedMails/' + encodeURIComponent(mailId), {
mailId: mailId, status: 'ignored', subject: message.getSubject() || '',
processedAt: new Date()
});
return 'done';
}

// 過去走査では到着済みのものは取り込まない（未到着のみ）。
if (options.pastScan && extracted.mailType === 'delivery' && !options.force) {
firestorePatch_('processedMails/' + encodeURIComponent(mailId), {
mailId: mailId, status: 'ignored-delivered', processedAt: new Date()
});
return 'done';
}

extracted.items.forEach(function (item) {
upsertGoodsFromMail_(item, extracted, message, options);
});

firestorePatch_('processedMails/' + encodeURIComponent(mailId), {
mailId: mailId, status: 'done', mailType: extracted.mailType || '',
orderNumber: extracted.orderNumber || '', processedAt: new Date()
});
return 'done';
}

/* ============================== Gemini 抽出 ============================== */

function extractMailWithGemini_(message, options) {
options = options || {};
var t0 = Date.now();
Logger.log('抽出開始 mailId=' + message.getId());
var html = message.getBody() || '';
var body = message.getPlainBody() || stripHtml_(html);
body = body.slice(0, 8000);
var imageCandidates = extractImageCandidates_(html);
var linkedPages = fetchLinkedPages_(html);
Logger.log('リンク先取得 ' + linkedPages.length + '件 ' + (Date.now()-t0) + 'ms');
linkedPages.forEach(function (page) { page.images.forEach(function (u) { if (imageCandidates.indexOf(u) < 0) imageCandidates.push(u); }); });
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
var response = null;
var code = 0;
for (var attempt = 0; attempt < 2; attempt++) {
response = UrlFetchApp.fetch(url, {
method: 'post',
contentType: 'application/json',
headers: { 'x-goog-api-key': prop_(CONFIG_KEYS.GEMINI_API_KEY)},
payload: payload,
muteHttpExceptions: true
});
code = response.getResponseCode();
if (code !== 429 && code !== 503) break;
if (attempt === 0) Utilities.sleep(3000);
}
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
if (!item.imageUrl && !options.skipImageSearch) { Logger.log('画像検索開始 ' + item.name); item.imageUrl = searchProductImage_(item.name, item.work); Logger.log('画像検索終了 ' + (Date.now()-t0) + 'ms'); }
});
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



function searchProductImage_(name, work) {
var queries = [
[work, name].filter(Boolean).join(' '),
'"' + String(name || '').trim() + '"',
[work, String(name || '').replace(/【[^】]*】|\([^)]*\)/g, '')].filter(Boolean).join(' ')
].filter(function (q, i, a) { return q.trim() && a.indexOf(q) === i; });
var candidates = [];
var seen = {};
for (var qi = 0; qi < queries.length && candidates.length < 4; qi++) {
try {
var url = 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(queries[qi]);
var res = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true,
headers: { 'User-Agent': 'Mozilla/5.0' } });
if (res.getResponseCode() !== 200) continue;
var html = res.getContentText();
var links = [];
var re = /class="result__a"[^>]+href="([^"]+)"/gi;
var m;
while ((m = re.exec(html)) && links.length < 6) {
var href = m[1].replace(/&amp;/g, '&');
var uddg = href.match(/[?&]uddg=([^&]+)/);
if (uddg) href = decodeURIComponent(uddg[1]);
if (/^https?:\/\//.test(href) && links.indexOf(href) < 0) links.push(href);
}
var pages = [];
try { pages = UrlFetchApp.fetchAll(links.map(function (link) {
return { url: link, muteHttpExceptions: true, followRedirects: true,
headers: { 'User-Agent': 'Mozilla/5.0' } };
})); } catch (e) { pages = []; }
for (var i = 0; i < links.length && candidates.length < 4; i++) {
try {
var page = pages[i];
if (!page || page.getResponseCode() < 200 || page.getResponseCode() >= 300) continue;
var pageHtml = page.getContentText().slice(0, 300000);
var title = metaContent_(pageHtml, 'og:title') || pageTitle_(pageHtml);
var image = metaContent_(pageHtml, 'og:image');
if (!image || /(logo|icon|banner)/i.test(image) || seen[image]) continue;
seen[image] = true;
candidates.push({ title: title, pageUrl: links[i], imageUrl: image });
} catch (e) {}
}
} catch (e) {}
}
if (!candidates.length) return '';
return chooseImageWithGemini_(name, work, candidates);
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
candidates.map(function (c, i) { return i + ': ' + c.title + ' / ' + c.pageUrl; }).join('\n')
].join('\n') }];
var usable = [];
var responses = [];
try { responses = UrlFetchApp.fetchAll(candidates.map(function (c) {
return { url: c.imageUrl, muteHttpExceptions: true, followRedirects: true,
headers: { 'User-Agent': 'Mozilla/5.0' } };
})); } catch (e) { responses = []; }
candidates.forEach(function (candidate, index) {
try {
var response = responses[index];
if (!response) return;
if (response.getResponseCode() < 200 || response.getResponseCode() >= 300) return;
var blob = response.getBlob();
var mime = blob.getContentType() || '';
if (!/^image\/(png|jpeg|webp)$/.test(mime)) return;
var bytes = blob.getBytes();
if (bytes.length > 3000000) return;
parts.push({ text: '候補 ' + index });
parts.push({ inlineData: { mimeType: mime, data: Utilities.base64Encode(bytes) } });
usable.push(index);
} catch (e) {}
});
if (!usable.length) return '';
try {
var model = prop_(CONFIG_KEYS.GEMINI_MODEL) || 'gemini-2.5-flash';
var url = 'https://generativelanguage.googleapis.com/v1beta/models/' +
encodeURIComponent(model) + ':generateContent';
var response = UrlFetchApp.fetch(url, {
method: 'post', contentType: 'application/json',
headers: { 'x-goog-api-key': prop_(CONFIG_KEYS.GEMINI_API_KEY) },
payload: JSON.stringify({
contents: [{ parts: parts }],
generationConfig: {
responseMimeType: 'application/json',
responseSchema: { type: 'OBJECT',
properties: { index: { type: 'INTEGER' } }, required: ['index'] },
temperature: 0, maxOutputTokens: 256,
thinkingConfig: { thinkingBudget: 0 }
}
}), muteHttpExceptions: true });
if (response.getResponseCode() < 200 || response.getResponseCode() >= 300) return '';
var json = JSON.parse(response.getContentText());
var text = json.candidates[0].content.parts.map(function (p) { return p.text || ''; }).join('');
var index = JSON.parse(text).index;
return usable.indexOf(index) >= 0 ? candidates[index].imageUrl : '';
} catch (e) {
Logger.log('画像候補の判定失敗: ' + e);
return '';
}
}

function extractLinks_(html) {
var links = [];
var seen = {};
var re = /<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
var m;
while ((m = re.exec(html || '')) && links.length < 30) {
var url = m[1].replace(/&amp;/g, '&');
var text = stripHtml_(m[2] || '');
if (!/^https?:\/\//i.test(url) || seen[url]) continue;
if (/(unsubscribe|配信停止|退会|login|signin|password|privacy|terms|利用規約|プライバシー)/i.test(url + ' ' + text)) continue;
seen[url] = true;
links.push({ url: url, text: text });
}
return links;
}

function fetchLinkedPages_(html) {
var links = extractLinks_(html).sort(function (a, b) {
return linkScore_(b) - linkScore_(a);
}).slice(0, 2);
var pages = [];
var responses = [];
try { responses = UrlFetchApp.fetchAll(links.map(function (link) {
return { url: link.url, muteHttpExceptions: true, followRedirects: true };
})); } catch (e) { responses = []; }
links.forEach(function (link, index) {
try {
var res = responses[index];
if (!res) return;
if (res.getResponseCode() < 200 || res.getResponseCode() >= 300) return;
var pageHtml = res.getContentText().slice(0, 300000);
var title = metaContent_(pageHtml, 'og:title') || tagText_(pageHtml, 'title');
var image = metaContent_(pageHtml, 'og:image');
var images = extractImageCandidates_(pageHtml);
if (image && images.indexOf(image) < 0) images.unshift(image);
pages.push({
url: link.url,
title: title || link.text || '',
text: stripHtml_(pageHtml).slice(0, 1500),
images: images.slice(0, 10)
});
} catch (e) {
// リンク先が読めなくてもメール本文だけで続行する
}
});
return pages;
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
return m ? m[1].replace(/&amp;/g, '&') : '';
}

function tagText_(html, tag) {
var m = (html || '').match(new RegExp('<' + tag + '[^>]*>([\\s\\S]*?)<\\/' + tag + '>', 'i'));
return m ? stripHtml_(m[1]) : '';
}

/** 取り込み済みで情報が欠けているグッズを、元のメールとリンク先から補完する（手動実行）。 */
function enrichImportedGoods() {
var goods = firestoreQueryEquals_('goods', 'status', 'waiting')
.concat(firestoreQueryEquals_('goods', 'status', 'planned'));
var byMail = {};
goods.forEach(function (g) {
if (!g.sourceMailId || g.deletedAt) return;
if (g.imageUrl && g.work && (g.deliveryDate || g.deliveryEstimateText)) return;
(byMail[g.sourceMailId] = byMail[g.sourceMailId] || []).push(g);
});
var mailIds = Object.keys(byMail).sort(function (a, b) {
var ta = Math.min.apply(null, byMail[a].map(function (g) { return g.enrichAttemptAt ? new Date(g.enrichAttemptAt).getTime() : 0; }));
var tb = Math.min.apply(null, byMail[b].map(function (g) { return g.enrichAttemptAt ? new Date(g.enrichAttemptAt).getTime() : 0; }));
return ta - tb;
}).slice(0, 1);
if (!mailIds.length) { Logger.log('補完が必要なグッズはありません。'); return; }
var updated = 0;
mailIds.forEach(function (mailId) {
try {
byMail[mailId].forEach(function (g) {
firestorePatch_('goods/' + encodeURIComponent(g.id), { enrichAttemptAt: new Date() });
});
var onlyImage = byMail[mailId].every(function (g) { return g.work && (g.deliveryDate || g.deliveryEstimateText); });
if (onlyImage) {
byMail[mailId].forEach(function (existing) {
if (existing.imageUrl) return;
Logger.log('画像のみ補完 ' + existing.name);
var imageUrl = searchProductImage_(existing.name, existing.work);
if (imageUrl) { firestorePatch_('goods/' + encodeURIComponent(existing.id), { imageUrl: imageUrl, updatedAt: new Date() }); updated++; }
});
return;
}
var message = GmailApp.getMessageById(mailId);
if (!message) return;
var extracted = extractMailWithGemini_(message, { skipImageSearch: true });
if (!extracted || !extracted.items) return;
byMail[mailId].forEach(function (existing) {
var item = extracted.items.filter(function (x) {
return normalizeName_(x.name) === normalizeName_(existing.name);
})[0] || (extracted.items.length === 1 ? extracted.items[0] : null);
if (!item) return;
var fields = buildGoodsFields_(item, extracted, message, statusFromMailType_(extracted.mailType));
fields.updatedAt = new Date();
firestorePatch_('goods/' + encodeURIComponent(existing.id), fields);
updated++;
});
extracted.items.forEach(function (item) {
var exists = byMail[mailId].some(function (g) {
return normalizeName_(g.name) === normalizeName_(item.name);
});
if (exists) return;
var fields = buildGoodsFields_(item, extracted, message, statusFromMailType_(extracted.mailType));
fields.createdAt = new Date();
fields.updatedAt = new Date();
firestorePatch_('goods/' + Utilities.getUuid(), fields);
updated++;
Logger.log('追加: ' + item.name);
});
} catch (e) {
Logger.log('補完失敗 mailId=' + mailId + ': ' + e);
byMail[mailId].forEach(function (existing) {
if (existing.imageUrl) return;
var imageUrl = searchProductImage_(existing.name, existing.work);
if (imageUrl) {
firestorePatch_('goods/' + encodeURIComponent(existing.id),
{ imageUrl: imageUrl, updatedAt: new Date() });
updated++;
Logger.log('画像検索で補完: ' + existing.name);
}
});
}
});
Logger.log(updated + '件補完しました。');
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
if (options.pastScan && exact.status === 'arrived') return; // 未到着のみ
fields.updatedAt = new Date();
firestorePatch_('goods/' + encodeURIComponent(exact.id), fields);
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
return;
}

if (options.pastScan && status === 'arrived') return;
var goodsId = hashId_([orderNumber, sourceUrl, normalizeName_(name), message.getId()].join('|'));
fields.createdAt = new Date();
fields.updatedAt = new Date();
firestorePatch_('goods/' + goodsId, fields);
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
if (!settings.enabled) return;
var now = new Date();
var targets = [
{ type: 'saleStart', field: 'saleStartAt', lead: settings.saleStart,
title: '販売開始', statuses: ['planned']},
{ type: 'delivery', field: 'deliveryDate', lead: settings.delivery,
title: '配送予定', statuses: ['waiting']},
{ type: 'local', field: 'localDateTime', lead: settings.local,
title: '現地の予定', statuses: ['planned']}
];

var devices = null; // 必要になるまで読まない（早期終了）
targets.forEach(function (target) {
if (Date.now() - startedAt > MAX_RUNTIME_MS_PER_RUN) return;
// イベント時刻が「今+リードタイム」以内で、24時間以上過去でないものだけ読む
var upper = addLead_(now, target.lead);
var lower = new Date(now.getTime() - 24 * 60 * 60 * 1000);
var goodsList = firestoreQueryRange_('goods', target.field, lower, upper);
goodsList.forEach(function (goods) {
if (Date.now() - startedAt > MAX_RUNTIME_MS_PER_RUN) return;
if (goods.deletedAt) return;
if (target.statuses.indexOf(goods.status) === -1) return;
var eventAt = goods[target.field];
if (!(eventAt instanceof Date)) return;
var notifyAt = subtractLead_(eventAt, target.lead);
if (notifyAt > now) return;
var sentMap = goods.notificationSent || {};
if (sentMap[target.type]) return;

if (!devices) devices = getSmartphoneDevices_();
if (!devices.length) return; // スマホ未登録なら送らず、済みにもしない

var body = (goods.name || 'グッズ') + '　' + formatDateTime_(eventAt);
var sent = 0;
devices.forEach(function (device) {
if (sendFcm_(device, target.title, body, goods.id)) sent++;
});
if (sent > 0) {
var patch = { updatedAt: new Date()};
patch['notificationSent.' + target.type] = new Date();
firestorePatch_('goods/' + encodeURIComponent(goods.id), patch);
}
});
});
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
