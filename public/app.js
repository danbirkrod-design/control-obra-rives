import {
  bindOnce,
  clearCaptureSession,
  createIdempotencyKey,
  createSubmitLock,
  loadCaptureSession,
  markDuplicateCompras,
  saveCaptureSession,
} from "./compra-capture.js";

const state = {
  user: null,
  tab: "obras",
  obras: [],
  calculo: null,
  pagos: [],
  adelantos: [],
  compras: [],
  hayDuplicados: false,
  facturacion: null,
  events: null,
};

const compraLock = createSubmitLock();
const storedCapture = loadCaptureSession();
const compraCapture = {
  idempotencyKey: storedCapture?.idempotencyKey || createIdempotencyKey(),
  draft: storedCapture?.draft || null,
  pendingDeleteId: null,
  pendingDedupe: false,
};

const loginView = document.getElementById("login-view");
const mainView = document.getElementById("main-view");
const contenido = document.getElementById("contenido");
const flashEl = document.getElementById("flash");
const syncBanner = document.getElementById("sync-banner");

function soles(value) {
  return (
    "S/ " +
    Number(value || 0).toLocaleString("es-PE", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })
  );
}

function fechaCorta(iso) {
  if (!iso) return "";
  const [y, m, d] = iso.split("-");
  return `${d}/${m}/${y}`;
}

function fechaHora(iso) {
  return new Intl.DateTimeFormat("es-PE", {
    timeZone: "America/Lima",
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(iso));
}

function estadoLabel(estado) {
  return estado === "terminada" ? "Terminada" : "En proceso";
}

function flash(message, bad = false) {
  flashEl.hidden = false;
  flashEl.textContent = message;
  flashEl.classList.toggle("bad", bad);
  clearTimeout(flash.timer);
  flash.timer = setTimeout(() => {
    flashEl.hidden = true;
  }, 3200);
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    credentials: "same-origin",
    ...options,
    headers: options.body instanceof FormData ? options.headers : {
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || "No se pudo completar la acción.");
    error.status = response.status;
    throw error;
  }
  return data;
}

function showLogin() {
  state.user = null;
  state.tab = "obras";
  if (state.events) {
    state.events.close();
    state.events = null;
  }
  detenerSondeo();
  loginView.hidden = false;
  mainView.hidden = true;
}

function showApp() {
  loginView.hidden = true;
  mainView.hidden = false;
  state.tab = "obras";
  document.getElementById("hola-label").textContent = state.user.nombre;
  document.getElementById("rol-label").textContent =
    state.user.rol === "dueno" ? "Dueño" : state.user.nombre;
  connectEvents();
  iniciarSondeo();
}

function connectEvents() {
  if (state.events) state.events.close();
  const source = new EventSource("/api/eventos");
  state.events = source;
  source.onmessage = async (event) => {
    const payload = JSON.parse(event.data);
    if (payload.tipo === "ping" || payload.tipo === "conectado") return;
    await refreshAll(false);
    syncBanner.hidden = false;
    clearTimeout(connectEvents.timer);
    connectEvents.timer = setTimeout(() => {
      syncBanner.hidden = true;
    }, 2200);
  };
}

async function refreshAll(render = true) {
  const [obras, calculo, pagos, adelantos, compras, facturacion] = await Promise.all([
    api("/api/obras"),
    api("/api/pagos/calculo"),
    api("/api/pagos"),
    api("/api/adelantos"),
    api("/api/compras"),
    api("/api/facturacion"),
  ]);
  state.obras = obras.obras;
  state.calculo = calculo.calculo;
  state.pagos = pagos.pagos;
  state.adelantos = adelantos.adelantos;
  state.compras = compras.compras;
  state.hayDuplicados = Boolean(compras.hayDuplicados);
  state.facturacion = facturacion;
  if (compraLock.locked && state.tab === "compras") return;
  renderTab();
}

function renderTab() {
  document.querySelectorAll(".tab").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === state.tab);
  });
  if (state.tab === "obras") renderObras();
  if (state.tab === "pagos") renderPagos();
  if (state.tab === "compras") renderCompras();
}

function renderObras() {
  const esDueno = state.user.rol === "dueno";
  const esMaestro = state.user.rol === "maestro";
  const cards = state.obras
    .map((obra) => {
      const avanceForm = esMaestro
        ? `<form class="stack avance-form" data-obra="${obra.id}">
            <label>Avance (%)
              <input name="avance" type="number" min="0" max="100" step="0.1" value="${obra.avance}" />
            </label>
            <label>Estado
              <select name="estado">
                <option value="en_proceso" ${obra.estado === "en_proceso" ? "selected" : ""}>En proceso</option>
                <option value="terminada" ${obra.estado === "terminada" ? "selected" : ""}>Terminada</option>
              </select>
            </label>
            <button class="btn amber" type="submit">Guardar avance</button>
          </form>`
        : "";
      const editForm = esDueno
        ? `<details>
            <summary>Editar datos</summary>
            <form class="stack edit-form" data-obra="${obra.id}">
              <label>Nombre <input name="nombre" value="${escapeAttr(obra.nombre)}" required /></label>
              <label>Descripción <textarea name="descripcion">${escapeHtml(obra.descripcion)}</textarea></label>
              <label>Precio acordado (S/) <input name="precioAcordado" inputmode="decimal" value="${obra.precioAcordado}" required /></label>
              <button class="btn ghost" type="submit">Guardar cambios</button>
            </form>
          </details>`
        : "";
      return `<article class="card">
        <div class="row">
          <div>
            <p class="obra-num">${obra.etiqueta}</p>
            <h2>${escapeHtml(obra.nombre)}</h2>
          </div>
          <span class="pill ${obra.estado === "terminada" ? "terminada" : "proceso"}">${estadoLabel(obra.estado)}</span>
        </div>
        <p class="muted">${escapeHtml(obra.descripcion || "Sin descripción")}</p>
        <div class="progress"><span style="width:${Math.min(100, obra.avance)}%"></span></div>
        <div class="row">
          <span>Avance ${obra.avance}%</span>
          <span class="money">${soles(obra.precioAcordado)}</span>
        </div>
        <p class="muted">Valor ganado: ${soles(obra.valorGanado)}</p>
        ${avanceForm}
        ${editForm}
      </article>`;
    })
    .join("");

  const createForm = esDueno
    ? `<article class="card">
        <h2>Nueva obra</h2>
        <p class="muted">El número se asigna solo: Obra ${(state.obras.at(-1)?.numero || 0) + 1}.</p>
        <form id="obra-form" class="stack">
          <label>Nombre <input name="nombre" required maxlength="120" /></label>
          <label>Descripción <textarea name="descripcion" maxlength="500"></textarea></label>
          <label>Precio acordado (S/) <input name="precioAcordado" inputmode="decimal" required /></label>
          <button class="btn primary" type="submit">Crear obra</button>
        </form>
      </article>`
    : `<article class="card"><p class="muted">El dueño crea las obras. Tú actualizas el estado y el avance.</p></article>`;

  contenido.innerHTML =
    (state.obras.length ? cards : `<article class="card empty">Todavía no hay obras cargadas.</article>`) +
    createForm;

  document.getElementById("obra-form")?.addEventListener("submit", onCreateObra);
  document.querySelectorAll(".avance-form").forEach((form) => form.addEventListener("submit", onSaveAvance));
  document.querySelectorAll(".edit-form").forEach((form) => form.addEventListener("submit", onEditObra));
}

function renderPagos() {
  const c = state.calculo;
  const esDueno = state.user.rol === "dueno";
  const detalle = (c.detalle || [])
    .map(
      (row) => `<div class="item">
        <div class="row"><strong>Obra ${row.numero} · ${escapeHtml(row.nombre)}</strong><span class="money">${soles(row.ejecutado)}</span></div>
        <p class="muted">Avance ${row.avanceAnterior}% → ${row.avanceActual}% · ${soles(row.precioAcordado)}</p>
      </div>`
    )
    .join("");

  const adelantosPendientes = (c.adelantosDetalle || [])
    .map(
      (item) => `<div class="item">
        <div class="row"><strong>${soles(item.monto)}</strong><span>${fechaCorta(item.fecha)}</span></div>
        <p class="muted">${item.obraNumero ? `Obra ${item.obraNumero}` : "Sin obra"} · ${escapeHtml(item.nota || "Adelanto")}</p>
      </div>`
    )
    .join("");

  const confirmar = !c.pagado && esDueno && c.puedeConfirmar
    ? `<div class="firma-box">
        <p class="muted">Firma de conformidad de ${escapeHtml("Anthony Salvatierra")} (maestro de obra). Dibuja la firma con el dedo.</p>
        <canvas id="firma-canvas" class="firma-canvas" width="600" height="220"></canvas>
        <div class="row" style="margin-top:8px">
          <button id="firma-limpiar" class="btn ghost" type="button">Borrar firma</button>
          <button id="confirmar-pago" class="btn primary" type="button">Confirmar y firmar pago</button>
        </div>
      </div>`
    : "";

  const firmaActual = c.pagado && c.tieneFirma
    ? `<p class="muted">Firmado por ${escapeHtml(c.firmadoPorNombre || "Anthony Salvatierra")}</p><img class="firma-img" alt="Firma del pago" src="/api/pagos/${c.pagoId}/firma" />`
    : "";

  const pagadoInfo = c.pagado
    ? `<p class="muted">Confirmado por ${escapeHtml(c.confirmadoPor)} el ${fechaHora(c.confirmadoAt)}</p>`
    : `<p class="muted">El viernes se cierra el cálculo. El sábado se paga ${fechaCorta(c.sabadoPago)}.</p>`;


  const adelantoForm = esDueno
    ? `<article class="card">
        <h2>Registrar adelanto</h2>
        <form id="adelanto-form" class="stack">
          <label>Monto (S/) <input name="monto" inputmode="decimal" required /></label>
          <label>Fecha <input name="fecha" type="date" required /></label>
          <label>Obra
            <select name="obraId">
              <option value="">Sin obra específica</option>
              ${state.obras.map((obra) => `<option value="${obra.id}">${obra.etiqueta} · ${escapeHtml(obra.nombre)}</option>`).join("")}
            </select>
          </label>
          <label>Nota <input name="nota" maxlength="200" /></label>
          <button class="btn amber" type="submit">Guardar adelanto</button>
        </form>
      </article>`
    : "";

  const historial = state.pagos
    .map(
      (pago) => `<div class="item">
        <div class="row"><strong>Sábado ${fechaCorta(pago.sabado)}</strong><span class="money">${soles(pago.monto)}</span></div>
        <p class="muted">Ejecutado ${soles(pago.trabajoEjecutado)} − adelantos ${soles(pago.adelantos)}</p>
        <p class="muted">Confirmó ${escapeHtml(pago.confirmadoPor)} · ${fechaHora(pago.confirmadoAt)}</p>
        ${pago.firmaUrl ? `<p class="muted">Firmado por ${escapeHtml(pago.firmadoPorNombre || "Anthony Salvatierra")}</p><img class="firma-img" alt="Firma del pago" src="${pago.firmaUrl}" loading="lazy" />` : ""}
      </div>`
    )
    .join("");

  contenido.innerHTML = `
    <article class="card">
      <p class="eyebrow">Semana ${fechaCorta(c.sabadoSemana)} al ${fechaCorta(c.viernes)}</p>
      <h2>Pago del sábado</h2>
      <p class="big-money">${soles(c.montoAPagar)}</p>
      ${pagadoInfo}
      ${firmaActual}
      <p class="muted">El trabajo ejecutado es el avance de cada obra por su precio, menos lo ya pagado. Luego se restan los adelantos pendientes.</p>
      <div class="grid-2" style="margin-top:12px">
        <div class="kpi"><span>Trabajo ejecutado</span><strong>${soles(c.trabajoEjecutado)}</strong></div>
        <div class="kpi"><span>Adelantos</span><strong>${soles(c.adelantos)}</strong></div>
      </div>
      ${c.saldoAdelanto > 0 ? `<p class="muted" style="margin-top:10px">Queda saldo de adelanto ${soles(c.saldoAdelanto)} para la siguiente semana.</p>` : ""}
      <div class="list" style="margin-top:12px">${detalle || `<p class="muted">No hay obras para liquidar.</p>`}</div>
      ${adelantosPendientes ? `<h3 style="margin-top:14px">Adelantos por descontar</h3><div class="list">${adelantosPendientes}</div>` : ""}
      <div style="margin-top:14px">${confirmar}</div>
    </article>
    ${adelantoForm}
    <article class="card">
      <h2>Pagos confirmados</h2>
      <div class="list">${historial || `<p class="muted">Aún no hay pagos confirmados.</p>`}</div>
    </article>
  `;

  document.getElementById("confirmar-pago")?.addEventListener("click", onConfirmPago);
  prepararFirma();
  document.getElementById("adelanto-form")?.addEventListener("submit", onCreateAdelanto);
  const fecha = document.querySelector("#adelanto-form [name=fecha]");
  if (fecha && !fecha.value) fecha.value = c.hoy;
}

function snapshotCompraDraft() {
  const form = document.getElementById("compra-form");
  if (!form) return compraCapture.draft;
  const file = form.foto?.files?.[0] || compraCapture.draft?.file || null;
  compraCapture.draft = {
    proveedor: form.proveedor.value,
    monto: form.monto.value,
    obraId: form.obraId.value,
    fecha: form.fecha.value,
    file,
    fileName: file?.name || "",
  };
  saveCaptureSession(compraCapture);
  return compraCapture.draft;
}

function restoreCompraDraft() {
  const form = document.getElementById("compra-form");
  const draft = compraCapture.draft;
  if (!form || !draft) return;
  if (draft.proveedor) form.proveedor.value = draft.proveedor;
  if (draft.monto) form.monto.value = draft.monto;
  if (draft.obraId) form.obraId.value = draft.obraId;
  if (draft.fecha) form.fecha.value = draft.fecha;
  if (draft.file && form.foto && typeof DataTransfer === "function") {
    const transfer = new DataTransfer();
    transfer.items.add(draft.file);
    form.foto.files = transfer.files;
  }
  const label = form.querySelector(".file-pick");
  if (label) label.textContent = draft.fileName || "Tomar o elegir foto";
}

function resetCompraCapture() {
  compraCapture.draft = null;
  compraCapture.idempotencyKey = createIdempotencyKey();
  compraCapture.pendingDeleteId = null;
  clearCaptureSession();
}

function setCompraSubmitUi(busy) {
  const form = document.getElementById("compra-form");
  const button = form?.querySelector("button[type=submit]");
  if (!form || !button) return;
  button.disabled = busy;
  button.textContent = busy ? "Guardando compra…" : "Guardar compra";
  form.querySelectorAll("input, select, button").forEach((el) => {
    if (el !== button) el.disabled = busy;
  });
}

function hayDuplicadosVisibles(compras) {
  return Boolean(state.hayDuplicados) || compras.some((compra) => compra.posibleDuplicado);
}

function renderDedupeBanner(compras) {
  const bannerEl = document.getElementById("compras-dedupe");
  if (!bannerEl) return;
  const esDueno = state.user?.rol === "dueno";
  if (!esDueno || !hayDuplicadosVisibles(compras)) {
    bannerEl.innerHTML = "";
    compraCapture.pendingDedupe = false;
    return;
  }
  bannerEl.innerHTML = compraCapture.pendingDedupe
    ? `<article class="card duplicate">
        <h2>Limpiar duplicados</h2>
        <p class="muted">Se conservará una sola compra de cada grupo repetido y se eliminarán las copias exactas. Esta acción no se puede deshacer.</p>
        <div class="compra-actions">
          <button class="btn danger" type="button" data-confirm-dedupe="1">Sí, limpiar duplicados</button>
          <button class="btn ghost" type="button" data-cancel-dedupe="1">Cancelar</button>
        </div>
      </article>`
    : `<article class="card duplicate">
        <h2>Compras duplicadas</h2>
        <p class="muted">Hay compras repetidas por el error de captura. Puedes dejar un solo registro de cada una.</p>
        <div class="compra-actions">
          <button class="btn danger" type="button" data-dedupe-compras="1">Limpiar duplicados</button>
        </div>
      </article>`;
}

function renderComprasLista() {
  const listaEl = document.getElementById("compras-lista");
  if (!listaEl) return;
  const esDueno = state.user?.rol === "dueno";
  const compras = markDuplicateCompras(state.compras);
  renderDedupeBanner(compras);
  listaEl.innerHTML = compras.length
    ? compras
        .map((compra) => {
          const confirming = compraCapture.pendingDeleteId === compra.id;
          const acciones = esDueno
            ? confirming
              ? `<div class="compra-actions">
                  <p class="muted">¿Eliminar esta compra? Esta acción no se puede deshacer.</p>
                  <button class="btn danger" type="button" data-confirm-delete="${compra.id}">Sí, eliminar</button>
                  <button class="btn ghost" type="button" data-cancel-delete="1">Cancelar</button>
                </div>`
              : `<div class="compra-actions">
                  <button class="btn ghost" type="button" data-delete-compra="${compra.id}">Eliminar compra</button>
                </div>`
            : "";
          return `<article class="card${compra.posibleDuplicado ? " duplicate" : ""}">
        <div class="row"><strong>${escapeHtml(compra.proveedor)}</strong><span class="money">${soles(compra.monto)}</span></div>
        ${compra.posibleDuplicado ? `<p class="dup-badge">Posible duplicado · mismo proveedor, monto, obra y fecha</p>` : ""}
        <p class="muted">Obra ${compra.obraNumero} · ${escapeHtml(compra.obraNombre)} · ${fechaCorta(compra.fecha)}</p>
        <p class="muted">Registró ${escapeHtml(compra.registradoPor)} · ${fechaHora(compra.createdAt)}</p>
        <img class="thumb" alt="Comprobante de ${escapeAttr(compra.proveedor)}" src="${compra.fotoUrl}" />
        ${acciones}
      </article>`;
        })
        .join("")
    : `<article class="card empty">Todavía no hay compras registradas.</article>`;
}

function renderCompras() {
  if (compraLock.locked && document.getElementById("compra-form")) {
    setCompraSubmitUi(true);
    renderComprasLista();
    return;
  }

  snapshotCompraDraft();
  const f = state.facturacion;
  const options = state.obras
    .map((obra) => `<option value="${obra.id}">${obra.etiqueta} · ${escapeHtml(obra.nombre)}</option>`)
    .join("");

  contenido.innerHTML = `
    <article class="fixed-bill">
      <p class="eyebrow" style="color:#e2c48a">Facturación fija</p>
      <strong>${escapeHtml(f.razonSocial)}</strong>
      <span>RUC ${escapeHtml(f.ruc)}</span>
      <p style="margin-top:8px">Toda compra se factura solo a esta empresa. Este dato no se puede cambiar.</p>
    </article>
    <article class="card">
      <h2>Registrar compra</h2>
      ${
        state.obras.length
          ? `<form id="compra-form" class="stack">
              <label>Proveedor <input name="proveedor" required maxlength="120" /></label>
              <label>Monto (S/) <input name="monto" inputmode="decimal" required /></label>
              <label>Obra <select name="obraId" required>${options}</select></label>
              <label>Fecha <input name="fecha" type="date" required /></label>
              <label class="file-field">Foto del comprobante
                <input name="foto" type="file" accept="image/*" capture="environment" required />
                <span class="file-pick">Tomar o elegir foto</span>
              </label>
              <button class="btn primary" type="submit">Guardar compra</button>
            </form>`
          : `<p class="muted">Primero debe existir al menos una obra.</p>`
      }
    </article>
    <div id="compras-dedupe" class="stack"></div>
    <div id="compras-lista" class="stack"></div>
  `;

  restoreCompraDraft();
  const fecha = document.querySelector("#compra-form [name=fecha]");
  if (fecha && !fecha.value) fecha.value = state.calculo?.hoy || "";
  if (compraLock.locked) setCompraSubmitUi(true);
  renderComprasLista();
}

async function onCreateObra(event) {
  event.preventDefault();
  const form = event.currentTarget;
  try {
    await api("/api/obras", {
      method: "POST",
      body: JSON.stringify({
        nombre: form.nombre.value,
        descripcion: form.descripcion.value,
        precioAcordado: form.precioAcordado.value,
      }),
    });
    flash("Obra creada.");
    await refreshAll();
  } catch (error) {
    flash(error.message, true);
  }
}

async function onEditObra(event) {
  event.preventDefault();
  const form = event.currentTarget;
  try {
    await api(`/api/obras/${form.dataset.obra}`, {
      method: "PATCH",
      body: JSON.stringify({
        nombre: form.nombre.value,
        descripcion: form.descripcion.value,
        precioAcordado: form.precioAcordado.value,
      }),
    });
    flash("Obra actualizada.");
    await refreshAll();
  } catch (error) {
    flash(error.message, true);
  }
}

async function onSaveAvance(event) {
  event.preventDefault();
  const form = event.currentTarget;
  try {
    await api(`/api/obras/${form.dataset.obra}/avance`, {
      method: "PATCH",
      body: JSON.stringify({
        avance: Number(form.avance.value),
        estado: form.estado.value,
      }),
    });
    flash("Avance actualizado.");
    await refreshAll();
  } catch (error) {
    flash(error.message, true);
  }
}

async function onCreateAdelanto(event) {
  event.preventDefault();
  const form = event.currentTarget;
  try {
    await api("/api/adelantos", {
      method: "POST",
      body: JSON.stringify({
        monto: form.monto.value,
        fecha: form.fecha.value,
        obraId: form.obraId.value || null,
        nota: form.nota.value,
      }),
    });
    flash("Adelanto registrado.");
    await refreshAll();
  } catch (error) {
    flash(error.message, true);
  }
}

let firmaDibujada = false;

function prepararFirma() {
  const canvas = document.getElementById("firma-canvas");
  firmaDibujada = false;
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.strokeStyle = "#1c1915";
  ctx.lineWidth = 3;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  let dibujando = false;
  const punto = (event) => {
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((event.clientX - rect.left) / rect.width) * canvas.width,
      y: ((event.clientY - rect.top) / rect.height) * canvas.height,
    };
  };
  canvas.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    dibujando = true;
    canvas.setPointerCapture?.(event.pointerId);
    const p = punto(event);
    ctx.beginPath();
    ctx.moveTo(p.x, p.y);
    ctx.lineTo(p.x + 0.1, p.y + 0.1);
    ctx.stroke();
    firmaDibujada = true;
  });
  canvas.addEventListener("pointermove", (event) => {
    if (!dibujando) return;
    event.preventDefault();
    const p = punto(event);
    ctx.lineTo(p.x, p.y);
    ctx.stroke();
  });
  const terminar = () => {
    dibujando = false;
  };
  canvas.addEventListener("pointerup", terminar);
  canvas.addEventListener("pointercancel", terminar);
  canvas.addEventListener("pointerleave", terminar);
  document.getElementById("firma-limpiar")?.addEventListener("click", () => {
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    firmaDibujada = false;
  });
}

async function onConfirmPago() {
  const canvas = document.getElementById("firma-canvas");
  if (!canvas || !firmaDibujada) {
    flash("Pide al maestro de obra que firme en el recuadro antes de confirmar.", true);
    return;
  }
  const firma = canvas.toDataURL("image/png");
  try {
    await api("/api/pagos/confirmar", {
      method: "POST",
      body: JSON.stringify({ firma, firmadoPorNombre: "Anthony Salvatierra" }),
    });
    flash("Pago confirmado.");
    await refreshAll();
  } catch (error) {
    flash(error.message, true);
  }
}

async function onCreateCompra(event) {
  event.preventDefault();
  if (!compraLock.tryLock()) return;
  const form = event.target;
  snapshotCompraDraft();
  const data = new FormData(form);
  data.set("idempotencyKey", compraCapture.idempotencyKey);
  setCompraSubmitUi(true);
  saveCaptureSession(compraCapture);
  try {
    await api("/api/compras", {
      method: "POST",
      body: data,
      headers: { "Idempotency-Key": compraCapture.idempotencyKey },
    });
    resetCompraCapture();
    form.reset();
    flash("Compra registrada.");
    compraLock.unlock();
    await refreshAll();
  } catch (error) {
    compraLock.unlock();
    setCompraSubmitUi(false);
    flash(error.message, true);
  }
}

async function onDeleteCompra(compraId) {
  try {
    await api(`/api/compras/${compraId}`, { method: "DELETE", body: "{}" });
    compraCapture.pendingDeleteId = null;
    flash("Compra eliminada.");
    await refreshAll();
  } catch (error) {
    flash(error.message, true);
  }
}

async function onDedupeCompras() {
  try {
    const result = await api("/api/compras/deduplicar", { method: "POST", body: "{}" });
    compraCapture.pendingDedupe = false;
    flash(result.eliminadas ? `Se eliminaron ${result.eliminadas} compras duplicadas.` : "No quedaban compras duplicadas.");
    await refreshAll();
  } catch (error) {
    flash(error.message, true);
  }
}

function onContenidoClick(event) {
  if (event.target.closest("[data-dedupe-compras]")) {
    compraCapture.pendingDedupe = true;
    compraCapture.pendingDeleteId = null;
    renderComprasLista();
    document.querySelector("[data-confirm-dedupe]")?.scrollIntoView({ block: "center", behavior: "smooth" });
    return;
  }
  if (event.target.closest("[data-cancel-dedupe]")) {
    compraCapture.pendingDedupe = false;
    renderComprasLista();
    return;
  }
  if (event.target.closest("[data-confirm-dedupe]")) {
    onDedupeCompras();
    return;
  }
  const deleteBtn = event.target.closest("[data-delete-compra]");
  if (deleteBtn) {
    compraCapture.pendingDeleteId = Number(deleteBtn.dataset.deleteCompra);
    compraCapture.pendingDedupe = false;
    renderComprasLista();
    document.querySelector("[data-cancel-delete]")?.scrollIntoView({ block: "center", behavior: "smooth" });
    return;
  }
  if (event.target.closest("[data-cancel-delete]")) {
    compraCapture.pendingDeleteId = null;
    renderComprasLista();
    return;
  }
  const confirmBtn = event.target.closest("[data-confirm-delete]");
  if (confirmBtn) onDeleteCompra(Number(confirmBtn.dataset.confirmDelete));
}

function onContenidoChange(event) {
  if (event.target?.name !== "foto" || !event.target.closest("#compra-form")) return;
  const file = event.target.files?.[0] || null;
  const label = event.target.closest("label")?.querySelector(".file-pick");
  if (label) label.textContent = file ? file.name : "Tomar o elegir foto";
  snapshotCompraDraft();
}

function onContenidoSubmit(event) {
  if (event.target?.id === "compra-form") onCreateCompra(event);
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function escapeAttr(value) {
  return escapeHtml(value).replaceAll("'", "&#39;");
}

document.getElementById("login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const errorEl = document.getElementById("login-error");
  errorEl.hidden = true;
  try {
    const data = await api("/api/login", {
      method: "POST",
      body: JSON.stringify({
        usuario: document.getElementById("login-usuario").value,
        clave: document.getElementById("login-clave").value,
      }),
    });
    state.user = data.user;
    showApp();
    await refreshAll();
  } catch (error) {
    errorEl.hidden = false;
    errorEl.textContent = error.message;
  }
});

document.getElementById("logout-btn").addEventListener("click", async () => {
  await api("/api/logout", { method: "POST", body: "{}" }).catch(() => {});
  showLogin();
});

document.querySelectorAll(".tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    if (state.tab === "compras") snapshotCompraDraft();
    state.tab = btn.dataset.tab;
    renderTab();
  });
});

bindOnce(contenido, "submit", onContenidoSubmit, "__compraSubmitBound");
bindOnce(contenido, "change", onContenidoChange, "__compraChangeBound");
bindOnce(contenido, "click", onContenidoClick, "__compraClickBound");
bindOnce(contenido, "input", (event) => {
  if (event.target?.closest?.("#compra-form")) snapshotCompraDraft();
}, "__compraInputBound");

(async function boot() {
  try {
    const data = await api("/api/me");
    state.user = data.user;
    showApp();
    await refreshAll();
  } catch {
    showLogin();
  }
})();

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  });
}

// Actualización compartida: revisa cada pocos segundos si la otra cuenta cambió algo.
let sondeoTimer = null;
let ultimaRevision = null;
async function revisarCambios() {
  if (!state.user || document.hidden) return;
  try {
    const data = await api("/api/revision");
    if (ultimaRevision !== null && data.revision !== ultimaRevision) {
      await refreshAll(false);
      syncBanner.hidden = false;
      clearTimeout(connectEvents.timer);
      connectEvents.timer = setTimeout(() => {
        syncBanner.hidden = true;
      }, 2200);
    }
    ultimaRevision = data.revision;
  } catch (error) {
    if (error.status === 401) showLogin();
  }
}
function iniciarSondeo() {
  detenerSondeo();
  ultimaRevision = null;
  revisarCambios();
  sondeoTimer = setInterval(revisarCambios, 4000);
}
function detenerSondeo() {
  if (sondeoTimer) clearInterval(sondeoTimer);
  sondeoTimer = null;
}
