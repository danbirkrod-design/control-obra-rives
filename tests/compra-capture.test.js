import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import {
  bindOnce,
  clearCaptureSession,
  createSubmitLock,
  loadCaptureSession,
  markDuplicateCompras,
  saveCaptureSession,
} from "../public/compra-capture.js";

describe("captura de compras en el cliente", () => {
  it("bloquea un segundo envío mientras el primero sigue en curso", () => {
    const lock = createSubmitLock();
    assert.equal(lock.tryLock(), true);
    assert.equal(lock.tryLock(), false);
    assert.equal(lock.locked, true);
    lock.unlock();
    assert.equal(lock.tryLock(), true);
  });

  it("no duplica listeners aunque la vista de Compras se re-renderice", () => {
    const dom = new JSDOM(`<!DOCTYPE html><main id="contenido"></main>`);
    const contenido = dom.window.document.getElementById("contenido");
    let submits = 0;
    const onSubmit = (event) => {
      event.preventDefault();
      if (event.target?.id === "compra-form") submits += 1;
    };

    assert.equal(bindOnce(contenido, "submit", onSubmit, "__compraSubmitBound"), true);
    for (let i = 0; i < 6; i++) {
      contenido.innerHTML = `<form id="compra-form"><button type="submit">Guardar compra</button></form>`;
      bindOnce(contenido, "submit", onSubmit, "__compraSubmitBound");
    }

    contenido.querySelector("#compra-form").dispatchEvent(
      new dom.window.Event("submit", { bubbles: true, cancelable: true })
    );
    assert.equal(submits, 1);
  });

  it("marca como posibles duplicados las compras con mismo proveedor, monto, obra y fecha", () => {
    const marked = markDuplicateCompras([
      { id: 1, proveedor: "Sodimac", monto: 80, obraId: 1, fecha: "2026-12-22" },
      { id: 2, proveedor: "Sodimac", monto: 80, obraId: 1, fecha: "2026-12-22" },
      { id: 3, proveedor: "Promart", monto: 40, obraId: 1, fecha: "2026-12-22" },
    ]);
    assert.equal(marked[0].posibleDuplicado, true);
    assert.equal(marked[1].posibleDuplicado, true);
    assert.equal(marked[2].posibleDuplicado, false);
  });

  it("conserva la misma clave de idempotencia entre reintentos de la sesión", () => {
    const storage = {
      data: {},
      getItem(key) { return this.data[key] ?? null; },
      setItem(key, value) { this.data[key] = String(value); },
      removeItem(key) { delete this.data[key]; },
    };
    saveCaptureSession({
      idempotencyKey: "intento-1",
      draft: { proveedor: "Sodimac", monto: "50", obraId: "1", fecha: "2026-12-22" },
    }, storage);
    assert.equal(loadCaptureSession(storage).idempotencyKey, "intento-1");
    clearCaptureSession(storage);
    assert.equal(loadCaptureSession(storage), null);
  });
});
