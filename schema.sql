-- Esquema Control de obra para Cloudflare D1 (SQLite)
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  usuario TEXT NOT NULL UNIQUE,
  nombre TEXT NOT NULL,
  rol TEXT NOT NULL CHECK (rol IN ('dueno', 'maestro')),
  clave_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS obras (
  id INTEGER PRIMARY KEY,
  numero INTEGER NOT NULL UNIQUE,
  nombre TEXT NOT NULL,
  descripcion TEXT NOT NULL DEFAULT '',
  precio_acordado REAL NOT NULL,
  estado TEXT NOT NULL CHECK (estado IN ('en_proceso', 'terminada')),
  avance REAL NOT NULL DEFAULT 0,
  avance_liquidado REAL NOT NULL DEFAULT 0,
  valor_liquidado REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS avance_eventos (
  id INTEGER PRIMARY KEY,
  obra_id INTEGER NOT NULL REFERENCES obras(id),
  avance REAL NOT NULL,
  estado TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS adelantos (
  id INTEGER PRIMARY KEY,
  obra_id INTEGER REFERENCES obras(id),
  monto REAL NOT NULL,
  fecha TEXT NOT NULL,
  nota TEXT NOT NULL DEFAULT '',
  registrado_por INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  pago_id INTEGER REFERENCES pagos(id)
);

CREATE TABLE IF NOT EXISTS pagos (
  id INTEGER PRIMARY KEY,
  viernes TEXT NOT NULL UNIQUE,
  sabado TEXT NOT NULL,
  trabajo_ejecutado REAL NOT NULL,
  adelantos REAL NOT NULL,
  monto REAL NOT NULL,
  saldo_adelanto REAL NOT NULL DEFAULT 0,
  detalle_json TEXT NOT NULL,
  confirmado_por INTEGER NOT NULL REFERENCES users(id),
  confirmado_at TEXT NOT NULL,
  firma_png TEXT,
  firmado_por_nombre TEXT
);

CREATE TABLE IF NOT EXISTS compras (
  id INTEGER PRIMARY KEY,
  proveedor TEXT NOT NULL,
  monto REAL NOT NULL,
  obra_id INTEGER NOT NULL REFERENCES obras(id),
  fecha TEXT NOT NULL,
  foto_nombre TEXT NOT NULL,
  foto_mime TEXT NOT NULL,
  facturado_a TEXT NOT NULL,
  ruc TEXT NOT NULL,
  registrado_por INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  idempotency_key TEXT,
  foto_sha256 TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_compras_idempotency_key
  ON compras(idempotency_key);

CREATE INDEX IF NOT EXISTS idx_compras_dedupe
  ON compras(registrado_por, proveedor, monto, obra_id, fecha, foto_sha256, created_at);

-- Fotos de comprobantes guardadas en D1 por partes (cada parte < 1 MB)
CREATE TABLE IF NOT EXISTS fotos (
  compra_id INTEGER NOT NULL REFERENCES compras(id),
  parte INTEGER NOT NULL,
  datos BLOB NOT NULL,
  PRIMARY KEY (compra_id, parte)
);

CREATE TABLE IF NOT EXISTS login_intentos (
  clave TEXT PRIMARY KEY,
  cuenta INTEGER NOT NULL,
  reinicio INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS meta (
  clave TEXT PRIMARY KEY,
  valor INTEGER NOT NULL
);
INSERT OR IGNORE INTO meta (clave, valor) VALUES ('revision', 1);

CREATE TABLE IF NOT EXISTS schema_migrations (
  id TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL
);
