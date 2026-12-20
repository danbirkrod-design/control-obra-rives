# Control de obra — Cloudflare Workers + D1

Versión de la app de control de obra adaptada para Cloudflare Workers, con base de datos D1.
Las fotos de comprobantes se guardan dentro de D1, divididas en partes. No necesita R2.

## Publicar con el botón Deploy to Cloudflare

https://deploy.workers.cloudflare.com/?url=https://github.com/danbirkrod-design/control-obra-rives

Después del despliegue, crea los secretos `CLAVE_RIVES` y `CLAVE_MAESTRO` en el Worker.

## Cuentas

- `rives` (dueño, Rives)
- `maestro` (maestro de obra, Anthony Salvatierra)

Las claves NO están en el código. Las cuentas se crean solas en el primer inicio de sesión
si existen los secretos `CLAVE_RIVES` y `CLAVE_MAESTRO` en el Worker.

## Publicar desde la terminal (requiere iniciar sesión en Cloudflare una vez)

```bash
npx wrangler login
npx wrangler d1 create control-obra-db
# Copia el database_id que aparece en la salida dentro de wrangler.jsonc, en d1_databases.
npx wrangler deploy
npx wrangler secret put CLAVE_RIVES
npx wrangler secret put CLAVE_MAESTRO
```

Luego entra con cada cuenta. La dirección queda en `https://control-obra.<subdominio>.workers.dev`.

## Probar en local

```bash
cp .dev.vars.example .dev.vars   # y escribe claves de prueba
npx wrangler dev
```

## Funciones

- Obras numeradas con nombre, descripción, precio acordado y estado.
- Pago semanal del sábado = trabajo ejecutado − adelantos.
- Compras facturadas solo a LÍNEA AMARILLA S.A.C., RUC 20613739484, con proveedor, monto y foto (JPG, PNG o WEBP, máx. 8 MB).
- Confirmación de pago: guarda quién confirmó y cuándo, y ahora también la firma dibujada del maestro de obra.
- Las dos cuentas ven los mismos datos; la pantalla revisa cambios cada 4 segundos.
