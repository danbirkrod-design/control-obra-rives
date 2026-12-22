import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { readdirSync } from "node:fs";

const PORT = 8803;
const BASE = `http://127.0.0.1:${PORT}`;
const ROOT = fileURLToPath(new URL("..", import.meta.url));

let persistDir;
let child;
let obraId;
let maestroId;
let rivesCookie;
let maestroCookie;

function findDb(dir) {
  const folder = join(dir, "v3/d1/miniflare-D1DatabaseObject");
  const file = readdirSync(folder).find((name) => name.endsWith(".sqlite") && name !== "metadata.sqlite");
  return join(folder, file);
}

function sqlite(sql) {
  return execFileSync("sqlite3", [findDb(persistDir), sql], { encoding: "utf8" }).trim();
}

function cookieFrom(response) {
  const raw = response.headers.getSetCookie?.() || [];
  const session = raw.find((item) => item.startsWith("obra_sesion="));
  return session ? session.split(";")[0] : "";
}

async function waitForServer() {
  for (let i = 0; i < 60; i++) {
    try {
      const response = await fetch(`${BASE}/api/salud`);
      if (response.ok) return;
    } catch {
      /* still booting */
    }
    await delay(500);
  }
  throw new Error("El worker de deduplicación no arrancó.");
}

async function startWorker() {
  child = spawn(
    "npx",
    ["wrangler", "dev", "--local", "--ip", "127.0.0.1", "--port", String(PORT), "--persist-to", persistDir],
    {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
      env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
    }
  );
  child.unref();
  child.stdout.on("data", () => {});
  child.stderr.on("data", () => {});
  await waitForServer();
}

async function stopWorker() {
  if (!child?.pid) return;
  try { process.kill(-child.pid, "SIGTERM"); } catch { /* already stopped */ }
  await delay(400);
  try { process.kill(-child.pid, "SIGKILL"); } catch { /* already stopped */ }
  child = null;
  await delay(300);
}

async function login(usuario, clave) {
  const response = await fetch(`${BASE}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ usuario, clave }),
  });
  assert.equal(response.status, 200);
  return cookieFrom(response);
}

function insertCompra({ proveedor, monto, createdAt, fotoNombre }) {
  sqlite(`
    INSERT INTO compras
      (proveedor, monto, obra_id, fecha, foto_nombre, foto_mime, facturado_a, ruc, registrado_por, created_at)
    VALUES
      ('${proveedor}', ${monto}, ${obraId}, '2026-12-22', '${fotoNombre}', 'image/jpeg',
       'LÍNEA AMARILLA S.A.C.', '20613739484', ${maestroId}, '${createdAt}');
    INSERT INTO fotos (compra_id, parte, datos)
    VALUES ((SELECT MAX(id) FROM compras), 0, X'FFD8FF');
  `);
  return Number(sqlite("SELECT MAX(id) FROM compras;"));
}

before(async () => {
  persistDir = await mkdtemp(join(tmpdir(), "obra-dedupe-"));
  await startWorker();
  rivesCookie = await login("rives", "prueba-rives");
  maestroCookie = await login("maestro", "prueba-maestro");
  const obra = await fetch(`${BASE}/api/obras`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: rivesCookie },
    body: JSON.stringify({ nombre: "Obra duplicados", precioAcordado: "900" }),
  });
  assert.equal(obra.status, 201);
  obraId = (await obra.json()).obra.id;
  maestroId = Number(sqlite("SELECT id FROM users WHERE usuario = 'maestro';"));
  await stopWorker();

  insertCompra({ proveedor: "DupDos", monto: 11, createdAt: "2026-12-22T10:00:00.000Z", fotoNombre: "a1.jpg" });
  insertCompra({ proveedor: "DupDos", monto: 11, createdAt: "2026-12-22T10:00:02.000Z", fotoNombre: "a2.jpg" });
  for (let i = 0; i < 5; i++) {
    insertCompra({
      proveedor: "DupCinco",
      monto: 22,
      createdAt: `2026-12-22T11:00:0${i}.000Z`,
      fotoNombre: `b${i}.jpg`,
    });
  }
  insertCompra({ proveedor: "Promart", monto: 30, createdAt: "2026-12-22T12:00:00.000Z", fotoNombre: "c1.jpg" });
  insertCompra({ proveedor: "Sodimac", monto: 31, createdAt: "2026-12-22T12:10:00.000Z", fotoNombre: "c2.jpg" });
  insertCompra({ proveedor: "Maestro", monto: 15, createdAt: "2026-12-22T13:00:00.000Z", fotoNombre: "c3.jpg" });
  insertCompra({ proveedor: "Maestro", monto: 18, createdAt: "2026-12-22T13:05:00.000Z", fotoNombre: "c4.jpg" });

  sqlite("DELETE FROM schema_migrations WHERE id = 'dedupe_compras_exactas_v1';");
  await startWorker();
});

after(async () => {
  await stopWorker();
  if (persistDir) await rm(persistDir, { recursive: true, force: true });
});

describe("limpieza automática de compras duplicadas", () => {
  it("limpia grupos de 2 y 5 duplicados exactos y conserva compras distintas del mismo día", async () => {
    const applied = sqlite("SELECT id FROM schema_migrations WHERE id = 'dedupe_compras_exactas_v1';");
    assert.equal(applied, "dedupe_compras_exactas_v1");
    assert.equal(sqlite("SELECT COUNT(*) FROM compras WHERE proveedor = 'DupDos';"), "1");
    assert.equal(sqlite("SELECT COUNT(*) FROM compras WHERE proveedor = 'DupCinco';"), "1");
    assert.equal(sqlite("SELECT COUNT(*) FROM compras WHERE proveedor = 'Promart';"), "1");
    assert.equal(sqlite("SELECT COUNT(*) FROM compras WHERE proveedor = 'Sodimac';"), "1");
    assert.equal(sqlite("SELECT COUNT(*) FROM compras WHERE proveedor = 'Maestro';"), "2");
    assert.equal(sqlite("SELECT MIN(id) FROM compras WHERE proveedor = 'DupDos';"), sqlite("SELECT id FROM compras WHERE proveedor = 'DupDos';"));
    assert.equal(sqlite("SELECT COUNT(*) FROM fotos WHERE compra_id NOT IN (SELECT id FROM compras);"), "0");
    assert.equal(sqlite("SELECT COUNT(*) FROM compras;"), "6");

    const list = await fetch(`${BASE}/api/compras`, { headers: { Cookie: rivesCookie } });
    const data = await list.json();
    assert.equal(data.compras.length, 6);
    assert.equal(data.hayDuplicados, false);
  });

  it("es idempotente al ejecutarse dos veces", async () => {
    await stopWorker();
    await startWorker();
    rivesCookie = await login("rives", "prueba-rives");
    maestroCookie = await login("maestro", "prueba-maestro");
    assert.equal(sqlite("SELECT COUNT(*) FROM compras;"), "6");
    assert.equal(sqlite("SELECT COUNT(*) FROM schema_migrations WHERE id = 'dedupe_compras_exactas_v1';"), "1");

    const first = await fetch(`${BASE}/api/compras/deduplicar`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: rivesCookie },
      body: "{}",
    });
    const second = await fetch(`${BASE}/api/compras/deduplicar`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: rivesCookie },
      body: "{}",
    });
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal((await first.json()).eliminadas, 0);
    assert.equal((await second.json()).eliminadas, 0);
    assert.equal(sqlite("SELECT COUNT(*) FROM compras;"), "6");
  });

  it("POST /api/compras/deduplicar solo lo puede usar el dueño", async () => {
    insertCompra({ proveedor: "OtraCopia", monto: 44, createdAt: "2026-12-22T14:00:00.000Z", fotoNombre: "d1.jpg" });
    insertCompra({ proveedor: "OtraCopia", monto: 44, createdAt: "2026-12-22T14:00:03.000Z", fotoNombre: "d2.jpg" });

    const anonymous = await fetch(`${BASE}/api/compras/deduplicar`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(anonymous.status, 401);

    const forbidden = await fetch(`${BASE}/api/compras/deduplicar`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: maestroCookie },
      body: "{}",
    });
    assert.equal(forbidden.status, 403);
    assert.equal(sqlite("SELECT COUNT(*) FROM compras WHERE proveedor = 'OtraCopia';"), "2");

    const allowed = await fetch(`${BASE}/api/compras/deduplicar`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: rivesCookie },
      body: "{}",
    });
    assert.equal(allowed.status, 200);
    const body = await allowed.json();
    assert.equal(body.eliminadas, 1);
    assert.equal(sqlite("SELECT COUNT(*) FROM compras WHERE proveedor = 'OtraCopia';"), "1");
  });
});
