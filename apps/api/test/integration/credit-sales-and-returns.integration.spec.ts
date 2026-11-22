import { randomUUID } from 'crypto';
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import request from 'supertest';
import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { prisma, cleanTestDatabase, seedRbac, Prisma } from '@farmacia/database';
import { AppModule } from '../../src/app.module';
import { UserProvisioningService } from '../../src/modules/identity/application/services/user-provisioning.service';
import { AuthService } from '../../src/modules/identity/application/services/auth.service';
import { SESSION_COOKIE_NAME } from '../../src/modules/identity/presentation/utils/session-cookie.util';
import { seedPurposeMappings } from './support/accounting-fixtures';
import { voucherPayment } from './support/voucher-payments';

/**
 * Correcciones del cliente, fase 2: la venta a crédito abre la cartera sin mover caja, la
 * devolución reduce la cartera y reingresa el lote, "Ver abonos" muestra todos los
 * movimientos con su saldo y un cambio de producto queda vinculado a la devolución.
 */
describe('Ventas a crédito, devoluciones y cambio de producto', () => {
  let app: INestApplication;
  let provisioning: UserProvisioningService;
  let auth: AuthService;
  let adminCookie: string;
  let customerId: string;
  let otherCustomerId: string;
  let productId: string;
  let lotId: string;

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = module.createNestApplication();
    app.setGlobalPrefix('api/v1');
    await app.init();
    provisioning = module.get(UserProvisioningService);
    auth = module.get(AuthService);
  }, 30000);

  beforeEach(async () => {
    await cleanTestDatabase();
    await seedRbac(prisma);
    await seedPurposeMappings();

    await prisma.customer.create({
      data: {
        documentType: 'CC',
        documentNumber: '222222222222',
        name: 'Consumidor Final',
        isDefault: true,
      },
    });
    customerId = (
      await prisma.customer.create({
        data: { documentType: 'CC', documentNumber: '1030405060', name: 'Marta Crédito' },
      })
    ).id;
    otherCustomerId = (
      await prisma.customer.create({
        data: { documentType: 'CC', documentNumber: '1030405061', name: 'Otro Cliente' },
      })
    ).id;
    const category = await prisma.category.create({ data: { name: 'Analgésicos' } });
    productId = (
      await prisma.product.create({
        data: {
          inventoryControlMode: 'LOT_EXPIRY',
          categoryId: category.id,
          code: 'MED-ACE-500',
          name: 'Acetaminofén 500mg',
          baseUnit: 'TABLETA',
          basePrice: new Prisma.Decimal('1000.00'),
          baseCost: new Prisma.Decimal('600.00'),
        },
      })
    ).id;
    const location = await prisma.location.create({
      data: { code: 'POS-01', name: 'Estante Principal', isDefault: true },
    });
    const expiration = new Date();
    expiration.setDate(expiration.getDate() + 180);
    lotId = (
      await prisma.inventoryLot.create({
        data: {
          controlMode: 'LOT_EXPIRY',
          productId,
          locationId: location.id,
          lotNumber: 'LOTE-CR-01',
          expirationDate: expiration,
          currentQuantity: 100,
          isActive: true,
        },
      })
    ).id;

    const admin = await provisioning.provisionInitialUser({
      username: 'cartera_admin',
      password: 'AdminPassword#2026',
    });
    const adminRole = await prisma.role.findUniqueOrThrow({ where: { name: 'admin' } });
    await prisma.userRole.create({ data: { userId: admin.id!, roleId: adminRole.id } });
    adminCookie = `${SESSION_COOKIE_NAME}=${(await auth.login('cartera_admin', 'AdminPassword#2026')).rawToken}`;
  }, 30000);

  afterAll(async () => {
    await cleanTestDatabase();
    await app.close();
  });

  const sell = (body: Record<string, unknown>) =>
    request(app.getHttpServer())
      .post('/api/v1/sales/confirm')
      .set('Idempotency-Key', randomUUID())
      .set('Cookie', adminCookie)
      .send({ items: [{ productId, quantityCommercial: 10 }], ...body });

  const movements = (receivableId: string) =>
    request(app.getHttpServer())
      .get(`/api/v1/receivables/${receivableId}/movements`)
      .set('Cookie', adminCookie);

  it('la venta de contado es su propio documento: un movimiento, sin recibo de caja y un solo asiento', async () => {
    const adminId = (await prisma.user.findUniqueOrThrow({ where: { username: 'cartera_admin' } }))
      .id;
    const bank = await prisma.bankAccount.create({
      data: {
        bankName: 'Bancolombia',
        accountType: 'AHORROS',
        accountNumber: '1001',
        name: 'Recaudos',
        createdById: adminId,
      },
    });
    const cash = await sell({ paymentMethod: 'EFECTIVO', amountPaid: 10000, customerId });
    expect(cash.status, JSON.stringify(cash.body)).toBe(201);
    const transfer = await sell({
      paymentMethod: 'TRANSFERENCIA',
      bankAccountId: bank.id,
      customerId,
    });
    expect(transfer.status, JSON.stringify(transfer.body)).toBe(201);

    // Un solo movimiento por venta, en caja o en el banco, y ningún RC/CE adicional
    const cashMovements = await prisma.cashMovement.findMany();
    expect(cashMovements).toHaveLength(1);
    expect(cashMovements[0]).toMatchObject({
      referenceDocumentType: 'SALE',
      referenceDocumentId: cash.body.invoiceNumber,
    });
    expect(cashMovements[0].amount.toFixed(2)).toBe('10000.00');
    const bankMovements = await prisma.bankMovement.findMany();
    expect(bankMovements).toHaveLength(1);
    expect(bankMovements[0].referenceDocumentId).toBe(transfer.body.invoiceNumber);
    expect(await prisma.treasuryDocument.count()).toBe(0);

    // Un solo asiento por venta, cuadrado, con el dinero en caja o bancos por el total
    for (const sale of [cash.body, transfer.body]) {
      const entries = await prisma.journalEntry.findMany({
        where: { sourceId: sale.id },
        include: { lines: true },
      });
      expect(entries).toHaveLength(1);
      expect(entries[0].sourceType).toBe('SALE');
      const debit = entries[0].lines.reduce((acc, l) => acc.plus(l.debit), new Prisma.Decimal(0));
      const credit = entries[0].lines.reduce((acc, l) => acc.plus(l.credit), new Prisma.Decimal(0));
      expect(debit.toFixed(2)).toBe(credit.toFixed(2));
      const money = entries[0].lines.filter((l) => l.purpose === 'CASH' || l.purpose === 'BANK');
      expect(money).toHaveLength(1);
      expect(money[0].purpose).toBe(sale.paymentMethod === 'EFECTIVO' ? 'CASH' : 'BANK');
      expect(money[0].debit.toFixed(2)).toBe('10000.00');
    }
    expect(await prisma.journalEntry.count()).toBe(2);
  });

  it('la fecha base de las edades es configurable: vencimiento por defecto o emisión', async () => {
    const sale = await sell({ paymentMethod: 'CREDITO', customerId });
    expect(sale.status, JSON.stringify(sale.body)).toBe(201);
    // Emitida hace 45 días y vence dentro de 20: no vencida, pero con 45 días desde la emisión
    const issuedAt = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000);
    const dueDate = new Date(
      `${new Date(Date.now() + 20 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)}T00:00:00Z`,
    );
    await prisma.receivable.update({
      where: { saleId: sale.body.id },
      data: { createdAt: issuedAt, dueDate },
    });
    const aging = async () =>
      (
        await request(app.getHttpServer())
          .get('/api/v1/receivables/aging-summary')
          .set('Cookie', adminCookie)
          .expect(200)
      ).body.data;

    // Sin política registrada rige vencimiento con respaldo en emisión
    expect((await aging()).current.count).toBe(1);

    const company = await prisma.company.create({
      data: {
        legalName: 'Droguería Prueba',
        taxId: '900123987',
        taxIdCheckDigit: '1',
        sectorProfile: 'PHARMACY',
      },
    });
    await prisma.companyAccountingPolicy.create({
      data: {
        companyId: company.id,
        effectiveFrom: new Date('2020-01-01T00:00:00Z'),
        costingMethod: 'WEIGHTED_AVERAGE',
        openingCostSource: 'LAST_PURCHASE_THEN_CATALOG',
        purchaseReturnVariancePurpose: 'COST_OF_SALES',
        bonusUnitsTreatment: 'ZERO_COST_IN_AVERAGE',
        reason: 'Política inicial',
      },
    });
    // Una versión registrada sin indicarla conserva la regla vigente
    expect((await aging()).current.count).toBe(1);

    await prisma.companyAccountingPolicy.create({
      data: {
        companyId: company.id,
        effectiveFrom: new Date('2021-01-01T00:00:00Z'),
        costingMethod: 'WEIGHTED_AVERAGE',
        openingCostSource: 'LAST_PURCHASE_THEN_CATALOG',
        purchaseReturnVariancePurpose: 'COST_OF_SALES',
        bonusUnitsTreatment: 'ZERO_COST_IN_AVERAGE',
        agingBaseDate: 'ISSUE_DATE',
        reason: 'Edades desde la emisión',
      },
    });
    const byIssue = await aging();
    expect(byIssue.current.count).toBe(0);
    expect(byIssue.days31To60).toEqual({ amount: '10000.00', count: 1 });

    // La API rechaza una fecha base que no existe
    const invalid = await request(app.getHttpServer())
      .post('/api/v1/company/accounting-policies')
      .set('Cookie', adminCookie)
      .send({
        effectiveFrom: new Date().toISOString().slice(0, 10),
        costingMethod: 'WEIGHTED_AVERAGE',
        openingCostSource: 'LAST_PURCHASE_THEN_CATALOG',
        purchaseReturnVariancePurpose: 'COST_OF_SALES',
        bonusUnitsTreatment: 'ZERO_COST_IN_AVERAGE',
        agingBaseDate: 'FECHA_DE_PAGO',
        reason: 'Prueba',
      });
    expect(invalid.status).toBe(400);
    expect(invalid.body.message).toMatch(/Fecha base de las edades/);
  });

  it('la venta a crédito exige un cliente identificado', async () => {
    const withoutCustomer = await sell({ paymentMethod: 'CREDITO' });
    expect(withoutCustomer.status).toBe(400);
    expect(withoutCustomer.body.message).toMatch(/cliente identificado/);
    const withAmount = await sell({ paymentMethod: 'CREDITO', customerId, amountPaid: 10000 });
    expect(withAmount.status).toBe(400);
    expect(await prisma.sale.count()).toBe(0);

    // Sin monto recibido: lo pagado nace en cero y cuadra con la cartera
    const ok = await sell({ paymentMethod: 'CREDITO', customerId });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.amountPaid).toBe(0);
  });

  it('crea la cartera sin ingreso de caja y "Ver abonos" refleja abonos, devoluciones y saldo', async () => {
    const sale = await sell({ paymentMethod: 'CREDITO', customerId });
    expect(sale.status, JSON.stringify(sale.body)).toBe(201);
    expect(await prisma.cashMovement.count()).toBe(0);
    expect(await prisma.bankMovement.count()).toBe(0);
    const receivable = await prisma.receivable.findUniqueOrThrow({
      where: { saleId: sale.body.id },
    });
    expect(receivable.balance.toFixed(2)).toBe('10000.00');

    await voucherPayment(app.getHttpServer(), 'RECEIVABLE', receivable.id)
      .set('Cookie', adminCookie)
      .set('Idempotency-Key', randomUUID())
      .send({ amount: 4000, paymentMethod: 'EFECTIVO' })
      .expect(201);

    // Devolución parcial: 2 tabletas vuelven al lote de origen y bajan la cartera
    const note = await request(app.getHttpServer())
      .post(`/api/v1/sales/${sale.body.id}/credit-notes`)
      .set('Cookie', adminCookie)
      .set('Idempotency-Key', randomUUID())
      .send({
        saleId: sale.body.id,
        reason: 'Cliente desiste de dos tabletas',
        refundMethod: 'CREDITO_CARTERA',
        restock: true,
        items: [{ saleLineId: sale.body.lines[0].id, quantityCommercial: 2 }],
      });
    expect(note.status, JSON.stringify(note.body)).toBe(201);
    expect(
      (await prisma.inventoryLot.findUniqueOrThrow({ where: { id: lotId } })).currentQuantity,
    ).toBe(92);

    const res = await movements(receivable.id).expect(200);
    expect(res.body.data.balance).toBe('4000.00');
    expect(
      res.body.data.movements.map(
        (m: { type: string; charge: string; credit: string; balance: string }) => [
          m.type,
          m.charge,
          m.credit,
          m.balance,
        ],
      ),
    ).toEqual([
      ['CARGO', '10000.00', '0.00', '10000.00'],
      ['ABONO', '0.00', '4000.00', '6000.00'],
      ['NOTA_CREDITO', '0.00', '2000.00', '4000.00'],
    ]);
    expect(res.body.data.movements[0].documentNumber).toBe(sale.body.invoiceNumber);
    expect(res.body.data.movements[2].documentNumber).toBe(note.body.creditNoteNumber);
  });

  it('el cambio de producto vincula la venta nueva a la devolución, una sola vez y al mismo cliente', async () => {
    const original = await sell({ paymentMethod: 'EFECTIVO', amountPaid: 10000, customerId });
    expect(original.status, JSON.stringify(original.body)).toBe(201);
    const note = await request(app.getHttpServer())
      .post(`/api/v1/sales/${original.body.id}/credit-notes`)
      .set('Cookie', adminCookie)
      .set('Idempotency-Key', randomUUID())
      .send({
        saleId: original.body.id,
        reason: 'Cambio por otra presentación',
        refundMethod: 'EFECTIVO',
        items: [{ saleLineId: original.body.lines[0].id, quantityCommercial: 10 }],
      });
    expect(note.status, JSON.stringify(note.body)).toBe(201);

    const otherCustomer = await sell({
      paymentMethod: 'EFECTIVO',
      amountPaid: 5000,
      customerId: otherCustomerId,
      exchangeCreditNoteId: note.body.id,
      items: [{ productId, quantityCommercial: 5 }],
    });
    expect(otherCustomer.status).toBe(400);

    const exchange = await sell({
      paymentMethod: 'EFECTIVO',
      amountPaid: 0,
      customerId,
      exchangeCreditNoteId: note.body.id,
      items: [{ productId, quantityCommercial: 5 }],
    });
    expect(exchange.status, JSON.stringify(exchange.body)).toBe(201);
    // La devolución de 10.000 cubre la venta de 5.000: el sobrante se entrega como vuelto
    expect(exchange.body.exchangeCredit).toBe(10000);
    expect(exchange.body.changeGiven).toBe(5000);

    const linked = await request(app.getHttpServer())
      .get(`/api/v1/credit-notes/${note.body.id}`)
      .set('Cookie', adminCookie)
      .expect(200);
    expect(linked.body.exchangeSaleId).toBe(exchange.body.id);
    expect(linked.body.exchangeSaleInvoiceNumber).toBe(exchange.body.invoiceNumber);

    const again = await sell({
      paymentMethod: 'EFECTIVO',
      amountPaid: 1000,
      customerId,
      exchangeCreditNoteId: note.body.id,
      items: [{ productId, quantityCommercial: 1 }],
    });
    expect(again.status).toBe(409);
  });

  const creditNote = (
    saleBody: { id: string; lines: Array<{ id: string }> },
    qty: number,
    refundMethod: string,
  ) =>
    request(app.getHttpServer())
      .post(`/api/v1/sales/${saleBody.id}/credit-notes`)
      .set('Cookie', adminCookie)
      .set('Idempotency-Key', randomUUID())
      .send({
        saleId: saleBody.id,
        reason: 'Cambio por otro producto',
        refundMethod,
        items: [{ saleLineId: saleBody.lines[0].id, quantityCommercial: qty }],
      });

  it('en el cambio el cliente paga solo la diferencia y la caja cuadra con el efectivo real', async () => {
    const original = await sell({
      paymentMethod: 'EFECTIVO',
      amountPaid: 11000,
      customerId,
      items: [{ productId, quantityCommercial: 11 }],
    });
    expect(original.status, JSON.stringify(original.body)).toBe(201);
    const note = await creditNote(original.body, 11, 'EFECTIVO');
    expect(note.status, JSON.stringify(note.body)).toBe(201);
    expect(note.body.total).toBe(11000);

    // 3.999 no cubre la diferencia de 4.000 y no deja rastro
    const short = await sell({
      paymentMethod: 'EFECTIVO',
      amountPaid: 3999,
      customerId,
      exchangeCreditNoteId: note.body.id,
      items: [{ productId, quantityCommercial: 15 }],
    });
    expect(short.status).toBe(400);
    expect(JSON.stringify(short.body)).toContain('diferencia');

    const exchange = await sell({
      paymentMethod: 'EFECTIVO',
      amountPaid: 5000,
      customerId,
      exchangeCreditNoteId: note.body.id,
      items: [{ productId, quantityCommercial: 15 }],
    });
    expect(exchange.status, JSON.stringify(exchange.body)).toBe(201);
    expect(exchange.body.total).toBe(15000);
    expect(exchange.body.amountPaid).toBe(5000);
    expect(exchange.body.exchangeCredit).toBe(11000);
    expect(exchange.body.exchangeCreditNoteNumber).toBe(note.body.creditNoteNumber);
    expect(exchange.body.changeGiven).toBe(1000);

    const stored = await request(app.getHttpServer())
      .get(`/api/v1/sales/${exchange.body.id}`)
      .set('Cookie', adminCookie)
      .expect(200);
    expect(stored.body.exchangeCredit).toBe(11000);
    expect(stored.body.exchangeCreditNoteNumber).toBe(note.body.creditNoteNumber);
    expect(stored.body.amountPaid).toBe(5000);

    // Caja: +11.000 venta, −11.000 devolución, +15.000 venta de cambio. El efectivo real es
    // 11.000 + 4.000 neto del cambio = 15.000
    const movements = await prisma.cashMovement.findMany({ orderBy: { createdAt: 'asc' } });
    expect(movements.map((m) => [m.movementType, m.amount.toFixed(2)])).toEqual([
      ['INGRESO_VENTA', '11000.00'],
      ['EGRESO_MANUAL', '11000.00'],
      ['INGRESO_VENTA', '15000.00'],
    ]);
    expect(movements[2].balanceAfter.toFixed(2)).toBe('15000.00');
  });

  it('si la devolución fue a cartera no hay efectivo que descontar: la venta se cobra completa', async () => {
    const original = await sell({
      paymentMethod: 'CREDITO',
      customerId,
      items: [{ productId, quantityCommercial: 11 }],
    });
    expect(original.status, JSON.stringify(original.body)).toBe(201);
    const note = await creditNote(original.body, 11, 'CREDITO_CARTERA');
    expect(note.status, JSON.stringify(note.body)).toBe(201);

    const partial = await sell({
      paymentMethod: 'EFECTIVO',
      amountPaid: 4000,
      customerId,
      exchangeCreditNoteId: note.body.id,
      items: [{ productId, quantityCommercial: 15 }],
    });
    expect(partial.status).toBe(400);

    const full = await sell({
      paymentMethod: 'EFECTIVO',
      amountPaid: 15000,
      customerId,
      exchangeCreditNoteId: note.body.id,
      items: [{ productId, quantityCommercial: 15 }],
    });
    expect(full.status, JSON.stringify(full.body)).toBe(201);
    expect(full.body.exchangeCredit).toBe(0);
    expect(full.body.changeGiven).toBe(0);
  });
});
