# Goods Log — Apps Script（裏側）

アプリを開いていなくても、5分おきにGmailの注文・発送・到着メールを確認して
Goods Log（Firestore）へ反映し、通知時刻になったらスマホへ通知する作業員です。
PCのWebには通知しません（`platform: "smartphone"` の端末だけに送ります）。

## できること

- 5分おきトリガー（`runGoodsLogWorker`）
  - 通知確認は5分おきで優先。重い工程は1回の実行で1つだけ
  - メール → 画像 → 情報 → 過去メールを公平に回し、新着・再試行メールがGemini枠を占有して補完を止めない。新着と再試行も交互に試す
  - 日常裏処理は `GEMINI_WORKER_MODEL`（未設定なら `gemini-3.5-flash-lite`）を使い、Gemini呼び出しは1日144回・10分に1回まで
  - `GEMINI_MODEL` は手動登録・高精度判定用。`gemini-4-hydrogen` のように旧モデルが設定されていても、モデル一覧で同系統の後継（現在は `gemini-helium`）を確認できたら、`GEMINI_MODEL` プロパティ自体を後継IDへ更新し、ログに旧→新を出す。workerも明示設定がある場合は同様に更新し、未設定時は解決済み値をキャッシュする
  - モデル一覧の確認は1日1回程度。既知対応とモデル説明の succeeding / replaces / 後継などの表記で連鎖解決し、Carbon・Neonなど別系統、preview / live / 画像・音声専用へは飛ばない
  - 一覧取得に失敗した場合はプロパティを書き換えず、前回解決値または設定値を使い、処理を止めない
  - 日常workerはFlash-Lite系統の後継だけを追い、Heliumへ勝手に上げない
  - 429の場合は未完了項目を捨てずに回復後再開する。指定がなければ10分、連続時は20分・40分・最大60分まで伸ばす（最低1時間は止めない）。Google検索連携だけの429は検索工程だけを休止し、メール抽出・画像判定・情報抽出は止めない。ログには秘密情報を出さず、`quotaId` / `quotaValue` / `retryDelay` など原因特定に必要な部分を出す
  - 503の場合は対象工程と次回時刻をログに出し、メール再試行間隔は30分→2時間→12時間→24時間と段階的に延ばす
  - 検索はまずBing / Yahoo! JAPAN / DuckDuckGo Liteの検索結果ページを直接読み（Gemini枠を使わない）、候補が取れない場合だけGeminiのGoogle検索連携へ回す。出典URLから商品ページと画像候補を取得する
  - Gemini APIで商品名・作品・値段・注文番号・配送予定などを抽出
  - 曖昧な配送時期（例: 2027年2月上旬）は日付を作らず文字のまま保存
  - 販売開始 / 配送予定 / 現地予定の通知（リードタイムはユーザー設定）
  - 新着も通知もなければ数秒で終了し、無料枠90分/日を守る
    （その日の実行が75分を超えたら15分に1回へ間引く）
- 重複判定: メールID / 注文番号 / 商品URL / 商品名
  - 注文番号またはURL＋名前が一致 → 既存カードを更新（状態は後戻りさせない）
  - 名前だけ一致など曖昧 → 勝手に統合・削除せず `pendingConfirmations` に
    「確認 / 同じ商品が登録されています」として保存し、アプリ側で選んでもらう
  - 同じ注文番号でも名前が違えば、同じ注文の別商品として新規登録
- 過去メール走査 `scanPastUndeliveredMail()`（手動実行）
  - 未到着のものだけ取り込む。到着済みメールは取り込まない
  - 1回1通ずつ。続きはカーソルから再開する
- 手動確認 `testOneGoodsLogStage()`（手動実行）
  - 通知を優先し、その後はメール・画像・情報・過去メールのローテーションで進められる工程を1つだけ実行する
  - 10分間隔は手動確認では待たないが、1日144回上限と429休止は守る
- 最新メール優先
  - まとめ発送などで注文番号・購入日・配送時期が変わったら最新値へ更新する
  - 古い過去メールは空欄補完だけに使い、新しい値を巻き戻さない

## 取り込みデータを消してやり直す

Apps Scriptで `resetImportedGoodsAndReimport()` を1回手動実行する。
アプリ画面にリセットボタンはない。

実行すると、まず対象件数と判定をログへ出し、
`users/{USER_UID}/resetBackups/{日時}/` 配下へ復元用バックアップを保存する。
バックアップが全件確認できるまで削除は開始しない。途中失敗時は通常workerを止めたままにし、
同じ関数を再実行すると同じバックアップから続きを行う。既存バックアップは上書きしない。

削除・初期化するもの:

- `sourceMailId` があるメール由来グッズ
- `processedMails` 全件
- `pendingConfirmations` 全件
- 過去メール走査カーソル・完了印、工程ローテーション位置、`LAST_GMAIL_CHECK_EPOCH`

残すもの:

- 手動登録グッズ
- `sourceMailId` がなく、メール由来か判定が曖昧なグッズ（件数をログへ出す）
- リンク置き場、設定、デバイス、ログイン
- Script Propertiesの秘密情報・モデル設定
- Gemini使用回数と429休止（枠管理のため0へ戻さない）

完了後は、次回workerからメール → 画像 → 情報 → 過去メールの順で再取込・補完する。
開いている端末のローカルキャッシュが削除済みメール由来グッズを戻さないよう、
`settings/app` にリセット印を保存し、アプリ側でメール由来のローカルグッズだけを取り除く。


## 初期設定

1. [Apps Script](https://script.google.com/) で新規プロジェクトを作り、
   `Code.gs` の中身を貼り付ける。プロジェクトのタイムゾーンは Asia/Tokyo。
2. 左メニュー「プロジェクトの設定」→「スクリプト プロパティ」に下表を設定する。
3. 関数 `setup()` を1回実行する（Gmail等の許可ダイアログが出るので許可する）。
   5分おきトリガーが作られる。
4. 関数 `validateConfig()` を実行し、ログで接続OKを確認する。
5. 必要なら `scanPastUndeliveredMail()` を、完了ログが出るまで繰り返し実行する。

### Script Properties 一覧

秘密情報はコードに書かず、ここにだけ入れる。GitHubにも上げない。

| キー | 必須 | 内容 |
|---|---|---|
| `FIREBASE_PROJECT_ID` | ○ | FirebaseプロジェクトID |
| `USER_UID` | ○ | Firebase Authenticationの自分のUID |
| `SERVICE_ACCOUNT_EMAIL` | ○ | サービスアカウントのメールアドレス |
| `SERVICE_ACCOUNT_PRIVATE_KEY` | ○ | サービスアカウントの秘密鍵（`-----BEGIN PRIVATE KEY-----` から。改行は `\n` のままで可） |
| `GEMINI_API_KEY` | ○ | Gemini APIキー |
| `GEMINI_MODEL` | - | 手動・高精度用の基準モデル。既定 `gemini-2.5-flash`。同系統の最新後継へ自動追従する |
| `GEMINI_WORKER_MODEL` | - | 日常裏処理用の基準モデル。未設定なら `gemini-3.5-flash-lite`。Flash-Lite系統の後継だけへ自動追従する |
| `TIME_ZONE` | - | 既定 `Asia/Tokyo` |
| `PAST_SCAN_DAYS` | - | 過去走査の範囲（日）。既定 `180` |
| `LAST_GMAIL_CHECK_EPOCH` | - | 自動管理。触らない |
| `PAST_SCAN_BEFORE_EPOCH` | - | 自動管理。過去走査の続き位置 |
| `RUNTIME_DATE` / `RUNTIME_MS_TODAY` | - | 自動管理。その日の実行時間 |
| `GEMINI_USAGE_*` | - | 自動管理。モデル別の本日呼び出し回数・最終呼び出し・429休止期限 |
| `GEMINI_*_RESOLVED*` / `GEMINI_MODELS_CHECKED_AT` | - | 自動管理。最新後継の解決値とモデル一覧の最終確認時刻 |
| `WORKER_NEXT_CATEGORY` / `WORKER_NEXT_MAIL_KIND` | - | 自動管理。公平な工程ローテーションの続き位置 |
| `RESET_*` | - | 自動管理。取り込みリセットの進行状態と直近バックアップID |

サービスアカウントには Firestore 書き込みと FCM 送信ができる権限が要る
（例: Cloud Datastore ユーザー + Firebase Cloud Messaging 管理者、または編集者）。
鍵JSONをダウンロードし、`client_email` と `private_key` を上表へ入れる。

## Firestoreの形（フロント側との契約）

すべて `users/{USER_UID}/` の下。

### `goods/{goodsId}`

| フィールド | 内容 |
|---|---|
| `name` / `work` / `price` / `quantity` | 商品名・作品・値段（円）・個数 |
| `purchaseMethod` | `online`（メール由来は常に通販）/ `local` |
| `status` | `planned` 予定 / `waiting` 配送待ち / `purchased` 購入済 / `arrived` 到着済 |
| `saleStartAt` | 販売開始（timestamp） |
| `purchaseDate` | 購入日（timestamp） |
| `deliveryDate` | 配送予定日（確定した時だけ timestamp） |
| `deliveryEstimateText` | 曖昧な配送時期の表記（例: 2027年2月上旬） |
| `localDateTime` / `place` | 現地の日時・場所（フロント側で入れる） |
| `shop` / `orderNumber` / `sourceUrl` / `imageUrl` / `sourceMailId` | 店・注文番号・商品URL・画像URL・元メールID |
| `arrivedAt` | 到着日時 |
| `notificationSent` | `{ saleStart: timestamp, delivery: timestamp, local: timestamp }` 送信済み印 |
| `deletedAt` | ゴミ箱行きなら timestamp（通知・重複判定から外れる） |
| `createdAt` / `updatedAt` | 作成・更新日時 |

### `settings/app`

```json
{
  "notificationsEnabled": true,
  "notificationLead": {
    "saleStart": { "years": 0, "months": 0, "days": 0, "hours": 1, "minutes": 0 },
    "delivery":  { "years": 0, "months": 0, "days": 1, "hours": 0, "minutes": 0 },
    "local":     { "years": 0, "months": 0, "days": 1, "hours": 0, "minutes": 0 }
  }
}
```

リードタイムは「イベント時刻の何前か」。年/月/日/時/分まで指定できる。
「前日20:00」のような指定は、フロント側でイベント時刻との差に換算して保存するか、
イベント側に通知時刻を持たせる形へ寄せる（現状は差分方式）。

### `devices/{deviceId}`

```json
{ "fcmToken": "...", "platform": "smartphone", "notificationsEnabled": true }
```

スマホのPWAで通知許可を取り、FCMトークンをここへ保存する。
PCは登録しない（登録しても `platform` が smartphone でなければ送らない）。
無効になったトークンは自動で `notificationsEnabled: false` にする。

### `pendingConfirmations/{id}`

重複が曖昧な時の確認待ち。`type: "duplicate"`, `status: "pending"`,
`existingGoodsId`, `candidate`（登録しようとした内容）, `mailId` を持つ。
アプリ側で「既存を更新 / 別に登録」を選んだら、このドキュメントを処理済みにすること。

### `processedMails/{mailId}`

処理済みメールの記録。同じメールを二度取り込まないため。
Gemini抽出に失敗したメールは、間隔を空けて再試行する。429や上限待ちでは試行回数を進めず、未完了のまま残す。

### `resetBackups/{backupId}`

取り込みリセット前の目録と、`goods` / `processedMails` / `pendingConfirmations`
配下の各ドキュメントのコピー。削除前に全件保存・確認する。

### `links/{linkId}`

ホーム下部のリンク置き場。`url` / `title` / `folder` / `account` / `kind` / `memo` /
`domain` / `previewImage` / `previewStatus` を持つ。既存の所有者ルールで同期できる。

## 注意

- Gmail反映と通知は、5分間隔のため最大5分ほど遅れることがある。Gemini工程は10分に1回まで。
- 低解像度の画像候補だけでは画像完了にせず、別の検索語・出典で再試行する。
- 配送予定が曖昧な表記（2月上旬など）の間は通知できない。日付が確定したら通知対象になる。
- 通知はイベント時刻の24時間前より古いものは送らない（溜まった分を一斉送信しない）。
- メール検索は件名・本文のキーワード（注文/発送/配送/配達/お届け/到着など）で行う。
  関係ないメールはGemini判定で除外されるが、キーワードに当たらない注文メールは拾えない。
