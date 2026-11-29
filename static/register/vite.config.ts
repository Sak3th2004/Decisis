import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Forge serves Custom UI from a relative path, so assets must not be absolute.
export default defineConfig({ base: './', plugins: [react()], build: { outDir: 'dist' } });
