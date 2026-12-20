import { roundMoney } from "./money.js";

/**
 * Liquidación desde el último pago confirmado.
 * Trabajo ejecutado = valor ganado actual − valor ya liquidado.
 * Valor ganado = precio acordado × avance / 100.
 */
export function calcularLiquidacion({ obras, valorLiquidadoPorObra, adelantosPendientes }) {
  const detalle = obras.map((obra) => {
    const valorAnterior = roundMoney(valorLiquidadoPorObra[obra.id] ?? 0);
    const valorActual = roundMoney((Number(obra.precio_acordado) * Number(obra.avance)) / 100);
    const ejecutado = roundMoney(valorActual - valorAnterior);
    return {
      obraId: obra.id,
      numero: obra.numero,
      nombre: obra.nombre,
      estado: obra.estado,
      avanceAnterior: Number(obra.avance_liquidado ?? 0),
      avanceActual: Number(obra.avance),
      precioAcordado: Number(obra.precio_acordado),
      valorAnterior,
      valorActual,
      ejecutado,
    };
  });

  const trabajoEjecutado = roundMoney(detalle.reduce((sum, row) => sum + row.ejecutado, 0));
  const adelantos = roundMoney(
    adelantosPendientes.reduce((sum, item) => sum + Number(item.monto), 0)
  );
  const neto = roundMoney(trabajoEjecutado - adelantos);
  const montoAPagar = roundMoney(Math.max(0, neto));
  const saldoAdelanto = roundMoney(Math.max(0, -neto));

  return {
    detalle,
    trabajoEjecutado,
    adelantos,
    neto,
    montoAPagar,
    saldoAdelanto,
  };
}
