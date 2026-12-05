import { businessDayStart, businessDayEnd } from '../../../common/utils/business-date';
import { Injectable, Optional } from '@nestjs/common';
import { prisma, PrismaClient, Prisma } from '@farmacia/database';
import { ISaleRepository } from '../domain/sale.repository';
import { Sale, SaleLine, SaleLotAllocation } from '../domain/sale.entity';
import {
  SaleQueryFilters,
  SalePaymentMethod,
  SaleReturnStatus,
  SaleStatus,
} from '@farmacia/contracts';

const SALE_INCLUDE = {
  customer: true,
  createdByUser: true,
  lines: {
    include: {
      product: true,
      presentation: true,
      lotAllocations: { include: { lot: true } },
    },
  },
  exchangeFor: { select: { creditNoteNumber: true } },
  creditNotes: {
    where: { status: 'CONFIRMADA' },
    select: {
      id: true,
      total: true,
      lines: {
        select: { quantityBaseUnits: true },
      },
    },
  },
} satisfies Prisma.SaleInclude;

type SaleRecord = Prisma.SaleGetPayload<{ include: typeof SALE_INCLUDE }>;

@Injectable()
export class PrismaSaleRepository implements ISaleRepository {
  private readonly client: PrismaClient;

  constructor(@Optional() customClient?: PrismaClient) {
    this.client = customClient ?? prisma;
  }

  private db(tx?: unknown): Prisma.TransactionClient | PrismaClient {
    return (tx as Prisma.TransactionClient | undefined) ?? this.client;
  }

  async save(sale: Sale, tx?: unknown): Promise<void> {
    const db = this.db(tx);

    const existing = await db.sale.findUnique({
      where: { id: sale.id },
      select: { id: true },
    });

    if (existing) {
      // Actualizar estado (ej. al anular)
      await db.sale.update({
        where: { id: sale.id },
        data: {
          status: sale.status,
          updatedAt: sale.updatedAt,
        },
      });
      return;
    }

    // Creación de venta completa
    await db.sale.create({
      data: {
        id: sale.id,
        invoiceNumber: sale.invoiceNumber,
        customerId: sale.customerId,
        status: sale.status,
        paymentMethod: sale.paymentMethod,
        bankAccountId: sale.bankAccountId,
        subtotal: new Prisma.Decimal(sale.subtotal),
        taxTotal: new Prisma.Decimal(sale.taxTotal),
        incTotal: new Prisma.Decimal(sale.incTotal),
        discountTotal: new Prisma.Decimal(sale.discountTotal),
        total: new Prisma.Decimal(sale.total),
        amountPaid: new Prisma.Decimal(sale.amountPaid),
        changeGiven: new Prisma.Decimal(sale.changeGiven),
        exchangeCredit: new Prisma.Decimal(sale.exchangeCredit),
        notes: sale.notes,
        createdById: sale.createdById,
        createdAt: sale.createdAt,
        updatedAt: sale.updatedAt,
        lines: {
          create: sale.lines.map((l) => ({
            id: l.id,
            productId: l.productId,
            presentationId: l.presentationId || null,
            presentationFactorHistorical: l.presentationFactorHistorical,
            quantityCommercial: new Prisma.Decimal(l.quantityCommercial),
            quantityBaseUnits: l.quantityBaseUnits,
            unitPrice: new Prisma.Decimal(l.unitPrice),
            discount: new Prisma.Decimal(l.discount),
            subtotal: new Prisma.Decimal(l.subtotal),
            taxRate: new Prisma.Decimal(l.taxRate),
            taxAmount: new Prisma.Decimal(l.taxAmount),
            incRate: new Prisma.Decimal(l.incRate),
            incAmount: new Prisma.Decimal(l.incAmount),
            ...(l.taxSnapshot ? { taxSnapshot: l.taxSnapshot as Prisma.InputJsonValue } : {}),
            total: new Prisma.Decimal(l.total),
            unitCostBase: l.unitCostBase !== null ? new Prisma.Decimal(l.unitCostBase) : null,
            costValue: l.costValue !== null ? new Prisma.Decimal(l.costValue) : null,
            createdAt: l.lotAllocations[0]?.lotNumber ? new Date() : undefined,
          })),
        },
      },
    });

    // Guardar las asignaciones de lotes asociadas
    for (const line of sale.lines) {
      if (line.lotAllocations && line.lotAllocations.length > 0) {
        for (const alloc of line.lotAllocations) {
          await db.saleLotAllocation.create({
            data: {
              id: alloc.id,
              saleId: sale.id,
              saleLineId: line.id,
              lotId: alloc.lotId,
              quantityBaseUnits: alloc.quantityBaseUnits,
            },
          });
        }
      }
    }
  }

  async findById(id: string, tx?: unknown): Promise<Sale | null> {
    const db = this.db(tx);
    const raw = await db.sale.findUnique({
      where: { id },
      include: SALE_INCLUDE,
    });
    if (!raw) return null;
    return this.mapToDomain(raw);
  }

  async findByInvoiceNumber(invoiceNumber: string, tx?: unknown): Promise<Sale | null> {
    const db = this.db(tx);
    const raw = await db.sale.findUnique({
      where: { invoiceNumber: invoiceNumber.trim().toUpperCase() },
      include: SALE_INCLUDE,
    });
    if (!raw) return null;
    return this.mapToDomain(raw);
  }

  async findAll(filters: SaleQueryFilters): Promise<{ items: Sale[]; total: number }> {
    const page = Math.max(1, filters.page ?? 1);
    const limit = Math.min(100, Math.max(1, filters.limit ?? 20));
    const skip = (page - 1) * limit;

    const conditions: Prisma.SaleWhereInput[] = [];

    if (filters.search && filters.search.trim()) {
      const term = filters.search.trim();
      conditions.push({
        OR: [
          { invoiceNumber: { contains: term, mode: 'insensitive' } },
          { customer: { name: { contains: term, mode: 'insensitive' } } },
          { customer: { documentNumber: { contains: term, mode: 'insensitive' } } },
        ],
      });
    }

    if (filters.invoiceNumber && filters.invoiceNumber.trim()) {
      conditions.push({
        invoiceNumber: { contains: filters.invoiceNumber.trim(), mode: 'insensitive' },
      });
    }
    if (filters.customerId) {
      conditions.push({ customerId: filters.customerId });
    }
    if (filters.status) {
      conditions.push({ status: filters.status });
    }
    if (filters.fromDate || filters.toDate) {
      const dateFilter: Prisma.DateTimeFilter = {};
      if (filters.fromDate) {
        dateFilter.gte = businessDayStart(filters.fromDate);
      }
      if (filters.toDate) {
        dateFilter.lte = businessDayEnd(filters.toDate);
      }
      conditions.push({ createdAt: dateFilter });
    }

    const where: Prisma.SaleWhereInput = conditions.length > 0 ? { AND: conditions } : {};

    const [rawItems, total] = await Promise.all([
      this.client.sale.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: SALE_INCLUDE,
      }),
      this.client.sale.count({ where }),
    ]);

    return {
      items: rawItems.map((r) => this.mapToDomain(r)),
      total,
    };
  }

  async generateNextInvoiceNumber(tx?: unknown): Promise<string> {
    const db = this.db(tx);
    const count = await db.sale.count();
    const nextNumber = count + 1;
    return `FAC-${String(nextNumber).padStart(6, '0')}`;
  }

  private mapToDomain(raw: SaleRecord): Sale {
    const lines = raw.lines.map((l) => {
      const lotAllocations = l.lotAllocations.map((a) =>
        SaleLotAllocation.create({
          id: a.id,
          saleId: a.saleId,
          saleLineId: a.saleLineId,
          lotId: a.lotId,
          quantityBaseUnits: a.quantityBaseUnits,
          lotNumber: a.lot?.lotNumber,
          expirationDate: a.lot?.expirationDate
            ? new Date(a.lot.expirationDate).toISOString().split('T')[0]
            : null,
          createdAt: a.createdAt,
        }),
      );

      return SaleLine.reconstitute({
        id: l.id,
        saleId: l.saleId,
        productId: l.productId,
        productCode: l.product?.code,
        productName: l.product?.name,
        presentationId: l.presentationId,
        presentationName: l.presentation?.name,
        presentationFactorHistorical: l.presentationFactorHistorical,
        quantityCommercial: Number(l.quantityCommercial),
        quantityBaseUnits: l.quantityBaseUnits,
        unitPrice: Number(l.unitPrice),
        discount: Number(l.discount),
        subtotal: Number(l.subtotal),
        taxRate: Number(l.taxRate),
        taxAmount: Number(l.taxAmount),
        incRate: Number(l.incRate ?? 0),
        incAmount: Number(l.incAmount ?? 0),
        taxSnapshot: l.taxSnapshot ?? null,
        total: Number(l.total),
        unitCostBase: l.unitCostBase !== null ? l.unitCostBase.toFixed(2) : null,
        costValue: l.costValue !== null ? l.costValue.toFixed(2) : null,
        lotAllocations,
        createdAt: l.createdAt,
      });
    });

    const soldBaseUnits = raw.lines.reduce((acc, l) => acc + l.quantityBaseUnits, 0);
    const confirmedCreditNotes = raw.creditNotes ?? [];
    const returnedBaseUnits = confirmedCreditNotes.reduce(
      (acc, cn) =>
        acc + cn.lines.reduce((lineAcc, cnLine) => lineAcc + cnLine.quantityBaseUnits, 0),
      0,
    );
    const returnedTotalDecimal = confirmedCreditNotes.reduce(
      (acc, cn) => acc.add(cn.total),
      new Prisma.Decimal(0),
    );
    let returnStatus: SaleReturnStatus = 'NONE';
    if (returnedBaseUnits > 0) {
      returnStatus = soldBaseUnits > 0 && returnedBaseUnits >= soldBaseUnits ? 'TOTAL' : 'PARTIAL';
    }

    return Sale.reconstitute({
      id: raw.id,
      invoiceNumber: raw.invoiceNumber,
      customerId: raw.customerId,
      customerName: raw.customer?.name,
      customerDocument: raw.customer?.documentNumber,
      status: raw.status as SaleStatus,
      paymentMethod: raw.paymentMethod as SalePaymentMethod,
      bankAccountId: raw.bankAccountId,
      subtotal: Number(raw.subtotal),
      taxTotal: Number(raw.taxTotal),
      incTotal: Number(raw.incTotal ?? 0),
      discountTotal: Number(raw.discountTotal),
      total: Number(raw.total),
      amountPaid: Number(raw.amountPaid),
      changeGiven: Number(raw.changeGiven),
      exchangeCredit: Number(raw.exchangeCredit),
      exchangeCreditNoteNumber: raw.exchangeFor?.creditNoteNumber ?? null,
      returnStatus,
      confirmedCreditNotesCount: confirmedCreditNotes.length,
      returnedTotal: Number(returnedTotalDecimal.toFixed(2)),
      notes: raw.notes,
      createdById: raw.createdById,
      createdByUsername: raw.createdByUser?.username,
      lines,
      createdAt: raw.createdAt,
      updatedAt: raw.updatedAt,
    });
  }
}
