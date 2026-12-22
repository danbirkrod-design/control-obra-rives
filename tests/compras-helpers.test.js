import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  compraFingerprint,
  dedupeBuckets,
  duplicateCompraIdsToDelete,
  hayComprasDuplicadas,
  isUniqueConstraintError,
  legacyIdempotencyKey,
  normalizeIdempotencyKey,
  pickKeeperCompra,
  uniqueById,
} from "../src/compras.js";

describe("compras helpers", () => {
  it("acepta UUID de idempotencia y rechaza valores vacíos o enormes", () => {
    assert.equal(
      normalizeIdempotencyKey("550E8400-E29B-41D4-A716-446655440000"),
      "550e8400-e29b-41d4-a716-446655440000"
    );
    assert.equal(normalizeIdempotencyKey(""), null);
    assert.equal(normalizeIdempotencyKey("x".repeat(81)), null);
  });

  it("arma la misma huella para reintentos idénticos", () => {
    const a = compraFingerprint({
      userId: 2,
      proveedor: "  Sodimac ",
      monto: 120.5,
      obraId: 1,
      fecha: "2026-12-22",
      fotoSha256: "abc",
    });
    const b = compraFingerprint({
      userId: 2,
      proveedor: "sodimac",
      monto: "120.50",
      obraId: 1,
      fecha: "2026-12-22",
      fotoSha256: "abc",
    });
    assert.equal(a, b);
    assert.match(legacyIdempotencyKey(a, 10), /^legacy:/);
  });

  it("revisa el bucket actual y el anterior para clientes viejos", () => {
    const buckets = dedupeBuckets(90_000 * 5 + 10);
    assert.deepEqual(buckets, [5, 4]);
  });

  it("elimina filas repetidas por JOIN conservando el primer id", () => {
    const rows = uniqueById([
      { id: 1, proveedor: "A" },
      { id: 1, proveedor: "A" },
      { id: 2, proveedor: "B" },
    ]);
    assert.deepEqual(rows.map((row) => row.id), [1, 2]);
  });

  it("detecta errores UNIQUE de D1/SQLite", () => {
    assert.equal(isUniqueConstraintError(new Error("UNIQUE constraint failed: compras.idempotency_key")), true);
    assert.equal(isUniqueConstraintError(new Error("otro error")), false);
  });

  it("elige el registro revisado o, si no hay, el más antiguo", () => {
    assert.equal(pickKeeperCompra([{ id: 8 }, { id: 3 }, { id: 5 }]).id, 3);
    assert.equal(pickKeeperCompra([{ id: 8, revisado: 1 }, { id: 3 }, { id: 5 }]).id, 8);
  });

  it("marca para borrar las copias exactas y conserva compras distintas del mismo día", () => {
    const base = {
      obra_id: 1,
      registrado_por: 2,
      fecha: "2026-12-22",
      facturado_a: "LÍNEA AMARILLA S.A.C.",
      ruc: "20613739484",
      foto_mime: "image/jpeg",
      foto_sha256: null,
    };
    const rows = [
      { ...base, id: 1, proveedor: "Sodimac", monto: 10, created_at: "2026-12-22T10:00:00.000Z" },
      { ...base, id: 2, proveedor: " sodimac ", monto: 10, created_at: "2026-12-22T10:00:02.000Z" },
      { ...base, id: 3, proveedor: "Promart", monto: 20, created_at: "2026-12-22T11:00:00.000Z" },
      { ...base, id: 4, proveedor: "Promart", monto: 20, created_at: "2026-12-22T11:00:01.000Z" },
      { ...base, id: 5, proveedor: "Promart", monto: 20, created_at: "2026-12-22T11:00:02.000Z" },
      { ...base, id: 6, proveedor: "Promart", monto: 20, created_at: "2026-12-22T11:00:03.000Z" },
      { ...base, id: 7, proveedor: "Promart", monto: 20, created_at: "2026-12-22T11:00:04.000Z" },
      { ...base, id: 8, proveedor: "Maestro", monto: 15, created_at: "2026-12-22T12:00:00.000Z" },
      { ...base, id: 9, proveedor: "Maestro", monto: 18, created_at: "2026-12-22T12:05:00.000Z" },
    ];
    assert.deepEqual(duplicateCompraIdsToDelete(rows), [2, 4, 5, 6, 7]);
    assert.equal(hayComprasDuplicadas(rows), true);
    const cleaned = rows.filter((row) => ![2, 4, 5, 6, 7].includes(row.id));
    assert.deepEqual(duplicateCompraIdsToDelete(cleaned), []);
    assert.equal(hayComprasDuplicadas(cleaned), false);
  });
});
