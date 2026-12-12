'use client';

/**
 * The staff forms on an org's page for its AI balance and pricing (§144
 * t-1219, design B3): grant, adjust, record an offline purchase, and change
 * a pricing term. Each opens as a dialog, needs a reason, and is recorded
 * with who did it by its route (`logAdminAction`).
 *
 * Amounts are typed as decimals and sent as whole micros or minor units in
 * decimal strings, never through a float. A failed save shows beside the
 * dialog's button (`SaveError`). The page is refreshed after a save so every
 * section reads what it wrote.
 */

import { useRouter } from 'next/navigation';
import { useRef, useState, type ReactNode } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { z } from 'zod';

import { balanceAmount } from '@/components/admin/billing/prepaid/format';
import type { BalanceMeasure } from '@/components/admin/billing/prepaid/types';
import { SaveError } from '@/components/forms/form-error';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { FieldHelp } from '@/components/ui/field-help';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { apiClient } from '@/lib/api/client';
import { API } from '@/lib/api/endpoints';
import { microsDecimal, parseMinor, parseScaled, toBigInt } from '@/lib/billing/balance/amounts';
import { useCommittedDialog } from '@/lib/hooks/use-committed-dialog';
import { NO_SERVER_FIELDS, useSaveFailure } from '@/lib/hooks/use-save-failure';

/** A reason, as every staff act needs one. */
const reasonSchema = z.string().trim().min(1).max(500);
/** A reference, as an offline purchase needs one. */
const referenceSchema = z.string().trim().min(1).max(200);
/** A date typed in a date input: `2027-01-14`. */
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
/** A date and time typed in a datetime-local input. */
const dateTimeSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
/** A percentage with at most two decimals, as basis points: `"20"` → 2000. */
const percentSchema = z
  .string()
  .trim()
  .regex(/^\d{1,4}(\.\d{1,2})?$/)
  .transform((value) => Number(parseScaled(value, 2)));

interface ProblemList {
  problems: Array<{ field: string; message: string }>;
  add: (field: string, message: string) => void;
}

function problemList(): ProblemList {
  const problems: Array<{ field: string; message: string }> = [];
  return { problems, add: (field, message) => problems.push({ field, message }) };
}

/** The end of a typed day in UTC, as an expiry: "expires on 14 January" means through it. */
function endOfDay(day: string): string {
  return new Date(`${day}T23:59:59.999Z`).toISOString();
}

interface StaffDialogProps {
  trigger: string;
  title: string;
  description?: string;
  submitLabel: string;
  pending: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: () => void;
  failure: ReturnType<typeof useSaveFailure>['failure'];
  dialog: ReturnType<typeof useCommittedDialog>;
  triggerVariant?: 'default' | 'outline';
  children: ReactNode;
}

/** A trigger button and its dialog holding one form. */
function StaffDialog({
  trigger,
  title,
  description,
  submitLabel,
  pending,
  open,
  onOpenChange,
  onSubmit,
  failure,
  dialog,
  triggerVariant = 'outline',
  children,
}: StaffDialogProps) {
  const t = useTranslations('englishOnly.staff.orgAi.forms');
  return (
    <>
      <Button variant={triggerVariant} onClick={() => onOpenChange(true)}>
        {trigger}
      </Button>
      <Dialog open={open} onOpenChange={dialog.onOpenChange}>
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            {description && <DialogDescription>{description}</DialogDescription>}
          </DialogHeader>
          <form
            method="post"
            noValidate
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              onSubmit();
            }}
          >
            {children}
            <DialogFooter className="flex-col items-stretch gap-2 sm:flex-col">
              <div className="flex flex-wrap justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  {...dialog.cancelProps}
                  onClick={() => dialog.onOpenChange(false)}
                >
                  {t('cancel')}
                </Button>
                <Button type="submit" {...dialog.actionProps({ disabled: pending })}>
                  {pending ? t('saving') : submitLabel}
                </Button>
              </div>
              <SaveError failure={failure} />
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** The dialog's open state, its save state, its failure and its lock, together. */
function useStaffDialog(fallback: string, reset: () => void) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const save = useSaveFailure({ fallback, fields: NO_SERVER_FIELDS });
  const dialog = useCommittedDialog({
    open,
    pending,
    onClose: () => {
      setOpen(false);
      reset();
    },
    onOpen: () => setOpen(true),
    clear: save.clear,
  });
  return { open, setOpen, pending, setPending, save, dialog };
}

/** Reason field, with its help and an optional line under it. */
function ReasonField({
  id,
  value,
  onChange,
  help,
  note,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  help: string;
  note?: string | null;
}) {
  const t = useTranslations('englishOnly.staff.orgAi.forms');
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>
        {t('reason')}{' '}
        <FieldHelp title={t('reason')}>
          <p>{help}</p>
        </FieldHelp>
      </Label>
      <Textarea
        id={id}
        name={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        rows={3}
      />
      {note && <p className="text-muted-foreground text-xs">{note}</p>}
    </div>
  );
}

/** Expiry: never, or a date. */
function ExpiryField({
  id,
  never,
  onNever,
  day,
  onDay,
}: {
  id: string;
  never: boolean;
  onNever: (never: boolean) => void;
  day: string;
  onDay: (day: string) => void;
}) {
  const t = useTranslations('englishOnly.staff.orgAi.forms');
  return (
    <fieldset className="space-y-1.5">
      <legend className="text-sm font-medium">
        {t('expiry')}{' '}
        <FieldHelp title={t('expiry')}>
          <p>{t('help.expiry')}</p>
        </FieldHelp>
      </legend>
      <div className="flex flex-wrap items-center gap-4 text-sm">
        <label className="flex items-center gap-2">
          <input type="radio" name={`${id}-never`} checked={never} onChange={() => onNever(true)} />
          {t('never')}
        </label>
        <label className="flex items-center gap-2">
          <input
            type="radio"
            name={`${id}-never`}
            checked={!never}
            onChange={() => onNever(false)}
          />
          {t('onDate')}
        </label>
        {!never && (
          <Input
            id={id}
            name={id}
            type="date"
            className="w-auto"
            value={day}
            onChange={(e) => onDay(e.target.value)}
          />
        )}
      </div>
    </fieldset>
  );
}

function unitsLabel(measure: BalanceMeasure): string {
  return measure.unit ? measure.unit.plural : (measure.currency ?? '').toUpperCase();
}

// ─── Grant ──────────────────────────────────────────────────────────────────

export interface GrantFormProps {
  orgId: string;
  measure: BalanceMeasure;
  /** Whether the org sees the reason: the app's display setting. */
  orgSeesReason: boolean;
}

export function GrantCreditsDialog({ orgId, measure, orgSeesReason }: GrantFormProps) {
  const t = useTranslations('englishOnly.staff.orgAi.forms');
  const locale = useLocale();
  const router = useRouter();
  const [amount, setAmount] = useState('');
  const [never, setNever] = useState(true);
  const [day, setDay] = useState('');
  const [reason, setReason] = useState('');
  const reset = () => {
    setAmount('');
    setNever(true);
    setDay('');
    setReason('');
  };
  const { open, setOpen, pending, setPending, save, dialog } = useStaffDialog(
    t('grant.failed'),
    reset
  );
  const micros = parseScaled(amount, 6);
  const amountText =
    micros && micros > 0n ? balanceAmount(locale, micros.toString(), measure) : null;

  const submit = async () => {
    save.clear();
    const check = problemList();
    if (micros === null || micros <= 0n) check.add('grant-amount', t('invalidAmount'));
    if (!never && !dateSchema.safeParse(day).success) check.add('grant-expiry', t('invalidDate'));
    if (!reasonSchema.safeParse(reason).success) check.add('grant-reason', t('invalidReason'));
    if (save.block(check.problems) || micros === null) return;
    setPending(true);
    try {
      await apiClient.post(API.ADMIN.orgBalanceGrants(orgId), {
        body: {
          amountMicros: micros.toString(),
          reason: reason.trim(),
          expiresAt: never ? null : endOfDay(day),
        },
      });
      setOpen(false);
      reset();
      router.refresh();
    } catch (error) {
      save.report(error);
    } finally {
      setPending(false);
    }
  };

  return (
    <StaffDialog
      trigger={t('grant.trigger', { unit: unitsLabel(measure) })}
      title={t('grant.title', { unit: unitsLabel(measure) })}
      submitLabel={amountText ? t('grant.submitAmount', { amount: amountText }) : t('grant.submit')}
      pending={pending}
      open={open}
      onOpenChange={(next) => (next ? setOpen(true) : dialog.onOpenChange(false))}
      onSubmit={() => void submit()}
      failure={save.failure}
      dialog={dialog}
    >
      <div className="space-y-1.5">
        <Label htmlFor="grant-amount">
          {t('amountIn', { unit: unitsLabel(measure) })}{' '}
          <FieldHelp title={t('amountIn', { unit: unitsLabel(measure) })}>
            <p>{t('help.grantAmount')}</p>
          </FieldHelp>
        </Label>
        <Input
          id="grant-amount"
          name="grant-amount"
          inputMode="decimal"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
        />
      </div>
      <ExpiryField id="grant-expiry" never={never} onNever={setNever} day={day} onDay={setDay} />
      <ReasonField
        id="grant-reason"
        value={reason}
        onChange={setReason}
        help={t('help.reason')}
        note={orgSeesReason ? t('grant.orgSeesReason') : t('grant.orgDoesNotSeeReason')}
      />
    </StaffDialog>
  );
}

// ─── Adjust ─────────────────────────────────────────────────────────────────

export interface AdjustFormProps {
  orgId: string;
  measure: BalanceMeasure;
  /** The balance now, in micros, which a correction down may not pass. */
  balanceMicros: string;
  /**
   * Give back the credits a pack's failed refund took (t-1232): the form
   * opens filled with the amount and a reason naming the payment, adds to
   * the balance, and the save clears the payment's mark.
   */
  refundFailure?: { paymentId: string; amountMicros: string };
}

export function AdjustBalanceDialog({
  orgId,
  measure,
  balanceMicros,
  refundFailure,
}: AdjustFormProps) {
  const t = useTranslations('englishOnly.staff.orgAi.forms');
  const locale = useLocale();
  const router = useRouter();
  const initialAmount = refundFailure ? microsDecimal(refundFailure.amountMicros) : '';
  const initialReason = refundFailure
    ? t('refundFailure.giveBackReason', { payment: refundFailure.paymentId })
    : '';
  const [direction, setDirection] = useState<'up' | 'down'>('up');
  const [amount, setAmount] = useState(initialAmount);
  const [reason, setReason] = useState(initialReason);
  const reset = () => {
    setDirection('up');
    setAmount(initialAmount);
    setReason(initialReason);
  };
  const { open, setOpen, pending, setPending, save, dialog } = useStaffDialog(
    t('adjust.failed'),
    reset
  );
  const micros = parseScaled(amount, 6);
  const balance = toBigInt(balanceMicros);

  const submit = async () => {
    save.clear();
    const check = problemList();
    if (micros === null || micros <= 0n) check.add('adjust-amount', t('invalidAmount'));
    else if (direction === 'down' && micros > balance) {
      check.add(
        'adjust-amount',
        t('adjust.tooMuch', { balance: balanceAmount(locale, balanceMicros, measure) })
      );
    }
    if (!reasonSchema.safeParse(reason).success) check.add('adjust-reason', t('invalidReason'));
    if (save.block(check.problems) || micros === null) return;
    setPending(true);
    try {
      await apiClient.post(API.ADMIN.orgBalanceAdjustments(orgId), {
        body: {
          amountMicros: (direction === 'down' ? -micros : micros).toString(),
          reason: reason.trim(),
          ...(refundFailure
            ? {
                refundFailurePaymentId: refundFailure.paymentId,
                refundFailureMicros: refundFailure.amountMicros,
              }
            : {}),
        },
      });
      setOpen(false);
      reset();
      router.refresh();
    } catch (error) {
      save.report(error);
    } finally {
      setPending(false);
    }
  };

  const current = balanceAmount(locale, balanceMicros, measure);
  return (
    <StaffDialog
      trigger={refundFailure ? t('refundFailure.giveBack') : t('adjust.trigger')}
      title={refundFailure ? t('refundFailure.giveBackTitle') : t('adjust.title')}
      description={
        refundFailure
          ? t('refundFailure.giveBackDescription', {
              amount: balanceAmount(locale, refundFailure.amountMicros, measure),
              balance: current,
            })
          : t('adjust.current', { balance: current })
      }
      submitLabel={direction === 'down' ? t('adjust.submitDown') : t('adjust.submitUp')}
      pending={pending}
      open={open}
      onOpenChange={(next) => (next ? setOpen(true) : dialog.onOpenChange(false))}
      onSubmit={() => void submit()}
      failure={save.failure}
      dialog={dialog}
    >
      {/* Giving a failed refund's credits back only ever adds (t-1232). */}
      <fieldset className="space-y-1.5" hidden={refundFailure !== undefined}>
        <legend className="text-sm font-medium">
          {t('adjust.direction')}{' '}
          <FieldHelp title={t('adjust.direction')}>
            <p>{t('help.adjustDirection')}</p>
          </FieldHelp>
        </legend>
        <div className="flex gap-4 text-sm">
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name="adjust-direction"
              checked={direction === 'up'}
              onChange={() => setDirection('up')}
            />
            {t('adjust.up')}
          </label>
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name="adjust-direction"
              checked={direction === 'down'}
              onChange={() => setDirection('down')}
            />
            {t('adjust.down')}
          </label>
        </div>
      </fieldset>
      <div className="space-y-1.5">
        <Label htmlFor="adjust-amount">
          {t('amountIn', { unit: unitsLabel(measure) })}{' '}
          <FieldHelp title={t('amountIn', { unit: unitsLabel(measure) })}>
            <p>{refundFailure ? t('help.giveBackAmount') : t('help.adjustAmount')}</p>
          </FieldHelp>
        </Label>
        <Input
          id="adjust-amount"
          name="adjust-amount"
          inputMode="decimal"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
        />
      </div>
      <ReasonField id="adjust-reason" value={reason} onChange={setReason} help={t('help.reason')} />
    </StaffDialog>
  );
}

// ─── A failed refund settled another way (t-1232) ───────────────────────────

export interface SettleRefundFailureProps {
  orgId: string;
  paymentId: string;
  /** The mark's micros as this page shows it, so a mark changed since is refused. */
  markMicros: string;
}

/** Mark a pack's failed refund settled another way: a reason, and the mark clears. */
export function SettleRefundFailureDialog({
  orgId,
  paymentId,
  markMicros,
}: SettleRefundFailureProps) {
  const t = useTranslations('englishOnly.staff.orgAi.forms');
  const router = useRouter();
  const [reason, setReason] = useState('');
  const reset = () => setReason('');
  const { open, setOpen, pending, setPending, save, dialog } = useStaffDialog(
    t('refundFailure.settleFailed'),
    reset
  );
  const fieldId = `settle-reason-${paymentId}`;

  const submit = async () => {
    save.clear();
    const check = problemList();
    if (!reasonSchema.safeParse(reason).success) check.add(fieldId, t('invalidReason'));
    if (save.block(check.problems)) return;
    setPending(true);
    try {
      await apiClient.post(API.ADMIN.orgBalanceRefundFailures(orgId), {
        body: { paymentId, refundFailureMicros: markMicros, reason: reason.trim() },
      });
      setOpen(false);
      reset();
      router.refresh();
    } catch (error) {
      save.report(error);
    } finally {
      setPending(false);
    }
  };

  return (
    <StaffDialog
      trigger={t('refundFailure.settle')}
      title={t('refundFailure.settleTitle')}
      description={t('refundFailure.settleDescription')}
      submitLabel={t('refundFailure.settleSubmit')}
      pending={pending}
      open={open}
      onOpenChange={(next) => (next ? setOpen(true) : dialog.onOpenChange(false))}
      onSubmit={() => void submit()}
      failure={save.failure}
      dialog={dialog}
    >
      <ReasonField id={fieldId} value={reason} onChange={setReason} help={t('help.settleReason')} />
    </StaffDialog>
  );
}

// ─── Writing off waiting AI charges (t-1233) ───────────────────────────────

export interface WriteOffChargesProps {
  orgId: string;
  /** The waiting charges' cost rows, as the page listed them. */
  costLogIds: readonly string[];
  /** Whether this writes off every charge listed, rather than one. */
  all: boolean;
}

/**
 * Write off one waiting AI charge, or every one listed, with a reason. The
 * route refuses, writing off none, when any of them stopped waiting since
 * the page was loaded.
 */
export function WriteOffChargesDialog({ orgId, costLogIds, all }: WriteOffChargesProps) {
  const t = useTranslations('englishOnly.staff.orgAi.forms');
  const router = useRouter();
  const [reason, setReason] = useState('');
  const reset = () => setReason('');
  const { open, setOpen, pending, setPending, save, dialog } = useStaffDialog(
    t('writeOff.failed'),
    reset
  );
  const fieldId = all ? 'write-off-all-reason' : `write-off-reason-${costLogIds[0] ?? ''}`;

  const submit = async () => {
    save.clear();
    const check = problemList();
    if (!reasonSchema.safeParse(reason).success) check.add(fieldId, t('invalidReason'));
    if (save.block(check.problems)) return;
    setPending(true);
    try {
      await apiClient.post(API.ADMIN.orgBalanceWaitingCharges(orgId), {
        body: { costLogIds: [...costLogIds], reason: reason.trim() },
      });
      setOpen(false);
      reset();
      router.refresh();
    } catch (error) {
      save.report(error);
    } finally {
      setPending(false);
    }
  };

  return (
    <StaffDialog
      trigger={all ? t('writeOff.all', { count: costLogIds.length }) : t('writeOff.one')}
      title={all ? t('writeOff.allTitle', { count: costLogIds.length }) : t('writeOff.oneTitle')}
      description={t('writeOff.description')}
      submitLabel={t('writeOff.submit')}
      pending={pending}
      open={open}
      onOpenChange={(next) => (next ? setOpen(true) : dialog.onOpenChange(false))}
      onSubmit={() => void submit()}
      failure={save.failure}
      dialog={dialog}
    >
      <ReasonField
        id={fieldId}
        value={reason}
        onChange={setReason}
        help={t('help.writeOffReason')}
      />
    </StaffDialog>
  );
}

// ─── Trying waiting AI charges again (t-1237) ──────────────────────────────

/** What the retry route answers for each charge, checked before it is shown. */
const retriedSchema = z.object({
  retried: z.array(
    z.discriminatedUnion('outcome', [
      z.object({
        costLogId: z.string(),
        outcome: z.literal('charged'),
        amountMicros: z.string().regex(/^-?\d+$/),
      }),
      z.object({ costLogId: z.string(), outcome: z.literal('already_charged') }),
      z.object({ costLogId: z.string(), outcome: z.literal('written_off') }),
      z.object({ costLogId: z.string(), outcome: z.literal('not_charged') }),
      z.object({ costLogId: z.string(), outcome: z.literal('failed'), code: z.string() }),
    ])
  ),
});
type Retried = z.infer<typeof retriedSchema>['retried'];

export interface RetryChargesProps {
  orgId: string;
  /** The waiting charges to try, as the page listed them, with what each call was. */
  charges: ReadonlyArray<{ costLogId: string; what: string }>;
  /** Whether this tries every charge listed that can be tried, rather than one. */
  all: boolean;
  /** How the app charges: the confirmation says what a late charge does under it. */
  way: 'prepaid_unit' | 'prepaid_money' | 'postpaid';
  measure: BalanceMeasure;
}

/**
 * Try one waiting AI charge now, or every one listed that can be tried, and
 * say what happened to each: charged (and for how much), already charged, or
 * failed again with its code. The results stay in the dialog until staff
 * close it, then the page is read again, so a charge that went through
 * leaves the list. The route refuses, trying none, when any of them stopped
 * waiting since the page was loaded or its cost row is gone.
 */
export function RetryChargesDialog({ orgId, charges, all, way, measure }: RetryChargesProps) {
  const t = useTranslations('englishOnly.staff.orgAi.forms');
  const locale = useLocale();
  const router = useRouter();
  const [results, setResults] = useState<Retried | null>(null);
  // The answer was not one this page can read: say so rather than list nothing.
  const [unreadable, setUnreadable] = useState(false);
  // Read when the dialog closes: a retry that ran changed the page.
  const ran = useRef(false);
  const reset = () => {
    setResults(null);
    setUnreadable(false);
    if (ran.current) {
      ran.current = false;
      router.refresh();
    }
  };
  const { open, setOpen, pending, setPending, save, dialog } = useStaffDialog(
    t('retry.failed'),
    reset
  );
  const whatOf = new Map(charges.map((charge) => [charge.costLogId, charge.what]));
  const count = charges.length;

  const submit = async () => {
    save.clear();
    setPending(true);
    try {
      const answer = await apiClient.post<unknown>(API.ADMIN.orgBalanceWaitingChargesRetry(orgId), {
        body: { costLogIds: charges.map((charge) => charge.costLogId) },
      });
      ran.current = true;
      const parsed = retriedSchema.safeParse(answer);
      setResults(parsed.success ? parsed.data.retried : []);
      setUnreadable(!parsed.success);
    } catch (error) {
      // A refusal says the list is stale: closing reads the page again (review round 2).
      ran.current = true;
      save.report(error);
    } finally {
      setPending(false);
    }
  };

  const line = (item: Retried[number]): string => {
    const what = whatOf.get(item.costLogId) ?? item.costLogId;
    switch (item.outcome) {
      case 'charged':
        return t('retry.outcome.charged', {
          what,
          amount: balanceAmount(locale, item.amountMicros, measure),
        });
      case 'failed':
        return t('retry.outcome.failed', { what, code: item.code });
      default:
        return t(`retry.outcome.${item.outcome}`, { what });
    }
  };

  return (
    <>
      <Button variant="outline" onClick={() => setOpen(true)}>
        {all ? t('retry.all', { count }) : t('retry.one')}
      </Button>
      <Dialog open={open} onOpenChange={dialog.onOpenChange}>
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{all ? t('retry.allTitle', { count }) : t('retry.oneTitle')}</DialogTitle>
            <DialogDescription>
              {way === 'postpaid' ? t('retry.descriptionPostpaid') : t('retry.descriptionPrepaid')}
            </DialogDescription>
          </DialogHeader>
          {results === null ? (
            <form
              method="post"
              noValidate
              className="space-y-4"
              onSubmit={(e) => {
                e.preventDefault();
                void submit();
              }}
            >
              <DialogFooter className="flex-col items-stretch gap-2 sm:flex-col">
                <div className="flex flex-wrap justify-end gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    {...dialog.cancelProps}
                    onClick={() => dialog.onOpenChange(false)}
                  >
                    {t('cancel')}
                  </Button>
                  <Button type="submit" {...dialog.actionProps({ disabled: pending })}>
                    {pending ? t('retry.trying') : t('retry.submit')}
                  </Button>
                </div>
                <SaveError failure={save.failure} />
              </DialogFooter>
            </form>
          ) : (
            <div className="space-y-4">
              <div role="status" className="min-w-0 space-y-2" data-testid="retry-results">
                <p className="flex items-center gap-1 text-sm font-medium">
                  {t('retry.results')}
                  <FieldHelp title={t('retry.results')}>
                    <p>{t('help.retryOutcomes')}</p>
                  </FieldHelp>
                </p>
                {unreadable && <p className="text-sm">{t('retry.unreadable')}</p>}
                <ul className="space-y-1 text-sm">
                  {results.map((item) => (
                    <li key={item.costLogId} className="min-w-0 break-words">
                      {line(item)}
                    </li>
                  ))}
                </ul>
              </div>
              <DialogFooter>
                <Button type="button" onClick={() => dialog.onOpenChange(false)}>
                  {t('retry.close')}
                </Button>
              </DialogFooter>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

// ─── Offline purchase ───────────────────────────────────────────────────────

export interface OfflinePurchaseFormProps {
  orgId: string;
  measure: BalanceMeasure;
  /** The org's billing currency, which an offline purchase is always in. */
  currency: string;
}

export function OfflinePurchaseDialog({ orgId, measure, currency }: OfflinePurchaseFormProps) {
  const t = useTranslations('englishOnly.staff.orgAi.forms');
  const router = useRouter();
  const [amount, setAmount] = useState('');
  const [paid, setPaid] = useState('');
  const [reference, setReference] = useState('');
  const [never, setNever] = useState(true);
  const [day, setDay] = useState('');
  const [reason, setReason] = useState('');
  const reset = () => {
    setAmount('');
    setPaid('');
    setReference('');
    setNever(true);
    setDay('');
    setReason('');
  };
  const { open, setOpen, pending, setPending, save, dialog } = useStaffDialog(
    t('offline.failed'),
    reset
  );

  const submit = async () => {
    save.clear();
    const micros = parseScaled(amount, 6);
    const paidMinor = parseMinor(paid, currency);
    const check = problemList();
    if (micros === null || micros <= 0n) check.add('offline-amount', t('invalidAmount'));
    if (paidMinor === null) check.add('offline-paid', t('invalidMoney'));
    if (!referenceSchema.safeParse(reference).success)
      check.add('offline-reference', t('invalidReference'));
    if (!never && !dateSchema.safeParse(day).success) check.add('offline-expiry', t('invalidDate'));
    if (!reasonSchema.safeParse(reason).success) check.add('offline-reason', t('invalidReason'));
    if (save.block(check.problems) || micros === null || paidMinor === null) return;
    setPending(true);
    try {
      await apiClient.post(API.ADMIN.orgBalanceOfflinePurchases(orgId), {
        body: {
          amountMicros: micros.toString(),
          moneyValueMinor: paidMinor.toString(),
          currency,
          reference: reference.trim(),
          reason: reason.trim(),
          expiresAt: never ? null : endOfDay(day),
        },
      });
      setOpen(false);
      reset();
      router.refresh();
    } catch (error) {
      save.report(error);
    } finally {
      setPending(false);
    }
  };

  return (
    <StaffDialog
      trigger={t('offline.trigger')}
      title={t('offline.title')}
      submitLabel={t('offline.submit')}
      pending={pending}
      open={open}
      onOpenChange={(next) => (next ? setOpen(true) : dialog.onOpenChange(false))}
      onSubmit={() => void submit()}
      failure={save.failure}
      dialog={dialog}
    >
      <div className="space-y-1.5">
        <Label htmlFor="offline-amount">
          {t('offline.bought', { unit: unitsLabel(measure) })}{' '}
          <FieldHelp title={t('offline.bought', { unit: unitsLabel(measure) })}>
            <p>{t('help.offlineAmount')}</p>
          </FieldHelp>
        </Label>
        <Input
          id="offline-amount"
          name="offline-amount"
          inputMode="decimal"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="offline-paid">
          {t('offline.paid', { currency: currency.toUpperCase() })}{' '}
          <FieldHelp title={t('offline.paid', { currency: currency.toUpperCase() })}>
            <p>{t('help.offlinePaid')}</p>
          </FieldHelp>
        </Label>
        <Input
          id="offline-paid"
          name="offline-paid"
          inputMode="decimal"
          value={paid}
          onChange={(e) => setPaid(e.target.value)}
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="offline-reference">
          {t('offline.reference')}{' '}
          <FieldHelp title={t('offline.reference')}>
            <p>{t('help.offlineReference')}</p>
          </FieldHelp>
        </Label>
        <Input
          id="offline-reference"
          name="offline-reference"
          value={reference}
          onChange={(e) => setReference(e.target.value)}
        />
      </div>
      <ExpiryField id="offline-expiry" never={never} onNever={setNever} day={day} onDay={setDay} />
      <ReasonField
        id="offline-reason"
        value={reason}
        onChange={setReason}
        help={t('help.reason')}
      />
    </StaffDialog>
  );
}

// ─── A pricing term ─────────────────────────────────────────────────────────

export type PricingTermKind = 'version_pin' | 'tier' | 'markup_override' | 'own_key_fee';

export interface PricingTermFormProps {
  orgId: string;
  kind: PricingTermKind;
  /** Published versions, for a pin. */
  versions: { id: string; number: number }[];
  /** The tiers of the version the org is on, for a tier. */
  tiers: { key: string; label: string }[];
  /** The trigger's words: "Pin to a version", "Change tier"… */
  trigger: string;
}

/** The value "go back to the default" sends. */
const DEFAULT_VALUE = '';

export function PricingTermDialog({ orgId, kind, versions, tiers, trigger }: PricingTermFormProps) {
  const t = useTranslations('englishOnly.staff.orgAi.forms');
  const router = useRouter();
  const [value, setValue] = useState(DEFAULT_VALUE);
  const [later, setLater] = useState(false);
  const [when, setWhen] = useState('');
  const [reason, setReason] = useState('');
  const reset = () => {
    setValue(DEFAULT_VALUE);
    setLater(false);
    setWhen('');
    setReason('');
  };
  const { open, setOpen, pending, setPending, save, dialog } = useStaffDialog(
    t('term.failed'),
    reset
  );

  const submit = async () => {
    save.clear();
    const check = problemList();
    let body: Record<string, unknown> = { kind };
    if (kind === 'version_pin') body.versionId = value === DEFAULT_VALUE ? null : value;
    else if (kind === 'tier') body.tierKey = value === DEFAULT_VALUE ? null : value;
    else if (value === DEFAULT_VALUE) body.bps = null;
    else {
      const bps = percentSchema.safeParse(value);
      if (!bps.success) check.add('term-value', t('invalidPercent'));
      else body.bps = bps.data;
    }
    let effectiveFrom: string | undefined;
    if (later) {
      const parsed = dateTimeSchema.safeParse(when);
      const at = parsed.success ? new Date(when) : null;
      if (!at || Number.isNaN(at.getTime()) || at.getTime() <= Date.now()) {
        check.add('term-when', t('invalidWhen'));
      } else effectiveFrom = at.toISOString();
    }
    if (!reasonSchema.safeParse(reason).success) check.add('term-reason', t('invalidReason'));
    if (save.block(check.problems)) return;
    body = { ...body, reason: reason.trim(), ...(effectiveFrom ? { effectiveFrom } : {}) };
    setPending(true);
    try {
      await apiClient.post(API.ADMIN.orgPricingTerms(orgId), { body });
      setOpen(false);
      reset();
      router.refresh();
    } catch (error) {
      save.report(error);
    } finally {
      setPending(false);
    }
  };

  const isPercent = kind === 'markup_override' || kind === 'own_key_fee';

  return (
    <StaffDialog
      trigger={trigger}
      title={t(`term.title.${kind}`)}
      description={t('term.never')}
      submitLabel={t('term.submit')}
      pending={pending}
      open={open}
      onOpenChange={(next) => (next ? setOpen(true) : dialog.onOpenChange(false))}
      onSubmit={() => void submit()}
      failure={save.failure}
      dialog={dialog}
      triggerVariant="outline"
    >
      <div className="space-y-1.5">
        <Label htmlFor="term-value">
          {t(`term.field.${kind}`)}{' '}
          <FieldHelp title={t(`term.field.${kind}`)}>
            <p>{t(`term.help.${kind}`)}</p>
          </FieldHelp>
        </Label>
        {isPercent ? (
          <>
            <Input
              id="term-value"
              name="term-value"
              inputMode="decimal"
              placeholder={t('term.percentPlaceholder')}
              value={value}
              onChange={(e) => setValue(e.target.value)}
            />
            <p className="text-muted-foreground text-xs">{t('term.percentNote')}</p>
          </>
        ) : (
          <select
            id="term-value"
            name="term-value"
            className="border-input bg-background h-10 w-full rounded-md border px-3 text-sm"
            value={value}
            onChange={(e) => setValue(e.target.value)}
          >
            <option value={DEFAULT_VALUE}>{t(`term.default.${kind}`)}</option>
            {kind === 'version_pin'
              ? versions.map((v) => (
                  <option key={v.id} value={v.id}>
                    {t('term.version', { number: v.number })}
                  </option>
                ))
              : tiers.map((tier) => (
                  <option key={tier.key} value={tier.key}>
                    {tier.label}
                  </option>
                ))}
          </select>
        )}
      </div>
      <fieldset className="space-y-1.5">
        <legend className="text-sm font-medium">
          {t('term.takesEffect')}{' '}
          <FieldHelp title={t('term.takesEffect')}>
            <p>{t('help.takesEffect')}</p>
          </FieldHelp>
        </legend>
        <div className="flex flex-wrap items-center gap-4 text-sm">
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name="term-when-now"
              checked={!later}
              onChange={() => setLater(false)}
            />
            {t('term.now')}
          </label>
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name="term-when-now"
              checked={later}
              onChange={() => setLater(true)}
            />
            {t('term.later')}
          </label>
          {later && (
            <Input
              id="term-when"
              name="term-when"
              type="datetime-local"
              className="w-auto"
              value={when}
              onChange={(e) => setWhen(e.target.value)}
            />
          )}
        </div>
      </fieldset>
      <ReasonField id="term-reason" value={reason} onChange={setReason} help={t('help.reason')} />
    </StaffDialog>
  );
}
