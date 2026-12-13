import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'path';

export default defineConfig({
  plugins: [react()],
  build: {
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
        beam: resolve(__dirname, 'beam.html'),
        sensor: resolve(__dirname, 'sensor.html')
      }
    }
  }
});
