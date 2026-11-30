import { createElement, type ComponentType } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { createQueryClient } from '../../src/lib/query-client';

/** A screen that reads from the server, rendered inside a fresh QueryClient so no test sees another's cached answers. */
export function inQuery<P extends object>(Screen: ComponentType<P>): ComponentType<P> {
  return function InQuery(props: P) {
    return createElement(QueryClientProvider, { client: createQueryClient() }, createElement(Screen, props));
  };
}
