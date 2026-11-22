-- Cambio de producto: el valor de la devolución en efectivo se descuenta de la venta nueva y
-- el cliente solo paga la diferencia (o recibe el sobrante como vuelto). amount_paid queda
-- como el efectivo que entregó el cliente. Las ventas existentes no tienen saldo aplicado (0).
ALTER TABLE "sales" ADD COLUMN "exchange_credit" DECIMAL(12,2) NOT NULL DEFAULT 0;
ALTER TABLE "sales" ADD CONSTRAINT "sales_exchange_credit_check" CHECK ("exchange_credit" >= 0);
