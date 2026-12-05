export type SaleStatus = 'COMPLETED' | 'CANCELLED';

export type SaleReturnStatus = 'NONE' | 'PARTIAL' | 'TOTAL';

export type SalePaymentMethod =
  'EFECTIVO' | 'TRANSFERENCIA' | 'TARJETA_DEBITO' | 'TARJETA_CREDITO' | 'CREDITO';

export interface SaleLotAllocationDto {
  id: string;
  lotId: string;
  lotNumber?: string | null;
  expirationDate?: string | null;
  quantityBaseUnits: number;
}

export interface SaleLineDto {
  id: string;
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
  /** F6: impuesto nacional al consumo de la línea */
  incRate: number;
  incAmount: number;
  total: number;
  lotAllocations?: SaleLotAllocationDto[];
}

export interface SaleDto {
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
  incTotal: number;
  discountTotal: number;
  total: number;
  /** Efectivo que entregó el cliente */
  amountPaid: number;
  changeGiven: number;
  /** Cambio de producto: valor de la devolución descontado de esta venta (0 si no aplica) */
  exchangeCredit?: number;
  /** Nota crédito de la devolución que esta venta reemplaza */
  exchangeCreditNoteNumber?: string | null;
  /** Estado de devoluciones vigentes (notas crédito en estado CONFIRMADA) */
  returnStatus?: SaleReturnStatus;
  /** Cantidad de notas crédito vigentes (CONFIRMADA) asociadas a la venta */
  confirmedCreditNotesCount?: number;
  /** Monto total devuelto en notas crédito vigentes (CONFIRMADA) */
  returnedTotal?: number;
  notes?: string | null;
  createdById: string;
  createdByUsername?: string;
  lines: SaleLineDto[];
  createdAt: string;
}

export interface ConfirmSaleLineItemPayload {
  productId: string;
  presentationId?: string | null;
  quantityCommercial: number;
  serialNumbers?: string[];
  unitPriceOverride?: number;
  discount?: number;
}

export interface ConfirmSalePayload {
  customerId?: string; // Opcional: si se omite, se asigna el cliente predeterminado (Consumidor Final)
  paymentMethod: SalePaymentMethod;
  bankAccountId?: string; // Obligatoria para TRANSFERENCIA.
  // Efectivo que entrega el cliente. En un cambio de producto con devolución en efectivo
  // basta con la diferencia: el valor de la nota crédito se descuenta del total.
  amountPaid?: number;
  notes?: string;
  /** Cambio de producto: nota crédito de la devolución que esta venta reemplaza */
  exchangeCreditNoteId?: string;
  items: ConfirmSaleLineItemPayload[];
}

// ===== VISTA PREVIA FEFO (POS) =====
// Consulta de sólo lectura: muestra qué lotes usaría la venta si se confirmara ahora. No
// reserva existencias; la asignación definitiva la hace la confirmación con bloqueo.

export interface FefoPreviewLinePayload {
  productId: string;
  presentationId?: string | null;
  quantityCommercial: number;
  serialNumbers?: string[];
}

export interface FefoPreviewPayload {
  items: FefoPreviewLinePayload[];
}

export interface FefoPreviewAllocationDto {
  lotId: string;
  lotNumber: string | null;
  /** Día de vencimiento (YYYY-MM-DD) */
  expirationDate: string | null;
  quantityBaseUnits: number;
}

export interface FefoPreviewLineDto {
  productId: string;
  presentationId: string | null;
  requiredBaseUnits: number;
  /** Unidades vendibles que quedan para esta línea después de las líneas anteriores del mismo producto */
  availableBaseUnits: number;
  /** Unidades que faltan; 0 cuando la línea se cubre completa */
  shortfallBaseUnits: number;
  allocations: FefoPreviewAllocationDto[];
  /** Series seleccionables, conservadas en el orden de entrada para SERIAL. */
  availableSerials?: string[];
}

export interface FefoPreviewDto {
  /** Día de negocio (Bogotá) usado para excluir lotes vencidos */
  businessDay: string;
  lines: FefoPreviewLineDto[];
}

export interface SaleQueryFilters {
  invoiceNumber?: string;
  search?: string;
  customerId?: string;
  fromDate?: string;
  toDate?: string;
  status?: SaleStatus;
  page?: number;
  limit?: number;
}

// ===== NOTAS CRÉDITO / DEVOLUCIONES EN VENTAS (RF-033) =====

export interface CreateCreditNoteLinePayload {
  saleLineId: string;
  quantityCommercial: number;
}

export interface CreateCreditNotePayload {
  saleId: string;
  reason: string;
  refundMethod?: 'EFECTIVO' | 'CREDITO_CARTERA' | 'TRANSFERENCIA';
  restock?: boolean;
  items: CreateCreditNoteLinePayload[];
}

export interface CreditNoteLineDto {
  id: string;
  creditNoteId: string;
  saleLineId: string;
  productId: string;
  productCode?: string;
  productName?: string;
  lotId?: string | null;
  lotNumber: string | null;
  expirationDate: string | null;
  quantityCommercial: number;
  quantityBaseUnits: number;
  unitPrice: number;
  subtotal: number;
  taxRate: number;
  taxAmount: number;
  total: number;
  createdAt: string;
}

export type CreditNoteStatus = 'CONFIRMADA' | 'ANULADA';

export interface CancelCreditNotePayload {
  reason: string;
}

export interface CreditNoteDto {
  id: string;
  creditNoteNumber: string;
  saleId: string;
  saleInvoiceNumber?: string;
  customerId: string;
  customerName?: string;
  customerDocument?: string;
  reason: string;
  subtotal: number;
  taxTotal: number;
  total: number;
  refundMethod: string;
  restock: boolean;
  /** Venta de reemplazo cuando la devolución fue un cambio de producto */
  exchangeSaleId?: string | null;
  exchangeSaleInvoiceNumber?: string | null;
  /** CONFIRMADA o ANULADA */
  status: CreditNoteStatus;
  cancelledAt?: string | null;
  cancelledByName?: string | null;
  cancellationReason?: string | null;
  createdById: string;
  createdByName?: string | null;
  createdAt: string;
  lines: CreditNoteLineDto[];
}

// ===== HISTORIAL DE ACCIONES POR FACTURA (REQ-006) =====

export type SaleActionType =
  | 'VENTA_CREADA'
  | 'CARTERA_REGISTRADA'
  | 'ABONO_REGISTRADO'
  | 'ABONO_REVERTIDO'
  | 'NOTA_CREDITO_CREADA'
  | 'NOTA_CREDITO_ANULADA'
  | 'VENTA_ANULADA';

export interface SaleActionEventDto {
  id: string;
  type: SaleActionType;
  title: string;
  description: string;
  timestamp: string;
  userName?: string | null;
  documentNumber?: string | null;
  amount?: number | null;
  reason?: string | null;
  metadata?: Record<string, unknown>;
}

export interface SaleActionHistoryDto {
  saleId: string;
  invoiceNumber: string;
  status: SaleStatus;
  customerName?: string | null;
  total: number;
  events: SaleActionEventDto[];
}
