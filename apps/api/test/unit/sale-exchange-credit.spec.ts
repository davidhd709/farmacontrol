import { describe, it, expect } from 'vitest';
import { Sale, SaleLine } from '../../src/modules/sales/domain/sale.entity';

/**
 * Cambio de producto: el valor de la devolución en efectivo se descuenta de la venta nueva.
 * El cliente entrega solo la diferencia y, si la devolución vale más, recibe el sobrante.
 */
describe('Saldo de la devolución en un cambio de producto', () => {
  const sale = (
    unitPrice: number,
    payment: { amountPaid?: number; exchangeCredit?: number; method?: 'EFECTIVO' | 'CREDITO' },
  ) =>
    Sale.create({
      invoiceNumber: 'V-1',
      customerId: 'c',
      paymentMethod: payment.method ?? 'EFECTIVO',
      createdById: 'u',
      lines: [SaleLine.create({ saleId: 's', productId: 'p', quantityCommercial: 1, unitPrice })],
      amountPaid: payment.amountPaid,
      exchangeCredit: payment.exchangeCredit,
    });

  it('devolución de 11.000 y producto de 15.000: el cliente paga 4.000 exactos', () => {
    const s = sale(15000, { amountPaid: 4000, exchangeCredit: 11000 });
    expect(s.total).toBe(15000);
    expect(s.amountPaid).toBe(4000);
    expect(s.exchangeCredit).toBe(11000);
    expect(s.changeGiven).toBe(0);
    expect(s.toDto().exchangeCredit).toBe(11000);
  });

  it('paga la diferencia con un billete mayor y recibe el vuelto', () => {
    const s = sale(15000, { amountPaid: 5000, exchangeCredit: 11000 });
    expect(s.changeGiven).toBe(1000);
  });

  it('sin monto recibido asume la diferencia exacta, no el total', () => {
    const s = sale(15000, { exchangeCredit: 11000 });
    expect(s.amountPaid).toBe(4000);
    expect(s.changeGiven).toBe(0);
  });

  it('rechaza un efectivo que no cubre la diferencia', () => {
    expect(() => sale(15000, { amountPaid: 3999, exchangeCredit: 11000 })).toThrow(
      /no cubre la diferencia a pagar/,
    );
  });

  it('producto más barato que la devolución: el sobrante sale como vuelto', () => {
    const s = sale(8000, { amountPaid: 0, exchangeCredit: 11000 });
    expect(s.amountPaid).toBe(0);
    expect(s.changeGiven).toBe(3000);
  });

  it('el saldo solo se descuenta de una venta en efectivo', () => {
    expect(() => sale(15000, { amountPaid: 0, exchangeCredit: 11000, method: 'CREDITO' })).toThrow(
      /solo se descuenta de una venta en efectivo/,
    );
  });

  it('sin cambio de producto se mantiene la regla del total', () => {
    expect(() => sale(15000, { amountPaid: 4000 })).toThrow(/no cubre el valor total/);
    expect(sale(15000, { amountPaid: 20000 }).changeGiven).toBe(5000);
  });
});
