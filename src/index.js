// Control de obra - Cloudflare Worker + D1
import { FACTURACION, ROLES, ESTADOS } from "./constants.js";
import { calcularLiquidacion } from "./calc.js";
import { parseMoney, roundMoney } from "./money.js";
import {
  COMPRA_DEDUPE_WINDOW_MS,
  applyComprasDedupeMigrationOnce,
  compraFingerprint,
  dedupeBuckets,
  dedupeComprasExactas,
  hayComprasDuplicadas,
  isUniqueConstraintError,
  legacyIdempotencyKey,
  normalizeIdempotencyKey,
  uniqueById,
} from "./compras.js";
import {
  fridayOfPaymentWeek,
  limaDateISO,
  nowIso,
  paymentSaturday,
  previousFriday,
  saturdayOfPaymentWeek,
} from "./time.js";

const COOKIE = "obra_sesion";
const SESSION_DAYS = 14;
const MAX_FOTO_BYTES = 8 * 1024 * 1024;
const FOTO_PARTE = 700 * 1024; // D1 admite hasta 2 MB por fila; usamos partes de 700 KB
const MAX_FIRMA_CHARS = 400 * 1024;
const PBKDF2_ITER = 100000;

const SCHEMA = "-- Esquema Control de obra para Cloudflare D1 (SQLite)\nCREATE TABLE IF NOT EXISTS users (\n  id INTEGER PRIMARY KEY,\n  usuario TEXT NOT NULL UNIQUE,\n  nombre TEXT NOT NULL,\n  rol TEXT NOT NULL CHECK (rol IN ('dueno', 'maestro')),\n  clave_hash TEXT NOT NULL,\n  created_at TEXT NOT NULL\n);\n\nCREATE TABLE IF NOT EXISTS sessions (\n  token_hash TEXT PRIMARY KEY,\n  user_id INTEGER NOT NULL REFERENCES users(id),\n  created_at TEXT NOT NULL,\n  expires_at TEXT NOT NULL\n);\n\nCREATE TABLE IF NOT EXISTS obras (\n  id INTEGER PRIMARY KEY,\n  numero INTEGER NOT NULL UNIQUE,\n  nombre TEXT NOT NULL,\n  descripcion TEXT NOT NULL DEFAULT '',\n  precio_acordado REAL NOT NULL,\n  estado TEXT NOT NULL CHECK (estado IN ('en_proceso', 'terminada')),\n  avance REAL NOT NULL DEFAULT 0,\n  avance_liquidado REAL NOT NULL DEFAULT 0,\n  valor_liquidado REAL NOT NULL DEFAULT 0,\n  created_at TEXT NOT NULL,\n  updated_at TEXT NOT NULL\n);\n\nCREATE TABLE IF NOT EXISTS avance_eventos (\n  id INTEGER PRIMARY KEY,\n  obra_id INTEGER NOT NULL REFERENCES obras(id),\n  avance REAL NOT NULL,\n  estado TEXT NOT NULL,\n  user_id INTEGER NOT NULL REFERENCES users(id),\n  created_at TEXT NOT NULL\n);\n\nCREATE TABLE IF NOT EXISTS adelantos (\n  id INTEGER PRIMARY KEY,\n  obra_id INTEGER REFERENCES obras(id),\n  monto REAL NOT NULL,\n  fecha TEXT NOT NULL,\n  nota TEXT NOT NULL DEFAULT '',\n  registrado_por INTEGER NOT NULL REFERENCES users(id),\n  created_at TEXT NOT NULL,\n  pago_id INTEGER REFERENCES pagos(id)\n);\n\nCREATE TABLE IF NOT EXISTS pagos (\n  id INTEGER PRIMARY KEY,\n  viernes TEXT NOT NULL UNIQUE,\n  sabado TEXT NOT NULL,\n  trabajo_ejecutado REAL NOT NULL,\n  adelantos REAL NOT NULL,\n  monto REAL NOT NULL,\n  saldo_adelanto REAL NOT NULL DEFAULT 0,\n  detalle_json TEXT NOT NULL,\n  confirmado_por INTEGER NOT NULL REFERENCES users(id),\n  confirmado_at TEXT NOT NULL,\n  firma_png TEXT,\n  firmado_por_nombre TEXT\n);\n\nCREATE TABLE IF NOT EXISTS compras (\n  id INTEGER PRIMARY KEY,\n  proveedor TEXT NOT NULL,\n  monto REAL NOT NULL,\n  obra_id INTEGER NOT NULL REFERENCES obras(id),\n  fecha TEXT NOT NULL,\n  foto_nombre TEXT NOT NULL,\n  foto_mime TEXT NOT NULL,\n  facturado_a TEXT NOT NULL,\n  ruc TEXT NOT NULL,\n  registrado_por INTEGER NOT NULL REFERENCES users(id),\n  created_at TEXT NOT NULL,\n  idempotency_key TEXT,\n  foto_sha256 TEXT\n);\n\nCREATE UNIQUE INDEX IF NOT EXISTS idx_compras_idempotency_key ON compras(idempotency_key);\n\nCREATE INDEX IF NOT EXISTS idx_compras_dedupe ON compras(registrado_por, proveedor, monto, obra_id, fecha, foto_sha256, created_at);\n\n-- Fotos de comprobantes guardadas en D1 por partes (cada parte < 1 MB)\nCREATE TABLE IF NOT EXISTS fotos (\n  compra_id INTEGER NOT NULL REFERENCES compras(id),\n  parte INTEGER NOT NULL,\n  datos BLOB NOT NULL,\n  PRIMARY KEY (compra_id, parte)\n);\n\nCREATE TABLE IF NOT EXISTS login_intentos (\n  clave TEXT PRIMARY KEY,\n  cuenta INTEGER NOT NULL,\n  reinicio INTEGER NOT NULL\n);\n\nCREATE TABLE IF NOT EXISTS meta (\n  clave TEXT PRIMARY KEY,\n  valor INTEGER NOT NULL\n);\nINSERT OR IGNORE INTO meta (clave, valor) VALUES ('revision', 1);\n\nCREATE TABLE IF NOT EXISTS schema_migrations (\n  id TEXT PRIMARY KEY,\n  applied_at TEXT NOT NULL\n);\n";

const enc = new TextEncoder();

// ---------- utilidades ----------
function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });
}
function err(status, error) {
  return json({ error }, status);
}
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function b64(bytes) {
  let s = "";
  const arr = new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i += 0x8000) s += String.fromCharCode(...arr.subarray(i, i + 0x8000));
  return btoa(s);
}
function unb64(str) {
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function hex(bytes) {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function sha256Hex(text) {
  return hex(await crypto.subtle.digest("SHA-256", enc.encode(text)));
}

// Formato: pbkdf2$<iteraciones>$<salt b64>$<hash b64>
export async function hashPassword(password, iter = PBKDF2_ITER) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const bits = await pbkdf2(password, salt, iter);
  return `pbkdf2$${iter}$${b64(salt)}$${b64(bits)}`;
}
async function pbkdf2(password, salt, iter) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(
    await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: iter }, key, 256)
  );
}
async function verifyPassword(password, stored) {
  const parts = String(stored || "").split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
  const iter = Number(parts[1]);
  const salt = unb64(parts[2]);
  const expected = unb64(parts[3]);
  const actual = await pbkdf2(password, salt, iter);
  if (actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) diff |= actual[i] ^ expected[i];
  return diff === 0;
}

// ---------- base de datos ----------
let schemaReady = null;
async function ensureSchema(db) {
  if (!schemaReady) {
    schemaReady = (async () => {
      const row = await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='users'").first();
      if (!row) {
        const statements = SCHEMA.split(/;\s*\n/)
          .map((s) => s.replace(/^\s*--.*$/gm, "").trim())
          .filter(Boolean);
        await db.batch(statements.map((s) => db.prepare(s)));
      }
      await migrateSchema(db);
    })().catch((e) => {
      schemaReady = null;
      throw e;
    });
  }
  return schemaReady;
}

async function migrateSchema(db) {
  const cols = await db.prepare("PRAGMA table_info(compras)").all();
  const names = new Set((cols.results || []).map((col) => col.name));
  if (!names.has("idempotency_key")) {
    await db.prepare("ALTER TABLE compras ADD COLUMN idempotency_key TEXT").run();
  }
  if (!names.has("foto_sha256")) {
    await db.prepare("ALTER TABLE compras ADD COLUMN foto_sha256 TEXT").run();
  }
  await db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_compras_idempotency_key ON compras(idempotency_key)").run();
  await db.prepare(
    "CREATE INDEX IF NOT EXISTS idx_compras_dedupe ON compras(registrado_por, proveedor, monto, obra_id, fecha, foto_sha256, created_at)"
  ).run();
  try {
    const cleanup = await applyComprasDedupeMigrationOnce(db, nowIso());
    if (cleanup.eliminadas > 0) await bump(db);
  } catch (error) {
    console.error("No se pudieron limpiar las compras duplicadas.", error?.stack || error);
  }
}

// Crea las cuentas rives y maestro solo si no existen y si hay secretos con sus claves.
async function ensureUsers(env) {
  const db = env.DB;
  const accounts = [
    { usuario: "rives", nombre: "Rives", rol: ROLES.DUENO, clave: env.CLAVE_RIVES },
    { usuario: "maestro", nombre: "Anthony Salvatierra", rol: ROLES.MAESTRO, clave: env.CLAVE_MAESTRO },
  ];
  for (const a of accounts) {
    const exists = await db.prepare("SELECT id FROM users WHERE usuario = ?").bind(a.usuario).first();
    if (exists) continue;
    if (!a.clave || String(a.clave).length < 6) continue;
    const hash = await hashPassword(String(a.clave));
    await db
      .prepare("INSERT OR IGNORE INTO users (usuario, nombre, rol, clave_hash, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind(a.usuario, a.nombre, a.rol, hash, nowIso())
      .run();
  }
}

async function bump(db) {
  await db.prepare("UPDATE meta SET valor = valor + 1 WHERE clave = 'revision'").run();
}

const q = {
  async get(db, sql, ...args) {
    return db.prepare(sql).bind(...args).first();
  },
  async all(db, sql, ...args) {
    return (await db.prepare(sql).bind(...args).all()).results;
  },
  async run(db, sql, ...args) {
    return db.prepare(sql).bind(...args).run();
  },
};

// ---------- sesión ----------
function readCookie(request, name) {
  const header = request.headers.get("Cookie") || "";
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return null;
}
function sessionCookie(token, request, maxAge) {
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}
async function createSession(db, userId) {
  const token = hex(crypto.getRandomValues(new Uint8Array(32)));
  const created = new Date();
  const expires = new Date(created.getTime() + SESSION_DAYS * 86400000);
  await q.run(db, "INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
    await sha256Hex(token), userId, created.toISOString(), expires.toISOString());
  return token;
}
async function userFromRequest(db, request) {
  const token = readCookie(request, COOKIE);
  if (!token) return null;
  return q.get(db, `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
                    WHERE s.token_hash = ? AND s.expires_at > ?`, await sha256Hex(token), nowIso());
}
function publicUser(row) {
  return { id: row.id, usuario: row.usuario, nombre: row.nombre, rol: row.rol };
}

async function tooManyLogins(db, ip) {
  const now = Date.now();
  const row = await q.get(db, "SELECT * FROM login_intentos WHERE clave = ?", ip);
  if (!row || now > row.reinicio) {
    await q.run(db, "INSERT OR REPLACE INTO login_intentos (clave, cuenta, reinicio) VALUES (?, 1, ?)", ip, now + 15 * 60000);
    return false;
  }
  await q.run(db, "UPDATE login_intentos SET cuenta = cuenta + 1 WHERE clave = ?", ip);
  return row.cuenta + 1 > 20;
}

async function readJson(request) {
  const text = await request.text();
  if (text.length > 600 * 1024) throw new HttpError(413, "La solicitud es demasiado grande.");
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "Solicitud inválida.");
  }
}

// ---------- obras y pagos ----------
function obraPublica(row) {
  return {
    id: row.id,
    numero: row.numero,
    etiqueta: `Obra ${row.numero}`,
    nombre: row.nombre,
    descripcion: row.descripcion,
    precioAcordado: roundMoney(row.precio_acordado),
    estado: row.estado,
    avance: Number(row.avance),
    avanceLiquidado: Number(row.avance_liquidado),
    valorGanado: roundMoney((row.precio_acordado * row.avance) / 100),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
const listObras = async (db) => (await q.all(db, "SELECT * FROM obras ORDER BY numero ASC")).map(obraPublica);
const getObra = (db, id) => q.get(db, "SELECT * FROM obras WHERE id = ?", id);
const pagoPorViernes = (db, viernes) => q.get(db, "SELECT * FROM pagos WHERE viernes = ?", viernes);
const pendingAdelantos = (db) =>
  q.all(db, `SELECT a.*, o.numero AS obra_numero, o.nombre AS obra_nombre, u.nombre AS registrado_nombre
             FROM adelantos a LEFT JOIN obras o ON o.id = a.obra_id
             JOIN users u ON u.id = a.registrado_por
             WHERE a.pago_id IS NULL ORDER BY a.fecha DESC, a.id DESC`);

async function primeraFechaObra(db) {
  const row = await q.get(db, "SELECT MIN(created_at) AS primera FROM obras");
  if (!row?.primera) return null;
  return limaDateISO(new Date(row.primera));
}
async function hayPendiente(db) {
  const adelantos = (await q.get(db, "SELECT COUNT(*) AS n FROM adelantos WHERE pago_id IS NULL")).n;
  const avance = (await q.get(db,
    "SELECT COUNT(*) AS n FROM obras WHERE avance > avance_liquidado OR valor_liquidado = 0 AND avance > 0")).n;
  return adelantos > 0 || avance > 0;
}
async function periodoVisible(db, hoy = limaDateISO()) {
  const viernesActual = fridayOfPaymentWeek(hoy);
  const viernesAnterior = previousFriday(viernesActual);
  const pagoAnterior = await pagoPorViernes(db, viernesAnterior);
  const inicio = await primeraFechaObra(db);
  const semanaAnteriorExistia = Boolean(inicio && inicio <= viernesAnterior);
  if (!pagoAnterior && semanaAnteriorExistia && (await hayPendiente(db)) && hoy >= paymentSaturday(viernesAnterior)) {
    return { viernes: viernesAnterior, sabadoSemana: saturdayOfPaymentWeek(viernesAnterior),
      sabadoPago: paymentSaturday(viernesAnterior), cerrado: true, pagoExistente: null };
  }
  const pagoActual = await pagoPorViernes(db, viernesActual);
  return { viernes: viernesActual, sabadoSemana: saturdayOfPaymentWeek(viernesActual),
    sabadoPago: paymentSaturday(viernesActual), cerrado: hoy >= viernesActual, pagoExistente: pagoActual };
}

async function buildCalculo(db) {
  const hoy = limaDateISO();
  const periodo = await periodoVisible(db, hoy);
  const pago = periodo.pagoExistente || (await pagoPorViernes(db, periodo.viernes));

  if (pago) {
    const confirmador = await q.get(db, "SELECT nombre, rol FROM users WHERE id = ?", pago.confirmado_por);
    return {
      hoy, viernes: pago.viernes, sabadoSemana: saturdayOfPaymentWeek(pago.viernes), sabadoPago: pago.sabado,
      cerrado: true, pagado: true,
      trabajoEjecutado: roundMoney(pago.trabajo_ejecutado), adelantos: roundMoney(pago.adelantos),
      montoAPagar: roundMoney(pago.monto), saldoAdelanto: roundMoney(pago.saldo_adelanto),
      detalle: JSON.parse(pago.detalle_json), adelantosDetalle: [],
      confirmadoPor: confirmador?.nombre || "", confirmadoRol: confirmador?.rol || "",
      confirmadoAt: pago.confirmado_at, pagoId: pago.id, tieneFirma: Boolean(pago.firma_png),
      firmadoPorNombre: pago.firmado_por_nombre || "",
      puedeConfirmar: false,
    };
  }

  const obras = await q.all(db, "SELECT * FROM obras ORDER BY numero ASC");
  const valorLiquidadoPorObra = Object.fromEntries(obras.map((o) => [o.id, Number(o.valor_liquidado)]));
  const adelantos = await pendingAdelantos(db);
  const calc = calcularLiquidacion({ obras, valorLiquidadoPorObra, adelantosPendientes: adelantos });
  return {
    hoy, viernes: periodo.viernes, sabadoSemana: periodo.sabadoSemana, sabadoPago: periodo.sabadoPago,
    cerrado: periodo.cerrado || hoy >= periodo.viernes, pagado: false, ...calc,
    adelantosDetalle: adelantos.map((item) => ({
      id: item.id, monto: roundMoney(item.monto), fecha: item.fecha, nota: item.nota,
      obraNumero: item.obra_numero, obraNombre: item.obra_nombre, registradoPor: item.registrado_nombre,
    })),
    puedeConfirmar: obras.length > 0 || adelantos.length > 0,
  };
}

async function sha256Bytes(bytes) {
  return hex(await crypto.subtle.digest("SHA-256", bytes));
}

function compraPublica(item) {
  return {
    id: item.id, proveedor: item.proveedor, monto: roundMoney(item.monto), obraId: item.obra_id,
    obraNumero: item.obra_numero, obraNombre: item.obra_nombre, fecha: item.fecha,
    fotoUrl: `/api/compras/${item.id}/foto`, facturadoA: item.facturado_a, ruc: item.ruc,
    registradoPor: item.registrado_nombre, createdAt: item.created_at,
  };
}

async function compraPorIdempotencia(db, key) {
  if (!key) return null;
  return q.get(db, "SELECT id FROM compras WHERE idempotency_key = ?", key);
}

async function compraDuplicadaReciente(db, { userId, proveedor, monto, obraId, fecha, fotoSha256 }) {
  const since = new Date(Date.now() - COMPRA_DEDUPE_WINDOW_MS).toISOString();
  return q.get(
    db,
    `SELECT id FROM compras
     WHERE registrado_por = ? AND proveedor = ? AND monto = ? AND obra_id = ? AND fecha = ?
       AND foto_sha256 = ? AND created_at >= ?
     ORDER BY id DESC LIMIT 1`,
    userId, proveedor, monto, obraId, fecha, fotoSha256, since
  );
}

async function respuestaCompraExistente(compraId) {
  return json({ id: compraId, facturacion: FACTURACION, idempotent: true }, 200);
}

async function guardarFotoCompra(db, compraId, bytes) {
  const stmts = [];
  for (let off = 0, parte = 0; off < bytes.length; off += FOTO_PARTE, parte++) {
    stmts.push(db.prepare("INSERT INTO fotos (compra_id, parte, datos) VALUES (?, ?, ?)")
      .bind(compraId, parte, bytes.slice(off, off + FOTO_PARTE)));
  }
  try {
    await db.batch(stmts);
  } catch (e) {
    await q.run(db, "DELETE FROM fotos WHERE compra_id = ?", compraId);
    await q.run(db, "DELETE FROM compras WHERE id = ?", compraId);
    throw e;
  }
}

function detectImage(b) {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: "image/jpeg", ext: "jpg" };
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return { mime: "image/png", ext: "png" };
  if (b.length >= 12 && String.fromCharCode(...b.subarray(0, 4)) === "RIFF" && String.fromCharCode(...b.subarray(8, 12)) === "WEBP")
    return { mime: "image/webp", ext: "webp" };
  return null;
}

function validarFirma(firma) {
  if (firma == null || firma === "") return null;
  const s = String(firma);
  if (!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(s)) throw new HttpError(400, "La firma no es válida.");
  if (s.length > MAX_FIRMA_CHARS) throw new HttpError(400, "La firma es demasiado grande.");
  const bytes = unb64(s.slice("data:image/png;base64,".length));
  if (!detectImage(bytes) || bytes[1] !== 0x50) throw new HttpError(400, "La firma no es válida.");
  return s;
}

// ---------- rutas ----------
async function api(request, env, ctx, url) {
  const db = env.DB;
  const method = request.method;
  const p = url.pathname;
  const m = (re) => p.match(re);

  if (p === "/api/salud" && method === "GET") return json({ ok: true, zona: "America/Lima", moneda: "PEN" });

  if (p === "/api/login" && method === "POST") {
    const ip = request.headers.get("CF-Connecting-IP") || "local";
    if (await tooManyLogins(db, ip)) return err(429, "Demasiados intentos. Espera unos minutos.");
    const body = await readJson(request);
    const usuario = String(body?.usuario || "").trim().toLowerCase();
    const clave = String(body?.clave || "");
    await ensureUsers(env);
    const user = await q.get(db, "SELECT * FROM users WHERE usuario = ?", usuario);
    if (!user) {
      const total = (await q.get(db, "SELECT COUNT(*) AS n FROM users")).n;
      if (total < 2) return err(503, "Las cuentas todavía no están configuradas. Falta definir las claves en Cloudflare.");
    }
    if (!user || !(await verifyPassword(clave, user.clave_hash))) return err(401, "Usuario o clave incorrectos.");
    const token = await createSession(db, user.id);
    return json({ user: publicUser(user) }, 200, { "Set-Cookie": sessionCookie(token, request, SESSION_DAYS * 86400) });
  }

  if (p === "/api/logout" && method === "POST") {
    const token = readCookie(request, COOKIE);
    if (token) await q.run(db, "DELETE FROM sessions WHERE token_hash = ?", await sha256Hex(token));
    return json({ ok: true }, 200, { "Set-Cookie": sessionCookie("", request, 0) });
  }

  const user = await userFromRequest(db, request);
  if (!user) return err(401, "Debes iniciar sesión.");
  const needRole = (rol) => {
    if (user.rol !== rol) throw new HttpError(403, "No tienes permiso para esta acción.");
  };

  if (p === "/api/me" && method === "GET") return json({ user: publicUser(user) });

  if (p === "/api/revision" && method === "GET") {
    const row = await q.get(db, "SELECT valor FROM meta WHERE clave = 'revision'");
    return json({ revision: row?.valor ?? 0 });
  }

  // Compatibilidad: el cliente usa /api/revision; este flujo avisa cuando cambia la revisión.
  if (p === "/api/eventos" && method === "GET") {
    let last = (await q.get(db, "SELECT valor FROM meta WHERE clave = 'revision'"))?.valor ?? 0;
    const stream = new ReadableStream({
      async start(controller) {
        const send = (obj) => controller.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`));
        send({ tipo: "conectado", at: nowIso() });
        for (let i = 0; i < 10; i++) {
          await new Promise((r) => setTimeout(r, 2500));
          try {
            const cur = (await q.get(db, "SELECT valor FROM meta WHERE clave = 'revision'"))?.valor ?? 0;
            if (cur !== last) { last = cur; send({ tipo: "cambio", at: nowIso() }); }
            else send({ tipo: "ping", at: nowIso() });
          } catch { break; }
        }
        try { controller.close(); } catch {}
      },
    });
    return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
  }

  if (p === "/api/facturacion" && method === "GET") return json({ ...FACTURACION, fijo: true });

  if (p === "/api/obras" && method === "GET") return json({ obras: await listObras(db) });

  if (p === "/api/obras" && method === "POST") {
    needRole(ROLES.DUENO);
    const body = await readJson(request);
    const nombre = String(body?.nombre || "").trim();
    const descripcion = String(body?.descripcion || "").trim();
    const precio = parseMoney(body?.precioAcordado);
    if (!nombre) return err(400, "El nombre de la obra es obligatorio.");
    if (!Number.isFinite(precio) || precio <= 0) return err(400, "El precio acordado debe ser mayor a cero.");
    const stamp = nowIso();
    // Número asignado en la misma sentencia para evitar duplicados con escrituras simultáneas.
    const res = await q.run(db, `INSERT INTO obras
      (numero, nombre, descripcion, precio_acordado, estado, avance, avance_liquidado, valor_liquidado, created_at, updated_at)
      VALUES ((SELECT COALESCE(MAX(numero), 0) + 1 FROM obras), ?, ?, ?, ?, 0, 0, 0, ?, ?)`,
      nombre, descripcion, precio, ESTADOS.EN_PROCESO, stamp, stamp);
    await bump(db);
    return json({ obra: obraPublica(await getObra(db, res.meta.last_row_id)) }, 201);
  }

  let mm = m(/^\/api\/obras\/(\d+)$/);
  if (mm && method === "PATCH") {
    needRole(ROLES.DUENO);
    const obra = await getObra(db, Number(mm[1]));
    if (!obra) return err(404, "Obra no encontrada.");
    const body = await readJson(request);
    const nombre = body?.nombre != null ? String(body.nombre).trim() : obra.nombre;
    const descripcion = body?.descripcion != null ? String(body.descripcion).trim() : obra.descripcion;
    const precio = body?.precioAcordado != null ? parseMoney(body.precioAcordado) : obra.precio_acordado;
    if (!nombre) return err(400, "El nombre de la obra es obligatorio.");
    if (!Number.isFinite(precio) || precio <= 0) return err(400, "El precio acordado debe ser mayor a cero.");
    await q.run(db, "UPDATE obras SET nombre = ?, descripcion = ?, precio_acordado = ?, updated_at = ? WHERE id = ?",
      nombre, descripcion, precio, nowIso(), obra.id);
    await bump(db);
    return json({ obra: obraPublica(await getObra(db, obra.id)) });
  }

  mm = m(/^\/api\/obras\/(\d+)\/avance$/);
  if (mm && method === "PATCH") {
    needRole(ROLES.MAESTRO);
    const obra = await getObra(db, Number(mm[1]));
    if (!obra) return err(404, "Obra no encontrada.");
    const body = await readJson(request);
    let estado = body?.estado != null ? String(body.estado) : obra.estado;
    if (![ESTADOS.EN_PROCESO, ESTADOS.TERMINADA].includes(estado)) return err(400, "Estado inválido.");
    let avance = body?.avance != null ? Number(body.avance) : Number(obra.avance);
    if (!Number.isFinite(avance) || avance < 0 || avance > 100) return err(400, "El avance debe estar entre 0 y 100.");
    avance = Math.round(avance * 10) / 10;
    if (estado === ESTADOS.TERMINADA) avance = 100;
    if (avance < Number(obra.avance_liquidado))
      return err(400, "El avance no puede bajar de lo ya pagado en liquidaciones anteriores.");
    const stamp = nowIso();
    await db.batch([
      db.prepare("UPDATE obras SET avance = ?, estado = ?, updated_at = ? WHERE id = ?").bind(avance, estado, stamp, obra.id),
      db.prepare("INSERT INTO avance_eventos (obra_id, avance, estado, user_id, created_at) VALUES (?, ?, ?, ?, ?)")
        .bind(obra.id, avance, estado, user.id, stamp),
    ]);
    await bump(db);
    return json({ obra: obraPublica(await getObra(db, obra.id)) });
  }

  if (p === "/api/adelantos" && method === "GET") {
    const rows = await q.all(db, `SELECT a.*, o.numero AS obra_numero, o.nombre AS obra_nombre, u.nombre AS registrado_nombre
      FROM adelantos a LEFT JOIN obras o ON o.id = a.obra_id JOIN users u ON u.id = a.registrado_por ORDER BY a.id DESC`);
    return json({ adelantos: rows.map((item) => ({
      id: item.id, obraId: item.obra_id, obraNumero: item.obra_numero, obraNombre: item.obra_nombre,
      monto: roundMoney(item.monto), fecha: item.fecha, nota: item.nota, registradoPor: item.registrado_nombre,
      aplicado: Boolean(item.pago_id), createdAt: item.created_at })) });
  }

  if (p === "/api/adelantos" && method === "POST") {
    needRole(ROLES.DUENO);
    const body = await readJson(request);
    const monto = parseMoney(body?.monto);
    const fecha = String(body?.fecha || limaDateISO());
    const nota = String(body?.nota || "").trim();
    const obraId = body?.obraId ? Number(body.obraId) : null;
    if (!Number.isFinite(monto) || monto <= 0) return err(400, "El adelanto debe ser mayor a cero.");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return err(400, "La fecha del adelanto no es válida.");
    if (obraId && !(await getObra(db, obraId))) return err(400, "La obra del adelanto no existe.");
    const res = await q.run(db, `INSERT INTO adelantos (obra_id, monto, fecha, nota, registrado_por, created_at, pago_id)
      VALUES (?, ?, ?, ?, ?, ?, NULL)`, obraId, monto, fecha, nota, user.id, nowIso());
    await bump(db);
    return json({ id: res.meta.last_row_id }, 201);
  }

  if (p === "/api/pagos/calculo" && method === "GET")
    return json({ calculo: await buildCalculo(db), facturacion: FACTURACION });

  if (p === "/api/pagos" && method === "GET") {
    const rows = await q.all(db, `SELECT p.*, u.nombre AS confirmado_nombre, u.rol AS confirmado_rol
      FROM pagos p JOIN users u ON u.id = p.confirmado_por ORDER BY p.id DESC`);
    return json({ pagos: rows.map((pago) => ({
      id: pago.id, viernes: pago.viernes, sabado: pago.sabado,
      trabajoEjecutado: roundMoney(pago.trabajo_ejecutado), adelantos: roundMoney(pago.adelantos),
      monto: roundMoney(pago.monto), saldoAdelanto: roundMoney(pago.saldo_adelanto),
      detalle: JSON.parse(pago.detalle_json), confirmadoPor: pago.confirmado_nombre,
      confirmadoRol: pago.confirmado_rol, confirmadoAt: pago.confirmado_at,
      tieneFirma: Boolean(pago.firma_png), firmadoPorNombre: pago.firmado_por_nombre || "",
      firmaUrl: pago.firma_png ? `/api/pagos/${pago.id}/firma` : null })) });
  }

  mm = m(/^\/api\/pagos\/(\d+)\/firma$/);
  if (mm && method === "GET") {
    const pago = await q.get(db, "SELECT firma_png FROM pagos WHERE id = ?", Number(mm[1]));
    if (!pago?.firma_png) return err(404, "Firma no encontrada.");
    const bytes = unb64(pago.firma_png.slice("data:image/png;base64,".length));
    return new Response(bytes, { headers: { "Content-Type": "image/png", "Cache-Control": "private, max-age=3600" } });
  }

  if (p === "/api/pagos/confirmar" && method === "POST") {
    needRole(ROLES.DUENO);
    const body = await readJson(request);
    const firma = validarFirma(body?.firma);
    const firmadoPorNombre = firma ? String(body?.firmadoPorNombre || "Anthony Salvatierra").trim().slice(0, 120) : null;
    const calculo = await buildCalculo(db);
    if (calculo.pagado || (await pagoPorViernes(db, calculo.viernes))) return err(409, "Este pago semanal ya fue confirmado.");
    if (!calculo.puedeConfirmar) return err(400, "No hay trabajo ni adelantos para liquidar.");

    const stamp = nowIso();
    let pagoId;
    try {
      const ins = await q.run(db, `INSERT INTO pagos
        (viernes, sabado, trabajo_ejecutado, adelantos, monto, saldo_adelanto, detalle_json, confirmado_por, confirmado_at, firma_png, firmado_por_nombre)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        calculo.viernes, calculo.sabadoPago, calculo.trabajoEjecutado, calculo.adelantos, calculo.montoAPagar,
        calculo.saldoAdelanto, JSON.stringify(calculo.detalle), user.id, stamp, firma, firmadoPorNombre);
      pagoId = ins.meta.last_row_id;
    } catch (e) {
      if (String(e?.message || e).includes("UNIQUE")) return err(409, "Este pago semanal ya fue confirmado.");
      throw e;
    }

    const obras = await q.all(db, "SELECT * FROM obras");
    const stmts = obras.map((obra) =>
      db.prepare("UPDATE obras SET avance_liquidado = ?, valor_liquidado = ?, updated_at = ? WHERE id = ?")
        .bind(obra.avance, roundMoney((obra.precio_acordado * obra.avance) / 100), stamp, obra.id));
    stmts.push(db.prepare("UPDATE adelantos SET pago_id = ? WHERE pago_id IS NULL").bind(pagoId));
    if (calculo.saldoAdelanto > 0) {
      stmts.push(db.prepare(`INSERT INTO adelantos (obra_id, monto, fecha, nota, registrado_por, created_at, pago_id)
        VALUES (NULL, ?, ?, ?, ?, ?, NULL)`)
        .bind(calculo.saldoAdelanto, limaDateISO(), "Saldo de adelanto no cubierto por el trabajo de la semana", user.id, stamp));
    }
    await db.batch(stmts);
    await bump(db);
    return json({ calculo: await buildCalculo(db) }, 201);
  }

  if (p === "/api/compras" && method === "GET") {
    const rows = uniqueById(await q.all(db, `SELECT c.id, c.proveedor, c.monto, c.obra_id, c.fecha,
        c.facturado_a, c.ruc, c.created_at, o.numero AS obra_numero, o.nombre AS obra_nombre,
        u.nombre AS registrado_nombre
      FROM compras c
      JOIN obras o ON o.id = c.obra_id
      JOIN users u ON u.id = c.registrado_por
      ORDER BY c.fecha DESC, c.id DESC`));
    const stored = await q.all(db, "SELECT * FROM compras");
    return json({
      facturacion: FACTURACION,
      compras: rows.map(compraPublica),
      hayDuplicados: hayComprasDuplicadas(stored),
    });
  }

  if (p === "/api/compras/deduplicar" && method === "POST") {
    needRole(ROLES.DUENO);
    const result = await dedupeComprasExactas(db);
    if (result.eliminadas > 0) await bump(db);
    return json({
      ok: true,
      eliminadas: result.eliminadas,
      grupos: result.grupos,
      conservadas: result.conservadas,
    });
  }

  if (p === "/api/compras" && method === "POST") {
    const len = Number(request.headers.get("Content-Length") || 0);
    if (len > MAX_FOTO_BYTES + 64 * 1024) return err(400, "No se pudo subir la foto. Revisa el archivo y el tamaño (máx. 8 MB).");
    let form;
    try { form = await request.formData(); } catch { return err(400, "No se pudo subir la foto. Revisa el archivo y el tamaño (máx. 8 MB)."); }
    if (form.get("facturadoA") || form.get("ruc") || form.get("razonSocial"))
      return err(400, "La facturación es fija y no se puede cambiar desde la app.");
    const proveedor = String(form.get("proveedor") || "").trim();
    const monto = parseMoney(form.get("monto"));
    const obraId = Number(form.get("obraId"));
    const fecha = String(form.get("fecha") || limaDateISO());
    if (!proveedor) return err(400, "El proveedor es obligatorio.");
    if (!Number.isFinite(monto) || monto <= 0) return err(400, "El monto de la compra debe ser mayor a cero.");
    if (!(await getObra(db, obraId))) return err(400, "Debes asociar la compra a una obra.");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return err(400, "La fecha de la compra no es válida.");
    const file = form.get("foto");
    if (!file || typeof file === "string" || !file.size) return err(400, "Debes adjuntar la foto del comprobante.");
    if (file.size > MAX_FOTO_BYTES) return err(400, "No se pudo subir la foto. Revisa el archivo y el tamaño (máx. 8 MB).");
    const bytes = new Uint8Array(await file.arrayBuffer());
    const image = detectImage(bytes);
    if (!image) return err(400, "La foto debe ser JPG, PNG o WEBP.");

    const fotoSha256 = await sha256Bytes(bytes);
    const clientKey = normalizeIdempotencyKey(form.get("idempotencyKey") || request.headers.get("Idempotency-Key"));
    if (clientKey) {
      const existing = await compraPorIdempotencia(db, clientKey);
      if (existing) return respuestaCompraExistente(existing.id);
    } else {
      const recent = await compraDuplicadaReciente(db, {
        userId: user.id, proveedor, monto, obraId, fecha, fotoSha256,
      });
      if (recent) return respuestaCompraExistente(recent.id);
    }

    const fingerprint = compraFingerprint({
      userId: user.id, proveedor, monto, obraId, fecha, fotoSha256,
    });
    const insertKey = clientKey || legacyIdempotencyKey(fingerprint, dedupeBuckets()[0]);
    if (!clientKey) {
      for (const bucket of dedupeBuckets()) {
        const existing = await compraPorIdempotencia(db, legacyIdempotencyKey(fingerprint, bucket));
        if (existing) return respuestaCompraExistente(existing.id);
      }
    }

    const fotoNombre = `${crypto.randomUUID()}.${image.ext}`;
    let compraId;
    try {
      const ins = await q.run(db, `INSERT INTO compras
        (proveedor, monto, obra_id, fecha, foto_nombre, foto_mime, facturado_a, ruc, registrado_por, created_at, idempotency_key, foto_sha256)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        proveedor, monto, obraId, fecha, fotoNombre, image.mime, FACTURACION.razonSocial, FACTURACION.ruc,
        user.id, nowIso(), insertKey, fotoSha256);
      compraId = ins.meta.last_row_id;
    } catch (e) {
      if (isUniqueConstraintError(e)) {
        const existing = await compraPorIdempotencia(db, insertKey);
        if (existing) return respuestaCompraExistente(existing.id);
      }
      throw e;
    }
    await guardarFotoCompra(db, compraId, bytes);
    await bump(db);
    return json({ id: compraId, facturacion: FACTURACION }, 201);
  }

  mm = m(/^\/api\/compras\/(\d+)$/);
  if (mm && method === "DELETE") {
    needRole(ROLES.DUENO);
    const compra = await q.get(db, "SELECT id FROM compras WHERE id = ?", Number(mm[1]));
    if (!compra) return err(404, "Compra no encontrada.");
    await db.batch([
      db.prepare("DELETE FROM fotos WHERE compra_id = ?").bind(compra.id),
      db.prepare("DELETE FROM compras WHERE id = ?").bind(compra.id),
    ]);
    await bump(db);
    return json({ ok: true });
  }

  mm = m(/^\/api\/compras\/(\d+)\/foto$/);
  if (mm && method === "GET") {
    const compra = await q.get(db, "SELECT * FROM compras WHERE id = ?", Number(mm[1]));
    if (!compra) return err(404, "Compra no encontrada.");
    const partes = await q.all(db, "SELECT datos FROM fotos WHERE compra_id = ? ORDER BY parte ASC", compra.id);
    if (!partes.length) return err(404, "Foto no encontrada.");
    const chunks = partes.map((r) => (r.datos instanceof ArrayBuffer ? new Uint8Array(r.datos) : Uint8Array.from(r.datos)));
    const total = chunks.reduce((n, c) => n + c.length, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.length; }
    return new Response(out, { headers: { "Content-Type": compra.foto_mime, "Cache-Control": "private, max-age=3600" } });
  }

  return err(404, "No encontrado.");
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    let response;
    if (url.pathname.startsWith("/api/")) {
      try {
        if (!env.DB) throw new Error("Falta la base de datos D1 (binding DB).");
        await ensureSchema(env.DB);
        response = await api(request, env, ctx, url);
      } catch (e) {
        if (e instanceof HttpError) response = err(e.status, e.message);
        else {
          console.error(e?.stack || e);
          response = err(500, "Ocurrió un error en el servidor.");
        }
      }
    } else if (env.ASSETS) {
      response = await env.ASSETS.fetch(request);
    } else {
      response = new Response("No encontrado", { status: 404 });
    }
    const headers = new Headers(response.headers);
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Referrer-Policy", "same-origin");
    headers.set("X-Frame-Options", "DENY");
    return new Response(response.body, { status: response.status, headers });
  },
};
