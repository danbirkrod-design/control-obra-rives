import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const PORT = 8799;
const BASE = `http://127.0.0.1:${PORT}`;
const JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==",
  "base64"
);

let child;
let persistDir;
let rivesCookie;
let maestroCookie;
let obraId;

function cookieFrom(response) {
  const raw = response.headers.getSetCookie?.() || [];
  const session = raw.find((item) => item.startsWith("obra_sesion="));
  return session ? session.split(";")[0] : "";
}

async function api(path, { method = "GET", cookie, body, headers } = {}) {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body && !(body instanceof FormData) ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    body,
  });
  const data = await response.json().catch(() => ({}));
  return { response, data };
}

function compraForm({ key, proveedor = "Sodimac", monto = "85.50", fecha = "2026-12-22" } = {}) {
  const form = new FormData();
  form.set("proveedor", proveedor);
  form.set("monto", monto);
  form.set("obraId", String(obraId));
  form.set("fecha", fecha);
  form.set("foto", new Blob([JPEG], { type: "image/jpeg" }), "comprobante.jpg");
  if (key) form.set("idempotencyKey", key);
  return form;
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
  throw new Error("El worker de prueba no arrancó.");
}

before(async () => {
  persistDir = await mkdtemp(join(tmpdir(), "obra-d1-"));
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

  const rives = await fetch(`${BASE}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ usuario: "rives", clave: "prueba-rives" }),
  });
  rivesCookie = cookieFrom(rives);
  assert.equal(rives.status, 200);

  const maestro = await fetch(`${BASE}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ usuario: "maestro", clave: "prueba-maestro" }),
  });
  maestroCookie = cookieFrom(maestro);
  assert.equal(maestro.status, 200);

  const created = await api("/api/obras", {
    method: "POST",
    cookie: rivesCookie,
    body: JSON.stringify({ nombre: "Casa prueba", descripcion: "", precioAcordado: "1000" }),
  });
  assert.equal(created.response.status, 201);
  obraId = created.data.obra.id;
});

after(async () => {
  if (child?.pid) {
    try { process.kill(-child.pid, "SIGTERM"); } catch { /* already stopped */ }
    await delay(400);
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* already stopped */ }
  }
  if (persistDir) await rm(persistDir, { recursive: true, force: true });
});

describe("API de compras", () => {
  it("reenviar el mismo idempotency_key no crea otra compra", async () => {
    const key = "11111111-1111-4111-8111-111111111111";
    const first = await api("/api/compras", { method: "POST", cookie: maestroCookie, body: compraForm({ key }) });
    const second = await api("/api/compras", { method: "POST", cookie: maestroCookie, body: compraForm({ key }) });
    assert.equal(first.response.status, 201);
    assert.equal(second.response.status, 200);
    assert.equal(second.data.id, first.data.id);
    assert.equal(second.data.idempotent, true);

    const list = await api("/api/compras", { cookie: rivesCookie });
    const ids = list.data.compras.map((item) => item.id);
    assert.equal(ids.filter((id) => id === first.data.id).length, 1);
    assert.equal(new Set(ids).size, ids.length);
  });

  it("dos POST simultáneos con la misma clave dejan un solo registro", async () => {
    const key = "22222222-2222-4222-8222-222222222222";
    const [a, b] = await Promise.all([
      api("/api/compras", { method: "POST", cookie: maestroCookie, body: compraForm({ key, monto: "40.00" }) }),
      api("/api/compras", { method: "POST", cookie: maestroCookie, body: compraForm({ key, monto: "40.00" }) }),
    ]);
    const ids = [a.data.id, b.data.id];
    assert.equal(ids[0], ids[1]);
    const list = await api("/api/compras", { cookie: rivesCookie });
    assert.equal(list.data.compras.filter((item) => item.monto === 40).length, 1);
  });

  it("un cliente viejo sin clave no duplica el mismo comprobante en la ventana corta", async () => {
    const first = await api("/api/compras", {
      method: "POST",
      cookie: maestroCookie,
      body: compraForm({ proveedor: "Promart", monto: "19.90" }),
    });
    const retry = await api("/api/compras", {
      method: "POST",
      cookie: maestroCookie,
      body: compraForm({ proveedor: "Promart", monto: "19.90" }),
    });
    assert.equal(first.response.status, 201);
    assert.equal(retry.response.status, 200);
    assert.equal(retry.data.id, first.data.id);
  });

  it("GET /api/compras no repite filas aunque haya varias compras", async () => {
    const list = await api("/api/compras", { cookie: rivesCookie });
    const ids = list.data.compras.map((item) => item.id);
    assert.equal(new Set(ids).size, ids.length);
    assert.ok(ids.length >= 3);
  });

  it("Rives puede eliminar un duplicado y el maestro no", async () => {
    const created = await api("/api/compras", {
      method: "POST",
      cookie: maestroCookie,
      body: compraForm({ key: "33333333-3333-4333-8333-333333333333", proveedor: "Maestro", monto: "12.00" }),
    });
    const forbidden = await api(`/api/compras/${created.data.id}`, { method: "DELETE", cookie: maestroCookie, body: "{}" });
    assert.equal(forbidden.response.status, 403);

    const deleted = await api(`/api/compras/${created.data.id}`, { method: "DELETE", cookie: rivesCookie, body: "{}" });
    assert.equal(deleted.response.status, 200);
    const list = await api("/api/compras", { cookie: rivesCookie });
    assert.equal(list.data.compras.some((item) => item.id === created.data.id), false);
  });
});
