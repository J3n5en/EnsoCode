import './installMockApi';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { DiffWorkerPool } from '@/components/chat/DiffWorkerPool';
import { installThemeStateAttributes } from '@/lib/themeStateAttributes';
import { installThemeStyles } from '@/lib/themeStyles';
import { seedShowcaseStores } from './mockElectronApi';
import 'katex/dist/katex.min.css';
import '@/styles/globals.css';
import '@/styles/markdownMath.css';
import { ShowcaseApp } from './ShowcaseApp';

seedShowcaseStores();
installThemeStyles();
installThemeStateAttributes();

createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <DiffWorkerPool>
      <ShowcaseApp />
    </DiffWorkerPool>
  </React.StrictMode>
);
