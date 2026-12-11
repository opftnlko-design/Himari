import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import ErrorBoundary from './components/ErrorBoundary.tsx';
import {primeApiConnection} from './lib/api';
import './index.css';

// Start DNS/TLS for a separately hosted API before React mounts. On a sleeping
// backend, this lets the first readiness probe start as early as possible.
primeApiConnection();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
