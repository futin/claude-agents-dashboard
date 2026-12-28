import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { App } from './App';
// Before the app's sheet, so its `--uk-*` mapping wins over ui-kit's neutral defaults.
import 'ui-kit/styles.css';
import './styles.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
