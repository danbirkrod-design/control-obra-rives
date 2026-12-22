import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  compraFingerprint,
  dedupeBuckets,
  isUniqueConstraintError,
  legacyIdempotencyKey,
  normalizeIdempotencyKey,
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
});
