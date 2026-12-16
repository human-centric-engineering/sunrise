/**
 * Run by `ocr-network.test.ts` in a child process with every outbound
 * network call made to throw (`block-network.cjs`): reads the generated
 * payslip with core's OCR from a cold start, prints the result as JSON on
 * stdout, and closes the workers.
 */
import { readImage } from '@/lib/privacy/media/core-processor';
import { closeOcrWorkers } from '@/lib/privacy/media/ocr';
import { makePayslipPng } from '@/tests/helpers/attachment-images';

async function main(): Promise<void> {
  const result = await readImage(
    { mediaType: 'image/png', bytes: makePayslipPng() },
    { signal: new AbortController().signal, scopeId: 'network-test' }
  );
  await closeOcrWorkers();
  process.stdout.write(
    JSON.stringify(
      result.kind === 'image'
        ? { kind: 'image', text: result.words.map((w) => w.text).join(' ') }
        : result
    )
  );
}

void main();
