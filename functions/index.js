const { onCall, onRequest, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const { initializeApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const crypto = require("crypto");

initializeApp();
const db = getFirestore();
const ADMIN_CODE = defineSecret("ADMIN_CODE");
const PAYMENT_SECRET = defineSecret("PAYMENT_SECRET");
const REGION = "asia-northeast1";
const PAY_BASE = "https://tlexjapan.github.io/Omamagoto-Pay/facility-pay.html";

const rates = {
  office: { hour: 1000, morning: 4500, afternoon: 7000, day: 8000 },
  office2: { hour: 600, morning: 2600, afternoon: 5000, day: 7000 },
  av: { hour: 1000, morning: 4500, afternoon: 7000, day: 8100 },
  meeting: { hour: 900, morning: 4000, afternoon: 6000, day: 9500 },
  outdoor: { hour: 1500, morning: 6000, afternoon: 10000, day: 15000 },
  storage: { day: 1000 },
  garage: { day: 800 }
};
const names = {
  office: "事務センター", office2: "事務センター2階", av: "視聴覚室",
  meeting: "会議室", outdoor: "屋外ホール", storage: "多目的倉庫", garage: "ガレージ"
};
const isAdmin = request => !!(request.auth && request.auth.token && request.auth.token.admin === true);
const hmac = value => crypto.createHmac("sha256", PAYMENT_SECRET.value()).update(value).digest("hex");
const safeEqual = (a, b) => {
  const x = Buffer.from(String(a || ""), "hex"), y = Buffer.from(String(b || ""), "hex");
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
};

exports.adminLogin = onCall({ region: REGION, secrets: [ADMIN_CODE] }, async request => {
  const code = String(request.data && request.data.code || "");
  if (!code || code.length > 128) throw new HttpsError("permission-denied", "管理者コードが違います。");
  const ip = String(request.rawRequest.ip || "unknown").replace(/[^0-9a-zA-Z:._-]/g, "").slice(0, 80);
  const key = crypto.createHash("sha256").update(ip).digest("hex");
  const lockRef = db.collection("_adminLoginLimits").doc(key);
  const now = Date.now();
  const allowed = await db.runTransaction(async tx => {
    const snap = await tx.get(lockRef);
    const data = snap.exists ? snap.data() : {};
    const since = Number(data.since || 0);
    const count = since && now - since < 10 * 60 * 1000 ? Number(data.count || 0) : 0;
    if (count >= 8) return false;
    tx.set(lockRef, { since: count ? since : now, count: count + 1, updatedAt: FieldValue.serverTimestamp() });
    return true;
  });
  if (!allowed) throw new HttpsError("resource-exhausted", "試行回数が多すぎます。10分ほど待ってください。");
  if (code !== ADMIN_CODE.value()) throw new HttpsError("permission-denied", "管理者コードが違います。");
  const token = await getAuth().createCustomToken("team-asahi-admin", { admin: true });
  await lockRef.delete().catch(() => {});
  return { token };
});

exports.reviewApplication = onCall({ region: REGION, secrets: [PAYMENT_SECRET] }, async request => {
  if (!isAdmin(request)) throw new HttpsError("permission-denied", "管理者のみ操作できます。");
  const applicationId = String(request.data && request.data.applicationId || "");
  const decision = String(request.data && request.data.decision || "");
  if (!/^[A-Za-z0-9_-]{10,100}$/.test(applicationId) || !["approved", "denied"].includes(decision)) {
    throw new HttpsError("invalid-argument", "申告情報が正しくありません。");
  }
  const appRef = db.collection("facilityApplications").doc(applicationId);
  return db.runTransaction(async tx => {
    const snap = await tx.get(appRef);
    if (!snap.exists) throw new HttpsError("not-found", "申告が見つかりません。");
    const app = snap.data();
    if (app.status !== "pending") throw new HttpsError("failed-precondition", "この申告はすでに処理されています。");
    if (decision === "denied") {
      tx.update(appRef, { status: "denied", reviewedAt: FieldValue.serverTimestamp(), reviewedBy: request.auth.uid });
      return { status: "denied" };
    }
    const price = rates[app.facilityId];
    if (!price || !names[app.facilityId]) throw new HttpsError("failed-precondition", "施設料金が設定されていません。");
    let amount = 0;
    if (app.timeType === "hours" && Number.isInteger(app.hours) && app.hours >= 1 && app.hours <= 24 && price.hour) amount = price.hour * app.hours;
    else if (["morning", "afternoon", "day"].includes(app.timeType) && Number.isInteger(price[app.timeType])) amount = price[app.timeType];
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new HttpsError("failed-precondition", "利用時間または料金が正しくありません。");
    const invoiceRef = db.collection("paymentInvoices").doc();
    const expiresAt = Date.now() + 24 * 60 * 60 * 1000;
    const token = hmac(invoiceRef.id + "." + amount + "." + expiresAt);
    const paymentUrl = PAY_BASE + "?invoice=" + encodeURIComponent(invoiceRef.id) +
      "&amount=" + amount + "&expires=" + expiresAt + "&token=" + token;
    tx.update(appRef, {
      status: "approved", approvedAmount: amount, reviewedAt: FieldValue.serverTimestamp(),
      reviewedBy: request.auth.uid, invoiceId: invoiceRef.id, paymentUrl, paymentStatus: "unpaid"
    });
    tx.set(invoiceRef, {
      applicationId, applicantUid: app.applicantUid, facilityId: app.facilityId,
      facilityName: names[app.facilityId], amount, status: "unpaid",
      expiresAt, createdAt: FieldValue.serverTimestamp()
    });
    return { status: "approved", amount, invoiceId: invoiceRef.id, paymentUrl, expiresAt };
  });
});

exports.paymentWebhook = onRequest({ region: REGION, secrets: [PAYMENT_SECRET], cors: false }, async (req, res) => {
  if (req.method !== "POST") return res.status(405).send("Method Not Allowed");
  const { invoiceId, amount, transactionId } = req.body || {};
  if (typeof invoiceId !== "string" || !/^[A-Za-z0-9_-]{10,100}$/.test(invoiceId) ||
      !Number.isSafeInteger(amount) || typeof transactionId !== "string" || transactionId.length > 150) {
    return res.status(400).send("Invalid payload");
  }
  const expected = hmac("paid|" + invoiceId + "|" + amount + "|" + transactionId);
  if (!safeEqual(req.get("x-team-payment-signature"), expected)) return res.status(401).send("Invalid signature");
  try {
    await db.runTransaction(async tx => {
      const invoiceRef = db.collection("paymentInvoices").doc(invoiceId);
      const invoiceSnap = await tx.get(invoiceRef);
      if (!invoiceSnap.exists) throw new Error("Invoice not found");
      const invoice = invoiceSnap.data();
      if (invoice.amount !== amount) throw new Error("Amount mismatch");
      if (invoice.status === "paid") {
        if (invoice.transactionId !== transactionId) throw new Error("Already paid with another transaction");
        return;
      }
      if (invoice.status !== "unpaid") throw new Error("Invoice is not payable");
      tx.update(invoiceRef, { status: "paid", transactionId, paidAt: FieldValue.serverTimestamp() });
      tx.update(db.collection("facilityApplications").doc(invoice.applicationId), {
        paymentStatus: "paid", paidAt: FieldValue.serverTimestamp(), paymentTransactionId: transactionId
      });
    });
    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error("paymentWebhook:", error);
    return res.status(409).json({ ok: false, error: error.message });
  }
});

exports.reissuePaymentLink = onCall({ region: REGION, secrets: [PAYMENT_SECRET] }, async request => {
  if (!isAdmin(request)) throw new HttpsError("permission-denied", "管理者のみ操作できます。");
  const applicationId = String(request.data && request.data.applicationId || "");
  if (!/^[A-Za-z0-9_-]{10,100}$/.test(applicationId)) throw new HttpsError("invalid-argument", "申告番号が正しくありません。");
  return db.runTransaction(async tx => {
    const appRef = db.collection("facilityApplications").doc(applicationId);
    const appSnap = await tx.get(appRef);
    if (!appSnap.exists) throw new HttpsError("not-found", "申告が見つかりません。");
    const app = appSnap.data();
    if (app.status !== "approved" || app.paymentStatus === "paid") throw new HttpsError("failed-precondition", "未払いの承認済み申告だけ再発行できます。");
    const oldId = app.invoiceId;
    const oldRef = oldId ? db.collection("paymentInvoices").doc(oldId) : null;
    if (oldRef) {
      const oldSnap = await tx.get(oldRef);
      if (oldSnap.exists && oldSnap.data().status === "unpaid" && Number(oldSnap.data().expiresAt) > Date.now()) {
        throw new HttpsError("failed-precondition", "現在の決済リンクはまだ有効です。有効期限が切れてから再発行してください。");
      }
    }
    const newRef = db.collection("paymentInvoices").doc();
    const amount = app.approvedAmount;
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new HttpsError("failed-precondition", "確定料金が正しくありません。");
    const expiresAt = Date.now() + 24 * 60 * 60 * 1000;
    const token = hmac(newRef.id + "." + amount + "." + expiresAt);
    const paymentUrl = PAY_BASE + "?invoice=" + encodeURIComponent(newRef.id) + "&amount=" + amount + "&expires=" + expiresAt + "&token=" + token;
    if (oldRef) tx.set(oldRef, { status: "void" }, { merge: true });
    tx.set(newRef, {
      applicationId, applicantUid: app.applicantUid, facilityId: app.facilityId,
      facilityName: names[app.facilityId] || app.facilityName, amount, status: "unpaid",
      expiresAt, createdAt: FieldValue.serverTimestamp()
    });
    tx.update(appRef, { invoiceId: newRef.id, paymentUrl, paymentStatus: "unpaid" });
    return { paymentUrl, amount, expiresAt };
  });
});