import { defineConfig } from 'vite';
import mkcert from 'vite-plugin-mkcert';

export default defineConfig({
    plugins: [mkcert()],
    worker: {
        format: 'es',
    },
    optimizeDeps: {
        exclude: ['onnxruntime-web'],
    },
    server: {
        host: true, // Exposes the server to your local Wi-Fi
        port: 5173
    }
});
