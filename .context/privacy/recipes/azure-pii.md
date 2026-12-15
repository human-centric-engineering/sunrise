# Recipe: Azure AI Language PII (external)

> **Not run against the live service.** Built from Azure AI Language's
> published `analyze-text` shape and tested in Sunrise against a fixture in
> that shape and a fake service. Run the kit's offsets check once against
> your own resource before relying on it.

## What it is, and where the text goes

[Azure AI Language](https://learn.microsoft.com/azure/ai-services/language-service/personally-identifiable-information/overview)'s
PII detection finds personal data in text. The text goes to **Microsoft, in
the region of your Language resource**: another processor, so `egress:
'external'`, and `jurisdiction` is where that region is (`uksouth` → `'UK'`;
`westeurope` / `northeurope` → `'EU'`). Check that your data-processing terms
cover it before an org approves it.

## Copy in

Copy [`azure-pii.ts`](./azure-pii.ts) to `lib/app/privacy/azure-pii.ts`. It
needs no package: it calls the REST API with `fetch` and the resource key.

```typescript
// lib/app/privacy-adapters.ts
import { registerPrivacyDetector } from '@/lib/privacy/adapters/registry';
import { createAzurePiiDetector } from '@/lib/app/privacy/azure-pii';

export function initAppPrivacyAdapters(): void {
  registerPrivacyDetector(
    createAzurePiiDetector({
      endpoint: 'https://my-language.cognitiveservices.azure.com',
      keyEnv: 'AZURE_LANGUAGE_KEY', // the variable's NAME; the key stays in the environment
      jurisdiction: 'UK',
      language: 'en',
    }),
    { required: false, timeoutMs: 3000 }
  );
}
```

Add `AZURE_LANGUAGE_KEY` to your app's env schema (`lib/app/env.ts`). The key
is read at each call, sent as `Ocp-Apim-Subscription-Key`, and appears in no
error.

| Setting     | Recipe default | Why                                                                                        |
| ----------- | -------------- | ------------------------------------------------------------------------------------------ |
| `required`  | `false`        | Core still runs; a refused or failed call degrades, and most orgs at `multi` won't approve |
| `timeoutMs` | `3000`         | A cross-region round trip, more than one for long text                                     |
| `minScore`  | `0.5`          | Low-confidence categories cost context                                                     |

Long text is sent as overlapping documents of at most 5,000 UTF-16 code
units (`AZURE_PII_MAX_DOCUMENT`, under the 5,120-character document limit),
five to a request; spans are moved back to the whole text and the runner
merges the overlaps. The endpoint must be `https:`; redirects are refused; the
answer is read up to 1 MiB; a document error fails the call rather than
reading as "nothing found".

This adapter uses `fetch` directly, not Sunrise's safe dispatcher: the
address is your own resource's, fixed in code. If you would rather have core's
address checks and size cap, put a shim that speaks the HTTP detector's
contract in front of Azure and use `createHttpPrivacyDetector()`.

## The request and the answer

`POST {endpoint}/language/:analyze-text?api-version=2023-04-01`:

```json
{
  "kind": "PiiEntityRecognition",
  "parameters": { "modelVersion": "latest", "stringIndexType": "Utf16CodeUnit" },
  "analysisInput": { "documents": [{ "id": "1", "language": "en", "text": "…" }] }
}
```

answers

```json
{
  "kind": "PiiEntityRecognitionResults",
  "results": {
    "documents": [
      {
        "id": "1",
        "entities": [
          {
            "text": "Parker Doe",
            "category": "Person",
            "offset": 8,
            "length": 10,
            "confidenceScore": 0.98
          }
        ],
        "warnings": []
      }
    ],
    "errors": [],
    "modelVersion": "2023-09-01"
  }
}
```

## Offsets: UTF-16, because the request asks for it

Azure counts in what `stringIndexType` says. The default counts text
elements (graphemes), which disagree with JavaScript after any emoji; the
adapter asks for `Utf16CodeUnit`, JavaScript's own unit, so `offset` and
`offset + length` are used as they are. Change that parameter and the kit's
offsets check fails.

## Type map

`AZURE_PII_TYPE_MAP`. A category not in it is dropped, not an error.

| Azure                               | Sunrise              |
| ----------------------------------- | -------------------- |
| `Person`                            | `PERSON`             |
| `Organization`                      | `ORG`                |
| `Email`                             | `EMAIL`              |
| `PhoneNumber`                       | `PHONE`              |
| `Address`                           | `ADDRESS`            |
| `IPAddress`                         | `IP_ADDRESS`         |
| `CreditCardNumber`                  | `CARD_NUMBER`        |
| `InternationalBankingAccountNumber` | `IBAN`               |
| `UKNationalInsuranceNumber`         | `UK_NINO`            |
| `UKNationalHealthNumber`            | `NHS_NUMBER`         |
| `UKDriversLicenseNumber`            | `UK_DRIVING_LICENCE` |
| `DateTime`                          | `DATE`               |

Left out: `PersonType` (a role such as "manager", not a person), `URL`,
`Age`, and other countries' identifiers. Add rows you need; each value must be
a Sunrise entity type, or a new upper-snake type your app declares.

## Approval

`external`, so at `TENANCY_MODE=multi` it runs **only for an org platform
staff have approved** (`PUT /api/v1/admin/orgs/[id]/privacy-services` with
`{ "approved": ["app.azure-pii"] }`, or the org page's Privacy services card)
and, if the org is held to some countries, only when its `jurisdiction` is one
of them. For any other org it is never called, and the call is marked
degraded. At `single`, and for the install org, registering it is the
approval. An external detector is never sent the call's known values.

## The kit test to copy

```typescript
// tests/unit/lib/app/privacy/azure-pii.test.ts
import { afterAll, beforeAll, it, vi } from 'vitest';
import { createAzurePiiDetector } from '@/lib/app/privacy/azure-pii';
import {
  assertPrivacyDetectorConforms,
  checkPrivacyDetector,
} from '@/lib/privacy/adapters/conformance';

// A fake Azure: finds emails, offsets in UTF-16 as asked.
const fakeAzure: typeof fetch = async (_url, init) => {
  const body = JSON.parse(typeof init?.body === 'string' ? init.body : '') as {
    analysisInput: { documents: { id: string; text: string }[] };
  };
  await new Promise((r) => setTimeout(r, 1));
  init?.signal?.throwIfAborted();
  const documents = body.analysisInput.documents.map((d) => ({
    id: d.id,
    warnings: [],
    entities: [...d.text.matchAll(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g)].map((m) => ({
      text: m[0],
      category: 'Email',
      offset: m.index,
      length: m[0].length,
      confidenceScore: 0.8,
    })),
  }));
  return new Response(JSON.stringify({ results: { documents, errors: [] } }), { status: 200 });
};
// One that never answers until its signal aborts.
const stalledAzure: typeof fetch = (_url, init) =>
  new Promise<never>((_r, reject) =>
    init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
  );

beforeAll(() => vi.stubEnv('AZURE_LANGUAGE_KEY', 'test-key'));
afterAll(() => vi.unstubAllEnvs());

it('Azure PII conforms', async () => {
  const make = (f: typeof fetch) =>
    createAzurePiiDetector({
      endpoint: 'https://my-language.cognitiveservices.azure.com',
      keyEnv: 'AZURE_LANGUAGE_KEY',
      jurisdiction: 'UK',
      fetch: f,
    });
  const report = await checkPrivacyDetector(make(fakeAzure), {
    timeoutMs: 3000,
    stalled: make(stalledAzure),
  });
  assertPrivacyDetectorConforms(report);
});
```

This proves your adapter against your fake; run the kit's offsets check once
against your real resource (`{ corpus: false }`, an opt-in test) to prove the
service.

## Vendor facts: what was checked

- **Seen in the vendor's documentation (through search summaries, not the
  pages themselves):** `POST {endpoint}/language/:analyze-text` with `"kind":
"PiiEntityRecognition"`; api-version `2023-04-01` in the REST reference
  (newer previews exist); each entity has `category`, a confidence score in
  0–1, `offset`, `length` and `text`; `stringIndexType` changes what offset
  and length count; the older v3.1 API's `TextElements_v8` value.
- **From memory, not verified:** the `Utf16CodeUnit` value's exact spelling,
  that `stringIndexType` sits in `parameters`, the `analysisInput.documents`
  field names, `confidenceScore`, the `Ocp-Apim-Subscription-Key` header, the
  5,120-character and five-document limits, and every category name in the
  map.
