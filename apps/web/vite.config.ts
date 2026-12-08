import adapter from '@sveltejs/adapter-cloudflare';
import { sveltekit } from '@sveltejs/kit/vite';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { defineConfig, loadEnv } from 'vite';
import { explicitManagementOrigin, productionManagementOrigin, type HttpsOrigin } from './src/lib/management-origin.ts';

export default defineConfig(({ mode }) => {
  const production = process.env.CLOUDFLARE_ENV === 'production';
  const configured = explicitManagementOrigin(loadEnv(mode, process.cwd()).VITE_MANAGEMENT_API_ORIGIN);
  const managementOrigins = [production ? productionManagementOrigin : undefined, configured]
    .filter((origin): origin is HttpsOrigin => origin !== undefined);
  return {
    define: {
      'import.meta.env.VITE_MANAGEMENT_PRODUCTION_BUILD': JSON.stringify(production),
      'import.meta.env.VITE_MANAGEMENT_CONFIGURED_ORIGIN': JSON.stringify(configured ?? ''),
    },
    plugins: [sveltekit({
      adapter: adapter(),
      preprocess: vitePreprocess(),
      csp: {
        mode: 'auto',
        directives: {
          'default-src': ['self'],
          'connect-src': ['self', ...new Set(managementOrigins)],
          'object-src': ['none'],
          'frame-ancestors': ['none'],
          'base-uri': ['self'],
        },
      },
    })],
  };
});
