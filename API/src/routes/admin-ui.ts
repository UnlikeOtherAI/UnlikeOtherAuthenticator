import type { FastifyInstance } from 'fastify';

import {
  isAdminStaticAssetPath,
  readAdminIndexAssetUrls,
  readAdminIndexHtml,
  readAdminUiAsset,
  readAdminUiAssetIfExists,
} from '../services/admin-ui.service.js';
import { sendCachedStaticAsset } from '../utils/static-file.js';

export function registerAdminUiRoutes(app: FastifyInstance): void {
  app.get('/admin', async (_request, reply) => {
    reply.redirect('/admin/', 302);
  });

  app.get('/admin/assets/*', async (request, reply) => {
    const params = request.params as { '*': string };
    const rel = params['*'] ?? '';
    const asset = await readAdminUiAsset({
      relativePath: `assets/${rel}`,
    });
    sendCachedStaticAsset(request, reply, asset, 'public, max-age=31536000, immutable');
  });

  app.get('/admin/*', async (request, reply) => {
    const params = request.params as { '*': string };
    const rel = params['*'] ?? '';

    if (isAdminStaticAssetPath(rel)) {
      const asset = await readAdminUiAssetIfExists({ relativePath: rel });
      if (asset) {
        sendCachedStaticAsset(request, reply, asset, 'public, max-age=3600');
        return;
      }
      // Path looked like a file (e.g. an SPA deep link ending in a domain such as
      // `domains/api.example.com`) but no such asset exists — serve the SPA shell so the
      // client router can render it on hard refresh.
    }

    const [html, assetUrls] = await Promise.all([readAdminIndexHtml(), readAdminIndexAssetUrls()]);
    if (assetUrls.linkHeader) {
      reply.header('Link', assetUrls.linkHeader);
    }
    reply.header('Cache-Control', 'no-store, no-cache');
    reply.header('Pragma', 'no-cache');
    reply.type('text/html; charset=utf-8').status(200).send(html);
  });
}
