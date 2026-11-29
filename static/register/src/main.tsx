import React from 'react';
import { createRoot } from 'react-dom/client';
import { view } from '@forge/bridge';
import '@atlaskit/css-reset';
import './app.css';
import { App } from './App';

const root = document.getElementById('root');
const render = () =>
  root &&
  createRoot(root).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );

// Theme first so design tokens resolve on the first paint; render anyway if the host refuses.
view.theme.enable().then(render, render);
