import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const securityHeaders = {
  'Content-Security-Policy':
    "default-src 'self'; base-uri 'none'; connect-src 'self' https: ws: wss:; font-src 'self' https: data:; form-action 'self'; frame-ancestors 'none'; img-src 'self' https: data:; object-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline' https:",
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains; preload',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
};

export default defineConfig(({ command }) => ({
  base: command === 'build' ? '/admin/' : '/',
  plugins: [react()],
  build: {
    target: 'es2022',
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalized = id.replace(/\\/g, '/');
          if (normalized.includes('node_modules')) {
            if (
              normalized.includes('react-hook-form') ||
              normalized.includes('@hookform') ||
              normalized.includes('/zod/')
            ) {
              return 'vendor-forms';
            }
            if (normalized.includes('@tanstack/react-query')) {
              return 'vendor-query';
            }
            if (
              normalized.includes('/react-dom/') ||
              normalized.includes('/react/') ||
              normalized.includes('/react-router') ||
              normalized.includes('/scheduler/')
            ) {
              return 'vendor-react';
            }
            return undefined;
          }
          // Coalesce the authenticated dashboard shell into one chunk so HTTP/1.1
          // clients do not queue 14 tiny micro-chunks ahead of session/dashboard APIs,
          // while keeping LoginPage dependencies (Button, Icon, cn) in the entry chunk.
          if (
            normalized.includes('/src/layouts/') ||
            normalized.endsWith('/src/pages/DashboardPage.tsx') ||
            normalized.endsWith('/src/components/DebugFab.tsx') ||
            normalized.endsWith('/src/components/dialogs/ConfirmDialog.tsx') ||
            normalized.includes('/src/components/search/') ||
            normalized.endsWith('/src/components/ui/Avatar.tsx') ||
            normalized.endsWith('/src/components/ui/Badge.tsx') ||
            normalized.endsWith('/src/components/ui/Card.tsx') ||
            normalized.endsWith('/src/components/ui/Modal.tsx') ||
            normalized.endsWith('/src/components/ui/PageHeader.tsx') ||
            normalized.endsWith('/src/components/ui/QueryError.tsx') ||
            normalized.endsWith('/src/components/ui/Status.tsx') ||
            normalized.endsWith('/src/components/ui/Table.tsx') ||
            normalized.endsWith('/src/features/admin/UserAvatar.tsx') ||
            normalized.endsWith('/src/features/admin/admin-queries.ts') ||
            normalized.endsWith('/src/services/admin-service.ts') ||
            normalized.endsWith('/src/services/admin-directory-service.ts') ||
            normalized.endsWith('/src/utils/activity.ts') ||
            normalized.endsWith('/src/utils/format-count.ts') ||
            normalized.endsWith('/src/utils/use-in-view.ts') ||
            normalized.endsWith('/src/utils/use-object-url.ts') ||
            normalized.endsWith('/src/utils/useDirectoryNavigation.ts')
          ) {
            return 'admin-shell';
          }
          return undefined;
        },
      },
    },
  },
  server: {
    port: 5174,
  },
  preview: {
    headers: securityHeaders,
    port: 4174,
  },
}));
