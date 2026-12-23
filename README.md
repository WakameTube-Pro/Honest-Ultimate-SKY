# HUSKY (Honest Ultimate SKY)

## Render で公開する
1. PostgreSQL を用意して接続URLをコピー(例: Neon の無料プラン)。
   Render の無料 Postgres は作成から30日で使えなくなります。
2. このフォルダの中身を GitHub のリポジトリに push。
3. Render で New → Blueprint → リポジトリを選び、`DATABASE_URL` に接続URLを入力。

無料の Web サービスは15分アクセスがないと停止し、次の表示に約1分かかります。

## 管理者
環境変数 `ADMIN_ID` にIDを設定すると、そのIDは他人のトーク・出品・コードを削除できます。公開したらすぐ、そのIDで登録してください。

## 手元で動かす
    npm install
    DATABASE_URL=postgres://ユーザー:パス@localhost:5432/husky npm start
http://localhost:3000 を開く。
