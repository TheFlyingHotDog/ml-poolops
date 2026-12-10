import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import {HoverHelpProvider} from './components/HoverHelpProvider.tsx';
import './index.css';

createRoot(document.getElementById('root')!).render(
  <HoverHelpProvider>
    <App />
  </HoverHelpProvider>
);
