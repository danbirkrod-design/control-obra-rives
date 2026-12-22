import { roundMoney } from "./money.js";

export const COMPRA_DEDUPE_WINDOW_MS = 90_000;
export const COMPRA_DEDUPE_BUCKET_MS = 90_000;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function normalizeIdempotencyKey(value) {
  const key = String(value || "").trim();
  if (!key) return null;
  if (key.length > 80) return null;
  if (UUID_RE.test(key)) return key.toLowerCase();
  if (/^[A-Za-z0-9._:-]{8,80}$/.test(key)) return key;
  return null;
}

export function compraFingerprint({ userId, proveedor, monto, obraId, fecha, fotoSha256 }) {
  return [
    userId,
    String(proveedor || "").trim().toLowerCase(),
    roundMoney(monto),
    obraId,
    fecha,
    fotoSha256 || "sin-foto",
  ].join("|");
}

export function legacyIdempotencyKey(fingerprint, bucket) {
  return `legacy:${fingerprint}:${bucket}`;
}

export function dedupeBuckets(now = Date.now(), bucketMs = COMPRA_DEDUPE_BUCKET_MS) {
  const current = Math.floor(now / bucketMs);
  return [current, current - 1];
}

export function uniqueById(rows) {
  const seen = new Set();
  const out = [];
  for (const row of rows || []) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    out.push(row);
  }
  return out;
}

export function isUniqueConstraintError(error) {
  return String(error?.message || error || "").includes("UNIQUE");
}

export const COMPRA_DEDUPE_MIGRATION_ID = "dedupe_compras_exactas_v1";
export const COMPRA_EXACT_DUPLICATE_WINDOW_MS = 15 * 60 * 1000;

export function normalizeProveedor(value) {
  return String(value || "").trim().toLowerCase();
}

function normalizeText(value) {
  return String(value || "").trim().toLowerCase();
}

function compraDetalleKey(row) {
  return [
    normalizeText(row.facturado_a),
    String(row.ruc || "").trim(),
    normalizeText(row.foto_mime),
    normalizeText(row.foto_sha256),
    normalizeText(row.concepto || row.detalle || row.notas || row.nota || row.descripcion),
  ].join("|");
}

export function compraExactDuplicateKey(row) {
  return [
    row.obra_id,
    row.registrado_por,
    normalizeProveedor(row.proveedor),
    roundMoney(row.monto),
    row.fecha,
    compraDetalleKey(row),
  ].join("|");
}

export function isReviewedCompra(row) {
  if (!row) return false;
  if (row.revisado || row.revisada || row.aprobado || row.aprobada) return true;
  const estado = normalizeText(row.estado || row.revision || row.aprobacion);
  return estado === "revisado" || estado === "revisada" || estado === "aprobado" || estado === "aprobada";
}

export function pickKeeperCompra(rows) {
  const list = rows || [];
  if (!list.length) return null;
  const reviewed = list.filter(isReviewedCompra);
  const pool = reviewed.length ? reviewed : list;
  return pool.reduce((best, row) => (Number(row.id) < Number(best.id) ? row : best));
}

function createdAtMs(row) {
  const ms = Date.parse(row?.created_at);
  return Number.isFinite(ms) ? ms : null;
}

function createdAtDay(row) {
  const raw = String(row?.created_at || "");
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(0, 10);
  const ms = createdAtMs(row);
  return ms == null ? "" : new Date(ms).toISOString().slice(0, 10);
}

export function sameCaptureWindow(a, b, windowMs = COMPRA_EXACT_DUPLICATE_WINDOW_MS) {
  const dayA = createdAtDay(a);
  const dayB = createdAtDay(b);
  if (dayA && dayA === dayB) return true;
  const ta = createdAtMs(a);
  const tb = createdAtMs(b);
  if (ta == null || tb == null) return true;
  return Math.abs(ta - tb) <= windowMs;
}

function clusterExactDuplicateGroup(rows, windowMs) {
  const items = [...rows].sort((a, b) => Number(a.id) - Number(b.id));
  const parent = items.map((_, index) => index);
  const find = (index) => {
    while (parent[index] !== index) {
      parent[index] = parent[parent[index]];
      index = parent[index];
    }
    return index;
  };
  const union = (a, b) => {
    const pa = find(a);
    const pb = find(b);
    if (pa !== pb) parent[pb] = pa;
  };
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      if (sameCaptureWindow(items[i], items[j], windowMs)) union(i, j);
    }
  }
  const groups = new Map();
  for (let i = 0; i < items.length; i++) {
    const root = find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(items[i]);
  }
  return [...groups.values()];
}

export function exactDuplicateClusters(rows, windowMs = COMPRA_EXACT_DUPLICATE_WINDOW_MS) {
  const byKey = new Map();
  for (const row of rows || []) {
    const key = compraExactDuplicateKey(row);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(row);
  }
  const clusters = [];
  for (const group of byKey.values()) {
    for (const cluster of clusterExactDuplicateGroup(group, windowMs)) {
      if (cluster.length > 1) clusters.push(cluster);
    }
  }
  return clusters;
}

export function duplicateCompraIdsToDelete(rows, windowMs = COMPRA_EXACT_DUPLICATE_WINDOW_MS) {
  const deleteIds = [];
  for (const cluster of exactDuplicateClusters(rows, windowMs)) {
    const keeper = pickKeeperCompra(cluster);
    for (const row of cluster) {
      if (Number(row.id) !== Number(keeper.id)) deleteIds.push(Number(row.id));
    }
  }
  return deleteIds.sort((a, b) => a - b);
}

export function hayComprasDuplicadas(rows, windowMs = COMPRA_EXACT_DUPLICATE_WINDOW_MS) {
  return duplicateCompraIdsToDelete(rows, windowMs).length > 0;
}

async function compraChildTables(db) {
  const tables = (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).results || [];
  const children = [];
  for (const table of tables) {
    const name = table.name;
    if (!name || name === "compras" || name.startsWith("sqlite_")) continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
    const fks = (await db.prepare(`PRAGMA foreign_key_list(${name})`).all()).results || [];
    for (const fk of fks) {
      if (fk.table === "compras" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(fk.from)) {
        children.push({ table: name, column: fk.from });
      }
    }
  }
  if (!children.some((child) => child.table === "fotos" && child.column === "compra_id")) {
    const fotos = tables.find((table) => table.name === "fotos");
    if (fotos) children.push({ table: "fotos", column: "compra_id" });
  }
  return children;
}

async function keeperHasChildRows(db, child, keeperId) {
  const row = await db
    .prepare(`SELECT 1 AS ok FROM ${child.table} WHERE ${child.column} = ? LIMIT 1`)
    .bind(keeperId)
    .first();
  return Boolean(row);
}

export async function dedupeComprasExactas(db) {
  const rows = (await db.prepare("SELECT * FROM compras ORDER BY id ASC").all()).results || [];
  const clusters = exactDuplicateClusters(rows);
  const deleteIds = [];
  const children = await compraChildTables(db);

  for (const cluster of clusters) {
    const keeper = pickKeeperCompra(cluster);
    const extras = cluster.filter((row) => Number(row.id) !== Number(keeper.id));
    for (const extra of extras) {
      for (const child of children) {
        if (!(await keeperHasChildRows(db, child, keeper.id))) {
          await db
            .prepare(`UPDATE ${child.table} SET ${child.column} = ? WHERE ${child.column} = ?`)
            .bind(keeper.id, extra.id)
            .run();
        }
      }
      deleteIds.push(Number(extra.id));
    }
  }

  for (const id of deleteIds) {
    const stmts = children.map((child) =>
      db.prepare(`DELETE FROM ${child.table} WHERE ${child.column} = ?`).bind(id)
    );
    stmts.push(db.prepare("DELETE FROM compras WHERE id = ?").bind(id));
    await db.batch(stmts);
  }

  return {
    eliminadas: deleteIds.length,
    grupos: clusters.length,
    conservadas: rows.length - deleteIds.length,
    idsEliminados: deleteIds,
  };
}

export async function applyComprasDedupeMigrationOnce(db, appliedAt) {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
        id TEXT PRIMARY KEY,
        applied_at TEXT NOT NULL
      )`
    )
    .run();
  const done = await db
    .prepare("SELECT id FROM schema_migrations WHERE id = ?")
    .bind(COMPRA_DEDUPE_MIGRATION_ID)
    .first();
  if (done) return { skipped: true, eliminadas: 0, grupos: 0, conservadas: 0, idsEliminados: [] };

  const result = await dedupeComprasExactas(db);
  await db
    .prepare("INSERT OR IGNORE INTO schema_migrations (id, applied_at) VALUES (?, ?)")
    .bind(COMPRA_DEDUPE_MIGRATION_ID, appliedAt)
    .run();
  return { skipped: false, ...result };
}
