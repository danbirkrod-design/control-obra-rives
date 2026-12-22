const STORAGE_KEY = "obra-compra-captura";

export function createIdempotencyKey() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function createSubmitLock() {
  let locked = false;
  return {
    tryLock() {
      if (locked) return false;
      locked = true;
      return true;
    },
    unlock() {
      locked = false;
    },
    get locked() {
      return locked;
    },
  };
}

export function bindOnce(element, type, handler, flag) {
  if (!element) return false;
  const key = flag || `__bound_${type}`;
  if (element[key]) return false;
  element[key] = true;
  element.addEventListener(type, handler);
  return true;
}

export function duplicateCompraKey(compra) {
  return [
    String(compra.proveedor || "").trim().toLowerCase(),
    Number(compra.monto),
    compra.obraId,
    compra.fecha,
  ].join("|");
}

export function loadCaptureSession(storage = globalThis.sessionStorage) {
  try {
    const raw = storage?.getItem(STORAGE_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (!data?.idempotencyKey) return null;
    return data;
  } catch {
    return null;
  }
}

export function saveCaptureSession(session, storage = globalThis.sessionStorage) {
  try {
    storage?.setItem(
      STORAGE_KEY,
      JSON.stringify({
        idempotencyKey: session.idempotencyKey,
        draft: session.draft
          ? {
              proveedor: session.draft.proveedor || "",
              monto: session.draft.monto || "",
              obraId: session.draft.obraId || "",
              fecha: session.draft.fecha || "",
              fileName: session.draft.fileName || "",
            }
          : null,
      })
    );
  } catch {
    /* sessionStorage puede no estar disponible */
  }
}

export function clearCaptureSession(storage = globalThis.sessionStorage) {
  try {
    storage?.removeItem(STORAGE_KEY);
  } catch {
    /* ignore */
  }
}

export function markDuplicateCompras(compras) {
  const counts = new Map();
  for (const compra of compras || []) {
    const key = duplicateCompraKey(compra);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return (compras || []).map((compra) => ({
    ...compra,
    posibleDuplicado: (counts.get(duplicateCompraKey(compra)) || 0) > 1,
  }));
}
