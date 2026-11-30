import { prisma } from "@/lib/prisma";

export class TruckError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

export interface TruckInput {
  plate: string;
  brand?: string;
  model?: string;
  year?: number;
  assignedEmployeeId?: string | null;
  notes?: string;
}

const truckInclude = {
  assignedEmployee: { select: { id: true, name: true, phone: true } },
  // Pilotagem em andamento (se houver) — evita N+1 no frontend pra saber se o
  // caminhão está disponível ou em uso.
  trips: {
    where: { status: "IN_PROGRESS" },
    take: 1,
    orderBy: { startedAt: "desc" as const },
    include: { driver: { select: { id: true, name: true } } },
  },
};

// Km da última pilotagem finalizada de cada caminhão — o formulário de iniciar pilotagem
// mostra essa km para o motorista corrigir quando digitar uma km menor que ela.
async function withLastKm<T extends { id: string }>(trucks: T[]) {
  const last = await Promise.all(
    trucks.map((truck) =>
      prisma.truckTrip.findFirst({
        where: { truckId: truck.id, status: "COMPLETED", endKm: { not: null } },
        orderBy: { endedAt: "desc" },
        select: { endKm: true },
      })
    )
  );
  return trucks.map((truck, i) => ({ ...truck, lastKm: last[i]?.endKm ?? null }));
}

// Anota no histórico da pilotagem que uma km foi corrigida (quem, quando, de quanto para quanto).
function kmCorrectionNote(previousNotes: string | null, label: string, from: number, to: number, author: string | null) {
  const line = `${label} corrigida de ${from.toLocaleString("pt-BR")} para ${to.toLocaleString("pt-BR")} km${author ? ` por ${author}` : ""} em ${new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" })}.`;
  return previousNotes ? `${previousNotes}\n${line}` : line;
}

export async function listTrucks() {
  return withLastKm(await prisma.truck.findMany({ where: { active: true }, include: truckInclude, orderBy: { plate: "asc" } }));
}

// Caminhões em que o funcionário é o motorista designado — usado para liberar a
// aba "Caminhões" e a pilotagem para quem não é admin.
export async function listTrucksAssignedTo(userId: string) {
  return withLastKm(await prisma.truck.findMany({ where: { active: true, assignedEmployeeId: userId }, include: truckInclude, orderBy: { plate: "asc" } }));
}

export async function getTruckDetail(id: string) {
  const truck = await prisma.truck.findUnique({
    where: { id },
    include: { ...truckInclude, trips: { orderBy: { startedAt: "desc" }, include: { driver: { select: { id: true, name: true } } } } },
  });
  if (!truck) throw new TruckError("Caminhão não encontrado.", 404);
  return truck;
}

export async function createTruck(input: TruckInput) {
  const existing = await prisma.truck.findUnique({ where: { plate: input.plate } });
  if (existing) throw new TruckError("Já existe um caminhão com essa placa.", 409);
  return prisma.truck.create({ data: input, include: truckInclude });
}

export async function updateTruck(id: string, input: Partial<TruckInput>) {
  const truck = await prisma.truck.findUnique({ where: { id } });
  if (!truck) throw new TruckError("Caminhão não encontrado.", 404);
  return prisma.truck.update({ where: { id }, data: input, include: truckInclude });
}

export async function archiveTruck(id: string) {
  const truck = await prisma.truck.findUnique({ where: { id } });
  if (!truck) throw new TruckError("Caminhão não encontrado.", 404);
  const openTrip = await prisma.truckTrip.findFirst({ where: { truckId: id, status: "IN_PROGRESS" } });
  if (openTrip) throw new TruckError("Não é possível excluir um caminhão com pilotagem em andamento.", 409);
  await prisma.truck.update({ where: { id }, data: { active: false } });
}

function canOperate(truck: { assignedEmployeeId: string | null }, userId: string, role: string) {
  return role === "ADMIN" || truck.assignedEmployeeId === userId;
}

export interface StartTripInput {
  startKm: number;
  startFuelLevel: string;
  startCondition?: string;
  startPhotoUrl?: string;
  // Vincula a pilotagem a uma retirada/entrega que o motorista tinha agendada pra
  // hoje — ao finalizar a pilotagem, esse agendamento é marcado DONE automaticamente.
  appointmentId?: string;
  // Correção da km de devolução da última pilotagem (o motorista digitou errado antes):
  // enviada quando a km atual é menor que ela.
  previousKm?: number;
}

export async function startTrip(truckId: string, userId: string, role: string, input: StartTripInput) {
  const truck = await prisma.truck.findUnique({ where: { id: truckId } });
  if (!truck || !truck.active) throw new TruckError("Caminhão não encontrado.", 404);
  if (!canOperate(truck, userId, role)) throw new TruckError("Você não está designado para este caminhão.", 403);

  const openTrip = await prisma.truckTrip.findFirst({ where: { truckId, status: "IN_PROGRESS" } });
  if (openTrip) throw new TruckError("Este caminhão já está em uso — finalize a pilotagem atual antes de iniciar outra.", 409);

  // Km menor que a da última pilotagem DESTE caminhão não bloqueia (pode ser erro de
  // leitura, troca de painel...): a pilotagem inicia, o motorista recebe o aviso e o
  // admin vê o alerta TRUCK_KM_REGRESSION na aba Alertas.
  const lastCompleted = await prisma.truckTrip.findFirst({
    where: { truckId, status: "COMPLETED" },
    orderBy: { endedAt: "desc" },
  });
  const { previousKm, ...tripInput } = input;
  let lastEndKm = lastCompleted?.endKm ?? null;
  if (lastCompleted && lastEndKm != null && previousKm != null && previousKm !== lastEndKm) {
    const author = await prisma.user.findUnique({ where: { id: userId }, select: { name: true } });
    await prisma.truckTrip.update({
      where: { id: lastCompleted.id },
      data: { endKm: previousKm, notes: kmCorrectionNote(lastCompleted.notes, "Km de devolução", lastEndKm, previousKm, author?.name ?? null) },
    });
    lastEndKm = previousKm;
  }
  const kmRegressionFrom = lastEndKm != null && input.startKm < lastEndKm ? lastEndKm : null;

  if (input.appointmentId) {
    const appointment = await prisma.appointment.findUnique({ where: { id: input.appointmentId } });
    if (!appointment || appointment.driverId !== userId) {
      throw new TruckError("Este agendamento não pertence a você.", 403);
    }
  }

  const trip = await prisma.truckTrip.create({
    data: { truckId, driverId: userId, ...tripInput, kmRegressionFrom },
    include: { truck: true, driver: { select: { id: true, name: true } }, appointment: true },
  });
  const warning =
    kmRegressionFrom != null
      ? `A km informada (${input.startKm}) é menor que a última km registrada para este caminhão (${kmRegressionFrom}). A pilotagem foi iniciada e o administrador foi alertado.`
      : null;
  return { trip, warning };
}

export interface FinishTripInput {
  endKm: number;
  endFuelLevel: string;
  endCondition?: string;
  endPhotoUrl: string;
  notes?: string;
  // Correção da km de início desta pilotagem (digitada errado): enviada quando a km de
  // devolução é menor que ela.
  startKm?: number;
}

export async function finishTrip(truckId: string, tripId: string, userId: string, role: string, input: FinishTripInput) {
  const trip = await prisma.truckTrip.findUnique({ where: { id: tripId }, include: { truck: true } });
  if (!trip || trip.truckId !== truckId) throw new TruckError("Pilotagem não encontrada para este caminhão.", 404);
  if (trip.status !== "IN_PROGRESS") throw new TruckError("Esta pilotagem já foi finalizada.", 409);
  if (!canOperate(trip.truck, userId, role)) throw new TruckError("Você não está designado para este caminhão.", 403);
  const { startKm: correctedStartKm, ...finishInput } = input;
  let startKm = trip.startKm;
  let notes = finishInput.notes ?? trip.notes;
  if (correctedStartKm != null && correctedStartKm !== trip.startKm) {
    const author = await prisma.user.findUnique({ where: { id: userId }, select: { name: true } });
    notes = kmCorrectionNote(notes, "Km de início", trip.startKm, correctedStartKm, author?.name ?? null);
    startKm = correctedStartKm;
  }
  if (input.endKm < startKm) {
    throw new TruckError(`A km de devolução (${input.endKm}) é menor que a km de início (${startKm}) — corrija a km de início.`, 400);
  }

  const updated = await prisma.truckTrip.update({
    where: { id: tripId },
    data: { status: "COMPLETED", endedAt: new Date(), ...finishInput, startKm, notes },
    include: { truck: true, driver: { select: { id: true, name: true } }, appointment: true },
  });

  // Cumpriu a retirada/entrega vinculada — fecha o agendamento junto, mesmo padrão
  // já usado em setAppointmentStatus (appointments.service.ts).
  if (updated.appointmentId) {
    await prisma.appointment.update({ where: { id: updated.appointmentId }, data: { status: "DONE" } });
  }

  return updated;
}

export async function listTrips(truckId: string) {
  return prisma.truckTrip.findMany({
    where: { truckId },
    orderBy: { startedAt: "desc" },
    include: { driver: { select: { id: true, name: true } } },
  });
}

// Histórico de pilotagens/devoluções de todos os caminhões — aba "Movimentações".
// Admin vê tudo; demais usuários só veem os caminhões em que estão designados,
// espelhando o mesmo recorte já usado em listTrucksAssignedTo.
export interface TruckListPage {
  skip: number;
  take: number;
  q?: string;
}

// Busca das abas Movimentações/Abastecimentos: placa, marca, modelo do caminhão, motorista
// ou o dia ("12/05" ou "12/05/2026", horário de Brasília) no campo de data da lista.
export function truckListSearch(q: string | undefined, dateField: "startedAt" | "createdAt", now = new Date()) {
  const term = q?.trim();
  if (!term) return {};
  const date = term.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2}|\d{4}))?$/);
  if (date) {
    const year = date[3] ? (date[3].length === 2 ? 2000 + Number(date[3]) : Number(date[3])) : now.getFullYear();
    const start = new Date(Date.UTC(year, Number(date[2]) - 1, Number(date[1]), 3));
    const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
    return { [dateField]: { gte: start, lt: end } };
  }
  const contains = { contains: term, mode: "insensitive" as const };
  return {
    OR: [
      { truck: { plate: contains } },
      { truck: { brand: contains } },
      { truck: { model: contains } },
      { driver: { name: contains } },
    ],
  };
}

export async function listAllTripMovements(role: string, userId: string, page: TruckListPage) {
  const where = {
    ...(role === "ADMIN" ? {} : { truck: { assignedEmployeeId: userId } }),
    ...truckListSearch(page.q, "startedAt"),
  };
  const [items, total] = await Promise.all([
    prisma.truckTrip.findMany({
      where,
      orderBy: { startedAt: "desc" },
      skip: page.skip,
      take: page.take,
      include: {
        driver: { select: { id: true, name: true } },
        truck: { select: { id: true, plate: true, brand: true, model: true } },
      },
    }),
    prisma.truckTrip.count({ where }),
  ]);
  return { items, total };
}

// --- Abastecimentos ----------------------------------------------------------

const refuelingInclude = {
  driver: { select: { id: true, name: true } },
  truck: { select: { id: true, plate: true, brand: true, model: true } },
};

export interface RefuelingInput {
  photoUrl: string;
  // Foto do painel (opcional) — o km lido dela pela IA já vem em currentKm.
  panelPhotoUrl?: string;
  currentKm: number;
  liters: number;
  amountPaid: number;
  pricePerLiter?: number;
  notes?: string;
}

export async function createRefueling(truckId: string, userId: string, role: string, input: RefuelingInput) {
  const truck = await prisma.truck.findUnique({ where: { id: truckId } });
  if (!truck || !truck.active) throw new TruckError("Caminhão não encontrado.", 404);
  if (!canOperate(truck, userId, role)) throw new TruckError("Você não está designado para este caminhão.", 403);
  if (input.liters <= 0) throw new TruckError("Litros abastecidos deve ser maior que zero.", 400);
  if (input.amountPaid <= 0) throw new TruckError("Valor pago deve ser maior que zero.", 400);

  const openTrip = await prisma.truckTrip.findFirst({ where: { truckId, status: "IN_PROGRESS" } });
  if (!openTrip) throw new TruckError("Este caminhão não tem uma pilotagem em andamento — inicie a pilotagem antes de lançar o abastecimento.", 409);

  // Referência do cálculo de consumo: km do abastecimento anterior NESTA pilotagem,
  // ou a km de início da pilotagem se este for o primeiro abastecimento dela.
  const lastRefueling = await prisma.truckRefueling.findFirst({
    where: { tripId: openTrip.id },
    orderBy: { createdAt: "desc" },
  });
  const referenceKm = lastRefueling ? lastRefueling.currentKm : openTrip.startKm;

  if (input.currentKm < referenceKm) {
    throw new TruckError(
      `A km informada (${input.currentKm}) é menor que a km de referência desta pilotagem (${referenceKm}).`,
      400
    );
  }

  const kmPerLiter = input.currentKm > referenceKm ? (input.currentKm - referenceKm) / input.liters : null;
  const pricePerLiter = input.pricePerLiter ?? input.amountPaid / input.liters;

  return prisma.truckRefueling.create({
    data: {
      truckId,
      tripId: openTrip.id,
      driverId: userId,
      photoUrl: input.photoUrl,
      panelPhotoUrl: input.panelPhotoUrl,
      currentKm: input.currentKm,
      referenceKm,
      liters: input.liters,
      amountPaid: input.amountPaid,
      pricePerLiter,
      kmPerLiter,
      notes: input.notes,
    },
    include: refuelingInclude,
  });
}

export async function listRefuelings(truckId: string) {
  return prisma.truckRefueling.findMany({ where: { truckId }, orderBy: { createdAt: "desc" }, include: refuelingInclude });
}

// Todos os abastecimentos de todos os caminhões — aba "Abastecimentos". Mesmo
// recorte de visibilidade das demais listagens de caminhão (admin vê tudo).
export async function listAllRefuelings(role: string, userId: string, page: TruckListPage) {
  const where = {
    ...(role === "ADMIN" ? {} : { truck: { assignedEmployeeId: userId } }),
    ...truckListSearch(page.q, "createdAt"),
  };
  const [items, total] = await Promise.all([
    prisma.truckRefueling.findMany({ where, orderBy: { createdAt: "desc" }, skip: page.skip, take: page.take, include: refuelingInclude }),
    prisma.truckRefueling.count({ where }),
  ]);
  return { items, total };
}

export interface ConsumptionAlert {
  type: "CONSUMO_ALTO" | "CONSUMO_BAIXO" | "PRECO_ACIMA_MEDIA";
  message: string;
}

// Compara este abastecimento com o histórico (consumo do mesmo caminhão, preço da
// frota inteira) para sinalizar desvios — não é gravado no banco, é calculado sob
// demanda e só deve ser exposto ao admin (a rota decide isso, não este service).
export async function getRefuelingAlerts(refueling: {
  id: string;
  truckId: string;
  kmPerLiter: number | null;
  pricePerLiter: number | null;
}): Promise<ConsumptionAlert[]> {
  const alerts: ConsumptionAlert[] = [];

  if (refueling.kmPerLiter != null) {
    const history = await prisma.truckRefueling.findMany({
      where: { truckId: refueling.truckId, id: { not: refueling.id }, kmPerLiter: { not: null } },
      select: { kmPerLiter: true },
    });
    if (history.length > 0) {
      const avg = history.reduce((sum, h) => sum + (h.kmPerLiter ?? 0), 0) / history.length;
      if (avg > 0) {
        if (refueling.kmPerLiter < avg * 0.75) {
          alerts.push({
            type: "CONSUMO_ALTO",
            message: `Consumo de ${refueling.kmPerLiter.toFixed(1)} km/l está bem abaixo da média deste caminhão (${avg.toFixed(1)} km/l) — pode indicar problema mecânico ou uso indevido.`,
          });
        } else if (refueling.kmPerLiter > avg * 1.25) {
          alerts.push({
            type: "CONSUMO_BAIXO",
            message: `Consumo de ${refueling.kmPerLiter.toFixed(1)} km/l acima da média deste caminhão (${avg.toFixed(1)} km/l) — ótima eficiência.`,
          });
        }
      }
    }
  }

  if (refueling.pricePerLiter != null) {
    const priceHistory = await prisma.truckRefueling.findMany({
      where: { id: { not: refueling.id }, pricePerLiter: { not: null } },
      select: { pricePerLiter: true },
      orderBy: { createdAt: "desc" },
      take: 200,
    });
    if (priceHistory.length > 0) {
      const avgPrice = priceHistory.reduce((sum, h) => sum + (h.pricePerLiter ?? 0), 0) / priceHistory.length;
      if (avgPrice > 0 && refueling.pricePerLiter > avgPrice * 1.15) {
        alerts.push({
          type: "PRECO_ACIMA_MEDIA",
          message: `Preço pago (R$ ${refueling.pricePerLiter.toFixed(2)}/l) está acima da média recente da frota (R$ ${avgPrice.toFixed(2)}/l).`,
        });
      }
    }
  }

  return alerts;
}
