import type { CapacitorConfig } from '@capacitor/cli';

/**
 * Configuration to package the web app as a native Android/iOS app with Capacitor.
 * Before building: set VITE_API_URL in .env to the PUBLIC URL of your backend
 * (e.g. https://api.yourdomain.com) — the Vite proxy does not exist inside the app.
 */
const config: CapacitorConfig = {
  appId: 'com.yourorganization.mercadopublico',
  appName: 'Mercado Público Kit',
  webDir: 'dist',
  android: { allowMixedContent: false },
  server: { androidScheme: 'https' },
};

export default config;
