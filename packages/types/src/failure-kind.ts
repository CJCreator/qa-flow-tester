/**
 * What kind of failure stopped a run, read from the runner's (redacted) error text. One list for both sides:
 * the runner keeps the text of a failure the wizard knows how to explain (anything else becomes a fixed
 * sentence, ADR 0052), and the wizard turns each kind into a plain sentence. Browser-safe.
 */
export type FailureKind =
  'robots' | 'unreachable' | 'no-key' | 'key-refused' | 'no-free-models' | 'timeout' | 'stopped' | 'other';

export function failureKind(text: string): FailureKind {
  if (/robots\.txt/i.test(text)) return 'robots';
  if (/pre-flight|unreachable|ECONNREFUSED|ENOTFOUND|ERR_NAME_NOT_RESOLVED|ERR_CONNECTION|net::/i.test(text)) {
    return 'unreachable';
  }
  if (/No OpenRouter key/i.test(text)) return 'no-key';
  if (/API error \((401|402|403)\)/i.test(text)) return 'key-refused';
  if (/No free AI models/i.test(text)) return 'no-free-models';
  if (/timeout|timed out/i.test(text)) return 'timeout';
  if (/abort|stopped by user|was stopped/i.test(text)) return 'stopped';
  return 'other';
}
