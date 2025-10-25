import { createTRPCProxyClient, httpBatchLink } from '@trpc/client';
import type { AppRouter } from '../../../backend/src/trpc/routers/index';
import { getJWT } from '../../hooks/useJWT';

export const trpcClient = createTRPCProxyClient<AppRouter>({
  links: [
    httpBatchLink({
      url: 'http://localhost:4000/trpc',
      headers: async () => ({
        Authorization: `Bearer ${await getJWT()}`,
      }),
    }),
  ],
});