import { readFileSync, writeFileSync } from 'node:fs';
import { InspectParseError, parseInspectDocuments } from './adapters.js';
import { parseInspectCsv, type InspectCsvOptions } from './csv.js';
import { InspectQueryError, inspectDocuments, type InspectOptions } from './engine.js';
import { InspectSelectorError } from './selectors.js';
import { inspectXml } from './xml.js';

// > The supervisor sends one bounded snapshot. The parser never opens the workspace.
const { text, options, csv } = JSON.parse(readFileSync(0, 'utf8')) as {
  text: string;
  options: InspectOptions;
  csv?: InspectCsvOptions;
};

try {
  const result =
    options.format === 'xml'
      ? inspectXml(text, options)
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
