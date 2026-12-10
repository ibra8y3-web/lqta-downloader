#!/usr/bin/env node
// Register the Telegram webhook and command list. Reads the token from the environment only.
//   BOT_TOKEN=... WORKER_URL=https://lqta.<account>.workers.dev WEBHOOK_SECRET=... node scripts/setup-webhook.mjs
// Nothing runs against a real account unless you run this yourself with your own values.
const token = process.env.BOT_TOKEN;
const base = (process.env.WORKER_URL || "").replace(/\/$/, "");
const secret = process.env.WEBHOOK_SECRET;
if (!token || !base || !secret) {
  console.error("Set BOT_TOKEN, WORKER_URL and WEBHOOK_SECRET in the environment.");
  process.exit(1);
}
const api = (m) => `https://api.telegram.org/bot${token}/${m}`;
const post = async (m, body) => {
  const r = await fetch(api(m), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json();
  if (!j.ok) throw new Error(`${m}: ${j.description}`);
  return j.result;
};
await post("setWebhook", {
  url: `${base}/webhook`, secret_token: secret,
  allowed_updates: ["message", "callback_query"],
  drop_pending_updates: process.argv.includes("--drop-pending"),
});
const pairs = [
  ["start", "بدء الاستخدام", "Start"], ["help", "المساعدة", "Help"], ["download", "تنزيل رابط", "Download a link"],
  ["library", "مكتبتي", "My library"], ["search", "بحث في المكتبة", "Search my library"], ["folders", "مجلداتي", "My folders"], ["queue", "قائمة الانتظار", "Queue"], ["active", "التحميلات النشطة", "Active downloads"],
  ["history", "سجل التحميلات", "History"], ["cancel", "إلغاء مهمة", "Cancel a job"], ["settings", "الإعدادات", "Settings"],
  ["language", "اللغة", "Language"], ["storage", "ملفاتي", "My files"], ["privacy", "الخصوصية", "Privacy"],
  ["delete_me", "حذف حسابي", "Delete my account"],
];
const ar = pairs.map(([command, description]) => ({ command, description }));
const en = pairs.map(([command, , description]) => ({ command, description }));
await post("setMyCommands", { commands: ar, language_code: "ar" });
await post("setMyCommands", { commands: en, language_code: "en" });
await post("setMyCommands", { commands: en });
const info = await post("getWebhookInfo", {});
console.log("webhook:", info.url, "pending:", info.pending_update_count);
