import { ThemeProvider } from '@mui/material';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import * as salesApi from '../src/features/sales/api/sales.api';
import { PosPaymentDialog } from '../src/features/sales/components/PosPaymentDialog';
import { appTheme } from '../src/theme/app-theme';

function renderDialog(total: number, onConfirm: ReturnType<typeof vi.fn>) {
  vi.spyOn(salesApi, 'fetchFefoPreview').mockResolvedValue({ lines: [] } as never);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <ThemeProvider theme={appTheme}>
      <QueryClientProvider client={client}>
        <PosPaymentDialog
          open
          total={total}
          items={[{ productId: 'p-1', quantityCommercial: 1 }]}
          productNames={{ 'p-1': 'Acetaminofén' }}
          customerName="Marta Crédito"
          customerIsDefault={false}
          exchangeCredit={{ creditNoteNumber: 'NC-000007', amount: 11000 }}
          onClose={vi.fn()}
          onConfirm={onConfirm}
          loading={false}
        />
      </QueryClientProvider>
    </ThemeProvider>,
  );
}

const amountDue = () => screen.getByTestId('amount-due').textContent?.replace(/\s/g, '');

describe('POS: cambio de producto', () => {
  it('descuenta la devolución y cobra solo la diferencia', async () => {
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    renderDialog(15000, onConfirm);

    expect(screen.getByText(/Diferencia a cobrar/)).toBeInTheDocument();
    expect(screen.getByText(/Devolución NC-000007/)).toBeInTheDocument();
    expect(amountDue()).toMatch(/4\.000/);
    // El efectivo recibido arranca en la diferencia, no en el total
    expect(screen.getByLabelText(/Efectivo Recibido/)).toHaveValue(4000);

    fireEvent.change(screen.getByLabelText(/Efectivo Recibido/), { target: { value: '5000' } });
    expect(screen.getByText(/Cambio \/ Devuelta/).nextSibling?.textContent).toMatch(/1\.000/);

    const confirm = await screen.findByTestId('confirm-payment-btn');
    await waitFor(() => expect(confirm).toBeEnabled());
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(onConfirm).toHaveBeenCalledWith('EFECTIVO', 5000, undefined, undefined),
    );
  });

  it('no deja confirmar con menos efectivo que la diferencia', async () => {
    const onConfirm = vi.fn();
    renderDialog(15000, onConfirm);
    const cash = screen.getByLabelText(/Efectivo Recibido/) as HTMLInputElement;
    fireEvent.change(cash, { target: { value: '3000' } });
    // El mínimo del campo es la diferencia: el formulario no se envía
    expect(cash.validity.rangeUnderflow).toBe(true);
    const confirm = await screen.findByTestId('confirm-payment-btn');
    await waitFor(() => expect(confirm).toBeEnabled());
    fireEvent.click(confirm);
    // Y si se envía igual, la validación propia lo rechaza con el monto de la diferencia
    fireEvent.submit(cash.form!);
    expect(await screen.findByText(/inferior a la diferencia a pagar/)).toBeInTheDocument();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('si la devolución vale más, indica cuánto devolver al cliente', () => {
    renderDialog(8000, vi.fn());
    expect(screen.getByText(/El cliente no debe pagar nada/)).toBeInTheDocument();
    expect(screen.getByText(/Devolver al cliente/).textContent).toMatch(/3\.000/);
    expect(screen.getByLabelText(/Efectivo Recibido/)).toHaveValue(0);
  });

  it('con crédito avisa que el descuento solo aplica en efectivo', () => {
    renderDialog(15000, vi.fn());
    fireEvent.click(screen.getByRole('button', { name: 'Crédito' }));
    expect(screen.getByText(/solo se descuenta al pagar en efectivo/)).toBeInTheDocument();
  });
});
