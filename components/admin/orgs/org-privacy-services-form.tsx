'use client';

/**
 * OrgPrivacyServicesForm — the outside privacy services an org allows (§128 t-1248)
 *
 * The admin UI for `GET`/`PUT /api/v1/admin/orgs/[id]/privacy-services`
 * (t-1247). Lists every `external` adapter the app registered (a detector,
 * classifier or attachment reader (§129) run by another company); a platform
 * admin ticks those the org
 * allows, and Save replaces the list. Services the app runs itself, and
 * checks inside the app, need no approval and are not listed.
 *
 * What the privacy layer would do is the route's answer, never worked out
 * here: a ticked service the route reports as not permitted (outside the
 * org's countries) says so, as the provider list does.
 *
 * States it says rather than hides, each a sentence in place of the list:
 *  - the install org, which may use every service by rule;
 *  - a single-organisation install, where no approval is needed;
 *  - the app's privacy init failed, so no service is registered;
 *  - the org's provider policy cannot be read, so its providers come first;
 *  - the app registers no outside service, so there is nothing to approve.
 */

import { useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { FieldHelp } from '@/components/ui/field-help';
import { SaveError } from '@/components/forms/form-error';
import { apiClient } from '@/lib/api/client';
import { API } from '@/lib/api/endpoints';
import { NO_SERVER_FIELDS, useSaveFailure } from '@/lib/hooks/use-save-failure';

/** `GET /api/v1/admin/orgs/[id]/privacy-services`, as the route reports it. */
export interface OrgPrivacyServicesView {
  orgId: string;
  unrestricted: boolean;
  enforced: boolean;
  unreadable: boolean;
  approved: string[];
  jurisdictions: string[] | null;
  appInitFailed: boolean;
  services: {
    id: string;
    kind: 'detector' | 'classifier' | 'processor';
    jurisdiction: string | null;
    approved: boolean;
    permitted: boolean;
  }[];
}

export interface OrgPrivacyServicesFormProps {
  orgId: string;
  view: OrgPrivacyServicesView;
}

const sentence = (text: ReactNode) => <p className="text-muted-foreground text-sm">{text}</p>;

export function OrgPrivacyServicesForm({ orgId, view: initial }: OrgPrivacyServicesFormProps) {
  // English-only (#1450): a staff screen, catalogued so an app can reword the tenant.
  const t = useTranslations('englishOnly.staff.privacyServices');
  const [view, setView] = useState(initial);
  const [ticked, setTicked] = useState(() => new Set(initial.approved));
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  // No field shows its own message: everything the server says joins the
  // summary by Save (an unknown id's message names it).
  const saveFailure = useSaveFailure({ fallback: t('saveFailed'), fields: NO_SERVER_FIELDS });

  if (view.unrestricted) return sentence(t('installOrg'));
  if (!view.enforced) return sentence(t('notEnforced'));
  if (view.appInitFailed) {
    return <p className="text-sm text-amber-700 dark:text-amber-400">{t('appInitFailed')}</p>;
  }
  if (view.services.length === 0) return sentence(t('nothingToApprove'));
  if (view.unreadable) {
    return <p className="text-sm text-amber-700 dark:text-amber-400">{t('unreadable')}</p>;
  }

  const toggle = (id: string, on: boolean) => {
    setSaved(false);
    setTicked((current) => {
      const next = new Set(current);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const save = async () => {
    saveFailure.clear();
    setSaving(true);
    setSaved(false);
    try {
      // Only services the app still registers: an approval for one it has
      // since removed grants nothing, and the route refuses an unknown id.
      const updated = await apiClient.put<OrgPrivacyServicesView>(
        API.ADMIN.orgPrivacyServices(orgId),
        { body: { approved: view.services.filter((s) => ticked.has(s.id)).map((s) => s.id) } }
      );
      setView(updated);
      setTicked(new Set(updated.approved));
      setSaved(true);
    } catch (err) {
      saveFailure.report(err);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      <p className="text-muted-foreground text-sm">{t('description')}</p>
      <fieldset className="grid gap-2">
        <legend className="mb-2 text-sm font-medium">
          {t('heading')}{' '}
          <FieldHelp title={t('listHelpTitle')}>
            <p>{t('listHelp')}</p>
            <p className="mt-2">{t('listHelpCountries')}</p>
          </FieldHelp>
        </legend>
        <div className="space-y-1">
          {view.services.map((service) => {
            const on = ticked.has(service.id);
            // The route's answer for the saved list: ticked, saved, and still
            // not called, because it is outside the org's countries.
            const outside = on && service.approved && !service.permitted;
            const inputId = `privacy-service-${service.id}`;
            return (
              <div key={service.id} className="flex min-h-11 items-start gap-2">
                <input
                  id={inputId}
                  type="checkbox"
                  className="mt-1 h-4 w-4 rounded border-gray-300"
                  checked={on}
                  // Locked while a save runs: its answer replaces the ticks.
                  disabled={saving}
                  onChange={(e) => toggle(service.id, e.target.checked)}
                />
                <label htmlFor={inputId} className="min-w-0 text-sm">
                  <code className="font-mono text-xs break-all">{service.id}</code>{' '}
                  <span className="text-muted-foreground text-xs">
                    · {t('anotherCompany')} · {service.jurisdiction ?? t('noCountry')}
                  </span>
                  {outside && (
                    <span className="mt-0.5 block text-xs text-amber-700 dark:text-amber-400">
                      {t('outsideCountries', { countries: (view.jurisdictions ?? []).join(', ') })}
                    </span>
                  )}
                </label>
              </div>
            );
          })}
        </div>
        <p className="text-muted-foreground text-xs">{t('notListed')}</p>
      </fieldset>

      <div className="space-y-2">
        <div className="flex items-center justify-end gap-3">
          {saved && <span className="text-sm text-green-600">{t('saved')}</span>}
          <Button onClick={() => void save()} disabled={saving}>
            {saving ? t('saving') : t('save')}
          </Button>
        </div>
        <SaveError failure={saveFailure.failure} />
      </div>
    </div>
  );
}
