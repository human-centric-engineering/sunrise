# Recipe: AWS Comprehend (external)

> **Not run against the live service.** Built from Comprehend's published
> `DetectPiiEntities` shape and tested in Sunrise against a fixture in that
> shape and a fake client. **The offset unit is not verified**: run the
> kit's offsets check once against the real service before relying on it.

## What it is, and where the text goes

[Amazon Comprehend](https://aws.amazon.com/comprehend/)'s `DetectPiiEntities`
finds PII in text. The text goes to **AWS, in the region you call**: another
processor, so `egress: 'external'`, and `jurisdiction` is where that region
is (`eu-west-2` London → `'UK'`; `eu-west-1` Ireland → `'EU'`). Check that
your data-processing terms with AWS cover it before an org approves it.

## Copy in

Comprehend's requests are signed (AWS Signature Version 4). Signing is the
**app's**: install the SDK in your app (Sunrise core never depends on it):

```bash
npm install @aws-sdk/client-comprehend
```

Copy [`aws-comprehend.ts`](./aws-comprehend.ts) to
`lib/app/privacy/aws-comprehend.ts`. It does not import the SDK: you hand it
a `send` that does, so the signal reaches the request.

```typescript
// lib/app/privacy-adapters.ts
import { ComprehendClient, DetectPiiEntitiesCommand } from '@aws-sdk/client-comprehend';
import { registerPrivacyDetector } from '@/lib/privacy/adapters/registry';
import { createComprehendDetector } from '@/lib/app/privacy/aws-comprehend';

// Credentials from the SDK's default chain: AWS_ACCESS_KEY_ID /
// AWS_SECRET_ACCESS_KEY, or the instance's IAM role. Never in code.
const client = new ComprehendClient({ region: 'eu-west-2' });

export function initAppPrivacyAdapters(): void {
  registerPrivacyDetector(
    createComprehendDetector({
      jurisdiction: 'UK',
      offsets: 'code_points', // NOT verified: see "Offsets" below
      languageCode: 'en',
      send: (input, { abortSignal }) =>
        client.send(new DetectPiiEntitiesCommand(input), { abortSignal }),
    }),
    { required: false, timeoutMs: 3000 }
  );
}
```

The IAM identity needs `comprehend:DetectPiiEntities` and nothing else.

| Setting        | Recipe default | Why                                                                                        |
| -------------- | -------------- | ------------------------------------------------------------------------------------------ |
| `required`     | `false`        | Core still runs; a refused or failed call degrades, and most orgs at `multi` won't approve |
| `timeoutMs`    | `3000`         | A cross-region round trip, more than one for long text sent in pieces                      |
| `minScore`     | `0.5`          | Comprehend's low-score matches cost context                                                |
| `offsets`      | none           | Required, no default: a wrong guess masks the wrong text                                   |
| `languageCode` | `en`           | PII detection takes `en` and `es` (from memory)                                            |

Long text is sent in overlapping pieces of at most 20,000 UTF-16 code units
(`COMPREHEND_MAX_PIECE`, under the 100 KB request limit), one after another,
each honouring the signal; spans are moved back to the whole text and the
runner merges the overlaps. An SDK error fails the call with its error name
only, since its message may quote the request.

## The request and the answer

`DetectPiiEntitiesCommand({ Text, LanguageCode })` answers:

```json
{ "Entities": [{ "Score": 0.9997, "Type": "NAME", "BeginOffset": 6, "EndOffset": 15 }] }
```

## Offsets: not verified

Comprehend documents `BeginOffset` as a "character offset" without saying
what a character is. Code points (as most services count) or UTF-16 code
units (JavaScript's) both fit that wording, and only the live service can
say. The adapter takes `offsets` as required config, converting from code
points when told to. **Settle it once:**

```typescript
// tests/live/comprehend-offsets.test.ts — run by hand with credentials set
it.skipIf(!process.env.AWS_ACCESS_KEY_ID)('Comprehend offsets', async () => {
  const report = await checkPrivacyDetector(liveDetector, { corpus: false, timeoutMs: 5000 });
  expect(report.checks.find((c) => c.name === 'offsets')?.status).toBe('passed');
});
```

If `offsets` fails with `code_points`, set `utf16` and run it again. One of
the two passes.

## Type map

`COMPREHEND_TYPE_MAP`. A type not in it is dropped, not an error.

| Comprehend                                     | Sunrise        |
| ---------------------------------------------- | -------------- |
| `NAME`                                         | `PERSON`       |
| `EMAIL`                                        | `EMAIL`        |
| `PHONE`                                        | `PHONE`        |
| `ADDRESS`                                      | `ADDRESS`      |
| `IP_ADDRESS`                                   | `IP_ADDRESS`   |
| `CREDIT_DEBIT_NUMBER`                          | `CARD_NUMBER`  |
| `BANK_ACCOUNT_NUMBER`                          | `BANK_ACCOUNT` |
| `INTERNATIONAL_BANK_ACCOUNT_NUMBER`            | `IBAN`         |
| `UK_NATIONAL_INSURANCE_NUMBER`                 | `UK_NINO`      |
| `UK_NATIONAL_HEALTH_SERVICE_NUMBER`            | `NHS_NUMBER`   |
| `UK_UNIQUE_TAXPAYER_REFERENCE_NUMBER`          | `UK_UTR`       |
| `PASSWORD`, `AWS_ACCESS_KEY`, `AWS_SECRET_KEY` | `SECRET`       |
| `DATE_TIME`                                    | `DATE`         |

Left out: `AGE`, `USERNAME`, `URL`, `MAC_ADDRESS`, `PIN`, `SWIFT_CODE`,
`DRIVER_ID`, `PASSPORT_NUMBER` (not UK-specific, so not `UK_PASSPORT`), and
the US, Canadian and Indian identifiers. Add rows you need; each value must be
a Sunrise entity type, or a new upper-snake type your app declares.

## Approval

`external`, so at `TENANCY_MODE=multi` it runs **only for an org platform
staff have approved** (`PUT /api/v1/admin/orgs/[id]/privacy-services` with
`{ "approved": ["app.comprehend"] }`, or the org page's Privacy services card)
and, if the org is held to some countries, only when its `jurisdiction` is one
of them. For any other org it is never called, and the call is marked
degraded. At `single`, and for the install org, registering it is the
approval. An external detector is never sent the call's known values.

## The kit test to copy

```typescript
// tests/unit/lib/app/privacy/aws-comprehend.test.ts
import { expect, it } from 'vitest';
import {
  createComprehendDetector,
  type ComprehendPiiInput,
} from '@/lib/app/privacy/aws-comprehend';
import {
  assertPrivacyDetectorConforms,
  checkPrivacyDetector,
} from '@/lib/privacy/adapters/conformance';

// A fake client.send: finds emails, counting code points as you configured.
async function send(input: ComprehendPiiInput, { abortSignal }: { abortSignal: AbortSignal }) {
  await new Promise((r) => setTimeout(r, 1));
  abortSignal.throwIfAborted();
  return {
    Entities: [...input.Text.matchAll(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g)].map((m) => {
      const b = Array.from(input.Text.slice(0, m.index)).length;
      return { Type: 'EMAIL', BeginOffset: b, EndOffset: b + Array.from(m[0]).length, Score: 0.99 };
    }),
  };
}
// One that never answers until its signal aborts.
const stalledSend = (_: ComprehendPiiInput, { abortSignal }: { abortSignal: AbortSignal }) =>
  new Promise<never>((_r, reject) =>
    abortSignal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
  );

it('Comprehend conforms', async () => {
  const make = (s: typeof send) =>
    createComprehendDetector({ jurisdiction: 'UK', offsets: 'code_points', send: s });
  const report = await checkPrivacyDetector(make(send), {
    timeoutMs: 3000,
    stalled: make(stalledSend),
  });
  assertPrivacyDetectorConforms(report);
});
```

This proves your adapter against your fake; the live offsets check above is
what proves the service.

## Vendor facts: what was checked

- **Seen in the vendor's documentation (through search summaries, not the
  pages themselves):** `BeginOffset` is a zero-based "character offset" from
  the start of the text, unit unstated; the CLI example's `NAME` "Zhang Wei"
  at 6–15 in "Hello Zhang Wei, I am John." (the fixture's first entity).
- **From memory, not verified:** the request fields (`Text`, `LanguageCode`),
  the 100 KB request limit, the `en`/`es` language list, every type name in
  the map, the SDK package name, that `client.send` takes `{ abortSignal }`,
  and the IAM action name.
- **Unknown:** the offset unit. Hence no default, and the live check.
