import React, { useState, useEffect, useRef } from 'react';
import {
  Dialog,
  DialogTitle,
  DialogContent,
  DialogActions,
  Button,
  TextField,
  Typography,
  Box,
  RadioGroup,
  FormControlLabel,
  Radio,
  Alert,
  CircularProgress,
  FormControl,
  InputLabel,
  Select,
  MenuItem,
  ToggleButton,
  ToggleButtonGroup,
} from '@mui/material';
import { useQuery } from '@tanstack/react-query';
import { fetchFefoPreview } from '../api/sales.api';
import { FefoAllocationSummary } from './FefoAllocationSummary';
import { toCents, formatMoney } from '../../../utils/money';
import type { FefoPreviewPayload, SalePaymentMethod } from '@farmacia/contracts';
import { useBankAccountOptions } from '../../treasury/hooks/useTreasury';

interface PosPaymentDialogProps {
  open: boolean;
  items: FefoPreviewPayload['items'];
  productNames: Record<string, string>;
  total: number;
  /** Cliente de la venta: el crédito exige uno identificado (no el consumidor final) */
  customerName?: string;
  customerIsDefault?: boolean;
  /**
   * Cambio de producto con devolución en efectivo: su valor se descuenta al pagar en efectivo
   * y el cliente entrega solo la diferencia.
   */
  exchangeCredit?: { creditNoteNumber: string; amount: number } | null;
  onClose: () => void;
  onConfirm: (
    paymentMethod: SalePaymentMethod,
    amountPaid: number,
    notes?: string,
    bankAccountId?: string,
  ) => Promise<void>;
  loading: boolean;
}

export const PosPaymentDialog: React.FC<PosPaymentDialogProps> = ({
  open,
  total,
  items,
  productNames,
  customerName,
  customerIsDefault = false,
  exchangeCredit = null,
  onClose,
  onConfirm,
  loading,
}) => {
  const preview = useQuery({
    queryKey: ['sales', 'fefo-preview', items],
    queryFn: ({ signal }) => fetchFefoPreview({ items }, signal),
    enabled: open && items.length > 0,
    staleTime: 0,
    retry: false,
  });
  const hasShortfall =
    !preview.isError && Boolean(preview.data?.lines.some((line) => line.shortfallBaseUnits > 0));
  const previewPending = preview.isFetching || (open && preview.isPending);
  const [condition, setCondition] = useState<'CONTADO' | 'CREDITO'>('CONTADO');
  const [cashMethod, setCashMethod] = useState<SalePaymentMethod>('EFECTIVO');
  const paymentMethod: SalePaymentMethod = condition === 'CREDITO' ? 'CREDITO' : cashMethod;
  const [amountPaidStr, setAmountPaidStr] = useState<string>('');
  const [notes, setNotes] = useState<string>('');
  const [bankAccountId, setBankAccountId] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  // F2 abre el cobro con el foco en el efectivo recibido y el valor seleccionado, para escribir
  // el billete sin tocar el ratón (autoFocus no basta: el Dialog enfoca su contenedor al abrir).
  const cashInputRef = useRef<HTMLInputElement>(null);
  const focusCashInput = () => {
    cashInputRef.current?.focus();
    cashInputRef.current?.select();
  };
  const bankAccounts = useBankAccountOptions(open && paymentMethod === 'TRANSFERENCIA');

  const totalCents = toCents(total);
  const exchangeCreditCents = exchangeCredit ? toCents(exchangeCredit.amount) : 0;
  // El saldo de la devolución solo se descuenta de un pago en efectivo
  const creditApplies = exchangeCreditCents > 0 && paymentMethod === 'EFECTIVO';
  const appliedCreditCents = creditApplies ? exchangeCreditCents : 0;
  const cashDueCents = Math.max(0, totalCents - exchangeCreditCents);
  const amountDueCents = Math.max(0, totalCents - appliedCreditCents);
  const cashDue = cashDueCents / 100;

  useEffect(() => {
    if (open) {
      setCondition('CONTADO');
      setCashMethod('EFECTIVO');
      setAmountPaidStr(String(cashDue));
      setNotes('');
      setBankAccountId('');
      setErrorMsg(null);
    }
  }, [open, total, cashDue]);

  const amountPaidNum = Number(amountPaidStr) || 0;
  let amountPaidCents = 0;
  let invalidAmount = false;
  try {
    amountPaidCents = toCents(amountPaidStr || '0');
  } catch {
    invalidAmount = true;
  }
  // Si la devolución vale más que la venta, el sobrante también sale como vuelto
  const changeGiven =
    paymentMethod === 'EFECTIVO'
      ? Math.max(0, amountPaidCents + appliedCreditCents - totalCents)
      : 0;

  const handleConfirm = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    if (loading || previewPending || hasShortfall) return;

    if (paymentMethod === 'EFECTIVO') {
      if (invalidAmount) {
        setErrorMsg('Ingresa un monto recibido válido.');
        return;
      }
      if (amountPaidCents < amountDueCents) {
        setErrorMsg(
          creditApplies
            ? `El monto recibido (${formatMoney(amountPaidCents)}) es inferior a la diferencia a pagar (${formatMoney(amountDueCents)}).`
            : `El monto recibido (${formatMoney(amountPaidCents)}) es inferior al total (${formatMoney(totalCents)}).`,
        );
        return;
      }
    }
    if (paymentMethod === 'CREDITO' && customerIsDefault) {
      setErrorMsg(
        'Selecciona un cliente identificado: la venta a crédito no puede quedar a nombre del consumidor final.',
      );
      return;
    }
    if (paymentMethod === 'TRANSFERENCIA' && !bankAccountId) {
      setErrorMsg('Selecciona la cuenta bancaria que recibió la transferencia.');
      return;
    }

    try {
      await onConfirm(
        paymentMethod,
        paymentMethod === 'CREDITO' ? 0 : amountPaidNum,
        notes.trim() || undefined,
        bankAccountId || undefined,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Error al procesar el pago.');
    }
  };

  const commonDenominations = [5000, 10000, 20000, 50000, 100000];
  const amountDue = amountDueCents / 100;
  const quickDenominations = commonDenominations.filter((d) => d > amountDue).slice(0, 3);
  if (quickDenominations.length === 0 && amountDue > 0) {
    const nextCeil = Math.ceil(amountDue / 50000) * 50000;
    if (nextCeil > amountDue) quickDenominations.push(nextCeil);
  }

  return (
    <Dialog
      open={open}
      aria-labelledby="pos-payment-title"
      onClose={loading ? undefined : onClose}
      maxWidth="xs"
      fullWidth
      slotProps={{
        transition: { onEntered: focusCashInput },
        paper: {
          sx: {
            borderRadius: 2.5,
            boxShadow: '0 20px 25px -5px rgba(0, 0, 0, 0.1), 0 8px 10px -6px rgba(0, 0, 0, 0.04)',
          },
        },
      }}
    >
      <form onSubmit={handleConfirm}>
        <DialogTitle id="pos-payment-title" sx={{ fontWeight: 700, pb: 1 }}>
          Cobro y Liquidación de Venta
        </DialogTitle>
        <DialogContent dividers>
          {errorMsg && (
            <Alert severity="error" sx={{ mb: 2 }}>
              {errorMsg}
            </Alert>
          )}

          <Box
            sx={{
              mb: 2,
              textAlign: 'center',
              py: 1.5,
              bgcolor: 'primary.50',
              borderRadius: 1.5,
              border: '1px solid',
              borderColor: 'primary.200',
            }}
          >
            {creditApplies && exchangeCredit ? (
              <>
                <Box
                  component="dl"
                  sx={{
                    display: 'grid',
                    gridTemplateColumns: '1fr auto',
                    columnGap: 2,
                    rowGap: 0.5,
                    m: 0,
                    px: 2,
                    mb: 1,
                    textAlign: 'left',
                  }}
                >
                  <Typography component="dt" variant="body2" color="text.secondary">
                    Total de la venta
                  </Typography>
                  <Typography component="dd" variant="body2" sx={{ m: 0, textAlign: 'right' }}>
                    {formatMoney(totalCents)}
                  </Typography>
                  <Typography component="dt" variant="body2" color="text.secondary">
                    Devolución {exchangeCredit.creditNoteNumber}
                  </Typography>
                  <Typography component="dd" variant="body2" sx={{ m: 0, textAlign: 'right' }}>
                    − {formatMoney(exchangeCreditCents)}
                  </Typography>
                </Box>
                <Typography variant="body2" color="text.secondary">
                  {amountDueCents > 0 ? 'Diferencia a cobrar' : 'El cliente no debe pagar nada'}
                </Typography>
                <Typography
                  variant="h4"
                  sx={{ fontWeight: 800, color: 'primary.main' }}
                  data-testid="amount-due"
                >
                  {formatMoney(amountDueCents)}
                </Typography>
                {exchangeCreditCents > totalCents && (
                  <Typography variant="body2" sx={{ fontWeight: 600, mt: 0.5 }}>
                    Devolver al cliente {formatMoney(exchangeCreditCents - totalCents)}
                  </Typography>
                )}
              </>
            ) : (
              <>
                <Typography variant="body2" color="text.secondary">
                  Total a Pagar
                </Typography>
                <Typography variant="h4" sx={{ fontWeight: 800, color: 'primary.main' }}>
                  {formatMoney(totalCents)}
                </Typography>
              </>
            )}
          </Box>

          {exchangeCredit && !creditApplies && (
            <Alert severity="info" sx={{ mb: 2 }}>
              La devolución {exchangeCredit.creditNoteNumber} ({formatMoney(exchangeCreditCents)})
              solo se descuenta al pagar en efectivo. Con{' '}
              {paymentMethod === 'CREDITO' ? 'crédito' : 'transferencia'} la venta se cobra completa
              y el valor de la devolución se entrega al cliente en efectivo.
            </Alert>
          )}

          <FefoAllocationSummary
            data={preview.isError ? undefined : preview.data}
            loading={previewPending}
            error={preview.isError}
            productNames={productNames}
          />
          {previewPending && (
            <Typography role="status">Espera la vista previa para confirmar.</Typography>
          )}
          <Typography variant="subtitle2" sx={{ fontWeight: 600, mb: 1 }}>
            Condición de la venta
          </Typography>
          <ToggleButtonGroup
            exclusive
            fullWidth
            size="small"
            color="primary"
            aria-label="Condición de la venta"
            value={condition}
            onChange={(_, value: 'CONTADO' | 'CREDITO' | null) => {
              if (value) {
                setCondition(value);
                setErrorMsg(null);
              }
            }}
            sx={{ mb: 2 }}
          >
            <ToggleButton value="CONTADO" sx={{ textTransform: 'none', fontWeight: 600 }}>
              Contado
            </ToggleButton>
            <ToggleButton value="CREDITO" sx={{ textTransform: 'none', fontWeight: 600 }}>
              Crédito
            </ToggleButton>
          </ToggleButtonGroup>

          {condition === 'CREDITO' &&
            (customerIsDefault ? (
              <Alert severity="warning" sx={{ mb: 2 }}>
                Para vender a crédito selecciona un cliente identificado. La cartera no puede quedar
                a nombre del consumidor final.
              </Alert>
            ) : (
              <Alert severity="info" sx={{ mb: 2 }}>
                Se creará una cuenta por cobrar a nombre de <strong>{customerName}</strong> por{' '}
                {formatMoney(totalCents)}, con vencimiento a 30 días. La venta no entra a caja ni a
                bancos: el dinero se recibe después con un recibo de caja.
              </Alert>
            ))}

          {condition === 'CONTADO' && (
            <>
              <Typography variant="subtitle2" sx={{ fontWeight: 600, mb: 1 }}>
                Medio de Pago
              </Typography>
              <RadioGroup
                aria-label="Medio de pago"
                row
                value={cashMethod}
                onChange={(e) => {
                  const val = e.target.value as SalePaymentMethod;
                  setCashMethod(val);
                  setAmountPaidStr(String(val === 'EFECTIVO' ? cashDue : total));
                }}
                sx={{
                  mb: 2,
                  display: 'grid',
                  gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)',
                  gap: 1,
                }}
              >
                <FormControlLabel
                  value="EFECTIVO"
                  control={<Radio size="small" />}
                  label="Efectivo"
                />
                <FormControlLabel
                  value="TRANSFERENCIA"
                  control={<Radio size="small" />}
                  label="Transferencia"
                />
              </RadioGroup>

              {paymentMethod === 'TRANSFERENCIA' && (
                <FormControl
                  fullWidth
                  size="small"
                  sx={{ mb: 2 }}
                  required
                  error={bankAccounts.isError}
                >
                  <InputLabel id="sale-bank-account-label">Cuenta que recibe</InputLabel>
                  <Select
                    labelId="sale-bank-account-label"
                    label="Cuenta que recibe"
                    value={bankAccountId}
                    onChange={(event) => setBankAccountId(event.target.value)}
                    disabled={loading || bankAccounts.isPending || bankAccounts.isError}
                  >
                    {(bankAccounts.data ?? []).map((account) => (
                      <MenuItem key={account.id} value={account.id}>
                        {account.name} · {account.bankName}
                        {account.accountNumberLast4 ? ` ···${account.accountNumberLast4}` : ''}
                      </MenuItem>
                    ))}
                  </Select>
                  {bankAccounts.isError && (
                    <Alert severity="error">No se pudieron consultar las cuentas bancarias.</Alert>
                  )}
                </FormControl>
              )}

              {paymentMethod === 'EFECTIVO' && (
                <Box sx={{ mb: 2 }}>
                  <TextField
                    label="Efectivo Recibido *"
                    type="number"
                    size="small"
                    fullWidth
                    value={amountPaidStr}
                    onChange={(e) => setAmountPaidStr(e.target.value)}
                    required
                    disabled={loading}
                    autoFocus
                    inputRef={cashInputRef}
                    slotProps={{ htmlInput: { min: amountDue, step: 'any' } }}
                    sx={{ mb: 1 }}
                  />

                  {/* Sugerencias de pago rápido con billetes comunes */}
                  <Box
                    sx={{
                      display: 'flex',
                      gap: 0.8,
                      flexWrap: 'wrap',
                      mb: 1.5,
                      alignItems: 'center',
                    }}
                  >
                    <Typography
                      variant="caption"
                      color="text.secondary"
                      sx={{ fontWeight: 600, mr: 0.5 }}
                    >
                      Rápido:
                    </Typography>
                    <Button
                      size="small"
                      variant={amountPaidNum === amountDue ? 'contained' : 'outlined'}
                      onClick={() => setAmountPaidStr(String(amountDue))}
                      sx={{
                        py: 0.2,
                        px: 0.8,
                        fontSize: '0.75rem',
                        minWidth: 'auto',
                        textTransform: 'none',
                      }}
                    >
                      Exacto
                    </Button>
                    {quickDenominations.map((denom) => (
                      <Button
                        key={denom}
                        size="small"
                        variant={amountPaidNum === denom ? 'contained' : 'outlined'}
                        onClick={() => setAmountPaidStr(String(denom))}
                        sx={{
                          py: 0.2,
                          px: 0.8,
                          fontSize: '0.75rem',
                          minWidth: 'auto',
                          textTransform: 'none',
                        }}
                      >
                        ${denom.toLocaleString('es-CO')}
                      </Button>
                    ))}
                  </Box>

                  <Box
                    sx={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      p: 1.5,
                      bgcolor: changeGiven > 0 ? 'success.50' : 'background.default',
                      borderRadius: 1.5,
                      border: 1,
                      borderColor: changeGiven > 0 ? 'success.200' : 'divider',
                    }}
                  >
                    <Typography variant="body2" sx={{ fontWeight: 600 }}>
                      Cambio / Devuelta:
                    </Typography>
                    <Typography
                      variant="subtitle1"
                      sx={{
                        fontWeight: 800,
                        color: changeGiven > 0 ? 'success.dark' : 'text.primary',
                      }}
                    >
                      {formatMoney(changeGiven)}
                    </Typography>
                  </Box>
                </Box>
              )}
            </>
          )}

          <TextField
            label="Notas / Observaciones"
            size="small"
            fullWidth
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            disabled={loading}
            placeholder="Ej: Cliente solicitó comprobante detallado"
          />
        </DialogContent>

        <DialogActions sx={{ p: 2 }}>
          <Button
            onClick={onClose}
            disabled={loading}
            color="inherit"
            sx={{ textTransform: 'none' }}
          >
            Cancelar
          </Button>
          <Button
            type="submit"
            variant="contained"
            color="primary"
            disabled={
              loading ||
              previewPending ||
              hasShortfall ||
              (condition === 'CREDITO' && customerIsDefault)
            }
            data-testid="confirm-payment-btn"
            startIcon={loading ? <CircularProgress size={18} color="inherit" /> : null}
            sx={{
              fontWeight: 700,
              px: 3,
              textTransform: 'none',
              transition: 'transform 0.1s ease, background-color 0.15s ease',
              '&:active': { transform: 'scale(0.98)' },
            }}
          >
            {loading ? 'Confirmando venta...' : 'Confirmar Venta'}
          </Button>
        </DialogActions>
      </form>
    </Dialog>
  );
};
