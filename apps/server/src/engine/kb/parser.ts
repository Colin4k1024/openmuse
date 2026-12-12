/**
 * Document parser — extracts plain text from PDF, Markdown, and TXT files.
 *
 * PDF parsing uses pdfjs-dist getTextContent() (already a dependency).
 * Markdown and TXT are decoded as UTF-8.
 * Unsupported types and scan-only PDFs (no text layer) return readable errors.
 */

export interface ParsedDocument {
  text: string;
  metadata: {
    title?: string;
    author?: string;
    pageCount?: number; // PDF only
    language?: string;
  };
}

/** Parse a document buffer into plain text by mime type. */
export async function parseDocument(
  buffer: Buffer,
  mimeType: string,
  fileName: string,
): Promise<ParsedDocument> {
  switch (mimeType) {
    case "application/pdf":
      return parsePDF(buffer, fileName);
    case "text/markdown":
    case "text/x-markdown":
      return { text: buffer.toString("utf-8"), metadata: { title: fileName } };
    case "text/plain":
      return { text: buffer.toString("utf-8"), metadata: { title: fileName } };
    default:
      throw new Error(`Unsupported document type: ${mimeType}. Supported: PDF, Markdown, TXT.`);
  }
}

/** Extract text from PDF using pdfjs-dist getTextContent(). */
async function parsePDF(buffer: Buffer, fileName: string): Promise<ParsedDocument> {
  // Lazy import — pdfjs-dist is ~30 MB and should only load when needed.
  const pdfjs = await import("pdfjs-dist");

  // Set the worker source path for Node.js.
  if (!pdfjs.GlobalWorkerOptions.workerSrc) {
    pdfjs.GlobalWorkerOptions.workerSrc = "";
  }

  const doc = await pdfjs.getDocument({ data: new Uint8Array(buffer) }).promise;

  const pages: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    const pageText = content.items
      .filter((item) => "str" in item)
      .map((item) => (item as { str: string }).str)
      .join(" ")
      .trim();
    if (pageText) pages.push(pageText);
  }

  if (pages.length === 0) {
    throw new Error(
      `No extractable text found in "${fileName}". The PDF may be a scanned image without a text layer. OCR is not supported in this version.`,
    );
  }

  return {
    text: pages.join("\n\n"),
    metadata: {
      title: fileName.replace(/\.pdf$/i, ""),
      pageCount: doc.numPages,
    },
  };
}
