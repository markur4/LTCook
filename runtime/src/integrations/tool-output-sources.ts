import { z } from 'zod';

const singleText = z.tuple([z.object({ type: z.literal('text'), text: z.string() })]);

export const mcpTextOnly = z.object({
  content: singleText,
  structuredContent: z.undefined().optional(),
});

export const mcpNativeText = z.object({
  content: singleText,
  details: z.object({ fullOutputPath: z.undefined().optional() }).optional(),
  structuredContent: mcpTextOnly,
});

export function diagnosticLog(path: string): boolean {
  return path.toLowerCase().endsWith('.log');
}

export function directMcpOutput(name: string): boolean {
  return name.startsWith('mcp__') && !name.startsWith('mcp__ltcook_workspace__');
}
