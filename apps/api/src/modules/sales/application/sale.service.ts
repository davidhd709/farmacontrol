import { businessToday, addCalendarDays, calendarDate } from '../../../common/utils/business-date';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { prisma, PrismaClient, Prisma } from '@farmacia/database';
import {
  SaleDto,
  ConfirmSalePayload,
  FefoPreviewPayload,
  FefoPreviewDto,
  FefoPreviewLinePayload,
  SaleQueryFilters,
  PaginatedResponse,
  SYSTEM_PERMISSIONS,
  SaleActionHistoryDto,
  SaleActionEventDto,
  SaleStatus,
} from '@farmacia/contracts';
import { ISaleRepository, SALE_REPOSITORY } from '../domain/sale.repository';
import { Sale, SaleLine, SaleLotAllocation } from '../domain/sale.entity';
import {
  SaleNotFoundException,
  InsufficientStockException,
  SaleAlreadyCancelledException,
  SaleHasCreditNotesException,
  SaleHasReceivablePaymentsException,
} from '../domain/sale.exceptions';
import { IdempotencyService } from '../../../common/idempotency/idempotency.service';
import { AuditService } from '../../audit/application/services/audit.service';
import { CashService } from '../../cash/application/cash.service';
import { ReceivablesLedger } from '../../receivables/application/receivables-ledger';
import { planFefoAllocation } from '../domain/plan-fefo-allocation';
import { saleBaseUnits } from '../domain/sale-base-units';
import { InventoryLedger, LockedLot } from '../../inventory/application/inventory-ledger';
import { recordSourceBankMovement } from '../../treasury/application/record-source-bank-movement';
import { requirePaymentBankAccountId } from '../../treasury/application/payment-validation';
import { parseMoneyToCents } from '../../treasury/domain/treasury-rules';
import { centsToMoneyString } from '../../cash/domain/cash-rules';
import { AccountingEngineService } from '../../accounting/application/accounting-engine.service';
import { companyTaxStatusAt, productTaxRulesAt } from '../../taxes/application/tax-context.reader';
import { saleLineTaxes, type SaleLineTaxResult } from '../../taxes/domain/tax-engine';

const SALE_CONFIRM_ENDPOINT = '/api/v1/sales/confirm';

export interface AuditContext {
  userId?: string | null;
  ipAddress?: string | null;
  correlationId?: string | null;
  /** Permisos efectivos del usuario autenticado; se exigen para precio y descuento manual */
  permissions?: readonly string[];
}

/**
 * Detecta si un error es un conflicto de concurrencia o serialización recuperable en PostgreSQL/Prisma.
 */
function isRetryableConcurrencyError(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2034' || error.code === 'P2002' || error.code === 'P2028') {
      return true;
    }
    if (error.code === 'P2010') {
      const meta = error.meta as { code?: string; message?: string } | undefined;
      const code = meta?.code;
      if (code === '40001' || code === '40P01') {
        return true;
      }
    }
  }
  if (error && typeof error === 'object' && 'message' in error) {
    const msg = String((error as Error).message || '').toLowerCase();
    if (
      msg.includes('40001') ||
      msg.includes('40p01') ||
      msg.includes('could not serialize access') ||
      // Conflicto al confirmar informado por el adaptador de PostgreSQL
      msg.includes('transactionwriteconflict') ||
      msg.includes('deadlock detected') ||
      msg.includes('write conflict')
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Ejecuta una operación transaccional reintentando automáticamente en caso de
 * conflictos de serialización (P2034 / SQLSTATE 40001), colisiones de consecutivo (P2002)
 * o deadlocks transitorios concurrentes.
 */
async function executeWithRetry<T>(
  operation: () => Promise<T>,
  maxRetries = 10,
  baseDelayMs = 30,
): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await operation();
    } catch (error) {
      if (isRetryableConcurrencyError(error) && attempt < maxRetries) {
        attempt++;
        const jitter = Math.floor(Math.random() * 50);
        const delay = Math.min(baseDelayMs * Math.pow(1.5, attempt) + jitter, 1000);
        await new Promise((resolve) => setTimeout(resolve, delay));
        continue;
      }
      throw error;
    }
  }
}

@Injectable()
export class SaleService {
  private readonly client: PrismaClient;

  constructor(
    @Inject(SALE_REPOSITORY)
    private readonly saleRepository: ISaleRepository,
    private readonly idempotencyService: IdempotencyService,
    private readonly cashService: CashService,
    private readonly receivablesLedger: ReceivablesLedger,
    private readonly inventoryLedger: InventoryLedger,
    private readonly accountingEngine: AccountingEngineService,
    private readonly auditService: AuditService,
    @Optional() customClient?: PrismaClient,
  ) {
    this.client = customClient ?? prisma;
  }

  /**
   * Costo con que salió una línea. Las ventas anteriores al submayor (ADR-005) no tienen
   * cost_value: su asiento usó el costo por unidad base guardado en la línea o, si tampoco
   * existe, el costo del catálogo.
   */
  private async recordedLineCost(
    tx: Prisma.TransactionClient,
    line: SaleLine,
    quantityBaseUnits: number,
  ): Promise<bigint> {
    if (line.costValue !== null) return parseMoneyToCents(line.costValue, 'Costo de la línea');
    const unitCost =
      line.unitCostBase ??
      (
        await tx.product.findUniqueOrThrow({
          where: { id: line.productId },
          select: { baseCost: true },
        })
      ).baseCost.toFixed(2);
    return parseMoneyToCents(unitCost, 'Costo base') * BigInt(quantityBaseUnits);
  }

  /** La vista previa no bloquea ni reserva: confirmar vuelve a resolver FEFO con FOR UPDATE. */
  public async previewFefo(payload: FefoPreviewPayload): Promise<FefoPreviewDto> {
    const businessDay = businessToday();
    const remainingLots = new Map<string, LockedLot[]>();
    const lines: FefoPreviewDto['lines'] = [];
    for (const item of payload.items) {
      const { product, requiredBaseUnits } = await this.resolveSaleItem(this.client, item, {
        serialsRequired: false,
      });
      if (product.inventoryControlMode === 'SERVICE') {
        lines.push({
          productId: product.id,
          presentationId: item.presentationId || null,
          requiredBaseUnits,
          availableBaseUnits: requiredBaseUnits,
          shortfallBaseUnits: 0,
          allocations: [],
        });
        continue;
      }
      let lots = remainingLots.get(product.id);
      if (!lots) {
        lots = await this.inventoryLedger.listFefoCandidates(this.client, product.id, businessDay);
        remainingLots.set(product.id, lots);
      }
      if (product.inventoryControlMode === 'SERIAL') {
        // Series que siguen libres para esta consulta, en orden de entrada, para elegir en el POS
        const availableSerials = lots
          .filter((lot) => lot.is_active && lot.current_quantity > 0)
          .map((lot) => lot.lot_number!);
        const requestedSerials = item.serialNumbers;
        if (!requestedSerials) {
          lines.push({
            productId: product.id,
            presentationId: item.presentationId || null,
            requiredBaseUnits,
            availableBaseUnits: availableSerials.length,
            shortfallBaseUnits: Math.max(0, requiredBaseUnits - availableSerials.length),
            allocations: [],
            availableSerials,
          });
          continue;
        }
        const bySerial = new Map(lots.map((lot) => [lot.lot_number, lot]));
        const serialLots = requestedSerials.map((serial) => bySerial.get(serial));
        const unavailable = requestedSerials.filter((_, index) => {
          const lot = serialLots[index];
          return !lot || !lot.is_active || lot.current_quantity <= 0;
        });
        if (unavailable.length > 0) {
          throw new ConflictException(
            `Series no disponibles para "${product.name}": ${unavailable.join(', ')}.`,
          );
        }
        const allocations = serialLots.map((lot) => {
          const selected = lot!;
          selected.current_quantity -= 1;
          return {
            lotId: selected.id,
            lotNumber: selected.lot_number,
            expirationDate: null,
            quantityBaseUnits: 1,
          };
        });
        lines.push({
          productId: product.id,
          presentationId: item.presentationId || null,
          requiredBaseUnits,
          availableBaseUnits: availableSerials.length,
          shortfallBaseUnits: 0,
          allocations,
          availableSerials,
        });
        continue;
      }

      const availableBaseUnits = lots.reduce((sum, lot) => sum + lot.current_quantity, 0);
      const plan = planFefoAllocation(lots, requiredBaseUnits);
      const allocations = plan.allocations.map(({ lot, quantityBaseUnits }) => {
        // Sólo cambia el saldo local de esta consulta para las siguientes líneas del producto.
        lot.current_quantity -= quantityBaseUnits;
        return {
          lotId: lot.id,
          lotNumber: lot.lot_number,
          expirationDate: lot.expiration_date?.toISOString().slice(0, 10) ?? null,
          quantityBaseUnits,
        };
      });
      lines.push({
        productId: product.id,
        presentationId: item.presentationId || null,
        requiredBaseUnits,
        availableBaseUnits,
        shortfallBaseUnits: plan.shortfallBaseUnits,
        allocations,
      });
    }
    return { businessDay, lines };
  }

  /** Resolución y validaciones de catálogo compartidas con la confirmación transaccional. */
  private async resolveSaleItem(
    client: Prisma.TransactionClient,
    item: FefoPreviewLinePayload,
    options: { serialsRequired: boolean } = { serialsRequired: true },
  ) {
    if (!Number.isFinite(item.quantityCommercial) || item.quantityCommercial <= 0) {
      throw new BadRequestException('La cantidad de cada producto debe ser mayor a cero.');
    }
    const product = await client.product.findUnique({ where: { id: item.productId } });
    if (!product || !product.isActive) {
      throw new BadRequestException(
        `Producto con id '${item.productId}' no existe o está inactivo.`,
      );
    }
    let factor = 1;
    let unitPrice = Number(product.basePrice);
    let presentationName: string | null = null;
    if (item.presentationId) {
      const presentation = await client.productPresentation.findUnique({
        where: { id: item.presentationId },
      });
      if (!presentation || !presentation.isActive || presentation.productId !== product.id) {
        throw new BadRequestException(
          `Presentación '${item.presentationId}' inválida para el producto.`,
        );
      }
      if (!presentation.saleEnabled) {
        throw new BadRequestException(
          `La presentación '${presentation.name}' no está habilitada para ventas.`,
        );
      }
      factor = presentation.conversionFactor;
      unitPrice = Number(presentation.price);
      presentationName = presentation.name;
    }
    const requiredBaseUnits = saleBaseUnits(item.quantityCommercial, factor);
    if (product.inventoryControlMode === 'SERIAL') {
      const serials = item.serialNumbers;
      // La vista previa sin series sólo consulta las disponibles; confirmar siempre las exige
      if (!serials && !options.serialsRequired) {
        return { product, factor, unitPrice, presentationName, requiredBaseUnits };
      }
      if (!serials || serials.length !== requiredBaseUnits) {
        throw new BadRequestException(
          `El producto SERIAL "${product.name}" requiere una serie por cada unidad base.`,
        );
      }
      if (new Set(serials.map((serial) => serial.trim().toUpperCase())).size !== serials.length) {
        throw new BadRequestException(`No se permiten series repetidas para "${product.name}".`);
      }
    } else if (item.serialNumbers !== undefined) {
      throw new BadRequestException(
        `"serialNumbers" solo aplica a productos SERIAL; "${product.name}" usa ${product.inventoryControlMode}.`,
      );
    }
    return { product, factor, unitPrice, presentationName, requiredBaseUnits };
  }

  public async confirmSale(
    payload: ConfirmSalePayload,
    auditCtx: AuditContext,
    idempotencyKey?: string,
  ): Promise<SaleDto> {
    if (!payload.items || payload.items.length === 0) {
      throw new BadRequestException('La venta debe incluir al menos un producto.');
    }
    const key = idempotencyKey?.trim();
    if (!key) {
      throw new BadRequestException('Idempotency-Key es obligatorio para confirmar una venta.');
    }
    if (key.length > 100) {
      throw new BadRequestException('Idempotency-Key debe tener entre 1 y 100 caracteres.');
    }
    // Precio y descuento manual se autorizan en backend, no solo ocultando campos en el POS
    const permissions = auditCtx.permissions ?? [];
    if (
      payload.items.some((item) => item.unitPriceOverride !== undefined) &&
      !permissions.includes(SYSTEM_PERMISSIONS.SALES_PRICE_OVERRIDE)
    ) {
      throw new ForbiddenException('No tiene permiso para cambiar el precio unitario de venta.');
    }
    if (
      payload.items.some((item) => (item.discount ?? 0) !== 0) &&
      !permissions.includes(SYSTEM_PERMISSIONS.SALES_DISCOUNT)
    ) {
      throw new ForbiddenException('No tiene permiso para aplicar descuentos manuales.');
    }
    if (payload.paymentMethod === 'TRANSFERENCIA') {
      requirePaymentBankAccountId(payload.bankAccountId);
    } else if (payload.paymentMethod === 'CREDITO') {
      if (payload.bankAccountId) {
        throw new BadRequestException('bankAccountId no aplica para ventas a crédito.');
      }
      // A crédito no se recibe dinero: lo pagado nace en cero y crece con los recibos de caja
      if (payload.amountPaid !== undefined && Number(payload.amountPaid) !== 0) {
        throw new BadRequestException('Una venta a crédito no registra monto recibido.');
      }
    } else if (payload.paymentMethod !== 'EFECTIVO') {
      throw new BadRequestException(
        'El pago con tarjeta requiere una política de liquidación aprobada.',
      );
    } else if (payload.bankAccountId) {
      throw new BadRequestException('bankAccountId solo corresponde a TRANSFERENCIA.');
    }

    const requestHash = this.idempotencyService.computeHash(
      SALE_CONFIRM_ENDPOINT,
      auditCtx.userId ?? '',
      payload,
    );

    // Transacción ACID completa en PostgreSQL con reintentos ante conflictos de serialización
    const { sale: saleResult } = await executeWithRetry(async () => {
      return this.client.$transaction(
        async (tx) => {
          // 1. Verificación de Idempotencia dentro de la transacción: un reintento por
          // conflicto con una petición duplicada concurrente encuentra la venta ya registrada
          const cached = await this.idempotencyService.getRecord(key, requestHash, tx);
          if (cached) {
            return { sale: cached.responseBody as SaleDto, replayed: true };
          }

          // 2.1. Resolver Cliente
          let customerId = payload.customerId;
          let customerName = 'Consumidor Final (Cuantías Menores)';
          let customerDoc = '222222222222';

          if (customerId) {
            const customer = await tx.customer.findUnique({
              where: { id: customerId },
            });
            if (!customer) {
              throw new NotFoundException(`Cliente con id '${customerId}' no existe.`);
            }
            if (payload.paymentMethod === 'CREDITO' && customer.isDefault) {
              throw new BadRequestException(
                'La venta a crédito requiere un cliente identificado: la cartera no puede quedar a nombre del consumidor final.',
              );
            }
            customerName = customer.name;
            customerDoc = customer.documentNumber;
          } else {
            if (payload.paymentMethod === 'CREDITO') {
              throw new BadRequestException(
                'La venta a crédito requiere un cliente identificado: la cartera no puede quedar a nombre del consumidor final.',
              );
            }
            const defaultCust = await tx.customer.findFirst({
              where: { isDefault: true, isActive: true },
            });
            if (defaultCust) {
              customerId = defaultCust.id;
              customerName = defaultCust.name;
              customerDoc = defaultCust.documentNumber;
            } else {
              throw new ConflictException(
                'No se encontró el cliente por defecto (Consumidor Final).',
              );
            }
          }

          // 2.2. Consecutivo de Factura
          const invoiceNumber = await this.saleRepository.generateNextInvoiceNumber(tx);

          // 2.3. Procesar Líneas y Asignación FEFO
          const saleId = crypto.randomUUID();
          const saleLines: SaleLine[] = [];
          const allLotAllocations: SaleLotAllocation[] = [];
          let costOfSalesCents = 0n;
          // F6 (ADR-006): con perfil tributario de la empresa, el motor calcula IVA e INC; sin
          // perfil la venta sigue como antes del motor
          const taxDay = businessToday();
          const taxStatus = await companyTaxStatusAt(tx, taxDay);
          const revenueCents = { taxed: 0n, exempt: 0n, excluded: 0n };

          for (const item of payload.items) {
            const { product, factor, presentationName, requiredBaseUnits, ...resolved } =
              await this.resolveSaleItem(tx, item);
            let unitPrice = resolved.unitPrice;
            if (item.unitPriceOverride !== undefined) {
              unitPrice = item.unitPriceOverride;
            }

            // Impuestos antes de tocar inventario: una venta bloqueada por la norma falla aquí
            let lineTaxes: SaleLineTaxResult | null = null;
            if (taxStatus) {
              const base = SaleLine.create({
                saleId,
                productId: product.id,
                presentationFactorHistorical: factor,
                quantityCommercial: item.quantityCommercial,
                unitPrice,
                discount: item.discount ?? 0,
              });
              const rules = await productTaxRulesAt(tx, product.id, 'SALE', taxDay);
              lineTaxes = saleLineTaxes({
                day: taxDay,
                productName: product.name,
                subtotalCents: parseMoneyToCents(base.subtotal.toFixed(2), 'Subtotal de línea'),
                company: taxStatus,
                iva: rules.iva,
                inc: rules.inc,
              });
            }

            const lineId = crypto.randomUUID();
            const lineAllocations: SaleLotAllocation[] = [];

            let lineCostCents = 0n;
            if (product.inventoryControlMode === 'SERIAL') {
              const serialNumbers = item.serialNumbers!;
              const locked = await this.inventoryLedger.lockSerials(tx, {
                productId: product.id,
                serialNumbers,
              });
              const bySerial = new Map(locked.map((lot) => [lot.lot_number, lot]));
              const unavailable = serialNumbers.filter((serial) => {
                const lot = bySerial.get(serial);
                return !lot || !lot.is_active || lot.current_quantity !== 1;
              });
              if (unavailable.length > 0) {
                throw new ConflictException(
                  `Series inexistentes, inactivas o sin saldo para "${product.name}": ${unavailable.join(', ')}.`,
                );
              }
              for (const serial of serialNumbers) {
                const lot = bySerial.get(serial)!;
                await this.inventoryLedger.changeLotQuantity(tx, lot.id, -1, {
                  movementType: 'SALIDA_VENTA',
                  productId: product.id,
                  presentationId: item.presentationId || null,
                  quantityBaseUnits: 1,
                  presentationFactorHistorical: factor,
                  referenceDocumentType: 'SALE',
                  referenceDocumentId: invoiceNumber,
                  notes: `Venta POS ${invoiceNumber} - Serie ${serial}`,
                  createdByUserId: auditCtx.userId || null,
                });
                const allocation = SaleLotAllocation.create({
                  saleId,
                  saleLineId: lineId,
                  lotId: lot.id,
                  lotNumber: lot.lot_number,
                  expirationDate: null,
                  quantityBaseUnits: 1,
                });
                lineAllocations.push(allocation);
                allLotAllocations.push(allocation);
              }
              lineCostCents = await this.inventoryLedger.valuation.issue(tx, {
                productId: product.id,
                quantityBaseUnits: requiredBaseUnits,
                movementType: 'SALE',
                sourceType: 'SALE',
                sourceId: saleId,
                userId: auditCtx.userId || null,
                lots: lineAllocations.map((allocation) => ({
                  lotId: allocation.lotId,
                  quantityBaseUnits: allocation.quantityBaseUnits,
                })),
              });
            } else if (product.inventoryControlMode !== 'SERVICE') {
              const availableLots = await this.inventoryLedger.lockFefoCandidates(
                tx,
                product.id,
                businessToday(),
              );
              const totalAvailable = availableLots.reduce(
                (acc, lot) => acc + lot.current_quantity,
                0,
              );
              if (totalAvailable < requiredBaseUnits) {
                throw new InsufficientStockException(
                  product.name,
                  requiredBaseUnits,
                  totalAvailable,
                );
              }
              let remainingUnits = requiredBaseUnits;
              for (const lot of availableLots) {
                if (remainingUnits <= 0) break;
                const take = Math.min(lot.current_quantity, remainingUnits);
                await this.inventoryLedger.changeLotQuantity(tx, lot.id, -take, {
                  movementType: 'SALIDA_VENTA',
                  productId: product.id,
                  presentationId: item.presentationId || null,
                  quantityBaseUnits: take,
                  presentationFactorHistorical: factor,
                  referenceDocumentType: 'SALE',
                  referenceDocumentId: invoiceNumber,
                  notes: `Venta POS ${invoiceNumber} - Despacho ${product.inventoryControlMode === 'LOT_EXPIRY' ? 'FEFO' : 'por orden de entrada'}`,
                  createdByUserId: auditCtx.userId || null,
                });
                const allocation = SaleLotAllocation.create({
                  saleId,
                  saleLineId: lineId,
                  lotId: lot.id,
                  lotNumber: lot.lot_number,
                  expirationDate: lot.expiration_date?.toISOString().split('T')[0] ?? null,
                  quantityBaseUnits: take,
                });
                lineAllocations.push(allocation);
                allLotAllocations.push(allocation);
                remainingUnits -= take;
              }
              lineCostCents = await this.inventoryLedger.valuation.issue(tx, {
                productId: product.id,
                quantityBaseUnits: requiredBaseUnits,
                movementType: 'SALE',
                sourceType: 'SALE',
                sourceId: saleId,
                userId: auditCtx.userId || null,
                lots: lineAllocations.map((allocation) => ({
                  lotId: allocation.lotId,
                  quantityBaseUnits: allocation.quantityBaseUnits,
                })),
              });
            }
            costOfSalesCents += lineCostCents;

            const saleLine = SaleLine.create({
              id: lineId,
              saleId,
              productId: product.id,
              productCode: product.code,
              productName: product.name,
              presentationId: item.presentationId || null,
              presentationName,
              presentationFactorHistorical: factor,
              quantityCommercial: item.quantityCommercial,
              unitPrice,
              discount: item.discount ?? 0,
              unitCostBase:
                product.inventoryControlMode === 'SERVICE'
                  ? '0.00'
                  : centsToMoneyString(
                      (lineCostCents * 2n + BigInt(requiredBaseUnits)) /
                        (BigInt(requiredBaseUnits) * 2n),
                    ),
              costValue: centsToMoneyString(lineCostCents),
              lotAllocations: lineAllocations,
              taxRate: lineTaxes?.ivaRate ?? 0,
              incRate: lineTaxes?.incRate ?? 0,
              taxSnapshot: lineTaxes?.snapshot ?? null,
            });

            if (lineTaxes) {
              // Ingreso bruto por tratamiento: el asiento lo separa en gravado, exento y excluido
              const grossCents = parseMoneyToCents(
                (saleLine.subtotal + saleLine.discount).toFixed(2),
                'Valor bruto de línea',
              );
              const bucket =
                lineTaxes.treatment === 'GRAVADO'
                  ? 'taxed'
                  : lineTaxes.treatment === 'EXENTO'
                    ? 'exempt'
                    : 'excluded';
              revenueCents[bucket] += grossCents;
            }
            saleLines.push(saleLine);
          }

          // 2.3.1. Cambio de producto: la nota crédito se bloquea para venderse una sola vez
          let exchangeCreditNumber: string | null = null;
          let exchangeCredit = 0;
          if (payload.exchangeCreditNoteId) {
            const notes = await tx.$queryRaw<
              Array<{
                customer_id: string;
                exchange_sale_id: string | null;
                credit_note_number: string;
                status: string;
                refund_method: string;
                total: Prisma.Decimal;
              }>
            >`
              SELECT customer_id, exchange_sale_id, credit_note_number, status, refund_method, total
              FROM credit_notes
              WHERE id = ${payload.exchangeCreditNoteId}::uuid
              FOR UPDATE
            `;
            if (!notes.length) {
              throw new NotFoundException('La nota crédito del cambio no existe.');
            }
            if (notes[0].status !== 'CONFIRMADA') {
              throw new ConflictException(
                `La nota crédito ${notes[0].credit_note_number} está anulada: no admite cambio de producto.`,
              );
            }
            if (notes[0].customer_id !== customerId) {
              throw new BadRequestException(
                `El cambio de la nota crédito ${notes[0].credit_note_number} debe venderse al mismo cliente de la devolución.`,
              );
            }
            if (notes[0].exchange_sale_id) {
              throw new ConflictException(
                `La nota crédito ${notes[0].credit_note_number} ya tiene una venta de cambio.`,
              );
            }
            exchangeCreditNumber = notes[0].credit_note_number;
            // La devolución en efectivo registró la salida de caja que el cliente no recibe:
            // su valor se descuenta de la venta en efectivo y el cliente paga la diferencia.
            // A cartera o por transferencia no hay efectivo que descontar.
            if (notes[0].refund_method === 'EFECTIVO' && payload.paymentMethod === 'EFECTIVO') {
              // La entidad lo convierte a centavos, como el resto de montos de la venta
              exchangeCredit = Number(new Prisma.Decimal(notes[0].total).toFixed(2));
            }
          }

          // 2.4. Crear Entidad Sale
          const sale = Sale.create({
            id: saleId,
            invoiceNumber,
            customerId: customerId!,
            customerName,
            customerDocument: customerDoc,
            paymentMethod: payload.paymentMethod,
            bankAccountId: payload.paymentMethod === 'TRANSFERENCIA' ? payload.bankAccountId : null,
            lines: saleLines,
            amountPaid: payload.paymentMethod === 'CREDITO' ? 0 : payload.amountPaid,
            exchangeCredit,
            exchangeCreditNoteNumber: exchangeCreditNumber,
            notes: payload.notes,
            createdById: auditCtx.userId || '00000000-0000-0000-0000-000000000000',
          });

          // 2.5. Persistir Venta y Asignaciones
          await this.saleRepository.save(sale, tx);

          // 2.5.1. Cambio de producto: la venta nueva queda vinculada a la devolución
          if (payload.exchangeCreditNoteId) {
            await tx.creditNote.update({
              where: { id: payload.exchangeCreditNoteId },
              data: { exchangeSaleId: sale.id },
            });
          }

          if (payload.paymentMethod === 'TRANSFERENCIA') {
            if (
              payload.amountPaid !== undefined &&
              parseMoneyToCents(String(payload.amountPaid), 'Monto recibido') !==
                parseMoneyToCents(new Prisma.Decimal(sale.total).toFixed(2), 'Total de venta')
            ) {
              throw new BadRequestException(
                'En una transferencia, el monto recibido debe coincidir con el total de la venta.',
              );
            }
            await recordSourceBankMovement(tx, {
              bankAccountId: payload.bankAccountId!,
              movementType: 'DEPOSIT',
              amount: new Prisma.Decimal(sale.total).toFixed(2),
              concept: `Venta mostrador comprobante ${sale.invoiceNumber}`,
              referenceDocumentType: 'SALE',
              referenceDocumentId: sale.invoiceNumber,
              createdById: auditCtx.userId || '00000000-0000-0000-0000-000000000000',
            });
          }

          // 2.6. Movimiento de Caja si es Efectivo
          if (payload.paymentMethod === 'EFECTIVO') {
            const saleAmountCents = parseMoneyToCents(
              new Prisma.Decimal(sale.total).toFixed(2),
              'Total de venta',
            );
            await this.cashService.recordMovementInTransaction(tx, {
              movementType: 'INGRESO_VENTA',
              amount: centsToMoneyString(saleAmountCents),
              paymentMethod: 'EFECTIVO',
              reason: `Venta mostrador comprobante ${sale.invoiceNumber}`,
              referenceDocumentType: 'SALE',
              referenceDocumentId: sale.invoiceNumber,
              createdByUserId: auditCtx.userId || '00000000-0000-0000-0000-000000000000',
            });
          }

          // 2.7. Cuenta por Cobrar si es Crédito
          if (payload.paymentMethod === 'CREDITO') {
            const dueDate = calendarDate(addCalendarDays(businessToday(), 30));
            await this.receivablesLedger.openForSale(tx, {
              saleId: sale.id,
              customerId: customerId!,
              total: new Prisma.Decimal(sale.total).toFixed(2),
              dueDate,
              notes: payload.notes || `Venta a crédito comprobante ${sale.invoiceNumber}`,
            });
          }

          // 2.6.1. Contabilidad automática de partida doble (asiento automático)
          await this.accountingEngine.handleSaleConfirmed(
            {
              id: sale.id,
              invoiceNumber: sale.invoiceNumber,
              total: sale.total,
              subtotal: sale.subtotal,
              taxTotal: sale.taxTotal,
              incTotal: sale.incTotal,
              discountTotal: sale.discountTotal,
              costOfSales: centsToMoneyString(costOfSalesCents),
              revenue: taxStatus
                ? {
                    taxed: centsToMoneyString(revenueCents.taxed),
                    exempt: centsToMoneyString(revenueCents.exempt),
                    excluded: centsToMoneyString(revenueCents.excluded),
                  }
                : undefined,
              paymentMethod: sale.paymentMethod,
              bankAccountId: sale.bankAccountId ?? null,
              createdById: sale.createdById,
              createdAt: sale.createdAt,
              lines: sale.lines.map((l) => ({
                productId: l.productId,
                quantityCommercial: l.quantityCommercial,
                quantityBaseUnits: l.quantityBaseUnits,
                presentationFactorHistorical: l.presentationFactorHistorical,
                lotAllocations: l.lotAllocations.map((a) => ({
                  lotId: a.lotId,
                  quantityBaseUnits: a.quantityBaseUnits,
                })),
              })),
            },
            tx,
          );

          const dto = sale.toDto();

          // 2.7. Guardar registro de Idempotencia dentro de la transacción
          await this.idempotencyService.saveRecord(
            {
              key,
              userId: auditCtx.userId || '00000000-0000-0000-0000-000000000000',
              endpoint: SALE_CONFIRM_ENDPOINT,
              requestHash,
              responseStatus: 201,
              responseBody: dto,
              ttlHours: 24,
            },
            tx,
          );

          await this.auditService.recordEvent(
            {
              action: 'sales:sale_confirmed',
              entity: 'Sale',
              entityId: sale.id,
              userId: auditCtx.userId || null,
              details: {
                invoiceNumber: sale.invoiceNumber,
                total: sale.total,
                paymentMethod: sale.paymentMethod,
                itemsCount: sale.lines.length,
                // Cambio de producto: trazabilidad de la devolución que reemplaza
                exchangeCreditNoteId: payload.exchangeCreditNoteId ?? null,
                exchangeCredit: sale.exchangeCredit,
              },
              ipAddress: auditCtx.ipAddress || null,
              correlationId: auditCtx.correlationId || null,
            },
            tx,
          );

          return { sale: dto, replayed: false };
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        },
      );
    });

    return saleResult;
  }

  public async getSaleById(id: string): Promise<SaleDto> {
    const sale = await this.saleRepository.findById(id);
    if (!sale) {
      throw new SaleNotFoundException(id);
    }
    return sale.toDto();
  }

  public async getSales(filters: SaleQueryFilters): Promise<PaginatedResponse<SaleDto>> {
    const { items, total } = await this.saleRepository.findAll(filters);
    const page = Math.max(1, filters.page ?? 1);
    const limit = Math.min(100, Math.max(1, filters.limit ?? 20));

    return {
      items: items.map((s) => s.toDto()),
      total,
      page,
      pageSize: limit,
      totalPages: Math.ceil(total / limit) || 1,
    };
  }

  public async cancelSale(id: string, reason: string, auditCtx: AuditContext): Promise<SaleDto> {
    const trimmedReason = reason?.trim();
    if (!trimmedReason) {
      throw new BadRequestException('El motivo de anulación es obligatorio');
    }

    const sale = await this.saleRepository.findById(id);
    if (!sale) {
      throw new SaleNotFoundException(id);
    }
    if (sale.status === 'CANCELLED') {
      throw new SaleAlreadyCancelledException(sale.invoiceNumber);
    }

    // Transacción ACID de reversión con reintentos ante conflictos de concurrencia
    const cancelledDto = await executeWithRetry(async () => {
      return this.client.$transaction(
        async (tx) => {
          const lockedSales = await tx.$queryRaw<Array<{ status: string }>>`
        SELECT status FROM sales WHERE id = ${id}::uuid FOR UPDATE
      `;
          if (!lockedSales.length) throw new SaleNotFoundException(id);
          if (lockedSales[0].status === 'CANCELLED') {
            throw new SaleAlreadyCancelledException(sale.invoiceNumber);
          }
          // Una nota crédito ya devolvió parte de la venta: anularla reintegraría dos veces
          // Las notas anuladas ya devolvieron su efecto: no impiden anular la venta
          const creditNotesCount = await tx.creditNote.count({
            where: { saleId: id, status: 'CONFIRMADA' },
          });
          if (creditNotesCount > 0) {
            throw new SaleHasCreditNotesException(sale.invoiceNumber, creditNotesCount);
          }
          // Anular con abonos vigentes dejaría dinero recibido sin devolver ni reversar
          if (sale.paymentMethod === 'CREDITO') {
            // Mismo bloqueo de fila que toma el registro de abonos: serializa abono y anulación
            await tx.$queryRaw`SELECT id FROM receivables WHERE sale_id = ${id}::uuid FOR UPDATE`;
            const activePayments = await tx.receivablePayment.count({
              where: { receivable: { saleId: id }, isReversed: false },
            });
            if (activePayments > 0) {
              throw new SaleHasReceivablePaymentsException(sale.invoiceNumber, activePayments);
            }
          }
          sale.cancel();
          await this.saleRepository.save(sale, tx);

          // Reintegrar unidades a los lotes originales exactos
          for (const line of sale.lines) {
            const restoredBaseUnits = line.lotAllocations.reduce(
              (sum, alloc) => sum + alloc.quantityBaseUnits,
              0,
            );
            for (const alloc of line.lotAllocations) {
              await this.inventoryLedger.changeLotQuantity(
                tx,
                alloc.lotId,
                alloc.quantityBaseUnits,
                {
                  movementType: 'DEVOLUCION_CLIENTE',
                  productId: line.productId,
                  presentationId: line.presentationId || null,
                  quantityBaseUnits: alloc.quantityBaseUnits,
                  presentationFactorHistorical: line.presentationFactorHistorical,
                  referenceDocumentType: 'SALE_CANCEL',
                  referenceDocumentId: sale.invoiceNumber,
                  notes: `Anulación venta ${sale.invoiceNumber}. Motivo: ${trimmedReason}`,
                  createdByUserId: auditCtx.userId || null,
                },
              );
            }
            // Vuelve al costo exacto con que salió: el asiento de la venta se reversa completo
            if (restoredBaseUnits > 0) {
              await this.inventoryLedger.valuation.receive(tx, {
                productId: line.productId,
                quantityBaseUnits: restoredBaseUnits,
                valueCents: await this.recordedLineCost(tx, line, restoredBaseUnits),
                movementType: 'SALE_CANCELLATION',
                sourceType: 'SALE_CANCEL',
                sourceId: sale.id,
                userId: auditCtx.userId || null,
                lots: line.lotAllocations.map((alloc) => ({
                  lotId: alloc.lotId,
                  quantityBaseUnits: alloc.quantityBaseUnits,
                })),
              });
            }
          }

          // Revertir en caja si fue en efectivo
          if (sale.paymentMethod === 'EFECTIVO') {
            const saleAmountCents = parseMoneyToCents(
              new Prisma.Decimal(sale.total).toFixed(2),
              'Total de venta',
            );
            await this.cashService.recordMovementInTransaction(tx, {
              movementType: 'EGRESO_MANUAL',
              amount: centsToMoneyString(saleAmountCents),
              paymentMethod: 'EFECTIVO',
              reason: `Reversión por anulación de venta ${sale.invoiceNumber}: ${trimmedReason}`,
              referenceDocumentType: 'SALE_CANCEL',
              referenceDocumentId: sale.invoiceNumber,
              createdByUserId: auditCtx.userId || '00000000-0000-0000-0000-000000000000',
            });
          }
          if (sale.paymentMethod === 'TRANSFERENCIA') {
            if (!sale.bankAccountId)
              throw new ConflictException(
                'La venta por transferencia no conserva una cuenta bancaria.',
              );
            await recordSourceBankMovement(tx, {
              bankAccountId: sale.bankAccountId,
              movementType: 'WITHDRAWAL',
              amount: new Prisma.Decimal(sale.total).toFixed(2),
              concept: `Reversión por anulación de venta ${sale.invoiceNumber}: ${trimmedReason}`,
              referenceDocumentType: 'SALE_CANCEL',
              referenceDocumentId: sale.invoiceNumber,
              createdById: auditCtx.userId || '00000000-0000-0000-0000-000000000000',
            });
          }
          if (sale.paymentMethod === 'CREDITO') {
            await this.receivablesLedger.cancelForSale(tx, sale.id, trimmedReason);
          }

          // Reversión contable automática
          await this.accountingEngine.handleSaleCancelled(
            sale.id,
            trimmedReason,
            auditCtx.userId || undefined,
            tx,
          );

          await this.auditService.recordEvent(
            {
              action: 'sales:sale_cancelled',
              entity: 'Sale',
              entityId: sale.id,
              userId: auditCtx.userId || null,
              details: {
                invoiceNumber: sale.invoiceNumber,
                reason: trimmedReason,
                total: sale.total,
              },
              ipAddress: auditCtx.ipAddress || null,
              correlationId: auditCtx.correlationId || null,
            },
            tx,
          );

          return sale.toDto();
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        },
      );
    });

    return cancelledDto;
  }

  async getSaleActionHistory(saleId: string): Promise<SaleActionHistoryDto> {
    const sale = await this.client.sale.findUnique({
      where: { id: saleId },
      include: {
        customer: true,
        createdByUser: true,
        receivable: {
          include: {
            payments: {
              include: {
                createdByUser: true,
                treasuryDocument: true,
              },
              orderBy: { createdAt: 'asc' },
            },
          },
        },
        creditNotes: {
          include: {
            createdByUser: true,
            cancelledBy: true,
          },
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (!sale) {
      throw new SaleNotFoundException(saleId);
    }

    const auditEvents = await this.client.auditEvent.findMany({
      where: {
        entity: 'Sale',
        entityId: sale.id,
      },
      include: {
        user: true,
      },
      orderBy: { createdAt: 'asc' },
    });

    const reversedUserIds =
      sale.receivable?.payments
        .map((p) => p.reversedByUserId)
        .filter((id): id is string => Boolean(id)) || [];

    const reversedUsersMap = new Map<string, string>();
    if (reversedUserIds.length > 0) {
      const users = await this.client.user.findMany({
        where: { id: { in: reversedUserIds } },
        select: { id: true, username: true },
      });
      for (const u of users) {
        reversedUsersMap.set(u.id, u.username);
      }
    }

    const events: SaleActionEventDto[] = [];

    // 1. Venta creada
    events.push({
      id: `sale-created-${sale.id}`,
      type: 'VENTA_CREADA',
      title: 'Venta creada',
      description: `Factura ${sale.invoiceNumber} registrada por valor de $${Number(sale.total).toLocaleString('es-CO', { minimumFractionDigits: 2 })} (Método: ${sale.paymentMethod}).`,
      timestamp: sale.createdAt.toISOString(),
      userName: sale.createdByUser ? sale.createdByUser.username : 'Sistema',
      documentNumber: sale.invoiceNumber,
      amount: Number(sale.total),
      reason: sale.notes || null,
      metadata: {
        paymentMethod: sale.paymentMethod,
        subtotal: Number(sale.subtotal),
        taxTotal: Number(sale.taxTotal),
      },
    });

    // 2. Registro en cartera (si fue a crédito)
    if (sale.receivable) {
      events.push({
        id: `receivable-created-${sale.receivable.id}`,
        type: 'CARTERA_REGISTRADA',
        title: 'Registro en cartera',
        description: `Registrada en Cuentas por Cobrar. Total: $${Number(sale.receivable.totalAmount).toLocaleString('es-CO', { minimumFractionDigits: 2 })} con fecha de vencimiento ${sale.receivable.dueDate.toISOString().split('T')[0]}.`,
        timestamp: sale.receivable.createdAt.toISOString(),
        userName: sale.createdByUser ? sale.createdByUser.username : 'Sistema',
        documentNumber: sale.invoiceNumber,
        amount: Number(sale.receivable.totalAmount),
        metadata: {
          dueDate: sale.receivable.dueDate.toISOString().split('T')[0],
          balance: Number(sale.receivable.balance),
        },
      });

      // 3. Abonos y reversiones de abonos
      for (const payment of sale.receivable.payments) {
        const receiptNumber = payment.treasuryDocument?.documentNumber || null;
        const paymentUser = payment.createdByUser ? payment.createdByUser.username : 'Usuario';
        events.push({
          id: `payment-${payment.id}`,
          type: 'ABONO_REGISTRADO',
          title: 'Abono recibido',
          description: receiptNumber
            ? `Abono de $${Number(payment.amount).toLocaleString('es-CO', { minimumFractionDigits: 2 })} con Recibo de Caja ${receiptNumber} (${payment.paymentMethod}).`
            : `Abono de $${Number(payment.amount).toLocaleString('es-CO', { minimumFractionDigits: 2 })} (${payment.paymentMethod}).`,
          timestamp: payment.createdAt.toISOString(),
          userName: paymentUser,
          documentNumber: receiptNumber,
          amount: Number(payment.amount),
          reason: payment.notes || null,
          metadata: {
            isReversed: payment.isReversed,
            paymentMethod: payment.paymentMethod,
          },
        });

        // 4. Si el abono fue anulado / revertido
        if (payment.isReversed) {
          const revUser = payment.reversedByUserId
            ? reversedUsersMap.get(payment.reversedByUserId) || 'Usuario'
            : 'Usuario';
          events.push({
            id: `payment-reversed-${payment.id}`,
            type: 'ABONO_REVERTIDO',
            title: 'Abono revertido',
            description: receiptNumber
              ? `Reversión del abono correspondiente al Recibo de Caja ${receiptNumber} por $${Number(payment.amount).toLocaleString('es-CO', { minimumFractionDigits: 2 })}.`
              : `Reversión del abono por $${Number(payment.amount).toLocaleString('es-CO', { minimumFractionDigits: 2 })}.`,
            timestamp: (payment.reversedAt || payment.createdAt).toISOString(),
            userName: revUser,
            documentNumber: receiptNumber,
            amount: Number(payment.amount),
            reason: payment.reversalReason || 'Abono anulado',
          });
        }
      }
    }

    // 5. Notas crédito aplicadas y anuladas
    for (const note of sale.creditNotes) {
      const noteUser = note.createdByUser ? note.createdByUser.username : 'Usuario';
      events.push({
        id: `credit-note-${note.id}`,
        type: 'NOTA_CREDITO_CREADA',
        title: 'Nota crédito aplicada',
        description: `Nota crédito ${note.creditNoteNumber} por devolución de productos por valor de $${Number(note.total).toLocaleString('es-CO', { minimumFractionDigits: 2 })} (${note.refundMethod}).`,
        timestamp: note.createdAt.toISOString(),
        userName: noteUser,
        documentNumber: note.creditNoteNumber,
        amount: Number(note.total),
        reason: note.reason,
        metadata: {
          refundMethod: note.refundMethod,
          restock: note.restock,
          status: note.status,
        },
      });

      // 6. Anulación de nota crédito
      if (note.status === 'ANULADA') {
        const cancelUser = note.cancelledBy ? note.cancelledBy.username : 'Usuario';
        events.push({
          id: `credit-note-cancelled-${note.id}`,
          type: 'NOTA_CREDITO_ANULADA',
          title: 'Nota crédito anulada',
          description: `Anulación de la nota crédito ${note.creditNoteNumber}. Se restituyeron las condiciones previas.`,
          timestamp: (note.cancelledAt || note.updatedAt).toISOString(),
          userName: cancelUser,
          documentNumber: note.creditNoteNumber,
          amount: Number(note.total),
          reason: note.cancellationReason || 'Nota crédito anulada',
        });
      }
    }

    // 7. Anulación de la factura (si aplica)
    if (sale.status === 'CANCELLED') {
      const cancelAudit = auditEvents.find((e) => e.action === 'sales:sale_cancelled');
      const cancelUser = cancelAudit?.user ? cancelAudit.user.username : 'Usuario';
      const cancelReason =
        (cancelAudit?.details as { reason?: string } | null | undefined)?.reason || 'Venta anulada';
      const cancelTime = cancelAudit?.createdAt || sale.updatedAt;

      events.push({
        id: `sale-cancelled-${sale.id}`,
        type: 'VENTA_ANULADA',
        title: 'Factura anulada',
        description: `Anulación total de la factura ${sale.invoiceNumber}. Reversión de inventario y saldos.`,
        timestamp: cancelTime.toISOString(),
        userName: cancelUser,
        documentNumber: sale.invoiceNumber,
        amount: Number(sale.total),
        reason: cancelReason,
      });
    }

    // Ordenar cronológicamente ascendente (antiguo -> reciente)
    events.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

    return {
      saleId: sale.id,
      invoiceNumber: sale.invoiceNumber,
      status: sale.status as SaleStatus,
      customerName: sale.customer ? sale.customer.name : null,
      total: Number(sale.total),
      events,
    };
  }
}
