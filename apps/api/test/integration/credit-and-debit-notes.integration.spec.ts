import { randomUUID } from 'crypto';
import { beforeAll, beforeEach, afterAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import {
  prisma,
  cleanTestDatabase,
  seedRbac,
  AccountingPurpose as DbPurpose,
  Prisma,
} from '@farmacia/database';
import { AppModule } from '../../src/app.module';
import { UserProvisioningService } from '../../src/modules/identity/application/services/user-provisioning.service';
import { AuthService } from '../../src/modules/identity/application/services/auth.service';
import { CreditNotesService } from '../../src/modules/sales/application/credit-notes.service';
import { DebitNotesService } from '../../src/modules/purchases/application/debit-notes.service';
import { JournalService } from '../../src/modules/accounting/application/journal.service';
import { SESSION_COOKIE_NAME } from '../../src/modules/identity/presentation/utils/session-cookie.util';
import { voucherPayment } from './support/voucher-payments';

describe('Credit and Debit Notes & Third-Party Reports Integration (PostgreSQL)', () => {
  let app: INestApplication;
  let cookie: string;
  let adminUserId: string;
  let creditNotesService: CreditNotesService;
  let debitNotesService: DebitNotesService;
  let journalService: JournalService;
  let provisioning: UserProvisioningService;
  let auth: AuthService;

  const binaryParser = (res: any, callback: any) => {
    const data: Buffer[] = [];
    res.on('data', (chunk: Buffer) => data.push(chunk));
    res.on('end', () => callback(null, Buffer.concat(data)));
  };

  beforeAll(async () => {
    await cleanTestDatabase();
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    app.setGlobalPrefix('api/v1');
    await app.init();

    provisioning = module.get(UserProvisioningService);
    auth = module.get(AuthService);
    creditNotesService = module.get(CreditNotesService);
    debitNotesService = module.get(DebitNotesService);
    journalService = module.get(JournalService);
  }, 45000);

  afterAll(async () => {
    if (app) await app.close();
    await cleanTestDatabase();
    await prisma.$disconnect();
  }, 45000);

  beforeEach(async () => {
    await cleanTestDatabase();
    await seedRbac(prisma);

    const user = await provisioning.provisionInitialUser({
      username: 'accounting_nc_admin',
      password: 'AdminPassword#2026',
    });
    adminUserId = user.id!;
    const adminRole = await prisma.role.findUniqueOrThrow({ where: { name: 'admin' } });
    await prisma.userRole.create({ data: { userId: user.id!, roleId: adminRole.id } });
    const login = await auth.login('accounting_nc_admin', 'AdminPassword#2026');
    cookie = `${SESSION_COOKIE_NAME}=${login.rawToken}`;

    await prisma.location.upsert({
      where: { code: 'LOC-DEFAULT' },
      update: {},
      create: {
        code: 'LOC-DEFAULT',
        name: 'Bodega Principal',
        isDefault: true,
      },
    });
  });

  async function setupStandardPucAndMappings() {
    const accountsData: Array<{ code: string; name: string; type: any; purpose: DbPurpose }> = [
      { code: '110505', name: 'Caja General', type: 'ASSET', purpose: 'CASH' },
      { code: '111005', name: 'Bancos Nacionales', type: 'ASSET', purpose: 'BANK' },
      { code: '130505', name: 'Clientes Nacionales', type: 'ASSET', purpose: 'CUSTOMERS' },
      { code: '143501', name: 'Inventario Medicamentos', type: 'ASSET', purpose: 'INVENTORY' },
      { code: '220505', name: 'Proveedores Nacionales', type: 'LIABILITY', purpose: 'SUPPLIERS' },
      { code: '240805', name: 'IVA Generado', type: 'LIABILITY', purpose: 'VAT_OUTPUT' },
      { code: '240810', name: 'IVA Descontable', type: 'ASSET', purpose: 'VAT_INPUT' },
      { code: '413501', name: 'Ventas Gravadas', type: 'INCOME', purpose: 'SALES_TAXED' },
      { code: '413502', name: 'Ventas Excluidas', type: 'INCOME', purpose: 'SALES_EXCLUDED' },
      { code: '417506', name: 'Descuentos en Ventas', type: 'INCOME', purpose: 'SALES_DISCOUNTS' },
      { code: '417505', name: 'Devoluciones en Ventas', type: 'INCOME', purpose: 'SALES_RETURNS' },
      {
        code: '613501',
        name: 'Costo de Ventas Medicamentos',
        type: 'COST',
        purpose: 'COST_OF_SALES',
      },
    ];

    for (const acc of accountsData) {
      const created = await prisma.account.create({
        data: {
          code: acc.code,
          name: acc.name,
          type: acc.type,
          level: 1,
          allowsMovement: true,
          isActive: true,
        },
      });

      await prisma.companyAccountingMapping.create({
        data: {
          purpose: acc.purpose,
          accountId: created.id,
          status: 'ACTIVE',
          effectiveFrom: new Date('2020-01-01'),
        },
      });
    }
  }

  describe('RF-033: Notas Crédito (Devoluciones en Ventas a Clientes)', () => {
    it('expone returnStatus (NONE, PARTIAL, TOTAL y vuelta a NONE al anular) en GET /api/v1/sales', async () => {
      await setupStandardPucAndMappings();
      const location = await prisma.location.findFirstOrThrow();

      const customer = await prisma.customer.create({
        data: {
          documentType: 'CC',
          documentNumber: '1098765499',
          name: 'Cliente Historial Devoluciones',
        },
      });

      const category = await prisma.category.create({
        data: { name: 'Medicamentos Historial' },
      });

      const product = await prisma.product.create({
        data: {
          inventoryControlMode: 'LOT_EXPIRY',
          code: 'PROD-HIST-DEV',
          name: 'Loratadina 10mg',
          basePrice: 10000,
          baseCost: 5000,
          categoryId: category.id,
        },
      });

      const lot = await prisma.inventoryLot.create({
        data: {
          controlMode: 'LOT_EXPIRY',
          productId: product.id,
          locationId: location.id,
          lotNumber: 'LOT-HIST-01',
          expirationDate: new Date('2028-12-31'),
          currentQuantity: 8,
          isActive: true,
        },
      });

      const sale = await prisma.sale.create({
        data: {
          invoiceNumber: 'FAC-HIST-001',
          customerId: customer.id,
          status: 'COMPLETED',
          subtotal: 20000,
          taxTotal: 3800,
          discountTotal: 0,
          total: 23800,
          paymentMethod: 'EFECTIVO',
          createdById: adminUserId,
        },
      });

      const saleLine = await prisma.saleLine.create({
        data: {
          saleId: sale.id,
          productId: product.id,
          quantityCommercial: 2,
          quantityBaseUnits: 2,
          unitPrice: 10000,
          subtotal: 20000,
          taxRate: 19,
          taxAmount: 3800,
          total: 23800,
          presentationFactorHistorical: 1,
        },
      });

      await prisma.saleLotAllocation.create({
        data: {
          saleId: sale.id,
          saleLineId: saleLine.id,
          lotId: lot.id,
          quantityBaseUnits: 2,
        },
      });

      await prisma.cashMovement.create({
        data: {
          movementType: 'INGRESO_MANUAL',
          amount: new Prisma.Decimal(100000),
          paymentMethod: 'EFECTIVO',
          reason: 'Saldo inicial caja',
          balanceAfter: new Prisma.Decimal(100000),
          createdByUserId: adminUserId,
        },
      });

      // 1. Sin devoluciones -> NONE
      const resNone = await request(app.getHttpServer())
        .get('/api/v1/sales?invoiceNumber=FAC-HIST-001')
        .set('Cookie', cookie)
        .expect(200);
      expect(resNone.body.items[0]).toMatchObject({
        id: sale.id,
        returnStatus: 'NONE',
        confirmedCreditNotesCount: 0,
        returnedTotal: 0,
      });

      // 2. Devolución parcial (1 de 2 unidades) -> PARTIAL
      const nc1 = await creditNotesService.createCreditNote(
        sale.id,
        {
          saleId: sale.id,
          reason: 'Devolución parcial de prueba',
          restock: true,
          refundMethod: 'EFECTIVO',
          items: [{ saleLineId: saleLine.id, quantityCommercial: 1 }],
        },
        adminUserId,
        randomUUID(),
      );

      const resPartial = await request(app.getHttpServer())
        .get('/api/v1/sales?invoiceNumber=FAC-HIST-001')
        .set('Cookie', cookie)
        .expect(200);
      expect(resPartial.body.items[0]).toMatchObject({
        id: sale.id,
        returnStatus: 'PARTIAL',
        confirmedCreditNotesCount: 1,
        returnedTotal: 11900,
      });

      // 3. Devolución de la unidad restante (2 de 2 unidades) -> TOTAL
      const nc2 = await creditNotesService.createCreditNote(
        sale.id,
        {
          saleId: sale.id,
          reason: 'Devolución restante de prueba',
          restock: true,
          refundMethod: 'EFECTIVO',
          items: [{ saleLineId: saleLine.id, quantityCommercial: 1 }],
        },
        adminUserId,
        randomUUID(),
      );

      const resTotal = await request(app.getHttpServer())
        .get('/api/v1/sales?invoiceNumber=FAC-HIST-001')
        .set('Cookie', cookie)
        .expect(200);
      expect(resTotal.body.items[0]).toMatchObject({
        id: sale.id,
        returnStatus: 'TOTAL',
        confirmedCreditNotesCount: 2,
        returnedTotal: 23800,
      });

      // 4. Al anular ambas notas crédito -> vuelve a NONE
      await creditNotesService.cancelCreditNote(nc1.id, 'Anulación NC 1', adminUserId);
      await creditNotesService.cancelCreditNote(nc2.id, 'Anulación NC 2', adminUserId);

      const resAfterCancel = await request(app.getHttpServer())
        .get('/api/v1/sales?invoiceNumber=FAC-HIST-001')
        .set('Cookie', cookie)
        .expect(200);
      expect(resAfterCancel.body.items[0]).toMatchObject({
        id: sale.id,
        returnStatus: 'NONE',
        confirmedCreditNotesCount: 0,
        returnedTotal: 0,
      });
    });

    it('crea nota crédito con reintegro a inventario (restock), egreso de caja y asiento contable balanceado', async () => {
      await setupStandardPucAndMappings();
      const location = await prisma.location.findFirstOrThrow();

      const customer = await prisma.customer.create({
        data: {
          documentType: 'CC',
          documentNumber: '1098765432',
          name: 'Carlos Ruiz Devolución',
        },
      });

      const category = await prisma.category.create({
        data: { name: 'Medicamentos Test' },
      });

      const product = await prisma.product.create({
        data: {
          inventoryControlMode: 'LOT_EXPIRY',
          code: 'PROD-DEV-01',
          name: 'Acetaminofén 500mg',
          basePrice: 10000,
          baseCost: 5000,
          categoryId: category.id,
        },
      });

      const lot = await prisma.inventoryLot.create({
        data: {
          controlMode: 'LOT_EXPIRY',
          productId: product.id,
          locationId: location.id,
          lotNumber: 'LOT-DEV-01',
          expirationDate: new Date('2028-12-31'),
          currentQuantity: 8, // quedan 8 tras haber vendido 2
          isActive: true,
        },
      });

      const sale = await prisma.sale.create({
        data: {
          invoiceNumber: 'FAC-DEV-001',
          customerId: customer.id,
          status: 'CONFIRMED',
          subtotal: 20000,
          taxTotal: 3800,
          discountTotal: 0,
          total: 23800,
          paymentMethod: 'EFECTIVO',
          createdById: adminUserId,
        },
      });

      const saleLine = await prisma.saleLine.create({
        data: {
          saleId: sale.id,
          productId: product.id,
          quantityCommercial: 2,
          quantityBaseUnits: 2,
          unitPrice: 10000,
          subtotal: 20000,
          taxRate: 19,
          taxAmount: 3800,
          total: 23800,
          presentationFactorHistorical: 1,
        },
      });

      await prisma.saleLotAllocation.create({
        data: {
          saleId: sale.id,
          saleLineId: saleLine.id,
          lotId: lot.id,
          quantityBaseUnits: 2,
        },
      });

      // Crear saldo previo en caja
      await prisma.cashMovement.create({
        data: {
          movementType: 'INGRESO_MANUAL',
          amount: new Prisma.Decimal(50000),
          paymentMethod: 'EFECTIVO',
          reason: 'Apertura de caja',
          balanceAfter: new Prisma.Decimal(50000),
          createdByUserId: adminUserId,
        },
      });

      // Ejecutar creación de Nota Crédito para 1 unidad con reintegro a inventario
      const nc = await creditNotesService.createCreditNote(
        sale.id,
        {
          saleId: sale.id,
          reason: 'Medicamento con empaque deteriorado',
          restock: true,
          refundMethod: 'EFECTIVO',
          items: [
            {
              saleLineId: saleLine.id,
              quantityCommercial: 1,
            },
          ],
        },
        adminUserId,
        randomUUID(),
      );

      expect(nc).toBeDefined();
      expect(nc.creditNoteNumber).toMatch(/^NC-\d{6}$/);
      expect(Number(nc.total)).toBe(11900); // 10000 + 19% IVA = 11900
      expect(Number(nc.subtotal)).toBe(10000);
      expect(Number(nc.taxTotal)).toBe(1900);
      expect(nc.lines).toHaveLength(1);

      // 1. Verificar lote: debe haber incrementado de 8 a 9
      const reloadedLot = await prisma.inventoryLot.findUniqueOrThrow({ where: { id: lot.id } });
      expect(reloadedLot.currentQuantity).toBe(9);

      // 2. Verificar movimiento de inventario kardex
      const mov = await prisma.inventoryMovement.findFirst({
        where: {
          referenceDocumentType: 'CREDIT_NOTE',
          lotId: lot.id,
        },
      });
      expect(mov).not.toBeNull();
      expect(mov!.movementType).toBe('ENTRADA_DEVOLUCION_VENTA');
      expect(mov!.quantityBaseUnits).toBe(1);
      expect(mov!.balanceAfterBaseUnits).toBe(9);

      // 3. Verificar movimiento de caja: egreso
      const cashMov = await prisma.cashMovement.findFirst({
        where: {
          referenceDocumentType: 'CREDIT_NOTE',
          referenceDocumentId: nc.creditNoteNumber,
        },
      });
      expect(cashMov).not.toBeNull();
      expect(cashMov!.amount.toFixed(2)).toBe('11900.00');

      // 4. Verificar asiento contable en partida doble
      const entry = await prisma.journalEntry.findFirst({
        where: {
          sourceType: 'CREDIT_NOTE',
          sourceId: nc.id,
        },
        include: {
          lines: {
            include: { account: true },
          },
        },
      });

      expect(entry).not.toBeNull();
      expect(entry!.status).toBe('POSTED');
      expect(
        await prisma.auditEvent.count({
          where: { action: 'sales:credit_note_confirmed', entityId: nc.id },
        }),
      ).toBe(1);

      let totalDebits = 0;
      let totalCredits = 0;
      for (const line of entry!.lines) {
        totalDebits += Number(line.debit);
        totalCredits += Number(line.credit);
      }
      expect(totalDebits).toBeGreaterThan(0);
      expect(totalDebits).toBeCloseTo(totalCredits, 2);

      // Comprobar cuentas específicas en el asiento:
      const codes = entry!.lines.map((l) => l.account.code);
      expect(codes).toContain('417505'); // Devoluciones en Ventas (Débito)
      expect(codes).toContain('240805'); // IVA (Débito compensatorio)
      expect(codes).toContain('110505'); // Caja (Crédito)
      expect(codes).toContain('143501'); // Inventario reintegrado (Débito)
      expect(codes).toContain('613501'); // Reversión Costo de Ventas (Crédito)
    });

    it('rechaza devolución cuando la cantidad supera lo vendido', async () => {
      await setupStandardPucAndMappings();
      const customer = await prisma.customer.create({
        data: { documentType: 'CC', documentNumber: '1112223334', name: 'Cliente Error' },
      });
      const category = await prisma.category.create({ data: { name: 'Genéricos' } });
      const product = await prisma.product.create({
        data: {
          inventoryControlMode: 'LOT_EXPIRY',
          code: 'PROD-ERR-01',
          name: 'Ibuprofeno 400mg',
          basePrice: 5000,
          baseCost: 2000,
          categoryId: category.id,
        },
      });
      const sale = await prisma.sale.create({
        data: {
          invoiceNumber: 'FAC-ERR-001',
          customerId: customer.id,
          status: 'CONFIRMED',
          subtotal: 5000,
          taxTotal: 0,
          discountTotal: 0,
          total: 5000,
          paymentMethod: 'EFECTIVO',
          createdById: adminUserId,
        },
      });
      const saleLine = await prisma.saleLine.create({
        data: {
          saleId: sale.id,
          productId: product.id,
          quantityCommercial: 1,
          quantityBaseUnits: 1,
          unitPrice: 5000,
          subtotal: 5000,
          taxRate: 0,
          taxAmount: 0,
          total: 5000,
        },
      });

      await expect(
        creditNotesService.createCreditNote(
          sale.id,
          {
            saleId: sale.id,
            reason: 'Intento de devolver más de lo comprado',
            restock: false,
            items: [{ saleLineId: saleLine.id, quantityCommercial: 5 }],
          },
          adminUserId,
          randomUUID(),
        ),
      ).rejects.toThrow('excede el saldo disponible');
    });
  });

  describe('AUD-002: Anulación de ventas con notas crédito', () => {
    async function confirmCashSaleOfTwoUnits(code: string) {
      await setupStandardPucAndMappings();
      await prisma.customer.create({
        data: {
          documentType: 'CC',
          documentNumber: '222222222222',
          name: 'Consumidor Final',
          isDefault: true,
          isActive: true,
        },
      });
      // Saldo suficiente para que el control de caja no oculte una devolución duplicada
      await prisma.cashMovement.create({
        data: {
          movementType: 'APERTURA',
          amount: new Prisma.Decimal(100000),
          paymentMethod: 'EFECTIVO',
          reason: 'Apertura de caja',
          balanceAfter: new Prisma.Decimal(100000),
          createdByUserId: adminUserId,
        },
      });
      const location = await prisma.location.findFirstOrThrow();
      const category = await prisma.category.create({ data: { name: `Categoría ${code}` } });
      const product = await prisma.product.create({
        data: {
          inventoryControlMode: 'LOT_EXPIRY',
          code,
          name: `Producto ${code}`,
          basePrice: 10000,
          baseCost: 5000,
          categoryId: category.id,
        },
      });
      const presentation = await prisma.productPresentation.create({
        data: {
          productId: product.id,
          name: 'Unidad',
          conversionFactor: 1,
          price: new Prisma.Decimal('10000.00'),
          cost: new Prisma.Decimal('5000.00'),
          isDefault: true,
        },
      });
      const lot = await prisma.inventoryLot.create({
        data: {
          controlMode: 'LOT_EXPIRY',
          productId: product.id,
          locationId: location.id,
          lotNumber: `LOT-${code}`,
          expirationDate: new Date('2028-12-31'),
          currentQuantity: 10,
          isActive: true,
        },
      });

      const saleRes = await request(app.getHttpServer())
        .post('/api/v1/sales/confirm')
        .set('Idempotency-Key', randomUUID())
        .set('Cookie', cookie)
        .send({
          paymentMethod: 'EFECTIVO',
          items: [
            { productId: product.id, presentationId: presentation.id, quantityCommercial: 2 },
          ],
        });
      expect(saleRes.status, JSON.stringify(saleRes.body)).toBe(201);

      const saleLine = await prisma.saleLine.findFirstOrThrow({
        where: { saleId: saleRes.body.id },
      });
      return { saleId: saleRes.body.id as string, saleLineId: saleLine.id, lotId: lot.id };
    }

    function returnOneUnit(saleId: string, saleLineId: string) {
      return creditNotesService.createCreditNote(
        saleId,
        {
          saleId,
          reason: 'Devolución parcial de una unidad',
          restock: true,
          items: [{ saleLineId, quantityCommercial: 1 }],
        },
        adminUserId,
        randomUUID(),
      );
    }

    it('rechaza anular una venta que ya tiene notas crédito sin alterar inventario, caja ni contabilidad', async () => {
      const { saleId, saleLineId, lotId } = await confirmCashSaleOfTwoUnits('PROD-AUD002-A');
      await returnOneUnit(saleId, saleLineId);

      const lotBefore = await prisma.inventoryLot.findUniqueOrThrow({ where: { id: lotId } });
      expect(lotBefore.currentQuantity).toBe(9);
      const cashMovementsBefore = await prisma.cashMovement.count();
      const journalEntriesBefore = await prisma.journalEntry.count();
      const statusBefore = (await prisma.sale.findUniqueOrThrow({ where: { id: saleId } })).status;

      const cancelRes = await request(app.getHttpServer())
        .post(`/api/v1/sales/${saleId}/cancel`)
        .set('Cookie', cookie)
        .send({ reason: 'Intento de anular venta con devolución previa' });

      expect(cancelRes.status).toBe(409);
      expect(cancelRes.body.message).toMatch(/nota\(s\) crédito/);
      expect((await prisma.sale.findUniqueOrThrow({ where: { id: saleId } })).status).toBe(
        statusBefore,
      );
      expect(
        (await prisma.inventoryLot.findUniqueOrThrow({ where: { id: lotId } })).currentQuantity,
      ).toBe(9);
      expect(await prisma.cashMovement.count()).toBe(cashMovementsBefore);
      expect(await prisma.journalEntry.count()).toBe(journalEntriesBefore);
    });

    it('anulación y nota crédito simultáneas: solo una se aplica y el inventario no se reintegra dos veces', async () => {
      const { saleId, saleLineId, lotId } = await confirmCashSaleOfTwoUnits('PROD-AUD002-B');

      const [cancelResult, creditNoteResult] = await Promise.allSettled([
        request(app.getHttpServer())
          .post(`/api/v1/sales/${saleId}/cancel`)
          .set('Cookie', cookie)
          .send({ reason: 'Anulación concurrente con devolución' }),
        returnOneUnit(saleId, saleLineId),
      ]);

      expect(cancelResult.status).toBe('fulfilled');
      const cancelStatus = cancelResult.status === 'fulfilled' ? cancelResult.value.status : 0;
      const cancelled = cancelStatus === 200;
      const creditNoteApplied = creditNoteResult.status === 'fulfilled';

      expect(cancelled !== creditNoteApplied).toBe(true);
      const lot = await prisma.inventoryLot.findUniqueOrThrow({ where: { id: lotId } });
      expect(lot.currentQuantity).toBe(cancelled ? 10 : 9);
      expect(await prisma.creditNote.count({ where: { saleId } })).toBe(creditNoteApplied ? 1 : 0);
    });
  });

  describe('AUD-007: montos, lotes y efectos financieros de la nota crédito', () => {
    let productId: string;
    let presentationId: string;
    let soonLotId: string;
    let lateLotId: string;
    let customerId: string;

    beforeEach(async () => {
      await setupStandardPucAndMappings();
      await prisma.customer.create({
        data: {
          documentType: 'CC',
          documentNumber: '222222222222',
          name: 'Consumidor Final',
          isDefault: true,
          isActive: true,
        },
      });
      const customer = await prisma.customer.create({
        data: { documentType: 'CC', documentNumber: '1099887766', name: 'Cliente Crédito' },
      });
      customerId = customer.id;
      await prisma.cashMovement.create({
        data: {
          movementType: 'APERTURA',
          amount: new Prisma.Decimal(100000),
          paymentMethod: 'EFECTIVO',
          reason: 'Apertura de caja',
          balanceAfter: new Prisma.Decimal(100000),
          createdByUserId: adminUserId,
        },
      });

      const location = await prisma.location.findFirstOrThrow();
      const category = await prisma.category.create({ data: { name: 'Categoría AUD-007' } });
      const product = await prisma.product.create({
        data: {
          inventoryControlMode: 'LOT_EXPIRY',
          code: 'AUD007',
          name: 'Producto AUD-007',
          basePrice: 10000,
          baseCost: 5000,
          categoryId: category.id,
        },
      });
      productId = product.id;
      const presentation = await prisma.productPresentation.create({
        data: {
          productId,
          name: 'Unidad',
          conversionFactor: 1,
          price: new Prisma.Decimal('10000.00'),
          cost: new Prisma.Decimal('5000.00'),
          isDefault: true,
        },
      });
      presentationId = presentation.id;
      // FEFO: la venta toma primero 1 unidad del lote que vence antes y el resto del otro
      soonLotId = (
        await prisma.inventoryLot.create({
          data: {
            controlMode: 'LOT_EXPIRY',
            productId,
            locationId: location.id,
            lotNumber: 'LOT-SOON',
            expirationDate: new Date('2027-06-30'),
            currentQuantity: 1,
          },
        })
      ).id;
      lateLotId = (
        await prisma.inventoryLot.create({
          data: {
            controlMode: 'LOT_EXPIRY',
            productId,
            locationId: location.id,
            lotNumber: 'LOT-LATE',
            expirationDate: new Date('2028-12-31'),
            currentQuantity: 10,
          },
        })
      ).id;
    });

    async function confirmSale(payload: Record<string, unknown>) {
      const res = await request(app.getHttpServer())
        .post('/api/v1/sales/confirm')
        .set('Idempotency-Key', randomUUID())
        .set('Cookie', cookie)
        .send(payload);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const saleLine = await prisma.saleLine.findFirstOrThrow({ where: { saleId: res.body.id } });
      return { saleId: res.body.id as string, saleLineId: saleLine.id };
    }

    function postCreditNote(saleId: string, body: Record<string, unknown>) {
      return request(app.getHttpServer())
        .post(`/api/v1/sales/${saleId}/credit-notes`)
        .set('Idempotency-Key', randomUUID())
        .set('Cookie', cookie)
        .send({ saleId, reason: 'Devolución de cliente', ...body });
    }

    it('reembolsa el valor neto del descuento aplicado en la venta', async () => {
      const { saleId, saleLineId } = await confirmSale({
        paymentMethod: 'EFECTIVO',
        items: [{ productId, presentationId, quantityCommercial: 2, discount: 2000 }],
      });

      const res = await postCreditNote(saleId, {
        refundMethod: 'EFECTIVO',
        restock: true,
        items: [{ saleLineId, quantityCommercial: 1 }],
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body.total).toBe(9000);

      const refund = await prisma.cashMovement.findFirstOrThrow({
        where: { referenceDocumentType: 'CREDIT_NOTE' },
      });
      expect(Number(refund.amount)).toBe(9000);

      // La segunda unidad devuelve exactamente el resto: nunca más que lo cobrado
      const second = await postCreditNote(saleId, {
        refundMethod: 'EFECTIVO',
        restock: true,
        items: [{ saleLineId, quantityCommercial: 1 }],
      });
      expect(second.status, JSON.stringify(second.body)).toBe(201);
      expect(second.body.total).toBe(9000);
    });

    it('reintegra cada unidad al lote del que salió, no todo al primero', async () => {
      const { saleId, saleLineId } = await confirmSale({
        paymentMethod: 'EFECTIVO',
        items: [{ productId, presentationId, quantityCommercial: 3 }],
      });
      expect(
        (await prisma.inventoryLot.findUniqueOrThrow({ where: { id: soonLotId } })).currentQuantity,
      ).toBe(0);
      expect(
        (await prisma.inventoryLot.findUniqueOrThrow({ where: { id: lateLotId } })).currentQuantity,
      ).toBe(8);

      const res = await postCreditNote(saleId, {
        refundMethod: 'EFECTIVO',
        restock: true,
        items: [{ saleLineId, quantityCommercial: 3 }],
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);

      expect(
        (await prisma.inventoryLot.findUniqueOrThrow({ where: { id: soonLotId } })).currentQuantity,
      ).toBe(1);
      expect(
        (await prisma.inventoryLot.findUniqueOrThrow({ where: { id: lateLotId } })).currentQuantity,
      ).toBe(10);

      const movements = await prisma.inventoryMovement.findMany({
        where: { referenceDocumentType: 'CREDIT_NOTE' },
        orderBy: { quantityBaseUnits: 'asc' },
      });
      expect(movements.map((m) => [m.lotId, m.quantityBaseUnits, m.referenceDocumentId])).toEqual([
        [soonLotId, 1, res.body.creditNoteNumber],
        [lateLotId, 2, res.body.creditNoteNumber],
      ]);
    });

    it('devuelve por transferencia desde la cuenta bancaria de la venta, sin tocar caja', async () => {
      const bank = await prisma.bankAccount.create({
        data: {
          bankName: 'Banco NC',
          accountType: 'AHORROS',
          accountNumber: 'NC-001',
          name: 'Recaudos NC',
          createdById: adminUserId,
        },
      });
      const { saleId, saleLineId } = await confirmSale({
        paymentMethod: 'TRANSFERENCIA',
        bankAccountId: bank.id,
        items: [{ productId, presentationId, quantityCommercial: 2 }],
      });
      const cashBefore = await prisma.cashMovement.count();

      const res = await postCreditNote(saleId, {
        restock: true,
        items: [{ saleLineId, quantityCommercial: 1 }],
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body.refundMethod).toBe('TRANSFERENCIA');

      expect(await prisma.cashMovement.count()).toBe(cashBefore);
      const withdrawal = await prisma.bankMovement.findFirstOrThrow({
        where: {
          referenceDocumentType: 'CREDIT_NOTE',
          referenceDocumentId: res.body.creditNoteNumber,
        },
      });
      expect(withdrawal.movementType).toBe('WITHDRAWAL');
      expect(Number(withdrawal.amount)).toBe(10000);
      const account = await prisma.bankAccount.findUniqueOrThrow({ where: { id: bank.id } });
      expect(account.currentBalance.toString()).toBe('10000');
    });

    it('en crédito reduce total y saldo de la cartera y conserva saldo = total - abonado', async () => {
      const { saleId, saleLineId } = await confirmSale({
        paymentMethod: 'CREDITO',
        customerId,
        items: [{ productId, presentationId, quantityCommercial: 2 }],
      });
      const receivable = await prisma.receivable.findUniqueOrThrow({ where: { saleId } });
      await voucherPayment(app.getHttpServer(), 'RECEIVABLE', receivable.id)
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .send({ amount: 5000, paymentMethod: 'EFECTIVO' })
        .expect(201);

      const res = await postCreditNote(saleId, {
        refundMethod: 'CREDITO_CARTERA',
        restock: true,
        items: [{ saleLineId, quantityCommercial: 1 }],
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);

      const after = await prisma.receivable.findUniqueOrThrow({ where: { id: receivable.id } });
      expect(after.totalAmount.toString()).toBe('10000');
      expect(after.amountPaid.toString()).toBe('5000');
      expect(after.balance.toString()).toBe('5000');
      expect(after.status).toBe('PENDIENTE');
    });

    it('revierte el costo con que se vendió aunque el costo del producto haya cambiado', async () => {
      const { saleId, saleLineId } = await confirmSale({
        paymentMethod: 'EFECTIVO',
        items: [{ productId, presentationId, quantityCommercial: 2 }],
      });
      const saleLine = await prisma.saleLine.findUniqueOrThrow({ where: { id: saleLineId } });
      expect(saleLine.unitCostBase?.toString()).toBe('5000');

      await prisma.product.update({ where: { id: productId }, data: { baseCost: 7000 } });

      const res = await postCreditNote(saleId, {
        refundMethod: 'EFECTIVO',
        restock: true,
        items: [{ saleLineId, quantityCommercial: 1 }],
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);

      const entry = await prisma.journalEntry.findFirstOrThrow({
        where: { sourceType: 'CREDIT_NOTE', sourceId: res.body.id },
        include: { lines: { include: { account: true } } },
      });
      const cogs = entry.lines.find((l) => l.account.code === '613501');
      expect(cogs?.credit.toString()).toBe('5000');
      const inventory = entry.lines.find((l) => l.account.code === '143501');
      expect(inventory?.debit.toString()).toBe('5000');
    });

    describe('autorización, validación e idempotencia', () => {
      async function cashSaleOfTwo() {
        return confirmSale({
          paymentMethod: 'EFECTIVO',
          items: [{ productId, presentationId, quantityCommercial: 2 }],
        });
      }

      it('exige el permiso de notas crédito: un cajero con sales:create recibe 403', async () => {
        const { saleId, saleLineId } = await cashSaleOfTwo();
        const admin = await prisma.user.findUniqueOrThrow({ where: { id: adminUserId } });
        const cashier = await prisma.user.create({
          data: { username: 'cajero_nc', passwordHash: admin.passwordHash, isActive: true },
        });
        const cajeroRole = await prisma.role.findUniqueOrThrow({ where: { name: 'cajero' } });
        await prisma.userRole.create({ data: { userId: cashier.id, roleId: cajeroRole.id } });
        const login = await auth.login('cajero_nc', 'AdminPassword#2026');

        await request(app.getHttpServer())
          .post(`/api/v1/sales/${saleId}/credit-notes`)
          .set('Idempotency-Key', randomUUID())
          .set('Cookie', `${SESSION_COOKIE_NAME}=${login.rawToken}`)
          .send({ saleId, reason: 'Devolución', items: [{ saleLineId, quantityCommercial: 1 }] })
          .expect(403);
        expect(await prisma.creditNote.count()).toBe(0);
      });

      it('exige Idempotency-Key', async () => {
        const { saleId, saleLineId } = await cashSaleOfTwo();
        await request(app.getHttpServer())
          .post(`/api/v1/sales/${saleId}/credit-notes`)
          .set('Cookie', cookie)
          .send({ saleId, reason: 'Devolución', items: [{ saleLineId, quantityCommercial: 1 }] })
          .expect(400);
        expect(await prisma.creditNote.count()).toBe(0);
      });

      it('valida el cuerpo antes de tocar inventario o dinero', async () => {
        const { saleId, saleLineId } = await cashSaleOfTwo();
        for (const body of [
          { reason: 'Devolución', items: [{ saleLineId, quantityCommercial: 'uno' }] },
          { reason: '   ', items: [{ saleLineId, quantityCommercial: 1 }] },
          { reason: 'Devolución', items: [{ saleLineId: 'no-es-uuid', quantityCommercial: 1 }] },
          { reason: 'Devolución', restock: 'si', items: [{ saleLineId, quantityCommercial: 1 }] },
        ]) {
          const res = await postCreditNote(saleId, body);
          expect(res.status, JSON.stringify(body)).toBe(400);
        }
        expect(await prisma.creditNote.count()).toBe(0);
      });

      it('un reintento con la misma clave devuelve la misma nota sin duplicar devolución ni reembolso', async () => {
        const { saleId, saleLineId } = await cashSaleOfTwo();
        const key = randomUUID();
        const send = () =>
          request(app.getHttpServer())
            .post(`/api/v1/sales/${saleId}/credit-notes`)
            .set('Idempotency-Key', key)
            .set('Cookie', cookie)
            .send({
              saleId,
              reason: 'Devolución',
              refundMethod: 'EFECTIVO',
              items: [{ saleLineId, quantityCommercial: 1 }],
            });

        const [first, second] = await Promise.all([send(), send()]);
        const third = await send();
        expect(first.status, JSON.stringify(first.body)).toBe(201);
        expect(second.status, JSON.stringify(second.body)).toBe(201);
        expect(third.status).toBe(201);
        expect(second.body.id).toBe(first.body.id);
        expect(third.body.id).toBe(first.body.id);

        expect(await prisma.creditNote.count()).toBe(1);
        expect(
          await prisma.cashMovement.count({ where: { referenceDocumentType: 'CREDIT_NOTE' } }),
        ).toBe(1);
      });

      it('la misma clave con otro contenido es un conflicto', async () => {
        const { saleId, saleLineId } = await cashSaleOfTwo();
        const key = randomUUID();
        const body = {
          saleId,
          reason: 'Devolución',
          items: [{ saleLineId, quantityCommercial: 1 }],
        };
        await request(app.getHttpServer())
          .post(`/api/v1/sales/${saleId}/credit-notes`)
          .set('Idempotency-Key', key)
          .set('Cookie', cookie)
          .send(body)
          .expect(201);
        await request(app.getHttpServer())
          .post(`/api/v1/sales/${saleId}/credit-notes`)
          .set('Idempotency-Key', key)
          .set('Cookie', cookie)
          .send({ ...body, reason: 'Otro motivo' })
          .expect(409);
        expect(await prisma.creditNote.count()).toBe(1);
      });
    });

    it('rechaza abonar a cartera más que el saldo pendiente en vez de perder el excedente', async () => {
      const { saleId, saleLineId } = await confirmSale({
        paymentMethod: 'CREDITO',
        customerId,
        items: [{ productId, presentationId, quantityCommercial: 2 }],
      });
      const receivable = await prisma.receivable.findUniqueOrThrow({ where: { saleId } });
      await voucherPayment(app.getHttpServer(), 'RECEIVABLE', receivable.id)
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .send({ amount: 15000, paymentMethod: 'EFECTIVO' })
        .expect(201);
      const lateBefore = await prisma.inventoryLot.findUniqueOrThrow({ where: { id: lateLotId } });

      const res = await postCreditNote(saleId, {
        refundMethod: 'CREDITO_CARTERA',
        restock: true,
        items: [{ saleLineId, quantityCommercial: 1 }],
      });
      expect(res.status).toBe(409);

      expect(await prisma.creditNote.count()).toBe(0);
      const after = await prisma.receivable.findUniqueOrThrow({ where: { id: receivable.id } });
      expect(after.balance.toString()).toBe('5000');
      const lateAfter = await prisma.inventoryLot.findUniqueOrThrow({ where: { id: lateLotId } });
      expect(lateAfter.currentQuantity).toBe(lateBefore.currentQuantity);
    });
  });

  describe('RF-033: Notas Débito (Devoluciones en Compras a Proveedores)', () => {
    it('crea nota débito a proveedor descontando inventario, reduciendo cuenta por pagar y asiento contable balanceado', async () => {
      await setupStandardPucAndMappings();
      const location = await prisma.location.findFirstOrThrow();

      const supplier = await prisma.supplier.create({
        data: {
          taxId: '900987654-1',
          name: 'Laboratorios Farmacéuticos Andinos SAS',
        },
      });

      const category = await prisma.category.create({ data: { name: 'Inyectables' } });
      const product = await prisma.product.create({
        data: {
          inventoryControlMode: 'LOT_EXPIRY',
          code: 'PROD-PUR-01',
          name: 'Diclofenaco 75mg Ampolla',
          basePrice: 8000,
          baseCost: 4000,
          categoryId: category.id,
        },
      });

      const lot = await prisma.inventoryLot.create({
        data: {
          controlMode: 'LOT_EXPIRY',
          productId: product.id,
          locationId: location.id,
          lotNumber: 'LOT-PUR-01',
          expirationDate: new Date('2029-06-30'),
          currentQuantity: 10,
          isActive: true,
        },
      });

      const purchase = await prisma.purchase.create({
        data: {
          supplierId: supplier.id,
          invoiceNumber: 'FAC-PROV-999',
          status: 'RECEIVED',
          purchaseDate: new Date('2026-10-01'),
          totalAmount: 40000,
          receivedByUserId: adminUserId,
        },
      });

      const purchaseLine = await prisma.purchaseLine.create({
        data: {
          purchaseId: purchase.id,
          productId: product.id,
          lotId: lot.id,
          quantityCommercial: 10,
          quantityBaseUnits: 10,
          unitCost: 4000,
          subtotal: 40000,
          lotNumber: 'LOT-PUR-01',
          expirationDate: new Date('2029-06-30'),
        },
      });

      const payable = await prisma.payable.create({
        data: {
          purchaseId: purchase.id,
          supplierId: supplier.id,
          totalAmount: 40000,
          balance: 40000,
          status: 'PENDIENTE',
          dueDate: new Date('2026-11-01'),
        },
      });

      // Crear Nota Débito por 3 unidades defectuosas
      const nd = await debitNotesService.createDebitNote(
        purchase.id,
        {
          purchaseId: purchase.id,
          reason: 'Ampollas con rotura de empaque primario',
          items: [
            {
              purchaseLineId: purchaseLine.id,
              quantityCommercial: 3,
            },
          ],
        },
        adminUserId,
        randomUUID(),
      );

      expect(nd).toBeDefined();
      expect(nd.debitNoteNumber).toMatch(/^ND-\d{6}$/);
      expect(Number(nd.total)).toBe(12000); // 3 * 4000 = 12000
      expect(Number(nd.subtotal)).toBe(12000);

      // 1. Verificar inventario del lote: debe haber disminuido de 10 a 7
      const reloadedLot = await prisma.inventoryLot.findUniqueOrThrow({ where: { id: lot.id } });
      expect(reloadedLot.currentQuantity).toBe(7);

      // 2. Verificar movimiento en Kardex
      const mov = await prisma.inventoryMovement.findFirst({
        where: {
          referenceDocumentType: 'DEBIT_NOTE',
          lotId: lot.id,
        },
      });
      expect(mov).not.toBeNull();
      expect(mov!.movementType).toBe('SALIDA_DEVOLUCION_COMPRA');
      expect(mov!.quantityBaseUnits).toBe(3);
      expect(mov!.balanceAfterBaseUnits).toBe(7);
      expect(mov!.referenceDocumentId).toBe(nd.debitNoteNumber);

      // 3. Verificar cuenta por pagar reducida
      const reloadedPayable = await prisma.payable.findUniqueOrThrow({ where: { id: payable.id } });
      expect(reloadedPayable.balance.toFixed(2)).toBe('28000.00'); // 40000 - 12000 = 28000

      // 4. Verificar asiento contable de Nota Débito
      const entry = await prisma.journalEntry.findFirst({
        where: {
          sourceType: 'DEBIT_NOTE',
          sourceId: nd.id,
        },
        include: {
          lines: {
            include: { account: true },
          },
        },
      });

      expect(entry).not.toBeNull();
      expect(entry!.status).toBe('POSTED');
      expect(
        await prisma.auditEvent.count({
          where: { action: 'purchases:debit_note_confirmed', entityId: nd.id },
        }),
      ).toBe(1);

      let totalDebits = 0;
      let totalCredits = 0;
      for (const line of entry!.lines) {
        totalDebits += Number(line.debit);
        totalCredits += Number(line.credit);
      }
      expect(totalDebits).toBeCloseTo(12000, 2);
      expect(totalDebits).toBeCloseTo(totalCredits, 2);

      const codes = entry!.lines.map((l) => l.account.code);
      expect(codes).toContain('220505'); // Proveedores Nacionales (Débito)
      expect(codes).toContain('143501'); // Inventario reducido (Crédito)
    });

    describe('AUD-009: la nota débito conserva saldo = total - pagado en la cuenta por pagar', () => {
      async function receivedPurchaseWithPayable(amountPaid: number) {
        await setupStandardPucAndMappings();
        const location = await prisma.location.findFirstOrThrow();
        const supplier = await prisma.supplier.create({
          data: { taxId: '900555444-1', name: 'Proveedor AUD-009' },
        });
        const category = await prisma.category.create({ data: { name: 'Categoría AUD-009' } });
        const product = await prisma.product.create({
          data: {
            inventoryControlMode: 'LOT_EXPIRY',
            code: 'AUD009',
            name: 'Producto AUD-009',
            basePrice: 2000,
            baseCost: 1000,
            categoryId: category.id,
          },
        });
        const lot = await prisma.inventoryLot.create({
          data: {
            controlMode: 'LOT_EXPIRY',
            productId: product.id,
            locationId: location.id,
            lotNumber: 'LOT-AUD009',
            expirationDate: new Date('2029-06-30'),
            currentQuantity: 10,
          },
        });
        const purchase = await prisma.purchase.create({
          data: {
            supplierId: supplier.id,
            invoiceNumber: 'FAC-AUD009',
            status: 'RECEIVED',
            purchaseDate: new Date('2026-10-01'),
            totalAmount: 10000,
            receivedByUserId: adminUserId,
          },
        });
        const purchaseLine = await prisma.purchaseLine.create({
          data: {
            purchaseId: purchase.id,
            productId: product.id,
            lotId: lot.id,
            quantityCommercial: 10,
            quantityBaseUnits: 10,
            unitCost: 1000,
            subtotal: 10000,
            lotNumber: 'LOT-AUD009',
            expirationDate: new Date('2029-06-30'),
          },
        });
        const payable = await prisma.payable.create({
          data: {
            purchaseId: purchase.id,
            supplierId: supplier.id,
            totalAmount: 10000,
            amountPaid,
            balance: 10000 - amountPaid,
            status: amountPaid === 10000 ? 'PAGADA' : 'PENDIENTE',
            dueDate: new Date('2026-11-01'),
          },
        });
        const returnUnits = (quantityCommercial: number) =>
          debitNotesService.createDebitNote(
            purchase.id,
            {
              purchaseId: purchase.id,
              reason: 'Unidades defectuosas',
              items: [{ purchaseLineId: purchaseLine.id, quantityCommercial }],
            },
            adminUserId,
            randomUUID(),
          );
        return { payableId: payable.id, lotId: lot.id, returnUnits };
      }

      it('reduce total y saldo juntos y no toca lo pagado', async () => {
        const { payableId, returnUnits } = await receivedPurchaseWithPayable(2000);

        await returnUnits(3);

        const payable = await prisma.payable.findUniqueOrThrow({ where: { id: payableId } });
        expect(payable.totalAmount.toString()).toBe('7000');
        expect(payable.amountPaid.toString()).toBe('2000');
        expect(payable.balance.toString()).toBe('5000');
        expect(payable.status).toBe('PENDIENTE');
      });

      it('marca la cuenta como PAGADA cuando la devolución cubre exactamente el saldo', async () => {
        const { payableId, returnUnits } = await receivedPurchaseWithPayable(7000);

        await returnUnits(3);

        const payable = await prisma.payable.findUniqueOrThrow({ where: { id: payableId } });
        expect(payable.totalAmount.toString()).toBe('7000');
        expect(payable.balance.toString()).toBe('0');
        expect(payable.status).toBe('PAGADA');
      });

      it('rechaza una devolución mayor al saldo pendiente sin mover inventario ni cartera', async () => {
        const { payableId, lotId, returnUnits } = await receivedPurchaseWithPayable(8000);

        await expect(returnUnits(3)).rejects.toThrow(/saldo pendiente/);

        const payable = await prisma.payable.findUniqueOrThrow({ where: { id: payableId } });
        expect(payable.totalAmount.toString()).toBe('10000');
        expect(payable.balance.toString()).toBe('2000');
        const lot = await prisma.inventoryLot.findUniqueOrThrow({ where: { id: lotId } });
        expect(lot.currentQuantity).toBe(10);
        expect(await prisma.debitNote.count()).toBe(0);
      });
    });

    it('bloquea nota débito cuando el inventario del lote es insuficiente para devolver', async () => {
      await setupStandardPucAndMappings();
      const location = await prisma.location.findFirstOrThrow();

      const supplier = await prisma.supplier.create({
        data: { taxId: '900111222-3', name: 'Distribuidor Stock Agotado' },
      });
      const category = await prisma.category.create({ data: { name: 'Pastas' } });
      const product = await prisma.product.create({
        data: {
          inventoryControlMode: 'LOT_EXPIRY',
          code: 'PROD-NO-STOCK',
          name: 'Omeprazol 20mg',
          basePrice: 10000,
          baseCost: 3000,
          categoryId: category.id,
        },
      });
      const lot = await prisma.inventoryLot.create({
        data: {
          controlMode: 'LOT_EXPIRY',
          productId: product.id,
          locationId: location.id,
          lotNumber: 'LOT-EMPTY',
          expirationDate: new Date('2028-12-31'),
          currentQuantity: 1, // Sólo queda 1 en inventario
          isActive: true,
        },
      });
      const purchase = await prisma.purchase.create({
        data: {
          supplierId: supplier.id,
          invoiceNumber: 'FAC-EMPTY-01',
          status: 'RECEIVED',
          purchaseDate: new Date('2026-10-01'),
          totalAmount: 30000,
          receivedByUserId: adminUserId,
        },
      });
      const purchaseLine = await prisma.purchaseLine.create({
        data: {
          purchaseId: purchase.id,
          productId: product.id,
          lotId: lot.id,
          quantityCommercial: 10,
          quantityBaseUnits: 10,
          unitCost: 3000,
          subtotal: 30000,
          lotNumber: 'LOT-EMPTY',
          expirationDate: new Date('2028-12-31'),
        },
      });

      // Intento de devolver 5 unidades cuando sólo queda 1
      await expect(
        debitNotesService.createDebitNote(
          purchase.id,
          {
            purchaseId: purchase.id,
            reason: 'Intento de devolución sin stock disponible',
            items: [{ purchaseLineId: purchaseLine.id, quantityCommercial: 5 }],
          },
          adminUserId,
          randomUUID(),
        ),
      ).rejects.toThrow('Existencias insuficientes en el lote');
    });

    describe('autorización, validación e idempotencia de notas débito', () => {
      async function receivedPurchase(options: { lineQuantity?: number; factor?: number } = {}) {
        const lineQuantity = options.lineQuantity ?? 10;
        const factor = options.factor ?? 1;
        await setupStandardPucAndMappings();
        const location = await prisma.location.findFirstOrThrow();
        const supplier = await prisma.supplier.create({
          data: { taxId: '900777888-1', name: 'Proveedor ND' },
        });
        const category = await prisma.category.create({ data: { name: 'Categoría ND' } });
        const product = await prisma.product.create({
          data: {
            inventoryControlMode: 'LOT_EXPIRY',
            code: 'ND-001',
            name: 'Producto ND',
            basePrice: 2000,
            baseCost: 1000,
            categoryId: category.id,
          },
        });
        const lot = await prisma.inventoryLot.create({
          data: {
            controlMode: 'LOT_EXPIRY',
            productId: product.id,
            locationId: location.id,
            lotNumber: 'LOT-ND',
            expirationDate: new Date('2029-06-30'),
            currentQuantity: lineQuantity * factor,
          },
        });
        const totalAmount = lineQuantity * 1000;
        const purchase = await prisma.purchase.create({
          data: {
            supplierId: supplier.id,
            invoiceNumber: 'FAC-ND',
            status: 'RECEIVED',
            purchaseDate: new Date('2026-10-01'),
            totalAmount,
            receivedByUserId: adminUserId,
          },
        });
        const purchaseLine = await prisma.purchaseLine.create({
          data: {
            purchaseId: purchase.id,
            productId: product.id,
            lotId: lot.id,
            quantityCommercial: lineQuantity,
            quantityBaseUnits: lineQuantity * factor,
            presentationFactorHistorical: factor,
            unitCost: 1000,
            subtotal: totalAmount,
            lotNumber: 'LOT-ND',
            expirationDate: new Date('2029-06-30'),
          },
        });
        await prisma.payable.create({
          data: {
            purchaseId: purchase.id,
            supplierId: supplier.id,
            totalAmount,
            balance: totalAmount,
            status: 'PENDIENTE',
            dueDate: new Date('2026-11-01'),
          },
        });
        return { purchaseId: purchase.id, purchaseLineId: purchaseLine.id, lotId: lot.id };
      }

      function postDebitNote(
        purchaseId: string,
        body: object,
        key: string | null,
        sessionCookie = cookie,
      ) {
        const req = request(app.getHttpServer())
          .post(`/api/v1/purchases/${purchaseId}/debit-notes`)
          .set('Cookie', sessionCookie);
        if (key) req.set('Idempotency-Key', key);
        return req.send(body);
      }

      it('exige el permiso de notas débito: el rol inventario con purchases:receive recibe 403', async () => {
        const { purchaseId, purchaseLineId, lotId } = await receivedPurchase();
        const admin = await prisma.user.findUniqueOrThrow({ where: { id: adminUserId } });
        const stocker = await prisma.user.create({
          data: { username: 'inventario_nd', passwordHash: admin.passwordHash, isActive: true },
        });
        const role = await prisma.role.findUniqueOrThrow({ where: { name: 'inventario' } });
        await prisma.userRole.create({ data: { userId: stocker.id, roleId: role.id } });
        const login = await auth.login('inventario_nd', 'AdminPassword#2026');

        await postDebitNote(
          purchaseId,
          { purchaseId, reason: 'Devolución', items: [{ purchaseLineId, quantityCommercial: 1 }] },
          randomUUID(),
          `${SESSION_COOKIE_NAME}=${login.rawToken}`,
        ).expect(403);
        expect(await prisma.debitNote.count()).toBe(0);
        const lot = await prisma.inventoryLot.findUniqueOrThrow({ where: { id: lotId } });
        expect(lot.currentQuantity).toBe(10);
      });

      it('exige Idempotency-Key', async () => {
        const { purchaseId, purchaseLineId } = await receivedPurchase();
        await postDebitNote(
          purchaseId,
          { purchaseId, reason: 'Devolución', items: [{ purchaseLineId, quantityCommercial: 1 }] },
          null,
        ).expect(400);
        expect(await prisma.debitNote.count()).toBe(0);
      });

      it('valida el cuerpo antes de tocar inventario o cartera', async () => {
        const { purchaseId, purchaseLineId } = await receivedPurchase();
        for (const body of [
          { reason: 'Devolución', items: [{ purchaseLineId, quantityCommercial: 'uno' }] },
          { reason: '   ', items: [{ purchaseLineId, quantityCommercial: 1 }] },
          {
            reason: 'Devolución',
            items: [{ purchaseLineId: 'no-es-uuid', quantityCommercial: 1 }],
          },
          { reason: 'Devolución', items: [] },
          {
            reason: 'Devolución',
            items: [
              { purchaseLineId, quantityCommercial: 1 },
              { purchaseLineId, quantityCommercial: 1 },
            ],
          },
        ]) {
          const res = await postDebitNote(purchaseId, body, randomUUID());
          expect(res.status, JSON.stringify(body)).toBe(400);
        }
        await postDebitNote(
          'no-es-uuid',
          { reason: 'Devolución', items: [{ purchaseLineId, quantityCommercial: 1 }] },
          randomUUID(),
        ).expect(400);
        expect(await prisma.debitNote.count()).toBe(0);
      });

      it('rechaza cantidades que no equivalen a unidades base enteras', async () => {
        const { purchaseId, purchaseLineId, lotId } = await receivedPurchase({ factor: 1 });
        const res = await postDebitNote(
          purchaseId,
          {
            purchaseId,
            reason: 'Devolución',
            items: [{ purchaseLineId, quantityCommercial: 1.5 }],
          },
          randomUUID(),
        );
        expect(res.status).toBe(400);
        expect(res.body.message).toMatch(/unidades base enteras/);
        const lot = await prisma.inventoryLot.findUniqueOrThrow({ where: { id: lotId } });
        expect(lot.currentQuantity).toBe(10);
      });

      it('convierte con el factor histórico de la compra', async () => {
        const { purchaseId, purchaseLineId, lotId } = await receivedPurchase({
          lineQuantity: 2,
          factor: 10,
        });
        const res = await postDebitNote(
          purchaseId,
          {
            purchaseId,
            reason: 'Cajas averiadas',
            items: [{ purchaseLineId, quantityCommercial: 0.7 }],
          },
          randomUUID(),
        );
        // 0.7 × 10 = 7.000000000000001 en coma flotante: sigue siendo 7 unidades base exactas
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        expect(res.body.lines[0].quantityBaseUnits).toBe(7);
        const lot = await prisma.inventoryLot.findUniqueOrThrow({ where: { id: lotId } });
        expect(lot.currentQuantity).toBe(13);
      });

      it('un reintento con la misma clave devuelve la misma nota sin duplicar salida ni ajuste de cartera', async () => {
        const { purchaseId, purchaseLineId, lotId } = await receivedPurchase();
        const key = randomUUID();
        const body = {
          purchaseId,
          reason: 'Devolución',
          items: [{ purchaseLineId, quantityCommercial: 2 }],
        };

        const [first, second] = await Promise.all([
          postDebitNote(purchaseId, body, key),
          postDebitNote(purchaseId, body, key),
        ]);
        const third = await postDebitNote(purchaseId, body, key);
        expect(first.status, JSON.stringify(first.body)).toBe(201);
        expect(second.status, JSON.stringify(second.body)).toBe(201);
        expect(third.status).toBe(201);
        expect(second.body.id).toBe(first.body.id);
        expect(third.body.id).toBe(first.body.id);

        expect(await prisma.debitNote.count()).toBe(1);
        expect(
          await prisma.inventoryMovement.count({ where: { referenceDocumentType: 'DEBIT_NOTE' } }),
        ).toBe(1);
        const lot = await prisma.inventoryLot.findUniqueOrThrow({ where: { id: lotId } });
        expect(lot.currentQuantity).toBe(8);
        const payable = await prisma.payable.findFirstOrThrow({ where: { purchaseId } });
        expect(payable.balance.toString()).toBe('8000');
      });

      it('la misma clave con otro contenido es un conflicto', async () => {
        const { purchaseId, purchaseLineId } = await receivedPurchase();
        const key = randomUUID();
        await postDebitNote(
          purchaseId,
          { purchaseId, reason: 'Devolución', items: [{ purchaseLineId, quantityCommercial: 1 }] },
          key,
        ).expect(201);
        await postDebitNote(
          purchaseId,
          { purchaseId, reason: 'Devolución', items: [{ purchaseLineId, quantityCommercial: 2 }] },
          key,
        ).expect(409);
        expect(await prisma.debitNote.count()).toBe(1);
      });

      it('notas concurrentes de la misma compra no devuelven más de lo comprado', async () => {
        const { purchaseId, purchaseLineId, lotId } = await receivedPurchase({ lineQuantity: 10 });
        const body = {
          purchaseId,
          reason: 'Devolución',
          items: [{ purchaseLineId, quantityCommercial: 6 }],
        };

        const results = await Promise.all([
          postDebitNote(purchaseId, body, randomUUID()),
          postDebitNote(purchaseId, body, randomUUID()),
        ]);
        const statuses = results.map((r) => r.status).sort();
        expect(statuses, JSON.stringify(results.map((r) => r.body))).toEqual([201, 400]);

        expect(await prisma.debitNote.count()).toBe(1);
        const lot = await prisma.inventoryLot.findUniqueOrThrow({ where: { id: lotId } });
        expect(lot.currentQuantity).toBe(4);
        const payable = await prisma.payable.findFirstOrThrow({ where: { purchaseId } });
        expect(payable.balance.toString()).toBe('4000');
      });
    });
  });

  describe('RF-034: Reporte Auxiliar de Terceros / Medios Magnéticos', () => {
    it('genera el reporte de terceros agrupando débitos y créditos con saldo acumulado', async () => {
      await setupStandardPucAndMappings();

      const customer = await prisma.customer.create({
        data: { documentType: 'CC', documentNumber: '1098765432', name: 'Laura Restrepo' },
      });

      const today = new Date().toISOString().slice(0, 10);

      // Crear venta asociada a cliente
      const sale = await prisma.sale.create({
        data: {
          invoiceNumber: 'FAC-REP-01',
          customerId: customer.id,
          status: 'CONFIRMED',
          subtotal: 50000,
          taxTotal: 0,
          discountTotal: 0,
          total: 50000,
          paymentMethod: 'EFECTIVO',
          createdById: adminUserId,
        },
      });

      await journalService.post({
        entryDate: today,
        description: 'Asiento de prueba venta para reporte de terceros',
        sourceType: 'SALE',
        sourceId: sale.id,
        createdById: adminUserId,
        lines: [
          { purpose: 'CASH', debit: '50000.00', credit: '0.00' },
          { purpose: 'SALES_EXCLUDED', debit: '0.00', credit: '50000.00' },
        ],
      });

      // Consultar endpoint del reporte de terceros
      const res = await request(app.getHttpServer())
        .get('/api/v1/accounting/reports/third-parties')
        .set('Cookie', cookie)
        .query({ fromDate: today, toDate: today });

      expect(res.status).toBe(200);
      expect(res.body.rows).toBeInstanceOf(Array);
      expect(res.body.rows.length).toBeGreaterThan(0);

      const customerRow = res.body.rows.find((r: any) => r.documentNumber === '1098765432');
      expect(customerRow).toBeDefined();
      expect(customerRow.name).toBe('Laura Restrepo');
      expect(Number(customerRow.totalDebit)).toBe(50000);
      expect(Number(customerRow.totalCredit)).toBe(50000);
    });

    it('exporta el reporte de terceros a archivo Excel .xlsx descargable', async () => {
      const today = new Date().toISOString().slice(0, 10);
      const res = await request(app.getHttpServer())
        .get('/api/v1/accounting/reports/third-parties/export')
        .set('Cookie', cookie)
        .query({ fromDate: today, toDate: today })
        .buffer()
        .parse(binaryParser);

      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain(
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      );
      expect(res.headers['content-disposition']).toContain('reporte_terceros_');
      expect(res.body.length).toBeGreaterThan(100);
    });
  });
});
