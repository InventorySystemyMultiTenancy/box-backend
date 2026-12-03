import { randomUUID } from "crypto";
import { prisma, AppTx, toNumber } from "@/lib/prisma";
import { duplicateInvoiceMessage, findInvoiceByNumber } from "@/lib/invoice-number";
import { pageAcrossSegments, parsePageParams, paginated } from "@/lib/pagination";
import { parseSettlementDate, roundMoney, SettlementDateError, splitInstallments, summarizeSettlementGroups } from "@/services/finance-rules";
import { normalizeClassification, rememberExpenseClassification } from "@/services/expense-classifications.service";
import { endOfPeriod } from "@/services/cash-flow.service";

export class PayableError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

/** Uma duplicata/boleto digitada na tabela "Condições de pagamento". */
export interface PayableDuplicateInput {
  dueDate: string;
  amount: number;
  paymentMethod?: string; // Tipo Docto (Boleto, PIX...)
  documentNumber?: string; // Dupl./nº do documento
  // Já paga: preencher só se o pagamento foi efetuado (baixa na hora).
  paidAt?: string;
  bankAccountId?: string;
}

export interface AccountPayableInput {
  description?: string;
  category: string; // categoria / natureza da operação
  payeeName: string;
  supplierId?: string;
  notes?: string;
  paymentMethod?: string;
  bankAccountId?: string; // "Pagto previsto na C/C"
  // Classificação e documento (formulário "Cadastrar contas a pagar").
  expenseGroup?: string;
  expenseDescription?: string;
  expenseSector?: string;
  invoiceNumber?: string;
  issueDate?: string;
  storeId?: string;
  createdById?: string;
  // Ou parcelamento automático (valor dividido em N meses a partir de dueDate)...
  amount?: number;
  dueDate?: string;
  installments?: number;
  // Dias entre uma parcela e outra; sem ele, mês a mês.
  installmentIntervalDays?: number;
  // ...ou as duplicatas digitadas uma a uma (vencimento/valor de cada).
  duplicates?: PayableDuplicateInput[];
  // Preenchido quando as parcelas nascem de uma nota fiscal de despesa (ver
  // invoices.service.ts) — liga cada AccountPayable de volta à Invoice de origem.
  invoiceId?: string;
  // "Gerar nota fiscal" do formulário: dados extras da nota cadastrada junto com a conta.
  invoiceDetails?: PayableInvoiceDetails;
}

export interface PayableInvoiceDetails {
  type?: "NFE" | "NFSE" | "NFCE";
  series?: string;
  accessKey?: string;
  issuerDocument?: string;
  taxAmount?: number;
  discountAmount?: number;
}

export interface PayInput {
  paidAt?: string;
  paidAmount?: number;
  bankAccountId?: string;
  paymentMethod?: string;
}

export interface UpdatePayableInput {
  description?: string;
  category?: string;
  payeeName?: string;
  amount?: number;
  dueDate?: string;
  paymentMethod?: string;
  bankAccountId?: string;
  notes?: string;
  paidAt?: string;
  paidAmount?: number;
  expenseGroup?: string;
  expenseDescription?: string;
  expenseSector?: string;
  invoiceNumber?: string;
  documentNumber?: string;
}

/** Texto mostrado na lista quando não se informa descrição: "ASSISTÊNCIA MÉDICA — AMIL SAÚDE". */
export function payableDisplayDescription(input: Pick<AccountPayableInput, "description" | "expenseDescription" | "expenseGroup" | "category" | "payeeName" | "invoiceNumber">) {
  if (input.description?.trim()) return input.description.trim();
  const what = input.expenseDescription || input.expenseGroup || input.category;
  return [what, input.payeeName, input.invoiceNumber ? `NF ${input.invoiceNumber}` : null].filter(Boolean).join(" — ");
}

interface PayableInvoiceData extends PayableInvoiceDetails {
  number: string;
  issuerName: string;
  totalAmount: number;
  issueDate: Date;
  operationNature: string;
  expenseGroup?: string;
  expenseDescription?: string;
  expenseSector?: string;
  bankAccountId?: string;
  paymentMethod?: string;
  description?: string;
}

/**
 * Nota fiscal de uma conta a pagar: registra a nota (MANUAL — documento que já existe, não
 * emitido pelo sistema). Número já cadastrado (qualquer emitente) bloqueia o lançamento.
 */
async function findOrCreatePayableInvoice(db: Pick<AppTx, "invoice" | "$queryRaw">, data: PayableInvoiceData) {
  const existing = await findInvoiceByNumber(db, data.number);
  if (existing) throw new PayableError(duplicateInvoiceMessage(existing), 409);

  const invoice = await db.invoice.create({
    data: {
      ...data,
      type: data.type ?? "NFE",
      status: "ISSUED",
      provider: "MANUAL",
    },
    select: { id: true },
  });
  return invoice.id;
}

// Cada duplicata vira um registro; mais de uma compartilham groupId e têm
// installmentNumber/Total — cada uma é baixada individualmente. Sem duplicatas digitadas,
// divide `amount` em `installments` meses a partir de `dueDate` (comportamento antigo).
// As classificações usadas ficam salvas para as próximas contas.
export async function createAccountsPayable(input: AccountPayableInput, tx?: AppTx) {
  const classification = normalizeClassification({
    category: input.category,
    group: input.expenseGroup,
    description: input.expenseDescription,
    sector: input.expenseSector,
  });
  const category = classification.category ?? "OUTROS";

  const duplicates: PayableDuplicateInput[] =
    input.duplicates && input.duplicates.length > 0
      ? input.duplicates
      : input.amount !== undefined && input.dueDate
        ? splitInstallments(input.amount, input.installments ?? 1, new Date(input.dueDate), input.installmentIntervalDays).map((p) => ({
            dueDate: p.dueDate.toISOString(),
            amount: p.amount,
          }))
        : [];
  if (duplicates.length === 0) throw new PayableError("Informe ao menos uma duplicata (vencimento e valor).", 400);

  const total = duplicates.length;
  const groupId = total > 1 ? randomUUID() : undefined;
  const description = payableDisplayDescription({
    ...input,
    category,
    expenseGroup: classification.group,
    expenseDescription: classification.description,
  });

  const rows = duplicates.map((dup, i) => {
    const paid = Boolean(dup.paidAt);
    return {
      description,
      category,
      payeeName: input.payeeName.trim(),
      supplierId: input.supplierId,
      amount: roundMoney(dup.amount),
      dueDate: new Date(dup.dueDate),
      paymentMethod: dup.paymentMethod || input.paymentMethod,
      bankAccountId: dup.bankAccountId || input.bankAccountId,
      notes: input.notes,
      expenseGroup: classification.group,
      expenseDescription: classification.description,
      expenseSector: classification.sector,
      invoiceNumber: input.invoiceNumber?.trim() || undefined,
      issueDate: input.issueDate ? new Date(input.issueDate) : undefined,
      documentNumber: dup.documentNumber?.trim() || undefined,
      storeId: input.storeId,
      createdById: input.createdById,
      installmentNumber: total > 1 ? i + 1 : undefined,
      installmentTotal: total > 1 ? total : undefined,
      groupId,
      invoiceId: input.invoiceId,
      ...(paid ? { status: "PAID", paidAt: new Date(dup.paidAt!), paidAmount: roundMoney(dup.amount) } : {}),
    };
  });

  const run = async (db: AppTx) => {
    await rememberExpenseClassification(db, { ...classification, category });

    // Conta lançada com número de nota fiscal (formulário "Cadastrar contas a pagar") também
    // é uma nota: cria/liga a Invoice pra ela aparecer na aba Notas fiscais. Quem já vem de
    // uma nota (invoiceId — ver invoices.service.ts) não cria outra.
    const invoiceNumber = input.invoiceNumber?.trim();
    const invoiceId =
      input.invoiceId ??
      (invoiceNumber
        ? await findOrCreatePayableInvoice(db, {
            number: invoiceNumber,
            issuerName: input.payeeName.trim(),
            totalAmount: roundMoney(rows.reduce((sum, r) => sum + r.amount, 0)),
            issueDate: input.issueDate ? new Date(input.issueDate) : new Date(),
            operationNature: category,
            expenseGroup: classification.group,
            expenseDescription: classification.description,
            expenseSector: classification.sector,
            bankAccountId: input.bankAccountId,
            paymentMethod: rows[0]?.paymentMethod,
            description: input.notes?.trim() || undefined,
            ...input.invoiceDetails,
          })
        : undefined);

    // Devolve exatamente as linhas criadas (buscar por descrição depois podia trazer outra igual).
    return db.accountPayable.createManyAndReturn({ data: rows.map((r) => ({ ...r, invoiceId })) });
  };
  return tx ? run(tx) : prisma.$transaction((t) => run(t));
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Dia inteiro no horário de Brasília (data de pagamento: gravada no momento ou ao meio-dia). */
function brazilDayRange(day: string) {
  return { gte: new Date(`${day}T00:00:00.000-03:00`), lte: new Date(`${day}T23:59:59.999-03:00`) };
}

/** Dia inteiro em UTC — data de emissão é gravada só como data (meia-noite UTC). */
function utcDayRange(day: string) {
  return { gte: new Date(`${day}T00:00:00.000Z`), lt: new Date(new Date(`${day}T00:00:00.000Z`).getTime() + 24 * 60 * 60 * 1000) };
}

/** "1.234,56", "1234,56" ou "1234.56" -> 1234.56; null se não for número. */
export function parseMoneyFilter(value: string) {
  const text = value.trim().replace(/[R$\s]/g, "");
  const normalized = text.includes(",") ? text.replace(/\./g, "").replace(",", ".") : text;
  const amount = Number(normalized);
  return normalized && Number.isFinite(amount) ? Math.round(amount * 100) / 100 : null;
}

// Filtros da aba Contas a pagar, SEM o de situação/status — reaproveitado pela listagem
// (que soma o filtro de situação) e pelos totais do topo (que mostram aberto e pago juntos).
// Filtros da tela: emissão da nota, nº da nota, fornecedor, duplicata, valor, data de
// pagamento e observação. Período/setor/categoria/grupo continuam aceitos (relatórios).
function payableFilters(query: Record<string, unknown>) {
  const category = typeof query.category === "string" ? query.category : undefined;
  const from = typeof query.from === "string" && query.from ? new Date(query.from) : undefined;
  // "até" só com data inclui o dia inteiro.
  const to = typeof query.to === "string" && query.to ? endOfPeriod(query.to) : undefined;
  // O período filtra pelo vencimento (padrão) ou pela data em que foi pago.
  const dateField = query.dateField === "paidAt" ? "paidAt" : query.dateField === "issueDate" ? "issueDate" : "dueDate";
  // "Nome" = fornecedor/beneficiário (payeeName); "número de nota" busca pela nota
  // fiscal ligada (Invoice.number) — nem toda conta a pagar tem uma nota vinculada.
  const payeeName = typeof query.payeeName === "string" && query.payeeName.trim() ? query.payeeName.trim() : undefined;
  const invoiceNumber = typeof query.invoiceNumber === "string" && query.invoiceNumber.trim() ? query.invoiceNumber.trim() : undefined;
  // Despesas separadas por setor (origem) e por grupo.
  const sector = typeof query.sector === "string" && query.sector.trim() ? query.sector.trim() : undefined;
  const group = typeof query.group === "string" && query.group.trim() ? query.group.trim() : undefined;
  const text = (key: string) => (typeof query[key] === "string" && (query[key] as string).trim() ? (query[key] as string).trim() : undefined);
  const issueDate = text("issueDate") && DAY.test(text("issueDate")!) ? text("issueDate") : undefined;
  const paidDate = text("paidDate") && DAY.test(text("paidDate")!) ? text("paidDate") : undefined;
  const documentNumber = text("documentNumber");
  const notes = text("notes");
  const amount = text("amount") ? parseMoneyFilter(text("amount")!) : null;

  // Cada filtro com OR próprio entra como condição separada (não colidem no mesmo objeto).
  const and: Record<string, unknown>[] = [];
  if (issueDate) and.push({ OR: [{ issueDate: utcDayRange(issueDate) }, { invoice: { issueDate: utcDayRange(issueDate) } }] });
  if (amount !== null) and.push({ OR: [{ amount }, { paidAmount: amount }] });

  return {
    dateField,
    where: {
    ...(and.length ? { AND: and } : {}),
    ...(paidDate ? { paidAt: brazilDayRange(paidDate) } : {}),
    ...(documentNumber ? { documentNumber: { contains: documentNumber, mode: "insensitive" as const } } : {}),
    ...(notes ? { notes: { contains: notes, mode: "insensitive" as const } } : {}),
    ...(category ? { category } : {}),
    ...(sector ? { expenseSector: sector } : {}),
    ...(group ? { expenseGroup: group } : {}),
    ...(from || to ? { [dateField]: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } } : {}),
    ...(payeeName ? { payeeName: { contains: payeeName, mode: "insensitive" as const } } : {}),
    // Nº da nota digitado na própria conta ou o da nota fiscal ligada.
    ...(invoiceNumber
      ? {
          OR: [
            { invoiceNumber: { contains: invoiceNumber, mode: "insensitive" as const } },
            { invoice: { number: { contains: invoiceNumber, mode: "insensitive" as const } } },
          ],
        }
      : {}),
    },
  };
}

export async function listAccountsPayable(query: Record<string, unknown>) {
  const pageParams = parsePageParams(query);
  const status = typeof query.status === "string" ? query.status : undefined;
  // Separação rápida: "open" = a pagar (pendente/vencida), "paid" = pagas.
  const situation = query.situation === "open" || query.situation === "paid" ? query.situation : undefined;
  const { where: filters, dateField } = payableFilters(query);

  await markOverduePayables();

  const where = {
    ...filters,
    ...(status ? { status } : situation === "open" ? { status: { in: ["PENDING", "OVERDUE"] } } : situation === "paid" ? { status: "PAID" } : {}),
  };

  const include = {
    bankAccount: true,
    invoice: { select: { id: true, number: true } },
    createdBy: { select: { id: true, name: true } },
    store: { select: { id: true, name: true } },
  };

  // Lista geral (sem filtro de situação): vencidas e as mais próximas do vencimento no topo,
  // depois pagas/canceladas (as de vencimento mais recente primeiro).
  if (!status && !situation && dateField !== "paidAt") {
    const open = { ...where, status: { in: ["PENDING", "OVERDUE"] } };
    const closed = { ...where, status: { notIn: ["PENDING", "OVERDUE"] } };
    const { items, total } = await pageAcrossSegments(
      pageParams,
      {
        count: () => prisma.accountPayable.count({ where: open }),
        find: (skip, take) => prisma.accountPayable.findMany({ where: open, include, orderBy: { dueDate: "asc" }, skip, take }),
      },
      {
        count: () => prisma.accountPayable.count({ where: closed }),
        find: (skip, take) => prisma.accountPayable.findMany({ where: closed, include, orderBy: { dueDate: "desc" }, skip, take }),
      }
    );
    return paginated(items, total, pageParams);
  }

  const [items, total] = await Promise.all([
    prisma.accountPayable.findMany({
      where,
      include,
      // Pagas: as mais recentes primeiro; em aberto: o que vence antes primeiro.
      orderBy: situation === "paid" || dateField === "paidAt" ? { paidAt: "desc" } : { dueDate: "asc" },
      skip: pageParams.skip,
      take: pageParams.take,
    }),
    prisma.accountPayable.count({ where }),
  ]);

  return paginated(items, total, pageParams);
}

/**
 * Totais do topo da aba Contas a pagar, com os mesmos filtros da lista (período, nome,
 * nota, setor, categoria, grupo) mas sem o de situação: em aberto (pendentes + vencidas,
 * com a parte vencida destacada) e já pago (valor efetivamente pago). Canceladas não entram.
 */
export async function summarizeAccountsPayable(query: Record<string, unknown>) {
  const { where } = payableFilters(query);
  await markOverduePayables();
  const groups = await prisma.accountPayable.groupBy({
    by: ["status"],
    where: { ...where, status: { in: ["PENDING", "OVERDUE", "PAID"] } },
    _sum: { amount: true },
    _count: { _all: true },
  });
  // Pago = paidAmount quando informado (pode diferir do valor da conta), senão o valor da conta.
  const paidWithoutAmount = await prisma.accountPayable.aggregate({
    where: { ...where, status: "PAID", paidAmount: null },
    _sum: { amount: true },
  });
  const paidWithAmount = await prisma.accountPayable.aggregate({
    where: { ...where, status: "PAID", paidAmount: { not: null } },
    _sum: { paidAmount: true },
  });
  return summarizeSettlementGroups(
    groups.map((g) => ({ status: g.status, amount: toNumber(g._sum.amount) ?? 0, count: g._count._all })),
    (toNumber(paidWithAmount._sum.paidAmount) ?? 0) + (toNumber(paidWithoutAmount._sum.amount) ?? 0),
    "PAID"
  );
}

/** Quantos dias antes do vencimento a conta passa a contar como "vence em breve". */
export const PAYABLE_DUE_SOON_DAYS = 3;

/**
 * Aviso da aba Contas a pagar (sem filtros): contas vencidas e contas que vencem nos
 * próximos PAYABLE_DUE_SOON_DAYS dias. Canceladas e pagas não entram.
 */
export async function payableDueWarnings() {
  await markOverduePayables();
  const now = new Date();
  const limit = new Date(now.getTime() + PAYABLE_DUE_SOON_DAYS * 24 * 60 * 60 * 1000);
  const [overdue, dueSoon] = await Promise.all([
    prisma.accountPayable.aggregate({ where: { status: "OVERDUE" }, _sum: { amount: true }, _count: { _all: true } }),
    prisma.accountPayable.aggregate({
      where: { status: "PENDING", dueDate: { gte: now, lte: limit } },
      _sum: { amount: true },
      _count: { _all: true },
    }),
  ]);
  return {
    dueSoonDays: PAYABLE_DUE_SOON_DAYS,
    overdue: { count: overdue._count._all, total: roundMoney(toNumber(overdue._sum.amount) ?? 0) },
    dueSoon: { count: dueSoon._count._all, total: roundMoney(toNumber(dueSoon._sum.amount) ?? 0) },
  };
}

export async function payAccountPayable(id: string, input: PayInput) {
  const payable = await prisma.accountPayable.findUnique({ where: { id } });
  if (!payable) throw new PayableError("Conta a pagar não encontrada.", 404);
  if (payable.status === "PAID") throw new PayableError("Esta conta já está paga.", 409);
  if (payable.status === "CANCELLED") throw new PayableError("Esta conta foi cancelada.", 409);

  // Data em que foi pago: a escolhida no formulário ou, se não informada, agora.
  let paidAt: Date;
  try {
    paidAt = parseSettlementDate(input.paidAt);
  } catch (err) {
    if (err instanceof SettlementDateError) throw new PayableError(err.message, 400);
    throw err;
  }

  const [paid] = await prisma.$transaction([
    prisma.accountPayable.update({
      where: { id },
      data: {
        status: "PAID",
        paidAt,
        paidAmount: input.paidAmount ?? payable.amount,
        bankAccountId: input.bankAccountId ?? payable.bankAccountId,
        paymentMethod: input.paymentMethod ?? payable.paymentMethod,
      },
    }),
    resolvePayableAlerts(id),
  ]);
  return paid;
}

/**
 * "Marcar como pagas": baixa várias contas em aberto de uma vez, com o valor cheio de cada
 * uma. Data de pagamento por conta (YYYY-MM-DD, mesma regra da baixa individual) ou, sem
 * data, agora. Contas já pagas ou canceladas na lista são ignoradas.
 */
export async function payManyAccountsPayable(items: { id: string; paidAt?: string }[]) {
  const now = new Date();
  // Valida todas as datas antes de gravar qualquer coisa (tudo ou nada).
  const dates = new Map(items.map((item) => [item.id, item.paidAt ? settlementDateOrThrow(item.paidAt) : now]));
  const open = await prisma.accountPayable.findMany({
    where: { id: { in: [...dates.keys()] }, status: { in: ["PENDING", "OVERDUE"] } },
    select: { id: true, amount: true },
  });
  await prisma.$transaction([
    ...open.map((p) =>
      prisma.accountPayable.update({ where: { id: p.id }, data: { status: "PAID", paidAt: dates.get(p.id)!, paidAmount: p.amount } })
    ),
    prisma.notification.deleteMany({ where: { entity: "AccountPayable", entityId: { in: open.map((p) => p.id) } } }),
  ]);
  return { paid: open.length, skipped: items.length - open.length };
}

function settlementDateOrThrow(value: string) {
  try {
    return parseSettlementDate(value);
  } catch (err) {
    if (err instanceof SettlementDateError) throw new PayableError(err.message, 400);
    throw err;
  }
}

// Edição livre de qualquer campo pelo usuário — inclusive de uma conta já paga
// (corrigir valor/data lançados errado), diferente de "pagar" (que só baixa o status).
export async function updateAccountPayable(id: string, input: UpdatePayableInput) {
  const existing = await prisma.accountPayable.findUnique({ where: { id } });
  if (!existing) throw new PayableError("Conta a pagar não encontrada.", 404);

  const c = normalizeClassification({
    category: input.category,
    group: input.expenseGroup,
    description: input.expenseDescription,
    sector: input.expenseSector,
  });
  await rememberExpenseClassification(prisma, { ...c, group: c.group ?? existing.expenseGroup });

  return prisma.accountPayable.update({
    where: { id },
    data: {
      description: input.description,
      category: c.category,
      expenseGroup: c.group,
      expenseDescription: c.description,
      expenseSector: c.sector,
      invoiceNumber: input.invoiceNumber,
      documentNumber: input.documentNumber,
      payeeName: input.payeeName,
      amount: input.amount,
      dueDate: input.dueDate ? new Date(input.dueDate) : undefined,
      paymentMethod: input.paymentMethod,
      bankAccountId: input.bankAccountId,
      notes: input.notes,
      // Mesma regra da baixa: só a data vira meio-dia (não cai no dia anterior pelo fuso) e
      // não aceita data futura — dá para corrigir a data de uma conta já paga.
      paidAt: input.paidAt ? settlementDateOrThrow(input.paidAt) : undefined,
      paidAmount: input.paidAmount,
    },
  });
}

export async function cancelAccountPayable(id: string) {
  const payable = await prisma.accountPayable.findUnique({ where: { id } });
  if (!payable) throw new PayableError("Conta a pagar não encontrada.", 404);
  const [cancelled] = await prisma.$transaction([
    prisma.accountPayable.update({ where: { id }, data: { status: "CANCELLED" } }),
    resolvePayableAlerts(id),
  ]);
  return cancelled;
}

/**
 * Exclui de vez uma conta a pagar — inclusive já paga (some do caixa e dos totais). Solta a
 * comissão ligada a ela e, se a nota fiscal da conta ficar sem nenhuma outra conta (e sem
 * recebimento), cancela a nota, liberando o número para ser lançado de novo.
 */
export async function deleteAccountPayable(id: string) {
  const payable = await prisma.accountPayable.findUnique({ where: { id }, select: { id: true, invoiceId: true } });
  if (!payable) throw new PayableError("Conta a pagar não encontrada.", 404);
  await prisma.$transaction(async (tx) => {
    await tx.commission.updateMany({ where: { accountPayableId: id }, data: { accountPayableId: null } });
    await tx.notification.deleteMany({ where: { entity: "AccountPayable", entityId: id } });
    await tx.accountPayable.delete({ where: { id } });
    if (payable.invoiceId) {
      const invoice = await tx.invoice.findUnique({
        where: { id: payable.invoiceId },
        select: { accountReceivableId: true, _count: { select: { payables: true } } },
      });
      if (invoice && !invoice.accountReceivableId && invoice._count.payables === 0) {
        await tx.invoice.update({ where: { id: payable.invoiceId }, data: { status: "CANCELLED" } });
      }
    }
  });
}

// Conta cancelada ou paga não é mais alerta — tira da aba Alertas na hora (a rotina de
// alertas também retiraria, mas só na próxima atualização).
function resolvePayableAlerts(payableId: string) {
  return prisma.notification.deleteMany({ where: { entity: "AccountPayable", entityId: payableId } });
}

async function markOverduePayables() {
  await prisma.accountPayable.updateMany({
    where: { status: "PENDING", dueDate: { lt: new Date() } },
    data: { status: "OVERDUE" },
  });
}
