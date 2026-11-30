import { readFileSync, writeFileSync } from 'node:fs';
import { InspectParseError, parseInspectDocuments } from './adapters.js';
import { InspectQueryError, inspectDocuments, type InspectOptions } from './engine.js';
import { InspectSelectorError } from './selectors.js';

// > The supervisor sends one bounded snapshot. The parser never opens the workspace.
const { text, options } = JSON.parse(readFileSync(0, 'utf8')) as {
  text: string;
  options: InspectOptions;
};

try {
  const documents = parseInspectDocuments(text, options.format);
  writeFileSync(1, JSON.stringify({ result: inspectDocuments(documents, options) }));
} catch (error) {
  const diagnostic =
    error instanceof InspectParseError ||
    error instanceof InspectQueryError ||
    error instanceof InspectSelectorError
      ? { code: error.code, message: error.message }
      : { code: 'inspect-failed', message: 'Inspect could not process this file.' };
  writeFileSync(1, JSON.stringify({ diagnostic }));
}
