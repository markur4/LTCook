import { readFileSync, writeFileSync } from 'node:fs';
import { InspectParseError, parseInspectDocuments } from './adapters.js';
import { parseInspectCsv, type InspectCsvOptions } from './csv.js';
import { InspectQueryError, inspectDocuments, type InspectOptions } from './engine.js';
import { InspectSelectorError } from './selectors.js';
import { inspectXml } from './xml.js';
import { inspectMarkdown } from './markdown.js';

// > The supervisor sends one bounded snapshot. The parser never opens the workspace.
const input = readFileSync(0, 'utf8');
const delimiter = input.indexOf('\n');
const { options, csv } = JSON.parse(input.slice(0, delimiter)) as {
  options: InspectOptions;
  csv?: InspectCsvOptions;
};
const text = input.slice(delimiter + 1);

try {
  if (options.format === 'xml' && options.mode === 'aggregate')
    throw new InspectQueryError('aggregate-format', 'Aggregation is unavailable for XML.');
  const result =
    options.format === 'xml'
      ? inspectXml(text, options)
      : options.format === 'markdown'
        ? inspectMarkdown(text, options)
        : inspectDocuments(
            options.format === 'csv'
              ? parseInspectCsv(text, csv)
              : parseInspectDocuments(text, options.format),
            options,
          );
  writeFileSync(1, JSON.stringify({ result }));
} catch (error) {
  const diagnostic =
    error instanceof InspectParseError ||
    error instanceof InspectQueryError ||
    error instanceof InspectSelectorError
      ? { code: error.code, message: error.message }
      : { code: 'inspect-failed', message: 'Inspect could not process this file.' };
  writeFileSync(1, JSON.stringify({ diagnostic }));
}
