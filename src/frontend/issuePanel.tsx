import React from 'react';
import ForgeReconciler, { Text } from '@forge/react';
import { S } from './strings';

ForgeReconciler.render(
  <React.StrictMode>
    <Text>{S.notReady}</Text>
  </React.StrictMode>,
);
