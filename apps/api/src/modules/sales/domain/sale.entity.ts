import {
  SaleStatus,
  SaleReturnStatus,
  SalePaymentMethod,
  SaleDto,
  SaleLineDto,
  SaleLotAllocationDto,
} from '@farmacia/contracts';
import { centsToNumber, divideHalfUp, toHundredths } from './sale-money';
import { SaleAlreadyCancelledException, SaleValidationException } from './sale.exceptions';
import { saleBaseUnits } from './sale-base-units';

export interface SaleLotAllocationProps {
  id: string;
  saleId: string;
  saleLineId: string;
  lotId: string;
  quantityBaseUnits: number;
  lotNumber?: string | null;
  expirationDate?: string | null;
  createdAt?: Date;
}

export class SaleLotAllocation {
  private constructor(private readonly props: SaleLotAllocationProps) {}

  public static create(props: {
    id?: string;
    saleId: string;
    saleLineId: string;
    lotId: string;
    quantityBaseUnits: number;
    lotNumber?: string | null;
    expirationDate?: string | null;
    createdAt?: Date;
  }): SaleLotAllocation {
    if (props.quantityBaseUnits <= 0) {
      throw new SaleValidationException(
        'La cantidad de unidades base asignadas del lote debe ser mayor a cero',
      );
    }
    return new SaleLotAllocation({
      id: props.id ?? crypto.randomUUID(),
      saleId: props.saleId,
      saleLineId: props.saleLineId,
      lotId: props.lotId,
      quantityBaseUnits: props.quantityBaseUnits,
      lotNumber: props.lotNumber,
      expirationDate: props.expirationDate,
      createdAt: props.createdAt ?? new Date(),
    });
  }

  public get id(): string {
    return this.props.id;
  }
  public get saleId(): string {
    return this.props.saleId;
  }
  public get saleLineId(): string {
    return this.props.saleLineId;
  }
  public get lotId(): string {
    return this.props.lotId;
  }
  public get quantityBaseUnits(): number {
    return this.props.quantityBaseUnits;
  }
  public get lotNumber(): string | null | undefined {
    return this.props.lotNumber;
  }
  public get expirationDate(): string | null | undefined {
    return this.props.expirationDate;
  }

  public toDto(): SaleLotAllocationDto {
    return {
      id: this.props.id,
      lotId: this.props.lotId,
      lotNumber: this.props.lotNumber,
      expirationDate: this.props.expirationDate,
      quantityBaseUnits: this.props.quantityBaseUnits,
    };
  }
}

export interface SaleLineProps {
  id: string;
  saleId: string;
  productId: string;
  productCode?: string;
  productName?: string;
  presentationId?: string | null;
  presentationName?: string | null;
  presentationFactorHistorical: number;
  quantityCommercial: number;
  quantityBaseUnits: number;
  unitPrice: number;
  discount: number;
  subtotal: number;
  taxRate: number;
  taxAmount: number;
  /** F6: impuesto nacional al consumo y lo que aplicó el motor tributario */
  incRate?: number;
  incAmount?: number;
  taxSnapshot?: unknown;
  total: number;
  /** Costo por unidad base al confirmar la venta (decimal en texto); null en ventas antiguas */
  unitCostBase?: string | null;
  /** Costo exacto retirado del inventario valorizado (ADR-005); null en ventas anteriores a F2 */
  costValue?: string | null;
  lotAllocations?: SaleLotAllocation[];
  createdAt?: Date;
}

export class SaleLine {
  private constructor(private readonly props: SaleLineProps) {}

  public static create(payload: {
    id?: string;
    saleId: string;
    productId: string;
    productCode?: string;
    productName?: string;
    presentationId?: string | null;
    presentationName?: string | null;
    presentationFactorHistorical?: number;
    quantityCommercial: number;
    unitPrice: number;
    discount?: number;
    taxRate?: number;
    incRate?: number;
    taxSnapshot?: unknown;
    unitCostBase?: string | null;
    costValue?: string | null;
    lotAllocations?: SaleLotAllocation[];
    createdAt?: Date;
  }): SaleLine {
    if (payload.quantityCommercial <= 0) {
      throw new SaleValidationException('La cantidad vendida debe ser mayor a cero');
    }
    if (payload.unitPrice < 0) {
      throw new SaleValidationException('El precio unitario no puede ser negativo');
    }

    const factor = payload.presentationFactorHistorical ?? 1;
    const quantityBaseUnits = saleBaseUnits(payload.quantityCommercial, factor);

    // Importes en centavos exactos; IVA en puntos básicos (tarifa con dos decimales)
    const quantityHundredths = toHundredths(payload.quantityCommercial, 'La cantidad vendida');
    const unitPriceCents = toHundredths(payload.unitPrice, 'El precio unitario');
    const discountCents = toHundredths(payload.discount ?? 0, 'El descuento');
    const taxRateBasisPoints = toHundredths(payload.taxRate ?? 0, 'La tarifa de IVA');
    const incRateBasisPoints = toHundredths(payload.incRate ?? 0, 'La tarifa de INC');

    const grossCents = divideHalfUp(quantityHundredths * unitPriceCents, 100n);
    if (discountCents < 0n) {
      throw new SaleValidationException('El descuento no puede ser negativo.');
    }
    if (discountCents > grossCents) {
      throw new SaleValidationException(
        `El descuento (${centsToNumber(discountCents)}) supera el valor de la línea (${centsToNumber(grossCents)}).`,
      );
    }
    const subtotalCents = grossCents - discountCents;
    const taxCents = divideHalfUp(subtotalCents * taxRateBasisPoints, 10000n);
    const incCents = divideHalfUp(subtotalCents * incRateBasisPoints, 10000n);

    const discount = centsToNumber(discountCents);
    const subtotal = centsToNumber(subtotalCents);
    const taxRate = payload.taxRate ?? 0;
    const taxAmount = centsToNumber(taxCents);
    const total = centsToNumber(subtotalCents + taxCents + incCents);

    return new SaleLine({
      id: payload.id ?? crypto.randomUUID(),
      saleId: payload.saleId,
      productId: payload.productId,
      productCode: payload.productCode,
      productName: payload.productName,
      presentationId: payload.presentationId ?? null,
      presentationName: payload.presentationName ?? null,
      presentationFactorHistorical: factor,
      quantityCommercial: payload.quantityCommercial,
      quantityBaseUnits,
      unitPrice: payload.unitPrice,
      discount,
      subtotal,
      taxRate,
      taxAmount,
      incRate: payload.incRate ?? 0,
      incAmount: centsToNumber(incCents),
      taxSnapshot: payload.taxSnapshot ?? null,
      total,
      unitCostBase: payload.unitCostBase ?? null,
      costValue: payload.costValue ?? null,
      lotAllocations: payload.lotAllocations ?? [],
      createdAt: payload.createdAt ?? new Date(),
    });
  }

  public static reconstitute(props: SaleLineProps): SaleLine {
    return new SaleLine(props);
  }

  public get id(): string {
    return this.props.id;
  }
  public get saleId(): string {
    return this.props.saleId;
  }
  public get productId(): string {
    return this.props.productId;
  }
  public get productCode(): string | undefined {
    return this.props.productCode;
  }
  public get productName(): string | undefined {
    return this.props.productName;
  }
  public get presentationId(): string | null | undefined {
    return this.props.presentationId;
  }
  public get presentationName(): string | null | undefined {
    return this.props.presentationName;
  }
  public get presentationFactorHistorical(): number {
    return this.props.presentationFactorHistorical;
  }
  public get quantityCommercial(): number {
    return this.props.quantityCommercial;
  }
  public get quantityBaseUnits(): number {
    return this.props.quantityBaseUnits;
  }
  public get unitPrice(): number {
    return this.props.unitPrice;
  }
  public get discount(): number {
    return this.props.discount;
  }

  public get unitCostBase(): string | null {
    return this.props.unitCostBase ?? null;
  }

  public get costValue(): string | null {
    return this.props.costValue ?? null;
  }
  public get subtotal(): number {
    return this.props.subtotal;
  }
  public get taxRate(): number {
    return this.props.taxRate;
  }
  public get taxAmount(): number {
    return this.props.taxAmount;
  }
  public get incRate(): number {
    return this.props.incRate ?? 0;
  }
  public get incAmount(): number {
    return this.props.incAmount ?? 0;
  }
  public get taxSnapshot(): unknown {
    return this.props.taxSnapshot ?? null;
  }
  public get total(): number {
    return this.props.total;
  }
  public get lotAllocations(): SaleLotAllocation[] {
    return this.props.lotAllocations ?? [];
  }

  public setLotAllocations(allocations: SaleLotAllocation[]): void {
    this.props.lotAllocations = allocations;
  }

  public toDto(): SaleLineDto {
    return {
      id: this.props.id,
      productId: this.props.productId,
      productCode: this.props.productCode,
      productName: this.props.productName,
      presentationId: this.props.presentationId,
      presentationName: this.props.presentationName,
      presentationFactorHistorical: this.props.presentationFactorHistorical,
      quantityCommercial: this.props.quantityCommercial,
      quantityBaseUnits: this.props.quantityBaseUnits,
      unitPrice: this.props.unitPrice,
      discount: this.props.discount,
      subtotal: this.props.subtotal,
      taxRate: this.props.taxRate,
      taxAmount: this.props.taxAmount,
      incRate: this.props.incRate ?? 0,
      incAmount: this.props.incAmount ?? 0,
      total: this.props.total,
      lotAllocations: this.props.lotAllocations?.map((a) => a.toDto()),
    };
  }
}

export interface SaleProperties {
  id: string;
  invoiceNumber: string;
  customerId: string;
  customerName?: string;
  customerDocument?: string;
  status: SaleStatus;
  paymentMethod: SalePaymentMethod;
  bankAccountId?: string | null;
  subtotal: number;
  taxTotal: number;
  incTotal?: number;
  discountTotal: number;
  total: number;
  amountPaid: number;
  changeGiven: number;
  /** Cambio de producto: valor de la devolución en efectivo descontado de esta venta */
  exchangeCredit?: number;
  exchangeCreditNoteNumber?: string | null;
  returnStatus?: SaleReturnStatus;
  confirmedCreditNotesCount?: number;
  returnedTotal?: number;
  notes?: string | null;
  createdById: string;
  createdByUsername?: string;
  lines: SaleLine[];
  createdAt: Date;
  updatedAt: Date;
}

export class Sale {
  private constructor(private readonly props: SaleProperties) {}

  public static create(payload: {
    id?: string;
    invoiceNumber: string;
    customerId: string;
    customerName?: string;
    customerDocument?: string;
    paymentMethod: SalePaymentMethod;
    bankAccountId?: string | null;
    lines: SaleLine[];
    amountPaid?: number;
    /** Cambio de producto: devolución en efectivo que el cliente no recibe y se descuenta aquí */
    exchangeCredit?: number;
    exchangeCreditNoteNumber?: string | null;
    notes?: string | null;
    createdById: string;
    createdByUsername?: string;
  }): Sale {
    if (!payload.lines || payload.lines.length === 0) {
      throw new SaleValidationException('Una venta debe contener al menos un producto');
    }

    const sumCents = (pick: (l: SaleLine) => number, label: string) =>
      payload.lines.reduce((acc, l) => acc + toHundredths(pick(l), label), 0n);
    const subtotalCents = sumCents((l) => l.subtotal, 'Subtotal de línea');
    const taxTotalCents = sumCents((l) => l.taxAmount, 'IVA de línea');
    const incTotalCents = sumCents((l) => l.incAmount, 'INC de línea');
    const discountTotalCents = sumCents((l) => l.discount, 'Descuento de línea');
    const totalCents = sumCents((l) => l.total, 'Total de línea');

    const exchangeCreditCents =
      payload.exchangeCredit !== undefined
        ? toHundredths(payload.exchangeCredit, 'El saldo de la devolución')
        : 0n;
    if (exchangeCreditCents < 0n) {
      throw new SaleValidationException('El saldo de la devolución no puede ser negativo');
    }
    if (exchangeCreditCents > 0n && payload.paymentMethod !== 'EFECTIVO') {
      throw new SaleValidationException(
        'El saldo de una devolución solo se descuenta de una venta en efectivo',
      );
    }
    // Lo que el cliente debe entregar: el total menos el saldo de la devolución
    const amountDueCents = totalCents > exchangeCreditCents ? totalCents - exchangeCreditCents : 0n;

    const amountPaidCents =
      payload.amountPaid !== undefined
        ? toHundredths(payload.amountPaid, 'El monto recibido')
        : amountDueCents;
    if (payload.paymentMethod === 'EFECTIVO' && amountPaidCents < amountDueCents) {
      throw new SaleValidationException(
        exchangeCreditCents > 0n
          ? `El monto recibido ($${centsToNumber(amountPaidCents)}) no cubre la diferencia a pagar ($${centsToNumber(amountDueCents)})`
          : `El monto recibido ($${centsToNumber(amountPaidCents)}) no cubre el valor total de la venta ($${centsToNumber(totalCents)})`,
      );
    }
    // Si la devolución vale más que la venta nueva, el sobrante se entrega como vuelto
    const coveredCents = amountPaidCents + exchangeCreditCents;
    const changeCents =
      payload.paymentMethod === 'EFECTIVO' && coveredCents > totalCents
        ? coveredCents - totalCents
        : 0n;

    const subtotal = centsToNumber(subtotalCents);
    const taxTotal = centsToNumber(taxTotalCents);
    const incTotal = centsToNumber(incTotalCents);
    const discountTotal = centsToNumber(discountTotalCents);
    const total = centsToNumber(totalCents);
    const amountPaid = centsToNumber(amountPaidCents);
    const changeGiven = centsToNumber(changeCents);
    const exchangeCredit = centsToNumber(exchangeCreditCents);

    const now = new Date();
    return new Sale({
      id: payload.id ?? crypto.randomUUID(),
      invoiceNumber: payload.invoiceNumber.trim().toUpperCase(),
      customerId: payload.customerId,
      customerName: payload.customerName,
      customerDocument: payload.customerDocument,
      status: 'COMPLETED',
      paymentMethod: payload.paymentMethod,
      bankAccountId: payload.bankAccountId ?? null,
      subtotal,
      taxTotal,
      incTotal,
      discountTotal,
      total,
      amountPaid,
      changeGiven,
      exchangeCredit,
      exchangeCreditNoteNumber: payload.exchangeCreditNoteNumber ?? null,
      notes: payload.notes?.trim() || null,
      createdById: payload.createdById,
      createdByUsername: payload.createdByUsername,
      lines: payload.lines,
      createdAt: now,
      updatedAt: now,
    });
  }

  public static reconstitute(props: SaleProperties): Sale {
    return new Sale(props);
  }

  public get id(): string {
    return this.props.id;
  }
  public get invoiceNumber(): string {
    return this.props.invoiceNumber;
  }
  public get customerId(): string {
    return this.props.customerId;
  }
  public get customerName(): string | undefined {
    return this.props.customerName;
  }
  public get customerDocument(): string | undefined {
    return this.props.customerDocument;
  }
  public get status(): SaleStatus {
    return this.props.status;
  }
  public get paymentMethod(): SalePaymentMethod {
    return this.props.paymentMethod;
  }
  public get bankAccountId(): string | null | undefined {
    return this.props.bankAccountId;
  }
  public get subtotal(): number {
    return this.props.subtotal;
  }
  public get taxTotal(): number {
    return this.props.taxTotal;
  }
  public get incTotal(): number {
    return this.props.incTotal ?? 0;
  }
  public get discountTotal(): number {
    return this.props.discountTotal;
  }
  public get total(): number {
    return this.props.total;
  }
  public get amountPaid(): number {
    return this.props.amountPaid;
  }
  public get changeGiven(): number {
    return this.props.changeGiven;
  }
  public get exchangeCredit(): number {
    return this.props.exchangeCredit ?? 0;
  }
  public get notes(): string | null | undefined {
    return this.props.notes;
  }
  public get createdById(): string {
    return this.props.createdById;
  }
  public get createdByUsername(): string | undefined {
    return this.props.createdByUsername;
  }
  public get lines(): SaleLine[] {
    return this.props.lines;
  }
  public get createdAt(): Date {
    return this.props.createdAt;
  }
  public get updatedAt(): Date {
    return this.props.updatedAt;
  }

  public cancel(): void {
    if (this.props.status === 'CANCELLED') {
      throw new SaleAlreadyCancelledException(this.props.invoiceNumber);
    }
    this.props.status = 'CANCELLED';
    this.props.updatedAt = new Date();
  }

  public toDto(): SaleDto {
    return {
      id: this.props.id,
      invoiceNumber: this.props.invoiceNumber,
      customerId: this.props.customerId,
      customerName: this.props.customerName,
      customerDocument: this.props.customerDocument,
      status: this.props.status,
      paymentMethod: this.props.paymentMethod,
      bankAccountId: this.props.bankAccountId,
      subtotal: this.props.subtotal,
      taxTotal: this.props.taxTotal,
      incTotal: this.props.incTotal ?? 0,
      discountTotal: this.props.discountTotal,
      total: this.props.total,
      amountPaid: this.props.amountPaid,
      changeGiven: this.props.changeGiven,
      exchangeCredit: this.props.exchangeCredit ?? 0,
      exchangeCreditNoteNumber: this.props.exchangeCreditNoteNumber ?? null,
      returnStatus: this.props.returnStatus ?? 'NONE',
      confirmedCreditNotesCount: this.props.confirmedCreditNotesCount ?? 0,
      returnedTotal: this.props.returnedTotal ?? 0,
      notes: this.props.notes,
      createdById: this.props.createdById,
      createdByUsername: this.props.createdByUsername,
      lines: this.props.lines.map((l) => l.toDto()),
      createdAt: this.props.createdAt.toISOString(),
    };
  }
}
