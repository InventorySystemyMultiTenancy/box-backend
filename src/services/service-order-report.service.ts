import fs from "fs";
import { PLACEHOLDER_EMAIL_DOMAIN } from "@/services/clients.service";
import path from "path";
import PDFDocument from "pdfkit";
import { prisma } from "@/lib/prisma";
import { STATUS_LABELS } from "@/lib/constants";
import { persistLocalFile, UPLOADS_DIR } from "@/middleware/upload";

// PDF de finalização do projeto — mesmo conteúdo do "Baixar PDF do projeto" da tela
// (OrderDetail.generateServicePdf), só que gerado no servidor como arquivo de verdade: fica
// salvo como mídia da OS e tem link público, que vai na mensagem de WhatsApp da entrega.

const PART_STATUS_LABELS: Record<string, string> = {
  NOT_INSPECTED: "Não inspecionado",
  IN_PROGRESS: "Em andamento",
  WARNING: "Aguardando aprovação",
  CRITICAL: "Problema encontrado",
  DONE: "Concluído",
};

const LOGO_PATH = path.resolve(process.cwd(), "assets/reblind-logo.png");
const MARGIN = 40;

function currency(value: number) {
  return value.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

type Column = { header: string; width: number };

/** Tabela simples com quebra de página — pdfkit não tem tabela nativa. */
function drawTable(doc: PDFKit.PDFDocument, columns: Column[], rows: string[][], emptyText: string) {
  const totalWidth = columns.reduce((sum, c) => sum + c.width, 0);
  const padding = 5;
  const bottom = doc.page.height - MARGIN;

  const rowHeight = (cells: string[], bold: boolean) => {
    doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(9);
    return Math.max(...cells.map((cell, i) => doc.heightOfString(cell, { width: columns[i].width - padding * 2 }))) + padding * 2;
  };

  const drawRow = (cells: string[], bold: boolean) => {
    const height = rowHeight(cells, bold);
    if (doc.y + height > bottom) doc.addPage();
    const top = doc.y;
    let x = MARGIN;
    if (bold) doc.rect(MARGIN, top, totalWidth, height).fill("#f4f4f4");
    doc.fillColor("#111").font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(9);
    cells.forEach((cell, i) => {
      doc.rect(x, top, columns[i].width, height).strokeColor("#dddddd").stroke();
      doc.fillColor("#111").text(cell, x + padding, top + padding, { width: columns[i].width - padding * 2 });
      x += columns[i].width;
    });
    doc.x = MARGIN;
    doc.y = top + height;
  };

  drawRow(columns.map((c) => c.header), true);
  if (rows.length === 0) drawRow([emptyText, ...columns.slice(1).map(() => "")], false);
  rows.forEach((row) => drawRow(row, false));
  doc.moveDown(0.5);
}

// Rodapé de todas as páginas: "Página X de N", na sequência do relatório.
export function numberPages(doc: PDFKit.PDFDocument) {
  const { start, count } = doc.bufferedPageRange();
  for (let i = start; i < start + count; i++) {
    doc.switchToPage(i);
    // Sem margem de baixo enquanto escreve no rodapé — senão o pdfkit cria outra página.
    const bottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    doc
      .font("Helvetica")
      .fontSize(8)
      .fillColor("#777")
      .text(`Página ${i - start + 1} de ${count}`, MARGIN, doc.page.height - MARGIN / 2 - 6, { width: doc.page.width - MARGIN * 2, align: "center", lineBreak: false });
    doc.page.margins.bottom = bottom;
  }
}

function heading(doc: PDFKit.PDFDocument, text: string) {
  if (doc.y > doc.page.height - MARGIN - 60) doc.addPage();
  doc.moveDown(0.8).font("Helvetica-Bold").fontSize(13).fillColor("#111").text(text, MARGIN);
  doc.moveDown(0.3);
}

function loadReportOrder(orderId: string) {
  return prisma.serviceOrder.findUniqueOrThrow({
    where: { id: orderId },
    include: {
      vehicle: {
        include: {
          owner: {
            select: {
              name: true,
              email: true,
              phone: true,
              client: { select: { name: true, phone: true, whatsapp: true, email: true, cpfCnpj: true } },
            },
          },
        },
      },
      parts: { orderBy: { createdAt: "asc" }, include: { responsible: { select: { name: true } } } },
      approvals: { orderBy: { createdAt: "asc" }, include: { partUsages: { include: { inventoryPart: { select: { name: true } } } } } },
      assignees: { orderBy: { createdAt: "asc" }, include: { user: { select: { name: true } } } },
      timelineEvents: {
        where: { note: { not: null } },
        orderBy: { occurredAt: "asc" },
        include: { author: { select: { name: true } } },
      },
    },
  });
}

function formatDateTime(date: Date) {
  return date.toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", dateStyle: "short", timeStyle: "short" });
}

export type ReportOrder = Awaited<ReturnType<typeof loadReportOrder>>;

type ValueSource = { status: string; laborValue: number | null; partsValue: number | null; estimatedValue: number | null };

/**
 * Valores do PDF: problema recusado pelo cliente aparece, mas não soma no total; sem nenhum
 * valor lançado, vale o estimado da abertura. Mesma regra do quadro "Valores do projeto"
 * (projectValues em box-frontend/src/lib/order-values.ts).
 */
export function projectValues(order: {
  approvals: ValueSource[];
  estimatedMin: number | null;
  deliveryExtraValue: number | null;
  hasInsurance?: boolean;
  deductibleAmount?: number | null;
}) {
  const counted = order.approvals.filter((a) => a.status !== "REJECTED");
  const laborTotal = counted.reduce((sum, a) => sum + (a.laborValue ?? 0), 0);
  const partsTotal = counted.reduce((sum, a) => sum + (a.partsValue ?? 0), 0);
  const problemsTotal = counted.reduce((sum, a) => sum + (a.estimatedValue ?? 0), 0);
  const estimate = problemsTotal ? 0 : (order.estimatedMin ?? 0);
  const extra = order.deliveryExtraValue ?? 0;
  const gross = (problemsTotal || estimate) + extra;
  // Franquia do seguro: sai do total — o valor final é o que o cliente paga.
  const deductible = order.hasInsurance ? Math.min(gross, Math.max(0, order.deductibleAmount ?? 0)) : 0;
  return { laborTotal, partsTotal, problemsTotal, estimate, extra, gross, deductible, total: gross - deductible };
}

export async function buildServiceOrderReportPdf(orderId: string): Promise<Buffer> {
  return renderServiceOrderReportPdf(await loadReportOrder(orderId));
}

export function renderServiceOrderReportPdf(order: ReportOrder): Promise<Buffer> {
  // bufferPages: as páginas ficam em memória até o fim, para numerar "Página X de N".
  const doc = new PDFDocument({ size: "A4", margin: MARGIN, bufferPages: true });
  const chunks: Buffer[] = [];
  doc.on("data", (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });

  const width = doc.page.width - MARGIN * 2;
  const vehicle = [order.vehicle.brand, order.vehicle.model, order.vehicle.year].filter(Boolean).join(" ");

  if (fs.existsSync(LOGO_PATH)) {
    doc.image(LOGO_PATH, MARGIN, MARGIN, { height: 36 });
    doc.y = MARGIN + 46;
  }
  doc.font("Helvetica-Bold").fontSize(20).fillColor("#111").text("Relatório do serviço", MARGIN);
  doc
    .font("Helvetica")
    .fontSize(9)
    .fillColor("#555")
    .text(`Gerado em ${new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" })} · Etapa atual: ${STATUS_LABELS[order.status as keyof typeof STATUS_LABELS] ?? order.status}`);
  doc.moveDown(0.8);

  // Dados do cliente lidos na hora (o PDF sempre sai com o cadastro atual).
  const owner = order.vehicle.owner;
  const ownerEmail = owner?.client?.email ?? owner?.email ?? null;
  const clientRows: [string, string][] = [
    ["Cliente", owner?.client?.name ?? owner?.name ?? "Não informado"],
    ["Telefone", owner?.client?.phone ?? owner?.phone ?? ""],
    ["WhatsApp", owner?.client?.whatsapp ?? ""],
    ["E-mail", ownerEmail && !ownerEmail.endsWith(`@${PLACEHOLDER_EMAIL_DOMAIN}`) ? ownerEmail : ""],
    ["CPF/CNPJ", owner?.client?.cpfCnpj ?? ""],
  ];
  const summary: [string, string][] = [
    ["Ordem", order.code],
    ...clientRows.filter(([label, value]) => label === "Cliente" || value.trim() !== ""),
    ["Veículo", vehicle],
    ["Placa", order.vehicle.plate ?? "Não informada"],
    ["Quilometragem", `${order.vehicle.mileage.toLocaleString("pt-BR")} km`],
    ["Funcionários", order.assignees.map((a) => a.user.name).join(", ") || "—"],
  ];
  drawTable(
    doc,
    [
      { header: "Dado", width: 130 },
      { header: "Valor", width: width - 130 },
    ],
    summary.map(([label, value]) => [label, value]),
    ""
  );

  heading(doc, "Problemas identificados");
  drawTable(
    doc,
    [
      { header: "Sistema", width: 120 },
      { header: "Status", width: 105 },
      { header: "Observação", width: width - 120 - 105 - 120 },
      { header: "Responsável", width: 120 },
    ],
    order.parts.map((part) => [part.name, PART_STATUS_LABELS[part.status] ?? part.status, part.note ?? "—", part.responsible?.name ?? "—"]),
    "Nenhum problema registrado."
  );

  heading(doc, "Serviços realizados");
  const completed = order.parts.filter((part) => part.status === "DONE");
  doc.font("Helvetica").fontSize(10).fillColor("#111");
  if (completed.length === 0) doc.text("Nenhum problema concluído registrado.", MARGIN);
  completed.forEach((part) => {
    const by = part.responsible?.name ? ` (concluído por ${part.responsible.name})` : "";
    doc.text(`• ${part.name} - ${part.note ?? "Serviço concluído"}${by}`, MARGIN, undefined, { width });
  });

  heading(doc, "Valores do serviço");
  drawTable(
    doc,
    [
      { header: "Problema / serviço", width: 135 },
      { header: "Status", width: 75 },
      { header: "Peças usadas", width: width - 135 - 75 - 210 },
      { header: "Mão de obra", width: 70 },
      { header: "Valor peças", width: 70 },
      { header: "Total", width: 70 },
    ],
    order.approvals.map((approval) => {
      const part = approval.partId ? order.parts.find((p) => p.id === approval.partId) : undefined;
      const status =
        approval.status === "REJECTED"
          ? "Recusado (não soma)"
          : part
            ? (PART_STATUS_LABELS[part.status] ?? part.status)
            : approval.status === "APPROVED"
              ? "Aprovado"
              : "Pendente";
      const parts = approval.partUsages.length
        ? approval.partUsages.map((usage) => `${usage.quantity}x ${usage.inventoryPart.name}`).join(", ")
        : "Sem peça vinculada";
      return [
        approval.description,
        status,
        parts,
        currency(approval.laborValue ?? 0),
        currency(approval.partsValue ?? 0),
        currency(approval.estimatedValue ?? 0),
      ];
    }),
    "Nenhum valor de serviço registrado."
  );

  const values = projectValues(order);
  doc.font("Helvetica").fontSize(9).fillColor("#555");
  if (order.approvals.length) {
    doc.text(`Mão de obra: ${currency(values.laborTotal)} · Peças: ${currency(values.partsTotal)}`, MARGIN, undefined, { width, align: "right" });
  }
  if (values.estimate) doc.text(`Valor estimado na abertura: ${currency(values.estimate)}`, MARGIN, undefined, { width, align: "right" });
  if (values.extra) doc.text(`Valor extra na entrega: ${currency(values.extra)}`, MARGIN, undefined, { width, align: "right" });
  if (values.deductible) {
    doc.text(`Valor total do projeto: ${currency(values.gross)}`, MARGIN, undefined, { width, align: "right" });
    doc.text(`Franquia do seguro (desconto): - ${currency(values.deductible)}`, MARGIN, undefined, { width, align: "right" });
  }
  doc.moveDown(0.5).font("Helvetica-Bold").fontSize(14).fillColor("#111").text(`Valor final: ${currency(values.total)}`, MARGIN, undefined, { width, align: "right" });

  // "Confirmar retirada": quando o veículo saiu da empresa, quem confirmou e a descrição.
  if (order.pickedUpAt) {
    heading(doc, "Retirada do veículo");
    const meta = [`Retirado em ${formatDateTime(order.pickedUpAt)}`, order.pickupConfirmedByName ? `confirmado por ${order.pickupConfirmedByName}` : null]
      .filter(Boolean)
      .join(" · ");
    doc.font("Helvetica-Bold").fontSize(10).fillColor("#111").text(meta, MARGIN, undefined, { width });
    if (order.pickupDescription) doc.font("Helvetica").fontSize(10).fillColor("#111").text(order.pickupDescription, MARGIN, undefined, { width });
    doc.moveDown(0.4);
  }

  // Observações digitadas ao avançar etapa / finalizar a entrega, com a data em que foram
  // registradas. Projeto entregue antes de existir a timeline com observação: usa a
  // descrição da entrega com a data de conclusão.
  const notes = order.timelineEvents.map((event) => ({
    date: event.occurredAt,
    title: event.title,
    author: event.author?.name ?? null,
    text: event.note!,
  }));
  if (notes.length === 0 && order.deliveryDescription) {
    notes.push({ date: order.completedAt ?? order.updatedAt, title: "Entrega do veículo", author: null, text: order.deliveryDescription });
  }
  if (notes.length) {
    heading(doc, "Observações");
    notes.forEach((note) => {
      const meta = [formatDateTime(note.date), note.title, note.author].filter(Boolean).join(" · ");
      doc.font("Helvetica-Bold").fontSize(9).fillColor("#555").text(meta, MARGIN, undefined, { width });
      doc.font("Helvetica").fontSize(10).fillColor("#111").text(note.text, MARGIN, undefined, { width });
      doc.moveDown(0.4);
    });
  }

  numberPages(doc);
  doc.end();
  return done;
}

export const FINISHED_PDF_LABEL = "PDF de finalização do serviço";

async function writeReportPdf(orderId: string) {
  const order = await prisma.serviceOrder.findUniqueOrThrow({ where: { id: orderId }, select: { code: true } });
  const buffer = await buildServiceOrderReportPdf(orderId);
  const filename = `${order.code}-servico-${Date.now()}.pdf`;
  const filePath = path.join(UPLOADS_DIR, filename);
  await fs.promises.writeFile(filePath, buffer);
  return persistLocalFile(filePath, filename, "application/pdf");
}

/** Gera o PDF, salva (Cloudinary ou /uploads) e registra como mídia DOCUMENT da OS. */
export async function saveServiceOrderReportPdf(orderId: string) {
  const url = await writeReportPdf(orderId);
  return prisma.media.create({
    data: { serviceOrderId: orderId, url, type: "DOCUMENT", label: FINISHED_PDF_LABEL },
  });
}

/**
 * Refaz o PDF de finalização deste projeto (ex.: depois de confirmar a retirada): o registro
 * mais recente passa a apontar para o arquivo novo; sem PDF salvo, cria um. Devolve a URL.
 */
export async function refreshFinishedReportPdf(orderId: string) {
  const existing = await prisma.media.findFirst({
    where: { serviceOrderId: orderId, type: "DOCUMENT", label: FINISHED_PDF_LABEL },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
  if (!existing) return (await saveServiceOrderReportPdf(orderId)).url;
  const url = await writeReportPdf(orderId);
  await prisma.media.update({ where: { id: existing.id }, data: { url } });
  return url;
}

/**
 * Dados do cliente mudaram: refaz o PDF de finalização já salvo dos projetos dele (o mesmo
 * registro de mídia passa a apontar para o arquivo novo). Projetos sem PDF salvo não mudam —
 * o PDF gerado pelo botão do projeto já sai sempre com os dados atuais.
 */
export async function refreshFinishedReportPdfsForOwner(ownerId: string) {
  const media = await prisma.media.findMany({
    where: { type: "DOCUMENT", label: FINISHED_PDF_LABEL, serviceOrder: { vehicle: { ownerId } } },
    select: { id: true, serviceOrderId: true },
    orderBy: { createdAt: "desc" },
  });
  // Um por projeto (o mais recente).
  const seen = new Set<string>();
  for (const m of media) {
    if (!m.serviceOrderId || seen.has(m.serviceOrderId)) continue;
    seen.add(m.serviceOrderId);
    try {
      const url = await writeReportPdf(m.serviceOrderId);
      await prisma.media.update({ where: { id: m.id }, data: { url } });
    } catch (err) {
      console.error("Falha ao atualizar o PDF de finalização", m.serviceOrderId, err);
    }
  }
}
