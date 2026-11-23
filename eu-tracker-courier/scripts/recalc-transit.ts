/**
 * Recalcula el recorrido de los envíos que ya existen con los ajustes
 * actuales de la tienda (días de entrega, ciudad de origen, fines de semana).
 *
 *   npm run recalc                 -> solo muestra lo que cambiaría
 *   npm run recalc -- --apply      -> lo aplica de verdad
 *   npm run recalc -- --apply --shop=mi-tienda.myshopify.com
 *
 * Por qué hace falta: la fecha estimada de entrega se calcula UNA vez, al
 * preparar el pedido, y se guarda. Es deliberado, para que un cliente que
 * consulte dos veces no vea fechas distintas. El efecto secundario es que
 * cambiar los días de entrega en Ajustes no afecta a los envíos anteriores.
 * Este comando es la forma explícita de aplicárselo.
 *
 * Los envíos ya entregados y los que tienen incidencia no se tocan.
 */
import prisma from "../app/db.server";
import { getOrCreateSettings } from "../app/lib/settings.server";
import { estimateDelivery, materializeShipment } from "../app/lib/transit.server";
import { formatInTimeZone, safeTimeZone } from "../app/lib/time";

async function main() {
  const apply = process.argv.includes("--apply");
  const shopArg = process.argv.find((arg) => arg.startsWith("--shop="))?.split("=")[1];

  const envios = await prisma.shipment.findMany({
    where: {
      status: { notIn: ["delivered", "exception"] },
      ...(shopArg ? { shop: shopArg } : {}),
    },
    orderBy: { fulfilledAt: "desc" },
  });

  if (!envios.length) {
    console.log("No hay envíos en tránsito que recalcular.");
    await prisma.$disconnect();
    return;
  }

  const cache = new Map<string, Awaited<ReturnType<typeof getOrCreateSettings>>>();
  let cambiados = 0;

  for (const envio of envios) {
    let settings = cache.get(envio.shop);
    if (!settings) {
      settings = await getOrCreateSettings(envio.shop);
      cache.set(envio.shop, settings);
    }
    const timeZone = safeTimeZone(settings.timezone);

    const nueva = estimateDelivery(envio.trackingNumber, envio.fulfilledAt, settings);
    const antes = envio.estimatedDeliveryAt;
    if (antes && Math.abs(antes.getTime() - nueva.getTime()) < 60_000) continue;

    cambiados += 1;
    console.log(
      `${envio.trackingNumber}  ${formatInTimeZone(antes, timeZone, { dateStyle: "medium", timeStyle: undefined })}` +
        `  ->  ${formatInTimeZone(nueva, timeZone, { dateStyle: "medium", timeStyle: undefined })}`,
    );

    if (!apply) continue;

    // Los hitos antiguos corresponden al plan viejo: se borran y se vuelven a
    // generar los que ya han ocurrido con el recorrido nuevo.
    await prisma.trackingEvent.deleteMany({ where: { shipmentId: envio.id } });
    const actualizado = await prisma.shipment.update({
      where: { id: envio.id },
      data: { estimatedDeliveryAt: nueva, deliveredAt: null, lastAdvancedAt: null },
    });
    await materializeShipment(actualizado, settings);
  }

  console.log("");
  if (!cambiados) {
    console.log(`${envios.length} envío(s) revisados: ninguno cambia con los ajustes actuales.`);
  } else if (apply) {
    console.log(`${cambiados} envío(s) actualizados.`);
  } else {
    console.log(
      `${cambiados} envío(s) cambiarían. Nada se ha modificado.\n` +
        "Vuelve a lanzarlo con --apply para aplicarlo:  npm run recalc -- --apply",
    );
  }

  await prisma.$disconnect();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
