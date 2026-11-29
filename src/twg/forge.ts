import api from '@forge/api';
import { createTwg } from './client';

// Forge adapter: Teamwork Graph calls always run as the current user (no app-context path exists).
export const twgAsUser = () =>
  createTwg((query, variables, operationName) => api.asUser().requestTeamworkGraph(query, variables, operationName));
