/** Every TanStack Query key the wizard uses, in one place. */
export const queryKeys = {
  status: ['runner', 'status'] as const,
  plan: ['runner', 'plan'] as const,
  runs: ['runs'] as const,
  run: (runId: string) => ['runs', runId] as const,
  waitingPlans: ['runner', 'waiting-plans'] as const,
  aiSetup: ['ai', 'setup'] as const,
  aiUsage: ['ai', 'usage'] as const,
  freeModels: ['ai', 'free-models'] as const,
  geminiModels: ['ai', 'gemini-models'] as const,
  aiEstimate: (url: string, maxPages: number) => ['ai', 'estimate', url, maxPages] as const,
  schedules: ['schedules'] as const,
  sites: ['sites'] as const,
  visualBaselines: ['visual-baselines'] as const,
  benchmarks: ['benchmarks'] as const,
  helperStatus: ['helper', 'status'] as const,
};
