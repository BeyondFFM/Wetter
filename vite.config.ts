import { defineConfig } from 'vite';

// GitHub Pages liefert das Projekt unter /Wetter/ aus; lokal (npm run dev) bleibt die Basis /.
// `vite preview` zeigt den Build, braucht also dieselbe Basis wie dieser.
export default defineConfig(({ command, isPreview }) => ({
  base: command === 'build' || isPreview ? '/Wetter/' : '/',
}));
