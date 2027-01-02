'use client';

/**
 * The scopes of an MCP key, for its create and edit dialogs (t-1278): a box
 * for each built-in scope, and the custom ones as text. Only a platform admin
 * can give a key a custom scope (the server refuses anyone else), so for an
 * org admin the ones a key already holds are shown but not editable.
 */

import { Checkbox } from '@/components/ui/checkbox';
import { FieldHelp } from '@/components/ui/field-help';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ALL_MCP_SCOPES, McpScope, customMcpScopes } from '@/types/mcp';

const SCOPE_LABELS: Record<McpScope, string> = {
  [McpScope.TOOLS_LIST]: 'List Tools',
  [McpScope.TOOLS_EXECUTE]: 'Execute Tools',
  [McpScope.RESOURCES_READ]: 'Read Resources',
  [McpScope.PROMPTS_READ]: 'Read Prompts',
};

/** What the fields hold: the custom scopes as typed, read on save. */
export interface KeyScopeDraft {
  builtIn: string[];
  custom: string;
}

export function draftOfScopes(scopes: readonly string[]): KeyScopeDraft {
  const custom = customMcpScopes(scopes);
  return {
    builtIn: scopes.filter((scope) => !custom.includes(scope)),
    custom: custom.join(' '),
  };
}

/** The scopes to save: each once, the custom ones split on spaces and commas. */
export function scopesOfDraft({ builtIn, custom }: KeyScopeDraft): string[] {
  return [...new Set([...builtIn, ...custom.split(/[\s,]+/).filter(Boolean)])];
}

interface KeyScopeFieldsProps {
  /** Keeps the two dialogs' field ids apart. */
  idPrefix: string;
  draft: KeyScopeDraft;
  onChange: (draft: KeyScopeDraft) => void;
  canSetCustomScopes: boolean;
}

export function KeyScopeFields({
  idPrefix,
  draft,
  onChange,
  canSetCustomScopes,
}: KeyScopeFieldsProps) {
  function toggle(scope: string) {
    const builtIn = draft.builtIn.includes(scope)
      ? draft.builtIn.filter((s) => s !== scope)
      : [...draft.builtIn, scope];
    onChange({ ...draft, builtIn });
  }

  return (
    <div className="space-y-4">
      <div>
        <Label>
          Scopes
          <FieldHelp title="Key Scopes">
            Controls what this API key can do. Start with the minimum scopes needed.
            <code className="text-xs">tools:execute</code> allows calling tools.
            <code className="text-xs">tools:list</code> allows listing available tools.
          </FieldHelp>
        </Label>
        <div className="mt-2 space-y-2">
          {ALL_MCP_SCOPES.map((scope) => (
            <div key={scope} className="flex items-center gap-2">
              <Checkbox
                id={`${idPrefix}-${scope}`}
                checked={draft.builtIn.includes(scope)}
                onCheckedChange={() => toggle(scope)}
              />
              <Label htmlFor={`${idPrefix}-${scope}`} className="text-sm font-normal">
                <code className="text-xs">{scope}</code>
                <span className="text-muted-foreground ml-2 text-xs">{SCOPE_LABELS[scope]}</span>
              </Label>
            </div>
          ))}
        </div>
      </div>

      {(canSetCustomScopes || draft.custom !== '') && (
        <div>
          <Label htmlFor={`${idPrefix}-custom`}>
            Custom Scopes
            <FieldHelp title="Custom Scopes">
              Lets this key see and call tools that require a scope of their own. Type each name as
              it appears under Required Scope on the Exposed Tools page, with a space between them.
              Only a platform admin can add one.
            </FieldHelp>
          </Label>
          <Input
            id={`${idPrefix}-custom`}
            value={draft.custom}
            onChange={(e) => onChange({ ...draft, custom: e.target.value })}
            disabled={!canSetCustomScopes}
            placeholder="none"
          />
        </div>
      )}
    </div>
  );
}
