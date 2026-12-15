# Privacy service recipes

How an app wires a named PII detection service into the LLM privacy layer
(§128). Each recipe is a page and a file beside it: **copy the file into your
app's `lib/app/privacy/`**, register it from `lib/app/privacy-adapters.ts`,
and copy its conformance test. Sunrise core never imports these files, and no
vendor SDK is a Sunrise dependency: an SDK a recipe needs is installed by the
app.

| Recipe                                | Service                         | Egress        | Offsets it counts         | Copy-in file        |
| ------------------------------------- | ------------------------------- | ------------- | ------------------------- | ------------------- |
| [Presidio](./presidio.md)             | Microsoft Presidio Analyzer     | `self_hosted` | code points (Python)      | `presidio.ts`       |
| [AWS Comprehend](./aws-comprehend.md) | `DetectPiiEntities`             | `external`    | **not verified**: test it | `aws-comprehend.ts` |
| [Azure PII](./azure-pii.md)           | Azure AI Language PII detection | `external`    | UTF-16, as asked for      | `azure-pii.ts`      |

**None of the three has been run against the live service.** Each was built
from the vendor's published request and response shapes, and each is tested in
Sunrise against a fixture in that shape and through the conformance kit
(`tests/unit/lib/privacy/adapters/recipes.test.ts`). Each page lists which
vendor facts were checked and which are from memory.

## Why each is a small adapter, not an HTTP detector config

`createHttpPrivacyDetector()` takes a config, not code, but only for a service
that answers its own JSON contract (`{ spans: [{ type, start, end,
confidence }] }`, see the spec's _The HTTP detector_). None of these three
does: Presidio answers a bare list, Comprehend needs signed requests, Azure
answers `results.documents[].entities[]`. So each recipe is an adapter of
about two hundred lines. If you run your own service, or a shim in front of
one, that speaks the contract, use the HTTP detector instead: it adds the
safe dispatcher, the size cap and the offset conversion for you.

## Every recipe, in four steps

1. **Copy** the `.ts` file to `lib/app/privacy/` (and install the SDK, for
   Comprehend).
2. **Register** it in `initAppPrivacyAdapters()`, with the `required` and
   `timeoutMs` the page gives. All three default to `required: false`: core's
   detectors still run, so an outage degrades a call to core's detection
   rather than refusing it.
3. **Approve** an `external` one per org at `TENANCY_MODE=multi` (staff, `PUT
/api/v1/admin/orgs/[id]/privacy-services`). At `single`, and for the
   install org, registering it is the approval.
4. **Test** it with the conformance kit, the page's test copied into your
   `tests/`:

```typescript
import {
  assertPrivacyDetectorConforms,
  checkPrivacyDetector,
} from '@/lib/privacy/adapters/conformance';

const report = await checkPrivacyDetector(detector, {
  timeoutMs: 1500, // what you register it with
  stalled: detectorAgainstAServiceThatNeverAnswers,
});
assertPrivacyDetectorConforms(report);
```

The kit checks offsets (with emoji before the value), the timeout, the abort
signal, malformed output and undeclared types, and scores the detector on
Sunrise's PII corpus beside core's baseline. See the spec's _Conformance kit
and recipes_.

**Once, against the live service.** The kit in CI runs against your stub, so
it proves your adapter, not the vendor. Before trusting a service, run the
offsets check once against the real thing (an opt-in test, skipped unless its
key is set): `checkPrivacyDetector(liveDetector, { corpus: false })` and look
at `offsets`. For Comprehend this is how you learn the offset unit.
