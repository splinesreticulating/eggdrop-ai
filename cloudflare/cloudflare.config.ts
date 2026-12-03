import { bindings, defineConfig } from 'cf/config';

export default defineConfig({
  worker: {
    name: 'eggdrop-ai-poc',
    entrypoint: './src/index.ts',
    compatibilityDate: '2026-10-22',
    env: {
      AI: bindings.ai(),
      API_TOKEN: bindings.secret(),
      INFERENCE_ENABLED: bindings.text<string>('true'),
      SYSTEM_PROMPT: bindings.secret(),
    },
    observability: { enabled: true, traces: { enabled: true } },
  },
});
