import { lazy } from 'react';

// The graph (and d3-force) loads only when the Connected work section is shown, keeping the initial bundle small.
export const ImpactGraph = lazy(() => import('./ImpactGraph'));
