# TEAM ASAHI / おままごとPay 公開手順

## 先に確認
- TEAM ASAHI と おままごとPay の両方で Firestore Database と匿名認証を有効にしておく。
- Cloud Functions の公開には Firebase の Blaze（従量課金）プランと請求先設定が必要。実際の利用量によって費用が発生する可能性があるため、未成年の場合は保護者に確認してから進める。
- 管理者コードと決済用秘密鍵は、HTMLやGitHubには書かない。

## 1. Firebase CLI を使える環境を用意
Node.js が使えるPCまたはGoogle Cloud Shellで実行する。

```bash
npm install -g firebase-tools
firebase login
```

## 2. TEAM ASAHI を公開
```bash
git clone https://github.com/TlexJapan/TEAM-ASAHI.git
cd TEAM-ASAHI
firebase functions:secrets:set ADMIN_CODE
firebase functions:secrets:set PAYMENT_SECRET
firebase deploy --only functions,firestore:rules
```
- ADMIN_CODE：自分で決めた管理者コードを入力する。長く推測されにくいものにする。
- PAYMENT_SECRET：十分に長いランダム文字列を設定する。値は控えておくが、チャットやGitHubには貼らない。

## 3. おままごとPay を公開
別の作業フォルダで実行する。

```bash
git clone https://github.com/TlexJapan/Omamagoto-Pay.git
cd Omamagoto-Pay
firebase functions:secrets:set PAYMENT_SECRET
firebase deploy --only functions,firestore:rules
```
ここで入力する PAYMENT_SECRET は、TEAM ASAHI側に設定したものと完全に同じ値にする。

## 4. 公開後のページ
- 施設申告：https://tlexjapan.github.io/TEAM-ASAHI/apply.html
- 管理者：https://tlexjapan.github.io/TEAM-ASAHI/admin.html
- 会社口座：https://tlexjapan.github.io/Omamagoto-Pay/company.html

管理者ページに設定した管理者コードでログインする。申告を承認すると24時間有効の決済リンクが発行される。決済は仮想残高のみで、二重支払いはサーバー側で拒否する。

## 注意
Firestoreルールは各リポジトリの firestore.rules を使う。上記の deploy が成功するまでは、申告・承認・決済の一連の動作は完成していない。Cloud Functions のデプロイエラーが出た場合は、エラー全文を確認してから修正する。
