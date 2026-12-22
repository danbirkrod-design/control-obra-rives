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
