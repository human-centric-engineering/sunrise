/**
 * DOCX document parser.
 *
 * Uses `mammoth` to convert DOCX → markdown, then splits on heading
 * markers for section extraction. Mammoth handles styles, lists, tables,
 * and bold/italic reasonably well.
 */

import mammoth from 'mammoth';
import type { ParsedDocument, ParsedSection } from '@/lib/orchestration/knowledge/parsers/types';

export async function parseDocx(buffer: Buffer, fileName: string): Promise<ParsedDocument> {
  return shapeDocx(await mammoth.convertToMarkdown({ buffer }), fileName);
}

/** What `mammoth.convertToMarkdown` returns, before {@link shapeDocx} turns it into a document. */
export interface DocxConversion {
  value: string;
  messages: ReadonlyArray<{ type: string; message: string }>;
}

/**
 * Shape mammoth's markdown into a {@link ParsedDocument}: sections split on
 * headings, the title, the full text and mammoth's warnings. No I/O and no
 * library. For knowledge ingestion only: a chat attachment's DOCX is read as
 * plain text (`lib/privacy/media/document-worker.mjs`), since markdown's
 * escapes hide addresses and numbers from the privacy detectors.
 */
export function shapeDocx(result: DocxConversion, fileName: string): ParsedDocument {
  const warnings: string[] = [];

  // Collect mammoth conversion warnings
  for (const msg of result.messages) {
    if (msg.type === 'warning') {
      warnings.push(`DOCX: ${msg.message}`);
    }
  }

  const markdown = result.value;
  if (!markdown.trim()) {
    return {
      title: fileName.replace(/\.[^.]+$/, ''),
      sections: [],
      fullText: '',
      metadata: { format: 'docx' },
      warnings: [...warnings, 'Document produced no text content'],
    };
  }

  // Split on markdown headings (## or # at start of line)
  const sections = splitMarkdownSections(markdown);

  const title =
    sections.length > 0 && sections[0].title ? sections[0].title : fileName.replace(/\.[^.]+$/, '');

  const fullText = sections.map((s) => s.content).join('\n\n');

  return {
    title,
    sections,
    fullText,
    metadata: { format: 'docx' },
    warnings,
  };
}

function splitMarkdownSections(markdown: string): ParsedSection[] {
  const lines = markdown.split(/\r?\n/);
  const sections: ParsedSection[] = [];
  let currentTitle = '';
  let currentLines: string[] = [];
  let order = 0;

  function flush(): void {
    const content = currentLines.join('\n').trim();
    if (content.length > 0) {
      sections.push({ title: currentTitle, content, order });
      order++;
    }
    currentLines = [];
    currentTitle = '';
  }

  for (const line of lines) {
    const headingMatch = line.match(/^(#{1,3})\s+(.+)$/);
    if (headingMatch) {
      flush();
      currentTitle = headingMatch[2].trim();
      continue;
    }
    currentLines.push(line);
  }

  flush();

  return sections;
}
