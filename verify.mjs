// Arranca `wrangler dev` (local, sin cuenta), ejercita la arquitectura de punta
// a punta, espera por métricas del consumidor (sin sleeps fijos) y guarda un
// transcript de evidencia en out/evidencia.{txt,json}.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PORT = 8799;
const BASE = `http://127.0.0.1:${PORT}`;
const OUT = join(HERE, "out");
const wranglerBin = ["../../../node_modules/.bin/wrangler", "../../../../node_modules/.bin/wrangler"]
  .map((p) => resolve(HERE, p)).find(existsSync) ?? "wrangler";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const logs = [];
const transcript = [];
const rec = (line) => { transcript.push(line); console.log(line); };

async function call(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

function show(title, method, path, { status, data }) {
  rec(`\n$ ${method} ${path}`);
  rec(`  → ${status}  ${title}`);
  for (const l of JSON.stringify(data, null, 2).split("\n")) rec(`    ${l}`);
  return data;
}

async function waitFor(predicate, { tries = 60, every = 500, label = "" } = {}) {
  for (let i = 0; i < tries; i++) {
    try { if (await predicate()) return true; } catch { /* aún no responde */ }
    await sleep(every);
  }
  throw new Error(`timeout esperando ${label}`);
}

// ---- arranca el dev server -------------------------------------------------
mkdirSync(OUT, { recursive: true });
rec(`# wrangler: ${wranglerBin}`);
const dev = spawn(wranglerBin, ["dev", "--port", String(PORT)], {
  cwd: HERE, detached: true, env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
});
dev.stdout.on("data", (d) => logs.push(d.toString()));
dev.stderr.on("data", (d) => logs.push(d.toString()));

let code = 0;
try {
  await waitFor(async () => (await call("GET", "/health")).status === 200,
    { tries: 120, label: "health" });
  rec("# wrangler dev listo en " + BASE);

  rec("\n========== PLATAFORMA ÚNICA, CONFIG POR PAÍS (ADR-004) ==========");
  show("config multi-país sembrada en KV", "POST", "/admin/seed", await call("POST", "/admin/seed"));
  show("menú localizado UY (es, UYU, IVA 22%, 2x1 helados)", "GET", "/menu?pais=UY", await call("GET", "/menu?pais=UY"));
  show("MISMO código, otra config: BR (pt-BR, BRL, IVA 17%)", "GET", "/menu?pais=BR", await call("GET", "/menu?pais=BR"));

  rec("\n========== GOBIERNO DE VERSIONES Y FLAGS POR PAÍS (ADR-005) ==========");
  show("UY ya en 2026.6.0", "GET", "/version?pais=UY", await call("GET", "/version?pais=UY"));
  show("BR aún en 2026.5.1 (rollout progresivo)", "GET", "/version?pais=BR", await call("GET", "/version?pais=BR"));

  rec("\n========== FEATURE FLAG: CANAL DESHABILITADO POR CONFIG ==========");
  show("AR rechaza canal 'delivery' (flag=false)", "POST", "/pedidos",
    await call("POST", "/pedidos", { pais: "AR", localId: "centro", canal: "delivery", items: [{ sku: "FB-BURGER", qty: 1 }] }));

  rec("\n========== PEDIDO → DURABLE OBJECT DEL LOCAL (ADR-001) ==========");
  const ped = show("crear pedido UY (canal tótem) → coordinador del local",
    "POST", "/pedidos",
    await call("POST", "/pedidos", { pais: "UY", localId: "pocitos", canal: "totem",
      items: [{ sku: "FB-BURGER", qty: 2 }, { sku: "FB-ICE", qty: 2 }] }));
  const id = ped.id;

  rec("\n========== MÁQUINA DE ESTADOS + EVENTOS (ADR-003) ==========");
  show("estado inicial", "GET", `/pedidos/UY/pocitos/${id}`, await call("GET", `/pedidos/UY/pocitos/${id}`));
  show("avanzar → EnPreparación", "POST", `/pedidos/UY/pocitos/${id}/avanzar`, await call("POST", `/pedidos/UY/pocitos/${id}/avanzar`));
  show("avanzar → Listo", "POST", `/pedidos/UY/pocitos/${id}/avanzar`, await call("POST", `/pedidos/UY/pocitos/${id}/avanzar`));
  show("avanzar → Entregado", "POST", `/pedidos/UY/pocitos/${id}/avanzar`, await call("POST", `/pedidos/UY/pocitos/${id}/avanzar`));

  rec("\n========== BACKBONE DE EVENTOS: CONSUMIDOR ASÍNCRONO ==========");
  await waitFor(async () => (await call("GET", "/debug/eventos")).data.eventosProcesados >= 4,
    { tries: 40, label: "consumo de eventos" });
  show("métricas del consumidor (cocina + analítica)", "GET", "/debug/eventos", await call("GET", "/debug/eventos"));

  const bus = logs.join("").split("\n").filter((l) => l.includes("[bus]") || l.includes("└─→"));
  rec("\n--- log del consumidor de la Queue (pub/sub desacoplado) ---");
  for (const l of bus) rec("  " + l.trim());

  rec("\n✓ PoC verificado: una sola plataforma, pedido con estado fuerte por local y eventos desacoplados.");
} catch (err) {
  rec("\n✗ ERROR: " + (err?.message ?? err));
  code = 1;
} finally {
  try { process.kill(-dev.pid, "SIGTERM"); } catch {}
  await sleep(300);
  try { process.kill(-dev.pid, "SIGKILL"); } catch {}
}

writeFileSync(join(OUT, "evidencia.txt"), transcript.join("\n"));
writeFileSync(join(OUT, "evidencia.json"),
  JSON.stringify({ generadoEn: new Date().toISOString(), puerto: PORT, transcript }, null, 2));
rec(`\n# evidencia → ${join(OUT, "evidencia.txt")}`);
process.exit(code);
