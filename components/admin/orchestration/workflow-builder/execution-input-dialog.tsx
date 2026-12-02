'use client';

/**
 * ExecutionInputDialog — one-field JSON input collector for kicking
 * off a workflow run.
 *
 * The engine accepts `Record<string, unknown>` as `inputData`. Rather
 * than generate a schema-aware form (inputs aren't typed per workflow
 * in 5.2), we render a single JSON textarea with parse-as-you-type
 * validation. A separate budget field collects the optional
 * `budgetLimitUsd` cap.
 */

import { useState } from 'react';
import { AlertTriangle, CheckCircle2, Loader2 } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { FieldHelp } from '@/components/ui/field-help';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { API } from '@/lib/api/endpoints';
import { apiClient } from '@/lib/api/client';

/**
 * What POST /workflows/:id/dry-run returns: structural, step-settings and
 * semantic errors (each `{ code, message, stepId? }`), plus warnings for
 * `{{input.key}}` references the input doesn't cover.
 */
interface DryRunError {
  code: string;
  message: string;
  stepId?: string;
}

interface DryRunResult {
  ok: boolean;
  errors: DryRunError[];
  warnings: string[];
  extractedVariables: string[];
}

export interface ExecutionInputDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (input: { inputData: Record<string, unknown>; budgetLimitUsd?: number }) => void;
  /** Workflow ID — required for dry-run validation. */
  workflowId: string;
  /**
   * When true, render a "Run neutral supervisor review" checkbox. The
   * caller passes this when the workflow's DAG contains a `supervisor`
   * step. The initial state comes from `supervisorDefaultEnabled` (the
   * step's `defaultEnabled` config). On submit, the dialog injects
   * `__runSupervisor: <boolean>` into the resulting `inputData`.
   */
  hasSupervisorStep?: boolean;
  supervisorDefaultEnabled?: boolean;
  /**
   * Parallel to the supervisor toggle — when the DAG contains a
   * `report` step, the dialog renders an "Include detailed report in
   * notification email" checkbox. Default state from the step's
   * `defaultEnabled` config. On submit, the dialog injects
   * `__generateReport: <boolean>`.
   *
   * Important: this toggle only controls whether the rendered Markdown
   * is embedded in the workflow's notification email (via
   * `{{report_render.output.markdown}}` interpolation). The
   * standalone GET /executions/:id/report.md endpoint is always
   * available on terminal executions and renders the trace fresh on
   * each request — that path is unaffected by this checkbox.
   */
  hasReportStep?: boolean;
  reportDefaultEnabled?: boolean;
}

export function ExecutionInputDialog({
  open,
  onOpenChange,
  onConfirm,
  workflowId,
  hasSupervisorStep,
  supervisorDefaultEnabled,
  hasReportStep,
  reportDefaultEnabled,
}: ExecutionInputDialogProps) {
  const [raw, setRaw] = useState('{\n  "query": ""\n}');
  const [budget, setBudget] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [dryRunning, setDryRunning] = useState(false);
  const [dryRunResult, setDryRunResult] = useState<DryRunResult | null>(null);
  const [runSupervisor, setRunSupervisor] = useState<boolean>(supervisorDefaultEnabled ?? true);
  const [generateReport, setGenerateReport] = useState<boolean>(reportDefaultEnabled ?? true);

  function parseInput(): { inputData: Record<string, unknown>; budgetLimitUsd?: number } | null {
    let parsed: Record<string, unknown>;
    try {
      const result: unknown = JSON.parse(raw);
      if (typeof result !== 'object' || result === null || Array.isArray(result)) {
        setError('Input must be a JSON object.');
        return null;
      }
      parsed = result as Record<string, unknown>;
    } catch {
      setError('Input is not valid JSON.');
      return null;
    }

    let budgetLimitUsd: number | undefined;
    if (budget.trim().length > 0) {
      const num = Number(budget);
      if (!Number.isFinite(num) || num <= 0) {
        setError('Budget must be a positive number.');
        return null;
      }
      budgetLimitUsd = num;
    }

    // Inject the run-time supervisor toggle. Reserved key consumed by
    // the `supervisor` step executor. Only set when the workflow
    // actually has a supervisor step — otherwise the key would be
    // dead weight in the inputData snapshot.
    if (hasSupervisorStep) {
      parsed.__runSupervisor = runSupervisor;
    }
    if (hasReportStep) {
      parsed.__generateReport = generateReport;
    }

    setError(null);
    return { inputData: parsed, budgetLimitUsd };
  }

  const handleRun = (): void => {
    const input = parseInput();
    if (input) onConfirm(input);
  };

  const handleDryRun = async (): Promise<void> => {
    const input = parseInput();
    if (!input) return;
    setDryRunning(true);
    setDryRunResult(null);
    try {
      const result = await apiClient.post<DryRunResult>(
        API.ADMIN.ORCHESTRATION.workflowDryRun(workflowId),
        { body: { inputData: input.inputData, budgetLimitUsd: input.budgetLimitUsd } }
      );
      setDryRunResult(result);
    } catch {
      setError('Dry-run request failed.');
    } finally {
      setDryRunning(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Execute workflow</DialogTitle>
          <DialogDescription>
            Provide the input payload and (optionally) a dollar budget cap.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-2">
          <div className="space-y-2">
            <Label htmlFor="execution-input-data" className="flex items-center">
              Input data (JSON object){' '}
              <FieldHelp title="Input data">
                A JSON object that becomes the <code>{'{{input}}'}</code> variable in prompt
                templates. Access nested keys with <code>{'{{input.key}}'}</code>. Max 256 KB.
              </FieldHelp>
            </Label>
            <Textarea
              id="execution-input-data"
              value={raw}
              onChange={(e) => setRaw(e.target.value)}
              rows={10}
              className="font-mono text-xs"
              spellCheck={false}
            />
          </div>

          <div className="space-y-2">
            <Label htmlFor="execution-budget" className="flex items-center">
              Budget cap (USD, optional){' '}
              <FieldHelp title="Budget cap">
                The workflow halts when cumulative LLM cost exceeds this amount. A warning fires at
                80% usage. Leave empty for no limit (max $1,000).
              </FieldHelp>
            </Label>
            <Input
              id="execution-budget"
              type="number"
              step="0.01"
              min="0"
              placeholder="e.g. 0.50"
              value={budget}
              onChange={(e) => setBudget(e.target.value)}
            />
          </div>

          {hasSupervisorStep && (
            <div className="bg-muted/30 flex items-start gap-3 rounded-md border px-3 py-2">
              <Checkbox
                id="execution-run-supervisor"
                checked={runSupervisor}
                onCheckedChange={(next) => setRunSupervisor(next === true)}
                className="mt-0.5"
              />
              <div className="flex-1">
                <label
                  htmlFor="execution-run-supervisor"
                  className="flex cursor-pointer items-center gap-2 text-sm font-medium"
                >
                  Run neutral supervisor review
                  <FieldHelp
                    title="Neutral supervisor review"
                    contentClassName="w-96 max-h-80 overflow-y-auto"
                  >
                    This workflow includes a <code>supervisor</code> step — an independent judge
                    model that audits the execution after it completes and produces an
                    evidence-cited verdict. Adds one judge-model LLM call to the run. Uncheck to
                    skip on a tight budget. Sets <code>inputData.__runSupervisor</code> on the
                    execution.
                  </FieldHelp>
                </label>
                <p className="text-muted-foreground mt-0.5 text-xs">
                  Independent post-hoc audit of execution quality.
                </p>
              </div>
            </div>
          )}

          {hasReportStep && (
            <div className="bg-muted/30 flex items-start gap-3 rounded-md border px-3 py-2">
              <Checkbox
                id="execution-generate-report"
                checked={generateReport}
                onCheckedChange={(next) => setGenerateReport(next === true)}
                className="mt-0.5"
              />
              <div className="flex-1">
                <label
                  htmlFor="execution-generate-report"
                  className="flex cursor-pointer items-center gap-2 text-sm font-medium"
                >
                  Include detailed report in notification email
                  <FieldHelp
                    title="Detailed report in email"
                    contentClassName="w-96 max-h-80 overflow-y-auto"
                  >
                    <p>
                      When checked, the workflow&apos;s <code>report</code> step renders the full
                      trace as Markdown and the notification email body embeds it inline (via{' '}
                      <code>{'{{report_render.output.markdown}}'}</code> interpolation). Useful for
                      recipients without admin access or for audit-trail forwarding.
                    </p>
                    <p className="mt-2">
                      When unchecked, the email stays short. <strong>The Download Report</strong>{' '}
                      button on the execution detail page still works — it renders the trace fresh
                      from the persisted execution, independent of this toggle.
                    </p>
                    <p className="mt-2">
                      No LLM cost either way. Sets <code>inputData.__generateReport</code> on the
                      execution.
                    </p>
                  </FieldHelp>
                </label>
                <p className="text-muted-foreground mt-0.5 text-xs">
                  Embeds the full step-by-step report inline in the email. Download button works
                  regardless.
                </p>
              </div>
            </div>
          )}

          {error && (
            <p role="alert" className="text-sm text-red-600 dark:text-red-400">
              {error}
            </p>
          )}

          {dryRunResult && (
            <div
              className={`rounded-md border px-3 py-2 text-sm ${
                dryRunResult.ok
                  ? 'border-green-200 bg-green-50 dark:border-green-800 dark:bg-green-950'
                  : 'border-red-200 bg-red-50 dark:border-red-800 dark:bg-red-950'
              }`}
            >
              <div className="flex items-center gap-2 font-medium">
                {dryRunResult.ok ? (
                  <>
                    <CheckCircle2 className="h-4 w-4 text-green-600" />
                    <span className="text-green-700 dark:text-green-300">Dry run passed</span>
                  </>
                ) : (
                  <>
                    <AlertTriangle className="h-4 w-4 text-red-600" />
                    <span className="text-red-700 dark:text-red-300">Dry run failed</span>
                  </>
                )}
              </div>
              {dryRunResult.errors.length > 0 && (
                <ul className="mt-1 list-inside list-disc text-xs text-red-600 dark:text-red-400">
                  {dryRunResult.errors.map((e, i) => (
                    <li key={i}>{e.message}</li>
                  ))}
                </ul>
              )}
              {dryRunResult.warnings.length > 0 && (
                <ul className="mt-1 list-inside list-disc text-xs text-yellow-700 dark:text-yellow-400">
                  {dryRunResult.warnings.map((w, i) => (
                    <li key={i}>{w}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button variant="outline" onClick={() => void handleDryRun()} disabled={dryRunning}>
            {dryRunning ? (
              <>
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                Validating…
              </>
            ) : (
              'Dry run'
            )}
          </Button>
          <Button onClick={handleRun}>Run</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
