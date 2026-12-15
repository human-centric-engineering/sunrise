# Recipe: Presidio (self-hosted)

> **Not run against a live Presidio.** Built from Presidio Analyzer's
> published REST shape and tested in Sunrise against a fixture in that shape
> and a stub analyzer. Run the kit's offsets check once against your own
> container before relying on it.

## What it is, and where the text goes

[Microsoft Presidio](https://microsoft.github.io/presidio/) is an open-source
PII detector: regex and checksum recognisers plus a spaCy NER model, served
over HTTP by the `presidio-analyzer` container. **You run it**, so the text
goes to your own container and nowhere else: `egress: 'self_hosted'`, no
`jurisdiction`, and **no org approval is needed**.

It finds names in free text well, which is core's weakest area (tier C's word
lists), so it is the usual first service to add.

## Copy in

Copy [`presidio.ts`](./presidio.ts) to `lib/app/privacy/presidio.ts`. It needs
no package. Then register it:

```typescript
// lib/app/privacy-adapters.ts
import { registerPrivacyDetector } from '@/lib/privacy/adapters/registry';
import { createPresidioDetector } from '@/lib/app/privacy/presidio';

export function initAppPrivacyAdapters(): void {
  registerPrivacyDetector(
    createPresidioDetector({
      baseUrl: process.env.PRESIDIO_ANALYZER_URL ?? 'http://presidio-analyzer:3000',
      language: 'en',
      minScore: 0.3,
    }),
    { required: false, timeoutMs: 1500 }
  );
}
```

Run the analyzer beside the app, for example in `docker-compose.yml`:

```yaml
presidio-analyzer:
  image: mcr.microsoft.com/presidio-analyzer:latest # pin a version
  ports: ['3000:3000']
```

Add `PRESIDIO_ANALYZER_URL` to your app's env schema (`lib/app/env.ts`) if you
read it from the environment.

| Setting     | Recipe default | Why                                                                                                                     |
| ----------- | -------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `required`  | `false`        | Core's detectors still run; an outage degrades the call instead of refusing it                                          |
| `timeoutMs` | `1500`         | spaCy NER over a long prompt takes hundreds of milliseconds; under the 30 s maximum                                     |
| `minScore`  | `0.3`          | Low, on purpose: a bare phone match scores about 0.4 (unverified); a missed value is a leak, an extra one costs context |
| `egress`    | `self_hosted`  | Your container. Set `external` (with `jurisdiction`) if another company runs it                                         |

## The request and the answer

`POST {baseUrl}/analyze` with `{ "text": "…", "language": "en" }`. The answer
is a bare JSON list:

```json
[{ "entity_type": "PERSON", "start": 12, "end": 26, "score": 0.85, "analysis_explanation": null }]
```

`GET {baseUrl}/health` is `health()`: ok on a 2xx. Redirects are refused, the
answer is read up to 1 MiB, and no error carries the text or the address.
It uses `fetch` directly, not Sunrise's safe dispatcher, so it does not check
what the address resolves to: the address is yours, fixed in config. For an
outside analyzer, prefer a shim that speaks the HTTP detector's contract and
`createHttpPrivacyDetector()`, which refuses any address that is not public
https.

## Offsets: code points

Presidio is Python, and Python string indices count **code points**.
JavaScript counts UTF-16 code units, and the two disagree after any emoji. The
adapter converts (`mapPresidioResults`), and the kit's offsets check is what
proves it.

## Type map

`PRESIDIO_TYPE_MAP`. A Presidio type not in it is dropped, not an error.

| Presidio        | Sunrise       |
| --------------- | ------------- |
| `PERSON`        | `PERSON`      |
| `EMAIL_ADDRESS` | `EMAIL`       |
| `PHONE_NUMBER`  | `PHONE`       |
| `LOCATION`      | `LOCATION`    |
| `IP_ADDRESS`    | `IP_ADDRESS`  |
| `CREDIT_CARD`   | `CARD_NUMBER` |
| `IBAN_CODE`     | `IBAN`        |
| `UK_NHS`        | `NHS_NUMBER`  |
| `UK_NINO`       | `UK_NINO`     |
| `DATE_TIME`     | `DATE`        |

Left out on purpose: `NRP` (nationality, religion, politics: confidential
content is the sensitivity classifier's job, not a span to mask), `URL`,
`US_*` identifiers. Add rows for recognisers you enable; each value must be a
Sunrise entity type.

## Approval

None while you run the analyzer: a `self_hosted` adapter is never asked
about. If another company runs it for you, say so (`egress: 'external'`, an
https `baseUrl` and a `jurisdiction`): the runner trusts the declaration, and
an external one then needs each org's approval at `TENANCY_MODE=multi`. It still appears on the
settings page's privacy adapters card as "A service you run".

## The kit test to copy

```typescript
// tests/unit/lib/app/privacy/presidio.test.ts
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fetch as undiciFetch } from 'undici';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createPresidioDetector } from '@/lib/app/privacy/presidio';
import {
  assertPrivacyDetectorConforms,
  checkPrivacyDetector,
} from '@/lib/privacy/adapters/conformance';

// A stub analyzer: answers emails in code points, and never answers /stalled/.
const server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    if (req.url?.startsWith('/stalled/')) return; // never answers
    const { text } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { text: string };
    const found = [...text.matchAll(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g)].map((m) => {
      const start = Array.from(text.slice(0, m.index)).length;
      return {
        entity_type: 'EMAIL_ADDRESS',
        start,
        end: start + Array.from(m[0]).length,
        score: 1,
      };
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(found));
  });
});
let base = '';
beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

// tests/setup.ts blocks the global fetch; undici's reaches the loopback stub.
const presidio = (path = '') =>
  createPresidioDetector({
    baseUrl: `${base}${path}`,
    fetch: (input, init) =>
      undiciFetch(input as string, init as never) as unknown as Promise<Response>,
  });

it('Presidio conforms', async () => {
  const report = await checkPrivacyDetector(presidio(), {
    timeoutMs: 1500,
    stalled: presidio('/stalled'),
  });
  assertPrivacyDetectorConforms(report);
  expect(report.corpus?.heldOut.types.EMAIL.recall).toBe(1);
});
```

Sunrise runs this adapter through the kit in
`tests/unit/lib/privacy/adapters/recipes.test.ts`, with the same stub shape,
a shorter timeout and the corpus left out. That proves your adapter against
your stub; run the offsets check once against your own analyzer to prove the
service.

## Vendor facts: what was checked

- **Seen in the vendor's documentation (through search summaries, not the
  pages themselves):** `/analyze` answers a list of results each with
  `entity_type`, `start` (inclusive), `end` (exclusive) and `score` in 0–1.
- **From memory, not verified:** the request body's field names (`text`,
  `language`); the `/health` route; the default port 3000; the entity names in
  the type map, `UK_NINO` above all (a recent recogniser); the image name.
- **From the language, not the vendor:** offsets are code points because the
  service is Python. The kit's live offsets check confirms it.
