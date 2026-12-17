#!/usr/bin/env node
/**
 * CONFERÊNCIA DO SANDBOX CLICKSIGN (Etapa 7) — roteiro de homologação, passos 1 e 6.
 *
 *   CLICKSIGN_SANDBOX_TOKEN=... node scripts/clicksign-sandbox-check.mjs
 *     → confere o token (GET /api/v3/envelopes) e mostra os cabeçalhos de limite.
 *
 *   CLICKSIGN_WEBHOOK_SECRET=... node scripts/clicksign-sandbox-check.mjs --webhook https://<finance>/api/webhooks/clicksign/<publicId>
 *     → manda UM evento sintético assinado (sem documento do Finance) e um com
 *       HMAC errado: espera 200 (ignorado) e 401.
 *
 * Nunca imprime token nem segredo. Só sandbox. Nenhum documento é criado.
 */
import { createHmac } from "node:crypto";

const HOST = "https://sandbox.clicksign.com";
const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : null; };

async function token() {
  const t = process.env.CLICKSIGN_SANDBOX_TOKEN?.trim();
  if (!t) return console.log("· CLICKSIGN_SANDBOX_TOKEN ausente: conferência do token pulada.");
  const r = await fetch(`${HOST}/api/v3/envelopes?page[size]=1`, { headers: { Authorization: t, Accept: "application/vnd.api+json", "Content-Type": "application/vnd.api+json" }, redirect: "manual" });
  console.log(`· GET /api/v3/envelopes → HTTP ${r.status} ${r.status === 200 ? "(token válido)" : r.status === 401 ? "(token inválido)" : ""}`);
  for (const h of ["x-rate-limit", "x-rate-limit-remaining", "x-rate-limit-reset"]) console.log(`  ${h}: ${r.headers.get(h) ?? "—"}`);
}

async function webhook(url) {
  const s = process.env.CLICKSIGN_WEBHOOK_SECRET?.trim();
  if (!s) return console.log("· CLICKSIGN_WEBHOOK_SECRET ausente: teste do webhook pulado.");
  if (!/^https:\/\//.test(url)) return console.log("· A URL do webhook precisa ser HTTPS.");
  const corpo = JSON.stringify({ event: { name: "upload", data: { account: { key: "teste-roteiro" } }, occurred_at: new Date().toISOString() }, document: { key: `roteiro-${Date.now()}`, metadata: {} } });
  const ok = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", "Content-Hmac": `sha256=${createHmac("sha256", s).update(corpo).digest("hex")}`, Event: "upload" }, body: corpo, redirect: "manual" });
  console.log(`· evento sintético com HMAC correto → HTTP ${ok.status} (esperado 200, ignorado: não é documento do Finance)`);
  const ruim = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", "Content-Hmac": `sha256=${"0".repeat(64)}`, Event: "upload" }, body: corpo, redirect: "manual" });
  console.log(`· mesmo evento com HMAC errado → HTTP ${ruim.status} (esperado 401)`);
}

await token();
const w = arg("--webhook");
if (w) await webhook(w);
