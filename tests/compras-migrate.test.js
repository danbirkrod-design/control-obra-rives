import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { readdirSync, readFileSync } from "node:fs";

const PORT = 8802;
const BASE = `http://127.0.0.1:${PORT}`;
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==",
  "base64"
);

let child;
let persistDir;

function findDb(dir) {
  const folder = join(dir, "v3/d1/miniflare-D1DatabaseObject");
  const file = readdirSync(folder).find((name) => name.endsWith(".sqlite") && name !== "metadata.sqlite");
  return join(folder, file);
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
  throw new Error("El worker de migración no arrancó.");
}

before(async () => {
  persistDir = await mkdtemp(join(tmpdir(), "obra-mig-"));
  execFileSync("npx", ["wrangler", "d1", "execute", "control-obra-db", "--local", "--persist-to", persistDir, "--command", "SELECT 1"], {
    cwd: ROOT,
    stdio: "ignore",
  });
  const db = findDb(persistDir);
  execFileSync("sqlite3", [db], { input: readFileSync(join(ROOT, "schema.sql"), "utf8") });
  execFileSync("sqlite3", [db], {
    input: `
      DROP INDEX IF EXISTS idx_compras_idempotency_key;
      DROP INDEX IF EXISTS idx_compras_dedupe;
      CREATE TABLE compras_old (
        id INTEGER PRIMARY KEY,
        proveedor TEXT NOT NULL,
        monto REAL NOT NULL,
        obra_id INTEGER NOT NULL,
        fecha TEXT NOT NULL,
        foto_nombre TEXT NOT NULL,
        foto_mime TEXT NOT NULL,
        facturado_a TEXT NOT NULL,
        ruc TEXT NOT NULL,
        registrado_por INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      INSERT INTO compras_old SELECT id, proveedor, monto, obra_id, fecha, foto_nombre, foto_mime, facturado_a, ruc, registrado_por, created_at FROM compras;
      DROP TABLE compras;
      ALTER TABLE compras_old RENAME TO compras;
      INSERT INTO users (usuario, nombre, rol, clave_hash, created_at)
      VALUES ('legacy', 'legacy', 'dueno', 'x', '2026-01-01');
    `,
  });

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
});

after(async () => {
  if (child?.pid) {
    try { process.kill(-child.pid, "SIGTERM"); } catch { /* already stopped */ }
    await delay(400);
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* already stopped */ }
  }
  if (persistDir) await rm(persistDir, { recursive: true, force: true });
});

describe("migración de compras en D1 existente", () => {
  it("agrega idempotency_key sin borrar datos y evita duplicar un reintento", async () => {
    const login = await fetch(`${BASE}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ usuario: "rives", clave: "prueba-rives" }),
    });
    assert.equal(login.status, 200);
    const rivesCookie = cookieFrom(login);

    const maestroLogin = await fetch(`${BASE}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ usuario: "maestro", clave: "prueba-maestro" }),
    });
    const maestroCookie = cookieFrom(maestroLogin);

    const obra = await fetch(`${BASE}/api/obras`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: rivesCookie },
      body: JSON.stringify({ nombre: "Obra migrada", precioAcordado: "800" }),
    });
    assert.equal(obra.status, 201);
    const obraId = (await obra.json()).obra.id;

    const form = () => {
      const data = new FormData();
      data.set("proveedor", "Sodimac");
      data.set("monto", "21.00");
      data.set("obraId", String(obraId));
      data.set("fecha", "2026-12-22");
      data.set("foto", new Blob([JPEG], { type: "image/jpeg" }), "ticket.jpg");
      data.set("idempotencyKey", "55555555-5555-4555-8555-555555555555");
      return data;
    };

    const first = await fetch(`${BASE}/api/compras`, { method: "POST", headers: { Cookie: maestroCookie }, body: form() });
    const second = await fetch(`${BASE}/api/compras`, { method: "POST", headers: { Cookie: maestroCookie }, body: form() });
    assert.equal(first.status, 201);
    assert.equal(second.status, 200);
    const firstBody = await first.json();
    const secondBody = await second.json();
    assert.equal(secondBody.id, firstBody.id);

    const cols = execFileSync("sqlite3", [findDb(persistDir), "PRAGMA table_info(compras);"], { encoding: "utf8" });
    assert.match(cols, /idempotency_key/);
    assert.match(cols, /foto_sha256/);
    const count = execFileSync("sqlite3", [findDb(persistDir), "SELECT COUNT(*) FROM compras;"], { encoding: "utf8" }).trim();
    assert.equal(count, "1");
  });
});
