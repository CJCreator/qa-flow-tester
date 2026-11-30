import { describe, expect, it } from 'vitest';
import { createQueryClient } from '../src/lib/query-client';

describe('createQueryClient', () => {
  it('keeps the old loading behaviour: no automatic retry, no read on focus or reconnect', () => {
    const queries = createQueryClient().getDefaultOptions().queries;
    expect(queries).toMatchObject({ retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false });
  });
});
