import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { applyComprasDedupeMigrationOnce, dedupeComprasExactas } from "../src/compras.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCHEMA = readFileSync(join(ROOT, "schema.sql"), "utf8");

function srcSources() {
  return readdirSync(join(ROOT, "src"))
    .filter((name) => name.endsWith(".js"))
    .map((name) => ({ name, source: readFileSync(join(ROOT, "src", name), "utf8") }));
}

function d1LikeDb({ withInternalKv = true } = {}) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(SCHEMA);
  if (withInternalKv) {
    sqlite.exec("CREATE TABLE _cf_KV (key TEXT PRIMARY KEY, value BLOB);");
  }

  const guard = (sql) => {
    const text = String(sql);
    if (/PRAGMA\s+foreign_key_list/i.test(text)) {
      throw new Error("not authorized");
    }
    if (/sqlite_master/i.test(text) && /_cf_KV/i.test(text) === false) {
      const listsAllTables = /FROM\s+sqlite_master\s+WHERE\s+type\s*=\s*'table'\s*$/i.test(text.trim())
        || /FROM\s+sqlite_master\s*$/i.test(text.trim());
      if (listsAllTables) {
        throw new Error("sqlite_master listing includes D1 internal tables such as _cf_KV");
      }
    }
  };

  return {
    sqlite,
    prepare(sql) {
      guard(sql);
      const statement = sqlite.prepare(sql);
      const binds = [];
      const api = {
        bind(...args) {
          binds.push(...args);
          return api;
        },
        async first() {
          return statement.get(...binds) ?? null;
        },
        async all() {
          return { results: statement.all(...binds) };
        },
        async run() {
          const result = statement.run(...binds);
          return { meta: { last_row_id: Number(result.lastInsertRowid) } };
        },
      };
      return api;
    },
    async batch(statements) {
      for (const statement of statements) await statement.run();
    },
  };
}

describe("compatibilidad D1: tablas internas y PRAGMA", () => {
  it("falla si src/ usa PRAGMA foreign_key_list", () => {
    for (const { name, source } of srcSources()) {
      assert.equal(
        /PRAGMA\s+foreign_key_list/i.test(source),
        false,
        `${name} no debe ejecutar PRAGMA foreign_key_list en D1`
      );
    }
  });

  it("falla si la migración recorre sqlite_master y encuentra _cf_KV", async () => {
    const db = d1LikeDb({ withInternalKv: true });
    const tables = db.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
    assert.equal(tables.some((row) => row.name === "_cf_KV"), true);

    db.sqlite.exec(`
      INSERT INTO users (id, usuario, nombre, rol, clave_hash, created_at)
      VALUES (1, 'maestro', 'Maestro', 'maestro', 'x', '2026-12-22T10:00:00.000Z');
      INSERT INTO obras (id, numero, nombre, descripcion, precio_acordado, estado, avance, avance_liquidado, valor_liquidado, created_at, updated_at)
      VALUES (1, 1, 'Obra', '', 100, 'en_proceso', 0, 0, 0, '2026-12-22T10:00:00.000Z', '2026-12-22T10:00:00.000Z');
      INSERT INTO compras (id, proveedor, monto, obra_id, fecha, foto_nombre, foto_mime, facturado_a, ruc, registrado_por, created_at)
      VALUES
        (1, 'Sodimac', 10, 1, '2026-12-22', 'a.jpg', 'image/jpeg', 'LÍNEA AMARILLA S.A.C.', '20613739484', 1, '2026-12-22T10:00:00.000Z'),
        (2, 'Sodimac', 10, 1, '2026-12-22', 'b.jpg', 'image/jpeg', 'LÍNEA AMARILLA S.A.C.', '20613739484', 1, '2026-12-22T10:00:02.000Z');
      INSERT INTO fotos (compra_id, parte, datos) VALUES (1, 0, X'FFD8FF'), (2, 0, X'FFD8FF');
    `);

    const result = await applyComprasDedupeMigrationOnce(db, "2026-12-22T12:00:00.000Z");
    assert.equal(result.skipped, false);
    assert.equal(result.eliminadas, 1);
    assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM compras").get().n, 1);
    assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM fotos WHERE compra_id = 1").get().n, 1);
    assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM _cf_KV").get().n, 0);

    const again = await dedupeComprasExactas(db);
    assert.equal(again.eliminadas, 0);
  });
});
