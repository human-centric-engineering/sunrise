'use client';

/**
 * Subdomain names platform staff have blocked from every org (§140 t-1137).
 *
 * Over `/api/v1/admin/subdomains/blocked`: block a name with a reason
 * (`POST`), unblock one (`DELETE …/blocked/[name]`). Blocking a name an org
 * holds takes it from that org in the same change, as a revocation does, and
 * the name field's help says so. The routes decide, including that
 * these changes are made from the install organisation only. Staff-only, so
 * the copy is English.
 */

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { FieldHelp } from '@/components/ui/field-help';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { FormError, SaveError } from '@/components/forms/form-error';
import { apiClient } from '@/lib/api/client';
import { API } from '@/lib/api/endpoints';
import { NO_SERVER_FIELDS, useSaveFailure } from '@/lib/hooks/use-save-failure';
import { blockSubdomainNameSchema } from '@/lib/validations/tenancy';

/** One blocked name as `GET /api/v1/admin/subdomains/blocked` returns it. */
export interface BlockedNameRow {
  id: string;
  name: string;
  reason: string;
  createdAt: string;
  blockedBy: { id: string; name: string | null } | null;
}

export interface BlockedNamesProps {
  blocked: BlockedNameRow[];
}

// The route's own schema, with a name required: the route's bound is a length
// only, because the name rules decide the rest.
const blockFormSchema = blockSubdomainNameSchema.extend({
  name: blockSubdomainNameSchema.shape.name.trim().min(1, 'Enter a name'),
});

type BlockFormData = z.infer<typeof blockFormSchema>;

/** What `POST …/blocked` answers, as far as the form reads it. */
const blockResultSchema = z.object({
  blocked: z.object({ name: z.string() }),
  takenAway: z.object({ name: z.string() }).nullable(),
});

const SERVER_FIELDS: Partial<Record<string, keyof BlockFormData>> = {
  name: 'name',
  reason: 'reason',
};

function dateOf(iso: string): string {
  return new Date(iso).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

export function BlockedNames({ blocked }: BlockedNamesProps) {
  const router = useRouter();
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [unblocking, setUnblocking] = useState<string | null>(null);

  const {
    register,
    handleSubmit,
    setError,
    reset,
    formState: { errors },
  } = useForm<BlockFormData>({
    resolver: zodResolver(blockFormSchema),
    mode: 'onTouched',
    defaultValues: { name: '', reason: '' },
  });
  const save = useSaveFailure({
    fallback: 'Could not block that name',
    fields: SERVER_FIELDS,
    setError,
    errors,
  });
  const unblockSave = useSaveFailure({
    fallback: 'Could not unblock',
    fields: NO_SERVER_FIELDS,
  });

  const onSubmit = async (data: BlockFormData) => {
    setSubmitting(true);
    setNotice(null);
    try {
      const result = blockResultSchema.safeParse(
        await apiClient.post(API.ADMIN.SUBDOMAINS_BLOCKED, { body: data })
      );
      // The name as the server stored it; the typed one only if the answer cannot be read.
      const name = result.success ? result.data.blocked.name : data.name.trim().toLowerCase();
      setNotice(
        result.success && result.data.takenAway
          ? `${name} is blocked, and was taken from the organisation that held it.`
          : `${name} is blocked.`
      );
      reset();
      router.refresh();
    } catch (err) {
      save.report(err);
    } finally {
      setSubmitting(false);
    }
  };

  const unblock = async (name: string) => {
    setUnblocking(name);
    setNotice(null);
    unblockSave.clear();
    try {
      await apiClient.delete(API.ADMIN.subdomainBlocked(name));
      router.refresh();
    } catch (err) {
      unblockSave.report(err, `Couldn't unblock "${name}"`);
    } finally {
      setUnblocking(null);
    }
  };

  return (
    <div className="space-y-4">
      <form
        method="post"
        onSubmit={save.submit(handleSubmit(onSubmit, save.invalid))}
        className="space-y-3"
        noValidate
      >
        <div className="grid gap-4 md:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="blocked-name" className="flex items-center gap-1">
              Name{' '}
              <FieldHelp title="Blocking a name">
                <p>
                  An exact name, such as <code>acme</code>. No organisation can claim it while it is
                  blocked.
                </p>
                <p className="mt-2">
                  If an organisation holds it now, it is taken from them in the same change: it
                  stops opening their pages, and when it was their primary, their oldest other name
                  becomes primary and their owners are emailed.
                </p>
              </FieldHelp>
            </Label>
            <Input id="blocked-name" autoComplete="off" spellCheck={false} {...register('name')} />
            <FormError message={errors.name?.message} />
          </div>
          <div className="space-y-2">
            <Label htmlFor="blocked-reason" className="flex items-center gap-1">
              Reason{' '}
              <FieldHelp title="Why it is blocked">
                <p>
                  Shown to staff in this list, for example a trademark complaint or a ticket number.
                  Organisations never see it.
                </p>
              </FieldHelp>
            </Label>
            <Textarea id="blocked-reason" rows={2} {...register('reason')} />
            <FormError message={errors.reason?.message} />
          </div>
        </div>
        <Button type="submit" disabled={submitting}>
          {submitting ? 'Blocking…' : 'Block name'}
        </Button>
        <SaveError failure={save.failure} />
        {notice && (
          <p role="status" className="text-sm">
            {notice}
          </p>
        )}
      </form>

      <SaveError failure={unblockSave.failure} />
      <div className="rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Reason</TableHead>
              <TableHead>Blocked by</TableHead>
              <TableHead>Blocked</TableHead>
              <TableHead className="w-28">
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {blocked.length === 0 ? (
              <TableRow>
                <TableCell colSpan={5} className="text-muted-foreground py-8 text-center">
                  No names are blocked.
                </TableCell>
              </TableRow>
            ) : (
              blocked.map((row) => (
                <TableRow key={row.id}>
                  <TableCell className="font-mono">{row.name}</TableCell>
                  <TableCell className="max-w-xs text-sm break-words whitespace-pre-wrap">
                    {row.reason}
                  </TableCell>
                  <TableCell>
                    {row.blockedBy ? row.blockedBy.name || 'Unnamed' : 'Deleted account'}
                  </TableCell>
                  <TableCell>{dateOf(row.createdAt)}</TableCell>
                  <TableCell className="text-right">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={unblocking !== null}
                      onClick={() => void unblock(row.name)}
                    >
                      {unblocking === row.name ? 'Unblocking…' : 'Unblock'}
                    </Button>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}
