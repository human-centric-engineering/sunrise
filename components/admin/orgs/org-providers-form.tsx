'use client';

/**
 * OrgProvidersForm — an org's approved providers and jurisdictions (§120 t-745)
 *
 * The admin UI for `GET`/`PUT /api/v1/admin/orgs/[id]/providers`. A platform
 * admin ticks the providers the org may use and, optionally, the
 * jurisdictions it is held to; a save replaces the whole policy. The page is
 * platform-admin only because the admin tree is.
 *
 * Two states it says rather than hides:
 *  - **Not enforced** (`TENANCY_MODE=single`): the policy is stored and every
 *    org may still use every provider, so the form stays editable and says so.
 *  - **The install org**: unrestricted by rule, with no set to edit, so the
 *    form is replaced by a sentence.
 */

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { FieldHelp } from '@/components/ui/field-help';
import { SaveError } from '@/components/forms/form-error';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { apiClient } from '@/lib/api/client';
import { API } from '@/lib/api/endpoints';
import { NO_SERVER_FIELDS, useSaveFailure } from '@/lib/hooks/use-save-failure';

/** `GET /api/v1/admin/orgs/[id]/providers`, as the route reports it. */
export interface OrgProviderPolicyView {
  orgId: string;
  unrestricted: boolean;
  enforced: boolean;
  /** Each grant's provider row, with its slug — `null` once that row is deleted. */
  approved: { id: string; slug: string | null }[];
  jurisdictions: string[] | null;
}

/** The provider fields the form lists. */
export interface OrgProviderOption {
  id: string;
  slug: string;
  name: string;
  isActive: boolean;
  jurisdiction: string | null;
}

export interface OrgProvidersFormProps {
  orgId: string;
  policy: OrgProviderPolicyView;
  providers: OrgProviderOption[];
}

/** `"eu, us"` → `["eu", "us"]`; the API upper-cases and validates each code. */
function parseJurisdictions(text: string): string[] {
  return text
    .split(',')
    .map((code) => code.trim())
    .filter((code) => code.length > 0);
}

export function OrgProvidersForm({ orgId, policy: initial, providers }: OrgProvidersFormProps) {
  // English-only (#1450): a staff screen, catalogued so an app can reword the tenant.
  const t = useTranslations('englishOnly.staff.providers');
  const [policy, setPolicy] = useState(initial);
  const [approvedIds, setApprovedIds] = useState(
    () => new Set(initial.approved.map((grant) => grant.id))
  );
  const [restricted, setRestricted] = useState(initial.jurisdictions !== null);
  const [jurisdictionText, setJurisdictionText] = useState(
    (initial.jurisdictions ?? []).join(', ')
  );
  const router = useRouter();
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  // No field shows its own message, so every one the server sends joins the
  // summary by Save: a validation error's top-level message is only "Invalid
  // request body", and the field messages say which code was wrong.
  const saveFailure = useSaveFailure({
    fallback: 'Could not save the approved providers',
    fields: NO_SERVER_FIELDS,
  });

  if (policy.unrestricted) {
    return <p className="text-muted-foreground text-sm">{t('installOrg')}</p>;
  }

  // A grant whose provider row was deleted is inert; a save (which names
  // providers by slug) drops it.
  const orphaned = policy.approved.filter((grant) => grant.slug === null).length;
  // A save replaces the whole policy, so a grant for a provider this list
  // does not show (one created since the page loaded) is carried over by slug
  // rather than silently revoked.
  const listed = new Set(providers.map((p) => p.id));
  const unlisted = policy.approved.flatMap((grant) =>
    grant.slug !== null && !listed.has(grant.id) ? [grant.slug] : []
  );
  // Nothing typed yet is not "restricted to nothing": the save refuses an
  // empty list, so no provider is flagged as outside it until a code is named.
  const codes = restricted ? parseJurisdictions(jurisdictionText) : [];
  const allowed = codes.length > 0 ? new Set(codes.map((code) => code.toUpperCase())) : null;

  const toggle = (id: string, on: boolean) => {
    setSaved(false);
    setApprovedIds((current) => {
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
      const updated = await apiClient.put<OrgProviderPolicyView>(API.ADMIN.orgProviders(orgId), {
        body: {
          approved: [
            ...providers.filter((p) => approvedIds.has(p.id)).map((p) => p.slug),
            ...unlisted,
          ],
          jurisdictions: restricted ? parseJurisdictions(jurisdictionText) : null,
        },
      });
      setPolicy(updated);
      setApprovedIds(new Set(updated.approved.map((grant) => grant.id)));
      setRestricted(updated.jurisdictions !== null);
      setJurisdictionText((updated.jurisdictions ?? []).join(', '));
      setSaved(true);
      // The privacy services card reads this policy too (its countries, and
      // whether the slice can be read), so the page is loaded again (§128 t-1248).
      router.refresh();
    } catch (err) {
      saveFailure.report(err);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-5">
      {!policy.enforced && (
        <div className="border-tone-warning-foreground/40 bg-tone-warning rounded-md border p-3 text-sm">
          {t('notEnforced')}
        </div>
      )}

      <fieldset className="grid gap-2">
        <legend className="mb-2 text-sm font-medium">
          Approved providers{' '}
          <FieldHelp title={t('approvedHelpTitle')}>
            <p>{t('approvedHelp')}</p>
            <p className="mt-2">
              A grant follows the provider itself, so renaming a provider keeps it. An inactive
              provider can be approved ahead of being switched on.
            </p>
          </FieldHelp>
        </legend>
        {providers.length === 0 ? (
          <p className="text-muted-foreground text-sm">No providers are configured yet.</p>
        ) : (
          <div className="space-y-2 rounded-md border p-3">
            {providers.map((p) => {
              const outside =
                allowed !== null &&
                approvedIds.has(p.id) &&
                (p.jurisdiction === null || !allowed.has(p.jurisdiction.toUpperCase()));
              return (
                <label key={p.id} className="flex flex-wrap items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="border-input rounded"
                    checked={approvedIds.has(p.id)}
                    onChange={(e) => toggle(p.id, e.target.checked)}
                  />
                  {p.name}
                  <span className="text-muted-foreground font-mono text-xs">{p.slug}</span>
                  {p.jurisdiction && (
                    <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                      {p.jurisdiction}
                    </Badge>
                  )}
                  {!p.isActive && (
                    <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">
                      inactive
                    </Badge>
                  )}
                  {outside && (
                    <span className="text-tone-warning-foreground text-xs">
                      · outside the jurisdictions below, so still refused
                    </span>
                  )}
                </label>
              );
            })}
          </div>
        )}
        {orphaned > 0 && (
          <p className="text-muted-foreground text-xs">
            {orphaned} grant{orphaned === 1 ? ' names a provider' : 's name providers'} that has
            since been deleted. {orphaned === 1 ? 'It grants' : 'They grant'} nothing, and saving
            removes {orphaned === 1 ? 'it' : 'them'}.
          </p>
        )}
      </fieldset>

      <div className="grid gap-2">
        <div className="flex items-center gap-2">
          <Switch
            id="restrict-jurisdictions"
            checked={restricted}
            onCheckedChange={(on) => {
              setSaved(false);
              setRestricted(on);
            }}
          />
          <Label htmlFor="restrict-jurisdictions">
            Restrict to jurisdictions{' '}
            <FieldHelp title={t('jurisdictionsHelpTitle')}>
              <p>{t('jurisdictionsHelp')}</p>
              <p className="mt-2">
                Codes are short and case-insensitive, separated by commas: for example{' '}
                <code>EU, UK</code>.
              </p>
            </FieldHelp>
          </Label>
        </div>
        {restricted && (
          <Input
            id="jurisdictions"
            aria-label="Jurisdictions"
            placeholder="EU, UK"
            value={jurisdictionText}
            onChange={(e) => {
              setSaved(false);
              setJurisdictionText(e.target.value);
            }}
            className="max-w-sm font-mono"
          />
        )}
      </div>

      <div className="space-y-2">
        <div className="flex items-center gap-3">
          <Button onClick={() => void save()} disabled={saving}>
            {saving ? 'Saving…' : 'Save approved providers'}
          </Button>
          {saved && <span className="text-tone-success-foreground text-sm">Saved</span>}
        </div>
        <SaveError failure={saveFailure.failure} />
      </div>
    </div>
  );
}
