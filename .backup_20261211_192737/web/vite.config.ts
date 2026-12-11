import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    host: '0.0.0.0',
    port: 5174,
    proxy: {
      '/api': 'http://127.0.0.1:3002',
    },
  },
  resolve: {
    dedupe: ['o1js'],
  },
  optimizeDeps: {
    exclude: ['o1js'],
  },
});
