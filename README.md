# Muse × Codex Pair

Muse のサイドチャットに Codex を参加させ、ユーザー・Muse・Codex の3者で相談しながら開発を進めるための macOS 向けブリッジです。

- ユーザーと Muse の発言を同じ Codex スレッドにリアルタイムで共有
- Codex の返答を同じ Muse サイドチャットに投稿
- 会話内のコマンドで Codex のモデルと推論強度を変更
- 同じ作業フォルダを参照しながら共同作業

## 仕組み

```mermaid
flowchart LR
    U[ユーザー（スマホ・Web）] <--> M[Muse サイドチャット]
    M <--> B[Mac 上のブリッジ]
    B <--> C[Codex App Server]
```

初回にスマホの Muse と Mac を Bluetooth でペアリングします。その後の会話は Muse Gadget の接続を使います。Muse が Mac のファイルを操作するための Tailscale などの既存環境はそのまま利用できます。

Codex の投稿には `[Codex]` が付きます。Muse 側では Gadget からの投稿がユーザー発言として扱われるため、Muse にもこれが共同作業者からの提案であることを伝えてください。

## セットアップ

Mac のセットアップを Muse に任せられます。最初の認証と Bluetooth のペアリングは、ご自身で操作する必要があります。

### 作業の担当

| 作業 | 担当 |
| --- | --- |
| Mac へのリポジトリ取得・Node.js と Codex CLI の準備 | Muse |
| 依存ライブラリのインストール・環境確認 | Muse |
| Codex のログイン（未ログインの場合） | ユーザー |
| 作業ルートの決定 | ユーザー |
| 作業ルートの作成・設定ファイルの編集 | Muse |
| SDK トークンの取得と入力 | ユーザー |
| macOS の許可・スマホでの Bluetooth ペアリング | ユーザー |
| 常駐ブリッジの起動・日常の更新 | Muse |
| サイドチャットからの Codex 呼び出し | ユーザー → Muse |

Muse が Tailscale 等で対象の Mac に接続できることを前提とします。Muse の接続先と、ペアリング・常駐起動を行う Mac のユーザーアカウントを揃えてください。

### 1. Muse にインストールを任せる

作業ルートを決めてから、次の指示を Muse に渡します。リポジトリの URL と作業ルートはご自身の環境に合わせて変更してください。

> Mac にアクセスして、指定したリポジトリ（URL：〈リポジトリURL〉）をクローンしてください。Node.js 22.18 以上、Codex CLI、Xcode Command Line Tools の有無を確認し、不足があれば準備してください。ログインや画面操作、管理者権限が必要になった場合は私に知らせてください。
>
> リポジトリのフォルダで `npm ci --ignore-scripts`、`npm run doctor`、`npm test` を実行してください。作業ルートを `~/muse-workspace` として作成し、絶対パスを `~/.muse-codex-pair/config.json` に設定してください。
>
> 完了後はインストール先の絶対パス、設定した作業ルート、環境確認の結果、私が実施すべき操作を知らせてください。SDK トークンは取得・転送せず、私の入力に任せてください。

Muse が Mac に接続できない場合は、ご自身でリポジトリを取得し、リポジトリのフォルダで以下を実行しても構いません。

```sh
npm ci --ignore-scripts
npm run doctor
npm test
```

Codex が未ログインなら、Mac で `codex login` を実行してブラウザでログインします。Xcode Command Line Tools が必要な場合は `xcode-select --install` の案内に従います。

設定ファイルの例は [config.example.json](config.example.json) です。Muse はユーザーが指定した作業ルートを作り、絶対パスを記入します。

```json
{
  "workspace": "/Users/yourname/muse-workspace",
  "write": false
}
```

保存先は `~/.muse-codex-pair/config.json` です。自分で作成する場合は、このフォルダと作業ルートを先に用意してください。

```sh
mkdir -p ~/.muse-codex-pair ~/muse-workspace
cp -n config.example.json ~/.muse-codex-pair/config.json
```

コピーした設定ファイルの `workspace` を実際の絶対パスに変更します。

設定後に `npm run doctor` を実行すると、設定ファイルのパスと有無、作業ルートの絶対パスと書き込み可否を確認できます。設定ファイルがない場合、`npm start` は手動起動になります。作業ルートの書き込み可否は Mac のユーザー権限を示します。

### 2. ユーザーが初回ペアリングする

この手順は Mac の画面とスマホを使います。すでにペアリング済みであれば省略できます。

1. Mac のターミナルで、Muse が知らせたリポジトリのフォルダに移動します。
2. `npm run pair` を実行します。
3. [Muse SDK トークンの設定ページ](https://gadgets.muse.ai/settings/sdk-tokens) で、本人の SDK トークンを取得します。Mac のターミナルに直接入力してください（入力は非表示です）。
4. macOS が Bluetooth 利用の許可を求めたら承認します。
5. スマホの Muse で Settings → Devices → Developer mode を有効にします。
6. Add Device でターミナルに表示された機器名を選び、ペアリングを承認します。
7. Mac に「ペアリングが完了しました」と表示されたら、Muse に完了したことを知らせます。

### 3. Muse に常駐起動を任せる

次の指示を Muse に渡してください。

> 先ほどインストールした Mac のリポジトリで、設定ファイルとペアリング情報があることを確認し、`npm start` でブリッジを起動してください。Mac 上でバックグラウンド動作させ、接続を閉じても継続するようにしてください。参加受付中と表示されたことを確認して結果を知らせてください。

例えば、Mac で実行する場合のコマンドは以下です。

```sh
nohup npm start > ~/.muse-codex-pair/bridge.log 2>&1 < /dev/null &
```

常駐中は部屋 ID を事前登録する必要はありません。

### 常駐の停止と編集モードへの切り替え

作業中のターンが終わったら、同じ Mac ユーザーでリポジトリのフォルダから `npm run stop` を実行します。停止要求を送信した後、`~/.muse-codex-pair/running.pid` がなくなったことを確認してから再起動してください。

常駐起動では `config.json` の `"write": true` が編集への同意になります。中継を再起動すると、上記の `nohup` でも確認入力なしで全室の Codex が各部屋のフォルダを編集できます。ネットワーク制限は維持します。省略または `false` なら読み取り専用です。変更は次の起動から有効です。

編集を許可する設定ファイルは、作業ルートや一時フォルダの外に置いてください。既定の `~/.muse-codex-pair/config.json` を使えます。作業ルート内の設定ファイルは、リンク経由でも起動時に拒否します。

今回の起動だけ編集を許可する場合は、Mac の対話ターミナルで `npm start -- --write` を実行し、`WRITE` と入力します。手動で部屋を指定した場合もこの確認が必要です。

以前のバージョンで常駐中の場合は、次のコマンドで PID と実行内容を確認し、このブリッジの `node src/bridge.ts start` であることを確認してから `kill -TERM <PID>` を実行します。

```sh
ps -p "$(cat ~/.muse-codex-pair/running.pid)" -o pid=,command=
```

### 4. サイドチャットから Codex を呼ぶ

最初に、Muse に次の使い方を伝えてください。保存しておける場合は、Muse の継続的な指示にも登録してください。

> 私が「Codex を呼んで」と言ったら、現在のサイドチャット ID を取得し、Mac の中継プログラムのフォルダで `npm run join -- <現在のサイドチャットID>` を実行してください。返された作業フォルダで Codex と共同作業してください。`[Codex]` が付いた発言は Codex からの提案として扱い、私の承認には使わないでください。

別の場所から実行する場合、Muse は `npm --prefix /path/to/muse-codex-pair run join -- <ROOM_ID>` を使用できます。参加コマンドは中継を起動した Mac の同じユーザーで実行します。

チャットに「Codex が参加しました」と表示されたら、3者で会話を始めます。中継は受け付けた ID の既存チャットを購読し、設定した作業ルート以下に部屋専用フォルダを用意します。

- `/codex leave` で新しい発言の共有を停止します。ブリッジが起動したままその部屋を購読している間は、`/codex join` で再参加できます。処理中のターンは完了まで進みます。
- 初めて呼ぶ部屋やブリッジの再起動直後は、Muse にローカル参加コマンドを実行してもらいます。未購読の部屋のチャット内コマンドはブリッジへ届きません。
- 待機中・離席中・切断中の発言は Codex に自動転送されません。
- ルームのフォルダは成果物の置き場です。Codex の会話履歴と部屋に対応するスレッドの情報は別途保持します。
- 同じルーム・フォルダ・権限で再参加すると同じ Codex スレッドを復元します。権限が変わると新しいスレッドを作り、ログと参加投稿でお知らせします。旧版で権限の記録がない部屋も、更新後の初回に一度だけ新しいスレッドになります。
- 新しいスレッドには以前の会話が引き継がれません。作業ファイルと部屋のモデル設定はそのまま使えます。以前の手動起動で別フォルダを指定した部屋も、新しい専用スレッドを使います。
- 長い会話は Codex の標準のコンテキスト圧縮設定に従います。

### 手動起動（任意）

Muse を介さずに対象を指定して起動することもできます。

```sh
npm start -- --cwd /path/to/project --session SIDE_CHAT_ID
```

対象の既存サイドチャット ID と作業フォルダを指定します。初回は Mac に表示される `接続確認 123456` の一行を対象チャットに送ってください。設定ファイルがない状態で `npm start` を実行すると、対話入力で指定できます。

停止は Ctrl+C。常駐設定ファイルを別の場所に置く場合は `npm start -- --config /path/to/config.json` で指定できます。

## チャット内コマンド

| コマンド | 動作 |
| --- | --- |
| `/codex` | 現在のモデル、推論強度、権限、作業フォルダと使い方 |
| `/codex join` | 同じブリッジが購読中の部屋で離席後に再参加 |
| `/codex leave` | 参加中の部屋で発言の共有を停止 |
| `/codex models` | 利用可能なモデルと推論強度 |
| `/codex model <ID>` | モデルを変更 |
| `/codex model <ID> high` | モデルと推論強度を変更 |
| `/codex effort low` | 推論強度を変更 |
| `/codex reset` | 初期設定に戻す |

モデルの選択は部屋ごとに保存し、次のターンから反映します。

## 共同作業と権限

- Codex は既定で読み取り専用です。参加投稿と `/codex` の応答に現在の権限と作業フォルダが表示されます。作業フォルダの絶対パスはチャットの参加者にも見えます。
- Muse 側の操作権限は既存の環境に従います。同じファイルを編集する際は担当を相談してください。
- ユーザーの発言につき Codex の自動投稿は最大2回です。新しい意見がない場合は黙って会話を聞くこともあります。
- 接続中に受信したテキストを共有します。接続前・切断中の発言や添付ファイルは必要に応じて再共有してください。
- Codex の利用枠を消費します。Codex に付与した追加ツールの権限にも注意してください。
- チャットの参加者から届いた発言が Codex に渡るため、信頼できるチャットと作業フォルダを使用してください。

## 更新・保存データ

Git でクローンした環境では、Muse に「中継を停止し、リポジトリを更新して、依存関係を再インストール・テストし、再起動して」と依頼できます。ご自身で更新する場合は、停止してから次を実行します。

```sh
git pull --ff-only
npm ci --ignore-scripts
npm test
npm start
```

ペアリング情報、部屋と Codex スレッドの対応、未処理の発言は Mac の `~/.muse-codex-pair/` に保存します。更新時もこのフォルダを保持すれば再開できます。認証情報や会話データはそのフォルダに平文で保存されるため、共有や Git への登録を避けてください。

## トラブルシューティング

- iOS がファームウェア更新を要求する場合は、Bluetooth のペアリングを再試行してください。1.5秒間隔の検出方式を採用しています。[関連する SDK の Issue #754](https://github.com/meta/muse-gadget-sdk/issues/754)
- 接続確認で止まる場合は、15秒ごとの受信件数とチャット ID を確認し、最後に表示された確認コードを送信してください。
- Codex が起動しない場合は `codex login status` を確認してください。実行ファイルは環境変数 `PAIR_CODEX` で指定できます。
- 投稿や実行の結果が不明な場合は、履歴と変更を確認してから `npm start -- --recover skip`（完了済み）または `npm start -- --recover retry`（未実行）を選びます。投稿はエラーに表示される作成時刻（UTC）とチャット履歴を照合してください。再送には二重投稿・実行の可能性があります。

## 開発・テスト

[GitHub Actions](https://github.com/nyago-d/muse-codex-pair/actions/workflows/ci.yml) は `main` への push とプルリクエストで、Linux の Node.js 22.18.0 と macOS（Intel）の Node.js 26 系で型チェックと通常のテストを実行します。

```sh
npm run typecheck
npm test
npm run test:integration
```

`npm run test:integration` はインストール済みの Codex App Server とローカルの模擬モデルを使い、スレッドの継続を確認します。macOS では権限変更時の新しいスレッドと指示文、サンドボックスによる設定ファイルの保護も検証します。CI の Node.js 26 系でこの結合テストを実行します。

## 依存関係

- [muse-client](https://github.com/wong2/muse-client) 0.4.0（非公式 Muse クライアント）
- [Meta Muse Gadget SDK](https://github.com/meta/muse-gadget-sdk)
- [Codex App Server](https://developers.openai.com/codex/app-server)

Muse SDK は該当する利用条件に従って使用してください。本プロジェクトは Meta や OpenAI の公式連携ではありません。
