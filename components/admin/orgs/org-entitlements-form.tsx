'use client';

/**
 * OrgEntitlementsForm — the switches an org has (§135 t-1033)
 *
 * The admin UI for `/api/v1/admin/orgs/[id]/entitlements`. A platform admin
 * ticks the switches the org has; a save (`PATCH`) sets only the switches the
 * admin changed, so one left at its default stays at its default and follows
 * it if the app changes it, and one the form was not shown is left alone.
 * Clearing (`DELETE`) puts every switch back to its default. The page renders
 * this only when the app registers at least one switch, or its registration
 * failed, so vanilla Sunrise shows nothing new.
 *
 * What it says rather than hides:
 *  - **Nothing set**: every switch is at its default, and the boxes show those
 *    defaults. A switch the admin changes is set on the organisation itself.
 *  - **At its default**: a switch nobody has set here, which follows its
 *    default until someone changes it, or sets it as it is ("Set it here").
 *  - **Unreadable**: the stored switches could not be read, so the org has
 *    none until it is saved again; a save names every switch shown, so it can
 *    set the org to none in one go.
 *  - **Stored but not registered**: keys no app registers any more. They are
 *    off, and a save keeps them.
 *  - **Cannot change here**: at `multi`, from a customer's org, the switches
 *    are shown but can only be changed from the install organisation.
 *  - **Registration failed**: the app's switches could not be registered, so
 *    every organisation has none of them.
 *
 * A host that shows the switches elsewhere takes what each write stored from
 * `onSaved`, rather than reading them again.
 */

import { useState } from 'react';
import { useTranslations } from 'next-intl';

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { SharedSettingsReadOnlyNotice } from '@/components/admin/shared-settings-access';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { FieldHelp } from '@/components/ui/field-help';
import { SaveError } from '@/components/forms/form-error';
import { apiClient } from '@/lib/api/client';
import { API } from '@/lib/api/endpoints';
import { useCommittedDialog } from '@/lib/hooks/use-committed-dialog';
import { NO_SERVER_FIELDS, useSaveFailure } from '@/lib/hooks/use-save-failure';

/** `GET /api/v1/admin/orgs/[id]/entitlements`, as the route reports it. */
export interface OrgEntitlementsView {
  orgId: string;
  nothingSet: boolean;
  unreadable: boolean;
  /** Whether this caller may change them from where they are. */
  mayChange: boolean;
  /** The app's switches failed to register, so every org has none of them. */
  registrationFailed: boolean;
  switches: {
    key: string;
    label: string;
    description: string;
    whenNothingSet: boolean;
    /** `'org'` when the org's own admins may set it too (t-1054). Absent from an older server. */
    setBy?: 'platform' | 'org';
    on: boolean;
    /** Nobody has set it on this org, so it follows `whenNothingSet`. */
    atDefault: boolean;
  }[];
  unregistered: string[];
}

export interface OrgEntitlementsFormProps {
  orgId: string;
  entitlements: OrgEntitlementsView;
  /**
   * Called with what the server stored, each time a save or a clear lands
   * (#1325). Not called when a write fails. For a host that shows the
   * switches somewhere else too, such as a row in a list: re-reading them
   * when the form closes can reach the server before a write still in flight
   * has committed, and show the switches as they were.
   */
  onSaved?: (view: OrgEntitlementsView) => void;
}

function onKeys(view: OrgEntitlementsView): Set<string> {
  return new Set(view.switches.filter((s) => s.on).map((s) => s.key));
}

export function OrgEntitlementsForm({
  orgId,
  entitlements: initial,
  onSaved,
}: OrgEntitlementsFormProps) {
  // English-only (#1450): a staff screen, catalogued so an app can reword the tenant.
  const t = useTranslations('englishOnly.staff.entitlements');
  const [view, setView] = useState(initial);
  const [ticked, setTicked] = useState(() => onKeys(initial));
  const [saving, setSaving] = useState(false);
  // What the last write that landed did, said beside the buttons.
  const [done, setDone] = useState<'Saved' | 'Cleared to defaults' | null>(null);
  const [confirmingClear, setConfirmingClear] = useState(false);
  // Switches at their default the admin chose to set here as they are, so a
  // later change to the default does not reach this org.
  const [pinned, setPinned] = useState<ReadonlySet<string>>(() => new Set());
  // No field shows its own message, so every one the server sends joins the
  // summary by Save.
  const saveFailure = useSaveFailure({
    fallback: 'Could not save the switches',
    fields: NO_SERVER_FIELDS,
  });
  // Clearing is confirmed in its dialog, so its failure shows there.
  const clearFailure = useSaveFailure({
    fallback: 'Could not clear the switches',
    fields: NO_SERVER_FIELDS,
  });
  const clearDialog = useCommittedDialog({
    open: confirmingClear,
    pending: saving,
    onClose: () => setConfirmingClear(false),
    clear: clearFailure.clear,
  });

  const toggle = (key: string, on: boolean) => {
    setDone(null);
    setTicked((current) => {
      const next = new Set(current);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  };

  const pin = (key: string, yes: boolean) => {
    setDone(null);
    setPinned((current) => {
      const next = new Set(current);
      if (yes) next.add(key);
      else next.delete(key);
      return next;
    });
  };

  /**
   * What the write stored, or null when it failed; a failure is shown by
   * `failure`. The caller hands the stored view to `onSaved`, outside this
   * try, so an error in the host's callback is never shown as a failed save.
   */
  const write = async (
    send: () => Promise<OrgEntitlementsView>,
    failure: typeof saveFailure,
    said: NonNullable<typeof done>
  ): Promise<OrgEntitlementsView | null> => {
    failure.clear();
    setSaving(true);
    setDone(null);
    try {
      const updated = await send();
      setView(updated);
      setTicked(onKeys(updated));
      setPinned(new Set());
      // Whichever write failed before, the switches are now as shown.
      saveFailure.clear();
      clearFailure.clear();
      setDone(said);
      return updated;
    } catch (err) {
      failure.report(err);
      return null;
    } finally {
      setSaving(false);
    }
  };

  // Only what the admin changed or chose to set here: a switch left as it was
  // is not named, so one at its default is not turned into a choice nobody
  // made. Over a slice that could not be read, every switch shown is named,
  // since the save is the whole answer (none ticked sets every one off).
  const named = (s: OrgEntitlementsView['switches'][number]) =>
    view.unreadable || pinned.has(s.key) || ticked.has(s.key) !== s.on;
  const changed = {
    on: view.switches.filter((s) => named(s) && ticked.has(s.key)).map((s) => s.key),
    off: view.switches.filter((s) => named(s) && !ticked.has(s.key)).map((s) => s.key),
  };
  const anyChange = changed.on.length + changed.off.length > 0;

  const save = async () => {
    const stored = await write(
      () =>
        apiClient.patch<OrgEntitlementsView>(API.ADMIN.orgEntitlements(orgId), {
          body: changed,
        }),
      saveFailure,
      'Saved'
    );
    if (stored) onSaved?.(stored);
  };

  const clearToDefaults = async () => {
    const stored = await write(
      () => apiClient.delete<OrgEntitlementsView>(API.ADMIN.orgEntitlements(orgId)),
      clearFailure,
      'Cleared to defaults'
    );
    if (!stored) return;
    // Closed before the host hears, so a host error cannot hold the dialog
    // open over a clear that has already happened.
    setConfirmingClear(false);
    onSaved?.(stored);
  };

  if (view.registrationFailed) {
    return <p className="text-destructive text-sm">{t('registrationFailed')}</p>;
  }

  return (
    <div className="space-y-5">
      {view.unreadable && (
        <div className="border-tone-warning-foreground/40 bg-tone-warning rounded-md border p-3 text-sm">
          {t('unreadable')}{' '}
          {view.mayChange ? 'Tick what it should have and save.' : t('unreadableFromInstall')}
        </div>
      )}
      {view.nothingSet && <p className="text-muted-foreground text-sm">{t('nothingSet')}</p>}
      {/* The shared notice: it offers the switch, or says why there is none. Why
          the switches are read-only from a customer's org. */}
      {!view.mayChange && <SharedSettingsReadOnlyNotice reason={t('readOnly')} />}

      {/* Locked while a save runs, so a tick made meanwhile is not lost when it lands. */}
      <fieldset className="grid gap-2" disabled={saving || !view.mayChange}>
        <legend className="mb-2 text-sm font-medium">
          {t('legend')}{' '}
          <FieldHelp title="Entitlement switches">
            <p>{t.rich('helpSwitches', { em: (chunks) => <em>{chunks}</em> })}</p>
            <p className="mt-2">{t.rich('helpDefaults', { em: (chunks) => <em>{chunks}</em> })}</p>
          </FieldHelp>
        </legend>
        <div className="space-y-3 rounded-md border p-3">
          {view.switches.map((s) => (
            <div key={s.key} className="flex items-start gap-2 text-sm">
              <input
                id={`entitlement-${s.key}`}
                type="checkbox"
                className="border-input mt-0.5 rounded"
                checked={ticked.has(s.key)}
                onChange={(e) => toggle(s.key, e.target.checked)}
              />
              <div className="space-y-0.5">
                <label
                  htmlFor={`entitlement-${s.key}`}
                  className="flex flex-wrap items-center gap-2"
                >
                  {s.label}
                  <span className="text-muted-foreground font-mono text-xs">{s.key}</span>
                  {s.whenNothingSet && (
                    <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                      on by default
                    </Badge>
                  )}
                  {s.setBy === 'org' && (
                    <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                      {t('orgCanChange')}
                    </Badge>
                  )}
                </label>
                {s.description && <p className="text-muted-foreground text-xs">{s.description}</p>}
                {s.atDefault && (
                  <p className="text-muted-foreground text-xs italic">
                    {pinned.has(s.key) ? (
                      <>
                        {t('willBeSet')}{' '}
                        <button
                          type="button"
                          className="underline"
                          onClick={() => pin(s.key, false)}
                        >
                          Undo
                        </button>
                      </>
                    ) : (
                      <>
                        {view.nothingSet ? 'At its default.' : t('notSetYet')}{' '}
                        <button
                          type="button"
                          className="underline"
                          aria-label={t('setItHereLabel', { label: s.label })}
                          onClick={() => pin(s.key, true)}
                        >
                          Set it here
                        </button>
                      </>
                    )}
                  </p>
                )}
              </div>
            </div>
          ))}
        </div>
        {view.unregistered.length > 0 && (
          <p className="text-muted-foreground text-xs">
            Also stored: <span className="font-mono">{view.unregistered.join(', ')}</span>. Nothing
            registers {view.unregistered.length === 1 ? 'it' : 'them'} any more, so{' '}
            {view.unregistered.length === 1 ? 'it is' : 'they are'} off. Saving keeps{' '}
            {view.unregistered.length === 1 ? 'it' : 'them'}.
          </p>
        )}
      </fieldset>

      {view.mayChange && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-3">
            <Button onClick={() => void save()} disabled={saving || !anyChange}>
              {saving ? 'Saving…' : 'Save switches'}
            </Button>
            {!view.nothingSet && (
              <Button variant="outline" onClick={() => setConfirmingClear(true)} disabled={saving}>
                Clear to defaults
              </Button>
            )}
            {done && <span className="text-tone-success-foreground text-sm">{done}</span>}
          </div>
          <SaveError failure={saveFailure.failure} />
        </div>
      )}

      <AlertDialog open={confirmingClear} onOpenChange={clearDialog.onOpenChange}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('clearTitle')}</AlertDialogTitle>
            <AlertDialogDescription>{t('clearDescription')}</AlertDialogDescription>
          </AlertDialogHeader>
          <SaveError failure={clearFailure.failure} />
          <AlertDialogFooter>
            <AlertDialogCancel {...clearDialog.cancelProps}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              {...clearDialog.actionProps()}
              onClick={(e) => clearDialog.confirm(e, clearToDefaults)}
            >
              Clear to defaults
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
