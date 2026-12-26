# AI動画専門チャンネル 本番用パッケージ

`@AI動画専門チャンネル-x1k` 向けの本番用Webサイト＋軽量APIサーバーです。
**外部npmパッケージ依存ゼロ（Node.js標準機能のみ）** なので、`npm install` 不要ですぐ動きます。

## 同梱機能（本番サーバー稼働時）
- **YouTube自動同期 (`/api/videos`)**: チャンネルの公開RSSフィードをサーバー経由で取得し、CORSエラーなしで最新動画の本数・サムネイル・説明文を自動更新
- **本物のURL短縮 (`/api/shorten` & `/s/:code`)**: 自分のサーバー上で **HTTP 302リダイレクトする本物の短縮URL** を発行（`data/links.json` に永続保存）
- **世界チャット (`/api/chat`)**: サイトを訪れたユーザー全員でメッセージを共有（`data/chat.json` に永続保存）
- **AI動画スタジオ**: 無料ランチャー（Google Vids） / ブラウザ合成（.webm） / Gemini Omni 1.2 Flash API直結 / プロンプト生成
- **AI対戦ゲーム**: オセロ（3難易度） / 将棋（9×9・成り・持ち駒・二歩判定）
- **Googleフォーム連携**: 募集フォームURL組み込み済み

## ローカル起動方法
```bash
node server.js
```
ブラウザで `http://localhost:3000` を開いてください。

## サーバーへの公開方法
### Render / Railway / Cloud Run / VPS
- **Start Command**: `node server.js`
- **Dockerfile**: 同梱の `Dockerfile` をそのまま利用できます
- **環境変数（任意）**:
  - `PORT`: 待ち受けポート（既定: `3000`）
  - `YOUTUBE_CHANNEL_ID`: 同期対象チャンネルID（既定: `UCFyKGu3v7FzIL8xb6K-RlJA`）

## ファイル構成
- `server.js`: 本番用Node.jsサーバー（API＋静的配信＋`/s/`リダイレクト）
- `public/index.html`: 本番フロントエンド
- `public/assets/`: 最適化済み画像素材（`hero.jpg`, `minecraft.jpg`, `prism.jpg`）
- `data/`: 短縮URL・チャットデータの保存先（起動時に自動生成）
- `package.json` / `Dockerfile`: デプロイ設定
