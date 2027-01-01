import { defineConfig } from 'vite';

export default defineConfig(({ mode }) => ({
  base: './',
  worker: { format: 'es' },
  resolve: {
    alias: mode === 'local-lisp' ? [{
      find: './engine-exports.ts',
      replacement: '/src/local-lisp.ts',
    }] : [],
  },
}));
